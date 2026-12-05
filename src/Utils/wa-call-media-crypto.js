import { hkdfSync } from 'node:crypto';

export const WA_CALL_AUDIO_SSRC_SLOTS = Object.freeze([0, 1, 4]);
export const WA_CALL_VIDEO_SSRC_SLOTS = Object.freeze([0, 1, 4, 2, 3, 5, 7, 8, 6]);
export const WA_CALL_VIDEO_ONLY_SSRC_SLOTS = Object.freeze([2, 3, 5, 7, 8, 6]);

const toBuffer = value => Buffer.isBuffer(value) ? value : Buffer.from(value || []);

export const normalizeWaCallParticipantJid = jid => {
	if (typeof jid !== 'string') return '';
	const normalized = jid.split('/')[0].trim();
	const separator = normalized.lastIndexOf('@');
	if (separator <= 0 || separator === normalized.length - 1) return normalized;
	const user = normalized.slice(0, separator);
	const domain = normalized.slice(separator + 1);
	const deviceMatch = user.match(/^(.*?)(?::(\d+))?$/);
	if (!deviceMatch) return normalized;
	if (deviceMatch[2] !== undefined) return `${deviceMatch[1]}:${deviceMatch[2]}@${domain}`;
	return domain.toLowerCase() === 'lid' ? `${user}:0@${domain}` : normalized;
};

export const deriveWaCallSrtpKey = (callKey, deviceJid) => {
	if (!(callKey instanceof Uint8Array) || callKey.byteLength !== 32) {
		throw new TypeError('A WhatsApp call key must contain exactly 32 bytes');
	}
	if (typeof deviceJid !== 'string' || !deviceJid) {
		throw new TypeError('A device JID is required to derive SRTP material');
	}
	const participantId = normalizeWaCallParticipantJid(deviceJid);
	const output = Buffer.from(hkdfSync('sha256', toBuffer(callKey), Buffer.alloc(32), Buffer.from(participantId, 'utf8'), 46));
	return {
		masterKey: Buffer.from(output.subarray(0, 16)),
		masterSalt: Buffer.from(output.subarray(16, 30))
	};
};

export const deriveWaCallSsrc = (callId, deviceJid, slot = 0) => {
	if (typeof callId !== 'string' || !callId) throw new TypeError('A call ID is required to derive an SSRC');
	if (typeof deviceJid !== 'string' || !deviceJid) throw new TypeError('A device JID is required to derive an SSRC');
	if (!Number.isInteger(slot) || slot < 0 || slot > 0xffffffff) throw new RangeError('SSRC slot must be a uint32');
	const participantId = normalizeWaCallParticipantJid(deviceJid);
	const salt = Buffer.alloc(4);
	salt.writeUInt32LE(slot, 0);
	const output = Buffer.from(hkdfSync('sha256', Buffer.from(callId, 'utf8'), salt, Buffer.from(participantId, 'utf8'), 4));
	return output.readUInt32LE(0);
};

export const deriveWaCallSsrcs = ({ callId, selfDeviceJid, peerDeviceJids = [], isVideo = false }) => {
	const selfAudio = deriveWaCallSsrc(callId, selfDeviceJid, 0);
	const selfVideo = deriveWaCallSsrc(callId, selfDeviceJid, 2);
	const selfAppData = deriveWaCallSsrc(callId, selfDeviceJid, 6);
	const selfSlots = WA_CALL_VIDEO_SSRC_SLOTS;
	const peerSlots = WA_CALL_VIDEO_SSRC_SLOTS;
	const peers = [...new Set(peerDeviceJids.filter(jid => typeof jid === 'string' && jid))];
	const peerStreams = peers.flatMap(jid => peerSlots.map(slot => deriveWaCallSsrc(callId, jid, slot)));
	const peerVideoStreams = peers.flatMap(jid => WA_CALL_VIDEO_ONLY_SSRC_SLOTS.map(slot => deriveWaCallSsrc(callId, jid, slot)));
	return {
		selfAudio,
		selfVideo,
		selfAppData,
		selfStreams: selfSlots.map(slot => deriveWaCallSsrc(callId, selfDeviceJid, slot)),
		selfVideoStreams: WA_CALL_VIDEO_ONLY_SSRC_SLOTS.map(slot => deriveWaCallSsrc(callId, selfDeviceJid, slot)),
		peerAudio: peers.length ? deriveWaCallSsrc(callId, peers[0], 0) : 0,
		peerStreams,
		peerVideoStreams,
		peerAppData: peers.map(jid => deriveWaCallSsrc(callId, jid, 6))
	};
};

export const deriveWaGroupMediaSenders = ({ callId, callKey, deviceJids = [], selfDeviceJid, isVideo = false, devicePids = {} }) => {
	const audioSlots = [0, 1, 4];
	const videoSlots = WA_CALL_VIDEO_ONLY_SSRC_SLOTS;
	const senders = [...new Set(deviceJids)]
		.filter(jid => jid && jid !== selfDeviceJid)
		.map(jid => {
			const audio = deriveWaCallSsrc(callId, jid, 0);
			const streams = [
				...audioSlots.map(slot => deriveWaCallSsrc(callId, jid, slot)),
				...(isVideo ? videoSlots.map(slot => deriveWaCallSsrc(callId, jid, slot)) : []),
			];
			const pid = devicePids[jid];
			return {
				id: audio.toString(16).padStart(8, '0'),
				audio,
				streams,
				recv: deriveWaCallSrtpKey(callKey, jid),
				...(Number.isInteger(pid) ? { pid } : {})
			};
		});
	const selfLayers = [
		{ layer: 0, ssrcs: audioSlots.map(slot => deriveWaCallSsrc(callId, selfDeviceJid, slot)) },
		...(isVideo ? [{ layer: 1, ssrcs: videoSlots.map(slot => deriveWaCallSsrc(callId, selfDeviceJid, slot)) }] : [])
	];
	return { senders, selfLayers };
};
