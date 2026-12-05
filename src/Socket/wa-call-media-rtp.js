export const WA_RTP_PAYLOAD_MLOW = 120;
export const WA_RTP_PAYLOAD_MLOW_RED = 121;
export const WA_RTP_EXTENSION_PROFILE_WARP = 0xdebe;
export const WA_WARP_AUDIO_PIGGYBACK_WORD = 0x30010000;

const toBuffer = value => Buffer.isBuffer(value)
	? value
	: value instanceof Uint8Array
		? Buffer.from(value.buffer, value.byteOffset, value.byteLength)
		: (() => { throw new TypeError('RTP payload must be Buffer or Uint8Array'); })();

export const buildWaAudioRtpPacket = ({ payload, sequenceNumber, timestamp, ssrc, marker = false, packetIndex = 0, payloadType = WA_RTP_PAYLOAD_MLOW }) => {
	const body = toBuffer(payload);
	if (!body.length) throw new TypeError('MLow payload cannot be empty');
	if (![WA_RTP_PAYLOAD_MLOW, WA_RTP_PAYLOAD_MLOW_RED].includes(payloadType)) throw new RangeError('Unsupported WhatsApp audio payload type');
	const hasPiggyback = packetIndex >= 2;
	const headerLength = hasPiggyback ? 20 : 16;
	const packet = Buffer.allocUnsafe(headerLength + body.length);
	packet[0] = 0x90;
	packet[1] = (marker ? 0x80 : 0) | payloadType;
	packet.writeUInt16BE(sequenceNumber & 0xffff, 2);
	packet.writeUInt32BE(timestamp >>> 0, 4);
	packet.writeUInt32BE(ssrc >>> 0, 8);
	packet.writeUInt16BE(WA_RTP_EXTENSION_PROFILE_WARP, 12);
	packet.writeUInt16BE(hasPiggyback ? 1 : 0, 14);
	if (hasPiggyback) packet.writeUInt32BE(WA_WARP_AUDIO_PIGGYBACK_WORD, 16);
	body.copy(packet, headerLength);
	return packet;
};

export const parseWaRtpPacket = input => {
	const packet = toBuffer(input);
	if (packet.length < 16 || (packet[0] >>> 6) !== 2) return null;
	const csrcCount = packet[0] & 0x0f;
	const hasExtension = !!(packet[0] & 0x10);
	const hasPadding = !!(packet[0] & 0x20);
	let headerLength = 12 + csrcCount * 4;
	if (packet.length < headerLength) return null;
	let extensionProfile;
	let extension = Buffer.alloc(0);
	if (hasExtension) {
		if (packet.length < headerLength + 4) return null;
		extensionProfile = packet.readUInt16BE(headerLength);
		const extensionWords = packet.readUInt16BE(headerLength + 2);
		const extensionLength = extensionWords * 4;
		const extensionStart = headerLength + 4;
		headerLength = extensionStart + extensionLength;
		if (packet.length < headerLength) return null;
		extension = packet.subarray(extensionStart, headerLength);
	}
	let payloadEnd = packet.length;
	if (hasPadding) {
		const paddingLength = packet[packet.length - 1];
		if (!paddingLength || paddingLength > packet.length - headerLength) return null;
		payloadEnd -= paddingLength;
	}
	if (payloadEnd < headerLength) return null;
	return {
		marker: !!(packet[1] & 0x80),
		payloadType: packet[1] & 0x7f,
		sequenceNumber: packet.readUInt16BE(2),
		timestamp: packet.readUInt32BE(4),
		ssrc: packet.readUInt32BE(8),
		headerLength,
		extensionProfile,
		extension,
		payload: packet.subarray(headerLength, payloadEnd)
	};
};

export const inspectWarpAudioExtension = parsed => {
	if (!parsed || parsed.extensionProfile !== WA_RTP_EXTENSION_PROFILE_WARP || parsed.extension.length < 4) return null;
	return parsed.extension.readUInt32BE(0);
};

const findStartCodes = bytes => {
	const starts = [];
	for (let i = 0; i + 3 < bytes.length;) {
		if (bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 1) {
			starts.push({ prefix: i, data: i + 3 }); i += 3;
		} else if (i + 4 < bytes.length && bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 0 && bytes[i + 3] === 1) {
			starts.push({ prefix: i, data: i + 4 }); i += 4;
		} else i++;
	}
	return starts;
};

export const splitH264AnnexB = input => {
	const bytes = toBuffer(input);
	const starts = findStartCodes(bytes);
	if (!starts.length) return bytes.length ? [Buffer.from(bytes)] : [];
	return starts.map((start, index) => Buffer.from(bytes.subarray(start.data, starts[index + 1]?.prefix ?? bytes.length))).filter(nal => nal.length);
};

export const packetizeH264FuA = (nal, maxPayload = 1100) => {
	const bytes = toBuffer(nal);
	if (bytes.length < 2) throw new TypeError('H.264 NAL unit is too short');
	if (bytes.length <= maxPayload) return [Buffer.from(bytes)];
	if (maxPayload < 3) throw new RangeError('maxPayload must be at least 3 bytes');
	const indicator = (bytes[0] & 0xe0) | 28;
	const type = bytes[0] & 0x1f;
	const fragmentBytes = maxPayload - 2;
	const output = [];
	for (let offset = 1; offset < bytes.length;) {
		const end = Math.min(bytes.length, offset + fragmentBytes);
		const start = offset === 1;
		const last = end === bytes.length;
		const packet = Buffer.allocUnsafe(2 + end - offset);
		packet[0] = indicator;
		packet[1] = type | (start ? 0x80 : 0) | (last ? 0x40 : 0);
		bytes.copy(packet, 2, offset, end);
		output.push(packet);
		offset = end;
	}
	return output;
};

export const WA_RTP_PAYLOAD_H264 = 97;
export const WA_RTP_VIDEO_EXTENSION_BYTES = 12;

export const buildWaVideoRtpPacket = ({
	payload,
	sequenceNumber,
	timestamp,
	ssrc,
	marker = false,
	keyframe = false,
	transportSequence = 0,
	bandwidth = 0,
	frameOffset = 0
} = {}) => {
	const body = toBuffer(payload);
	if (!body.length) throw new TypeError('H.264 RTP payload cannot be empty');
	const packet = Buffer.alloc(28 + body.length);
	packet[0] = 0x90;
	packet[1] = (marker ? 0x80 : 0) | WA_RTP_PAYLOAD_H264;
	packet.writeUInt16BE(sequenceNumber & 0xffff, 2);
	packet.writeUInt32BE(timestamp >>> 0, 4);
	packet.writeUInt32BE(ssrc >>> 0, 8);
	packet.writeUInt16BE(WA_RTP_EXTENSION_PROFILE_WARP, 12);
	packet.writeUInt16BE(3, 14);
	packet[16] = 0x30;
	packet[17] = keyframe ? 0x08 : 0x00;
	packet[18] = 0x51;
	packet.writeUInt16BE(Math.max(0, Math.min(0xffff, bandwidth)) & 0xffff, 19);
	packet[21] = 0x61;
	packet.writeInt16BE(Math.max(-32768, Math.min(32767, frameOffset)), 22);
	packet[24] = 0x91;
	packet.writeUInt16BE(transportSequence & 0xffff, 25);
	packet[27] = 0;
	body.copy(packet, 28);
	return packet;
};

const packetizeStapA = nalus => {
	if (!nalus.length) return null;
	const bytes = nalus.reduce((total, nal) => total + 2 + nal.length, 1);
	if (bytes > 960) return null;
	const output = Buffer.allocUnsafe(bytes);
	const nri = nalus.reduce((max, nal) => Math.max(max, nal[0] & 0x60), 0);
	output[0] = nri | 24;
	let offset = 1;
	for (const nal of nalus) {
		output.writeUInt16BE(nal.length, offset); offset += 2;
		nal.copy(output, offset); offset += nal.length;
	}
	return output;
};

export const packetizeWaH264AccessUnit = (accessUnit, maxPayload = 960) => {
	const nalus = splitH264AnnexB(accessUnit);
	if (!nalus.length) return { packets: [], keyframe: false };
	const keyframe = nalus.some(nal => (nal[0] & 0x1f) === 5);
	const parameterSets = nalus.filter(nal => [7, 8].includes(nal[0] & 0x1f));
	const mediaNalus = nalus.filter(nal => ![7, 8, 9].includes(nal[0] & 0x1f));
	const packets = [];
	if (parameterSets.length) {
		const stap = packetizeStapA(parameterSets);
		if (stap) packets.push(stap);
		else for (const nal of parameterSets) packets.push(...packetizeH264FuA(nal, maxPayload));
	}
	for (const nal of mediaNalus) packets.push(...packetizeH264FuA(nal, maxPayload));
	return { packets, keyframe };
};

export const depacketizeWaH264Payload = payload => {
	const bytes = toBuffer(payload);
	if (!bytes.length) return [];
	const type = bytes[0] & 0x1f;
	if (type >= 1 && type <= 23) return [Buffer.from(bytes)];
	if (type === 24) {
		const nalus = [];
		for (let offset = 1; offset + 2 <= bytes.length;) {
			const length = bytes.readUInt16BE(offset); offset += 2;
			if (!length || offset + length > bytes.length) return [];
			nalus.push(Buffer.from(bytes.subarray(offset, offset + length)));
			offset += length;
		}
		return nalus;
	}
	if (type === 28 && bytes.length > 2) {
		return [{
			fragment: Buffer.from(bytes.subarray(2)),
			start: !!(bytes[1] & 0x80),
			end: !!(bytes[1] & 0x40),
			header: Buffer.from([(bytes[0] & 0xe0) | (bytes[1] & 0x1f)])
		}];
	}
	return [];
};
