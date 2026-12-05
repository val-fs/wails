import { isPerDeviceReject as isPerDeviceRejectSignal } from '../Utils/call-signaling.js';

const FINAL_STATUSES = new Map([
	['reject', 'rejected'],
	['reject_do_not_disturb', 'rejected'],
	['timeout', 'timeout'],
	['terminate', 'terminated'],
	['mic_permission_denied', 'permission_denied'],
	['camera_permission_denied', 'permission_denied'],
	['remote_busy', 'busy'],
	['remote_offline', 'offline'],
	['group_call_ended', 'group_ended']
]);

const isFinalStatus = status => FINAL_STATUSES.has(status);
const isPerDeviceReject = call => isPerDeviceRejectSignal(call?.status, call?.reason);

const getPerDeviceRejectOutcome = call => {
	const reason = String(call?.reason || '').trim().toLowerCase();
	if (reason === 'uncallable') return 'offline';
	if (reason === 'busy') return 'busy';
	if (reason === 'accepted_elsewhere') return 'accepted_elsewhere';
	if (reason === 'declined_elsewhere' || reason === 'rejected_elsewhere') return 'rejected_elsewhere';
	return 'rejected';
};

const areAllExpectedDevicesRejected = record => {
	const expected = [...record.expectedDeviceJids];

	if (expected.length === 0) return true;
	return expected.every(jid => {
		const state = record.deviceStates.get(jid);
		return !!state && isPerDeviceRejectSignal(state.status, state.reason);
	});
};
const peerOf = call => call?.peerJid || call?.chatId || call?.from || call?.to;
const displayPeerOf = call => call?.displayJid || call?.chatId || call?.from || call?.to || call?.peerJid;
const now = () => new Date();

const VIDEO_STATES = Object.freeze({
	disabled: 0,
	enabled: 1,
	paused: 2,
	upgradeRequest: 3,
	upgradeAccept: 4,
	upgradeReject: 5,
	stopped: 6,
	upgradeRejectByTimeout: 7,
	upgradeCancel: 8,
	upgradeCancelByTimeout: 9,
	unknownPeer: 10,
	upgradeRequestV2: 11
});

const VIDEO_UPGRADE_TIMEOUT_MS = 5000;

const makeSnapshot = record => {
	const { callKey, ...call } = record.call || {};
	return {
		callId: record.callId,
		peerJid: record.peerJid,
		mediaPeerJid: record.mediaPeerJid,
		displayJid: record.displayJid,
		acceptedDeviceJid: record.acceptedDeviceJid,
		expectedDeviceJids: [...record.expectedDeviceJids],
		deviceStates: [...record.deviceStates.entries()].map(([jid, state]) => ({ jid, ...state })),
		direction: record.direction,
		state: record.state,
		status: record.status,
		connected: !!record.connected,
		isVideo: record.isVideo,
		videoEnabled: record.videoEnabled,
		isGroup: record.isGroup,
		createdAt: record.createdAt,
		updatedAt: record.updatedAt,
		endedAt: record.endedAt,
		reason: record.reason,
		durationMs: record.durationMs,
		call
	};
};

export const makeWaCallManager = ({ ev, offerCall, offerGroupCall, acceptCall, rejectCall, terminateCall, sendVideoState, onOutgoingCall, onCallFinished, onCallPrepared, logger }) => {
	const calls = new Map();
	const callKeys = new Map();
	const pendingReceipts = new Map();
	const pendingVideoUpgrades = new Map();
	const maxHistory = 100;
	let videoTransactionId = 0;
	let disposed = false;
	let startReserved = false;

	const emitState = record => {
		record.updatedAt = now();
		ev.emit('wa-call.state', makeSnapshot(record));
	};

	const remember = record => {
		calls.set(record.callId, record);
		while (calls.size > maxHistory) {
			const endedCallId = [...calls].find(([, value]) => value.state === 'ended')?.[0];
			if (!endedCallId) break;
			calls.delete(endedCallId);
			callKeys.delete(endedCallId);
		}
		return record;
	};

	const createRecord = (callId, peerJid, direction, call = {}) => remember({
		callId,
		peerJid: call.isGroup ? `${callId}@call` : (call.peerJid || call.chatId || peerJid),
		mediaPeerJid: call.mediaPeerJid || call.from,
		direction,
		displayJid: call.displayJid || call.chatId,
		acceptedDeviceJid: undefined,
		expectedDeviceJids: new Set(call.deviceJids || call.expectedDeviceJids || []),
		deviceStates: new Map(),
		state: direction === 'incoming' ? 'ringing' : 'initiating',
		status: call.status || 'initiating',
		connected: false,
		isVideo: !!call.isVideo,
		videoEnabled: !!call.isVideo,
		isGroup: !!call.isGroup,
		createdAt: now(),
		updatedAt: now(),
		endedAt: undefined,
		reason: undefined,
		durationMs: undefined,
		call: { ...call }
	});

	const updateState = (record, state, call, reason) => {
		if (!record || record.state === 'ended') return;
		record.state = state;
		if (state === 'active') record.connected = true;
		record.status = call?.status || record.status;
		if (call) {
			record.call = { ...record.call, ...call };
			record.isVideo = !!call.isVideo || record.isVideo;
			if (call.isVideo) record.videoEnabled = true;
			record.isGroup = !!call.isGroup || record.isGroup;
			if (record.isGroup) record.peerJid = `${record.callId}@call`;
			else record.peerJid = call.peerJid || call.chatId || record.peerJid;
			record.mediaPeerJid = call.mediaPeerJid || call.from || record.mediaPeerJid;
			if (call.displayJid) record.displayJid = call.displayJid;
			record.durationMs = call.durationMs ?? record.durationMs;
			if (call.callKey instanceof Uint8Array && call.callKey.length === 32) {
				callKeys.set(record.callId, Buffer.from(call.callKey));
			}
		}
		if (reason) record.reason = reason;
		emitState(record);
	};

	const finish = (record, call, reason) => {
		if (!record || record.state === 'ended') return;
		record.status = call?.status || record.status;
		if (call) {
			record.call = { ...record.call, ...call };
			record.durationMs = call.durationMs ?? record.durationMs;
		}
		record.state = 'ended';
		record.reason = reason || FINAL_STATUSES.get(record.status) || 'ended';
		record.endedAt = now();
		if (record.connected && !record.durationMs) record.durationMs = Math.max(0, record.endedAt.getTime() - record.createdAt.getTime());
		emitState(record);
		ev.emit('wa-call.ended', makeSnapshot(record));
		callKeys.delete(record.callId);
		const snapshot = makeSnapshot(record);
		if (record.direction === 'outgoing' && !record.isGroup && !['connection_closed', 'failed'].includes(record.reason)) {
			Promise.resolve(onCallFinished?.(snapshot)).then(message => {
				if (message) {
					record.historyCreated = true;
					ev.emit('wa-call.history-created', { callId: record.callId, peerJid: record.displayJid || record.peerJid, messageId: message.key?.id, remoteJid: message.key?.remoteJid });
				} else {
					ev.emit('wa-call.history-updated', { callId: record.callId, peerJid: record.displayJid || record.peerJid });
				}
			}).catch(error => {
				ev.emit('wa-call.history-error', { callId: record.callId, phase: 'finish', message: error?.message || String(error) });
				logger?.warn?.({ callId: record.callId, error }, 'failed to send outgoing call history');
			});
		}
		const pendingUpgrade = pendingVideoUpgrades.get(record.callId);
		if (pendingUpgrade) {
			clearTimeout(pendingUpgrade.timer);
			pendingVideoUpgrades.delete(record.callId);
			pendingUpgrade.resolve('call_ended');
		}
	};

	const getOrCreateFromEvent = call => {
		if (!call?.id) return null;
		let record = calls.get(call.id);
		if (record) return record;
		const direction = call.status === 'offer' ? 'incoming' : 'unknown';
		const peerJid = call.isGroup ? `${call.id}@call` : peerOf(call);
		if (!peerJid) return null;
		record = createRecord(call.id, peerJid, direction, call);
		record.displayJid = displayPeerOf(call);
		return record;
	};

	const onCall = events => {
		if (disposed) return;
		for (const call of Array.isArray(events) ? events : [events]) {
			if (!call?.id) continue;
			ev.emit('wa-call.received', { callId: call.id, status: call.status, peerJid: call.mediaPeerJid || peerOf(call), displayJid: displayPeerOf(call), at: call.date || now() });
			const record = getOrCreateFromEvent(call);
			if (!record) continue;

			if (call.callKey instanceof Uint8Array && call.callKey.length === 32) {
				callKeys.set(call.id, Buffer.from(call.callKey));
			}
			for (const expectedDeviceJid of call.expectedDeviceJids || []) {
				if (typeof expectedDeviceJid === 'string') record.expectedDeviceJids.add(expectedDeviceJid);
			}
			const deviceJid = call.deviceJid || call.mediaPeerJid;
			const isAcceptance = call.status === 'accept' || call.status === 'accept_ack';
			if (record.direction !== 'incoming' && deviceJid && isPerDeviceReject(call)) {

				record.expectedDeviceJids.add(deviceJid);
			}
			const deviceScopedStatus = ['preaccept', 'accept', 'accept_ack', 'transport', 'relaylatency', 'video', 'video_state', 'video_state_ack', 'mute', 'peer_state'];
			if (deviceJid && record.acceptedDeviceJid && record.acceptedDeviceJid !== deviceJid && deviceScopedStatus.includes(call.status)) {
				const previous = record.deviceStates.get(deviceJid) || {};
				record.deviceStates.set(deviceJid, { ...previous, status: call.status, reason: call.reason, updatedAt: call.date || now(), ignoredAfterAcceptance: true });
				ev.emit(isAcceptance ? 'wa-call.device-accept-ignored' : 'wa-call.device-signal-ignored', {
					callId: record.callId,
					deviceJid,
					acceptedDeviceJid: record.acceptedDeviceJid,
					status: call.status
				});
				continue;
			}
			record.call = { ...record.call, ...call };
			record.isVideo = !!call.isVideo || record.isVideo;
			record.isGroup = !!call.isGroup || record.isGroup;
			if (record.isGroup) record.peerJid = `${record.callId}@call`;
			else record.peerJid = call.peerJid || call.chatId || record.peerJid;
			if (deviceJid && (!record.acceptedDeviceJid || record.acceptedDeviceJid === deviceJid)) record.mediaPeerJid = deviceJid;
			if (call.displayJid) record.displayJid = call.displayJid;
			record.durationMs = call.durationMs ?? record.durationMs;
			if (deviceJid) {
				const previous = record.deviceStates.get(deviceJid) || {};
				record.deviceStates.set(deviceJid, { ...previous, status: call.status, reason: call.reason, updatedAt: call.date || now() });
			}
			if (isAcceptance && deviceJid) {
				record.acceptedDeviceJid = record.acceptedDeviceJid || deviceJid;
				ev.emit('wa-call.device-accepted', { callId: record.callId, deviceJid, status: call.status });
			} else if (isAcceptance && !record.acceptedDeviceJid && record.expectedDeviceJids.size === 1) {
				record.acceptedDeviceJid = record.expectedDeviceJids.values().next().value;
				record.mediaPeerJid = record.acceptedDeviceJid;
				ev.emit('wa-call.device-accepted', { callId: record.callId, deviceJid: record.acceptedDeviceJid, status: call.status, inferred: true });
			}

			if (isPerDeviceReject(call)) {
				ev.emit('wa-call.device-rejected', {
					...makeSnapshot(record),
					reason: call.reason,
					deviceJid
				});
				if (areAllExpectedDevicesRejected(record)) {

					finish(record, call, getPerDeviceRejectOutcome(call));
				} else {
					emitState(record);
				}
				continue;
			}
			if (isFinalStatus(call.status)) {
				finish(record, call, FINAL_STATUSES.get(call.status));
				continue;
			}

			switch (call.status) {
				case 'offer':
					updateState(record, record.direction === 'outgoing' ? 'offered' : 'ringing', call);
					break;
				case 'preaccept':
					updateState(record, 'preaccepted', call);
					break;
				case 'accept':
				case 'accept_ack':
				case 'transport':
					updateState(record, 'connecting', call);
					if (call.status === 'transport') {
						ev.emit('wa-call.transport', { ...makeSnapshot(record), transport: call.transport || call.payload });
					}
					break;
				case 'group_info':
				case 'group_update':
					ev.emit('wa-call.participants', { ...makeSnapshot(record), participants: call.participants || [] });
					break;
				case 'relaylatency':
					ev.emit('wa-call.relay-latency', {
						...makeSnapshot(record),
						latencyMs: call.latencyMs,
						relayName: call.relayName,
						dlBw: call.dlBw
					});
					break;
				case 'mute':
					ev.emit('wa-call.peer-muted', { ...makeSnapshot(record), muted: !!call.muted });
					break;
				case 'peer_state':
					ev.emit('wa-call.peer-state', { ...makeSnapshot(record), peerState: call.state });
					break;
				case 'lobby':
					ev.emit('wa-call.lobby', makeSnapshot(record));
					break;
				case 'heartbeat':
					ev.emit('wa-call.heartbeat', makeSnapshot(record));
					break;
				case 'link_query':
					ev.emit('wa-call.link-query', makeSnapshot(record));
					break;
				case 'enc_rekey':
					ev.emit('wa-call.rekey', { ...makeSnapshot(record), payload: call.rekeyPayload });
					break;
				case 'video':
				case 'video_state':
				case 'video_state_ack': {
					const videoState = Number(call.videoState ?? call.state);
					if (videoState === VIDEO_STATES.enabled) record.videoEnabled = true;
					if (videoState === VIDEO_STATES.disabled || videoState === VIDEO_STATES.paused || videoState === VIDEO_STATES.stopped) record.videoEnabled = false;
					const videoUpdate = {
						...makeSnapshot(record),
						videoState,
						videoEnabled: record.videoEnabled,
						transactionId: call.transactionId,
						deviceOrientation: call.deviceOrientation || 0,
						videoCodec: call.videoCodec || 'H264'
					};
					ev.emit('wa-call.video-state', videoUpdate);
					if (videoState === VIDEO_STATES.upgradeRequest || videoState === VIDEO_STATES.upgradeRequestV2) {
						record.remoteVideoTransactionId = call.transactionId;
						ev.emit('wa-call.video-upgrade-request', videoUpdate);
					} else if (videoState === VIDEO_STATES.upgradeAccept || videoState === VIDEO_STATES.upgradeReject || videoState === VIDEO_STATES.upgradeRejectByTimeout || videoState === VIDEO_STATES.upgradeCancel || videoState === VIDEO_STATES.upgradeCancelByTimeout) {
						const pending = pendingVideoUpgrades.get(record.callId);
						if (pending && (!call.transactionId || pending.transactionId === call.transactionId)) {
							clearTimeout(pending.timer);
							pendingVideoUpgrades.delete(record.callId);
							const outcome = videoState === VIDEO_STATES.upgradeAccept ? 'accepted' : videoState === VIDEO_STATES.upgradeReject ? 'rejected' : videoState === VIDEO_STATES.upgradeCancel ? 'cancelled' : 'timeout';
							pending.resolve(outcome);
						}
						if (videoState === VIDEO_STATES.upgradeAccept) {
							record.isVideo = true;
							record.remoteVideoTransactionId = undefined;
							updateState(record, record.state, { isVideo: true });
							ev.emit('wa-call.video-upgraded', makeSnapshot(record));
						}
					}
					break;
				}
				default:
					ev.emit('wa-call.update', { ...makeSnapshot(record), update: call });
					break;
			}
		}
	};

	ev.on('call', onCall);
	const onMediaActive = ({ callId }) => {
		const record = calls.get(callId);
		if (record && record.state !== 'ended') updateState(record, 'active', { status: 'media_active' });
	};
	ev.on('wa-call.media.active', onMediaActive);

	const onCallReceipt = receipt => {
		const callId = receipt?.callId;
		if (!callId) return;
		const record = calls.get(callId);
		if (!record) {
			pendingReceipts.set(callId, receipt);
			while (pendingReceipts.size > maxHistory) pendingReceipts.delete(pendingReceipts.keys().next().value);
			return;
		}
		if (record.direction !== 'outgoing' || record.state === 'ended') return;
		const creator = record.call?.callCreator;
		if (creator && receipt.callCreator && creator !== receipt.callCreator) return;
		updateState(record, 'ringing', { status: 'offer_receipt', recipient: receipt.from });
	};

	ev.on('wa-call.receipt', onCallReceipt);

	const emitError = (error, callId) => {
		ev.emit('wa-call.error', { callId, error });
		logger?.warn?.({ callId, error }, 'Wails call operation failed');
	};

	const ensureCanStart = () => {
		if (disposed) throw new Error('Wails call manager is closed');
		if (startReserved) throw new Error('A call start is already being negotiated');
		const activeCall = [...calls.values()].find(call => call.state !== 'ended');
		if (activeCall) throw new Error(`A call is already in progress (${activeCall.callId}, ${activeCall.state})`);
	};
	const reserveStart = () => {
		ensureCanStart();
		startReserved = true;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			startReserved = false;
		};
	};

	const wrapOfferCall = async (peerJid, isVideo = false) => {
		if (!peerJid) throw new TypeError('offerCall requires a peer JID');
		const releaseStart = reserveStart();
		let preparedCallId;
		let record;
		const persistOutgoingCard = async current => {
			if (current.historyPrepared) return;
			current.historyPrepared = true;
			ev.emit('wa-call.history-prepared', { callId: current.callId, peerJid: current.displayJid || current.peerJid });
		};
		try {
			const result = await offerCall(peerJid, !!isVideo, {
				onPrepared: async ({ id, to, displayJid, callKey, deviceJids = [] }) => {
					preparedCallId = id;
					try {
						await onCallPrepared?.({ callId: id, peerJid: to || peerJid, displayJid, callKey, deviceJids, isVideo: !!isVideo, isGroup: false });
					} catch (error) {
						ev.emit('wa-call.media.error', { callId: id, stage: 'prepare', message: error?.message || String(error), code: error?.code });
						logger?.warn?.({ callId: id, error }, 'failed to prepare outgoing call media session');
						throw error;
					}
					record = calls.get(id) || createRecord(id, to || peerJid, 'outgoing', {
						id,
						chatId: displayJid || peerJid,
						status: 'preparing',
						isVideo: !!isVideo,
						isGroup: false,
						deviceJids
					});
					record.direction = 'outgoing';
					for (const deviceJid of deviceJids) record.expectedDeviceJids.add(deviceJid);
					record.peerJid = to || record.peerJid;
					record.displayJid = displayJid || record.displayJid || peerJid;
					record.call = { ...record.call, id, chatId: record.displayJid, status: 'preparing', isVideo: !!isVideo, isGroup: false };
					if (callKey instanceof Uint8Array && callKey.length === 32) callKeys.set(id, Buffer.from(callKey));
					emitState(record);
					await persistOutgoingCard(record);
				},
				onAck: ack => summarizeAck(ack, preparedCallId)
			});
			record = record || calls.get(result.id) || createRecord(result.id, result.to || peerJid, 'outgoing', {
				id: result.id,
				chatId: result.displayJid || peerJid,
				status: 'offer',
				callCreator: result.callCreator,
				isVideo: !!isVideo,
				isGroup: false
			});
			record.direction = 'outgoing';
			record.peerJid = result.to || record.peerJid || peerJid;
			record.displayJid = result.displayJid || record.displayJid || peerJid;
			record.call = { ...record.call, id: result.id, chatId: record.displayJid, callCreator: result.callCreator, status: 'offer', isVideo: !!isVideo, isGroup: false };
			if (record.state === 'initiating') updateState(record, 'offered', { status: 'offer' });
			await persistOutgoingCard(record);
			const pendingReceipt = pendingReceipts.get(result.id);
			if (pendingReceipt) {
				pendingReceipts.delete(result.id);
				onCallReceipt(pendingReceipt);
			}
			return result;
		} catch (error) {
			if (record && record.state !== 'ended') finish(record, { status: 'send_failed' }, 'failed');
			emitError(error, preparedCallId);
			throw error;
		} finally {
			releaseStart();
		}
	};

	const wrapGroupOfferCall = async (groupJid, participants, isVideo = false) => {
		if (!groupJid || !Array.isArray(participants)) {
			throw new TypeError('Group calls require groupJid and participants');
		}
		const releaseStart = reserveStart();
		let resultCallId;
		try {
			const result = await offerGroupCall(groupJid, participants, !!isVideo, {
				onPrepared: async ({ id, to, groupJid: preparedGroupJid, callKey, deviceJids = [] }) => {
					resultCallId = id;
					try {
						await onCallPrepared?.({ callId: id, peerJid: to || `${id}@call`, displayJid: preparedGroupJid || groupJid, callKey, deviceJids, isVideo: !!isVideo, isGroup: true, participants });
					} catch (error) {
						ev.emit('wa-call.media.error', { callId: id, stage: 'prepare', message: error?.message || String(error), code: error?.code });
						logger?.warn?.({ callId: id, error }, 'failed to prepare outgoing group-call media session');
						throw error;
					}
				},
				onAck: ack => summarizeAck(ack, resultCallId)
			});
			const record = createRecord(result.id, result.to, 'outgoing', {
				id: result.id,
				chatId: result.groupJid,
				groupJid: result.groupJid,
				callCreator: result.callCreator,
				participants: result.participants,
				deviceJids: result.participants?.flatMap(participant => participant.devices || []) || [],
				status: 'offer',
				isVideo: !!isVideo,
				isGroup: true
			});
			updateState(record, 'offered');
			try {
				await onOutgoingCall?.({ ...makeSnapshot(record), callId: result.id, groupJid: result.groupJid, peerJid: result.to, participants: result.participants, isGroup: true, isVideo: !!isVideo });
				ev.emit('wa-call.history-created', { callId: result.id, peerJid: record.displayJid || record.peerJid, isGroup: true });
			} catch (error) {
				ev.emit('wa-call.history-error', { callId: result.id, phase: 'create', message: error?.message || String(error) });
				logger?.warn?.({ callId: result.id, error }, 'failed to create local outgoing group-call history');
			}
			const pendingReceipt = pendingReceipts.get(result.id);
			if (pendingReceipt) {
				pendingReceipts.delete(result.id);
				onCallReceipt(pendingReceipt);
			}
			return result;
		} catch (error) {
			emitError(error, resultCallId);
			throw error;
		} finally {
			releaseStart();
		}
	};

	const startCall = async (peerOrOptions, isVideo = false) => {
		const options = typeof peerOrOptions === 'string' ? { peerJid: peerOrOptions, isVideo } : peerOrOptions || {};
		if (options.groupJid) {
			return (await wrapGroupOfferCall(options.groupJid, options.participants, !!options.isVideo)).id;
		}
		if (typeof options.peerJid === 'string' && options.peerJid.endsWith('@g.us')) {
			throw new TypeError('Group calls require { groupJid, participants }');
		}
		if (!options.peerJid) throw new TypeError('startCall requires peerJid or groupJid');
		const result = await wrapOfferCall(options.peerJid, !!options.isVideo);
		return result.id;
	};

	const getCall = callId => {
		const record = calls.get(callId);
		return record ? makeSnapshot(record) : null;
	};

	const getCalls = () => [...calls.values()].map(makeSnapshot);

	const resolvePeer = (callId, callFrom) => {
		const record = calls.get(callId);
		const isGroup = !!record?.isGroup;
		const peerJid = isGroup ? `${callId}@call` : callFrom || record?.mediaPeerJid || record?.peerJid;
		const callCreator = record?.call?.callCreator || (isGroup ? undefined : peerJid);
		if (!peerJid) throw new Error(`No peer JID is known for call ${callId}`);
		if (isGroup && !callCreator) throw new Error(`No call creator is known for group call ${callId}`);
		return { record, peerJid, callCreator };
	};

	const accept = async (callId, callFrom) => {
		const { record, peerJid, callCreator } = resolvePeer(callId, callFrom);
		try {
			await acceptCall(callId, peerJid, callCreator, !!record?.isVideo, !!record?.isGroup);
			if (record) updateState(record, 'connecting');
		} catch (error) {
			emitError(error, callId);
			throw error;
		}
	};

	const reject = async (callId, callFrom) => {
		const { record, peerJid, callCreator } = resolvePeer(callId, callFrom);
		try {
			await rejectCall(callId, peerJid, callCreator);
			if (record) finish(record, null, 'rejected');
		} catch (error) {
			emitError(error, callId);
			throw error;
		}
	};

	const end = async (callId, callFrom) => {
		const { record, peerJid, callCreator } = resolvePeer(callId, callFrom);
		try {
			await terminateCall(callId, peerJid, callCreator);
			if (record) finish(record, null, 'local_terminated');
		} catch (error) {
			emitError(error, callId);
			throw error;
		}
	};

	const resolveVideoCall = callId => {
		const record = calls.get(callId);
		if (!record || record.state === 'ended') throw new Error(`No active call exists for ${callId}`);
		if (typeof sendVideoState !== 'function') throw new Error('Video signaling is unavailable');
		const peerJid = record.isGroup ? `${callId}@call` : record.call?.to || record.call?.chatId || record.call?.from || record.peerJid;
		const callCreator = record.call?.callCreator || (record.isGroup ? undefined : record.peerJid);
		if (!peerJid || !callCreator) throw new Error(`Video signaling identity is incomplete for ${callId}`);
		return { record, peerJid, callCreator };
	};

	const sendVideoStateForCall = async (callId, state, transactionId = ++videoTransactionId) => {
		const { record, peerJid, callCreator } = resolveVideoCall(callId);
		await sendVideoState({ callId, peerJid, callCreator, state, transactionId });
		ev.emit('wa-call.video-state-sent', { ...makeSnapshot(record), videoState: state, transactionId });
		return transactionId;
	};

	const requestVideoUpgrade = async callId => {
		const { record } = resolveVideoCall(callId);
		if (record.isVideo) return 'already_video';
		if (pendingVideoUpgrades.has(callId)) throw new Error(`A video upgrade is already pending for ${callId}`);
		const transactionId = ++videoTransactionId;
		let resolveOutcome;
		const outcomePromise = new Promise(resolve => { resolveOutcome = resolve; });
		const timer = setTimeout(() => {
			if (!pendingVideoUpgrades.has(callId)) return;
			pendingVideoUpgrades.delete(callId);
			void sendVideoStateForCall(callId, VIDEO_STATES.upgradeCancelByTimeout, transactionId).catch(error => emitError(error, callId));
			ev.emit('wa-call.video-upgrade-timeout', { ...makeSnapshot(record), transactionId });
			resolveOutcome('timeout');
		}, VIDEO_UPGRADE_TIMEOUT_MS);
		pendingVideoUpgrades.set(callId, { transactionId, timer, resolve: resolveOutcome });
		try {
			await sendVideoStateForCall(callId, record.isGroup ? VIDEO_STATES.upgradeRequest : VIDEO_STATES.upgradeRequestV2, transactionId);
		} catch (error) {
			clearTimeout(timer);
			pendingVideoUpgrades.delete(callId);
			throw error;
		}
		return outcomePromise;
	};

	const acceptVideoUpgrade = async callId => {
		const record = calls.get(callId);
		const transactionId = await sendVideoStateForCall(callId, VIDEO_STATES.upgradeAccept, record?.remoteVideoTransactionId);
		if (record) {
			record.isVideo = true;
			record.remoteVideoTransactionId = undefined;
			updateState(record, record.state, { isVideo: true });
		}
		ev.emit('wa-call.video-upgrade-accepted', { callId, transactionId });
		return transactionId;
	};

	const rejectVideoUpgrade = async callId => {
		const record = calls.get(callId);
		const transactionId = await sendVideoStateForCall(callId, VIDEO_STATES.upgradeReject, record?.remoteVideoTransactionId);
		if (record) record.remoteVideoTransactionId = undefined;
		ev.emit('wa-call.video-upgrade-rejected', { callId, transactionId });
		return transactionId;
	};

	const cancelVideoUpgrade = async callId => {
		const pending = pendingVideoUpgrades.get(callId);
		const transactionId = await sendVideoStateForCall(callId, VIDEO_STATES.upgradeCancel, pending?.transactionId);
		if (pending) {
			clearTimeout(pending.timer);
			pendingVideoUpgrades.delete(callId);
			pending.resolve('cancelled');
		}
		return transactionId;
	};

	const setVideoEnabled = async (callId, enabled) => {
		const transactionId = await sendVideoStateForCall(callId, enabled ? VIDEO_STATES.enabled : VIDEO_STATES.disabled);
		const record = calls.get(callId);
		if (record) {
			record.videoEnabled = !!enabled;
			if (enabled) record.isVideo = true;
		}
		ev.emit('wa-call.video-enabled', { callId, enabled: !!enabled, transactionId, call: record ? makeSnapshot(record) : undefined });
		return transactionId;
	};

	const summarizeAck = (ack, callId) => {
		if (!ack || typeof ack !== 'object') return;
		const countRelays = node => {
			if (!node || !Array.isArray(node.content)) return 0;
			return node.content.reduce((count, child) => count + (child?.tag === 'relay' ? 1 : 0) + countRelays(child), 0);
		};
		ev.emit('wa-call.ack', {
			callId,
			id: ack.attrs?.id,
			class: ack.attrs?.class,
			type: ack.attrs?.type,
			error: ack.attrs?.error,
			relayCount: countRelays(ack)
		});
	};

	const destroyCall = () => {
		if (disposed) return;
		disposed = true;
		ev.off('call', onCall);
		ev.off('wa-call.media.active', onMediaActive);
		ev.off('wa-call.receipt', onCallReceipt);
		for (const record of calls.values()) {
			if (record.state !== 'ended') finish(record, null, 'connection_closed');
		}
		callKeys.clear();
		pendingReceipts.clear();
		for (const pending of pendingVideoUpgrades.values()) {
			clearTimeout(pending.timer);
			pending.resolve('connection_closed');
		}
		pendingVideoUpgrades.clear();
	};

	return {
		destroyAllCalls: destroyCall,
		startCall,
		acceptCall: accept,
		rejectCall: reject,
		terminateCall: end,
		endCall: end,
		getCall,
		getCalls,
		requestVideoUpgrade,
		acceptVideoUpgrade,
		rejectVideoUpgrade,
		cancelVideoUpgrade,
		setVideoEnabled
	};
};
