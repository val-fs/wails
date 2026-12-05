import { createCipheriv, createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import { SrtpSession } from 'rtp-packet';
import { deriveWaCallSrtpKey, deriveWaCallSsrc, normalizeWaCallParticipantJid } from '../Utils/wa-call-media-crypto.js';
import { parseWaRtpPacket } from './wa-call-media-rtp.js';
import { createWaCallGroupSFrameSet } from './wa-call-sframe.js';

const PROFILE = 'AES_CM_128_HMAC_SHA1_80';
const DEFAULT_WARP_TAG_BYTES = 4;
const toBuffer = value => Buffer.isBuffer(value)
	? Buffer.from(value)
	: value instanceof Uint8Array
		? Buffer.from(value.buffer, value.byteOffset, value.byteLength)
		: (() => { throw new TypeError('Key/packet must be Buffer or Uint8Array'); })();

const deriveRfc3711 = (masterKey, masterSalt, label, length) => {
	if (masterKey.length !== 16 || masterSalt.length !== 14) throw new RangeError('SRTP master key/salt must be 16/14 bytes');
	const iv = Buffer.alloc(16);
	masterSalt.copy(iv, 0);
	iv[7] ^= label;
	const cipher = createCipheriv('aes-128-ctr', masterKey, iv);
	return Buffer.concat([cipher.update(Buffer.alloc(length)), cipher.final()]).subarray(0, length);
};

const deriveE2eSession = master => ({
	cipherKey: deriveRfc3711(master.masterKey, master.masterSalt, 0x00, 16),
	authKey: deriveRfc3711(master.masterKey, master.masterSalt, 0x01, 20),
	sessionSalt: deriveRfc3711(master.masterKey, master.masterSalt, 0x02, 14)
});

const deriveHbhSrtpMaster = hbhKey => {
	const bytes = toBuffer(hbhKey);
	if (bytes.length !== 30) throw new RangeError('hbh_key must contain 30 bytes: 14-byte salt seed + 16-byte key seed');
	const saltSeed = bytes.subarray(0, 14);
	const keySeed = bytes.subarray(14, 30);
	const derivedSalt = Buffer.from(hkdfSync('sha256', saltSeed, Buffer.alloc(32), Buffer.from('hbh srtp salt'), 32));
	const material = Buffer.from(hkdfSync('sha256', keySeed, derivedSalt, Buffer.from('hbh srtp key'), 30));
	return { masterKey: Buffer.from(material.subarray(0, 16)), masterSalt: Buffer.from(material.subarray(16, 30)), derivedSalt, material };
};

const deriveHbhSrtcpMaster = hbhKey => {
	const bytes = toBuffer(hbhKey);
	const saltSeed = bytes.subarray(0, 14);
	const keySeed = bytes.subarray(14, 30);
	const derivedSalt = Buffer.from(hkdfSync('sha256', saltSeed, Buffer.alloc(32), Buffer.from('hbh srtcp salt'), 32));
	const material = Buffer.from(hkdfSync('sha256', keySeed, derivedSalt, Buffer.from('hbh srtcp key'), 30));
	return { masterKey: Buffer.from(material.subarray(0, 16)), masterSalt: Buffer.from(material.subarray(16, 30)), derivedSalt, material };
};

const buildE2eIv = (salt, ssrc, packetIndex) => {
	const iv = Buffer.alloc(16);
	salt.copy(iv, 2);
	const ssrcBytes = Buffer.alloc(4);
	ssrcBytes.writeUInt32BE(ssrc >>> 0, 0);
	for (let i = 0; i < 4; i++) iv[4 + i] ^= ssrcBytes[i];
	const indexBytes = Buffer.alloc(6);
	indexBytes.writeUIntBE(packetIndex, 0, 6);
	for (let i = 0; i < 6; i++) iv[8 + i] ^= indexBytes[i];
	return iv;
};

const cryptPayload = (payload, key, iv) => {
	const cipher = createCipheriv('aes-128-ctr', key, iv);
	return Buffer.concat([cipher.update(payload), cipher.final()]);
};

const warpTag = (authKey, packetWithoutTag, roc, tagLength = DEFAULT_WARP_TAG_BYTES) => {
	const rocBytes = Buffer.alloc(4);
	rocBytes.writeUInt32BE(roc >>> 0, 0);
	return createHmac('sha1', authKey)
		.update(packetWithoutTag)
		.update(rocBytes)
		.digest()
		.subarray(0, tagLength);
};

const nextSendIndex = (states, ssrc, sequenceNumber) => {
	const previous = states.get(ssrc) || { roc: 0, lastSequence: -1 };
	let roc = previous.roc;
	if (previous.lastSequence >= 0 && previous.lastSequence - sequenceNumber > 0x8000) roc++;
	states.set(ssrc, { roc, lastSequence: sequenceNumber });
	return { roc, index: roc * 0x10000 + sequenceNumber };
};

const guessReceiveIndex = (states, ssrc, sequenceNumber) => {
	const previous = states.get(ssrc) || { roc: 0, lastSequence: -1, highestIndex: -1, window: 0n };
	let roc = Number.isInteger(previous.roc) ? previous.roc : 0;
	const lastSequence = Number.isInteger(previous.lastSequence) ? previous.lastSequence : -1;
	if (lastSequence >= 0) {
		if (lastSequence < 0x8000) {
			if (sequenceNumber - lastSequence > 0x8000 && roc > 0) roc--;
		} else if (lastSequence - sequenceNumber > 0x8000) roc++;
	}
	return { roc, index: roc * 0x10000 + sequenceNumber };
};

const canAcceptReceiveIndex = (states, ssrc, index) => {
	if (!Number.isSafeInteger(index) || index < 0) return false;
	const state = states.get(ssrc);
	if (!state || !Number.isSafeInteger(state.highestIndex) || state.highestIndex < 0) return true;
	if (index > state.highestIndex) return true;
	const distance = state.highestIndex - index;
	if (distance >= 64) return false;
	return (state.window & (1n << BigInt(distance))) === 0n;
};

const updateReceiveIndex = (states, ssrc, sequenceNumber, roc, index) => {
	let current = states.get(ssrc);
	if (!current) {
		states.set(ssrc, { roc, lastSequence: sequenceNumber, highestIndex: index, window: 1n });
		return;
	}
	if (index > current.highestIndex) {
		const shift = BigInt(index - current.highestIndex);
		const mask = (1n << 64n) - 1n;
		current.window = shift >= 64n ? 1n : ((current.window << shift) | 1n) & mask;
		current.highestIndex = index;
		current.roc = roc;
		current.lastSequence = sequenceNumber;
	} else {
		const distance = current.highestIndex - index;
		if (distance < 64) current.window |= 1n << BigInt(distance);
	}
};

export const createWaCallMediaSecurity = ({
	callKey,
	selfDeviceJid,
	peerDeviceJid,
	hbhKey,
	verifyWarpTag = false,
	warpMiTagLength = DEFAULT_WARP_TAG_BYTES
}) => {
	if (!Number.isInteger(warpMiTagLength) || warpMiTagLength < 1 || warpMiTagLength > 20) throw new RangeError('warpMiTagLength must be 1..20');
	const rootKey = toBuffer(callKey);
	const hbhBytes = hbhKey === undefined || hbhKey === null ? null : toBuffer(hbhKey);
	if (hbhBytes && hbhBytes.length !== 30) throw new RangeError('hbh_key must decode to exactly 30 bytes (masterKey 16 + masterSalt 14)');
	if (rootKey.length !== 32) throw new RangeError('WhatsApp callKey must contain exactly 32 bytes');
	if (typeof selfDeviceJid !== 'string' || !selfDeviceJid || typeof peerDeviceJid !== 'string' || !peerDeviceJid) {
		throw new TypeError('Self and peer device LIDs are required for 1:1 E2E media');
	}
	const ownMaster = deriveWaCallSrtpKey(rootKey, selfDeviceJid);
	const peerMaster = deriveWaCallSrtpKey(rootKey, peerDeviceJid);
	const sendE2e = deriveE2eSession(ownMaster);
	const receiveE2e = deriveE2eSession(peerMaster);
	const sendStates = new Map();
	const receiveStates = new Map();

	let hbhRtp = null;
	let hbhRtcp = null;
	let hbhRtpMaster = null;
	let hbhRtcpMaster = null;
	if (hbhBytes) {
		hbhRtpMaster = deriveHbhSrtpMaster(hbhBytes);
		hbhRtcpMaster = deriveHbhSrtcpMaster(hbhBytes);
		hbhRtp = new SrtpSession({ profile: PROFILE, masterKey: hbhRtpMaster.masterKey, masterSalt: hbhRtpMaster.masterSalt });
		hbhRtcp = new SrtpSession({ profile: PROFILE, masterKey: hbhRtcpMaster.masterKey, masterSalt: hbhRtcpMaster.masterSalt });
	}

	let closed = false;
	const assertOpen = () => { if (closed) throw new Error('WhatsApp media security context is closed'); };

	const protectE2eRtp = packet => {
		assertOpen();
		const input = toBuffer(packet);
		const parsed = parseWaRtpPacket(input);
		if (!parsed || !parsed.payload.length) throw new TypeError('Invalid RTP packet for E2E protection');
		const { roc, index } = nextSendIndex(sendStates, parsed.ssrc, parsed.sequenceNumber);
		const iv = buildE2eIv(sendE2e.sessionSalt, parsed.ssrc, index);
		const encryptedPayload = cryptPayload(parsed.payload, sendE2e.cipherKey, iv);
		const protectedPacket = Buffer.concat([input.subarray(0, parsed.headerLength), encryptedPayload]);
		return Buffer.concat([protectedPacket, warpTag(sendE2e.authKey, protectedPacket, roc, warpMiTagLength)]);
	};

	const unprotectE2eRtp = packet => {
		assertOpen();
		const input = toBuffer(packet);
		if (input.length < 16 + warpMiTagLength + 1) return null;
		const protectedPacket = input.subarray(0, input.length - warpMiTagLength);
		const parsed = parseWaRtpPacket(protectedPacket);
		if (!parsed || !parsed.payload.length) return null;
		const { roc, index } = guessReceiveIndex(receiveStates, parsed.ssrc, parsed.sequenceNumber);
		if (!canAcceptReceiveIndex(receiveStates, parsed.ssrc, index)) return null;
		if (verifyWarpTag) {
			const received = input.subarray(input.length - warpMiTagLength);
			const expected = warpTag(receiveE2e.authKey, protectedPacket, roc, warpMiTagLength);
			if (!timingSafeEqual(received, expected)) return null;
		}
		const iv = buildE2eIv(receiveE2e.sessionSalt, parsed.ssrc, index);
		const plaintext = cryptPayload(parsed.payload, receiveE2e.cipherKey, iv);
		updateReceiveIndex(receiveStates, parsed.ssrc, parsed.sequenceNumber, roc, index);
		return Buffer.concat([protectedPacket.subarray(0, parsed.headerLength), plaintext]);
	};

	return {
		layers: Object.freeze(hbhRtp ? ['e2e-srtp', 'relay-hbh-srtp'] : ['e2e-srtp']),
		protectRtp(packet) {
			const e2ePacket = protectE2eRtp(packet);
			return hbhRtp ? hbhRtp.protectRtp(e2ePacket) : e2ePacket;
		},
		unprotectRtp(packet) {
			assertOpen();
			const inner = hbhRtp ? hbhRtp.unprotectRtp(toBuffer(packet)) : toBuffer(packet);
			return inner ? unprotectE2eRtp(inner) : null;
		},
		protectRtcp(packet) {
			assertOpen();
			if (!hbhRtcp) throw new Error('RTCP is relay-protected only; no HBH key was negotiated');
			return hbhRtcp.protectRtcp(toBuffer(packet));
		},
		unprotectRtcp(packet) {
			assertOpen();
			if (!hbhRtcp) return null;
			return hbhRtcp.unprotectRtcp(toBuffer(packet));
		},
		close() {
			if (closed) return;
			closed = true;
			hbhRtp?.close?.();
			hbhRtcp?.close?.();
			for (const material of [hbhRtpMaster, hbhRtcpMaster].filter(Boolean)) {
				material.masterKey.fill(0); material.masterSalt.fill(0); material.derivedSalt.fill(0); material.material.fill(0);
			}
			rootKey.fill(0);
			for (const material of [ownMaster, peerMaster]) {
				material.masterKey.fill(0);
				material.masterSalt.fill(0);
			}
			for (const material of [sendE2e, receiveE2e]) {
				material.cipherKey.fill(0);
				material.authKey.fill(0);
				material.sessionSalt.fill(0);
			}
			sendStates.clear();
			receiveStates.clear();
		}
	};
};

export const createWaCallGroupMediaSecurity = ({ callKey, selfDeviceJid, peerDeviceJids = [], callId, hbhKey, keyId = 0 }) => {
	const key = toBuffer(callKey);
	if (key.length !== 32) throw new RangeError('Group callKey must be 32 bytes');
	const relayKey = Buffer.from(toBuffer(hbhKey));
	if (relayKey.length !== 30) throw new RangeError('Group relay hbh_key must be exactly 30 bytes');
	const rtpMaster = deriveHbhSrtpMaster(relayKey);
	const rtcpMaster = deriveHbhSrtcpMaster(relayKey);
	const hbhRtp = new SrtpSession({ profile: PROFILE, masterKey: rtpMaster.masterKey, masterSalt: rtpMaster.masterSalt });
	const hbhRtcp = new SrtpSession({ profile: PROFILE, masterKey: rtcpMaster.masterKey, masterSalt: rtcpMaster.masterSalt });
	const sframe = createWaCallGroupSFrameSet({ callKey: key, selfDeviceJid, peerDeviceJids, keyId });
	const senderBySsrc = new Map();
	for (const jid of peerDeviceJids) {
		for (const slot of [0, 1, 4, 2, 3, 5, 7, 8, 6]) senderBySsrc.set(deriveWaCallSsrc(callId, jid, slot), normalizeWaCallParticipantJid(jid));
	}
	let closed = false;
	const assertOpen = () => { if (closed) throw new Error('Group media security context is closed'); };
	return {
		layers: Object.freeze(['sframe-e2e', 'relay-hbh-srtp']),
		protectRtp(packet) {
			assertOpen();
			const input = toBuffer(packet);
			const parsed = parseWaRtpPacket(input);
			if (!parsed || !parsed.payload.length) throw new TypeError('Invalid RTP packet for group SFrame protection');
			const protectedPayload = sframe.protect(parsed.payload);
			const sframePacket = Buffer.concat([input.subarray(0, parsed.headerLength), protectedPayload]);
			return hbhRtp.protectRtp(sframePacket);
		},
		unprotectRtp(packet) {
			assertOpen();
			const inner = hbhRtp.unprotectRtp(toBuffer(packet));
			if (!inner) return null;
			const parsed = parseWaRtpPacket(inner);
			if (!parsed) return null;
			const sender = senderBySsrc.get(parsed.ssrc);
			if (!sender) return null;
			const clearPayload = sframe.unprotect(sender, parsed.payload);
			if (!clearPayload) return null;
			return Buffer.concat([inner.subarray(0, parsed.headerLength), clearPayload]);
		},
		protectRtcp(packet) { assertOpen(); return hbhRtcp.protectRtcp(toBuffer(packet)); },
		unprotectRtcp(packet) { assertOpen(); return hbhRtcp.unprotectRtcp(toBuffer(packet)); },
		rekey(nextCallKey, nextKeyId = keyId + 1) {
			assertOpen();
			return createWaCallGroupMediaSecurity({ callKey: nextCallKey, selfDeviceJid, peerDeviceJids, callId, hbhKey: relayKey, keyId: nextKeyId });
		},
		close() {
			if (closed) return;
			closed = true;
			sframe.close();
			for (const material of [rtpMaster, rtcpMaster]) {
				material.masterKey.fill(0); material.masterSalt.fill(0); material.derivedSalt.fill(0); material.material.fill(0);
			}
			relayKey.fill(0); key.fill(0); senderBySsrc.clear();
			hbhRtp.close?.(); hbhRtcp.close?.();
		}
	};
};
