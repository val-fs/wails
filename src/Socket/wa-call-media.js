import { randomBytes } from 'node:crypto';
import { createFfmpegPcmSource } from './wa-call-audio-source.js';
import { deriveWaCallSrtpKey, deriveWaCallSsrc, deriveWaCallSsrcs, deriveWaGroupMediaSenders, normalizeWaCallParticipantJid } from '../Utils/wa-call-media-crypto.js';
import { isPerDeviceReject } from '../Utils/call-signaling.js';

const asBuffer = value => Buffer.isBuffer(value) ? value : value instanceof Uint8Array ? Buffer.from(value) : null;
const asText = value => typeof value === 'string' ? value : value instanceof Uint8Array ? Buffer.from(value).toString('utf8') : '';
const childrenOf = node => Array.isArray(node?.content) ? node.content.filter(child => child && typeof child === 'object' && typeof child.tag === 'string') : [];
const childrenByTag = (node, tag) => childrenOf(node).filter(child => child.tag === tag);
const childByTag = (node, tag) => childrenByTag(node, tag)[0];
const walkNodes = function* (node) {
	if (!node || typeof node !== 'object') return;
	yield node;
	for (const child of childrenOf(node)) yield* walkNodes(child);
};

const decodeSizedKey = (value, expectedLength, allowDoubleBase64 = false) => {
	if (value === undefined || value === null) return null;
	const raw = asBuffer(value);
	if (raw?.length === expectedLength) return Buffer.from(raw);
	const text = asText(value).trim();
	if (!text) return null;
	const first = Buffer.from(text, 'base64');
	if (first.length === expectedLength) return first;
	if (allowDoubleBase64) {
		const secondText = first.toString('utf8').trim();
		if (secondText) {
			const second = Buffer.from(secondText, 'base64');
			if (second.length === expectedLength) return second;
		}
	}
	return null;
};

const decodeRelayKey = value => {
	if (value === undefined || value === null) return null;
	const raw = asBuffer(value);
	if (raw?.length === 16) {
		const bytes = Buffer.from(raw);
		return { bytes, ascii: Buffer.from(bytes.toString('base64'), 'utf8') };
	}
	const text = asText(value).trim();
	if (!text) return null;
	const first = Buffer.from(text, 'base64');
	if (first.length === 16) return { bytes: first, ascii: Buffer.from(text, 'utf8') };
	const innerText = first.toString('utf8').trim();
	if (innerText) {
		const second = Buffer.from(innerText, 'base64');
		if (second.length === 16) return { bytes: second, ascii: Buffer.from(innerText, 'utf8') };
	}
	return null;
};

const decodeRelayToken = value => {
	if (value === undefined || value === null) return null;
	const raw = asBuffer(value);
	if (raw?.length) return Buffer.from(raw);
	const text = asText(value);
	if (!text) return null;
	const decoded = Buffer.from(text, 'base64');
	return decoded.length ? decoded : Buffer.from(text, 'utf8');
};
const numberOr = (value, fallback) => {
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed : fallback;
};
const flag = value => value === true || value === 1 || value === '1' || String(value).toLowerCase() === 'true';

const formatIpv6 = bytes => {
	const groups = Array.from({ length: 8 }, (_, index) => ((bytes[index * 2] << 8) | bytes[index * 2 + 1]).toString(16));
	let bestStart = -1;
	let bestLength = 0;
	for (let index = 0; index < groups.length;) {
		if (groups[index] !== '0') {
			index++;
			continue;
		}
		let end = index;
		while (end < groups.length && groups[end] === '0') end++;
		if (end - index > bestLength) {
			bestStart = index;
			bestLength = end - index;
		}
		index = end;
	}
	if (bestLength < 2) return groups.join(':');
	const left = groups.slice(0, bestStart).join(':');
	const right = groups.slice(bestStart + bestLength).join(':');
	return `${left}::${right}`;
};

export const parseWaCallRelayData = node => {
	const endpoints = [];
	const participantJids = new Set();
	const participantPids = [];
	let selfPid;
	let peerPid;
	let generation;
	let hbhKey;
	let warpMiTagLength;
	for (const item of walkNodes(node)) {
		if ((item.tag === 'device' || item.tag === 'participant') && item.attrs?.jid) {
			participantJids.add(item.attrs.jid);
			const pid = Number(item.attrs.pid);
			if (item.attrs.pid !== undefined && Number.isInteger(pid) && pid >= 0) participantPids.push({ jid: item.attrs.jid, pid });
		}
		if (item.tag === 'hbh_key') hbhKey = decodeSizedKey(item.content, 30, true) || hbhKey;
		if (item.tag === 'warp_mi_tag_len') {
			const parsed = Number(item.attrs?.value ?? item.attrs?.length ?? asText(item.content));
			if (Number.isInteger(parsed) && parsed > 0) warpMiTagLength = parsed;
		}
	}
	for (const relay of walkNodes(node)) {
		if (relay.tag !== 'relay') continue;
		if (relay.attrs?.self_pid !== undefined) selfPid = numberOr(relay.attrs.self_pid, selfPid);
		if (relay.attrs?.peer_pid !== undefined) peerPid = numberOr(relay.attrs.peer_pid, peerPid);
		if (relay.attrs?.generation !== undefined) generation = numberOr(relay.attrs.generation, generation);
		const relayChildren = childrenOf(relay);
		const keyNode = childByTag(relay, 'key');
		const relayKey = decodeRelayKey(keyNode?.content);
		const relayKeyText = relayKey?.ascii.toString('utf8') || '';
		const relayKeyBytes = relayKey?.bytes || null;
		const relayHbhKey = decodeSizedKey(childByTag(relay, 'hbh_key')?.content, 30, true) || hbhKey;
		const localWarpNode = childByTag(relay, 'warp_mi_tag_len');
		const localWarpTagLen = Number(localWarpNode?.attrs?.value ?? localWarpNode?.attrs?.length ?? relay.attrs?.warp_mi_tag_len ?? asText(localWarpNode?.content));
		const relayWarpMiTagLength = Number.isInteger(localWarpTagLen) && localWarpTagLen > 0 ? localWarpTagLen : warpMiTagLength;
		const tokens = new Map();
		const authTokens = new Map();
		let nextTokenId = 0;
		let nextAuthTokenId = 0;
		for (const item of relayChildren) {
			if (item.tag === 'token') {
				const explicitId = item.attrs?.id;
				const id = explicitId !== undefined ? String(explicitId) : String(nextTokenId);
				if (explicitId !== undefined && /^\d+$/.test(String(explicitId))) nextTokenId = Math.max(nextTokenId, Number(explicitId) + 1);
				else if (explicitId === undefined) nextTokenId++;
				tokens.set(id, decodeRelayToken(item.content));
			}
			if (item.tag === 'auth_token') {
				const explicitId = item.attrs?.id;
				const id = explicitId !== undefined ? String(explicitId) : String(nextAuthTokenId);
				if (explicitId !== undefined && /^\d+$/.test(String(explicitId))) nextAuthTokenId = Math.max(nextAuthTokenId, Number(explicitId) + 1);
				else if (explicitId === undefined) nextAuthTokenId++;
				authTokens.set(id, decodeRelayToken(item.content));
			}
		}
		for (const addressNode of relayChildren.filter(item => item.tag === 'te2' || item.tag === 'te')) {
			const bytes = asBuffer(addressNode.content);
			if (!bytes || ![6, 18].includes(bytes.length)) continue;
			const primaryTokenId = String(addressNode.attrs?.token_id ?? '0');
			const alternateTokenId = addressNode.attrs?.xtoken_id === undefined ? null : String(addressNode.attrs.xtoken_id);
			const authTokenId = String(addressNode.attrs?.auth_token_id ?? '0');
			const tokenRefs = [{ id: primaryTokenId, isXpop: false }];
			if (alternateTokenId !== null && alternateTokenId !== primaryTokenId) tokenRefs.push({ id: alternateTokenId, isXpop: true });
			for (const tokenRef of tokenRefs) {
				const rawToken = tokens.get(tokenRef.id);

				const rawAuthToken = authTokens.get(authTokenId) || rawToken;
				const common = {
					token: rawToken?.toString('base64') || '',
					authToken: rawAuthToken?.toString('base64'),
					rawToken: rawToken ? new Uint8Array(rawToken) : undefined,
					rawAuthToken: rawAuthToken ? new Uint8Array(rawAuthToken) : undefined,
					key: relayKeyText,
					relayKeyAscii: relayKeyText ? new Uint8Array(Buffer.from(relayKeyText, 'utf8')) : undefined,
					relayKeyBytes: relayKeyBytes ? new Uint8Array(relayKeyBytes) : undefined,
					hbhKey: relayHbhKey ? new Uint8Array(relayHbhKey) : undefined,
					warpMiTagLength: relayWarpMiTagLength,
					relayId: numberOr(addressNode.attrs?.relay_id, 0),
					protocol: numberOr(addressNode.attrs?.protocol, 0),
					c2rRtt: numberOr(addressNode.attrs?.c2r_rtt, Number.MAX_SAFE_INTEGER),
					name: addressNode.attrs?.relay_name || '',
					tokenId: tokenRef.id,
					xTokenId: alternateTokenId,
					authTokenId,
					isXpop: tokenRef.isXpop || flag(addressNode.attrs?.is_xpop_relay),
					isFna: flag(addressNode.attrs?.is_fna)
				};
				if (bytes.length === 6) {
					const v4 = bytes.subarray(0, 6);
					endpoints.push({ ...common, ip: `${v4[0]}.${v4[1]}.${v4[2]}.${v4[3]}`, port: (v4[4] << 8) | v4[5], family: 4 });
				}
				if (bytes.length === 18) {
					const v6 = bytes;
					endpoints.push({ ...common, ip: formatIpv6(v6.subarray(0, 16)), port: (v6[16] << 8) | v6[17], family: 6 });
				}
			}
		}
	}
	endpoints.sort((left, right) => numberOr(left.c2rRtt, Number.MAX_SAFE_INTEGER) - numberOr(right.c2rRtt, Number.MAX_SAFE_INTEGER));
	return {
		endpoints,
		participantJids: [...participantJids],
		participantPids,
		...(selfPid !== undefined ? { selfPid } : {}),
		...(peerPid !== undefined ? { peerPid } : {}),
		...(generation !== undefined ? { generation } : {}),
		...(hbhKey ? { hbhKey: new Uint8Array(hbhKey) } : {}),
		...(warpMiTagLength ? { warpMiTagLength } : {})
	};
};

export const parseWaVoipSettings = node => {
	const settingsNode = [...walkNodes(node)].find(item => item.tag === 'voip_settings');
	if (!settingsNode) return null;
	if (settingsNode.attrs?.uncompressed !== undefined && !flag(settingsNode.attrs.uncompressed)) return null;
	let raw = asText(settingsNode.content).trim();
	if (!raw.startsWith('{')) {
		try {
			raw = Buffer.from(raw, 'base64').toString('utf8').trim();
		} catch {
			return null;
		}
	}
	try {
		const parsed = JSON.parse(raw);
		return {
			rtcpIntervalMs: numberOr(parsed?.rc?.rtcp_interval_ms, 0) > 0 ? numberOr(parsed.rc.rtcp_interval_ms, 0) : null,
			disableRtcpRemb: flag(parsed?.vid_rc?.disable_rtcp_remb),
			appDataSframe: flag(parsed?.sframe?.enable_sframe) && flag(parsed?.sframe?.enable_sframe_rx),
			audioFramesPerPacket: numberOr(parsed?.rc?.maxfpp, 0) > 0 ? numberOr(parsed.rc.maxfpp, 0) : undefined
		};
	} catch {
		return null;
	}
};

const parseDeviceJid = jid => typeof jid === 'string' && jid ? normalizeWaCallParticipantJid(jid) : null;
const jidBase = jid => typeof jid === 'string' ? jid.replace(/:\d+(?=@)/, '').replace(/:\d+$/, '') : '';
const deviceNumber = jid => numberOr(jid?.match(/:(\d+)(?=@)/)?.[1], 0);

export const makeWaCallMediaManager = ({ ev, authState, logger }) => {
	const sessions = new Map();
	const audioPlaybacks = new Map();
	const videoPlaybacks = new Map();
	let disposed = false;
	let runtimePromise;

	const selfJid = () => authState?.creds?.me?.lid || authState?.creds?.me?.id || '';
	const selfDeviceJid = () => parseDeviceJid(selfJid());
	const ensureRuntime = async () => {
		if (disposed) throw new Error('Wails call media manager is closed');
		if (!runtimePromise) {
			runtimePromise = (async () => {
				const [codecModule, planeModule, securityModule, transportModule, rtpModule, videoModule] = await Promise.all([
					import('./wa-call-media-codec.js'),
					import('./wa-call-media-plane.js'),
					import('./wa-call-media-security.js'),
					import('./wa-call-media-transport.js'),
					import('./wa-call-media-rtp.js'),
					import('./wa-call-video-source.js')
				]);
				const transportPreflight = await transportModule.preflightWaCallDataChannel();
				const codec = await codecModule.createWaCallMlowCodec({ dtx: true, fec: false, framesPerPacket: codecModule.WA_MLOW_FRAMES_PER_PACKET });
				try {
					const input = new Float32Array(codecModule.WA_MLOW_PACKET_SAMPLES);
					for (let index = 0; index < input.length; index++) input[index] = Math.sin(2 * Math.PI * 440 * index / codecModule.WA_MLOW_SAMPLE_RATE) * 0.03;
					const encoded = codec.encodePacket(input);
					const decoded = codec.decode(encoded);
					if (!(decoded instanceof Float32Array) || decoded.length < codecModule.WA_MLOW_PACKET_SAMPLES) {
						throw new Error('MLow WASM smoke check returned an invalid decoded frame');
					}
				} finally {
					codec.close();
				}
				const probeCallKey = randomBytes(32);
				const probeHbhKey = randomBytes(30);
				const senderProbe = securityModule.createWaCallMediaSecurity({
					callKey: probeCallKey,
					selfDeviceJid: 'wails-preflight-self:1@lid',
					peerDeviceJid: 'wails-preflight-peer:1@lid',
					hbhKey: probeHbhKey,
					verifyWarpTag: true
				});
				const receiverProbe = securityModule.createWaCallMediaSecurity({
					callKey: probeCallKey,
					selfDeviceJid: 'wails-preflight-peer:1@lid',
					peerDeviceJid: 'wails-preflight-self:1@lid',
					hbhKey: probeHbhKey,
					verifyWarpTag: true
				});
				try {
					const sourcePacket = rtpModule.buildWaAudioRtpPacket({
						payload: Buffer.from([0x11, 0x22, 0x33, 0x44]),
						sequenceNumber: 17,
						timestamp: 960,
						ssrc: 0x12345678,
						packetIndex: 2
					});
					const protectedPacket = senderProbe.protectRtp(sourcePacket);
					const restoredPacket = receiverProbe.unprotectRtp(protectedPacket);
					if (!restoredPacket || !Buffer.from(restoredPacket).equals(sourcePacket)) {
						throw Object.assign(new Error('E2E WARP + relay HBH SRTP round-trip did not restore the original RTP packet'), { code: 'WA_CALL_SECURITY_PREFLIGHT_FAILED' });
					}
				} finally {
					senderProbe.close();
					receiverProbe.close();
				}
				const groupCallId = 'wails-group-preflight';
				const groupSelfJid = 'wails-preflight-self:1@lid';
				const groupPeerJid = 'wails-preflight-peer:1@lid';
				const groupSender = securityModule.createWaCallGroupMediaSecurity({
					callKey: probeCallKey,
					selfDeviceJid: groupSelfJid,
					peerDeviceJids: [groupPeerJid],
					callId: groupCallId,
					hbhKey: probeHbhKey,
					keyId: 1
				});
				const groupReceiver = securityModule.createWaCallGroupMediaSecurity({
					callKey: probeCallKey,
					selfDeviceJid: groupPeerJid,
					peerDeviceJids: [groupSelfJid],
					callId: groupCallId,
					hbhKey: probeHbhKey,
					keyId: 1
				});
				try {
					const groupPacket = rtpModule.buildWaAudioRtpPacket({
						payload: Buffer.from([0x11, 0x22, 0x33, 0x44]),
						sequenceNumber: 18,
						timestamp: 1_920,
						ssrc: deriveWaCallSsrc(groupCallId, groupSelfJid, 0),
						packetIndex: 2
					});
					const roundTrip = groupReceiver.unprotectRtp(groupSender.protectRtp(groupPacket));
					if (!roundTrip || !Buffer.from(roundTrip).equals(groupPacket)) {
						throw Object.assign(new Error('Group SFrame + relay HBH SRTP round-trip failed'), { code: 'WA_CALL_GROUP_SECURITY_PREFLIGHT_FAILED' });
					}
				} finally {
					groupSender.close();
					groupReceiver.close();
					probeCallKey.fill(0);
					probeHbhKey.fill(0);
				}
				const sampleAccessUnit = Buffer.from([0, 0, 0, 1, 0x67, 0x42, 0, 0x1e, 0, 0, 0, 1, 0x68, 0xce, 0x06, 0xe2, 0, 0, 0, 1, 0x65, 0x88, 0x84]);
				const videoPackets = rtpModule.packetizeWaH264AccessUnit(sampleAccessUnit);
				if (!videoPackets.packets.length || !videoPackets.keyframe) throw new Error('H.264 keyframe packetization preflight failed');
				const videoRtp = rtpModule.buildWaVideoRtpPacket({ payload: videoPackets.packets[0], sequenceNumber: 1, timestamp: 90, ssrc: 0x12345678, marker: true, keyframe: true });
				if (rtpModule.parseWaRtpPacket(videoRtp)?.payloadType !== rtpModule.WA_RTP_PAYLOAD_H264) throw new Error('H.264 RTP header preflight failed');
				return Object.freeze({
					codecModule,
					createWaCallMediaPlane: planeModule.createWaCallMediaPlane,
					createWaCallMediaSecurity: securityModule.createWaCallMediaSecurity,
					createWaCallGroupMediaSecurity: securityModule.createWaCallGroupMediaSecurity,
					createWaCallRelayDataChannel: transportModule.createWaCallRelayDataChannel,
					transportPreflight,
					createWaCallH264FileSource: videoModule.createWaCallH264FileSource,
					capabilities: Object.freeze({
						mlowWasm: true,
						nodeDataChannel: true,
						rtpSrtp: true,
						audioFrameSamples: codecModule.WA_MLOW_CODEC_FRAME_SAMPLES,
						audioFrameDurationMs: codecModule.WA_MLOW_CODEC_FRAME_MS,
						audioPacketSamples: codecModule.WA_MLOW_PACKET_SAMPLES,
						audioPacketDurationMs: codecModule.WA_MLOW_PACKET_DURATION_MS,
						videoSource: 'ffmpeg-h264-annexb',
						videoRelay: true,
						groupMedia: true,
						audioBidirectional: true,
						groupSframe: true,
						whatsAppRelayHandshake: true,
						securityRoundTrip: true,
						groupSframeRoundTrip: true,
						videoPacketization: true,
						transportPreflight: true,
						liveWhatsAppRelayVerified: false,
						videoSourceAvailable: true
					})
				});
			})().catch(error => {
				runtimePromise = null;
				ev.emit('wa-call.media.engine-error', { code: error.code, message: error.message });
				throw error;
			});
		}
		return runtimePromise;
	};

	const installCallKey = (session, callKey) => {
		const nextKey = Buffer.from(callKey);
		if (!session.callKey || !session.callKey.equals(nextKey)) {
			session.callKey?.fill?.(0);
			session.callKey = nextKey;
			session.keyEpoch++;
		} else nextKey.fill(0);
		return session.callKey;
	};

	const ensureSession = ({ callId, peerJid, callKey, deviceJids = [], isVideo = false, isGroup = false, participants = [] }) => {
		if (!callId) throw new TypeError('A call ID is required for media');
		let session = sessions.get(callId);
		if (!session) {
			session = {
				callId,
				peerJid: peerJid || '',
				direction: 'unknown',
				peerDeviceJids: [],
				callKey: null,
				keyEpoch: 0,
				isVideo: !!isVideo,
				mediaType: isVideo ? 'video' : 'audio',
				isGroup: !!isGroup,
				videoSend: !!isVideo,
				videoReceive: !!isVideo,
				participants: [],
				relays: null,
				settings: null,
				accepted: false,
				muted: false,
				plane: null,
				planePromise: null,
				transport: null,
				planeKeyEpoch: -1,
				videoPlayback: null,
				engineReady: false,
				engineCapabilities: null,
				started: false,
				active: false,
				epoch: 0,
				stopped: false,
				updateQueue: Promise.resolve()
			};
			sessions.set(callId, session);
		}
		if (peerJid) session.peerJid = peerJid;
		if (Array.isArray(deviceJids) && deviceJids.length) session.peerDeviceJids = [...new Set(deviceJids.map(parseDeviceJid).filter(Boolean))];
		session.isVideo = session.isVideo || !!isVideo;
		if (isVideo) {
			session.videoSend = true;
			session.videoReceive = true;
		}
		session.isGroup = session.isGroup || !!isGroup;
		if (Array.isArray(participants) && participants.length) session.participants = participants;
		if (callKey instanceof Uint8Array && callKey.byteLength === 32) installCallKey(session, callKey);
		return session;
	};

	const peerDevicesOf = session => {
		const selfBase = jidBase(selfJid());
		const listed = session.peerDeviceJids.length ? session.peerDeviceJids : session.isGroup ? session.participants
			.filter(participant => !participant.nacked && !['leaving', 'left', 'ended'].includes(String(participant.state || '').toLowerCase()))
			.flatMap(participant => [
				...(Array.isArray(participant.devices) ? participant.devices.map(device => typeof device === 'string' ? device : device?.jid).filter(Boolean) : []),
				...(participant.jid ? [participant.jid] : [])
			]) : (session.peerJid ? [session.peerJid] : []);
		return [...new Set(listed.filter(jid => jid && jidBase(jid) !== selfBase).map(parseDeviceJid).filter(Boolean))]
			.sort((left, right) => deviceNumber(left) - deviceNumber(right));
	};

	const buildPlan = session => {
		const ownDeviceJid = selfDeviceJid();
		const peerDeviceJids = peerDevicesOf(session);
		if (!session.callKey || !ownDeviceJid || !peerDeviceJids.length) return null;
		const keys = {
			epoch: session.keyEpoch,
			send: deriveWaCallSrtpKey(session.callKey, ownDeviceJid),
			recv: deriveWaCallSrtpKey(session.callKey, peerDeviceJids[0])
		};
		let ssrcs;
		let group;
		if (session.isGroup) {
			const devicePids = {};
			for (const participant of session.participants) {
				for (const device of participant.devices || []) {
					if (device?.jid && device.pid !== undefined && device.pid !== null && Number.isInteger(Number(device.pid)) && Number(device.pid) >= 0) {
						devicePids[parseDeviceJid(device.jid)] = Number(device.pid);
					}
				}
				if (participant.jid && participant.pid !== undefined && participant.pid !== null && Number.isInteger(Number(participant.pid)) && Number(participant.pid) >= 0) {
					devicePids[parseDeviceJid(participant.jid)] = Number(participant.pid);
				}
			}
			for (const participant of session.relays?.participantPids || []) {
				if (participant.jid && participant.pid !== undefined && participant.pid !== null && Number.isInteger(Number(participant.pid)) && Number(participant.pid) >= 0) {
					devicePids[parseDeviceJid(participant.jid)] = Number(participant.pid);
				}
			}
			const groupMedia = deriveWaGroupMediaSenders({
				callId: session.callId,
				callKey: session.callKey,
				deviceJids: peerDeviceJids,
				selfDeviceJid: ownDeviceJid,
				isVideo: session.videoSend || session.videoReceive || session.isVideo,
				devicePids
			});
			ssrcs = deriveWaCallSsrcs({ callId: session.callId, selfDeviceJid: ownDeviceJid, peerDeviceJids: [], isVideo: session.isVideo });
			ssrcs.selfLayers = groupMedia.selfLayers;
			ssrcs.selfVideoStreams = groupMedia.selfLayers
				.filter(layer => layer.layer === 1 || layer.layer === 2)
				.flatMap(layer => layer.ssrcs);
			group = {
				senders: groupMedia.senders,
				videoSubscriptions: session.videoReceive
					? groupMedia.senders.filter(sender => sender.pid !== undefined).map(sender => ({ senderId: sender.id, quality: 0 }))
					: []
			};
		} else {
			ssrcs = deriveWaCallSsrcs({ callId: session.callId, selfDeviceJid: ownDeviceJid, peerDeviceJids, isVideo: session.isVideo });
		}
		return {
			callId: session.callId,
			isGroup: session.isGroup,
			isVideo: session.isVideo,
			callKey: Buffer.from(session.callKey),
			selfDeviceJid: ownDeviceJid,
			peerDeviceJid: session.acceptedDeviceJid || peerDeviceJids[0],
			peerDeviceJids,
			participantPids: (session.relays?.participantPids || []).map(item => item.pid).filter(Number.isInteger),
			mediaType: session.mediaType,
			accepted: session.accepted,
			muted: session.muted,
			relays: session.relays ? {
				...(session.relays.selfPid !== undefined ? { selfPid: session.relays.selfPid } : {}),
				...(session.relays.peerPid !== undefined ? { peerPid: session.relays.peerPid } : {}),
				...(session.relays.generation !== undefined ? { generation: session.relays.generation } : {}),
				participantPids: (session.relays.participantPids || []).map(item => item.pid),
				...(session.relays.hbhKey ? { hbhKey: Buffer.from(session.relays.hbhKey) } : {}),
				warpMiTagLength: session.relays.warpMiTagLength || 4,
				endpoints: session.relays.endpoints.map(endpoint => ({
					...endpoint,
					...(!endpoint.authToken ? { transport: 'raw-udp' } : {})
				}))
			} : null,
			ssrcs,
			keys,
			settings: session.settings || { rtcpIntervalMs: null, disableRtcpRemb: false, appDataSframe: false },
			video: { send: session.videoSend, receive: session.videoReceive },
			...(session.isGroup ? { group } : {})
		};
	};

	const chooseRelayEndpoint = session => {
		const candidates = (session.relays?.endpoints || []).filter(endpoint =>
			endpoint.family === 4 && endpoint.protocol === 0 && (session.direction === 'incoming' || !endpoint.isFna) && endpoint.port > 0 &&
			endpoint.rawToken?.length && endpoint.rawAuthToken?.length && endpoint.relayKeyBytes?.length === 16 && endpoint.relayKeyAscii?.length
		);
		if (!candidates.length) throw Object.assign(new Error('No outbound IPv4/UDP relay candidate has a matching token/auth-token fallback and 16-byte relay key.'), { code: 'WA_CALL_RELAY_CANDIDATE_MISSING' });
		candidates.sort((a, b) =>
			Number(session.direction === 'incoming' ? b.isFna : !b.isFna) - Number(session.direction === 'incoming' ? a.isFna : !a.isFna) ||
			Number(b.port === 3478) - Number(a.port === 3478) ||
			Number(a.isXpop) - Number(b.isXpop) ||
			numberOr(a.c2rRtt, Number.MAX_SAFE_INTEGER) - numberOr(b.c2rRtt, Number.MAX_SAFE_INTEGER)
		);
		return candidates[0];
	};

	const ensurePlane = async session => {
		if (session.stopped) throw new Error(`Media session ${session.callId} is stopped`);
		if (session.plane) {
			if (session.planeKeyEpoch !== session.keyEpoch) {
				session.plane.rekey?.(session.callKey);
				session.planeKeyEpoch = session.keyEpoch;
			}
			session.plane.setMuted?.(session.muted);
			session.plane.setVideo?.({ send: session.videoSend, receive: session.videoReceive });
			return session.plane;
		}
		if (session.planePromise) return session.planePromise;
		session.planePromise = (async () => {
			const runtime = await ensureRuntime();
			const plan = buildPlan(session);
			if (!plan) throw Object.assign(new Error('Call plan is missing call key, local LID, or peer device JIDs.'), { code: 'WA_CALL_PLAN_INCOMPLETE' });
			const endpoint = chooseRelayEndpoint(session);
			const hbhKey = session.relays?.hbhKey || endpoint.hbhKey;
			if (!hbhKey || hbhKey.byteLength !== 30) throw Object.assign(new Error('Relay hbh_key must decode to exactly 30 bytes.'), { code: 'WA_CALL_HBH_KEY_MISSING' });
			if (!session.transport?.isOpen?.()) {
					session.transport?.close?.();
					session.transport = await runtime.createWaCallRelayDataChannel({ callId: session.callId, endpoint, plan, logger });
			}
			const plane = runtime.createWaCallMediaPlane({
				callId: session.callId,
				callKey: plan.callKey,
				selfDeviceJid: plan.selfDeviceJid,
				peerDeviceJid: plan.peerDeviceJid,
				peerDeviceJids: plan.peerDeviceJids,
				hbhKey,
				selfAudioSsrc: plan.ssrcs.selfAudio,
				selfVideoSsrc: plan.ssrcs.selfVideo,
				peerAudioSsrcs: plan.ssrcs.peerStreams,
				isGroup: session.isGroup,
				isVideo: session.isVideo,
				videoSend: session.videoSend,
				videoReceive: session.videoReceive,
				warpMiTagLength: plan.warpMiTagLength || 4,
				keyEpoch: session.keyEpoch,
				transport: session.transport,
				muted: session.muted,
				settings: session.settings || {},
				onActive: details => {
					session.active = true;
					ev.emit('wa-call.media.active', { callId: session.callId, ...details });
				},
				onRelayLost: details => {
					session.active = false;
					ev.emit('wa-call.media.relay-lost', details);
				},
				onPlayout: (callId, pcm) => ev.emit('wa-call.media.sender-audio', { callId, pcm }),
				onInboundVideo: frame => ev.emit('wa-call.media.video-frame', frame),
				onKeyframeRequest: details => ev.emit('wa-call.media.keyframe-request', details),
				onError: details => ev.emit('wa-call.media.error', details),
				logger
			});
			await plane.start();
			if (session.stopped) {
				plane.stop();
				throw new Error(`Media session ${session.callId} stopped during initialization`);
			}
			session.plane = plane;
			session.planeKeyEpoch = session.keyEpoch;
			session.started = true;
			session.engineReady = true;
			ev.emit('wa-call.media.ready', { callId: session.callId, codec: 'MLow/SMPL', isGroup: session.isGroup, isVideo: session.isVideo });
			return plane;
		})().catch(error => {
			session.planePromise = null;
			session.transport?.close?.();
			session.transport = null;
			throw error;
		});
		return session.planePromise;
	};

	const applyPlan = async session => {
		if (!session.callKey || !peerDevicesOf(session).length || !session.relays?.endpoints?.length) return false;
		if (session.isGroup && !Number.isInteger(session.relays.selfPid)) {
			ev.emit('wa-call.media.waiting', { callId: session.callId, stage: 'group-relay', reason: 'self_pid-missing' });
			return false;
		}
		if (session.isGroup && !(session.relays.participantPids || []).some(item => item.pid !== session.relays.selfPid)) {
			ev.emit('wa-call.media.waiting', { callId: session.callId, stage: 'group-relay', reason: 'remote_participant_pids-missing' });
			return false;
		}
		const plane = await ensurePlane(session);
		return !!plane;
	};

	const attachRelayTransport = async (callId, transport) => {
		const session = sessions.get(callId);
		if (!session) throw new Error(`No call media session exists for ${callId}`);
		if (!transport || typeof transport.send !== 'function' || typeof transport.isOpen !== 'function' || !transport.isOpen()) {
			throw new TypeError('A connected and verified relay transport is required');
		}
		if (session.plane) throw new Error(`A media plane is already attached to ${callId}`);
		session.transport = transport;
		try {
			await applyPlan(session);
			return session.plane?.getStats?.() || { transportAttached: true, mediaActive: false };
		} catch (error) {
			session.transport = null;
			try { transport.close?.(); } catch {  }
			throw error;
		}
	};

	const attachVerifiedRelayNegotiation = async (callId, negotiation) => {
		const session = sessions.get(callId);
		if (!session) throw new Error(`No call media session exists for ${callId}`);
		const runtime = await ensureRuntime();
		const transport = await runtime.createWaCallRelayDataChannel({ callId, ...negotiation });
		return attachRelayTransport(callId, transport);
	};

	const handleAck = async (stanza, ack) => {
		const actionNode = childrenOf(stanza).find(child => ['offer', 'accept', 'transport'].includes(child.tag));
		const callId = actionNode?.attrs?.['call-id'];
		if (!callId) return;
		const session = sessions.get(callId);
		if (!session) return;
		const relays = parseWaCallRelayData(ack);
		if (relays.endpoints.length || relays.hbhKey) {
			session.relays = { ...(session.relays || {}), ...relays, endpoints: [...new Map([...(session.relays?.endpoints || []), ...relays.endpoints].map(endpoint => [`${endpoint.relayId ?? ''}|${endpoint.ip}|${endpoint.port}|${endpoint.tokenId ?? ''}`, endpoint])).values()] };
			if (relays.participantJids.length) {
				const ownBase = jidBase(selfJid());
				session.peerDeviceJids = session.acceptedDeviceJid ? [session.acceptedDeviceJid] : relays.participantJids.filter(jid => jidBase(jid) !== ownBase);
			}
		}
		if (relays.participantPids.length) {
			session.relays ||= { endpoints: [], participantJids: [], participantPids: [] };
			session.relays.participantPids = relays.participantPids;
		}
		const settings = parseWaVoipSettings(ack);
		if (settings) session.settings = settings;
		if (actionNode.tag === 'accept') session.accepted = true;
		ev.emit('wa-call.media.ack', { callId, relayCount: relays.endpoints.length, participantCount: relays.participantJids.length, settingsAvailable: !!settings, accepted: session.accepted });
		if (!relays.endpoints.length) ev.emit('wa-call.media.waiting', { callId, stage: 'ack', reason: 'relay-endpoints-missing' });
		try {
			await applyPlan(session);
		} catch (error) {
			ev.emit('wa-call.media.error', { callId, stage: 'ack', error });
			logger?.warn?.({ callId, error }, 'Wails media ACK processing failed');
		}
	};

	const handleSignal = async ({ call, node }) => {
		if (!call?.id) return;
		if (['lobby', 'heartbeat', 'link_query'].includes(call.status)) return;
		const signalDeviceJid = parseDeviceJid(call.deviceJid || call.mediaPeerJid);
		if (isPerDeviceReject(call.status, call.reason)) {
			ev.emit('wa-call.media.device-rejected', { callId: call.id, reason: call.reason, deviceJid: signalDeviceJid });
			return;
		}
		if (['terminate', 'reject', 'timeout', 'group_call_ended', 'remote_busy', 'remote_offline'].includes(call.status)) {
			await stopCallMedia(call.id, call.status);
			return;
		}
		const session = ensureSession({
			callId: call.id,
			peerJid: call.chatId || call.peerJid || call.from,
			callKey: call.callKey,
			deviceJids: call.expectedDeviceJids || [],
			isVideo: !!call.isVideo,
			isGroup: !!call.isGroup,
			participants: call.participants
		});
		if (call.status === 'offer' && session.direction === 'unknown') session.direction = 'incoming';
		if (call.chatId || call.peerJid) session.peerJid = call.chatId || call.peerJid;
		const deviceScopedStatus = ['preaccept', 'accept', 'accept_ack', 'transport', 'relaylatency', 'video', 'video_state', 'video_state_ack', 'mute', 'peer_state'];
		if (signalDeviceJid && session.acceptedDeviceJid && session.acceptedDeviceJid !== signalDeviceJid && deviceScopedStatus.includes(call.status)) {
			ev.emit('wa-call.media.device-signal-ignored', { callId: call.id, deviceJid: signalDeviceJid, acceptedDeviceJid: session.acceptedDeviceJid, status: call.status });
			return;
		}
		if (signalDeviceJid && !session.peerDeviceJids.includes(signalDeviceJid)) session.peerDeviceJids.push(signalDeviceJid);
		if (call.status === 'accept' || call.status === 'accept_ack') {
			if (signalDeviceJid && session.acceptedDeviceJid && session.acceptedDeviceJid !== signalDeviceJid) {
				ev.emit('wa-call.media.duplicate-accept', { callId: call.id, deviceJid: signalDeviceJid, acceptedDeviceJid: session.acceptedDeviceJid });
				return;
			}
			if (signalDeviceJid) {
				session.acceptedDeviceJid = session.acceptedDeviceJid || signalDeviceJid;
				session.peerDeviceJids = [session.acceptedDeviceJid];
			} else if (!session.acceptedDeviceJid && session.peerDeviceJids.length === 1) {
				session.acceptedDeviceJid = session.peerDeviceJids[0];
				session.peerDeviceJids = [session.acceptedDeviceJid];
			}
		}
		const relayData = parseWaCallRelayData(node);
		if (relayData.endpoints.length || relayData.hbhKey) {
			session.relays = { ...(session.relays || {}), ...relayData, endpoints: [...new Map([...(session.relays?.endpoints || []), ...relayData.endpoints].map(endpoint => [`${endpoint.relayId ?? ''}|${endpoint.ip}|${endpoint.port}|${endpoint.tokenId ?? ''}`, endpoint])).values()] };
			if (relayData.participantJids.length) {
				const remoteDevices = relayData.participantJids.filter(jid => jidBase(jid) !== jidBase(selfJid()));
				session.peerDeviceJids = session.acceptedDeviceJid ? [session.acceptedDeviceJid] : remoteDevices;
			}
		}
		if (relayData.participantPids.length) {
			session.relays ||= { endpoints: [], participantJids: [], participantPids: [] };
			session.relays.participantPids = relayData.participantPids;
		}
		const settings = parseWaVoipSettings(node);
		if (settings) session.settings = settings;
		if (call.status === 'accept' || call.status === 'accept_ack') session.accepted = true;
		if (['video', 'video_state', 'video_state_ack'].includes(call.status) && call.videoEnabled !== undefined) session.videoReceive = !!call.videoEnabled;
		if (call.status === 'group_info' || call.status === 'group_update') {
			session.isGroup = true;
			if (Array.isArray(call.participants)) session.participants = call.participants;
		}
		if (call.callKey instanceof Uint8Array && call.callKey.byteLength === 32) installCallKey(session, call.callKey);
		if (session.isGroup && session.participants.length) {
			const activeParticipants = session.participants.filter(participant =>
				!participant.nacked && !['leaving', 'left', 'ended'].includes(String(participant.state || '').toLowerCase())
			);
			const rosterDevices = activeParticipants.flatMap(participant => [
				...(participant.devices || []).map(device => typeof device === 'string' ? device : device?.jid),
				...(participant.jid ? [participant.jid] : [])
			]).filter(Boolean);
			const relayDevices = session.relays?.participantJids || [];
			const activeDevices = [...new Set([...session.peerDeviceJids, ...relayDevices, ...rosterDevices])];
			session.peerDeviceJids = activeDevices.filter(jid => jidBase(jid) !== jidBase(selfJid()));
		}
		if (session.relays?.endpoints?.length && session.callKey && peerDevicesOf(session).length) {
			try {
				await applyPlan(session);
			} catch (error) {
				ev.emit('wa-call.media.error', { callId: call.id, stage: 'signal', message: error?.message || String(error), code: error?.code });
				logger?.warn?.({ callId: call.id, error }, 'Wails media signal processing failed');
			}
		} else {
			ev.emit('wa-call.media.waiting', { callId: call.id, stage: 'signal', status: call.status, reason: session.relays?.endpoints?.length ? 'call-key-or-peer-device-missing' : 'relay-endpoints-missing' });
		}
		if (call.status === 'offer') ev.emit('wa-call.media.offered', { callId: call.id, isVideo: session.isVideo, isGroup: session.isGroup });
		if (call.status === 'enc_rekey' && session.callKey) ev.emit('wa-call.media.rekeyed', { callId: call.id, keyInstalled: true });
	};

	const onVideoUpgraded = call => {
		const session = sessions.get(call?.callId);
		if (!session) return;
		session.videoSend = true;
		session.videoReceive = true;
		void applyPlan(session).catch(error => logger?.warn?.({ callId: call.callId, error }, 'video upgrade media update failed'));
	};
	const onVideoState = ({ callId, videoEnabled }) => {
		const session = sessions.get(callId);
		if (!session) return;
		session.videoReceive = !!videoEnabled;
		void applyPlan(session).catch(error => logger?.warn?.({ callId, error }, 'peer video media update failed'));
	};
	const onVideoEnabled = ({ callId, enabled }) => {
		const session = sessions.get(callId);
		if (!session) return;
		session.videoSend = !!enabled;
		session.videoReceive = session.videoReceive || !!enabled;
		void applyPlan(session).catch(error => logger?.warn?.({ callId, error }, 'video state media update failed'));
	};
	const onMediaSignal = payload => {
		void handleSignal(payload).catch(error => {
			ev.emit('wa-call.media.error', { callId: payload?.call?.id, stage: 'signal', error });
			logger?.warn?.({ callId: payload?.call?.id, error }, 'Wails media signal handler failed');
		});
	};
	const onCallEnded = call => { void stopCallMedia(call?.callId, call?.reason || 'ended'); };
	ev.on('wa-call.media.signal', onMediaSignal);
	ev.on('wa-call.ended', onCallEnded);
	ev.on('wa-call.video-upgraded', onVideoUpgraded);
	ev.on('wa-call.video-upgrade-accepted', onVideoUpgraded);
	ev.on('wa-call.video-enabled', onVideoEnabled);
	ev.on('wa-call.video-state', onVideoState);

	const loadCallMediaEngine = async () => {
		const runtime = await ensureRuntime();
		return runtime.capabilities;
	};
	const getCallMediaCapabilities = async () => runtimePromise
		? (await runtimePromise).capabilities
		: {
			loaded: false,
			engine: 'Wails JavaScript/WASM',
			rustBuildRequiredForMedia: false,
			groupMedia: false,
			liveWhatsAppRelayVerified: false,
			videoSource: 'not-loaded',
			videoRelay: false,
			whatsAppRelayHandshake: false
		};
	const prepareCallMediaSession = async options => {
		const { relayData, settings, ...sessionOptions } = options || {};
		const session = ensureSession(sessionOptions);
		if (sessionOptions.isGroup) session.direction = 'incoming';
		if (relayData) session.relays = parseWaCallRelayData(relayData);
		if (settings) session.settings = settings;
		const runtime = await ensureRuntime();
		session.engineReady = true;
		session.engineCapabilities = runtime.capabilities;
		return { callId: session.callId, engineReady: true, capabilities: runtime.capabilities, relayCount: session.relays?.endpoints?.length || 0 };
	};
	const setCallRelayData = (callId, node) => {
		const session = sessions.get(callId);
		if (!session) throw new Error(`No call media session exists for ${callId}`);
		const parsed = parseWaCallRelayData(node);
		session.relays = { ...(session.relays || {}), ...parsed, endpoints: parsed.endpoints.length ? parsed.endpoints : (session.relays?.endpoints || []) };
		if (parsed.participantJids.length && !session.acceptedDeviceJid) {
			const ownBase = jidBase(selfJid());
			session.peerDeviceJids = parsed.participantJids.filter(jid => jidBase(jid) !== ownBase);
		}
		return { endpointCount: session.relays.endpoints.length, hbhKeyReady: !!session.relays.hbhKey, participantCount: session.peerDeviceJids.length };
	};
	const prepareOutgoing = async ({ callId, peerJid, callKey, deviceJids = [], isVideo = false, isGroup = false, participants = [] }) => {
		const session = ensureSession({ callId, peerJid, callKey, deviceJids, isVideo, isGroup, participants });
		session.direction = 'outgoing';
		const runtime = await ensureRuntime();
		session.engineReady = true;
		session.engineCapabilities = runtime.capabilities;
		ev.emit('wa-call.media.prepared', { callId, isGroup: session.isGroup, keyReady: !!session.callKey, deviceCount: peerDevicesOf(session).length, codec: 'MLow/SMPL WASM' });
		return session;
	};
	const prepareIncoming = async ({ callId, peerJid, callKey, deviceJids = [], isVideo = false, isGroup = false, participants = [] }) => {
		const session = ensureSession({ callId, peerJid, callKey, deviceJids, isVideo, isGroup, participants });
		session.direction = 'incoming';
		const runtime = await ensureRuntime();
		session.engineReady = true;
		session.engineCapabilities = runtime.capabilities;
		return session;
	};
	const setCallKey = async (callId, callKey) => {
		const session = ensureSession({ callId, callKey });
		installCallKey(session, callKey);
		if (session.relays?.endpoints?.length && peerDevicesOf(session).length) await applyPlan(session);
		return true;
	};
	const setAccepted = async (callId, accepted = true) => {
		const session = sessions.get(callId);
		if (!session) return false;
		session.accepted = !!accepted;
		if (session.relays?.endpoints?.length && session.callKey && peerDevicesOf(session).length) await applyPlan(session);
		return true;
	};
	const setMuted = async (callId, muted = true) => {
		const session = sessions.get(callId);
		if (!session) throw new Error(`No media session exists for ${callId}`);
		session.muted = !!muted;
		if (session.plane && session.callKey && session.relays?.endpoints?.length) await applyPlan(session);
		return session.muted;
	};
	const pushCapture = (callId, samples, capturedAtMs) => {
		const session = sessions.get(callId);
		if (!session?.plane || !session.active) throw new Error(`Media is not active for ${callId}`);
		if (!(samples instanceof Float32Array || samples instanceof Int16Array)) throw new TypeError('Audio capture must be Int16Array or Float32Array mono PCM');
		session.plane.pushCapture(samples, capturedAtMs);
	};
	const pullPlayout = (callId, output) => {
		const session = sessions.get(callId);
		if (!session?.plane || !session.active) throw new Error(`Media is not active for ${callId}`);
		if (!(output instanceof Float32Array)) throw new TypeError('Audio playout buffer must be a Float32Array');
		return session.plane.pullPlayout(output);
	};
	const sendVideoFrame = (callId, annexBFrame, timestampUs) => {
		const session = sessions.get(callId);
		if (!session?.plane || !session.active) throw new Error(`Media is not active for ${callId}`);
		if (!(annexBFrame instanceof Uint8Array)) throw new TypeError('Video frames must be H.264 Annex-B access units');
		if (!Number.isFinite(timestampUs)) throw new TypeError('A video capture timestamp in microseconds is required');
		if (!session.videoSend) throw new Error(`Video sending is not enabled for call ${callId}`);
		return session.plane.sendVideoFrame(annexBFrame, timestampUs);
	};
	const getStats = callId => {
		const session = sessions.get(callId);
		if (!session) return null;
		return {
			callId,
			started: session.started,
			engineReady: session.engineReady,
			engineCapabilities: session.engineCapabilities,
			transportReady: !!session.transport?.isOpen?.(),
			active: session.active,
			accepted: session.accepted,
			isVideo: session.isVideo,
			videoSend: session.videoSend,
			videoReceive: session.videoReceive,
			isGroup: session.isGroup,
			relayCount: session.relays?.endpoints?.length || 0,
			peerCount: peerDevicesOf(session).length,
			keyReady: !!session.callKey,
			media: session.plane?.getStats?.() || null
		};
	};
	const playAudioFile = async (callId, filePath, { ffmpegPath = 'ffmpeg', signal, prefillFrames = 2, maxBufferedFrames = 8 } = {}) => {
		const session = sessions.get(callId);
		if (!session?.plane || !session.active) throw new Error(`Media is not active for ${callId}`);
		if (typeof filePath !== 'string' || !filePath.trim()) throw new TypeError('An audio file path is required');
		if (audioPlaybacks.has(callId)) throw new Error(`An audio file is already playing for ${callId}`);
		if (signal?.aborted) throw signal.reason || new Error('Audio playback was aborted');
		const source = createFfmpegPcmSource({
			inputPath: filePath,
			ffmpegPath,
			prefillFrames,
			maxBufferedFrames,
			onFrame: frame => {
				if (!session.active || session.stopped) throw Object.assign(new Error(`Media stopped while playing audio for ${callId}`), { code: 'WA_CALL_MEDIA_STOPPED' });
				session.plane.pushCapture(frame, performance.now());
			}
		});
		audioPlaybacks.set(callId, source);
		const onAbort = () => { void source.stop(); };
		signal?.addEventListener('abort', onAbort, { once: true });
		try {
			const stats = await source.start();
			if (signal?.aborted) throw signal.reason || new Error('Audio playback was aborted');
			ev.emit('wa-call.media.audio-file-finished', { callId, ...stats });
			return { callId, ...stats };
		} catch (error) {
			await source.stop().catch(() => {});
			ev.emit('wa-call.media.audio-file-error', { callId, error });
			throw error;
		} finally {
			signal?.removeEventListener('abort', onAbort);
			if (audioPlaybacks.get(callId) === source) audioPlaybacks.delete(callId);
		}
	};

	const playVideoFile = async (callId, filePath, options = {}) => {
		const session = sessions.get(callId);
		if (!session?.plane || !session.active) throw new Error(`Media is not active for ${callId}`);
		if (!session.videoSend) throw Object.assign(new Error('Video sending is not enabled for this call'), { code: 'WA_CALL_VIDEO_NOT_NEGOTIATED' });
		if (videoPlaybacks.has(callId)) throw new Error(`A video file is already playing for ${callId}`);
		const runtime = await ensureRuntime();
		const source = runtime.createWaCallH264FileSource({
			...options,
			filePath,
			onFrame: (frame, timestampUs) => {
				if (!session.active || session.stopped) throw Object.assign(new Error(`Media stopped while playing video for ${callId}`), { code: 'WA_CALL_MEDIA_STOPPED' });
				session.plane.sendVideoFrame(frame, timestampUs);
			},
			onError: error => ev.emit('wa-call.media.video-file-error', { callId, error })
		});
		videoPlaybacks.set(callId, source);
		try {
			const stats = await source.done;
			ev.emit('wa-call.media.video-file-finished', { callId, ...stats });
			return { callId, ...stats };
		} finally { if (videoPlaybacks.get(callId) === source) videoPlaybacks.delete(callId); }
	};
	const stopVideoFile = async callId => {
		const source = videoPlaybacks.get(callId);
		if (!source) return false;
		videoPlaybacks.delete(callId);
		await source.stop();
		return true;
	};

	const stopAudioFile = async callId => {
		const source = audioPlaybacks.get(callId);
		if (!source) return false;
		audioPlaybacks.delete(callId);
		await source.stop();
		return true;
	};

	const stopCallMedia = async (callId, reason = 'stopped') => {
		const session = sessions.get(callId);
		if (!session) return false;
		session.stopped = true;
		const videoSource = videoPlaybacks.get(callId);
		if (videoSource) { videoPlaybacks.delete(callId); try { await videoSource.stop(); } catch {  } }
		const audioSource = audioPlaybacks.get(callId);
		if (audioSource) {
			audioPlaybacks.delete(callId);
			try { await audioSource.stop(); } catch (error) { logger?.debug?.({ callId, error }, 'audio source stop failed'); }
		}
		try {
			await session.updateQueue.catch(() => {});
			session.plane?.stop();
			if (!session.plane) session.transport?.close?.();
			session.transport = null;
			session.callKey?.fill?.(0);
			session.callKey = null;
		} catch (error) {
			logger?.debug?.({ callId, error }, 'Wails media stop failed');
		}
		sessions.delete(callId);
		ev.emit('wa-call.media.stopped', { callId, reason });
		return true;
	};
	const destroy = async () => {
		if (disposed) return;
		disposed = true;
		ev.off('wa-call.media.signal', onMediaSignal);
		ev.off('wa-call.ended', onCallEnded);
		ev.off('wa-call.video-upgraded', onVideoUpgraded);
		ev.off('wa-call.video-upgrade-accepted', onVideoUpgraded);
		ev.off('wa-call.video-enabled', onVideoEnabled);
		ev.off('wa-call.video-state', onVideoState);
		await Promise.all([...sessions.keys()].map(callId => stopCallMedia(callId, 'connection_closed')));
	};

	return {
		loadCallMediaEngine,
		getCallMediaCapabilities,
		prepareOutgoing,
		prepareIncoming,
		prepareCallMediaSession,
		setCallRelayData,
		attachRelayTransport,
		attachVerifiedRelayNegotiation,
		setCallKey,
		setAccepted,
		setMuted,
		playAudioFile,
		stopAudioFile,
		playVideoFile,
		stopVideoFile,
		pushCapture,
		pullPlayout,
		sendVideoFrame,
		getStats,
		stopCallMedia,
		handleAck,
		destroy
	};
};
