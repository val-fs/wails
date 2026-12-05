import * as Defaults from '../Defaults/index.js';
import * as WABinary from '../WABinary/index.js';
import * as crypto from './crypto.js';
import * as generics from './generics.js';
export { getNextPreKeysNode, getNextPreKeys, extractDeviceJids, parseAndInjectE2ESessions, xmppPreKey, xmppSignedPreKey, generateOrGetPreKeys, getPreKeys, createSignalIdentity };

const createSignalIdentity = (wid, accountSignatureKey) => {
	return {
		identifier: { name: wid, deviceId: 0 },
		identifierKey: crypto.generateSignalPubKey(accountSignatureKey)
	};
};

const getPreKeys = async ({ get }, min, limit) => {
	const idList = [];
	for (let id = min; id < limit; id++) {
		idList.push(id.toString());
	}
	return get('pre-key', idList);
};

const generateOrGetPreKeys = (creds, range) => {
	const avaliable = creds.nextPreKeyId - creds.firstUnuploadedPreKeyId;
	const remaining = range - avaliable;
	const lastPreKeyId = creds.nextPreKeyId + remaining - 1;
	const newPreKeys = {};
	if (remaining > 0) {
		for (let i = creds.nextPreKeyId; i <= lastPreKeyId; i++) {
			newPreKeys[i] = crypto.Curve.generateKeyPair();
		}
	}
	return {
		newPreKeys,
		lastPreKeyId,
		preKeysRange: [creds.firstUnuploadedPreKeyId, range]
	};
};

const xmppSignedPreKey = (key, cipherSuite) => ({
	tag: 'skey',
	attrs: cipherSuite !== undefined ? { key_cipher_suite: cipherSuite } : {},
	content: [
		{ tag: 'id', attrs: {}, content: generics.encodeBigEndian(key.keyId, 3) },
		{ tag: 'value', attrs: {}, content: key.keyPair.public },
		{ tag: 'signature', attrs: {}, content: key.signature }
	]
});

const xmppPreKey = (pair, id, cipherSuite) => ({
	tag: 'key',
	attrs: cipherSuite !== undefined ? { key_cipher_suite: cipherSuite } : {},
	content: [
		{ tag: 'id', attrs: {}, content: generics.encodeBigEndian(id, 3) },
		{ tag: 'value', attrs: {}, content: pair.public }
	]
});

const parseAndInjectE2ESessions = async (node, repository) => {
	const extractKey = key => {
		if (!key) return undefined;
		const cipherSuite = key.attrs?.key_cipher_suite;
		return {
			keyId: WABinary.getBinaryNodeChildUInt(key, 'id', 3),
			publicKey: crypto.generateSignalPubKey(WABinary.getBinaryNodeChildBuffer(key, 'value')),
			signature: WABinary.getBinaryNodeChildBuffer(key, 'signature'),
			...(cipherSuite !== undefined ? { cipherSuite } : {})
		};
	};

	const nodes = WABinary.getBinaryNodeChildren(WABinary.getBinaryNodeChild(node, 'list'), 'user');
	const uniqueNodes = new Map();
	for (const bundleNode of nodes) {
		WABinary.assertNodeErrorFree(bundleNode);
		const jid = bundleNode.attrs?.jid;
		if (typeof jid !== 'string' || !jid) {
			throw new Error('Pre-key bundle response contains a user without a JID');
		}

		const signalAddress = repository.jidToSignalProtocolAddress(jid);
		uniqueNodes.set(signalAddress, bundleNode);
	}

	const bundles = [...uniqueNodes.values()];
	const concurrency = 16;
	for (let offset = 0; offset < bundles.length; offset += concurrency) {
		const batch = bundles.slice(offset, offset + concurrency);
		const results = await Promise.allSettled(batch.map(async bundleNode => {
			const signedKey = WABinary.getBinaryNodeChild(bundleNode, 'skey');
			const key = WABinary.getBinaryNodeChild(bundleNode, 'key');
			const identity = WABinary.getBinaryNodeChildBuffer(bundleNode, 'identity');
			const jid = bundleNode.attrs.jid;
			const registrationId = WABinary.getBinaryNodeChildUInt(bundleNode, 'registration', 4);
			await repository.injectE2ESession({
				jid,
				session: {
					registrationId,
					identityKey: crypto.generateSignalPubKey(identity),
					signedPreKey: extractKey(signedKey),
					preKey: extractKey(key)
				}
			});
		}));
		const failure = results.find(result => result.status === 'rejected');
		if (failure) throw failure.reason;
	}
};

const normalizeDeviceEncodedJid = decoded => {
	const user = decoded?.user;
	const encoded = typeof user === 'string' ? /^(\d+)\.(\d+)$/.exec(user) : null;
	return {
		...decoded,
		user: encoded ? encoded[1] : user,
		device: decoded?.device ?? (encoded ? Number(encoded[2]) : undefined)
	};
};

const extractDeviceJids = (result, myJid, myLid, excludeZeroDevices) => {
	const myPn = normalizeDeviceEncodedJid(WABinary.jidDecode(myJid));
	const myLidAddress = myLid ? normalizeDeviceEncodedJid(WABinary.jidDecode(myLid)) : null;
	const extracted = [];
	for (const userResult of result) {
		const { devices, id } = userResult;
		const decoded = normalizeDeviceEncodedJid(WABinary.jidDecode(id));
		const { user, server, domainType } = decoded;
		const deviceList = devices?.deviceList;
		if (!Array.isArray(deviceList)) continue;
		for (const { id: device, keyIndex, isHosted } of deviceList) {
			const isOwnDevice =
				(myPn.user === user && myPn.device === device) ||
				(myLidAddress?.user === user && myLidAddress.device === device);
			if ((!excludeZeroDevices || device !== 0) && !isOwnDevice && (device === 0 || !!keyIndex)) {
				const deviceDomainType = isHosted
					? domainType === WABinary.WAJIDDomains.LID
						? WABinary.WAJIDDomains.HOSTED_LID
						: WABinary.WAJIDDomains.HOSTED
					: domainType;
				extracted.push({
					user,
					device,
					domainType: deviceDomainType,
					server: WABinary.getServerFromDomainType(server, deviceDomainType)
				});
			}
		}
	}
	return extracted;
};

const getNextPreKeys = async ({ creds, keys }, count, reserveForUpload = false, reportPhase) => {
	if (!Number.isSafeInteger(count) || count <= 0) {
		throw new RangeError(`Pre-key count must be a positive safe integer: ${count}`);
	}
	if (!Number.isSafeInteger(creds.nextPreKeyId) || !Number.isSafeInteger(creds.firstUnuploadedPreKeyId) ||
		creds.nextPreKeyId < 1 || creds.firstUnuploadedPreKeyId < 1 ||
		creds.firstUnuploadedPreKeyId > creds.nextPreKeyId) {
		throw new Error('Pre-key ID counters are invalid');
	}
	const generationStartedAt = Date.now();
	const { newPreKeys, lastPreKeyId, preKeysRange } = (0, generateOrGetPreKeys)(creds, count);
	reportPhase?.('pre-key-generation', generationStartedAt, { generatedCount: Object.keys(newPreKeys).length });
	const update = {
		nextPreKeyId: Math.max(lastPreKeyId + 1, creds.nextPreKeyId),
		firstUnuploadedPreKeyId: reserveForUpload
			? creds.firstUnuploadedPreKeyId
			: Math.max(creds.firstUnuploadedPreKeyId, lastPreKeyId + 1)
	};
	const storeWriteStartedAt = Date.now();
	await keys.set({ 'pre-key': newPreKeys });
	reportPhase?.('pre-key-store-write', storeWriteStartedAt, { writtenCount: Object.keys(newPreKeys).length });
	const storeReadStartedAt = Date.now();
	const preKeys = await (0, getPreKeys)(keys, preKeysRange[0], preKeysRange[0] + preKeysRange[1]);
	reportPhase?.('pre-key-store-read', storeReadStartedAt, { readCount: Object.keys(preKeys).length });
	if (Object.keys(preKeys).length !== count) {
		throw new Error(`Pre-key storage is incomplete: expected ${count}, found ${Object.keys(preKeys).length}`);
	}
	return { update, preKeys, firstUnuploadedPreKeyId: preKeysRange[0] + count };
};

const getNextPreKeysNode = async (state, count, reportPhase) => {
	const { creds } = state;
	const { update, preKeys, firstUnuploadedPreKeyId } = await (0, getNextPreKeys)(state, count, true, reportPhase);
	const nodeStartedAt = Date.now();
	const node = {
		tag: 'iq',
		attrs: {
			xmlns: 'encrypt',
			type: 'set',
			to: WABinary.S_WHATSAPP_NET
		},
		content: [
			{ tag: 'registration', attrs: {}, content: generics.encodeBigEndian(creds.registrationId) },
			{ tag: 'type', attrs: {}, content: Defaults.KEY_BUNDLE_TYPE },
			{ tag: 'identity', attrs: {}, content: creds.signedIdentityKey.public },

			{ tag: 'list', attrs: {}, content: Object.keys(preKeys).map(k => (0, xmppPreKey)(preKeys[+k], +k)) },
			(0, xmppSignedPreKey)(creds.signedPreKey)
		]
	};
	reportPhase?.('pre-key-node-build', nodeStartedAt, { keyCount: Object.keys(preKeys).length });
	return { update, node, firstUnuploadedPreKeyId };
};
