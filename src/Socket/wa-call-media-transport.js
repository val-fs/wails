import { randomBytes } from 'node:crypto';
import { allocateWaCallRelay, buildWaConsentPing, parseWaStunMessage, WA_STUN } from './wa-call-relay-stun.js';

const waitFor = (promise, timeoutMs, label) => new Promise((resolve, reject) => {
	const timer = setTimeout(() => reject(Object.assign(new Error(`${label} timed out after ${timeoutMs} ms`), { code: 'WA_CALL_TRANSPORT_TIMEOUT' })), timeoutMs);
	promise.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
});
const toBytes = value => Buffer.isBuffer(value)
	? Buffer.from(value)
	: value instanceof Uint8Array
		? Buffer.from(value.buffer, value.byteOffset, value.byteLength)
		: Buffer.alloc(0);
const b64 = value => toBytes(value).toString('base64').replace(/=+$/g, '');
const fingerprintPlaceholder = '00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00';

export const loadWaCallDataChannelModule = async () => {
	try {
		const module = await import('node-datachannel');
		const api = module.default || module;
		if (typeof api.PeerConnection !== 'function') throw new Error('node-datachannel does not export PeerConnection');
		return Object.freeze({ PeerConnection: api.PeerConnection, DescriptionType: api.DescriptionType || {} });
	} catch (cause) {
		throw Object.assign(new Error('node-datachannel could not be loaded. Install Wails dependencies for the current Android ARM64/Node.js runtime.', { cause }), { code: 'WA_CALL_DATACHANNEL_UNAVAILABLE' });
	}
};

export const preflightWaCallDataChannel = async () => {
	const { PeerConnection } = await loadWaCallDataChannelModule();
	let peerConnection;
	try {
		peerConnection = new PeerConnection('wails-media-preflight', {
			iceServers: [],
			bindAddress: '0.0.0.0',
			disableAutoGathering: true,
			disableAutoNegotiation: true,
			disableFingerprintVerification: true,
			forceMediaTransport: true
		});
		const state = typeof peerConnection.state === 'function' ? peerConnection.state() : 'created';
		return { available: true, state };
	} catch (cause) {
		throw Object.assign(new Error('node-datachannel was imported but its native PeerConnection could not be created on this runtime.', { cause }), { code: 'WA_CALL_DATACHANNEL_NATIVE_UNAVAILABLE' });
	} finally {
		try { peerConnection?.destroy?.(); } catch { try { peerConnection?.close?.(); } catch {  } }
	}
};

const makeSyntheticAnswer = ({ authToken, relayKey }) => {
	const ufrag = b64(authToken);
	const pwd = b64(relayKey);
	if (!ufrag || !pwd) throw Object.assign(new Error('The relay auth_token and decoded <key> are required to synthesize the remote ICE credentials.'), { code: 'WA_CALL_RELAY_ICE_CREDENTIALS_MISSING' });
	return [
		'v=0',
		'o=- 0 0 IN IP4 127.0.0.1',
		's=-',
		't=0 0',
		'a=ice-lite',
		'a=group:BUNDLE 0',
		'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
		'c=IN IP4 0.0.0.0',
		'a=mid:0',
		`a=ice-ufrag:${ufrag}`,
		`a=ice-pwd:${pwd}`,
		'a=setup:passive',
		`a=fingerprint:sha-256 ${fingerprintPlaceholder}`,
		'a=sctp-port:5000',
		'a=max-message-size:262144',
		'a=sendrecv',
		''
	].join('\r\n');
};

export const createWaCallRelayDataChannel = async ({
	callId,
	endpoint,
	plan,
	timeoutMs = 12_000,
	allocateTimeoutMs = 10_000,
	bindAddress = '0.0.0.0',
	mtu = 1_200,
	maxMessageSize = 262_144,
	onMessage,
	onState,
	logger
} = {}) => {
	if (!callId) throw new TypeError('A call ID is required for the relay transport');
	if (!endpoint?.ip || endpoint.protocol !== 0 || !Number.isInteger(endpoint.port)) {
		throw Object.assign(new Error('The selected WhatsApp relay endpoint must be an IPv4/UDP TE2 candidate.'), { code: 'WA_CALL_RELAY_ENDPOINT_UNSUPPORTED' });
	}
	const relayKey = toBytes(endpoint.relayKeyBytes);
	const authToken = toBytes(endpoint.rawAuthToken);
	if (relayKey.length !== 16) throw Object.assign(new Error('Relay <key> did not decode to 16 bytes.'), { code: 'WA_CALL_RELAY_KEY_INVALID' });
	if (!authToken.length) throw Object.assign(new Error('Relay auth_token was not found for the selected auth_token_id.'), { code: 'WA_CALL_RELAY_AUTH_TOKEN_MISSING' });

	const allocation = await allocateWaCallRelay({
		endpoint,
		callId,
		selfDeviceJid: plan?.selfDeviceJid,
		selfStreams: plan?.ssrcs?.selfStreams,
		isGroup: !!plan?.isGroup,
		isVideo: !!plan?.video?.send || !!plan?.video?.receive || !!plan?.isVideo,
		participantPids: plan?.participantPids || [],
		selfPid: plan?.relays?.selfPid,
		timeoutMs: allocateTimeoutMs
	});

	const { PeerConnection } = await loadWaCallDataChannelModule();
	const pc = new PeerConnection(`wails-call-${callId}`, {
		iceServers: [],
		bindAddress,
		disableAutoGathering: true,
		disableAutoNegotiation: true,
		disableFingerprintVerification: true,
		forceMediaTransport: true,
		portRangeBegin: allocation.localPort,
		portRangeEnd: allocation.localPort,
		mtu,
		maxMessageSize
	});
	let channel;
	let closed = false;
	let opened = false;
	let keepaliveTimer;
	let pingStartedAt = 0;
	let lastRttMs = null;
	let lastPongAt = 0;
	let missedPongs = 0;
	let bytesSent = 0;
	let bytesReceived = 0;
	let resolveOpen;
	let rejectOpen;
	const listeners = new Set();
	const openedPromise = new Promise((resolve, reject) => { resolveOpen = resolve; rejectOpen = reject; });

	const notify = value => { try { onState?.(value); } catch {  } };
	const fail = error => {
		if (!opened) rejectOpen(error);
		notify(error);
	};
	const sendRaw = bytes => {
		if (closed || !channel?.isOpen?.()) throw Object.assign(new Error('WhatsApp relay DataChannel is not open'), { code: 'WA_CALL_DATACHANNEL_NOT_OPEN' });
		const result = channel.sendMessageBinary(toBytes(bytes));
		if (result === false) throw Object.assign(new Error('DataChannel rejected the media packet (backpressure)'), { code: 'WA_CALL_DATACHANNEL_BACKPRESSURE' });
		bytesSent += bytes.length;
		return true;
	};
	const startKeepalive = () => {
		if (keepaliveTimer) clearInterval(keepaliveTimer);
		keepaliveTimer = setInterval(() => {
			if (closed || !channel?.isOpen?.()) return;
			if (pingStartedAt && Date.now() - pingStartedAt > 3_000) missedPongs++;
			if (missedPongs >= 4) {
				fail(Object.assign(new Error('WhatsApp relay stopped responding to STUN consent pings.'), { code: 'WA_CALL_RELAY_CONSENT_LOST' }));
				close();
				return;
			}
			const txid = randomBytes(12);
			pingStartedAt = Date.now();
			try { sendRaw(buildWaConsentPing(txid)); } catch (error) { fail(error); }
		}, 1_000);
		keepaliveTimer.unref?.();
	};
	const bindChannel = dataChannel => {
		if (channel && channel !== dataChannel) { dataChannel.close?.(); return; }
		channel = dataChannel;
		channel.onOpen(() => {
			if (closed || opened) return;
			opened = true;
			lastPongAt = Date.now();
			resolveOpen(true);
			startKeepalive();
			notify({ state: 'connected', callId, relay: endpoint.name || endpoint.ip, localPort: allocation.localPort });
		});
		channel.onClosed(() => {
			notify({ state: 'closed', callId });
			if (!opened) rejectOpen(Object.assign(new Error('WhatsApp relay DataChannel closed before opening.'), { code: 'WA_CALL_DATACHANNEL_CLOSED' }));
		});
		channel.onError(error => fail(Object.assign(new Error(String(error)), { code: 'WA_CALL_DATACHANNEL_ERROR' })));
		channel.onMessage(message => {
			if (closed) return;
			const bytes = Buffer.isBuffer(message) ? Buffer.from(message) : Buffer.from(message);
			bytesReceived += bytes.length;
			const stun = parseWaStunMessage(bytes);
			if (stun?.type === WA_STUN.PING) {
				const pong = Buffer.from(bytes);
				pong.writeUInt16BE(WA_STUN.PONG, 0);
				try { sendRaw(pong); } catch (error) { fail(error); }
				return;
			}
			if (stun?.type === WA_STUN.PONG) {
				if (pingStartedAt) lastRttMs = Date.now() - pingStartedAt;
				pingStartedAt = 0;
				lastPongAt = Date.now();
				missedPongs = 0;
				return;
			}
			try { onMessage?.(bytes); } catch (error) { fail(error); }
			for (const listener of listeners) {
				try { listener(bytes); } catch (error) { fail(error); }
			}
		});
	};

	try {
		pc.onStateChange?.(state => {
			notify({ state, callId });
			if (!opened && ['failed', 'closed'].includes(String(state).toLowerCase())) {
				rejectOpen(Object.assign(new Error(`Relay PeerConnection entered ${state}.`), { code: 'WA_CALL_DATACHANNEL_FAILED' }));
			}
		});
		channel = pc.createDataChannel('pre-negotiated', { negotiated: true, id: 0, ordered: true, protocol: '' });
		bindChannel(channel);
		pc.setLocalDescription('Offer');
		const answer = makeSyntheticAnswer({ authToken, relayKey });
		pc.setRemoteDescription(answer, 'Answer');
		pc.addRemoteCandidate(`candidate:1 1 UDP 2130706431 ${endpoint.ip} ${endpoint.port} typ host`, '0');
		await waitFor(openedPromise, timeoutMs, 'WhatsApp relay DataChannel open');
	} catch (error) {
		closed = true;
		if (keepaliveTimer) clearInterval(keepaliveTimer);
		try { channel?.close?.(); } catch {  }
		try { pc.destroy?.(); } catch { try { pc.close?.(); } catch {  } }
		throw error;
	}

	const close = () => {
		if (closed) return;
		closed = true;
		if (keepaliveTimer) clearInterval(keepaliveTimer);
		keepaliveTimer = null;
		listeners.clear();
		try { channel?.close?.(); } catch {  }
		try { pc.destroy?.(); } catch { try { pc.close?.(); } catch {  } }
		notify({ state: 'closed', callId });
	};
	return {
		endpoint,
		allocation,
		isOpen: () => !closed && !!channel?.isOpen?.(),
		onMessage(listener) {
			if (typeof listener !== 'function') throw new TypeError('DataChannel listener must be a function');
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		send: sendRaw,
		getStats: () => ({
			state: closed ? 'closed' : (pc.state?.() || 'unknown'),
			connected: opened && !closed && !!channel?.isOpen?.(),
			localPort: allocation.localPort,
			rttMs: lastRttMs,
			lastPongAt,
			missedPongs,
			bytesSent,
			bytesReceived,
			bufferedAmount: channel?.bufferedAmount?.() ?? 0
		}),
		close
	};
};
