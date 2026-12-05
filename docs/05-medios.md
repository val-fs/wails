# 05 — Envío, descarga y procesamiento de medios

Envía medios con `sock.sendMessage(jid, content, options)`. Los tipos principales son `image`, `video`, `audio`, `document` y `sticker`. Wails también incluye funciones para descargar y descifrar archivos recibidos.

## Entradas de medios admitidas

El lector de medios puede trabajar con distintas fuentes, entre ellas:

- `Buffer` o `Uint8Array`.
- `Readable` de Node.js, mediante `{ stream }`.
- Ruta local o URL según el resolver de streams.
- Objeto `{ url: ... }`.
- Data URI.

Ejemplos:

```js
import { readFile } from 'node:fs/promises';

const imageBuffer = await readFile('./foto.jpg');
await sock.sendMessage(jid, { image: imageBuffer });

await sock.sendMessage(jid, {
  image: { url: './foto.jpg' }
});

await sock.sendMessage(jid, {
  image: { url: 'https://example.com/foto.jpg' }
});
```

Para URLs remotas la descarga se realiza durante la preparación del mensaje. Configura timeouts y transporte HTTP conforme a [03 — Configuración de makeWASocket](03-configuracion-makewasocket.md).

## Imagen

```js
await sock.sendMessage(jid, {
  image: { url: './media/foto.jpg' },
  caption: 'Descripción de la imagen'
});
```

También puedes entregar un `Buffer`:

```js
await sock.sendMessage(jid, {
  image: await readFile('./media/foto.png'),
  caption: 'Imagen desde Buffer'
});
```

Wails prepara metadatos y miniaturas cuando el formato y las dependencias instaladas lo permiten. Para imágenes usa `image/jpeg` como `mimetype` predeterminado; puedes indicar otro tipo si corresponde.

## Vídeo

```js
await sock.sendMessage(jid, {
  video: { url: './media/video.mp4' },
  caption: 'Vídeo de ejemplo',
  mimetype: 'video/mp4'
});
```

Para enviar un vídeo como GIF, la estructura de mensaje admite el campo de protocolo `gifPlayback` cuando corresponda:

```js
await sock.sendMessage(jid, {
  video: { url: './media/animacion.mp4' },
  gifPlayback: true
});
```

La reproducción real depende del cliente oficial y del tipo de archivo aceptado. Para vídeos grandes, presta atención a la memoria y a los límites de descarga/subida del entorno.

## Audio

```js
await sock.sendMessage(jid, {
  audio: { url: './media/audio.ogg' },
  mimetype: 'audio/ogg; codecs=opus'
});
```

Para enviarlo como nota de voz/Push-to-Talk (PTT), utiliza `ptt: true`:

```js
await sock.sendMessage(jid, {
  audio: { url: './media/nota.ogg' },
  mimetype: 'audio/ogg; codecs=opus',
  ptt: true
});
```

El tipo de audio predeterminado es `audio/ogg; codecs=opus`. El procesamiento puede calcular duración u otra información del audio según el formato, las dependencias y las herramientas disponibles. No supongas que cualquier formato de audio podrá convertirse automáticamente.

## Documento

```js
await sock.sendMessage(jid, {
  document: { url: './media/informe.pdf' },
  fileName: 'informe.pdf',
  mimetype: 'application/pdf',
  caption: 'Documento adjunto'
});
```

Si se omite `fileName`, la preparación asigna `file`. El MIME predeterminado del tipo documento es `application/pdf`; proporciona el MIME correcto para el archivo real.

## Sticker

```js
await sock.sendMessage(jid, {
  sticker: { url: './media/sticker.webp' }
});
```

El tipo predeterminado es `image/webp`. Para convertir imágenes a sticker pueden requerirse herramientas opcionales, como `sharp` o Jimp, según el flujo utilizado. La base no garantiza que todas las conversiones estén disponibles en todas las instalaciones.

## Nota de vídeo (PTV)

La implementación admite `ptv: true` junto con `video`:

```js
await sock.sendMessage(jid, {
  video: { url: './media/video-nota.mp4' },
  ptv: true
});
```

Es un formato distinto del vídeo normal. La compatibilidad del archivo y la presentación final dependen del cliente de WhatsApp.

## Ver una sola vez

El constructor reconoce `viewOnce: true` para envolver contenido multimedia como mensaje de una sola visualización:

```js
await sock.sendMessage(jid, {
  image: { url: './media/temporal.jpg' },
  viewOnce: true
});
```

La implementación también interpreta `viewOnceVersion` con variantes como `v2` y `v2ext`/`v2extension`; otros valores siguen el flujo por defecto. No utilices este modo para contenido cuya retención o distribución deba controlarse por razones de seguridad: el destinatario puede capturar el contenido por otros medios.

## Miniaturas y dependencias multimedia opcionales

La generación de miniaturas puede utilizar librerías opcionales como `sharp` o Jimp. Para vídeos y ciertas operaciones de audio/vídeo puede dependerse de FFmpeg disponible en el sistema. Instala solo las herramientas necesarias para los formatos que tu aplicación procese y valida su disponibilidad al arrancar.

Algunas funciones aceptan la ruta de una herramienta externa. Por ejemplo, la reproducción de medios de llamada permite configurar `ffmpegPath`. Esto no afecta al envío habitual de imágenes, vídeos o documentos.

## Control de descargas

La opción global `maxMediaDownloadSize` limita el tamaño máximo de descarga multimedia y su valor predeterminado en esta base es 25 MiB. Configúrala explícitamente si tu aplicación requiere otro límite:

```js
const sock = makeWASocket({
  auth: auth.state,
  maxMediaDownloadSize: 50 * 1024 * 1024
});
```

Aumentar el límite puede elevar el consumo de RAM/disco y el tiempo de operación. No uses un valor ilimitado en servicios que acepten archivos de remitentes no confiables.

## Descargar medios de un mensaje recibido

`downloadMediaMessage(message, 'buffer')` descarga y devuelve un `Buffer`:

```js
import { downloadMediaMessage } from '@wails/core';

const buffer = await downloadMediaMessage(message, 'buffer');
```

También puedes solicitar un stream:

```js
const stream = await downloadMediaMessage(message, 'stream');

for await (const chunk of stream) {
  // Procesa cada chunk sin conservar todo el archivo en RAM.
}
```

El método recibe el mensaje completo, incluyendo `message.key` y `message.message`, y determina el tipo de medio a partir de su contenido.

## Descargar directamente desde el objeto de contenido

`downloadContentFromMessage` recibe el objeto del mensaje de medio y el nombre del tipo:

```js
import { downloadContentFromMessage } from '@wails/core';

const media = message.message.imageMessage;
const stream = await downloadContentFromMessage(media, 'image');

const chunks = [];
for await (const chunk of stream) chunks.push(chunk);
const buffer = Buffer.concat(chunks);
```

El tipo debe corresponder al medio que se descarga: `image`, `video`, `audio`, `document`, `sticker` y los tipos de miniatura/direct-path que implemente la versión.

## Procesamiento por stream

Para archivos grandes, procesa el stream progresivamente en vez de acumular todos los chunks. Un ejemplo de guardado:

```js
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';

const stream = await downloadMediaMessage(message, 'stream');
await pipeline(stream, createWriteStream('./descargas/archivo.bin'));
```

Verifica el tipo, el tamaño y el nombre antes de guardar. No uses el nombre proporcionado por otro usuario como ruta sin sanearlo.

## Descarga por rangos y chunks

La capa multimedia expone utilidades para descargar rangos (`startByte`, `endByte`) y procesar contenido fragmentado, además de funciones como `downloadMediaChunk` y `streamMediaChunks`. Su uso requiere conocer el esquema del mensaje y los metadatos de medios. Consulta las firmas exportadas por la versión que estás utilizando antes de construir un descargador parcial.

## Reintento de descarga y reupload

`downloadMediaMessage` puede solicitar un reupload mediante el contexto interno cuando recibe ciertos errores de recurso ausente/caducado (por ejemplo, estados HTTP 404/410). Esta capacidad depende de que el socket proporcione el contexto de reupload. No significa que cualquier URL o contenido eliminado pueda recuperarse.

## Caché de medios

La opción `mediaCache` permite proporcionar una caché compatible con los métodos `get`/`set` que se usa para datos multimedia cacheables, especialmente cuando el origen es una URL. Gestiona límites y expiración en la implementación de esa caché; no entregues una caché ilimitada para URLs arbitrarias.

## Transporte HTTP

Las descargas de medios y las URL remotas utilizan el `fetch` nativo de Node.js. Puedes configurar `options.dispatcher`, `options.headers` y `options.signal` para las solicitudes que admiten esas opciones.

En Node.js, las subidas multimedia se realizan mediante `http`/`https` y streams de archivo. Para utilizar un agente HTTP propio, configura `fetchAgent` en `makeWASocket`. Consulta [03 — Configuración de makeWASocket](03-configuracion-makewasocket.md).

## Recomendaciones de producción

- Valida MIME, extensión y tamaño antes de procesar un archivo.
- Prefiere streams a `Buffer` para contenido grande.
- Limita la concurrencia de subidas con `maxConcurrentUploads` (predeterminado: 3).
- No aumentes `maxMediaDownloadSize` sin medir RAM, disco y tiempos.
- Maneja errores de red, expiración de enlaces y reupload.
- Elimina temporales de disco incluso cuando la subida falla.
- No confíes en el `fileName` recibido de otro usuario como una ruta segura.
