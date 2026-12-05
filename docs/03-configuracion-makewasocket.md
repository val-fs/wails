# 03 — Configuración de `makeWASocket`

`makeWASocket(config)` combina los valores predeterminados con las opciones que le pases. Las tablas de esta página corresponden a la base actual; pueden cambiar en versiones posteriores.

## Configuración mínima

```js
const sock = makeWASocket({
  auth: auth.state,
  logger,
  syncFullHistory: false
});
```

## Opciones de conexión

| Opción | Predeterminado | Función |
|---|---:|---|
| `version` | `[2, 3000, 1056409569]` | Versión de WhatsApp Web que anuncia Wails. No uses un número inventado. |
| `browser` | `Browser.android('Chrome')` | Identificación de navegador/plataforma enviada durante la conexión. |
| `waWebSocketUrl` | `wss://web.whatsapp.com/ws/chat` | Endpoint WebSocket de WhatsApp Web. Cambiarlo puede impedir la conexión. |
| `connectTimeoutMs` | `30000` | Tiempo máximo de espera para conectar y para determinadas operaciones de envío. |
| `keepAliveIntervalMs` | `30000` | Intervalo de keep-alive. |
| `keepAliveMissThreshold` | `2` | Umbral de keep-alive perdido antes de considerar que la conexión falló. |
| `maxPendingQueries` | `1024` | Máximo de consultas IQ que pueden esperar respuesta simultáneamente. |
| `defaultQueryTimeoutMs` | `60000` | Tiempo de espera predeterminado para consultas. |
| `qrTimeout` | Según el flujo (60 s iniciales y 20 s para referencias siguientes si no se configura) | Tiempo entre referencias QR emitidas durante la vinculación. |
| `closeTimeoutMs` | `5000` | Tiempo de cierre del WebSocket; internamente se limita al rango 100–30.000 ms. |
| `agent` | `undefined` | Agent HTTP(S) de Node para la conexión WebSocket, si el entorno necesita uno. |
| `perMessageDeflate` | `false` | Activa/desactiva compresión WebSocket. Wails la deja desactivada por defecto. |
| `accountUseWhatsApp` | `'MESSENGER'` | Contexto de cuenta; el código también contempla el valor `'BUSINESS'` en la vinculación. |

No configures `mobile`: esta base rechaza la API móvil heredada y se conecta mediante WhatsApp Web.

## Autenticación y eventos

| Opción | Predeterminado | Función |
|---|---:|---|
| `auth` | `undefined` | Estado de autenticación con `creds` y `keys`. Debe proporcionarse para conservar una sesión vinculada. |
| `onPairingCredentials` | — | Callback asíncrono ejecutado después de recibir credenciales de pairing satisfactorias. |
| `onStartupPhase` | — | Recibe mediciones y detalles de fases de inicio. |
| `onError` / `onUnexpectedError` | — | Callbacks para errores no esperados. Si configuras ambos, `onError` tiene prioridad en el reportador. |
| `logger` | Logger Pino de Wails | Logger principal. Se recomienda entregar un logger compatible con Pino. |
| `emitErrorsToConsole` | `true` | Permite emitir errores capturados también a consola. Puede apagarse si el servicio centraliza logs. |
| `emitOwnEvents` | `true` | Controla la emisión de eventos propios de mensajes enviados por la cuenta local. |

## Mensajes y sincronización

| Opción | Predeterminado | Función |
|---|---:|---|
| `emitOfflineMessages` | `true` | Controla la emisión de mensajes offline en el flujo de recepción. |
| `maxMessageAgeToEmitMs` | `600000` | Edad máxima configurada para emitir determinados mensajes antiguos recibidos en la sincronización. |
| `syncFullHistory` | Dinámico | Si se especifica booleano, se respeta. Si se omite, Wails lo calcula a partir de `auth.creds.initialFullSyncDone`. |
| `shouldSyncHistoryMessage` | Excluye `HistorySyncType.FULL` | Callback que decide si se procesa un tipo de sincronización. Recibe `{ syncType }`. |
| `shouldIgnoreJid` | `() => false` | Callback que permite ignorar determinados JID en el procesamiento entrante. |
| `getMessage` | `async () => undefined` | Recupera un mensaje por su clave cuando se necesita en reintentos o respuestas a solicitudes. |
| `patchMessageBeforeSending` | `message => message` | Permite modificar el mensaje codificado antes de enviarlo. En grupos, el código no admite que el patch devuelva un array de mensajes por JID. |
| `markOnlineOnConnect` | `true` | Envía presencia `available` al conectar; si se desactiva, envía `unavailable`. |
| `retryRequestDelayMs` | `250` | Espera base para solicitar reintentos de mensajes. |
| `maxMsgRetryCount` | `5` | Máximo de reintentos gestionados por el administrador de reintentos. |
| `fireInitQueries` | `true` | Activa consultas iniciales del socket. |
| `transactionOpts` | `{ maxCommitRetries: 10, delayBetweenTriesMs: 3000 }` | Parámetros de reintentos para transacciones del store de claves. |
| `appStateMacVerification` | `{ patch: false, snapshot: false }` | Opciones de verificación MAC para patch y snapshot de App State. No las cambies sin conocer el efecto en la sincronización. |

**`shouldSyncHistoryMessage`:** no desactives todos los tipos de sincronización. Algunos contienen mapeos LID que se necesitan para resolver identidades; devolver siempre `false` puede dejar incompleta la sesión.

La decisión predeterminada de `syncFullHistory` no es siempre `false`: si no se define explícitamente, puede activarse cuando las credenciales indican que la sincronización inicial todavía no terminó.

## Medios, grupos y carga

| Opción | Predeterminado | Función |
|---|---:|---|
| `customUploadHosts` | `[]` | Lista de hosts adicionales para la carga de medios. |
| `maxMediaDownloadSize` | `25 * 1024 * 1024` | Límite configurado para descargas de medios gestionadas por Wails. |
| `maxConcurrentUploads` | `3` | Límite de cargas simultáneas. |
| `presenceUpdateIntervalMs` | `5000` | Intervalo usado por los flujos de actualización/renovación de presencia que lo necesitan. |
| `linkPreviewImageThumbnailWidth` | `192` | Ancho de miniatura para previews de enlaces. |
| `generateHighQualityLinkPreview` | `false` | Permite generar/cargar miniaturas de alta calidad para previews. |
| `mediaCache` | — | Caché opcional usada durante la preparación de medios cuando implementa la interfaz esperada por el código. |
| `cachedGroupMetadata` | `async () => undefined` | Callback para proporcionar metadatos de grupo previamente almacenados. |
| `useCachedGroupMetadata` | `false` | Habilita la ruta de metadatos de grupo en caché por defecto. `sendMessage` y `relayMessage` también aceptan control por operación. |
| `groupMetadataCacheTTL` | `1800000` ms | TTL utilizado para caché de metadatos de grupo. |
| `userDevicesCache` | Interno | Caché opcional de dispositivos de usuarios. Se utiliza para acelerar consultas USync. |
| `callOfferCache` | Interno | Caché opcional para ofertas de llamadas. |
| `placeholderResendCache` | Interno | Caché opcional de reenvíos de mensajes placeholder. |
| `msgRetryCounterCache` | Interno | Caché opcional de contadores de reintento. |
| `enableRecentMessageCache` | `true` | Activa el administrador de caché reciente de mensajes para reintentos. |

No entregues un `mediaCache` o caché personalizado sin verificar que implementa los métodos que utiliza el código. Para los caches de dispositivos y reintentos también se admite la interfaz requerida por la llamada concreta (`get`/`set` y, en algunos casos, `mget`/`mset`).

## Identidad y funciones complementarias

| Opción | Predeterminado | Función |
|---|---:|---|
| `countryCode` | `'US'` | Código de país predeterminado en las operaciones que lo necesitan. |
| `accountUseWhatsApp` | `'MESSENGER'` | Tipo de cuenta utilizado en partes del flujo de vinculación. |
| `masqueradeAsPrimary` | `false` | Ajuste relacionado con el comportamiento de dispositivo principal en rutas específicas. No lo actives sin un caso de uso claro. |
| `makeSignalRepository` | `makeLibSignalRepository` | Factoría de repositorio Signal. Solo reemplazar por una implementación compatible. |
| `enableAutoSessionRecreation` | `true` | Habilita el manejo automático de recreación de sesiones en la ruta de recepción. |
| `enableCallHistory` | `false` | Activa la funcionalidad de historial de llamadas cuando está disponible. |
| `reconnectOnNetworkChange` | `false` | Control de reconexión ante cambios de red en las rutas que lo implementan. |

## Ejemplo de configuración de producción

```js
const sock = makeWASocket({
  auth: auth.state,
  logger,
  connectTimeoutMs: 30_000,
  keepAliveIntervalMs: 30_000,
  defaultQueryTimeoutMs: 60_000,
  maxPendingQueries: 1024,
  syncFullHistory: false,
  markOnlineOnConnect: true,
  emitOfflineMessages: true,
  emitOwnEvents: true,
  maxMediaDownloadSize: 25 * 1024 * 1024,
  maxConcurrentUploads: 3,
  perMessageDeflate: false,
  onStartupPhase: phase => logger.info({ phase }, 'Wails startup')
});
```

## Opciones de operación que no deben confundirse

Algunos controles existen tanto en la configuración general como en una llamada particular. Por ejemplo, `useCachedGroupMetadata` puede configurarse para el socket o pasarse a `sendMessage`/`relayMessage`. La opción por operación permite ajustar una única llamada sin cambiar la política de toda la sesión.

Evita copiar todas las opciones en cada aplicación. Comienza con valores predeterminados, cambia solo las que necesitas y mide el efecto. Para detalles de envío consulta [Mensajes](04-mensajes.md), [Medios](05-medios.md) y [Relay avanzado](06-relay-avanzado.md).
