# Wails

Wails es una biblioteca para Node.js que permite conectarse a WhatsApp Web. Parte del código y la arquitectura de [Baileys, de WhiskeySockets](https://github.com/WhiskeySockets/Baileys), y conserva los avisos de licencia y atribución correspondientes. Sobre esa base mantenemos cambios propios en conexión, autenticación, mensajería, sincronización y medios.

No queremos limitarnos a crear un fork más de Baileys y dejar el proyecto sin mantenimiento. Revisamos errores que se puedan reproducir, documentamos las funciones que añadimos y damos seguimiento a los problemas reportados. En cada actualización buscaremos mejorar Wails, sin presentar como resultado algo que todavía no hemos medido.

> **Rendimiento en evaluación:** Wails sigue en fase de prueba. Todavía no podemos asegurar que sea más rápido, que use menos memoria o que esté mejor optimizado que otras implementaciones. El resultado cambia según la carga, la cuenta, la versión de Node.js, el sistema y la red; en algunos casos puede rendir igual o peor. Las mejoras se irán midiendo y ajustando en las siguientes versiones.

Wails utiliza protocolos no oficiales de WhatsApp Web. No es un producto de WhatsApp ni de Meta. El servicio puede cambiar sin previo aviso y el uso de automatizaciones puede implicar restricciones para la cuenta.

## Funciones disponibles

- Conexión mediante WhatsApp Web y autenticación multidispositivo.
- Almacén compacto de credenciales, migración de sesiones y control de acceso al archivo.
- Envío y recepción de mensajes, medios, reacciones, recibos y actualizaciones.
- Resolución de dispositivos y compatibilidad con JID PN y LID.
- Administración de grupos, comunidades, canales, contactos y privacidad.
- Sincronización de historial y procesamiento de notificaciones pendientes.
- Cachés y almacenamiento en memoria.
- API de llamadas y procesamiento de medios. **Las llamadas siguen siendo experimentales y no tienen funcionamiento garantizado.**

## Estado de algunas funciones

| Área | Estado |
|---|---|
| Conexión y autenticación | API principal disponible. Los cambios de WhatsApp pueden afectar la conexión o exigir una nueva vinculación. |
| Mensajería | Funciones principales disponibles; WhatsApp puede rechazar envíos por sus reglas, permisos o estado de la cuenta. |
| `only` y `selective` | Opciones avanzadas de relay para grupos. Dependen de la resolución PN/LID y de los dispositivos disponibles; no garantizan privacidad ni entrega. |
| Llamadas privadas y grupales | **Experimentales.** No se garantiza su funcionamiento en todos los dispositivos, cuentas o redes. |
| Audio y vídeo de llamadas | **Experimentales.** La negociación, el relay y el entorno pueden impedir que funcionen. |
| Chat de voz grupal silencioso | No hay una API pública para iniciarlo o unirse desde esta base. No es lo mismo que una llamada grupal. |
| MEX y GraphQL internos | Experimentales y sujetos a permisos, experimentos y cambios del servidor. |
| Interoperabilidad | Parcial. Algunas funciones y la recepción de mensajes en dispositivos vinculados no están completas. |
| Rendimiento | En evaluación. No se garantiza una mejora frente a Baileys u otras bibliotecas. |

## Requisitos

- Node.js **22 o superior**.
- Una cuenta de WhatsApp que pueda vincular un dispositivo.
- Conexión WebSocket a WhatsApp Web.
- Algunas funciones de medios y llamadas pueden necesitar dependencias nativas o programas externos. Consulta [Medios](docs/05-medios.md) y [Llamadas experimentales](docs/09-llamadas-experimentales.md).

## Instalación

Instala Wails desde npm:

```bash
npm install @wails/core
```


## Importaciones

Importa desde la raíz del paquete. No dependas de rutas internas como `src/Socket/...`:

```js
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason
} from '@wails/core';
```

## Inicio rápido

La conexión principal no necesita `id` ni `filename` en `useMultiFileAuthState`. El almacén predeterminado se crea en `./session/auth.store`:

```js
import makeWASocket, { useMultiFileAuthState } from '@wails/core';

const auth = await useMultiFileAuthState('./session');
const sock = makeWASocket({
  auth: auth.state,
  syncFullHistory: false
});

sock.ev.on('creds.update', () => {
  void auth.saveCreds();
});

sock.ev.on('connection.update', ({ connection, lastDisconnect }) => {
  if (connection === 'open') console.log('Conectado como:', sock.user);
  if (connection === 'close') console.error('Conexión cerrada:', lastDisconnect?.error);
});
```

Para subsockets puedes reutilizar la carpeta base y asignar un `id` único a cada almacén. Si necesitas repetir un `id`, usa otro `filename` para evitar que dos sesiones compartan el mismo archivo. Los detalles están en [Autenticación y sesiones](docs/02-autenticacion-y-sesiones.md).

## Documentación

| Guía | Contenido |
|---|---|
| [Índice](docs/00-indice.md) | Orden de lectura y enlaces a las guías |
| [01 — Instalación y conexión](docs/01-instalacion-y-conexion.md) | Requisitos, QR, pairing code, eventos y reconexión |
| [02 — Autenticación y sesiones](docs/02-autenticacion-y-sesiones.md) | `useCompactAuthState`, alias `useMultiFileAuthState`, opciones y migración |
| [03 — Configuración de makeWASocket](docs/03-configuracion-makewasocket.md) | Opciones del socket y callbacks |
| [04 — Mensajes](docs/04-mensajes.md) | Texto, respuestas, reacciones, encuestas, ubicaciones y otros mensajes |
| [05 — Medios](docs/05-medios.md) | Imágenes, vídeo, audio, documentos, stickers y descargas |
| [06 — Relay avanzado](docs/06-relay-avanzado.md) | `relayMessage`, `only`, `selective` y dispositivos |
| [07 — Eventos y almacenamiento](docs/07-eventos-y-almacenamiento.md) | `sock.ev`, eventos y `makeInMemoryStore` |
| [08 — Grupos y comunidades](docs/08-grupos-y-comunidades.md) | Participantes, invitaciones, administración y comunidades |
| [09 — Llamadas experimentales](docs/09-llamadas-experimentales.md) | API VoIP, audio, vídeo y límites actuales |
| [10 — API adicional](docs/10-api-adicional.md) | Privacidad, newsletters, negocio, interop y utilidades |
| [11 — Seguridad y soporte](docs/11-seguridad-y-soporte.md) | Credenciales, privacidad, estado del proyecto y soporte |
| [12 — Diagnóstico y rendimiento](docs/12-diagnostico-y-rendimiento.md) | Fases de inicio, errores y medición de recursos |

## Cómo se mantiene Wails

El trabajo se centra en corregir problemas reproducibles, mantener la compatibilidad con WhatsApp Web y mejorar el uso de memoria, CPU, sincronización y transporte cuando las mediciones indiquen que hay margen. No todas las actualizaciones mejorarán todos los escenarios, y una función no se considera estable solo porque exista en el código.

Los reportes con pasos para reproducir, versiones y logs redactados ayudan a investigar los problemas. Wails busca mantener soporte y mejoras en cada actualización, aunque algunas limitaciones dependen de WhatsApp y no están bajo el control del proyecto.

Para conocer los límites de las funciones, las prácticas de seguridad y las pautas de soporte, consulta [Seguridad y soporte](docs/11-seguridad-y-soporte.md).
# wails
