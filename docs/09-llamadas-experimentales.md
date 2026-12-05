# 09 — Llamadas VoIP y medios: API experimental

> **Las llamadas de Wails son experimentales y no estables.** No se garantiza que funcionen en todos los dispositivos, cuentas, redes o versiones de WhatsApp. No las uses como servicio de telefonía crítico.

Aquí se describen los métodos que incluye esta versión. Que un método exista no significa que WhatsApp acepte la operación ni que la negociación de audio o vídeo funcione en todos los casos.

## Alcance y estabilidad

La base incluye señalización para llamadas privadas y grupales, gestión de estado, negociación de vídeo y un motor multimedia JavaScript/WASM. En esta versión, el motor reporta `groupMedia: false` y `liveWhatsAppRelayVerified: false`; el handshake de relay con WhatsApp tampoco está verificado.

La compatibilidad real depende de:

- La versión de WhatsApp y los experimentos habilitados para la cuenta.
- La clase de dispositivo vinculado y sus permisos.
- La disponibilidad de sesiones Signal y dispositivos del destinatario.
- La respuesta de ACK del servidor y los datos de relay recibidos.
- La topología de red, codecs, NAT/firewall y recursos del dispositivo.
- La capacidad actual de la capa de medios de Wails.

No se ha validado el funcionamiento completo de llamadas, audio bidireccional, vídeo ni llamadas grupales. Un cambio en el protocolo de WhatsApp puede modificar o romper estos flujos.

## Llamadas privadas

Para iniciar una llamada privada de audio:

```js
const callId = await sock.startCall('5215551234567@s.whatsapp.net');
console.log('Call ID:', callId);
```

Para vídeo:

```js
const callId = await sock.startCall('5215551234567@s.whatsapp.net', true);
```

También se puede utilizar el objeto de opciones:

```js
const callId = await sock.startCall({
  peerJid: '5215551234567@s.whatsapp.net',
  isVideo: false
});
```

`startCall` devuelve el ID de llamada. El resultado no significa que la otra persona haya aceptado la llamada ni que el audio ya esté fluyendo.

## Llamadas grupales

El inicio de una llamada grupal requiere `groupJid` y una lista de participantes:

```js
const callId = await sock.startCall({
  groupJid: '120363000000000000@g.us',
  participants: [
    '5215551234567@s.whatsapp.net',
    '5215557654321@s.whatsapp.net'
  ],
  isVideo: false
});
```

No pases un JID `@g.us` como argumento de `peerJid`. La implementación exige el formato `{ groupJid, participants }` y rechazará el uso de `peerJid` para una llamada grupal.

El servidor puede rechazar una oferta si el roster/identificadores de participantes no coincide con el estado actual del grupo. La función requiere identidades y sesiones de dispositivos válidas.

**Llamada grupal y chat de voz grupal son modalidades diferentes.** La base no expone una operación pública específica `startVoiceChat` o `joinVoiceChat`. No utilices `startCall` suponiendo que creará un chat de voz grupal silencioso.

## Atender, rechazar y finalizar

Los métodos disponibles en el socket incluyen:

```js
await sock.acceptCall(callId);
await sock.rejectCall(callId);
await sock.endCall(callId);
```

`terminateCall(callId)` también está expuesto y termina la llamada localmente mediante la señalización implementada. `destroyCalls()` finaliza todas las llamadas administradas por el gestor actual.

Para inspeccionar el estado:

```js
const call = sock.getCall(callId);
const calls = sock.getCalls();
console.log(call, calls);
```

Los eventos `wa-call.received`, `wa-call.state`, `wa-call.update`, `wa-call.ended` y `wa-call.error` informan sobre la evolución de la señalización.

## Cambiar de audio a vídeo

La API expone:

```js
const result = await sock.requestVideoUpgrade(callId);
```

El método espera el resultado de la negociación y puede resolver con estados como `timeout`, `accepted` o `rejected` según el flujo. También están disponibles:

```js
await sock.acceptVideoUpgrade(callId);
await sock.rejectVideoUpgrade(callId);
await sock.cancelVideoUpgrade(callId);
await sock.setVideoEnabled(callId, true);
```

La aceptación de una actualización de vídeo no garantiza que la fuente, el relay o la reproducción de vídeo estén operativos.

## Consultar capacidades del motor de medios

```js
const beforeLoad = await sock.getCallMediaCapabilities();
console.log(beforeLoad);

const capabilities = await sock.loadCallMediaEngine();
console.log(capabilities);
```

Antes de cargar el motor, la implementación puede devolver datos como:

```js
const capabilitiesBeforeLoad = {
  loaded: false,
  engine: 'Wails JavaScript/WASM',
  rustBuildRequiredForMedia: false,
  groupMedia: false,
  liveWhatsAppRelayVerified: false,
  videoSource: 'not-loaded',
  videoRelay: false,
  whatsAppRelayHandshake: false
};
```

Estos valores son una descripción de las capacidades reportadas por la base y el runtime disponible, no una promesa de interoperabilidad con el servidor. Consulta el resultado de `getCallMediaCapabilities()` después de cargar el motor para conocer los valores reales de esa ejecución.

## Preparar sesión de medios y relay

La base expone `prepareCallMediaSession(options)`, `setCallRelayData(callId, node)` y `attachCallMediaNegotiation(callId, negotiation)`.

Estas funciones son de nivel avanzado. Requieren los datos de negociación y relay obtenidos del flujo VoIP real. No inventes endpoints, tokens, claves ni participant JIDs: son datos efímeros y sensibles entregados por WhatsApp.

```js
const prepared = await sock.prepareCallMediaSession({
  callId,
  peerJid,
  isVideo: false
});

console.log(prepared.capabilities);
```

`attachCallMediaNegotiation` crea y asocia el canal de datos de relay mediante el runtime. La implementación la denomina negociación verificada, pero la capacidad reportada por defecto para handshake/relay de WhatsApp sigue siendo no verificada. No es un atajo para fabricar una sesión funcional.

## Audio PCM capturado por la aplicación

Para empujar audio capturado desde tu aplicación:

```js
sock.pushCallAudio(callId, pcmSamples, performance.now());
```

`pcmSamples` debe ser `Int16Array` o `Float32Array` con audio PCM mono. La sesión debe tener el motor y el plano de medios activos.

Para obtener audio reproducido:

```js
const output = new Float32Array(frameLength);
const samplesWritten = sock.pullCallAudio(callId, output);
```

`output` debe ser `Float32Array`. El método devuelve el resultado del plano de medios. La frecuencia de muestreo y tamaño de frame deben corresponder al formato esperado por el motor de esa versión; no asumas que cualquier tamaño de bloque es válido.

Para silenciar la transmisión local del motor:

```js
await sock.setCallMediaMuted(callId, true);
await sock.setCallMediaMuted(callId, false);
```

## Enviar frames de vídeo H.264

La función `sendCallVideoFrame(callId, annexBFrame, timestampUs)` espera un `Uint8Array` con una access unit H.264 en formato Annex-B y un timestamp en microsegundos:

```js
sock.sendCallVideoFrame(callId, h264AnnexBFrame, timestampUs);
```

El envío solo está disponible si `videoSend` se negoció/habilitó para esa sesión. No acepta JPEG, PNG, MP4 completo ni un frame RGB sin codificar.

## Reproducir un archivo de audio mediante FFmpeg

```js
const result = await sock.playCallAudioFile(callId, './audio.wav', {
  ffmpegPath: 'ffmpeg',
  prefillFrames: 2,
  maxBufferedFrames: 8
});
```

Opciones reconocidas en esta función:

- `ffmpegPath`: ejecutable FFmpeg (predeterminado `ffmpeg`).
- `signal`: `AbortSignal` opcional para cancelar la reproducción.
- `prefillFrames`: frames que precarga la fuente (predeterminado 2).
- `maxBufferedFrames`: máximo de frames en el buffer de fuente (predeterminado 8).

Para detenerla antes de terminar:

```js
await sock.stopCallAudioFile(callId);
```

La reproducción requiere una sesión de medios activa. El evento `wa-call.media.audio-file-finished` informa finalización y `wa-call.media.audio-file-error` informa errores.

## Reproducir un archivo de vídeo

```js
const result = await sock.playCallVideoFile(callId, './video.mp4', {
  ffmpegPath: 'ffmpeg'
});
```

La sesión debe tener vídeo de salida habilitado y el runtime debe proporcionar la fuente H.264. La función acepta opciones adicionales de la fuente implementada por el runtime; consulta la firma de la versión instalada antes de depender de ellas.

```js
await sock.stopCallVideoFile(callId);
```

## Estadísticas y cierre de medios

```js
const stats = sock.getCallMediaStats(callId);
console.dir(stats, { depth: 5 });

await sock.stopCallMedia(callId, 'application-shutdown');
```

Las estadísticas pueden incluir estado del motor, transporte, relays, número de peers y contadores del plano de medios. `stopCallMedia` libera la sesión y las fuentes asociadas.

## Enlaces de llamada

La base también expone `queryCallLink(callLinkCode, to)` y `joinCallLink(callId, callCreator, linkToken)`. Estos métodos realizan consultas/señalización de enlace, pero no sustituyen la API de creación ni garantizan que el dispositivo pueda entrar en una llamada.

## Eventos VoIP

Eventos frecuentes de la familia `wa-call.*`:

- Estado: `wa-call.received`, `wa-call.state`, `wa-call.update`, `wa-call.ended`, `wa-call.error`.
- ACK y dispositivos: `wa-call.ack`, `wa-call.device-accepted`, `wa-call.device-rejected`, `wa-call.participants`, `wa-call.receipt`.
- Medios: `wa-call.media.signal`, `wa-call.media.prepared`, `wa-call.media.ready`, `wa-call.media.active`, `wa-call.media.waiting`, `wa-call.media.ack`, `wa-call.media.error`, `wa-call.media.stopped`.
- Vídeo: `wa-call.video-state`, `wa-call.video-upgrade-request`, `wa-call.video-upgraded`, `wa-call.video-upgrade-accepted`, `wa-call.video-upgrade-rejected`, `wa-call.video-upgrade-timeout`.

Los eventos disponibles dependen de la ruta de llamada. Escucha `wa-call.error`, `wa-call.media.error` y los estados terminales para gestionar fallos.

## Limitaciones y expectativas

- La API de llamadas no es estable y puede cambiar.
- WhatsApp puede rechazar llamadas privadas o grupales según la cuenta y el estado del destinatario.
- Los métodos del motor multimedia no garantizan que el servidor entregue datos de relay adecuados.
- Audio, vídeo y llamadas grupales requieren pruebas reales por cada entorno.
- La base no expone una API de chat de voz grupal silencioso (`startVoiceChat`/`joinVoiceChat`).
- No existe garantía de compatibilidad con todos los dispositivos vinculados, sistemas operativos, redes o versiones de WhatsApp.

Antes de presentar las llamadas como una función estable, hay que validar los flujos en dispositivos, cuentas y redes reales. Los reportes con pasos para reproducir el fallo ayudan a corregirlos.
