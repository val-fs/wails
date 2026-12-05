import { LRUCache } from 'lru-cache';
import * as nodeAsyncHooks from 'node:async_hooks';
import { Mutex } from 'async-mutex';
import * as nodeCrypto from 'node:crypto';
import PQueue from 'p-queue';
import * as Defaults from '../Defaults/index.js';
import * as crypto from './crypto.js';
import * as generics from './generics.js';
import * as preKeyManager from './pre-key-manager.js';
export { initAuthCreds, addTransactionCapability, makeCacheableSignalKeyStore };

const sharedTxStorage = new nodeAsyncHooks.AsyncLocalStorage();

function makeCacheableSignalKeyStore(store, logger, _cache) {
	const cache = _cache || new LRUCache({
		max: 10000,
		ttl: Defaults.DEFAULT_CACHE_TTLS.SIGNAL_STORE * 1000
	});
	const clearCache = () => typeof cache.flushAll === 'function' ? cache.flushAll() : cache.clear();

	const cacheMutex = new Mutex();
	function getUniqueId(type, id) {
		return `${type}.${id}`;
	}
	return {
		async get(type, ids) {
			return cacheMutex.runExclusive(async () => {
				const data = {};
				const cachedValues = await Promise.all(ids.map(id => cache.get(getUniqueId(type, id))));
				const idsToFetch = [];
				for (let index = 0; index < ids.length; index++) {
					const item = cachedValues[index];
					if (typeof item !== 'undefined') {
						data[ids[index]] = item;
					} else {
						idsToFetch.push(ids[index]);
					}
				}
				if (idsToFetch.length) {
					logger?.trace({ items: idsToFetch.length }, 'loading from store');
					const fetched = await store.get(type, idsToFetch);
					const cacheUpdates = [];
					for (const id of idsToFetch) {
						const item = fetched[id];
						if (item) {
							data[id] = item;
							cacheUpdates.push(cache.set(getUniqueId(type, id), item));
						}
					}
					await Promise.all(cacheUpdates);
				}
				return data;
			});
		},
		async set(data) {
			return cacheMutex.runExclusive(async () => {
				await store.set(data);
				let keys = 0;
				const cacheUpdates = [];
				for (const type in data) {
					for (const id in data[type]) {
						cacheUpdates.push(cache.set(getUniqueId(type, id), data[type][id]));
						keys += 1;
					}
				}
				await Promise.all(cacheUpdates);
				logger?.trace({ keys }, 'updated cache');
			});
		},
		async clear() {
			return cacheMutex.runExclusive(async () => {
				await store.clear?.();
				await clearCache();
			});
		}
	};
}

const addTransactionCapability = (state, logger, { maxCommitRetries, delayBetweenTriesMs }) => {
	const txStorage = sharedTxStorage;

	const storeToken = Symbol('addTransactionCapability');
	const getOwnStore = () => {
		const ctx = txStorage.getStore();
		return ctx && ctx.token === storeToken ? ctx : undefined;
	};

	const keyQueues = new Map();

	const txMutexes = new Map();
	const txMutexRefCounts = new Map();
	const readMutexes = new Map();

	const preKeyManagerInstance = new preKeyManager.PreKeyManager(state, logger);

	function getQueue(key) {
		if (!keyQueues.has(key)) {
			keyQueues.set(key, new PQueue({ concurrency: 1 }));
		}
		return keyQueues.get(key);
	}

	function getTxMutex(key) {
		if (!txMutexes.has(key)) {
			txMutexes.set(key, new Mutex());
			txMutexRefCounts.set(key, 0);
		}
		return txMutexes.get(key);
	}

	function getReadMutex(key) {
		if (!readMutexes.has(key)) {
			readMutexes.set(key, new Mutex());
		}
		return readMutexes.get(key);
	}

	function acquireTxMutexRef(key) {
		const count = txMutexRefCounts.get(key) ?? 0;
		txMutexRefCounts.set(key, count + 1);
	}

	function releaseTxMutexRef(key) {
		const count = (txMutexRefCounts.get(key) ?? 1) - 1;
		txMutexRefCounts.set(key, count);

		if (count <= 0) {
			const mutex = txMutexes.get(key);
			if (mutex && !mutex.isLocked()) {
				txMutexes.delete(key);
				txMutexRefCounts.delete(key);
			}
		}
	}

	function isInTransaction() {
		return !!getOwnStore();
	}

	async function commitWithRetry(mutations) {
		if (Object.keys(mutations).length === 0) {
			logger.trace('no mutations in transaction');
			return;
		}
		logger.trace('committing transaction');
		for (let attempt = 0; attempt < maxCommitRetries; attempt++) {
			try {
				await state.set(mutations);
				logger.trace({ mutationCount: Object.keys(mutations).length }, 'committed transaction');
				return;
			} catch (error) {
				const retriesLeft = maxCommitRetries - attempt - 1;
				logger.warn(`failed to commit mutations, retries left=${retriesLeft}`);
				if (retriesLeft === 0) {
					throw error;
				}
				await generics.delay(delayBetweenTriesMs);
			}
		}
	}
	return {
		get: async (type, ids) => {
			const ctx = getOwnStore();
			if (!ctx) {

				return state.get(type, ids);
			}

			const cached = ctx.cache[type] || {};
			const missing = ids.filter(id => !(id in cached));
			if (missing.length > 0) {
				ctx.dbQueries++;
				logger.trace({ type, count: missing.length }, 'fetching missing keys in transaction');
				const fetched = await getReadMutex(type).runExclusive(() => state.get(type, missing));

				ctx.cache[type] = ctx.cache[type] || {};
				Object.assign(ctx.cache[type], fetched);
			}

			const result = {};
			for (const id of ids) {
				const value = ctx.cache[type]?.[id];
				if (value !== undefined && value !== null) {
					result[id] = value;
				}
			}
			return result;
		},
		set: async data => {
			const ctx = getOwnStore();
			if (!ctx) {

				const types = Object.keys(data);

				for (const type_ of types) {
					const type = type_;
					if (type === 'pre-key') {
						await preKeyManagerInstance.validateDeletions(data, type);
					}
				}

				await Promise.all(
					types.map(type =>
						getQueue(type).add(async () => {
							const typeData = { [type]: data[type] };
							await state.set(typeData);
						})
					)
				);
				return;
			}

			logger.trace({ types: Object.keys(data) }, 'caching in transaction');
			for (const key_ in data) {
				const key = key_;

				ctx.cache[key] = ctx.cache[key] || {};
				ctx.mutations[key] = ctx.mutations[key] || {};

				if (key === 'pre-key') {
					await preKeyManagerInstance.processOperations(data, key, ctx.cache, ctx.mutations, true);
				} else {

					Object.assign(ctx.cache[key], data[key]);
					Object.assign(ctx.mutations[key], data[key]);
				}
			}
		},
		isInTransaction,
		transaction: async (work, key) => {
			const existing = getOwnStore();

			if (existing) {
				logger.trace('reusing existing transaction context');
				return work();
			}

			const mutex = getTxMutex(key);
			acquireTxMutexRef(key);
			try {
				return await mutex.runExclusive(async () => {
					const ctx = {
						token: storeToken,
						cache: {},
						mutations: {},
						dbQueries: 0
					};
					logger.trace('entering transaction');
					try {
						const result = await txStorage.run(ctx, work);

						await commitWithRetry(ctx.mutations);
						logger.trace({ dbQueries: ctx.dbQueries }, 'transaction completed');
						return result;
					} catch (error) {
						logger.error({ error }, 'transaction failed, rolling back');
						throw error;
					}
				});
			} finally {
				releaseTxMutexRef(key);
			}
		}
	};
};

const initAuthCreds = () => {
	const identityKey = crypto.Curve.generateKeyPair();
	return {
		noiseKey: crypto.Curve.generateKeyPair(),
		pairingEphemeralKeyPair: crypto.Curve.generateKeyPair(),
		signedIdentityKey: identityKey,
		signedPreKey: crypto.signedKeyPair(identityKey, 1),
		registrationId: generics.generateRegistrationId(),
		advSecretKey: nodeCrypto.randomBytes(32).toString('base64'),
		processedHistoryMessages: [],
		initialFullSyncDone: false,
		nextPreKeyId: 1,
		firstUnuploadedPreKeyId: 1,
		accountSyncCounter: 0,
		accountSettings: {
			unarchiveChats: false
		},
		deviceId: Buffer.from(nodeCrypto.randomUUID().replace(/-/g, ''), 'hex').toString('base64url'),
		phoneId: nodeCrypto.randomUUID(),
		identityId: nodeCrypto.randomBytes(20),
		backupToken: nodeCrypto.randomBytes(20),
		registration: {},
		registered: false,
		pairingCode: undefined,
		lastPropHash: undefined,
		routingInfo: undefined,
		additionalData: undefined
	};
};
