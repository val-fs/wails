import { createHmac, randomBytes } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { deriveWaCallSsrc, WA_CALL_VIDEO_SSRC_SLOTS } from '../Utils/wa-call-media-crypto.js';

export const WA_STUN = Object.freeze({
	MAGIC: 0x2112a442,
	ALLOCATE_REQUEST: 0x0003,
	ALLOCATE_SUCCESS: 0x0103,
	ALLOCATE_ERROR: 0x0113,
	PING: 0x0801,
	PONG: 0x0802,
	RELAY_TOKEN: 0x4000,
	RECEIVER_SUBSCRIPTIONS: 0x4021,
	SENDER_SUBSCRIPTIONS_V2: 0x4025,
	STREAM_DESCRIPTORS: 0x4024,
	PARTICIPANT_COUNT: 0x805a,
	WASM_RELAY_ENDPOINT: 0x0016,
	MESSAGE_INTEGRITY: 0x0008,
	ERROR_CODE: 0x0009
});

const asBytes = value => Buffer.isBuffer(value)
	? Buffer.from(value)
	: value instanceof Uint8Array
		? Buffer.from(value.buffer, value.byteOffset, value.byteLength)
		: Buffer.alloc(0);
const pad4 = length => (4 - (length & 3)) & 3;
const attr = (type, value) => {
	const bytes = asBytes(value);
	const output = Buffer.alloc(4 + bytes.length + pad4(bytes.length));
	output.writeUInt16BE(type, 0);
	output.writeUInt16BE(bytes.length, 2);
	bytes.copy(output, 4);
	return output;
};
const pbVarint = value => {
	let current = BigInt(Number(value) >>> 0);
	const parts = [];
	while (current > 0x7fn) {
		parts.push(Number((current & 0x7fn) | 0x80n));
		current >>= 7n;
	}
	parts.push(Number(current));
	return Buffer.from(parts);
};
const pbField = (number, wire, value) => Buffer.concat([
	pbVarint((number << 3) | wire),
	wire === 2 ? Buffer.concat([pbVarint(value.length), value]) : pbVarint(value)
]);

export const createWaStreamDescriptors = ({ callId, selfDeviceJid, selfStreams } = {}) => {
	const slots = [
		[0, 0, 0], [0, 1, 1], [0, 2, 4],
		[1, 0, 2], [1, 1, 3], [1, 2, 5],
		[2, 0, 7], [2, 1, 8], [2, 2, 6]
	];
	const ssrcs = selfStreams?.length === 9
		? selfStreams
		: slots.map(([, , slot]) => deriveWaCallSsrc(callId, selfDeviceJid, slot));
	return Buffer.concat(slots.map(([layer, payloadType], index) => {
		const fields = [];
		if (layer) fields.push(pbField(1, 0, layer));
		if (payloadType) fields.push(pbField(2, 0, payloadType));
		fields.push(pbField(3, 0, ssrcs[index]));
		return pbField(1, 2, Buffer.concat(fields));
	}));
};

const createGroupSenderSubscriptions = ({ selfStreams, selfPid, isVideo = false }) => {
	if (!Number.isInteger(selfPid) || selfPid < 0) return Buffer.alloc(0);
	const layerSlots = [
		{ layer: 0, indexes: [0, 1, 2] },
		...(isVideo ? [{ layer: 1, indexes: [3, 4, 5] }, { layer: 2, indexes: [6, 7, 8] }] : [])
	];
	const subscriptions = layerSlots.map(({ layer, indexes }) => {
		const ssrcs = Buffer.concat(indexes.map(index => pbVarint(selfStreams[index])));
		const assignment = Buffer.concat([
			pbField(1, 2, ssrcs),
			pbField(2, 2, Buffer.concat([pbField(1, 0, selfPid), pbField(2, 0, layer === 0 ? 0 : 1)]))
		]);
		return pbField(1, 2, pbField(1, 2, assignment));
	});
	return Buffer.concat(subscriptions);
};

const createGroupReceiverSubscriptions = ({ selfPid, participantPids, isVideo = false }) => {
	if (!isVideo || !Number.isInteger(selfPid) || selfPid < 0) return Buffer.alloc(0);
	return Buffer.concat([...new Set(participantPids)].filter(pid => Number.isInteger(pid) && pid >= 0 && pid !== selfPid).map(pid => {
		const rxSubscriptions = Buffer.concat([
			pbField(1, 2, pbVarint(selfPid)),
			pbField(2, 2, Buffer.concat([pbField(1, 0, pid), pbField(2, 0, 0)]))
		]);
		return pbField(1, 2, Buffer.concat([pbField(1, 0, pid), pbField(2, 2, rxSubscriptions)]));
	}));
};

export const encodeWaRelayEndpoint = endpoint => {
	if (!endpoint?.ip || !Number.isInteger(endpoint.port)) throw new TypeError('Relay IPv4 address and port are required');
	const octets = endpoint.ip.split('.').map(Number);
	if (octets.length !== 4 || octets.some(value => !Number.isInteger(value) || value < 0 || value > 255)) {
		throw Object.assign(new Error('WASM_RELAY_ENDPOINT currently requires an IPv4 relay candidate'), { code: 'WA_RELAY_IPV4_REQUIRED' });
	}
	const output = Buffer.alloc(8);
	output.writeUInt16BE(1, 0);
	output.writeUInt16BE(endpoint.port ^ 0x2112, 2);
	for (let index = 0; index < 4; index++) output[4 + index] = octets[index] ^ [0x21, 0x12, 0xa4, 0x42][index];
	return output;
};

export const buildWaStunAllocateRequest = ({
	endpoint,
	callId,
	selfDeviceJid,
	selfStreams,
	isGroup = false,	isVideo = false,
	participantPids = [],
	selfPid,
	transactionId = randomBytes(12)
} = {}) => {
	const txid = asBytes(transactionId);
	if (txid.length !== 12) throw new RangeError('STUN transaction ID must be exactly 12 bytes');
	const token = asBytes(endpoint?.rawToken);

	const integrityKey = asBytes(endpoint?.relayKeyAscii);
	if (!token.length) throw Object.assign(new Error('The selected relay candidate has no matching <token id>'), { code: 'WA_RELAY_TOKEN_MISSING' });
	if (!integrityKey.length) throw Object.assign(new Error('The relay <key> ASCII bytes required for STUN MESSAGE-INTEGRITY are missing'), { code: 'WA_RELAY_MI_KEY_MISSING' });
	const streams = selfStreams?.length === 9
		? selfStreams
		: WA_CALL_VIDEO_SSRC_SLOTS.map(slot => deriveWaCallSsrc(callId, selfDeviceJid, slot));
	const attributes = [attr(WA_STUN.RELAY_TOKEN, token)];
	if (isGroup) {
		const senderSubscriptions = createGroupSenderSubscriptions({ selfStreams: streams, selfPid, isVideo });
		if (senderSubscriptions.length) attributes.push(attr(WA_STUN.SENDER_SUBSCRIPTIONS_V2, senderSubscriptions));
		const receiverSubscriptions = createGroupReceiverSubscriptions({ selfPid, participantPids, isVideo });
		if (receiverSubscriptions.length) attributes.push(attr(WA_STUN.RECEIVER_SUBSCRIPTIONS, receiverSubscriptions));
	}
	attributes.push(attr(WA_STUN.STREAM_DESCRIPTORS, createWaStreamDescriptors({ callId, selfDeviceJid, selfStreams: streams })));
	if (isGroup) {
		const remotePids = [...new Set(participantPids)].filter(pid => Number.isInteger(pid) && pid >= 0 && pid !== selfPid);
		const count = Buffer.alloc(4);
		count.writeUInt32BE(remotePids.length + 1, 0);
		attributes.push(attr(WA_STUN.PARTICIPANT_COUNT, count));
	}
	attributes.push(attr(WA_STUN.WASM_RELAY_ENDPOINT, encodeWaRelayEndpoint(endpoint)));
	const body = Buffer.concat(attributes);
	const header = Buffer.alloc(20);
	header.writeUInt16BE(WA_STUN.ALLOCATE_REQUEST, 0);
	header.writeUInt16BE(body.length + 24, 2);
	header.writeUInt32BE(WA_STUN.MAGIC, 4);
	txid.copy(header, 8);
	const digest = createHmac('sha1', integrityKey).update(header).update(body).digest();
	return { transactionId: txid, packet: Buffer.concat([header, body, attr(WA_STUN.MESSAGE_INTEGRITY, digest)]) };
};

export const parseWaStunMessage = packet => {
	const bytes = asBytes(packet);
	if (bytes.length < 20 || bytes.readUInt32BE(4) !== WA_STUN.MAGIC) return null;
	const length = bytes.readUInt16BE(2);
	if ((length & 3) !== 0 || 20 + length > bytes.length) return null;
	const attributes = new Map();
	for (let offset = 20; offset + 4 <= 20 + length;) {
		const type = bytes.readUInt16BE(offset);
		const size = bytes.readUInt16BE(offset + 2);
		if (offset + 4 + size > 20 + length) return null;
		const list = attributes.get(type) || [];
		list.push(Buffer.from(bytes.subarray(offset + 4, offset + 4 + size)));
		attributes.set(type, list);
		offset += 4 + size + pad4(size);
	}
	return {
		type: bytes.readUInt16BE(0),
		transactionId: Buffer.from(bytes.subarray(8, 20)),
		attributes,
		get(type) { return attributes.get(type)?.[0] || null; }
	};
};

const bindUdp = socket => new Promise((resolve, reject) => {
	const onError = error => { socket.off('listening', onListening); reject(error); };
	const onListening = () => { socket.off('error', onError); resolve(socket.address()); };
	socket.once('error', onError);
	socket.once('listening', onListening);
	socket.bind(0, '0.0.0.0');
});

export const allocateWaCallRelay = async ({
	endpoint,
	callId,
	selfDeviceJid,
	selfStreams,
	isGroup,
	participantPids,
	selfPid,
	timeoutMs = 10_000
} = {}) => {
	if (!endpoint?.ip || !Number.isInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65535) throw new TypeError('A valid relay endpoint is required');
	if (endpoint.protocol !== 0) throw Object.assign(new Error('The Wails media transport currently requires a UDP TE2 candidate'), { code: 'WA_RELAY_UDP_REQUIRED' });
	if (!endpoint.ip.includes('.') || endpoint.ip.includes(':')) throw Object.assign(new Error('WASM relay allocation requires an IPv4 TE2 candidate'), { code: 'WA_RELAY_IPV4_REQUIRED' });
	const socket = createSocket('udp4');
	let local;
	try {
		local = await bindUdp(socket);
		const request = buildWaStunAllocateRequest({ endpoint, callId, selfDeviceJid, selfStreams, isGroup, participantPids, selfPid });
		const response = await new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(Object.assign(new Error(`WhatsApp STUN Allocate timed out after ${timeoutMs} ms`), { code: 'WA_RELAY_ALLOCATE_TIMEOUT' })), timeoutMs);
			const cleanup = () => { clearTimeout(timer); socket.off('message', onMessage); socket.off('error', onError); };
			const onError = error => { cleanup(); reject(error); };
			const onMessage = packet => {
				const parsed = parseWaStunMessage(packet);
				if (!parsed || !parsed.transactionId.equals(request.transactionId)) return;
				cleanup();
				if (parsed.type === WA_STUN.ALLOCATE_ERROR) {
					const errorData = parsed.get(WA_STUN.ERROR_CODE);
					const status = errorData?.length >= 4 ? (errorData[2] & 7) * 100 + errorData[3] : undefined;
					reject(Object.assign(new Error(`WhatsApp relay rejected STUN Allocate${status ? ` (${status})` : ''}`), { code: 'WA_RELAY_ALLOCATE_REJECTED', statusCode: status }));
				} else if (parsed.type !== WA_STUN.ALLOCATE_SUCCESS) {
					reject(Object.assign(new Error(`Unexpected STUN Allocate response 0x${parsed.type.toString(16)}`), { code: 'WA_RELAY_ALLOCATE_BAD_RESPONSE' }));
				} else resolve(parsed);
			};
			socket.on('message', onMessage);
			socket.once('error', onError);
			socket.send(request.packet, endpoint.port, endpoint.ip, error => { if (error) { cleanup(); reject(error); } });
		});
		return { localPort: local.port, response, transactionId: request.transactionId, endpoint };
	} finally {
		await new Promise(resolve => { try { socket.close(resolve); } catch { resolve(); } });
	}
};

export const buildWaConsentPing = (transactionId = randomBytes(12)) => {
	const txid = asBytes(transactionId);
	if (txid.length !== 12) throw new RangeError('STUN ping transaction ID must be exactly 12 bytes');
	const packet = Buffer.alloc(20);
	packet.writeUInt16BE(WA_STUN.PING, 0);
	packet.writeUInt32BE(WA_STUN.MAGIC, 4);
	txid.copy(packet, 8);
	return packet;
};
