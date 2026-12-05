# 06 — Relay avanzado: `only` y `selective`

> `only` y `selective` son opciones avanzadas de Wails. Dependen de los JID, los mapeos PN/LID, los dispositivos que se puedan resolver y la respuesta de WhatsApp. No garantizan entrega ni añaden privacidad frente al servidor. Pruébalas en grupos controlados antes de usarlas en producción.

`relayMessage(jid, message, options)` es la capa de entrega de bajo nivel de Wails. Normalmente una aplicación utiliza `sendMessage`; se recurre a `relayMessage` cuando ya se construyó un objeto `proto.Message` y se necesita controlar atributos, nodos adicionales o el conjunto de destinatarios.

`sendMessage` y `sendMessageFromContent` aceptan `only` y `selective` para preparar el envío a determinados miembros o dispositivos de un grupo.

## Diferencia entre las opciones

Ambas utilizan el mismo formato de selección:

```js
const selection = {
  type: 'include', // o 'exclude'
  users: ['5215551234567@s.whatsapp.net', '5215557654321@s.whatsapp.net']
};
```

- `type: 'include'`: trabaja con la lista declarada de usuarios/dispositivos como selección permitida.
- `type: 'exclude'`: parte del conjunto del grupo y excluye los usuarios/dispositivos indicados.
- `only` activa el modo de entrega restringida propio de Wails para la selección indicada.
- `selective` aplica la selección avanzada a la entrega de grupo sin activar el modo `only`.

No son dos alias intercambiables. El código marca internamente el mensaje `only` con metadatos distintos y guarda el modo utilizado para gestionar ciertos reintentos de distribución de Sender Key. Utiliza `only` únicamente cuando necesitas ese modo de entrega restringida; utiliza `selective` para la selección normal de destinatarios.

## Restricciones

1. Se pueden utilizar únicamente con mensajes enviados a un JID de grupo (`@g.us`).
2. `only` y `selective` no se pueden utilizar al mismo tiempo.
3. `users` debe ser un array de JID válidos.
4. `type` debe ser exactamente `include` o `exclude`.
5. Una selección `include` no puede tener un array `users` vacío.
6. Los destinatarios se normalizan y resuelven mediante los mapeos PN/LID y la información de dispositivos. No fabriques JID de dispositivo.
7. `groupHistoryRecipients` no se puede combinar con la selección selectiva de grupo en el mismo relay.

Wails valida los parámetros. La operación falla si recibe JID inválidos o no puede resolver los dispositivos necesarios.

## Ejemplo: incluir participantes determinados

```js
await sock.sendMessage(groupJid, {
  text: 'Mensaje dirigido a la selección configurada'
}, {
  selective: {
    type: 'include',
    users: [
      '5215551234567@s.whatsapp.net',
      '5215557654321@s.whatsapp.net'
    ]
  }
});
```

Esta selección se resuelve en la capa de dispositivos; la lista no debe contener identificadores creados manualmente ni datos de otro grupo.

## Ejemplo: excluir participantes determinados

```js
await sock.sendMessage(groupJid, {
  text: 'Mensaje con exclusiones configuradas'
}, {
  selective: {
    type: 'exclude',
    users: ['5215551234567@s.whatsapp.net']
  }
});
```

La lista excluida se aplica a los alias/dispositivos que Wails logra resolver a partir del estado disponible. Si una identidad no está mapeada, no debes asumir que la exclusión se aplicó correctamente.

## Ejemplo de `only`

```js
await sock.sendMessage(groupJid, {
  text: 'Mensaje en modo only'
}, {
  only: {
    type: 'include',
    users: ['5215551234567@s.whatsapp.net']
  }
});
```

`only` marca el mensaje para el comportamiento de entrega restringida que implementa Wails. En el código actual también se registra el modo asociado en el almacén de claves para gestionar reintentos posteriores. No lo interpretes como una garantía de confidencialidad frente a capturas, reenvíos o modificaciones del cliente.

## Uso directo de relayMessage

Si construyes un mensaje a nivel de `WAProto`, puedes llamar a `relayMessage` directamente:

```js
import { proto } from '@wails/core';

const message = proto.Message.create({
  extendedTextMessage: {
    text: 'Mensaje construido a nivel de protocolo'
  }
});

await sock.relayMessage(groupJid, message, {
  selective: {
    type: 'include',
    users: ['5215551234567@s.whatsapp.net']
  }
});
```

El contenido debe ser un mensaje compatible con el esquema de WhatsApp. Si no necesitas controlar el `proto.Message`, es preferible `sendMessage`.

## Opciones adicionales de relay

La firma actual acepta, entre otras, estas opciones:

| Opción | Descripción |
|---|---|
| `messageId` | ID de mensaje que se va a enviar; si se omite, Wails genera uno |
| `participant` | Contexto de participante utilizado en flujos específicos de reenvío/retry |
| `isSecret` | Marca de envío que afecta el fan-out a dispositivos |
| `protected` | Marca de protección y comportamiento de fan-out |
| `me` | Control de envío a la propia cuenta en los flujos que lo utilizan |
| `additionalAttributes` | Atributos adicionales del nodo de mensaje |
| `additionalNodes` | Nodos binarios adicionales |
| `useUserDevicesCache` | Controla el uso de la caché de dispositivos; por defecto se utiliza salvo `false` |
| `useCachedGroupMetadata` | Controla el uso de metadatos de grupo cacheados; por defecto se utiliza salvo `false` |
| `groupHistoryRecipients` | Destinatarios del flujo de historial de grupo; no combinar con selección selectiva |
| `groupHistoryDiagnostics` | Datos de diagnóstico del cálculo de destinatarios de historial de grupo |
| `statusJidList` | Lista de destinatarios del flujo de estados |
| `statusPrivacy` | Datos de privacidad del estado |
| `readAttrs` | Modo interno para leer/obtener atributos en determinados flujos |
| `selective` | Selección avanzada para grupos |
| `only` | Modo de destinatarios restringidos de grupo |
| `AI` | Marca de relay relacionada con contenido IA |

No todas las opciones son adecuadas para aplicaciones comunes. `additionalAttributes`, `additionalNodes`, `readAttrs`, `participant` y `groupHistoryDiagnostics` son opciones avanzadas: un uso incorrecto puede generar nodos no aceptados por WhatsApp o interferir con reintentos.

## PN, LID y dispositivos

WhatsApp puede identificar al mismo participante mediante JID telefónico (PN) y JID LID. Una cuenta puede tener varios dispositivos vinculados. Wails normaliza identidades y usa los mapeos disponibles para determinar los destinatarios.

Por este motivo:

- Utiliza los JID de participantes que devuelve el grupo o la sesión.
- No asumas que cada usuario tiene un único dispositivo.
- No construyas sufijos `:device` manualmente.
- Si una selección falla porque no hay dispositivos para un usuario, revisa que el grupo esté actualizado y que Wails tenga las correspondencias de identidad necesarias.
- Una selección no evita las restricciones de privacidad ni políticas del servidor.

## Efectos sobre Sender Key y reintentos

La implementación puede forzar una nueva distribución de Sender Key al procesar un mensaje selectivo y registra durante un periodo limitado el modo utilizado para tratar determinados reintentos. El modo `only` y el modo `selective` no se tratan idénticamente al construir la información adicional de un reintento.

No modifiques manualmente el almacén de claves `selective-group-message`. Es una estructura interna utilizada para que Wails pueda mantener coherencia entre el modo de entrega inicial y la recuperación de un mensaje.

## Recomendaciones

- Prueba primero en un grupo controlado.
- Comienza con listas `include` pequeñas y verificables.
- Maneja los errores de resolución de participantes/dispositivos.
- Evita combinar esta funcionalidad con operaciones internas de historial.
- No presentes `only`/`selective` como una función de seguridad criptográfica adicional ni como una garantía de entrega privada.
- Para mensajería habitual, deja que `sendMessage` utilice el fan-out estándar de grupo.
