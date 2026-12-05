# 08 — Grupos y comunidades

El socket incluye métodos para consultar y administrar grupos, participantes, invitaciones y comunidades. WhatsApp puede limitar algunas operaciones según el rol del usuario y las funciones habilitadas para la cuenta.

## Consultar metadatos de grupo

```js
const metadata = await sock.groupMetadata('120363000000000000@g.us');
console.log(metadata.subject, metadata.participants);
```

Los metadatos incluyen, según la respuesta, ID, asunto, creador/propietario, fechas, tamaño, modo de direccionamiento, participantes, permisos, modo de aprobación y otros campos.

Puedes proporcionar `cachedGroupMetadata` en `makeWASocket` para que el relay reutilice metadatos. Cuando implementes una caché propia, invalídala al recibir `groups.update` y `group-participants.update`. La opción `useCachedGroupMetadata` de `sendMessage`/relay puede desactivar el uso de metadatos cacheados para un envío puntual.

## Crear grupo y salir

```js
const result = await sock.groupCreate('Grupo de prueba', [
  '5215551234567@s.whatsapp.net'
]);
console.log(result);

await sock.groupLeave(result.id);
```

La creación puede devolver información parcial y los participantes pueden quedar pendientes o ser rechazados por WhatsApp según las reglas de la cuenta.

## Actualizar asunto y descripción

```js
await sock.groupUpdateSubject(groupJid, 'Nuevo asunto');
await sock.groupUpdateDescription(groupJid, 'Descripción actualizada');
```

## Actualizar participantes

```js
const result = await sock.groupParticipantsUpdate(
  groupJid,
  ['5215551234567@s.whatsapp.net'],
  'add'
);
console.log(result);
```

Las acciones habituales son `add`, `remove`, `promote` y `demote`. La API y el servidor pueden devolver resultados por participante; verifica cada estado en vez de asumir que toda la lista se aplicó.

## Consultar y administrar solicitudes de ingreso

La base expone funciones relacionadas con solicitudes de participantes y aprobación, entre ellas:

- `groupRequestParticipantsList(jid)`.
- `groupRequestParticipantsUpdate(jid, participants, action)`.
- `groupCancelMembershipRequest(jid, participants)`.
- `groupJoinApprovalMode(jid, mode)`.
- `groupMemberAddMode(jid, mode)`.

Los valores admitidos para `action` y `mode` dependen de la operación y del protocolo actual. Consulta el resultado devuelto por WhatsApp; no asumas que todos los grupos tienen el mismo modo de aprobación.

## Enlaces de invitación

```js
const code = await sock.groupInviteCode(groupJid);
console.log('Código:', code);

const inviteInfo = await sock.groupGetInviteInfo(code);
console.log(inviteInfo);
```

Otras operaciones de la base incluyen `groupRevokeInvite`, `groupAcceptInvite`, `groupRevokeInviteV4`, `groupAcceptInviteV4` y `groupGetInviteInfo`. Utiliza códigos obtenidos de WhatsApp y maneja los errores de expiración, revocación o falta de permisos.

## Configuración del grupo

La API incluye operaciones como:

- `groupSettingUpdate(jid, setting)` para ajustes de grupo compatibles.
- `groupToggleEphemeral(jid, ephemeralExpiration)` para mensajes temporales.
- `groupSetMemberLabel(jid, participantJid, label)` para etiquetas de miembros cuando esté disponible.
- `groupGetPastParticipants(jid)` para consultar participantes históricos.
- `groupAcknowledge(jid)` y operaciones asociadas a grupos enlazados.

La lista de valores exactos de `setting` debe consultarse en el código y esquema de la versión desplegada. No inventes literales a partir de nombres descriptivos.

## Grupos enlazados a comunidades

También puedes enlazar o desenlazar grupos y consultar los subgrupos:

- `groupLinkToCommunity(communityJid, groupJid)`.
- `groupUnlinkFromCommunity(communityJid, groupJid)`.
- `groupGetLinkedSubgroups(communityJid)`.
- `groupCreateSubgroup(...)`.

El orden de los argumentos debe mantenerse como indica la firma de cada método.

## Comunidades

La capa de comunidades expone funciones como:

| Método | Finalidad |
|---|---|
| `communityMetadata(jid)` | Obtener metadatos |
| `communityCreate(subject, description)` | Crear comunidad |
| `communityCreateGroup(subject, participants, parentCommunityJid)` | Crear grupo vinculado |
| `communityLeave(jid)` | Salir |
| `communityUpdateSubject(jid, subject)` | Cambiar asunto |
| `communityUpdateDescription(jid, description)` | Cambiar descripción |
| `communityLinkGroup(groupJid, communityJid)` | Enlazar grupo |
| `communityUnlinkGroup(groupJid, parentCommunityJid, removeOrphanMembers?)` | Desenlazar grupo |
| `communityFetchLinkedGroups(jid)` | Consultar grupos vinculados |
| `communityRequestParticipantsList(jid)` | Solicitudes pendientes |
| `communityRequestParticipantsUpdate(jid, participants, action)` | Gestionar solicitudes |
| `communityParticipantsUpdate(jid, participants, action)` | Gestionar participantes |
| `communityInviteCode(jid)` / `communityRevokeInvite(jid)` | Consultar/revocar invitación |
| `communityAcceptInvite(code)` | Aceptar invitación |
| `communityUpdatePicture(jid, content)` / `communityRemovePicture(jid)` | Foto de comunidad |
| `communitySettingUpdate(jid, setting)` | Configuración |
| `communityDeactivate(jid)` | Desactivar comunidad |
| `communityGetInviteInfo(code)` | Consultar invitación |
| `communityToggleEphemeral(jid, seconds)` | Mensajes temporales |
| `communityFetchAllParticipating()` | Listar comunidades participantes |
| `communityParticipantCount(jid)` | Contar participantes |
| `communitySubgroupsMex(jid)` | Consultar subgrupos mediante MEX |
| `communitySubgroupParticipantCount(jid)` | Contar participantes de subgrupo |
| `communitySubgroupSuggestions(...)` | Obtener sugerencias de subgrupo |
| `communityTransferOwnershipMex(jid, newOwnerJid)` | Transferencia de propiedad mediante MEX |

Las operaciones con sufijo `Mex` utilizan consultas internas del servicio MEX y son particularmente sensibles a cambios de WhatsApp. No se consideran API estable del protocolo.

## Otros métodos de grupo disponibles

La implementación también expone operaciones `groupQueryInfo`, `groupQueryInfoIncludeBots`, `groupQueryInfoByCode`, `groupQueryBatch`, `groupQueryInviteLink`, `groupQueryParticipating`, `groupQuerySuggested`, `groupQueryLinked`, `groupQuerySubgroups`, `groupAddParticipantsMex`, `groupSetProperty`, `groupResetInviteLinkMex`, `groupCreateMex`, `groupAllowNonAdminCreation`, `groupGetInviteInfo`, `groupPreRegAddRequests`, `groupSuggestedContacts`, `groupStoreInvitesSms`, `groupLogServerSentInvite`, `queryOnlineStatus` y `queryOnlineStatusLastSeen`.

Estas consultas pueden depender de servicios internos, permisos y experimentos de cuenta. Úsalas con validación de respuesta y tolerancia a cambios.

## PN, LID y miembros del grupo

Un participante puede aparecer con un JID PN, LID, hosted PN o hosted LID. Utiliza la identidad que devuelve Wails y evita generar manualmente los JID de dispositivos. Para mensajes selectivos y resolución por dispositivo, consulta [06 — Relay avanzado](06-relay-avanzado.md).

## Buenas prácticas

- Actualiza o invalida cachés de grupo al recibir cambios.
- Verifica el resultado por participante de una operación masiva.
- No intentes modificar grupos donde la cuenta no tiene permisos.
- Maneja errores de aprobación, invitación caducada y restricciones del servidor.
- Trata las consultas MEX y los campos experimentales como dependientes de la versión.
