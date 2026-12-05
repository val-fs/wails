import { createWaCallMlowCodec, WA_MLOW_PACKET_SAMPLES, WA_MLOW_FRAMES_PER_PACKET } from './wa-call-media-codec.js';
import {
	buildWaAudioRtpPacket,
	buildWaVideoRtpPacket,
	packetizeWaH264AccessUnit,
	depacketizeWaH264Payload,
	parseWaRtpPacket,
	WA_RTP_PAYLOAD_MLOW,
	WA_RTP_PAYLOAD_H264
} from './wa-call-media-rtp.js';
import { createWaCallMediaSecurity, createWaCallGroupMediaSecurity } from './wa-call-media-security.js';

const MAX_PLAYOUT_SAMPLES = 16_000 * 3;
const START_CODE = Buffer.from([0, 0, 0, 1]);
const VIDEO_FRAME_TTL_MS = 2500;
const MAX_PENDING_VIDEO_FRAMES = 96;
const MAX_VIDEO_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_VIDEO_FRAME_NALUS = 2048;
const MAX_PENDING_VIDEO_BYTES = 32 * 1024 * 1024;
const isFloatPcm = value => value instanceof Float32Array || value instanceof Int16Array;
const toFloat32 = input => {
	if (input instanceof Float32Array) return input;
	if (input instanceof Int16Array) {
		const output = new Float32Array(input.length);
		for (let index = 0; index < input.length; index++) output[index] = input[index] / 32768;
		return output;
	}
	throw new TypeError('Audio frame must be Float32Array or Int16Array');
};

const buildRtcpSenderReport = ({ ssrc, timestamp, packetCount, octetCount }) => {
	const packet = Buffer.alloc(28);
	packet[0] = 0x80;
	packet[1] = 200;
	packet.writeUInt16BE(6, 2);
	packet.writeUInt32BE(ssrc >>> 0, 4);
	const now = Date.now();
	packet.writeUInt32BE((Math.floor(now / 1000) + 2_208_988_800) >>> 0, 8);
	packet.writeUInt32BE(Math.floor((now % 1000) / 1000 * 0x1_0000_0000) >>> 0, 12);
	packet.writeUInt32BE(timestamp >>> 0, 16);
	packet.writeUInt32BE(packetCount >>> 0, 20);
	packet.writeUInt32BE(octetCount >>> 0, 24);
	return packet;
};

const buildRtcpSdes = (ssrc, cname) => {
	const name = Buffer.from(cname, 'utf8');
	const contentLength = 4 + 2 + name.length + 1;
	const alignedLength = (contentLength + 3) & ~3;
	const output = Buffer.alloc(4 + alignedLength);
	output[0] = 0x81;
	output[1] = 202;
	output.writeUInt16BE(output.length / 4 - 1, 2);
	output.writeUInt32BE(ssrc >>> 0, 4);
	output[8] = 1;
	output[9] = name.length;
	name.copy(output, 10);
	return output;
};

const deleteVideoFrame = (state, key) => {
	const frame = state.frames.get(key);
	if (!frame) return;
	state.bytes = Math.max(0, state.bytes - frame.bytes);
	state.frames.delete(key);
};

const unpackVideo = (packet, state) => {
	const now = Date.now();
	for (const [frameKey, frame] of state.frames) {
		if (now - frame.lastUpdatedAt > VIDEO_FRAME_TTL_MS) deleteVideoFrame(state, frameKey);
	}
	const key = `${packet.ssrc}:${packet.timestamp}`;
	const parts = depacketizeWaH264Payload(packet.payload);
	if (!parts.length) {
		if (packet.marker) deleteVideoFrame(state, key);
		return null;
	}
	let frame = state.frames.get(key);
	if (!frame) {
		while (state.frames.size >= MAX_PENDING_VIDEO_FRAMES) {
			const oldestKey = state.frames.keys().next().value;
			if (oldestKey === undefined) break;
			deleteVideoFrame(state, oldestKey);
		}
		frame = { nalus: [], fragments: null, fragmentBytes: 0, bytes: 0, keyframe: !!(packet.extension?.[1] & 0x08), lastUpdatedAt: now };
		state.frames.set(key, frame);
	} else {
		state.frames.delete(key);
		state.frames.set(key, frame);
	}
	const addBytes = amount => {
		frame.bytes += amount;
		state.bytes += amount;
		frame.lastUpdatedAt = now;
		while (state.bytes > MAX_PENDING_VIDEO_BYTES) {
			const oldestKey = [...state.frames.keys()].find(frameKey => frameKey !== key);
			if (oldestKey === undefined) break;
			deleteVideoFrame(state, oldestKey);
		}
		return frame.bytes <= MAX_VIDEO_FRAME_BYTES && state.bytes <= MAX_PENDING_VIDEO_BYTES;
	};
	for (const part of parts) {
		if (part.fragment) {
			if (part.start) {
				if (frame.fragmentBytes) {
					frame.bytes -= frame.fragmentBytes;
					state.bytes = Math.max(0, state.bytes - frame.fragmentBytes);
				}
				frame.fragments = [part.header, part.fragment];
				frame.fragmentBytes = part.header.length + part.fragment.length;
				if (!addBytes(frame.fragmentBytes)) {
					deleteVideoFrame(state, key);
					return null;
				}
			} else if (frame.fragments) {
				frame.fragments.push(part.fragment);
				frame.fragmentBytes += part.fragment.length;
				if (!addBytes(part.fragment.length)) {
					deleteVideoFrame(state, key);
					return null;
				}
			}
			if (part.end && frame.fragments) {
				if (frame.nalus.length >= MAX_VIDEO_FRAME_NALUS) {
					deleteVideoFrame(state, key);
					return null;
				}
				frame.nalus.push(Buffer.concat(frame.fragments));
				frame.fragments = null;
				frame.fragmentBytes = 0;
			}
		} else {
			if (!addBytes(part.length) || frame.nalus.length >= MAX_VIDEO_FRAME_NALUS) {
				deleteVideoFrame(state, key);
				return null;
			}
			frame.nalus.push(part);
		}
	}
	if (!packet.marker) return null;
	if (frame.fragments || !frame.nalus.length) {
		deleteVideoFrame(state, key);
		return null;
	}
	deleteVideoFrame(state, key);
	const totalLength = frame.nalus.reduce((total, nal) => total + START_CODE.length + nal.length, 0);
	if (totalLength > MAX_VIDEO_FRAME_BYTES) return null;
	const data = Buffer.allocUnsafe(totalLength);
	let offset = 0;
	for (const nal of frame.nalus) {
		START_CODE.copy(data, offset);
		offset += START_CODE.length;
		nal.copy(data, offset);
		offset += nal.length;
	}
	return { data, timestamp: packet.timestamp, keyframe: frame.keyframe };
};


export const createWaCallMediaPlane = ({
	callId,
	callKey,
	selfDeviceJid,
	peerDeviceJid,
	peerDeviceJids = [],
	hbhKey,
	selfAudioSsrc,
	selfVideoSsrc,
	peerAudioSsrcs = [],
	isGroup = false,
	isVideo = false,
	videoSend = false,
	videoReceive = false,
	warpMiTagLength = 4,
	keyEpoch = 0,
	transport,
	muted = false,
	settings = {},
	onActive,
	onRelayLost,
	onPlayout,
	onInboundVideo,
	onKeyframeRequest,
	onError,
	logger
} = {}) => {
	if (!callId) throw new TypeError('A callId is required');
	if (!transport || typeof transport.send !== 'function' || typeof transport.isOpen !== 'function') throw new TypeError('A connected WhatsApp relay transport is required');
	if (!Number.isInteger(selfAudioSsrc) || selfAudioSsrc < 0 || selfAudioSsrc > 0xffffffff) throw new RangeError('A valid local audio SSRC is required');
	if (!hbhKey || hbhKey.byteLength !== 30) throw Object.assign(new Error('A 30-byte relay hbh_key is required for media'), { code: 'WA_CALL_HBH_KEY_MISSING' });

	const makeSecurity = (nextKey, nextEpoch) => isGroup
		? createWaCallGroupMediaSecurity({ callKey: nextKey, selfDeviceJid, peerDeviceJids, callId, hbhKey, keyId: nextEpoch })
		: createWaCallMediaSecurity({ callKey: nextKey, selfDeviceJid, peerDeviceJid, hbhKey, verifyWarpTag: true, warpMiTagLength });
	let currentCallKey = Buffer.from(callKey);
	let currentEpoch = keyEpoch;
	let security = makeSecurity(currentCallKey, currentEpoch);
	const codecPromise = createWaCallMlowCodec({ dtx: true, fec: false, bitrate: 6_000, complexity: 5, framesPerPacket: WA_MLOW_FRAMES_PER_PACKET });
	let codec;
	let closed = false;
	let active = false;
	let isMuted = !!muted;
	let canSendVideo = !!videoSend;
	let canReceiveVideo = !!videoReceive;
	let audioSequence = 0;
	let audioTimestamp = 0;
	let audioPacketIndex = 0;
	let videoSequence = 0;
	let videoTransportSequence = 0;
	let videoPacketCount = 0;
	let videoOctets = 0;
	let audioPacketCount = 0;
	let audioOctets = 0;
	let receivedAudioPackets = 0;
	let receivedVideoPackets = 0;
	let sentBytes = 0;
	let receivedBytes = 0;
	let queuedSamples = 0;
	let rtcpTimer;
	let videoTimestamp = 0;
	const playout = [];
	const videoFrameState = { frames: new Map(), bytes: 0 };
	const cname = `${randomHex()}@pj.whatsapp.net`;

	function randomHex() {
		return Math.random().toString(16).slice(2, 10);
	}

	const reportError = (error, stage) => {
		try { onError?.({ callId, stage, error }); } catch {  }
		logger?.warn?.({ callId, stage, error }, 'Wails call media plane error');
	};
	const appendPlayout = pcm => {
		if (!(pcm instanceof Float32Array) || !pcm.length) return;
		while (playout.length && queuedSamples + pcm.length > MAX_PLAYOUT_SAMPLES) queuedSamples -= playout.shift().length;
		playout.push(pcm);
		queuedSamples += pcm.length;
		try { onPlayout?.(callId, pcm); } catch (error) { reportError(error, 'playout-callback'); }
	};
	const sendRtcp = packet => {
		if (!active || closed || !transport.isOpen()) return false;
		try {
			const protectedPacket = security.protectRtcp(packet);
			transport.send(protectedPacket);
			sentBytes += protectedPacket.length;
			return true;
		} catch (error) { reportError(error, 'rtcp-send'); return false; }
	};
	const sendReports = () => {
		if (!active || closed) return;
		const reports = [buildRtcpSenderReport({ ssrc: selfAudioSsrc, timestamp: audioTimestamp, packetCount: audioPacketCount, octetCount: audioOctets }), buildRtcpSdes(selfAudioSsrc, cname)];
		if (canSendVideo && selfVideoSsrc) reports.push(buildRtcpSenderReport({ ssrc: selfVideoSsrc, timestamp: videoTimestamp, packetCount: videoPacketCount, octetCount: videoOctets }), buildRtcpSdes(selfVideoSsrc, cname));
		sendRtcp(Buffer.concat(reports));
	};
	const handleRtcp = packet => {
		try {
			const plain = security.unprotectRtcp(packet);
			if (!plain) return;
			for (let offset = 0; offset + 8 <= plain.length;) {
				const count = plain[offset] & 0x1f;
				const type = plain[offset + 1];
				const length = (plain.readUInt16BE(offset + 2) + 1) * 4;
				if (length < 4 || offset + length > plain.length) break;
				if (type === 206 && (count === 1 || count === 17) && length >= 12) {
					const mediaSsrc = plain.readUInt32BE(offset + 8);
					if (mediaSsrc === selfVideoSsrc) {
						try { onKeyframeRequest?.({ callId, mediaSsrc, type: count === 1 ? 'pli' : 'fir' }); } catch {  }
					}
				}
				offset += length;
			}
		} catch (error) { reportError(error, 'rtcp-receive'); }
	};
	const handleTransportMessage = packet => {
		if (closed) return;
		try {
			const bytes = Buffer.isBuffer(packet) ? packet : Buffer.from(packet);
			receivedBytes += bytes.length;
			if (bytes.length >= 2 && bytes[1] >= 192 && bytes[1] <= 223 && (bytes[0] >>> 6) === 2) {
				handleRtcp(bytes);
				return;
			}
			const inner = security.unprotectRtp(bytes);
			if (!inner) return;
			const parsed = parseWaRtpPacket(inner);
			if (!parsed) return;
			if (parsed.payloadType === WA_RTP_PAYLOAD_MLOW || parsed.payloadType === 121) {
				const pcm = codec.decode(parsed.payload);
				appendPlayout(pcm);
				receivedAudioPackets++;
			} else if (parsed.payloadType === WA_RTP_PAYLOAD_H264 && canReceiveVideo) {
				receivedVideoPackets++;
				const frame = unpackVideo(parsed, videoFrameState);
				if (frame) {
					try { onInboundVideo?.({ callId, ...frame }); } catch (error) { reportError(error, 'video-callback'); }
				}
			}
		} catch (error) { reportError(error, 'receive'); }
	};

	const start = async () => {
		if (closed) throw new Error('Media plane is closed');
		if (active) return getStats();
		const loadedCodec = await codecPromise;
		if (closed) {
			try { loadedCodec.close?.(); } catch {}
			throw new Error('Media plane is closed');
		}
		codec = loadedCodec;
		if (!transport.isOpen()) {
			try { codec.close?.(); } catch {}
			codec = undefined;
			throw Object.assign(new Error('The relay DataChannel is not open'), { code: 'WA_CALL_RELAY_NOT_CONNECTED' });
		}
		transport.onMessage?.(handleTransportMessage);
		active = true;
		const interval = Math.max(500, Math.min(5000, Number(settings.rtcpIntervalMs) || 1500));
		rtcpTimer = setInterval(sendReports, interval);
		rtcpTimer.unref?.();
		try { onActive?.({ callId, codec: 'MLow/SMPL', security: security.layers, isGroup, video: canSendVideo || canReceiveVideo }); } catch {  }
		return getStats();
	};

	const pushCapture = (input, capturedAtMs) => {
		if (closed || !active || !transport.isOpen()) throw Object.assign(new Error('WhatsApp call media is not active'), { code: 'WA_CALL_MEDIA_NOT_ACTIVE' });
		if (capturedAtMs !== undefined && !Number.isFinite(capturedAtMs)) throw new TypeError('capturedAtMs must be finite');
		let samples = toFloat32(input);
		if (samples.length !== WA_MLOW_PACKET_SAMPLES) throw new RangeError(`MLow RTP tick requires ${WA_MLOW_PACKET_SAMPLES} samples`);
		if (isMuted) samples = new Float32Array(WA_MLOW_PACKET_SAMPLES);
		const encoded = codec.encodePacket(samples);
		const rtp = buildWaAudioRtpPacket({ payload: encoded, sequenceNumber: audioSequence, timestamp: audioTimestamp, ssrc: selfAudioSsrc, marker: audioPacketIndex === 0, packetIndex: audioPacketIndex });
		const protectedPacket = security.protectRtp(rtp);
		transport.send(protectedPacket);
		audioSequence = (audioSequence + 1) & 0xffff;
		audioTimestamp = (audioTimestamp + WA_MLOW_PACKET_SAMPLES) >>> 0;
		audioPacketIndex++;
		audioPacketCount++;
		audioOctets += encoded.length;
		sentBytes += protectedPacket.length;
		return { packets: 1, samples: WA_MLOW_PACKET_SAMPLES, codecFrames: WA_MLOW_FRAMES_PER_PACKET };
	};

	const pullPlayout = output => {
		if (!(output instanceof Float32Array)) throw new TypeError('Playout output must be Float32Array');
		let written = 0;
		while (written < output.length && playout.length) {
			const frame = playout[0];
			const count = Math.min(frame.length, output.length - written);
			output.set(frame.subarray(0, count), written);
			written += count;
			queuedSamples -= count;
			if (count === frame.length) playout.shift();
			else playout[0] = frame.subarray(count);
		}
		if (written < output.length) output.fill(0, written);
		return written;
	};

	const sendVideoFrame = (annexBFrame, timestampUs) => {
		if (closed || !active || !transport.isOpen()) throw new Error('Video media is not active');
		if (!canSendVideo || !selfVideoSsrc) throw Object.assign(new Error('Video was not negotiated for this call'), { code: 'WA_CALL_VIDEO_NOT_NEGOTIATED' });
		const { packets, keyframe } = packetizeWaH264AccessUnit(annexBFrame);
		if (!packets.length) return 0;
		const timestamp = Math.round((timestampUs * 90) / 1000) >>> 0;
		for (let index = 0; index < packets.length; index++) {
			const rtp = buildWaVideoRtpPacket({
				payload: packets[index],
				sequenceNumber: videoSequence,
				timestamp,
				ssrc: selfVideoSsrc,
				marker: index === packets.length - 1,
				keyframe,
				transportSequence: videoTransportSequence++
			});
			const protectedPacket = security.protectRtp(rtp);
			transport.send(protectedPacket);
			videoSequence = (videoSequence + 1) & 0xffff;
			videoPacketCount++;
			videoOctets += packets[index].length;
			sentBytes += protectedPacket.length;
		}
		videoTimestamp = timestamp;
		return packets.length;
	};

	const setMuted = value => { isMuted = !!value; return isMuted; };
	const setVideo = ({ send = canSendVideo, receive = canReceiveVideo } = {}) => {
		canSendVideo = !!send;
		canReceiveVideo = !!receive;
		return { send: canSendVideo, receive: canReceiveVideo };
	};
	const rekey = nextCallKey => {
		if (closed) throw new Error('Media plane is closed');
		const next = Buffer.from(nextCallKey);
		if (next.length !== 32) throw new RangeError('New callKey must be 32 bytes');
		const nextSecurity = makeSecurity(next, currentEpoch + 1);
		security.close();
		currentCallKey.fill(0);
		currentCallKey = next;
		currentEpoch++;
		security = nextSecurity;
		return currentEpoch;
	};
	const getStats = () => ({
		callId, active, closed, muted: isMuted, isGroup, videoSend: canSendVideo, videoReceive: canReceiveVideo,
		codec: 'MLow/SMPL', security: [...security.layers], sentAudioPackets: audioPacketCount,
		receivedAudioPackets, sentVideoPackets: videoPacketCount, receivedVideoPackets,
		sentBytes, receivedBytes, queuedPlayoutSamples: queuedSamples, transport: transport.getStats?.() || null
	});
	const stop = () => {
		if (closed) return;
		closed = true;
		active = false;
		if (rtcpTimer) clearInterval(rtcpTimer);
		rtcpTimer = null;
		playout.length = 0;
		videoFrameState.frames.clear();
		videoFrameState.bytes = 0;
		queuedSamples = 0;
		try { security.close(); } catch {  }
		try { codec?.close(); } catch {  }
		try { transport.close?.(); } catch (error) { reportError(error, 'transport-close'); }
		currentCallKey.fill(0);
		try { onRelayLost?.({ callId, reason: 'stopped' }); } catch {  }
	};

	return { start, pushCapture, pullPlayout, sendVideoFrame, setMuted, setVideo, rekey, getStats, stop };
};
