# 07 — Eventos y almacenamiento

Los eventos del socket se reciben mediante `sock.ev`. Registra los listeners al crear el socket para no perder actualizaciones del inicio.

## Conectar listeners

```js
sock.ev.on('messages.upsert', ({ messages, type }) => {
  for (const message of messages) {
    console.log('Tipo:', type);
    console.log('Chat:', message.key.remoteJid);
    console.log('ID:', message.key.id);
  }
});
```

Los eventos son asíncronos. Evita bloquear el listener con operaciones largas. Si tu handler necesita leer/escribir base de datos, limita la concurrencia y captura los rechazos:

```js
sock.ev.on('messages.upsert', ({ messages }) => {
  void processIncomingMessages(messages).catch(error => {
    console.error('Error procesando mensajes:', error);
  });
});
```

No registres el mismo listener cada vez que reconectas sin retirar la instancia anterior; hacerlo puede duplicar respuestas, escrituras y consumo de memoria.

## Eventos principales

Los siguientes eventos se emiten en esta base. Los nombres y el payload reflejan el estado actual del código; algunos eventos especializados solo se producen cuando ocurre el flujo correspondiente.

| Evento | Uso |
|---|---|
| `connection.update` | Estado de conexión, QR, cierre y cambios de estado |
| `creds.update` | Actualizaciones del estado de autenticación; guarda con `auth.saveCreds()` |
| `messages.upsert` | Mensajes nuevos o añadidos al historial |
| `messages.update` | Cambios de mensajes, por ejemplo actualizaciones locales o recibos |
| `messages.media-retry` | Solicitudes relacionadas con reintentos de medios |
| `messages.media-update` | Cambios sobre el estado de medios |
| `messages.server-error` | Errores asociados con mensajes desde el servidor |
| `messaging-history.status` | Estado/progreso de sincronización de historial |
| `presence.update` | Presencia de usuario o participante |
| `chats.upsert` | Chats agregados |
| `contacts.update` | Actualizaciones de contactos |
| `groups.upsert` / `groups.update` | Información de grupos creada o modificada |
| `group-participants.update` | Cambios de participantes del grupo |
| `newsletter.*` | Eventos de canales/newsletters, reacciones, vistas y participantes |
| `blocklist.set` | Actualización de lista de bloqueados |
| `settings.update` | Cambios de configuración de la cuenta |
| `devices.update` | Actualización de dispositivos |
| `identity.update` | Cambios de identidad/llaves |
| `account.devices-synced` | Sincronización de dispositivos de cuenta |
| `account.dirty` | Estado de datos de cuenta que requieren sincronización |
| `receipt.batched` | Recibos agrupados |
| `wa-call.*` | Señalización, estado, historial y eventos del motor de llamadas |

Otros eventos especializados que existen en el código incluyen `messages.reaction`, `messages.delete`, `chats.delete`, `contacts.upsert`, `contacts.update`, `groups.update`, `group.join-request`, `newsletter.invite`, `newsletter.live-update`, `newsletter.pin`, `newsletter.reaction`, `newsletter.status`, `newsletter.view`, `interop.feature-update`, `interop.fbid-update`, `business.privacy-settings-sync`, `coexistence.update`, `security.alert` y `server.config`.

El payload de cada evento depende de la operación. Para una integración robusta, registra un ejemplo real de payload de la versión que despliegas y valida los campos antes de usarlos.

## `messages.upsert`

El evento recibe `{ messages, type }`. `type` distingue mensajes de notificación y mensajes añadidos, entre otros valores que puede utilizar el protocolo:

```js
sock.ev.on('messages.upsert', ({ messages, type }) => {
  if (type !== 'notify') return;

  for (const message of messages) {
    const jid = message.key.remoteJid;
    const fromMe = message.key.fromMe;
    const content = message.message;

    if (!jid || fromMe || !content) continue;
    console.log('Mensaje entrante:', jid, content);
  }
});
```

No asumas que cada evento equivale a un único mensaje. Puede contener varios mensajes, por ejemplo durante una sincronización.

## `messaging-history.set` y `messaging-history.status`

El evento `messaging-history.set` se utiliza al entregar segmentos de historial con estructuras como chats, contactos, mensajes y datos de sincronización. `messaging-history.status` informa estados del proceso.

No confundas que la conexión marque `history-online` con que tu aplicación haya terminado de persistir cada mensaje en su propia base de datos. Si necesitas saber cuándo tu persistencia terminó, implementa tu propio contador/cola de trabajo.

## Eventos de llamadas

La familia `wa-call.*` expone información de llamadas, por ejemplo:

- `wa-call.received`, `wa-call.state`, `wa-call.update`, `wa-call.ended`.
- `wa-call.error`, `wa-call.ack`, `wa-call.receipt`, `wa-call.participants`.
- `wa-call.media.signal`, `wa-call.media.ready`, `wa-call.media.error`, `wa-call.media.stopped` y otros estados del motor multimedia.
- Eventos de mejora/cambio de vídeo como `wa-call.video-upgrade-request`, `wa-call.video-upgraded`, `wa-call.video-upgrade-rejected` y `wa-call.video-upgrade-timeout`.

Los detalles se explican en [09 — Llamadas experimentales](09-llamadas-experimentales.md). No dependas de un evento concreto como contrato estable hasta que esté documentado en los tipos de la versión publicada.

## Store en memoria

`makeInMemoryStore(config)` está disponible desde la exportación principal de Wails. Escucha los eventos y mantiene chats, mensajes, contactos, metadatos de grupos, presencia y etiquetas.

```js
import makeWASocket, {
  useMultiFileAuthState,
  makeInMemoryStore
} from '@wails/core';

const auth = await useMultiFileAuthState('./session');
const sock = makeWASocket({ auth: auth.state });
const store = makeInMemoryStore({
  socket: sock,
  maxMessagesPerChat: 500
});

store.bind(sock.ev);
```

`maxMessagesPerChat` es opcional. Si es un entero positivo, el store conserva como máximo esa cantidad de mensajes por chat en su lista local. Si no se establece, el límite es `Infinity`. Este límite no elimina mensajes del servidor de WhatsApp ni de una base externa.

## Principales propiedades y métodos del store

| Propiedad/método | Descripción |
|---|---|
| `chats` | Diccionario de chats |
| `contacts` | Contactos por JID |
| `messages` | Diccionarios de mensajes por chat |
| `groupMetadata` | Metadatos cacheados de grupos |
| `presences` | Presencias conocidas |
| `labels`, `labelAssociations` | Etiquetas y asociaciones |
| `state` | Estado local básico de conexión |
| `bind(ev)` | Asocia el store a los eventos del socket |
| `loadMessages(jid, count, cursor?)` | Obtiene mensajes locales alrededor de un cursor |
| `loadMessage(jid, id)` | Obtiene un mensaje local por ID |
| `mostRecentMessage(jid)` | Último mensaje local del chat |
| `fetchImageUrl(jid, sock?)` | Consulta/cachea URL de foto de perfil |
| `fetchGroupMetadata(jid, sock?)` | Consulta/cachea metadatos del grupo |
| `fetchMessageReceipts({remoteJid,id})` | Obtiene recibos locales del mensaje |
| `getLabels()` | Devuelve el repositorio de etiquetas |
| `getChatLabels(chatId)` | Devuelve etiquetas del chat |
| `getMessageLabels(messageId)` | Devuelve IDs de etiquetas asociadas al mensaje |
| `toJSON()` / `fromJSON(json)` | Serializa/restaura el store |
| `writeToFile(path)` / `readFromFile(path)` | Persistencia local síncrona en JSON |

## Persistir el store

El store es memoria local; no reemplaza el estado de autenticación ni una base de datos de producción. Puedes exportarlo y guardarlo:

```js
store.writeToFile('./data/store.json');

// En un proceso posterior, después de crear el store:
store.readFromFile('./data/store.json');
```

`writeToFile` y `readFromFile` utilizan operaciones síncronas de filesystem. Evita ejecutarlas repetidamente en rutas críticas de mensajes grandes. Para producción conviene una persistencia propia asíncrona con lotes, transacciones y una política de retención.

## Consideraciones de memoria

- Un store sin límite de mensajes puede crecer con el uso; configura `maxMessagesPerChat` si la memoria debe estar acotada.
- El límite actual es por chat, no un límite global por bytes.
- Contactos, metadatos, etiquetas y presencia también ocupan memoria.
- No mantengas una copia adicional de cada mensaje en varias estructuras si no es necesario.
- Si necesitas todo el historial, guárdalo en una base persistente y consulta por páginas.
- Desregistra listeners y cierra los recursos cuando la aplicación finalice.
