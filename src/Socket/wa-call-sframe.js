import { createCipheriv, createDecipheriv, hkdfSync, timingSafeEqual } from 'node:crypto';
import { normalizeWaCallParticipantJid } from '../Utils/wa-call-media-crypto.js';

const asBuffer = value => Buffer.isBuffer(value)
	? Buffer.from(value)
	: value instanceof Uint8Array
		? Buffer.from(value.buffer, value.byteOffset, value.byteLength)
		: (() => { throw new TypeError('SFrame values must be Buffer or Uint8Array'); })();

const encodeVarint = value => {
	let current = BigInt(value);
	if (current < 0n) throw new RangeError('SFrame varints cannot be negative');
	const bytes = [];
	while (current > 0x7fn) {
		bytes.push(Number((current & 0x7fn) | 0x80n));
		current >>= 7n;
	}
	bytes.push(Number(current));
	return Buffer.from(bytes);
};

const decodeVarint = (buffer, offset) => {
	let value = 0n;
	let shift = 0n;
	for (let index = offset; index < buffer.length && index - offset < 10; index++) {
		const byte = buffer[index];
		value |= BigInt(byte & 0x7f) << shift;
		if (!(byte & 0x80)) return { value, next: index + 1 };
		shift += 7n;
	}
	return null;
};

const deriveSFrameKey = (callKey, participantId) => {
	const key = asBuffer(callKey);
	if (key.length !== 32) throw new RangeError('SFrame call key must be 32 bytes');
	const id = normalizeWaCallParticipantJid(participantId);
	if (!id) throw new TypeError('SFrame sender participant ID is required');
	const material = Buffer.from(hkdfSync('sha256', key.subarray(16, 32), key.subarray(0, 16), Buffer.concat([Buffer.from('e2e sframe key'), Buffer.from(id)]), 32));
	return Buffer.from(material.subarray(0, 16));
};

const makeNonce = counter => {
	const nonce = Buffer.alloc(12);
	nonce.writeBigUInt64LE(BigInt(counter), 4);
	return nonce;
};

export const createWaCallSFrameContext = ({ callKey, participantId, keyId = 0 } = {}) => {
	if (!Number.isInteger(keyId) || keyId < 0 || keyId > 0xffffffff) throw new RangeError('SFrame keyId must be a uint32');
	const key = deriveSFrameKey(callKey, participantId);
	let sendCounter = 0n;
	let highestReceived = -1n;
	const receivedCounters = new Set();
	let closed = false;
	const assertOpen = () => { if (closed) throw new Error('SFrame context is closed'); };

	const encrypt = plaintext => {
		assertOpen();
		const counter = sendCounter++;
		if (sendCounter > 0xffffffffffffffffn) throw new RangeError('SFrame counter exhausted');
		const cipher = createCipheriv('aes-128-gcm', key, makeNonce(counter), { authTagLength: 16 });
		const ciphertext = Buffer.concat([cipher.update(asBuffer(plaintext)), cipher.final()]);
		const tag = cipher.getAuthTag();
		const counterBytes = encodeVarint(counter);
		const keyBytes = encodeVarint(keyId);
		const header = Buffer.concat([counterBytes, keyBytes]);
		if (header.length > 255) throw new RangeError('SFrame header exceeds one-byte length');
		return Buffer.concat([ciphertext, tag, header, Buffer.from([header.length])]);
	};

	const decrypt = frame => {
		assertOpen();
		const bytes = asBuffer(frame);
		if (bytes.length < 18) return null;
		const headerLength = bytes[bytes.length - 1];
		if (!headerLength || headerLength + 17 > bytes.length) return null;
		const headerStart = bytes.length - 1 - headerLength;
		const counterField = decodeVarint(bytes.subarray(headerStart, bytes.length - 1), 0);
		if (!counterField) return null;
		const keyField = decodeVarint(bytes.subarray(headerStart, bytes.length - 1), counterField.next);
		if (!keyField || keyField.next !== headerLength || keyField.value !== BigInt(keyId)) return null;
		const counter = counterField.value;
		if (receivedCounters.has(counter.toString())) return null;
		if (highestReceived >= 0n && counter + 128n < highestReceived) return null;
		const tagStart = headerStart - 16;
		if (tagStart < 0) return null;
		const ciphertext = bytes.subarray(0, tagStart);
		const tag = bytes.subarray(tagStart, headerStart);
		try {
			const decipher = createDecipheriv('aes-128-gcm', key, makeNonce(counter), { authTagLength: 16 });
			decipher.setAuthTag(tag);
			const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
			receivedCounters.add(counter.toString());
			if (counter > highestReceived) highestReceived = counter;
			if (receivedCounters.size > 256) {
				const floor = highestReceived > 128n ? highestReceived - 128n : 0n;
				for (const value of receivedCounters) if (BigInt(value) < floor) receivedCounters.delete(value);
			}
			return plaintext;
		} catch {
			return null;
		}
	};

	return {
		participantId: normalizeWaCallParticipantJid(participantId),
		keyId,
		encrypt,
		decrypt,
		close() { if (!closed) { closed = true; key.fill(0); receivedCounters.clear(); } }
	};
};

export const createWaCallGroupSFrameSet = ({ callKey, selfDeviceJid, peerDeviceJids = [], keyId = 0 } = {}) => {
	const send = createWaCallSFrameContext({ callKey, participantId: selfDeviceJid, keyId });
	const receive = new Map();
	for (const jid of peerDeviceJids) receive.set(normalizeWaCallParticipantJid(jid), createWaCallSFrameContext({ callKey, participantId: jid, keyId }));
	return {
		protect: payload => send.encrypt(payload),
		unprotect: (participantJid, payload) => receive.get(normalizeWaCallParticipantJid(participantJid))?.decrypt(payload) || null,
		close() { send.close(); for (const context of receive.values()) context.close(); receive.clear(); }
	};
};
