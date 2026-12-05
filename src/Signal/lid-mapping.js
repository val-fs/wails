import { LRUCache } from 'lru-cache';
import * as WABinary from '../WABinary/index.js';
import * as makeMutex from '../Utils/make-mutex.js';
export { LIDMappingStore };

const normalizeMappedUser = user => {
	if (typeof user !== 'string') return user;
	const encoded = /^(\d+)\.(\d+)$/.exec(user);
	return encoded ? encoded[1] : user;
};

const normalizeMappedJid = jid => {
	const decoded = WABinary.jidDecode(jid);
	if (!decoded?.user) return null;
	const encoded = /^(\d+)\.(\d+)$/.exec(decoded.user);
	return {
		...decoded,
		user: encoded ? encoded[1] : decoded.user,
		device: decoded.device ?? (encoded ? Number(encoded[2]) : undefined)
	};
};

class LIDMappingStore {
	constructor(keys, logger, pnToLIDFunc) {
		this.mappingCache = new LRUCache({
			max: 8192,
			ttl: 3 * 24 * 60 * 60 * 1000,
			updateAgeOnGet: true
		});
		this.inflightLIDLookups = new Map();
		this.inflightPNLookups = new Map();
		this.mappingRevision = 0;
		this.storeMutex = makeMutex.makeMutex();
		this.keys = keys;
		this.pnToLIDFunc = pnToLIDFunc;
		this.logger = logger;
	}
	async storeLIDPNMappings(pairs) {
		if (!Array.isArray(pairs) || pairs.length === 0) return [];

		const validatedPairs = [];
		for (const { lid, pn } of pairs) {
			if (!(
				((WABinary.isLidUser(lid) || WABinary.isHostedLidUser(lid)) &&
					(WABinary.isPnUser(pn) || WABinary.isHostedPnUser(pn))) ||
				((WABinary.isPnUser(lid) || WABinary.isHostedPnUser(lid)) &&
					(WABinary.isLidUser(pn) || WABinary.isHostedLidUser(pn)))
			)) {
				this.logger.warn(`Invalid LID-PN mapping: ${lid}, ${pn}`);
				continue;
			}

			const lidDecoded = normalizeMappedJid(lid);
			const pnDecoded = normalizeMappedJid(pn);
			if (!lidDecoded || !pnDecoded) continue;
			if (lidDecoded.user.includes('.') || pnDecoded.user.includes('.')) {
				this.logger.warn(`Rejected malformed LID-PN mapping: ${lid}, ${pn}`);
				continue;
			}

			validatedPairs.push({ pnUser: pnDecoded.user, lidUser: lidDecoded.user });
		}

		if (validatedPairs.length === 0) return [];

		if (validatedPairs.every(({ pnUser, lidUser }) =>
			normalizeMappedUser(this.mappingCache.get(`pn:${pnUser}`)) === lidUser &&
			normalizeMappedUser(this.mappingCache.get(`lid:${lidUser}`)) === pnUser
		)) {
			return [];
		}

		return this.storeMutex.mutex(async () => {
			const cacheMissSet = new Set();
			const existingMappings = new Map();

			for (const { pnUser } of validatedPairs) {
				const cached = normalizeMappedUser(this.mappingCache.get(`pn:${pnUser}`));
				if (cached) {
					existingMappings.set(pnUser, cached);
				} else {
					cacheMissSet.add(pnUser);
				}
			}

			if (cacheMissSet.size > 0) {
				const cacheMisses = [...cacheMissSet];
				this.logger.trace(`Batch fetching ${cacheMisses.length} LID mappings from database`);
				const stored = await this.keys.get('lid-mapping', cacheMisses);

				for (const pnUser of cacheMisses) {
					const existingLidUser = normalizeMappedUser(stored[pnUser]);
					if (existingLidUser && !existingLidUser.includes('.')) {
						existingMappings.set(pnUser, existingLidUser);
						this.mappingCache.set(`pn:${pnUser}`, existingLidUser);
					}
				}
			}

			const pairMap = {};
			for (const { pnUser, lidUser } of validatedPairs) {
				const existingLidUser = existingMappings.get(pnUser);
				if (existingLidUser === lidUser && normalizeMappedUser(this.mappingCache.get(`lid:${lidUser}`)) === pnUser) {
					this.logger.debug({ pnUser, lidUser }, 'LID mapping already exists, skipping');
					continue;
				}
				pairMap[pnUser] = lidUser;
			}
			const lidOwners = new Map();
			for (const [pnUser, lidUser] of Object.entries(pairMap)) {
				const existingOwner = lidOwners.get(lidUser);
				if (existingOwner && existingOwner !== pnUser) {
					delete pairMap[pnUser];
					this.logger.warn(`Conflicting LID mapping for ${lidUser}: ${existingOwner} and ${pnUser}`);
					continue;
				}
				lidOwners.set(lidUser, pnUser);
			}

			if (Object.keys(pairMap).length === 0) return [];

			this.logger.trace({ pairMap }, `Storing ${Object.keys(pairMap).length} pn mappings`);
			const oldLidUsers = [...new Set(Object.keys(pairMap)
				.map(pnUser => existingMappings.get(pnUser))
				.filter(lidUser => lidUser && !Object.values(pairMap).includes(lidUser)))];
			const newLidUsers = [...new Set(Object.values(pairMap))];
			const reverseKeys = [...new Set([...oldLidUsers, ...newLidUsers].map(lidUser => `${lidUser}_reverse`))];
			const reverseMappings = reverseKeys.length
				? await this.keys.get('lid-mapping', reverseKeys)
				: {};
			const displacedPnUsers = [...new Set(newLidUsers
				.map(lidUser => normalizeMappedUser(reverseMappings[`${lidUser}_reverse`]))
				.filter(Boolean))];
			const displacedPnMappings = displacedPnUsers.length
				? await this.keys.get('lid-mapping', displacedPnUsers)
				: {};
			const batchData = {};
			for (const [pnUser, lidUser] of Object.entries(pairMap)) {
				const previousLid = existingMappings.get(pnUser);
				if (previousLid && previousLid !== lidUser && !newLidUsers.includes(previousLid) &&
					reverseMappings[`${previousLid}_reverse`] === pnUser) {
					batchData[`${previousLid}_reverse`] = null;
				}
				const previousPn = normalizeMappedUser(reverseMappings[`${lidUser}_reverse`]);
				if (previousPn && previousPn !== pnUser && !Object.prototype.hasOwnProperty.call(pairMap, previousPn) &&
					displacedPnMappings[previousPn] === lidUser) {
					batchData[previousPn] = null;
				}
				batchData[pnUser] = lidUser;
				batchData[`${lidUser}_reverse`] = pnUser;
			}

			await this.keys.transaction(async () => {
				await this.keys.set({ 'lid-mapping': batchData });
			}, 'lid-mapping');
			this.mappingRevision++;

			for (const [pnUser, lidUser] of Object.entries(pairMap)) {
				const previousLid = existingMappings.get(pnUser);
				if (previousLid && previousLid !== lidUser && this.mappingCache.get(`lid:${previousLid}`) === pnUser) {
					this.mappingCache.delete(`lid:${previousLid}`);
				}
				const previousPn = normalizeMappedUser(reverseMappings[`${lidUser}_reverse`]);
				if (previousPn && previousPn !== pnUser && !Object.prototype.hasOwnProperty.call(pairMap, previousPn) &&
					displacedPnMappings[previousPn] === lidUser && this.mappingCache.get(`pn:${previousPn}`) === lidUser) {
					this.mappingCache.delete(`pn:${previousPn}`);
				}
				this.mappingCache.set(`pn:${pnUser}`, lidUser);
				this.mappingCache.set(`lid:${lidUser}`, pnUser);
			}

			return Object.entries(pairMap).map(([pnUser, lidUser]) => ({ pnUser, lidUser }));
		});
	}

	async getLIDForPN(pn) {
		return (await this.getLIDsForPNs([pn]))?.[0]?.lid || null;
	}

	async getStoredLIDForPN(pn) {
		if (!WABinary.isPnUser(pn) && !WABinary.isHostedPnUser(pn)) return null;
		const decoded = WABinary.jidDecode(pn);
		if (!decoded) return null;
		const pnUser = decoded.user;
		let lidUser = this.mappingCache.get(`pn:${pnUser}`);
		if (!lidUser || typeof lidUser !== 'string') {
			const revision = this.mappingRevision;
			const stored = await this.keys.get('lid-mapping', [pnUser]);
			lidUser = revision === this.mappingRevision ? stored[pnUser] : this.mappingCache.get(`pn:${pnUser}`);
		}
		lidUser = normalizeMappedUser(lidUser);
		if (!lidUser || typeof lidUser !== 'string' || lidUser.includes('.')) return null;
		this.mappingCache.set(`pn:${pnUser}`, lidUser);
		const pnDevice = decoded.device !== undefined ? decoded.device : 0;
		return `${lidUser}${!!pnDevice ? `:${pnDevice}` : ``}@${decoded.server === 'hosted' ? 'hosted.lid' : 'lid'}`;
	}
	async getLIDsForPNs(pns) {
		if (pns.length === 0) return null;
		const sortedPns = [...new Set(pns)].sort();
		const cacheKey = sortedPns.join(',');
		const inflight = this.inflightLIDLookups.get(cacheKey);
		if (inflight) {
			this.logger.trace(`Coalescing getLIDsForPNs request for ${sortedPns.length} PNs`);
			return inflight;
		}
		const promise = this._getLIDsForPNsImpl(pns);
		this.inflightLIDLookups.set(cacheKey, promise);
		try {
			return await promise;
		} finally {
			if (this.inflightLIDLookups.get(cacheKey) === promise) {
				this.inflightLIDLookups.delete(cacheKey);
			}
		}
	}
	async _getLIDsForPNsImpl(pns) {
		const mappingRevision = this.mappingRevision;
		const usyncFetch = {};
		const successfulPairs = {};
		const pending = [];
		const addResolvedPair = (pn, decoded, lidUser) => {
			const normalizedLidUser = normalizeMappedUser(lidUser?.toString());
			if (!normalizedLidUser || normalizedLidUser.includes('.')) {
				this.logger.warn(`Invalid or empty LID user for PN ${pn}: lidUser = "${lidUser}"`);
				return false;
			}

			const pnDevice = decoded.device !== undefined ? decoded.device : 0;
			const deviceSpecificLid = `${normalizedLidUser}${!!pnDevice ? `:${pnDevice}` : ``}@${decoded.server === 'hosted' ? 'hosted.lid' : 'lid'}`;
			this.logger.trace(`getLIDForPN: ${pn} → ${deviceSpecificLid} (user mapping with device ${pnDevice})`);
			successfulPairs[pn] = { lid: deviceSpecificLid, pn };
			return true;
		};
		for (const pn of pns) {
			if (!WABinary.isPnUser(pn) && !WABinary.isHostedPnUser(pn)) continue;
			const decoded = WABinary.jidDecode(pn);
			if (!decoded) continue;
			const pnUser = decoded.user;
			const cached = normalizeMappedUser(this.mappingCache.get(`pn:${pnUser}`));
			if (cached && typeof cached === 'string') {
				this.mappingCache.set(`pn:${pnUser}`, cached);
				if (!addResolvedPair(pn, decoded, cached)) {
					this.logger.warn(`Invalid entry for ${pn} (pair not resolved)`);
					continue;
				}
				continue;
			}
			pending.push({ pn, pnUser, decoded });
		}
		if (pending.length) {
			const pnUsers = [...new Set(pending.map(item => item.pnUser))];
			const stored = await this.keys.get('lid-mapping', pnUsers);
			if (mappingRevision === this.mappingRevision) {
				for (const pnUser of pnUsers) {
					const lidUser = normalizeMappedUser(stored[pnUser]);
					if (lidUser && typeof lidUser === 'string' && !lidUser.includes('.')) {
						this.mappingCache.set(`pn:${pnUser}`, lidUser);
					}
				}
			}
			for (const { pn, pnUser, decoded } of pending) {
				const cached = this.mappingCache.get(`pn:${pnUser}`);
				if (cached && typeof cached === 'string') {
					if (!addResolvedPair(pn, decoded, cached)) {
						this.logger.warn(`Invalid entry for ${pn} (pair not resolved)`);
						continue;
					}
				} else {
					this.logger.trace(`No LID mapping found for PN user ${pnUser}; batch getting from USync`);
					const device = decoded.device || 0;
					let normalizedPn = WABinary.jidNormalizedUser(pn);
					if (WABinary.isHostedPnUser(normalizedPn)) {
						normalizedPn = `${pnUser}@s.whatsapp.net`;
					}
					if (!usyncFetch[normalizedPn]) {
						usyncFetch[normalizedPn] = [device];
					} else {
						usyncFetch[normalizedPn]?.push(device);
					}
				}
			}
		}
		if (Object.keys(usyncFetch).length > 0) {
			const result = await this.pnToLIDFunc?.(Object.keys(usyncFetch));
			if (result && result.length > 0) {
				await this.storeLIDPNMappings(result);
				for (const pair of result) {
					const pnDecoded = normalizeMappedJid(pair.pn);
					const lidDecoded = normalizeMappedJid(pair.lid);
					const pnUser = pnDecoded?.user;
					const lidUser = lidDecoded?.user;
					if (!pnUser || !lidUser || pnUser.includes('.') || lidUser.includes('.')) continue;
					for (const device of usyncFetch[pair.pn]) {
						const hosted = device === 99 || lidDecoded.domainType === WABinary.WAJIDDomains.HOSTED_LID;
						const deviceSpecificLid = `${lidUser}${!!device ? `:${device}` : ``}@${hosted ? 'hosted.lid' : 'lid'}`;
						this.logger.trace(
							`getLIDForPN: USYNC success for ${pair.pn} → ${deviceSpecificLid} (user mapping with device ${device})`
						);
						const deviceSpecificPn = `${pnUser}${!!device ? `:${device}` : ``}@${hosted ? 'hosted' : 's.whatsapp.net'}`;
						successfulPairs[deviceSpecificPn] = { lid: deviceSpecificLid, pn: deviceSpecificPn };
					}
				}
			} else {
				this.logger.warn('USync fetch yielded no results for pending PNs');
			}
		}
		return Object.values(successfulPairs).length > 0 ? Object.values(successfulPairs) : null;
	}
	async getPNForLID(lid) {
		return (await this.getPNsForLIDs([lid]))?.[0]?.pn || null;
	}
	close() {
		this.mappingRevision++;
		this.mappingCache.clear();
		this.inflightLIDLookups.clear();
		this.inflightPNLookups.clear();
	}
	async getPNsForLIDs(lids) {
		if (lids.length === 0) return null;
		const sortedLids = [...new Set(lids)].sort();
		const cacheKey = sortedLids.join(',');
		const inflight = this.inflightPNLookups.get(cacheKey);
		if (inflight) {
			this.logger.trace(`Coalescing getPNsForLIDs request for ${sortedLids.length} LIDs`);
			return inflight;
		}
		const promise = this._getPNsForLIDsImpl(lids);
		this.inflightPNLookups.set(cacheKey, promise);
		try {
			return await promise;
		} finally {
			if (this.inflightPNLookups.get(cacheKey) === promise) {
				this.inflightPNLookups.delete(cacheKey);
			}
		}
	}
	async _getPNsForLIDsImpl(lids) {
		const mappingRevision = this.mappingRevision;
		const successfulPairs = {};
		const pending = [];
		const addResolvedPair = (lid, decoded, pnUser) => {
			pnUser = normalizeMappedUser(pnUser);
			if (!pnUser || typeof pnUser !== 'string' || pnUser.includes('.')) {
				return false;
			}
			const lidDevice = decoded.device !== undefined ? decoded.device : 0;
			const pnJid = `${pnUser}:${lidDevice}@${decoded.domainType === WABinary.WAJIDDomains.HOSTED_LID ? 'hosted' : 's.whatsapp.net'}`;
			this.logger.trace(`Found reverse mapping: ${lid} → ${pnJid}`);
			successfulPairs[lid] = { lid, pn: pnJid };
			return true;
		};
		for (const lid of lids) {
			if (!WABinary.isLidUser(lid) && !WABinary.isHostedLidUser(lid)) continue;
			const decoded = normalizeMappedJid(lid);
			if (!decoded) continue;
			const lidUser = decoded.user;
			const cached = normalizeMappedUser(this.mappingCache.get(`lid:${lidUser}`));
			if (cached && typeof cached === 'string') {
				addResolvedPair(lid, decoded, cached);
				continue;
			}
			pending.push({ lid, lidUser, decoded });
		}
		if (pending.length) {
			const reverseKeys = [...new Set(pending.map(item => `${item.lidUser}_reverse`))];
			const stored = await this.keys.get('lid-mapping', reverseKeys);
			let forwardMappings = {};
			if (mappingRevision === this.mappingRevision) {
				const candidateUsers = [...new Set(pending
					.map(({ lidUser }) => normalizeMappedUser(stored[`${lidUser}_reverse`]))
					.filter(user => typeof user === 'string' && !user.includes('.')))];
				if (candidateUsers.length) {
					forwardMappings = await this.keys.get('lid-mapping', candidateUsers);
				}
			}
			for (const { lid, lidUser, decoded } of pending) {
				let pnUser = normalizeMappedUser(this.mappingCache.get(`lid:${lidUser}`));
				if ((!pnUser || typeof pnUser !== 'string') && mappingRevision === this.mappingRevision) {
					const candidate = normalizeMappedUser(stored[`${lidUser}_reverse`]);
					if (candidate && typeof candidate === 'string' && !candidate.includes('.') &&
						normalizeMappedUser(forwardMappings[candidate]) === lidUser && mappingRevision === this.mappingRevision) {
						pnUser = candidate;
						this.mappingCache.set(`lid:${lidUser}`, pnUser);
						this.mappingCache.set(`pn:${pnUser}`, lidUser);
					}
				}
				if (pnUser && typeof pnUser === 'string') {
					addResolvedPair(lid, decoded, pnUser);
				} else {
					this.logger.trace(`No reverse mapping found for LID user: ${lidUser}`);
				}
			}
		}
		return Object.values(successfulPairs).length ? Object.values(successfulPairs) : null;
	}
}
