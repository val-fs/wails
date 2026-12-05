# 01 — Instalación y conexión

## Requisitos

- Node.js 22 o superior. El proyecto comprueba este requisito en `engine-requirements.js`.
- Un entorno Node.js con soporte para WebSocket y las dependencias instaladas.
- Una cuenta de WhatsApp con posibilidad de vincular un dispositivo.
- Una ruta persistente y protegida para guardar la sesión.

El repositorio usa Yarn 4.9.2 para desarrollo. En una aplicación, instala `@wails/core` e importa desde la raíz del paquete. No importes directamente desde `src/`.

## Importaciones principales

```js
import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState
} from '@wails/core';
```

`makeWASocket` abre la conexión y devuelve el socket que utilizarás para enviar mensajes, escuchar eventos y acceder a las demás funciones de Wails.

## Primera conexión con QR

```js
import makeWASocket, {
  useMultiFileAuthState
} from '@wails/core';

const auth = await useMultiFileAuthState('./session');

const sock = makeWASocket({
  auth: auth.state,
  printQRInTerminal: true,
  syncFullHistory: false
});

sock.ev.on('creds.update', async () => {
  await auth.saveCreds();
});

sock.ev.on('connection.update', ({ connection, lastDisconnect }) => {
  if (connection === 'open') {
    console.log('Wails está conectado como:', sock.user);
  }

  if (connection === 'close') {
    console.error('Conexión cerrada:', lastDisconnect?.error);
  }
});
```

Por defecto, `printQRInTerminal` está desactivado. Las versiones oficiales recientes de Baileys dejaron de recomendar esta opción y pasaron a mostrar el QR desde `connection.update`. Wails vuelve a admitirla: si configuras `printQRInTerminal: true`, imprime el código en la terminal con `qrcode-terminal`.

Con `printQRInTerminal: false`, el evento `connection.update` sigue incluyendo el valor `qr`. Es una cadena de datos, no una imagen PNG; puedes convertirla en QR desde tu aplicación. No actives ambas formas de impresión si no quieres mostrarlo dos veces.

Después de vincular el dispositivo, WhatsApp puede cerrar esa conexión para que vuelvas a abrirla con las credenciales recién guardadas. No crees otro almacén de autenticación por cada desconexión.

## Reconexión

Una desconexión no siempre significa que la sesión haya caducado. Al reconectar, crea otro socket con el mismo estado de autenticación. Añade una espera progresiva entre intentos y evita abrir varias conexiones a la vez.

```js
import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState
} from '@wails/core';

const auth = await useMultiFileAuthState('./session');
let sock;
let reconnectTimer;
let stopping = false;

async function connect() {
  if (stopping) return;

  const currentSock = makeWASocket({
    auth: auth.state,
    printQRInTerminal: true
  });
  sock = currentSock;

  currentSock.ev.on('creds.update', () => {
    void auth.saveCreds();
  });

  currentSock.ev.on('connection.update', ({ connection, lastDisconnect }) => {

    if (connection === 'open') {
      console.log('Conectado');
    }

    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      if (sock === currentSock) sock = undefined;

      if (stopping || statusCode === DisconnectReason.loggedOut || reconnectTimer) {
        if (statusCode === DisconnectReason.loggedOut) {
          console.error('La sesión fue cerrada por WhatsApp. Hay que vincularla nuevamente.');
        }
        return;
      }

      reconnectTimer = setTimeout(() => {
        reconnectTimer = undefined;
        void connect().catch(error => console.error('Error al reconectar:', error));
      }, 1500);
    }
  });

  return currentSock;
}

await connect();

async function shutdown() {
  stopping = true;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = undefined;
  await sock?.end(new Error('Cierre solicitado por la aplicación'));
  await auth.close();
}

process.once('SIGINT', () => void shutdown());
process.once('SIGTERM', () => void shutdown());
```

Notas:

- Aumenta el tiempo entre intentos cuando haya fallos repetidos.
- No llames a `auth.close()` en una desconexión temporal; libera el almacén y su bloqueo. Hazlo cuando la aplicación deje de usar esa sesión.
- Antes de crear otro socket, cierra la instancia anterior.
- Revisa `lastDisconnect.error.output.statusCode`: solo algunos cierres requieren volver a vincular el dispositivo.

## Sesión principal y subsockets

La conexión principal usa `useMultiFileAuthState('./session')` sin `id` ni `filename`; el archivo es `./session/auth.store`. Para un subsocket, puedes usar la misma carpeta base con un `id` único. Si repites un `id`, asigna otro `filename`. Consulta [02 — Autenticación y sesiones](02-autenticacion-y-sesiones.md) para ver las rutas.

## Pairing code

También puedes vincular el dispositivo con `requestPairingCode(phoneNumber, customPairingCode?)`, sin escanear el QR.

```js
const code = await sock.requestPairingCode('5215551234567');
console.log('Código de vinculación:', code);
```

Pasa el número en formato internacional, sin `+`, espacios ni guiones. Después introduce el código en la pantalla de dispositivos vinculados del teléfono. WhatsApp puede limitar cuántos códigos se solicitan; no repitas la petición si el servidor devuelve un error o pide esperar.

`onPairingCredentials` se ejecuta cuando llega una respuesta de vinculación correcta. La persistencia de credenciales sigue haciéndose con `creds.update`; no sustituyas ese evento por el callback.

## Eventos mínimos para una aplicación

```js
sock.ev.on('creds.update', () => void auth.saveCreds());

sock.ev.on('messages.upsert', ({ messages, type }) => {
  for (const message of messages) {
    console.log(type, message.key.remoteJid, message.message);
  }
});

sock.ev.on('connection.update', update => {
  console.log('Conexión:', update.connection);
});
```

Los eventos y el store se explican en [07 — Eventos y almacenamiento](07-eventos-y-almacenamiento.md).

## Usuario conectado y JID

Cuando la conexión esté abierta, `sock.user` contiene la identidad de la cuenta vinculada. Puede aparecer como PN o LID; no asumas que todos los JID terminan en `@s.whatsapp.net`.

## Finalizar la conexión

El socket expone `end(error)` y `logout()`:

- `end(error)` cierra la conexión local. No es una orden para cerrar la cuenta de WhatsApp.
- `logout()` solicita cerrar la sesión vinculada en WhatsApp.

Para reiniciar el proceso, usa `end()` y conserva las credenciales. `logout()` desvincula la sesión. Cuando la aplicación vaya a terminar, cierra también el almacén con `auth.close()`.

## Sincronización inicial e historial

`syncFullHistory` controla la solicitud de historial completo. Si omites la opción, Wails consulta `auth.state.creds.initialFullSyncDone` y puede solicitar la sincronización si todavía no figura como completada.

Para una conexión sin historial completo, configura `syncFullHistory: false`. No devuelvas siempre `false` desde `shouldSyncHistoryMessage`: algunos eventos de sincronización contienen mapeos LID que Wails necesita para resolver identidades.

Usa `onStartupPhase` para observar el inicio y la sincronización. `history-online` indica que Wails llegó a la fase online; tu aplicación todavía puede tener eventos pendientes por procesar o guardar.

Configura el almacén de sesión antes de desplegar la aplicación. La guía [02 — Autenticación y sesiones](02-autenticacion-y-sesiones.md) explica las opciones.
