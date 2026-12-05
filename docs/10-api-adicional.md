# 10 — API adicional de Wails

Además de mensajes, medios y grupos, el socket incluye métodos de privacidad, perfiles, newsletters, funciones de negocio, interoperabilidad y consultas internas. Varias de estas operaciones usan MEX o GraphQL de WhatsApp y dependen de la versión, la cuenta y los experimentos habilitados.


## Métodos base del socket

El socket compuesto conserva métodos de bajo nivel que pueden ser útiles para integraciones especializadas:

| Método | Finalidad |
|---|---|
| `waitForConnectionUpdate(predicate)` | Esperar una actualización de conexión que cumpla una condición |
| `waitForSocketOpen()` | Esperar la apertura del transporte |
| `waitForMessage(tag)` | Esperar una respuesta asociada a una etiqueta de consulta |
| `query(node, timeout?)` | Enviar una consulta binaria/IQ y esperar respuesta |
| `sendNode(node)` | Enviar un nodo binario |
| `sendRawMessage(data)` | Enviar datos crudos por el transporte |
| `onWhatsApp(jids)` | Consultar disponibilidad/registro de JID mediante USync |
| `executeUSyncQuery(query)` | Ejecutar consulta USync de bajo nivel |
| `sendReceipt(jid, participant?, messageIds, type?)` / `sendReceipts(...)` | Enviar recibos de mensajes |
| `readMessages(keys)` | Marcar mensajes como leídos según sus claves |
| `updateMediaMessage(message)` | Actualizar/reparar el contenido de un mensaje multimedia cuando el flujo de retry lo permite |
| `refreshMediaConn()` | Actualizar información de conexión multimedia |
| `profilePictureUrl(jid, type?)` | Consultar URL de foto de perfil |
| `updateProfilePicture(jid, content)` / `removeProfilePicture(jid)` | Actualizar o eliminar foto de perfil |
| `sendPresenceUpdate(type, jid?)` | Enviar presencia |
| `chatModify(mod, jid)` | Aplicar una modificación soportada del chat |
| `fetchStatus(jid)` | Consultar estado de un usuario |
| `fetchBlocklist()` / `updateBlockStatus(jid, action)` | Consultar o cambiar bloqueo |
| `logout()` / `end(error?)` | Cerrar sesión en WhatsApp o cerrar transporte local |

Algunas funciones adicionales se agregan por composición de módulos y pueden cambiar entre releases. Las firmas de bajo nivel deben verificarse en el código/tipos de la versión exacta antes de depender de ellas. `query`, `sendNode` y `sendRawMessage` no son sustitutos recomendados de métodos de alto nivel: un nodo incorrecto puede cerrar la conexión o provocar rechazo del servidor.

## Gestión de chats y preferencias

La capa de chats expone `chatModify(mod, jid)` para modificaciones de bajo nivel y helpers de más alto nivel. Entre los helpers disponibles están:

- `markChatAsUnread(jid, lastMessages)`.
- `setChatEphemeral(jid, duration)`.
- `silenceChat(jid, silent?, until?)`.
- `clearChat(jid, lastMessages)`.
- `pinChat(jid, pinned?)`.
- `starMessages(jid, messageIds, starred?)`.
- `toggleFavorite(jid, isFavorite?)`.
- `muteContactStatus(jid, muted?)`.
- `setChatNote(jid, note)` y `deleteChatNote(jid)`.
- `updateChatLock(jid, locked)`.
- `updateChatWallpaper(jid, wallpaper)`.
- `updateChatMediaVisibility(jid, visibility)`.
- `deleteCallLog(callId, jid?)`.
- `setQuickReply(text, shortcut)`, `addOrEditQuickReply(quickReply)` y `removeQuickReply(timestamp)`.
- `renameAIThread(jid, title)`, `pinThreadMessage(jid, messageId, pinned?)`, `updatePrivateProcessingSetting(enabled)` y `updateAIFeatures(status?, replyMode?)`, donde `status` admite `enabled`, `enabled_has_learning` o `disabled`, y `replyMode` admite `muted`, `ai_agent` o `suggestions`.
- `updateBioPrivacy(value)`, `blockBot(botJid)`, `unblockBot(botJid)`, `getBotProfile(botJid)` y `fetchBotProfiles(jids)`.
- `reorderLabels(sortedLabelIds)`.

`chatModify` envía modificaciones de App State/protocolo. Los valores deben respetar el esquema de la versión instalada. Los helpers son preferibles a construir el objeto `mod` manualmente.

## Contactos y etiquetas

La API incluye `addOrEditContact(jid, contact)`, `removeContact(jid)`, `addLabel(jid, labels)`, `addChatLabel(jid, labelId)`, `removeChatLabel(jid, labelId)`, `addMessageLabel(jid, messageId, labelId)` y `removeMessageLabel(jid, messageId, labelId)`. Para consultar las etiquetas mantenidas por el store utiliza `getLabels()`, `getChatLabels(chatId)` y `getMessageLabels(messageId)` en `makeInMemoryStore`.

## Contactos y perfiles

La conexión puede emitir `contacts.upsert` y `contacts.update`. También existen `addOrEditContact`, `removeContact`, `profilePictureUrl`, `updateProfilePicture`, `removeProfilePicture`, `updateProfileName`, `updateProfileStatus` y `getBusinessProfile`, además de operaciones de privacidad. La forma más fiable de obtener un contacto es utilizar los datos recibidos de la cuenta o consultar la API correspondiente; no construyas un contacto suponiendo que el número siempre equivale a un único JID.

## Privacidad

El socket expone, entre otros, estos métodos:

- `getPrivacySettings(jid, features?)`.
- `setPrivacySetting(feature, setting)`.
- `updatePrivacyContactList(feature, setting, jids)`.
- `getPrivacyContactList(feature, setting)`.
- `updateTextStatus(text, emoji?)`.
- `getTextStatusList(jids, lastUpdateTime?)`.
- `updateUserStatus(status)`.
- `fetchUserPictureInfo(jid)`.
- `setProfilePictureMex(imageBase64, type?)`.
- `getTrustedDevices()`, `addTrustedDevice(deviceId, deviceName)`, `untrustTrustedDevice(deviceId, reason?)` y `deleteTrustedDevice(deviceId)`.
- `accountLogin(phoneNumber)`, `accountLogout(phoneNumber, enabledBiometric?)`, `addMultiAccountLink(phoneNumber)` y `revokeMultiAccount(accountJid)`.
- `linkedProfilesSet(profiles)`, `linkedProfilesRemove(types)` y `linkedProfilesUpdate(profiles)`.

También se exponen controles especializados de privacidad: `updateDisableLinkPreviewsPrivacy(value)`, `updateRelayAllCallsPrivacy(value)`, `updateCallPrivacy(value)`, `updateMessagesPrivacy(value)`, `updateLastSeenPrivacy(value)`, `updateOnlinePrivacy(value)`, `updateProfilePicturePrivacy(value)`, `updateStatusPrivacy(value)`, `getStatusPrivacy()` y `setStatusPrivacy(type, jids?, customLists?)`, `updateReadReceiptsPrivacy(value)`, `updateGroupsAddPrivacy(value)` y `updateDefaultDisappearingMode(seconds)`. Los valores admitidos dependen del protocolo y se deben verificar en el código de la versión utilizada.

También existen utilidades de administración/consulta: `fetchMobileConfig(apiVersion?, epRefreshId?, flags?)`, `notifyPushName(groupJid, participants)`, `contactIntegrityQuery(jids, useCase?)`, `bizIntegrityQuery(jids)`, `migrateBlocklistLid(jids, dhash?, dirtyAck?)` y `qrCodeScan(qrData)`. Algunas son de bajo nivel y no están pensadas para el flujo habitual de una aplicación.

Estas llamadas pueden modificar ajustes sensibles de la cuenta. Verifica los valores admitidos por la versión actual de WhatsApp y maneja errores de permisos. Muchas operaciones se implementan mediante MEX, no como una API pública oficial de WhatsApp.

## Newsletters y canales

La base incluye una API de newsletters. Entre los métodos disponibles están:

- `newsletterCreate(name, description?)`.
- `newsletterUpdate(jid, updates)`.
- `newsletterSubscribers(jid)`.
- `newsletterMetadata(type, key)` y `newsletterDehydrated(type, key, options?)`.
- `newsletterFollow(jid)`, `newsletterUnfollow(jid)`, `newsletterMute(jid)`, `newsletterUnmute(jid)`.
- `newsletterUpdateName(jid, name)`, `newsletterUpdateDescription(jid, description)`.
- `newsletterUpdatePicture(jid, content)`, `newsletterRemovePicture(jid)`.
- `newsletterReactMessage(jid, serverId, reaction)`.
- `newsletterFetchMessages(jid, count, since?, after?)`.
- `newsletterGetServerId(jid, messageId, limit?)`.
- `subscribeNewsletterUpdates(jid)`.
- `newsletterAdminCount(jid)` y `newsletterAdminCapabilities(jid)`.
- `newsletterChangeOwner(jid, newOwnerJid)`, `newsletterDemote(jid, userJid)` y `newsletterPromoteAdmin(jid, userJid)`.
- `newsletterDelete(jid)`, `newsletterUpdateCategory(jid, category)` y `newsletterUpdateSettings(jid, settings)`.
- `newsletterViewStats(jid, serverId)`, `newsletterSendPost(jid, content)`, `newsletterRevokeMessage(jid, serverId)`, `newsletterPinMessage(jid, serverId, durationSecs?)` y `newsletterUnpinMessage(jid, serverId)`.
- También existen operaciones de preguntas, respuestas y recibos de visualización en la API de newsletter.

Ejemplo de consulta de metadatos:

```js
const metadata = await sock.newsletterMetadata('JID', 'clave-o-enlace');
console.log(metadata);
```

La firma `type`/`key` y la forma de la clave dependen del tipo de consulta. No asumas que un identificador de grupo `@g.us` equivale a un JID de newsletter.

## Funciones de negocio

La capa business expone funciones para catálogo, productos, colecciones, pedidos y perfil de negocio. Entre ellas se encuentran:

- `getOrderDetails(orderId, tokenBase64)`.
- `getLinkedAccounts()` y `getBusinessEligibility(features?)`.
- `getCatalog({ jid, limit, cursor })` y `getCollections(jid, limit?)`.
- `productCreate(create)`, `productUpdate(productId, update)`, `productDelete(productIds)`.
- `catalogCreate(input)`, `collectionCreate(input)`, `collectionUpdate(input)`, `collectionsDelete(input)`.
- `productAppeal` y `collectionAppeal`.
- `ctwaAdAccountGetAccessTokenAndSessionCookies`.
- `updateBussinesProfile`, `updateCoverPhoto`, `removeCoverPhoto`.

Los nombres exactos, parámetros y modelos de respuesta son los del código de la versión instalada. Revisa la firma antes de integrarlos. Las operaciones comerciales pueden requerir cuenta de empresa, catálogo autorizado y permisos específicos.

## Interoperabilidad y cuentas vinculadas

La API incluye operaciones de interoperabilidad y perfil vinculado, además de eventos como `interop.feature-update` y `interop.fbid-update`. Su disponibilidad depende de la cuenta y del servicio. Los métodos y sus payloads pueden cambiar cuando WhatsApp modifica esa función.


### Métodos de interoperabilidad

En la capa de interop existen operaciones como `fetchIntegrators`, `acceptInteropTOS`, `optInIntegrators`, `optOutIntegrators`, `resolveInteropUsers`, `resolveInteropUser`, `getReachabilitySettings`, `setReachabilitySettings`, `updateInteropBlockStatus`, `reportInteropSpam`, `trustInteropContact`, `initInterop`, `resetInteropSession`, `createInteropGroup`, `leaveInteropGroup`, `addParticipantsToInteropGroup`, `queryInteropGroupInfo`, `updateInteropPrivacySetting`, `updateInteropPrivacySettingWithContactList`, `queryInteropPrivacySettings` y `getInteropGroupAddPrivacy`.

**Limitación de esta versión:** la recepción de mensajes de contactos interop (por ejemplo, BirdyChat/Haiket) todavía no funciona de extremo a extremo en dispositivos vinculados. El opt-in y algunos envíos pueden funcionar, pero los mensajes entrantes pueden no llegar al dispositivo vinculado. No cuentes con interop como una función completa.

## GraphQL y MEX

El socket incluye métodos para ejecutar consultas WWW GraphQL, Facebook GraphQL y WAMO/MEX. También hay métodos especializados relacionados con IA, memorias, grupos y newsletter.

Estas operaciones no son una API genérica estable: pueden depender de IDs de consulta internos, campos, permisos, experimentos y rutas que WhatsApp cambia sin aviso. No publiques un endpoint MEX/GraphQL como contrato estable salvo que lo mantengas y pruebes expresamente.

## Perfil, fotos y metadatos

La capa base también ofrece operaciones de consulta y actualización de fotos/perfiles, catálogo, grupos y canales. Utiliza las funciones de alto nivel en lugar de construir manualmente nodos binarios si existe un método que cubre el caso.

## Utilidades exportadas

El índice principal reexporta utilidades de distintos módulos. Entre las categorías disponibles se encuentran:

- JID y codificación binaria (`WABinary`).
- Generación/inspección de mensajes (`generateWAMessage`, `generateWAMessageFromContent`, `getContentType`, `normalizeMessageContent`, `extractMessageContent`).
- Descarga/preparación de medios (`prepareWAMessageMedia`, `downloadContentFromMessage`, `downloadMediaMessage`, `getStream`, `toBuffer`, `toReadable`).
- Caché de claves (`makeCacheableSignalKeyStore`).
- Auth compacta (`useCompactAuthState`, alias `useMultiFileAuthState`).
- Esquemas de protocolo (`WAProto`).

El índice `lean` ofrece un conjunto reducido de exportaciones para consumidores que no necesitan toda la superficie del paquete. Revisa `src/lean.js` de la versión instalada para ver el conjunto exacto.

## Cómo decidir si utilizar estas APIs

- Prefiere métodos de alto nivel documentados sobre consultas MEX/GraphQL directas.
- Verifica las capacidades de la cuenta antes de ejecutar acciones administrativas.
- Valida las respuestas: el servidor puede devolver resultados parciales.
- Maneja `Boom`/errores de red y códigos de estado.
- Aísla el código que usa APIs internas detrás de un adaptador propio para poder cambiarlo cuando WhatsApp modifique el protocolo.
