# 04 — Mensajes: envío, edición y contenido avanzado

Los ejemplos de esta página parten de un `sock` conectado y un JID obtenido de Wails, de un evento o de una consulta de WhatsApp.

## Enviar texto

```js
const sent = await sock.sendMessage('5215551234567@s.whatsapp.net', {
  text: 'Hola desde Wails'
});

console.log('ID enviado:', sent.key.id);
```

`sendMessage(jid, content, options)` genera el mensaje, prepara los medios si los hay, lo retransmite y devuelve el `WebMessageInfo` generado. El objeto devuelto contiene `key`, `message`, timestamps y otros campos disponibles para ese mensaje.

Para un grupo utiliza su JID `@g.us`:

```js
await sock.sendMessage('120363000000000000@g.us', {
  text: 'Mensaje para el grupo'
});
```

Usa los JID que devuelve Wails. WhatsApp puede identificar una cuenta mediante PN o LID, y Wails resuelve esas correspondencias.

## Responder a un mensaje

Pasa el mensaje original mediante `quoted` en las opciones:

```js
await sock.sendMessage(jid, {
  text: 'Esta es mi respuesta'
}, {
  quoted: originalMessage
});
```

`originalMessage` debe ser el objeto de mensaje recibido, normalmente uno de `messages.upsert` o recuperado del store. Mantén su `key` y `message`; no sustituyas el identificador por uno fabricado.

## Menciones

Utiliza el texto y `contextInfo.mentionedJid` cuando construyas contenido de bajo nivel. Para controlar exactamente el contenido del protocolo puedes usar `sendMessageFromContent`:

```js
const content = {
  extendedTextMessage: {
    text: 'Hola @5215551234567',
    contextInfo: {
      mentionedJid: ['5215551234567@s.whatsapp.net']
    }
  }
};

await sock.sendMessageFromContent(jid, content);
```

Los JID mencionados deben corresponder a participantes reales. La forma visual de una mención depende del cliente oficial.

## Editar un mensaje

Wails reconoce la propiedad `edit` en el contenido y genera los atributos de edición correspondientes:

```js
await sock.sendMessage(jid, {
  edit: originalMessage.key,
  text: 'Texto corregido'
});
```

WhatsApp decide si un mensaje se puede editar según el chat, el tiempo transcurrido y las reglas de la cuenta. Que `sendMessage` acepte la operación no significa que el servidor vaya a aplicarla.

## Eliminar un mensaje

Para solicitar la eliminación utiliza la clave del mensaje:

```js
await sock.sendMessage(jid, {
  delete: originalMessage.key
});
```

El código establece atributos diferentes según si el mensaje pertenece al usuario o a otro participante y si es un grupo. La posibilidad de eliminar para todos depende de las reglas de WhatsApp y del mensaje.

## Reacciones

```js
await sock.sendMessage(jid, {
  react: {
    text: '👍',
    key: originalMessage.key
  }
});
```

Para quitar una reacción, envía `text: ''` con la misma clave del mensaje.

## Reenviar

```js
await sock.sendMessage(jid, {
  forward: originalMessage
});
```

La opción `force` también es reconocida por el constructor de contenido reenviado:

```js
await sock.sendMessage(jid, {
  forward: originalMessage,
  force: true
});
```

El resultado depende de la estructura del mensaje original y de las reglas del cliente. No todos los tipos de contenido son reenviables de la misma manera.

## Mensajes de contacto

Un contacto:

```js
await sock.sendMessage(jid, {
  contacts: {
    contacts: [{
      vcard: 'BEGIN:VCARD\nVERSION:3.0\nFN:Ana\nTEL;type=CELL;type=VOICE:+5215551234567\nEND:VCARD',
      displayName: 'Ana'
    }]
  }
});
```

Varios contactos se envían como una lista de contactos:

```js
await sock.sendMessage(jid, {
  contacts: {
    displayName: 'Contactos',
    contacts: [
      { displayName: 'Ana', vcard: 'BEGIN:VCARD\nVERSION:3.0\nFN:Ana\nEND:VCARD' },
      { displayName: 'Luis', vcard: 'BEGIN:VCARD\nVERSION:3.0\nFN:Luis\nEND:VCARD' }
    ]
  }
});
```

## Ubicación

El contenido `location` se convierte en un `LocationMessage`:

```js
await sock.sendMessage(jid, {
  location: {
    degreesLatitude: 19.4326,
    degreesLongitude: -99.1332,
    name: 'Ciudad de México',
    address: 'México'
  }
});
```

Los campos adicionales dependen del esquema `WAProto` de la versión instalada.

## Mensajes efímeros

En grupos, `disappearingMessagesInChat` llama a la operación de configuración de mensajes temporales:

```js
// Activar con la duración predeterminada de WhatsApp
await sock.sendMessage(groupJid, {
  disappearingMessagesInChat: true
});

// Desactivar
await sock.sendMessage(groupJid, {
  disappearingMessagesInChat: false
});

// Configurar una duración en segundos, si WhatsApp la admite
await sock.sendMessage(groupJid, {
  disappearingMessagesInChat: 86400
});
```

En el código actual este caso especial está implementado para JID de grupo. No lo trates como un mensaje de texto normal.

## Encuestas

```js
await sock.sendMessage(jid, {
  poll: {
    name: '¿Qué día nos reunimos?',
    values: ['Lunes', 'Miércoles', 'Viernes'],
    selectableCount: 1
  }
});
```

`values` debe ser un array de opciones. `selectableCount` debe estar entre cero y la cantidad de opciones. Para una encuesta de selección múltiple aumenta ese valor.

La implementación también reconoce `type: 'quiz'`, `correctAnswer`, `endTime`, `hideParticipantName`, `allowAddOption`, `mediaPoll` y las variantes `version: 5` o `version: 6`. Algunas dependen de funciones habilitadas por WhatsApp y pueden no estar disponibles en todas las cuentas.

## Eventos de calendario

Para crear un evento, pasa una fecha de inicio como objeto `Date`:

```js
await sock.sendMessage(jid, {
  event: {
    name: 'Reunión del equipo',
    description: 'Planificación semanal',
    startDate: new Date('2026-12-10T18:00:00Z'),
    endDate: new Date('2026-12-10T19:00:00Z'),
    location: 'En línea',
    extraGuestsAllowed: true
  }
});
```

También existen campos `call: 'audio' | 'video'`, `isCancelled`, `isScheduleCall` y `messageSecret`. Si `call` se utiliza y el socket puede crear un enlace de llamada, Wails lo incorpora. La presentación y disponibilidad dependen de WhatsApp.

## Invitación a grupo

```js
await sock.sendMessage(jid, {
  groupInvite: {
    inviteCode: 'CODIGO_DE_INVITACION',
    inviteExpiration: 0,
    text: 'Únete al grupo',
    jid: groupJid,
    subject: 'Nombre del grupo'
  }
});
```

Utiliza un código vigente obtenido del flujo de invitación de grupo; no reutilices códigos caducados.

## Fijar un mensaje

```js
await sock.sendMessage(jid, {
  pin: originalMessage.key,
  type: 1,
  time: 86400
});
```

El tipo y duración deben corresponder a los valores que admita la versión de WhatsApp. Esta función se implementa como mensaje de protocolo.

## Cambiar el fondo de un grupo

`sendUpdateWallpaperGroup(jid, options)` actualiza el tema o fondo de un grupo. Solo acepta JID de grupo (`@g.us`).

Puedes elegir una de estas opciones: imagen, color, fondo animado o restablecer el fondo. No combines varios tipos en la misma llamada.

### Usar un color

```js
await sock.sendUpdateWallpaperGroup(groupJid, {
  color: 'blue'
});
```

También puedes usar `palette` en lugar de `color`. Los colores predefinidos son `pink`, `blue`, `purple`, `black`, `green`, `red`, `yellow`, `orange` y `white`. También se acepta un color hexadecimal de seis caracteres, con o sin `#`.

```js
await sock.sendUpdateWallpaperGroup(groupJid, {
  color: '#263A70'
});
```

### Usar una imagen

La opción `image` acepta un `Buffer`, un `Uint8Array`, una ruta o stream compatible con el lector de medios, o una URL HTTP/HTTPS que devuelva una imagen.

```js
import { readFile } from 'node:fs/promises';

const image = await readFile('./fondo.jpg');

await sock.sendUpdateWallpaperGroup(groupJid, {
  image
});
```

También puedes pasar una URL:

```js
await sock.sendUpdateWallpaperGroup(groupJid, {
  image: 'https://example.com/fondo.jpg'
});
```

La imagen se cifra y se sube como medio de fondo de grupo antes de enviar la actualización. La URL debe responder con un `content-type` de imagen. La descarga utiliza las opciones de red configuradas en el socket y un timeout predeterminado de 30 segundos.

### Usar un fondo animado

Pasa el identificador del fondo animado:

```js
await sock.sendUpdateWallpaperGroup(groupJid, {
  animatedWallpaperId: 'ANIMATED_WALLPAPER_ID',
  dimLevel: 0.25
});
```

También se admite el objeto `animatedWallpaper`:

```js
await sock.sendUpdateWallpaperGroup(groupJid, {
  animatedWallpaper: {
    id: 'ANIMATED_WALLPAPER_ID',
    dimLevel: 0.25
  }
});
```

`dimLevel` debe estar entre `0` y `1`. En el objeto `animatedWallpaper` también se admite `opacity`, expresado de `0` a `100`.

El identificador debe ser uno válido para WhatsApp; Wails no descarga ni crea fondos animados.

### Restablecer el fondo

```js
await sock.sendUpdateWallpaperGroup(groupJid, {
  reset: true
});
```

Esto elimina el tema personalizado del grupo.

### Opciones

| Opción | Descripción |
|---|---|
| `image` | Imagen que se utilizará como fondo |
| `color` | Nombre de color predefinido o hexadecimal |
| `palette` | Alias de `color` |
| `animatedWallpaperId` | Identificador del fondo animado |
| `animatedWallpaper` | Objeto con `id` o `animatedWallpaperId`, y `dimLevel` u `opacity` |
| `dimLevel` | Nivel de atenuación entre `0` y `1`; por defecto `0` |
| `reset` | Restablece el fondo del grupo |
| `useCachedGroupMetadata` | Permite utilizar los metadatos de grupo cacheados |
| `only` | Selección avanzada de destinatarios; utiliza el formato explicado en [06 — Relay avanzado](06-relay-avanzado.md) |

`image`, `color`/`palette`, `animatedWallpaperId` y `reset` son opciones excluyentes. La función comprueba que el JID sea de grupo y valida los datos antes de enviar el mensaje de protocolo.

## Mensajes de bajo nivel: sendMessageFromContent

Cuando necesitas controlar exactamente un objeto `proto.Message`, utiliza `sendMessageFromContent`:

```js
await sock.sendMessageFromContent(jid, {
  extendedTextMessage: {
    text: 'Contenido construido con WAProto'
  }
});
```

Esta ruta es de bajo nivel: debes construir el contenido con el nombre correcto del campo del protocolo y respetar sus tipos. Las definiciones se exportan desde `WAProto`.

## Opciones de `sendMessage`

La implementación pasa las opciones de generación al constructor del mensaje y un subconjunto al relay. Las opciones útiles confirmadas en esta base son:

| Opción | Uso |
|---|---|
| `quoted` | Mensaje original al que se responde |
| `messageId` | ID opcional para el mensaje generado; evita reutilizar IDs |
| `timestamp` | Timestamp usado al generar el mensaje; por defecto se utiliza la hora actual |
| `ephemeralExpiration` | Contexto de expiración para contenido efímero |
| `linkPreview` | Control de la previsualización de enlaces cuando el constructor la utiliza |
| `backgroundColor` | Color de fondo para los formatos compatibles |
| `font` | Fuente para los formatos que la admiten |
| `options` | Opciones HTTP para descarga/subida y preparación de contenido; las opciones del socket se combinan con las de la operación |
| `useCachedGroupMetadata` | Permite controlar el uso de metadatos de grupo cacheados en el relay |
| `selective` | Selección avanzada de destinatarios de grupo; ver [06 — Relay avanzado](06-relay-avanzado.md) |
| `only` | Selección avanzada exclusiva de destinatarios de grupo; ver [06 — Relay avanzado](06-relay-avanzado.md) |
| `statusJidList` | Lista de destinatarios para un estado, cuando se utiliza el flujo correspondiente |
| `statusPrivacy` | Datos de privacidad del estado, cuando el flujo los proporciona |
| `ai` | Marca el relay como contenido IA mediante la bandera interna `AI` |

No todas las propiedades se aplican a todos los tipos de mensaje. Las opciones desconocidas no deben asumirse como configuraciones universales.


## Opciones de `sendMessageFromContent`

`sendMessageFromContent(jid, content, options)` es una ruta de bajo nivel. En esta base utiliza las siguientes opciones:

| Opción | Finalidad |
|---|---|
| `messageId` | ID opcional del mensaje generado |
| `timestamp` | Fecha/hora del mensaje; por defecto, la hora actual |
| `ephemeralExpiration` | Expiración asociada al mensaje |
| `useUserDevicesCache` | Permite controlar el uso de la caché de dispositivos durante el relay |
| `useCachedGroupMetadata` | Permite controlar el uso de metadatos cacheados del grupo |
| `additionalAttributes` | Atributos adicionales para el nodo binario de relay |
| `additionalNodes` | Nodos adicionales del protocolo |
| `groupHistoryRecipients` | Lista especializada de destinatarios para el flujo de historial grupal |
| `groupHistoryDiagnostics` | Objeto que recibe datos de diagnóstico del cálculo de destinatarios del historial grupal |
| `selective` / `only` | Selección avanzada de destinatarios; no pueden combinarse |

`additionalAttributes`, `additionalNodes`, `groupHistoryRecipients` y `groupHistoryDiagnostics` son controles avanzados. Un atributo o nodo incorrecto puede hacer que WhatsApp rechace el mensaje. `groupHistoryRecipients` no se puede combinar con `only` ni `selective`. Para la distribución selectiva normal utiliza la guía [06 — Relay avanzado](06-relay-avanzado.md).

## Álbumes de imágenes y vídeos

Wails expone `sendAlbumMessage(jid, opts, options)`. Requiere al menos dos elementos y admite únicamente `image` y `video` en la implementación actual:

```js
const album = await sock.sendAlbumMessage(jid, {
  text: 'Viaje',
  media: [
    { type: 'image', data: { url: './media/foto-1.jpg' } },
    { type: 'image', data: { url: './media/foto-2.jpg' } },
    { type: 'video', data: { url: './media/video.mp4' } }
  ],
  delay: 500
}, {
  quoted: originalMessage
});
```

El primer elemento recibe el texto/caption. `delay` controla la pausa entre cada envío y por defecto es de 500 ms. `opts.media` debe contener por lo menos dos elementos; los datos admitidos en esta función deben tener `url` o ser un `Buffer`.

## Estados: status@broadcast

Wails usa el JID `status@broadcast` para estados. El envío de estado tiene opciones adicionales, como `statusJidList` y `statusPrivacy`, que se pasan al relay desde `sendMessage`. La audiencia y privacidad deben ajustarse a los datos esperados por WhatsApp; no asumas que una lista arbitraria evita las reglas de privacidad de la cuenta.

## Buenas prácticas

- Espera (`await`) cada envío y maneja excepciones.
- No lances miles de envíos paralelos sin limitar concurrencia.
- Guarda la clave (`sent.key`) para editar, eliminar, reaccionar o responder después.
- Usa el JID original procedente del evento o de la consulta de WhatsApp.
- Para medios consulta [05 — Medios](05-medios.md).
- Para control de distribución a dispositivos y miembros de grupos consulta [06 — Relay avanzado](06-relay-avanzado.md).
