# 12 — Diagnóstico, errores y rendimiento

> **Rendimiento en evaluación:** las optimizaciones todavía se están probando. Mide el resultado en tu entorno; no se garantiza una mejora de velocidad o consumo de memoria. El estado del proyecto está explicado en [Seguridad y soporte](11-seguridad-y-soporte.md).

Usa estas indicaciones para revisar problemas de conexión, sincronización, mensajes, medios y llamadas. Los callbacks de diagnóstico complementan los eventos del socket, pero las fases reportadas pueden cambiar según el flujo.

## Capturar fases de inicio

`makeWASocket` acepta `onStartupPhase` para observar las fases que la implementación reporta durante conexión y sincronización:

```js
const sock = makeWASocket({
  auth: auth.state,
  onStartupPhase: phase => {
    logger.info({ phase }, 'Wails startup phase');
  }
});
```

Los objetos pueden incluir `phase`, `durationMs`, `sinceConnectionOpenMs`, contadores y un motivo (`reason`). Las fases disponibles dependen de la ruta ejecutada. No codifiques tu lógica de negocio dependiendo de cada etiqueta interna; utiliza `connection.update` para el estado de conexión y tu propio seguimiento para saber cuándo terminó la persistencia local.

## Callback de errores

Puedes entregar `onError` o `onUnexpectedError` según la firma que utilice la ruta del socket:

```js
const sock = makeWASocket({
  auth: auth.state,
  onError: (error, context, details) => {
    logger.error({ err: error, context, details }, 'Wails error');
  }
});
```

El callback recibe errores internos reportados por los componentes que lo utilizan; no debe suponerse que captura cada error de una operación iniciada por tu aplicación. Usa `try/catch` en cada operación `await` y escucha los eventos de error apropiados.

## Logger

Wails utiliza un logger compatible con Pino. Puedes suministrar uno para centralizar logs:

```js
import pino from 'pino';

const logger = pino({ level: process.env.LOG_LEVEL || 'info' });
const sock = makeWASocket({ auth: auth.state, logger });
```

Evita registrar mensajes completos, tokens, credenciales, claves Signal, cookies de proxy y contenido multimedia. Para soporte, redacta JID, números y datos personales cuando no sean indispensables para reproducir el problema.

`emitErrorsToConsole` permite emitir errores capturados a consola además del logger y su valor predeterminado en la configuración del socket de esta base es `true`. Puedes apagarlo si tu servicio centraliza los errores:

```js
const sock = makeWASocket({
  auth: auth.state,
  logger,
  emitErrorsToConsole: false
});
```

## Códigos de cierre

Escucha `connection.update` y revisa `lastDisconnect?.error`. Wails exporta `DisconnectReason`:

```js
import { DisconnectReason } from '@wails/core';

sock.ev.on('connection.update', ({ connection, lastDisconnect }) => {
  if (connection !== 'close') return;

  const statusCode = lastDisconnect?.error?.output?.statusCode;
  if (statusCode === DisconnectReason.loggedOut) {
    console.error('La sesión requiere vincularse de nuevo');
  } else {
    console.warn('Cierre que puede ser recuperable:', statusCode);
  }
});
```

No todos los cierres se recuperan con la misma acción. Evita reconectar en bucle si el servidor está rechazando la sesión o si el usuario cerró sesión.

## Problemas de QR o pairing code

- Revisa que la aplicación escuche `connection.update` y no descarte sus eventos.
- Sigue los pasos de [01 — Instalación y conexión](01-instalacion-y-conexion.md) para usar QR o pairing code.
- No generes varios códigos de pairing de forma repetida; respeta la respuesta del servidor.
- Conserva el mismo AuthStore durante una reconexión recuperable.
- Si la sesión se revocó, vuelve a vincular explícitamente en lugar de reutilizar credenciales inválidas indefinidamente.

## Problemas de autenticación o bloqueo de sesión

El AuthStore impide que dos procesos escriban sobre el mismo archivo. Si aparece un error de lock:

1. Comprueba que no haya otro proceso Wails usando esa sesión.
2. Espera a que el proceso anterior termine y ejecute `auth.close()`.
3. Inspecciona el archivo de lock si el proceso murió de forma abrupta.
4. No elimines un lock activo ni modifiques el `.store` manualmente.
5. Realiza una copia de seguridad antes de cualquier reparación.

Las rutas, locks y opciones del almacén están descritos en [02 — Autenticación y sesiones](02-autenticacion-y-sesiones.md).

## Sincronización de historial y notificaciones pendientes

El historial completo puede tardar según el tamaño de la cuenta, dispositivos, conexión y datos que WhatsApp entregue. `syncFullHistory`, `shouldSyncHistoryMessage`, `emitOfflineMessages` y `maxMessageAgeToEmitMs` cambian qué eventos se procesan o emiten.

No establezcas `shouldSyncHistoryMessage: () => false` como un atajo general: Wails advierte que deshabilitar todos los tipos puede impedir obtener mapeos LID necesarios.

Las fases de inicio pueden informar sobre `history-online`, contadores y esperas de notificaciones. Distingue:

- Tiempo que tarda WhatsApp en enviar datos/marcadores.
- Tiempo empleado por Wails en decodificar/procesar nodos.
- Tiempo que emplea tu handler.
- Tiempo que tarda tu base de datos en persistir los eventos.

Si el socket parece conectado pero tu aplicación aún procesa mensajes, ese procesamiento pertenece a tu aplicación y debe medirse por separado.

## Problemas de envío de mensajes

Ante un fallo de `sendMessage`:

1. Verifica que el socket esté en estado `open`.
2. Comprueba que el JID sea válido y que el destinatario/grupo exista.
3. Revisa los metadatos del grupo y sus participantes.
4. Si es un grupo, distingue fallos de resolución PN/LID, sesiones de dispositivos y ACK.
5. Revisa el código de error y la stanza asociada, sin registrar contenido cifrado ni claves.
6. Repite la prueba con un mensaje de texto simple para aislar el tipo de contenido.

No reintentes automáticamente un mensaje sin controlar duplicados. Guarda el ID generado y decide si el error permite saber que WhatsApp no lo aceptó.

## Problemas de descarga o subida de medios

- Comprueba que el formato real concuerde con `mimetype`.
- Revisa `maxMediaDownloadSize` y `maxConcurrentUploads`.
- Para descargas grandes utiliza streams.
- Maneja errores 404/410 y el flujo de reupload cuando esté disponible.
- Comprueba que los archivos temporales se eliminen al fallar.
- Si una operación usa FFmpeg, verifica que esté instalado y accesible por PATH o por la ruta configurada.

## Problemas de grupos y JID

WhatsApp puede mostrar PN y LID para el mismo usuario y puede haber varios dispositivos por cuenta. No resuelvas manualmente un roster construyendo device JIDs. Actualiza metadatos del grupo y permite que Wails consulte los dispositivos por sus mecanismos USync.

En mensajes con `only`/`selective`, revisa la guía [06 — Relay avanzado](06-relay-avanzado.md), ya que la selección depende de resolución de alias y dispositivos.

## Problemas de llamadas

Las llamadas son experimentales. Comprueba:

- Si el ACK fue aceptado o rechazado por WhatsApp.
- Si el error es de oferta, aceptación, roster, transporte o medios.
- El resultado de `getCallMediaCapabilities()`.
- Si existen endpoints de relay y si el handshake está disponible.
- Los eventos `wa-call.error`, `wa-call.media.error`, `wa-call.media.waiting` y `wa-call.ended`.

No confundas la aceptación de una stanza con el inicio de audio/vídeo. Consulta [09 — Llamadas experimentales](09-llamadas-experimentales.md).

## Medición de memoria y rendimiento

Node expone métricas útiles para distinguir memoria del heap y memoria externa:

```js
setInterval(() => {
  const memory = process.memoryUsage();
  logger.info({
    rss: memory.rss,
    heapUsed: memory.heapUsed,
    heapTotal: memory.heapTotal,
    external: memory.external,
    arrayBuffers: memory.arrayBuffers
  }, 'process memory');
}, 60_000).unref();
```

Mide además:

- Longitud de las colas de tu aplicación.
- Latencia de handlers de `sock.ev`.
- Duración de consultas y subidas/descargas.
- Cantidad de llamadas y procesos externos activos.
- Duración de sincronización por etapa.
- Event loop delay mediante `node:perf_hooks` cuando el servicio lo requiera.

Compara resultados con la misma carga, versión de Node, cuenta y condiciones de red. Un RSS alto por sí solo no demuestra una fuga: Node puede conservar memoria para reutilizarla. Busca un crecimiento que continúe después de terminar las tareas y no vuelva a estabilizarse.

## Soporte: información que acelera el diagnóstico

Para un reporte reproducible incluye versión/commit, Node, sistema operativo, método, opciones relevantes sin secretos, stack trace redactado, fase del ciclo de conexión y pasos mínimos. No adjuntes AuthStore, sesión, tokens, claves, cookies, mensajes privados ni medios sensibles.
