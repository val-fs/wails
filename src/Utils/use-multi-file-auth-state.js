import * as WAProto from '../../WAProto/index.js';
import * as nodePath from 'node:path';
import * as authUtils from './auth-utils.js';
import * as generics from './generics.js';
import * as authStateStore from './auth-state-store.js';
import { serialize, deserialize } from 'node:v8';
import { deflateRawSync, inflateRawSync, constants as zlibConstants } from 'node:zlib';
import { performance } from 'node:perf_hooks';
import { reportError } from './error-reporter.js';
export { useCompactAuthState, useMultiFileAuthState };

const fixFileName = file => file?.replace(/\//g, '__')?.replace(/:/g, '-');
const V8_MAGIC = Buffer.from('W8Z1');
const LEGACY_V8_MAGIC = Buffer.from('W8V1');
const FORMAT_MARKER_KEY = '\0wails:auth-codec';
const FORMAT_MARKER_VALUE = 'v8-serialized-v1';
const MIGRATION_BATCH_SIZE = 64;

const reportStartupPhase = (callback, phase, startedAt, details = {}, options = {}) => {
	if (typeof callback !== 'function') return;
	try {
		callback({ phase, durationMs: Number((performance.now() - startedAt).toFixed(2)), ...details });
	} catch (error) {
		reportError(error, 'AuthStore startup observer', { logger: options.logger, onError: options.onError, emitToConsole: options.emitErrorsToConsole === true }, { phase });
	}
};

const encodeValue = (value, label = 'unknown') => {
	try {
		const serialized = serialize(value);
		const compressed = deflateRawSync(serialized, { level: zlibConstants.Z_BEST_SPEED });
		return Buffer.concat([V8_MAGIC, compressed]);
	} catch (error) {
		throw new Error(`Failed to encode binary auth state entry "${label}": ${error.message}`, { cause: error });
	}
};

const decodeValue = (raw, label) => {
	if (raw.length >= V8_MAGIC.length && raw.subarray(0, V8_MAGIC.length).equals(V8_MAGIC)) {
		try {
			const serialized = inflateRawSync(raw.subarray(V8_MAGIC.length), { maxOutputLength: 64 * 1024 * 1024 });
			return deserialize(serialized);
		} catch (error) {
			throw new Error(`Failed to decode compressed V8 auth state entry "${label}": ${error.message}`, { cause: error });
		}
	}

	if (raw.length >= LEGACY_V8_MAGIC.length && raw.subarray(0, LEGACY_V8_MAGIC.length).equals(LEGACY_V8_MAGIC)) {
		try {
			return deserialize(raw.subarray(LEGACY_V8_MAGIC.length));
		} catch (error) {
			throw new Error(`Failed to decode legacy V8 auth state entry "${label}": ${error.message}`, { cause: error });
		}
	}

	try {
		return JSON.parse(raw.toString('utf8'), generics.BufferJSON.reviver);
	} catch (error) {
		throw new Error(`Failed to decode legacy auth state entry "${label}": ${error.message}`, { cause: error });
	}
};

const migrateToV8 = async store => {
	const marker = await store.get(FORMAT_MARKER_KEY);
	if (marker) {
		const value = decodeValue(marker, 'format marker');
		if (value !== FORMAT_MARKER_VALUE) {
			throw new Error('AuthStore binary format marker is not recognized');
		}
		return;
	}

	const keys = await store.listKeys();
	let migrated = 0;
	for (let offset = 0; offset < keys.length; offset += MIGRATION_BATCH_SIZE) {
		const batchKeys = keys.slice(offset, offset + MIGRATION_BATCH_SIZE);
		const entries = await store.getMany(batchKeys);
		const mutations = [];

		for (const [key, raw] of entries) {
			if (raw.length >= V8_MAGIC.length && raw.subarray(0, V8_MAGIC.length).equals(V8_MAGIC)) {
				continue;
			}
			const value = decodeValue(raw, key);
			mutations.push({ key, value: encodeValue(value, key) });
		}

		if (mutations.length) {
			await store.setMany(mutations);
			migrated += mutations.length;
		}
	}

	if (migrated > 0) {
		await store.compact();
	}

	await store.set(FORMAT_MARKER_KEY, encodeValue(FORMAT_MARKER_VALUE, 'format marker'));
};

const openAuthStatesKey = Symbol.for('wails.auth-state.open-stores.v1');
const openAuthStates = globalThis[openAuthStatesKey] ??= new Map();

const useCompactAuthState = async (folder, options = {}) => {
	const { baseDirectory, storePath } = authStateStore.resolveAuthStorePaths(folder, options);
	const storeIdentity = storePath;
	const existing = openAuthStates.get(storeIdentity);
	if (existing) {
		if (existing.closePromise) {
			await existing.closePromise;
			return useCompactAuthState(folder, options);
		}
		return existing.promise;
	}

	const entry = { promise: null, closePromise: null };
	entry.promise = (async () => {
		const observer = options?.onStartupPhase;
		const store = await authStateStore.openAuthStateStore(baseDirectory, options);
		try {
			const migrationStartedAt = performance.now();
			await migrateToV8(store);
			reportStartupPhase(observer, 'auth-codec-ready', migrationStartedAt, {}, options);

			const maintenanceStartedAt = performance.now();
			if (options?.compactAuthStore !== false) {
				try {
					const maintenance = await store.compactIfNeeded({
						minimumBytes: options?.authStoreCompactMinimumBytes,
						minimumWasteBytes: options?.authStoreCompactMinimumWasteBytes,
						minimumWasteRatio: options?.authStoreCompactMinimumWasteRatio
					});
					reportStartupPhase(observer, 'auth-store-maintenance', maintenanceStartedAt, { ...maintenance, storeFile: nodePath.basename(storePath), sessionId: options?.id ?? null }, options);
				} catch (error) {
					reportError(error, 'compacting AuthStore during startup', { logger: options.logger, onError: options.onError, emitToConsole: options.emitErrorsToConsole === true }, { storeFile: nodePath.basename(storePath), sessionId: options?.id ?? null });
					reportStartupPhase(observer, 'auth-store-maintenance-failed', maintenanceStartedAt, { message: error?.message || String(error), storeFile: nodePath.basename(storePath), sessionId: options?.id ?? null }, options);
				}
			} else {
				reportStartupPhase(observer, 'auth-store-maintenance-skipped', maintenanceStartedAt, { reason: 'disabled', storeFile: nodePath.basename(storePath) }, options);
			}

			const readData = async file => {
				const raw = await store.get(fixFileName(file));
				if (!raw) return null;
				return decodeValue(raw, file);
			};

			const writeData = async (data, file) => {
				await store.set(fixFileName(file), encodeValue(data, file));
			};

			const credentialsStartedAt = performance.now();
			const creds = (await readData('creds.json')) || authUtils.initAuthCreds();
			reportStartupPhase(observer, 'auth-credentials-ready', credentialsStartedAt, {}, options);

			return {
				state: {
					creds,
					keys: {
						get: async (type, ids) => {
							const data = {};
						const fileKeys = ids.map(id => fixFileName(`${type}-${id}.json`));
						const values = await store.getMany(fileKeys);
						for (let i = 0; i < ids.length; i++) {
							const raw = values.get(fileKeys[i]);
							if (!raw) continue;
							let value = decodeValue(raw, `${type}-${ids[i]}.json`);
							if (type === 'app-state-sync-key' && value) {
								value = WAProto.proto.Message.AppStateSyncKeyData.fromObject(value);
							}
							data[ids[i]] = value;
						}
						return data;
						},
						set: async data => {
							const mutations = [];
							for (const category in data) {
								for (const id in data[category]) {
									const value = data[category][id];
									const file = fixFileName(`${category}-${id}.json`);
									if (value) {
										mutations.push({ key: file, value: encodeValue(value, file) });
									} else {
										mutations.push({ key: file, value: null });
									}
								}
							}
							await store.setMany(mutations);
						}
					}
				},
				saveCreds: async () => writeData(creds, 'creds.json'),
				close: () => {
					if (!entry.closePromise) {
						entry.closePromise = (async () => {
							try {
								await store.close();
							} finally {
								if (openAuthStates.get(storeIdentity) === entry) openAuthStates.delete(storeIdentity);
							}
						})();
					}
					return entry.closePromise;
				}
			};
		} catch (error) {
			await store.close().catch(() => {});
			throw error;
		}
	})();
	openAuthStates.set(storeIdentity, entry);
	try {
		return await entry.promise;
	} catch (error) {
		if (openAuthStates.get(storeIdentity) === entry) openAuthStates.delete(storeIdentity);
		throw error;
	}
};

const useMultiFileAuthState = useCompactAuthState;
