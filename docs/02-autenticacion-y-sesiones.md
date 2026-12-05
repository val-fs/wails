# 02 — Autenticación y sesiones

Wails guarda las credenciales y las claves de Signal en un almacén compacto. El archivo utiliza registros transaccionales para conservar los cambios y recuperarse de cierres inesperados.

## Conexión principal: sin `id` ni `filename`

Para la conexión principal no necesitas pasar `id` ni `filename` en las opciones. El uso recomendado es:

```js
import { useMultiFileAuthState } from '@wails/core';

const auth = await useMultiFileAuthState('./session');
const { state, saveCreds, close } = auth;
```

La ruta del archivo será:

```text
./session/auth.store
```

`./session` es la carpeta base y `auth.store` es el nombre predeterminado. Para la sesión principal no hace falta añadir `id` ni `filename`.

## Uso con `makeWASocket`

```js
import makeWASocket, { useMultiFileAuthState } from '@wails/core';

const auth = await useMultiFileAuthState('./session');
const sock = makeWASocket({
  auth: auth.state,
});

sock.ev.on('creds.update', () => {
  void auth.saveCreds();
});
```

`auth.state` contiene:

- `creds`: credenciales de la sesión.
- `keys.get(type, ids)`: recupera claves de Signal.
- `keys.set(data)`: guarda o elimina claves de Signal.

`saveCreds()` guarda las credenciales actuales. Llámalo desde `creds.update` para conservar los cambios que lleguen durante la sesión.

`close()` espera las escrituras pendientes, cierra el archivo y libera el bloqueo. Úsalo cuando termines de utilizar la sesión, no entre una desconexión temporal y su reconexión.

## Crear subsockets en la misma carpeta

Puedes reutilizar el directorio base `./session`, pero cada almacén independiente debe tener una ruta distinta. Para crear un subsocket utiliza un `id` único:

```js
const mainAuth = await useMultiFileAuthState('./session');

const subAuth = await useMultiFileAuthState('./session', {
  id: 'subsocket-01'
});
```

Las rutas resultantes son:

```text
./session/auth.store
./session/subsocket-01/auth.store
```

El `id` crea una subcarpeta dentro del directorio base. Usa un valor distinto para cada sesión independiente y conserva ese mismo valor entre reinicios para volver a abrir el almacén.

## Reutilizar un mismo `id` con otro subsocket

Si necesitas utilizar el mismo `id` para otro subsocket independiente, especifica un `filename` diferente. Así evitas abrir o sobrescribir el mismo archivo `auth.store`:

```js
const subAuthA = await useMultiFileAuthState('./session', {
  id: 'subsocket-01'
});

const subAuthB = await useMultiFileAuthState('./session', {
  id: 'subsocket-01',
  filename: 'auth-subsocket-b'
});
```

Las rutas resultantes son:

```text
./session/subsocket-01/auth.store
./session/subsocket-01/auth-subsocket-b.store
```

Regla práctica:

- Conexión principal: `useMultiFileAuthState('./session')`.
- Subsockets con almacenes distintos: mismo directorio base y un `id` único por almacén.
- Varios almacenes bajo el mismo `id`: utiliza un `filename` distinto para cada uno.
- Nunca abras dos procesos independientes para escribir el mismo archivo de sesión.

No compartas el mismo par `id` y `filename` entre cuentas distintas. Wails identifica el almacén por su ruta final; si la misma ruta ya está abierta en el proceso, devuelve la instancia existente.

## `useCompactAuthState(directory, options)`

`useCompactAuthState` es el nombre explícito de la implementación del almacén compacto. Acepta el mismo directorio base y las mismas opciones que `useMultiFileAuthState`:

```js
import { useCompactAuthState } from '@wails/core';

const auth = await useCompactAuthState('./session');
```

## `useMultiFileAuthState(directory, options)`

En esta versión, `useMultiFileAuthState` es un alias de `useCompactAuthState`. El nombre se mantiene por compatibilidad con proyectos que ya usan Baileys, pero **no crea un JSON por cada clave**: ambas funciones utilizan el mismo archivo compacto `.store` y aceptan las mismas opciones.

## Opciones disponibles

| Opción | Tipo | Predeterminado | Descripción |
|---|---|---|---|
| `id` | `string` | `undefined` | Subdirectorio/nombre lógico de la sesión dentro del directorio base. Se valida como segmento de ruta seguro. |
| `filename` | `string` | `'auth'` | Nombre base del archivo. El almacén termina en `.store`. |
| `migrateLegacyFiles` | `boolean` | Automático | Migra archivos JSON heredados. Por defecto se activa cuando `filename` es `auth`; se puede forzar o desactivar. |
| `compactAuthStore` | `boolean` | `true` | Ejecuta mantenimiento/compactación al abrir la sesión. `false` omite ese mantenimiento de inicio. |
| `compactThresholdBytes` | `number` | 16 MiB | Umbral del log para compactación automática durante escrituras. Los valores configurados se normalizan y tienen un mínimo interno de 1 MiB. |
| `authStoreCompactMinimumBytes` | `number` | 4 MiB | Tamaño mínimo del archivo para realizar la compactación inicial si se cumplen las demás condiciones. |
| `authStoreCompactMinimumWasteBytes` | `number` | 1 MiB | Cantidad mínima de bytes obsoletos para justificar la compactación inicial. |
| `authStoreCompactMinimumWasteRatio` | `number` | `1.15` | Relación mínima entre tamaño del log y datos vivos para compactar al abrir. |
| `onStartupPhase` | `function` | — | Recibe eventos de cada fase del arranque del almacén. |
| `logger` | Logger compatible con Pino | — | Logger usado para reportar errores del almacén. |
| `onError` | `function` | — | Callback de errores del almacén. |
| `emitErrorsToConsole` | `boolean` | `false` | Permite que los errores capturados por este flujo se emitan también a consola. |

Ejemplo con una sesión secundaria y opciones de mantenimiento:

```js
const auth = await useMultiFileAuthState('./session', {
  id: 'subsocket-01',
  filename: 'auth-subsocket-b',
  migrateLegacyFiles: true,
  compactAuthStore: true,
  compactThresholdBytes: 24 * 1024 * 1024,
  authStoreCompactMinimumBytes: 8 * 1024 * 1024,
  authStoreCompactMinimumWasteBytes: 2 * 1024 * 1024,
  authStoreCompactMinimumWasteRatio: 1.2,
  onStartupPhase: phase => {
    console.log('[AuthStore]', phase);
  }
});
```

No es necesario reducir agresivamente los umbrales. La compactación es mantenimiento del log, no una operación que deba ejecutarse en cada escritura.

## Migración desde sesiones JSON anteriores

Cuando se utiliza `filename: 'auth'`, `migrateLegacyFiles` queda activado por defecto. Wails lee los JSON heredados, los migra al almacén compacto y limpia los archivos de legado después de una migración correcta.

Para desactivar expresamente la migración:

```js
const auth = await useMultiFileAuthState('./session', {
  migrateLegacyFiles: false
});
```

Activa la migración cuando la carpeta contenga una sesión antigua que debas conservar. Cambiar `filename` crea otro archivo de almacén y también cambia el comportamiento predeterminado de migración.

## Varias cuentas y varios sockets

Cada cuenta independiente necesita su propio almacén. Por ejemplo:

```js
const authA = await useMultiFileAuthState('./session', { id: 'account-a' });
const authB = await useMultiFileAuthState('./session', { id: 'account-b' });

const socketA = makeWASocket({ auth: authA.state });
const socketB = makeWASocket({ auth: authB.state });

socketA.ev.on('creds.update', () => void authA.saveCreds());
socketB.ev.on('creds.update', () => void authB.saveCreds());
```

Registra el listener `creds.update` de cada socket con el `saveCreds` correcto. Cierra el store de cada cuenta cuando esa cuenta deje de utilizarse.

## `makeCacheableSignalKeyStore`

`makeCacheableSignalKeyStore(store, logger, cache?)` añade una caché LRU al almacén de claves Signal.

- Usa una caché interna de hasta 10.000 entradas.
- TTL predeterminado: cinco minutos.
- `store` debe implementar `get(type, ids)` y `set(data)`.
- Se puede entregar una caché compatible como tercer argumento.
- El wrapper actualiza la caché después de escrituras y la limpia mediante `clear()`.

Ejemplo:

```js
import { makeCacheableSignalKeyStore } from '@wails/core';

const cachedKeys = makeCacheableSignalKeyStore(auth.state.keys, sockLogger);
```

En el flujo normal de `makeWASocket`, Wails ya agrega capacidades transaccionales y de caché según la configuración. No reemplaces `auth.state.keys` sin una necesidad concreta y sin probar las operaciones de Signal.

## `makeCacheManagerAuthState`

El paquete también exporta `makeCacheManagerAuthState(store, sessionKey)`, que adapta un store de `cache-manager` a un objeto de autenticación. Es una alternativa para integraciones que ya utilizan ese administrador de caché; no es el mismo archivo compacto ni ofrece el método `close()` del AuthStore local.

```js
import { makeCacheManagerAuthState } from '@wails/core';

const auth = await makeCacheManagerAuthState(cacheManagerStore, 'session-01');
const sock = makeWASocket({ auth: auth.state });
sock.ev.on('creds.update', auth.saveCreds);
```

La persistencia, expiración, disponibilidad y respaldo dependen de la implementación del store que se entregue.

## Seguridad del archivo de sesión

El formato compacto serializa con V8 y comprime los valores. **No es cifrado de extremo a extremo ni cifrado en reposo.** El archivo contiene material secreto de autenticación y debe tratarse como una contraseña:

- No lo subas a Git ni a un repositorio público.
- No lo envíes por chats ni tickets de soporte.
- Restringe permisos del directorio al usuario del proceso.
- Cifra el disco o el volumen donde se almacene si el entorno lo requiere.
- Realiza respaldos protegidos y verifica que puedas restaurarlos.
- No abras el mismo almacén desde varios procesos simultáneamente.
