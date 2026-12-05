import Boom from '@hapi/boom';
import qrcode from 'qrcode-terminal';
import * as nodeCrypto from 'node:crypto';
import * as nodeUrl from 'node:url';
import * as nodeUtil from 'node:util';
import * as WAProto from '../../WAProto/index.js';
import * as Defaults from '../Defaults/index.js';
import * as Types from './types.js';
import * as Utils from './utils.js';
import * as browserUtils from '../Utils/browser-utils.js';
import * as WABinary from '../WABinary/index.js';
import * as binaryinfo from '../WAM/BinaryInfo.js';
import { encodeWAM } from '../WAM/encode.js';
import * as WAUSync from '../WAUSync/index.js';
import * as Client from './Client/index.js';
import * as mex from './mex.js';
import { createErrorReporter } from '../Utils/error-reporter.js';
export { makeSocket };

const makeSocket = config => {
	const {
		waWebSocketUrl,
		connectTimeoutMs: configuredConnectTimeoutMs,
		logger,
		keepAliveIntervalMs: configuredKeepAliveIntervalMs,
		browser,
		auth: authState,
		printQRInTerminal,
		defaultQueryTimeoutMs: configuredQueryTimeoutMs,
		maxPendingQueries: configuredMaxPendingQueries,
		keepAliveMissThreshold: configuredKeepAliveMissThreshold,
		transactionOpts,
		qrTimeout,
		makeSignalRepository
	} = config;
	const positiveInteger = (value, fallback) => {
		const parsed = Number(value);
		return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
	};
	const connectTimeoutMs = positiveInteger(configuredConnectTimeoutMs, Defaults.DEFAULT_CONNECTION_CONFIG.connectTimeoutMs);
	const keepAliveIntervalMs = positiveInteger(configuredKeepAliveIntervalMs, Defaults.DEFAULT_CONNECTION_CONFIG.keepAliveIntervalMs);
	const defaultQueryTimeoutMs = positiveInteger(configuredQueryTimeoutMs, Defaults.DEFAULT_CONNECTION_CONFIG.defaultQueryTimeoutMs);
	const maxPendingQueries = positiveInteger(configuredMaxPendingQueries, Defaults.DEFAULT_CONNECTION_CONFIG.maxPendingQueries);
	const keepAliveMissThreshold = positiveInteger(
		configuredKeepAliveMissThreshold,
		Defaults.DEFAULT_CONNECTION_CONFIG.keepAliveMissThreshold
	);
	const publicWAMBuffer = new binaryinfo.BinaryInfo();
	let serverTimeOffsetMs = 0;
	const uqTagId = Utils.generateMdTagPrefix();
	const generateMessageTag = () => `${uqTagId}${epoch++}`;

	const syncDisabled =
		Defaults.PROCESSABLE_HISTORY_TYPES.map(syncType => config.shouldSyncHistoryMessage({ syncType })).filter(
			x => x === false
		).length === Defaults.PROCESSABLE_HISTORY_TYPES.length;
	if (syncDisabled) {
		logger.warn(
			'⚠️ DANGER: DISABLING ALL SYNC BY shouldSyncHistoryMsg PREVENTS BAILEYS FROM ACCESSING INITIAL LID MAPPINGS, LEADING TO INSTABILIY AND SESSION ERRORS'
		);
	}
	const url = new nodeUrl.URL(waWebSocketUrl);
	if (config.mobile || url.protocol === 'tcp:') {
		throw new Boom.Boom('Mobile API is not supported anymore', { statusCode: Types.DisconnectReason.loggedOut });
	}
	if (url.protocol === 'wss:' && authState?.creds?.routingInfo) {
		url.searchParams.set('ED', authState.creds.routingInfo.toString('base64url'));
	}

	const onUnexpectedError = createErrorReporter({
		logger,
		onError: config.onError ?? config.onUnexpectedError,
		emitToConsole: config.emitErrorsToConsole === true
	});
	const ephemeralKeyPair = Utils.Curve.generateKeyPair();

	const noise = Utils.makeNoiseHandler({
		keyPair: ephemeralKeyPair,
		NOISE_HEADER: Defaults.NOISE_WA_HEADER,
		logger,
		onUnexpectedError,
		routingInfo: authState?.creds?.routingInfo
	});
	const ws = new Client.WebSocketClient(url, { ...config, connectTimeoutMs });
	const connectionStartTs = Date.now();
	const reportStartupPhase = (phase, startedAt, details = {}) => {
		const report = { phase, durationMs: Date.now() - startedAt, elapsedMs: Date.now() - connectionStartTs, ...details };
		try {
			config.onStartupPhase?.(report);
		} catch (error) {
			onUnexpectedError(error, 'startup phase observer', { phase });
		}
	};
	const sendPromise = nodeUtil.promisify(ws.send);

	const sendRawMessage = async data => {
		if (closed || !ws.isOpen) {
			throw new Boom.Boom('Connection Closed', { statusCode: Types.DisconnectReason.connectionClosed });
		}
		const bytes = noise.encodeFrame(data);
		await Utils.promiseTimeout(connectTimeoutMs, async (resolve, reject) => {
			try {
				await sendPromise.call(ws, bytes);
				resolve();
			} catch (error) {
				reject(error);
			}
		});
	};

	const pendingMessageWaiters = new Set();
	const managedSocketListeners = [];
	let closed = false;
	let endPromise;
	const listenToSocket = (event, handler) => {
		const wrapped = (...args) => {
			if (closed) return;
			try {
				const result = handler(...args);
				if (result && typeof result.then === 'function') {
					result.catch(error => {
						onUnexpectedError(error, 'asynchronous WebSocket event handler', { event });
						if (!closed) void end(error instanceof Error ? error : new Error(String(error)));
					});
				}
			} catch (error) {
				onUnexpectedError(error, 'WebSocket event handler', { event });
				if (!closed) void end(error instanceof Error ? error : new Error(String(error)));
			}
		};
		ws.on(event, wrapped);
		managedSocketListeners.push([event, wrapped]);
		return wrapped;
	};
	const cancelPendingMessageWaiters = error => {
		for (const waiter of pendingMessageWaiters) {
			waiter.cancel(error);
		}
	};
	const sendNode = frame => {
		if (logger.level === 'trace') {
			logger.trace({ xml: WABinary.binaryNodeToString(frame), msg: 'xml send' });
		}
		const buff = WABinary.encodeBinaryNode(frame);
		return sendRawMessage(buff);
	};

	const createMessageWaiter = (msgId, timeoutMs = defaultQueryTimeoutMs) => {
		let timer;
		let onRecv;
		let cancel;
		let settled = false;
		let waiter;
		let cleanup = () => {};
		const promise = new Promise((resolve, reject) => {
			const finish = (handler, value) => {
				if (settled) return;
				settled = true;
				cleanup();
				handler(value);
			};
			cleanup = () => {
				if (timer) clearTimeout(timer);
				if (onRecv) ws.off(`${Defaults.DEF_TAG_PREFIX}${msgId}`, onRecv);
				if (waiter) pendingMessageWaiters.delete(waiter);
			};
			cancel = error => finish(reject, error);
			if (closed || ws.isClosed || ws.isClosing) {
				finish(
					reject,
					new Boom.Boom('Connection Closed', { statusCode: Types.DisconnectReason.connectionClosed })
				);
				return;
			}
			if (pendingMessageWaiters.size >= maxPendingQueries) {
				finish(
					reject,
					new Boom.Boom('Maximum number of pending IQ queries reached', {
						statusCode: 429,
						data: { pending: pendingMessageWaiters.size, maximum: maxPendingQueries }
					})
				);
				return;
			}
			onRecv = data => finish(resolve, data);
			ws.on(`${Defaults.DEF_TAG_PREFIX}${msgId}`, onRecv);
			if (timeoutMs > 0) {
				timer = setTimeout(() => {
					const error = new Boom.Boom(`Timed out waiting for IQ response ${msgId}`, {
						statusCode: Types.DisconnectReason.timedOut,
						data: { msgId, timeoutMs }
					});
					logger?.warn?.({ msgId, timeoutMs }, 'timed out waiting for message');
					finish(reject, error);
				}, timeoutMs);
			}
		});
		waiter = {
			promise,
			registered: !settled,
			cancel: error => cancel?.(error || new Boom.Boom('Query Cancelled'))
		};
		if (waiter.registered) pendingMessageWaiters.add(waiter);
		return waiter;
	};

	const waitForMessage = (msgId, timeoutMs = defaultQueryTimeoutMs) =>
		createMessageWaiter(msgId, timeoutMs).promise;

	const query = async (node, timeoutMs = defaultQueryTimeoutMs) => {
		if (!node.attrs.id) {
			node.attrs.id = generateMessageTag();
		}
		const msgId = node.attrs.id;
		const waiter = createMessageWaiter(msgId, timeoutMs);
		waiter.promise.catch(() => {});
		try {
			if (!waiter.registered) return await waiter.promise;
			const sendTask = sendNode(node);
			const result = await Promise.race([sendTask.then(() => waiter.promise), waiter.promise]);
			if (result && 'tag' in result) {
				;WABinary.assertNodeErrorFree(result);
			}
			return result;
		} catch (error) {
			waiter.cancel(error);
			throw error;
		}
	};

	let initialPreKeyValidationPromise = null;
	const digestKeyBundle = async () => {
		const res = await query({
			tag: 'iq',
			attrs: { to: WABinary.S_WHATSAPP_NET, type: 'get', xmlns: 'encrypt' },
			content: [{ tag: 'digest', attrs: {} }]
		});
		const digestNode = WABinary.getBinaryNodeChild(res, 'digest');
		if (!digestNode) {
			const validation = initialPreKeyValidationPromise
				? await initialPreKeyValidationPromise
				: null;
			if (!validation?.uploadScheduled) {
				await uploadPreKeys();
			}
			throw new Error('encrypt/get digest returned no digest node');
		}
	};

	const rotateSignedPreKey = async () => {
		const newId = (creds.signedPreKey.keyId || 0) + 1;
		const skey = await Utils.signedKeyPair(creds.signedIdentityKey, newId);
		await query({
			tag: 'iq',
			attrs: { to: WABinary.S_WHATSAPP_NET, type: 'set', xmlns: 'encrypt' },
			content: [
				{
					tag: 'rotate',
					attrs: {},
					content: [Utils.xmppSignedPreKey(skey)]
				}
			]
		});

		ev.emit('creds.update', { signedPreKey: skey });
	};
	const executeUSyncQuery = async usyncQuery => {
		if (usyncQuery.protocols.length === 0) {
			throw new Boom.Boom('USyncQuery must have at least one protocol');
		}
		const validUsers = usyncQuery.users.filter(user => (typeof user.validate === 'function' ? user.validate() : true));
		if (!validUsers.length) {
			logger.warn('a usync query must have at least one valid user');
		}
		const userNodes = validUsers.map(user => {
			return {
				tag: 'user',
				attrs: {
					jid: !user.phone ? user.id : undefined,
					pn_jid: user.pnJid
				},
				content: usyncQuery.protocols.map(a => a.getUserElement(user)).filter(a => a !== null)
			};
		});
		const listNode = {
			tag: 'list',
			attrs: {},
			content: userNodes
		};
		const queryNode = {
			tag: 'query',
			attrs: {},
			content: usyncQuery.protocols.map(a => a.getQueryElement())
		};
		const iq = {
			tag: 'iq',
			attrs: {
				to: WABinary.S_WHATSAPP_NET,
				type: 'get',
				xmlns: 'usync'
			},
			content: [
				{
					tag: 'usync',
					attrs: {
						context: usyncQuery.context,
						mode: usyncQuery.mode,
						sid: generateMessageTag(),
						last: 'true',
						index: '0'
					},
					content: [queryNode, listNode]
				}
			]
		};
		await WAUSync.waitForBackoff(usyncQuery);
		const result = await query(iq);
		const parsed = usyncQuery.parseUSyncQueryResult(result);
		if (parsed?.errors) {
			for (const [protocolName, err] of Object.entries(parsed.errors)) {
				if (err?.errorBackoff) {
					;WAUSync.setProtocolBackoffMs(protocolName, err.errorBackoff * 1000);
				}
			}
		}
		return parsed;
	};
	const onWhatsApp = async (...phoneNumber) => {
		let usyncQuery = new WAUSync.USyncQuery();
		let contactEnabled = false;
		for (const jid of phoneNumber) {
			if (WABinary.isLidUser(jid)) {
				logger?.warn('LIDs are not supported with onWhatsApp');
				continue;
			} else {
				if (!contactEnabled) {
					contactEnabled = true;
					usyncQuery = usyncQuery.withContactProtocol();
				}
				const phone = `+${jid.replace('+', '').split('@')[0]?.split(':')[0]}`;
				usyncQuery.withUser(new WAUSync.USyncUser().withPhone(phone));
			}
		}
		if (usyncQuery.users.length === 0) {
			return [];
		}
		const results = await executeUSyncQuery(usyncQuery);
		if (results) {
			return results.list.filter(a => !!a.contact).map(({ contact, id }) => ({ jid: id, exists: contact }));
		}
	};
	const pnFromLIDUSync = async jids => {
		const usyncQuery = new WAUSync.USyncQuery().withLIDProtocol().withContext('background');
		for (const jid of jids) {
			if (WABinary.isLidUser(jid)) {
				logger?.warn('LID user found in LID fetch call');
				continue;
			} else {
				usyncQuery.withUser(new WAUSync.USyncUser().withId(jid));
			}
		}
		if (usyncQuery.users.length === 0) {
			return [];
		}
		const results = await executeUSyncQuery(usyncQuery);
		if (results) {
			return results.list.filter(a => !!a.lid).map(({ lid, id }) => ({ pn: id, lid: lid }));
		}
		return [];
	};
	const ev = Utils.makeEventBuffer(logger, onUnexpectedError);
	const { creds } = authState;

	const keys = Utils.addTransactionCapability(authState.keys, logger, transactionOpts);
	const signalRepository = makeSignalRepository({ creds, keys }, logger, pnFromLIDUSync);
	let lastDateRecv = connectionStartTs;
	let keepAliveQueryPending = false;
	let epoch = 1;
	let keepAliveReq;
	let qrTimer;

	const awaitNextMessage = async sendMsg => {
		if (!ws.isOpen) {
			throw new Boom.Boom('Connection Closed', {
				statusCode: Types.DisconnectReason.connectionClosed
			});
		}
		let onOpen;
		let onClose;
		let onError;
		const result = Utils.promiseTimeout(connectTimeoutMs, (resolve, reject) => {
			onOpen = resolve;
			onClose = (code, reason) =>
				reject(
					new Boom.Boom('WebSocket closed during Noise handshake', {
						statusCode: Types.DisconnectReason.connectionClosed,
						data: { code, reason: reason?.toString?.() }
					})
				);
			onError = mapWebSocketError(reject);
			ws.on('frame', onOpen);
			ws.on('close', onClose);
			ws.on('error', onError);
		})
			.catch(error => {
				if (error?.output?.statusCode === Types.DisconnectReason.timedOut) {
					throw new Boom.Boom(`Timed out waiting for the WhatsApp Noise handshake response after ${connectTimeoutMs}ms`, {
						statusCode: Types.DisconnectReason.timedOut,
						data: { stage: 'noise-handshake', timeoutMs: connectTimeoutMs }
					});
				}
				throw error;
			})
			.finally(() => {
				ws.off('frame', onOpen);
				ws.off('close', onClose);
				ws.off('error', onError);
			});
		if (sendMsg) {
			sendRawMessage(sendMsg).catch(onError);
		}
		return result;
	};

	let loginPayloadSentAt = 0;
	const validateConnection = async () => {
		let helloMsg = {
			clientHello: { ephemeral: ephemeralKeyPair.public }
		};
		helloMsg = WAProto.proto.HandshakeMessage.fromObject(helloMsg);
		logger.info({ browser, helloMsg }, 'connected to WA');
		const init = WAProto.proto.HandshakeMessage.encode(helloMsg).finish();
		const result = await awaitNextMessage(init);
		const handshake = WAProto.proto.HandshakeMessage.decode(result);
		logger.trace({ handshake }, 'handshake recv from WA');
		const { keyEnc, serverStaticPub } = noise.processHandshake(handshake, creds.noiseKey);
		let node;
		if (!creds.me) {
			node = Utils.generateRegistrationNode(creds, config);
			logger.info({ node }, 'not logged in, attempting registration...');
		} else {
			node = Utils.generateLoginNode(creds.me.id, config, creds);
			logger.info({ node }, 'logging in...');
		}
		const payloadEnc = noise.encrypt(WAProto.proto.ClientPayload.encode(node).finish());
		loginPayloadSentAt = Date.now();
		await sendRawMessage(
			WAProto.proto.HandshakeMessage.encode({
				clientFinish: {
					static: keyEnc,
					payload: payloadEnc
				}
			}).finish()
		);
		await noise.finishInit();
		if (serverStaticPub && !creds.serverStaticPub) {
			ev.emit('creds.update', { serverStaticPub });
		}
		startKeepAliveRequest();
	};
	const getAvailablePreKeysOnServer = async () => {
		const startedAt = Date.now();
		const result = await query({
			tag: 'iq',
			attrs: {
				id: generateMessageTag(),
				xmlns: 'encrypt',
				type: 'get',
				to: WABinary.S_WHATSAPP_NET
			},
			content: [{ tag: 'count', attrs: {} }]
		});
		const countChild = WABinary.getBinaryNodeChild(result, 'count');
		const count = +countChild.attrs.value;
		reportStartupPhase('pre-key-server-count', startedAt, { serverCount: count });
		return count;
	};

	let uploadPreKeysPromise = null;
	let lastUploadTime = 0;

	const uploadPreKeys = async (count = Defaults.MIN_PREKEY_COUNT, retryCount = 0) => {
		if (uploadPreKeysPromise) {
			logger.debug('Pre-key upload already in progress, reusing its promise');
			return uploadPreKeysPromise;
		}
		if (retryCount === 0 && creds.nextPreKeyId === creds.firstUnuploadedPreKeyId) {
			const timeSinceLastUpload = Date.now() - lastUploadTime;
			if (timeSinceLastUpload < Defaults.MIN_UPLOAD_INTERVAL) {
				logger.debug({ timeSinceLastUpload }, 'Skipping pre-key upload because the minimum interval has not elapsed');
				return;
			}
		}
		const uploadPromise = (async () => {
			const generationStartedAt = Date.now();
			const pendingUpload = await keys.transaction(async () => {
				logger.debug({ requestedCount: count }, 'generating pre-keys with requested count');
				return Utils.getNextPreKeysNode({ creds, keys }, count, reportStartupPhase);
			}, creds?.me?.id || 'upload-pre-keys');
			reportStartupPhase('pre-key-generation-and-store', generationStartedAt, { requestedCount: count });
			ev.emit('creds.update', pendingUpload.update);

			const runUpload = async currentRetry => {
				if (closed || !ws.isOpen) {
					throw new Boom.Boom('Connection closed before pre-key upload', {
						statusCode: Types.DisconnectReason.connectionClosed
					});
				}
				logger.info({ count, retryCount: currentRetry }, 'uploading pre-keys');
				const uploadStartedAt = Date.now();
				try {
					const result = await query(pendingUpload.node);
					if (!result) {
						throw new Boom.Boom('Pre-key upload returned no server response', {
							statusCode: Types.DisconnectReason.timedOut
						});
					}
					ev.emit('creds.update', {
						firstUnuploadedPreKeyId: Math.max(creds.firstUnuploadedPreKeyId, pendingUpload.firstUnuploadedPreKeyId)
					});
					logger.info({ count }, 'uploaded pre-keys successfully');
					lastUploadTime = Date.now();
					reportStartupPhase('pre-key-upload-network', uploadStartedAt, { uploadedCount: count, retryCount: currentRetry });
					return result;
				} catch (uploadError) {
					reportStartupPhase('pre-key-upload-network-failed', uploadStartedAt, { retryCount: currentRetry });
					logger.error({ uploadError: uploadError.toString(), count, retryCount: currentRetry }, 'Failed to upload pre-keys to server');
					if (currentRetry < 3 && !closed && ws.isOpen) {
						const backoffDelay = Math.min(1000 * 2 ** currentRetry, 10000);
						logger.info({ backoffDelay }, 'Retrying pre-key upload');
						await new Promise(resolve => setTimeout(resolve, backoffDelay));
						return runUpload(currentRetry + 1);
					}
					throw uploadError;
				}
			};

			return runUpload(retryCount);
		})();
		uploadPreKeysPromise = uploadPromise;
		try {
			return await uploadPromise;
		} finally {
			if (uploadPreKeysPromise === uploadPromise) uploadPreKeysPromise = null;
		}
	};

	const uploadPreKeysToServerIfRequired = async () => {
		try {
			const checksStartedAt = Date.now();
			const preKeyCount = await getAvailablePreKeysOnServer();
			const count = preKeyCount === 0 ? Defaults.INITIAL_PREKEY_COUNT : Defaults.MIN_PREKEY_COUNT;
			logger.info(`${preKeyCount} pre-keys found on server`);
			const lowServerCount = preKeyCount < count;
			const hasPendingPreKeys = creds.nextPreKeyId > creds.firstUnuploadedPreKeyId;
			const shouldUpload = lowServerCount || hasPendingPreKeys;
			reportStartupPhase('pre-key-checks', checksStartedAt, {
				serverCount: preKeyCount,
				minimumServerCount: count,
				mintedPreKeyCount: Math.max(0, creds.nextPreKeyId - 1),
				hasPendingPreKeys,
				lowServerCount,
				shouldUpload
			});
			if (shouldUpload) {
				const reasons = [];
				if (lowServerCount) reasons.push(`server count below target (${preKeyCount} < ${count})`);
				if (hasPendingPreKeys) reasons.push('unuploaded pre-keys are pending');
				logger.info(`Uploading PreKeys due to: ${reasons.join(', ')}`);
				await uploadPreKeys(count);
				return { uploadScheduled: true };
			} else {
				logger.info(`PreKey validation passed - Server: ${preKeyCount}, minimum: ${count}`);
				return { uploadScheduled: false };
			}
		} catch (error) {
			onUnexpectedError(error, 'checking/uploading PreKeys during initialization');
			return { uploadScheduled: false, error };
		}
	};
	const onMessageReceived = async data => {
		if (closed) return;
		try {
			await noise.decodeFrame(data, frame => {

				lastDateRecv = Date.now();
				if (!(frame instanceof Uint8Array)) trackOfflineStanza(frame);
				let anyTriggered = false;
				anyTriggered = ws.emit('frame', frame);

				if (!(frame instanceof Uint8Array)) {
					const msgId = frame.attrs.id;
					if (logger.level === 'trace') {
						logger.trace({ xml: WABinary.binaryNodeToString(frame), msg: 'recv xml' });
					}

					anyTriggered = ws.emit(`${Defaults.DEF_TAG_PREFIX}${msgId}`, frame) || anyTriggered;

					const l0 = frame.tag;
					const l1 = frame.attrs || {};
					const l2 = Array.isArray(frame.content) ? frame.content[0]?.tag : '';
					for (const key of Object.keys(l1)) {
						anyTriggered =
							ws.emit(`${Defaults.DEF_CALLBACK_PREFIX}${l0},${key}:${l1[key]},${l2}`, frame) || anyTriggered;
						anyTriggered = ws.emit(`${Defaults.DEF_CALLBACK_PREFIX}${l0},${key}:${l1[key]}`, frame) || anyTriggered;
						anyTriggered = ws.emit(`${Defaults.DEF_CALLBACK_PREFIX}${l0},${key}`, frame) || anyTriggered;
					}
					anyTriggered = ws.emit(`${Defaults.DEF_CALLBACK_PREFIX}${l0},,${l2}`, frame) || anyTriggered;
					anyTriggered = ws.emit(`${Defaults.DEF_CALLBACK_PREFIX}${l0}`, frame) || anyTriggered;
					if (!anyTriggered && logger.level === 'debug') {
						logger.debug({ unhandled: true, msgId, fromMe: false, frame }, 'communication recv');
					}
				}
			});
		} catch (error) {
			onUnexpectedError(error, 'decoding WebSocket frame');
			void end(error instanceof Error ? error : new Error(String(error)));
		}
	};
	const end = error => {
		if (endPromise) return endPromise;
		closed = true;
		stopOfflineResume();
		const disconnectError = error || new Boom.Boom('Connection Closed', {
			statusCode: Types.DisconnectReason.connectionClosed
		});
		endPromise = (async () => {
			logger.info({ trace: error?.stack }, error ? 'connection errored' : 'connection closed');
			clearInterval(keepAliveReq);
			clearInterval(wamFlushInterval);
			clearTimeout(qrTimer);
			keepAliveQueryPending = false;
			cancelPendingMessageWaiters(disconnectError);
			for (const [event, listener] of managedSocketListeners) {
				ws.off(event, listener);
			}
			managedSocketListeners.length = 0;
			if (!ws.isClosed) {
				try {
					await ws.close();
				} catch (closeError) {
					logger.warn({ closeError }, 'WebSocket close failed during teardown');
				}
			}
			try {
				ev.emit('connection.update', {
					connection: 'close',
					lastDisconnect: {
						error,
						date: new Date()
					}
				});
			} catch (listenerError) {
				logger.error({ listenerError }, 'connection.update close listener failed');
			} finally {
				ev.removeAllListeners('connection.update');
			}
		})();
		return endPromise;
	};

	const waitForSocketOpen = async (timeoutMs = connectTimeoutMs) => {
		if (ws.isOpen) return;
		if (closed || ws.isClosed || ws.isClosing) {
			throw new Boom.Boom('Connection Closed', { statusCode: Types.DisconnectReason.connectionClosed });
		}
		let onOpen;
		let onClose;
		let onError;
		try {
			await Utils.promiseTimeout(timeoutMs, (resolve, reject) => {
				onOpen = () => resolve(undefined);
				onClose = (code, reason) =>
					reject(
						new Boom.Boom('WebSocket closed before opening', {
							statusCode: Types.DisconnectReason.connectionClosed,
							data: { code, reason: reason?.toString?.() }
						})
					);
				onError = error => reject(new Boom.Boom(`WebSocket Error (${error?.message})`, {
						statusCode: Utils.getCodeFromWSError(error),
						data: error
					}));
				ws.on('open', onOpen);
				ws.on('close', onClose);
				ws.on('error', onError);
			});
		} catch (error) {
			if (error?.output?.statusCode === Types.DisconnectReason.timedOut) {
				throw new Boom.Boom(`Timed out waiting for WebSocket to open after ${timeoutMs}ms`, {
					statusCode: Types.DisconnectReason.timedOut,
					data: { stage: 'websocket-open', timeoutMs }
				});
			}
			throw error;
		} finally {
			if (onOpen) ws.off('open', onOpen);
			if (onClose) ws.off('close', onClose);
			if (onError) ws.off('error', onError);
		}
	};

	let keepAliveMisses = 0;
	const startKeepAliveRequest = () => {
		if (keepAliveReq || closed) return;
		keepAliveReq = setInterval(() => {
			if (closed) return;
			const diff = Date.now() - lastDateRecv;
			const keepAliveTimeoutMs = Math.max(keepAliveIntervalMs + 5000, 15000);
			const connectionLostTimeoutMs = keepAliveIntervalMs * 2 + 5000;
			if (diff > connectionLostTimeoutMs) {
				void end(
					new Boom.Boom(`Connection was lost: no incoming WebSocket frame for ${diff}ms`, {
						statusCode: Types.DisconnectReason.connectionLost,
						data: { lastFrameAt: lastDateRecv, timeoutMs: connectionLostTimeoutMs }
					})
				);
				return;
			}
			if (!ws.isOpen || keepAliveQueryPending) return;
			keepAliveQueryPending = true;
			query(
				{
					tag: 'iq',
					attrs: {
						id: generateMessageTag(),
						to: WABinary.S_WHATSAPP_NET,
						type: 'get',
						xmlns: 'w:p'
					}
				},
				keepAliveTimeoutMs
			).then(() => {
				keepAliveMisses = 0;
			}).catch(error => {
				if (closed) return;
				if (error?.output?.statusCode === 429) {
					logger.warn({ pending: pendingMessageWaiters.size, maximum: maxPendingQueries }, 'keep alive skipped because the IQ queue is saturated');
				} else if (error?.output?.statusCode === Types.DisconnectReason.timedOut) {
					keepAliveMisses++;
					logger.warn({ timeoutMs: keepAliveTimeoutMs, misses: keepAliveMisses }, 'keep alive response timed out');
					if (keepAliveMisses >= keepAliveMissThreshold) {
						void end(new Boom.Boom(`KeepAlive failed ${keepAliveMisses} consecutive times`, {
							statusCode: Types.DisconnectReason.timedOut,
							data: { misses: keepAliveMisses, timeoutMs: keepAliveTimeoutMs }
						}));
					}
				} else {
					keepAliveMisses = 0;
					logger.warn({ trace: error?.stack, statusCode: error?.output?.statusCode }, 'keep alive IQ was rejected while the socket remained active');
				}
			}).finally(() => {
				keepAliveQueryPending = false;
			});
		}, keepAliveIntervalMs);
	};

	const sendPassiveIq = tag =>
		query({
			tag: 'iq',
			attrs: {
				to: WABinary.S_WHATSAPP_NET,
				xmlns: 'passive',
				type: 'set'
			},
			content: [{ tag, attrs: {} }]
		});

	const logout = async msg => {
		const jid = authState.creds.me?.id;
		if (jid) {
			await sendNode({
				tag: 'iq',
				attrs: {
					to: WABinary.S_WHATSAPP_NET,
					type: 'set',
					id: generateMessageTag(),
					xmlns: 'md'
				},
				content: [
					{
						tag: 'remove-companion-device',
						attrs: {
							jid,
							reason: 'user_initiated'
						}
					}
				]
			});
		}
		void end(new Boom.Boom(msg || 'Intentional Logout', { statusCode: Types.DisconnectReason.loggedOut }));
	};
	const requestPairingCode = async (phoneNumber, customPairingCode) => {
		const pairingCode = customPairingCode ?? Utils.bytesToCrockford(nodeCrypto.randomBytes(5));
		if (customPairingCode && customPairingCode.length !== 8) {
			throw new Error('Custom pairing code must be exactly 8 chars');
		}
		const meId = WABinary.jidEncode(phoneNumber, 's.whatsapp.net');

		const result = await query({
			tag: 'iq',
			attrs: {
				to: WABinary.S_WHATSAPP_NET,
				type: 'set',
				id: generateMessageTag(),
				xmlns: 'md'
			},
			content: [
				{
					tag: 'link_code_companion_reg',
					attrs: {
						jid: meId,
						stage: 'companion_hello',
						should_show_push_notification: 'true'
					},
					content: [
						{
							tag: 'link_code_pairing_wrapped_companion_ephemeral_pub',
							attrs: {},
							content: await generatePairingKey(pairingCode)
						},
						{
							tag: 'companion_server_auth_key_pub',
							attrs: {},
							content: authState.creds.noiseKey.public
						},
						{
							tag: 'companion_platform_id',
							attrs: {},
							content: browserUtils.getPlatformId(
								config.accountUseWhatsApp === 'BUSINESS' && browser[0] === 'Android' ? 'Chrome' : browser[1]
							)
						},
						{
							tag: 'companion_platform_display',
							attrs: {},
							content: `${browser[1]} (${browser[0]})`
						},
						{
							tag: 'link_code_pairing_nonce',
							attrs: {},
							content: '0'
						}
					]
				}
			]
		});
		if (!result) {
			throw new Boom.Boom('Timed out waiting for pairing code registration response', {
				statusCode: Types.DisconnectReason.timedOut
			});
		}
		authState.creds.pairingCode = pairingCode;
		authState.creds.me = { id: meId, name: '~' };
		ev.emit('creds.update', authState.creds);
		return authState.creds.pairingCode;
	};
	async function generatePairingKey(pairingCode) {
		const salt = nodeCrypto.randomBytes(32);
		const randomIv = nodeCrypto.randomBytes(16);
		const key = await Utils.derivePairingCodeKey(pairingCode, salt);
		const ciphered = Utils.aesEncryptCTR(authState.creds.pairingEphemeralKeyPair.public, key, randomIv);
		return Buffer.concat([salt, randomIv, ciphered]);
	}
	const sendWAMBuffer = wamBuffer => {
		return query({
			tag: 'iq',
			attrs: {
				to: WABinary.S_WHATSAPP_NET,
				id: generateMessageTag(),
				xmlns: 'w:stats',
				type: 'set'
			},
			content: [
				{
					tag: 'add',
					attrs: { t: Math.round(Date.now() / 1000) + '' },
					content: wamBuffer
				}
			]
		});
	};
	let wamFlushPromise;
	const flushWAMEvents = () => {
		if (wamFlushPromise) return wamFlushPromise;
		if (closed || !publicWAMBuffer.events.length) return Promise.resolve();
		const batchEvents = publicWAMBuffer.events;
		const previousSequence = publicWAMBuffer.sequence;
		let encoded;
		try {
			encoded = encodeWAM({ ...publicWAMBuffer, events: batchEvents });
		} catch (error) {
			onUnexpectedError(error, 'encoding WAM telemetry');
			return Promise.resolve();
		}
		publicWAMBuffer.events = [];
		publicWAMBuffer.sequence = (previousSequence + 1) & 0xffff;
		const task = (async () => {
			try {
				await sendWAMBuffer(encoded);
			} catch (error) {
				publicWAMBuffer.events = batchEvents.concat(publicWAMBuffer.events);
				publicWAMBuffer.sequence = previousSequence;
				onUnexpectedError(error, 'flushing WAM telemetry; events restored for retry');
			}
		})();
		const tracked = task.finally(() => {
			if (wamFlushPromise === tracked) wamFlushPromise = null;
		});
		wamFlushPromise = tracked;
		return tracked;
	};

	const wsOpenTs = { value: connectionStartTs };
	const onWebSocketOpen = async () => {
		wsOpenTs.value = Date.now();
		reportStartupPhase('websocket-open', connectionStartTs, { webSocketConnectDurationMs: wsOpenTs.value - connectionStartTs });
		publicWAMBuffer.events.push({
			WebcSocketConnect: {
				props: {
					webcSocketConnectDuration: wsOpenTs.value - connectionStartTs,
					webcSocketConnectReason: 0
				},
				globals: {}
			}
		});
		const validationStartedAt = Date.now();
		try {
			await validateConnection();
			reportStartupPhase('connection-validation', validationStartedAt);
		} catch (err) {
			onUnexpectedError(err, 'validating connection');
			void end(err);
		}
	};
	const onWebSocketError = mapWebSocketError(end);
	const onWebSocketClose = (code, reason) => {
		const closeReason = reason?.toString?.() || '';
		const clean = code === 1000;
		const message = clean
			? `WebSocket closed normally (${code})${closeReason ? `: ${closeReason}` : ''}`
			: `Connection was lost: WebSocket closed (${code})${closeReason ? `: ${closeReason}` : ''}`;
		void end(new Boom.Boom(message, {
			statusCode: clean ? Types.DisconnectReason.connectionClosed : Types.DisconnectReason.connectionLost,
			data: { webSocketCode: code, webSocketReason: closeReason, clean }
		}));
	};
	listenToSocket('message', onMessageReceived);
	listenToSocket('open', onWebSocketOpen);
	const onWebSocketActivity = () => {
		lastDateRecv = Date.now();
	};
	listenToSocket('ping', onWebSocketActivity);
	listenToSocket('pong', onWebSocketActivity);
	const wamFlushInterval = setInterval(() => {
		void flushWAMEvents();
	}, 30_000);
	listenToSocket('error', onWebSocketError);
	listenToSocket('close', onWebSocketClose);
	listenToSocket(
		'CB:xmlstreamend',
		() =>
			void end(
				new Boom.Boom('Connection Terminated by Server', { statusCode: Types.DisconnectReason.connectionClosed })
			)
	);

	listenToSocket('CB:iq,type:set,pair-device', async stanza => {
		clearTimeout(qrTimer);
		qrTimer = undefined;
		const iq = {
			tag: 'iq',
			attrs: {
				to: WABinary.S_WHATSAPP_NET,
				type: 'result',
				id: stanza.attrs.id
			}
		};
		await sendNode(iq);
		const pairDeviceNode = WABinary.getBinaryNodeChild(stanza, 'pair-device');
		const refNodes = WABinary.getBinaryNodeChildren(pairDeviceNode, 'ref');
		const noiseKeyB64 = Buffer.from(creds.noiseKey.public).toString('base64');
		const identityKeyB64 = Buffer.from(creds.signedIdentityKey.public).toString('base64');
		const advB64 = creds.advSecretKey;
		let qrMs = qrTimeout || 60000;
		const genPairQR = () => {
			if (!ws.isOpen) {
				return;
			}
			const refNode = refNodes.shift();
			if (!refNode) {
				void end(new Boom.Boom('QR refs attempts ended', { statusCode: Types.DisconnectReason.timedOut }));
				return;
			}
			const ref = refNode.content.toString('utf8');
			const qrParts = [ref, noiseKeyB64, identityKeyB64, advB64];
			if (config.accountUseWhatsApp === 'BUSINESS' && browser[0] === 'Android') {
				qrParts.push(browserUtils.getPlatformId('Chrome'));
			}
			const qr = qrParts.join(',');
			if (printQRInTerminal) {
			  qrcode.generate(qr, { small: true });
			};
			ev.emit('connection.update', { qr, qrMs });
			if (closed || !ws.isOpen) return;
			qrTimer = setTimeout(genPairQR, qrMs);
			qrMs = qrTimeout || 20000;
		};
		genPairQR();
	});

	listenToSocket('CB:iq,,pair-success', async stanza => {
		logger.debug('pair success recv');
		try {
			updateServerTimeOffset(stanza);
			const { reply, creds: updatedCreds } = Utils.configureSuccessfulPairing(stanza, creds);
			logger.info(
				{ me: updatedCreds.me, platform: updatedCreds.platform },
				'pairing configured successfully, expect to restart the connection...'
			);
			ev.emit('creds.update', updatedCreds);

			if (typeof config.onPairingCredentials === 'function') {
				await config.onPairingCredentials();
			}

			ev.emit('connection.update', { isNewLogin: true, qr: undefined });
			await sendNode(reply);
			logger.debug('pair-device-sign acknowledged; sending unified_session');
			void sendUnifiedSession();
		} catch (error) {
			onUnexpectedError(error, 'pairing');
			void end(error);
		}
	});

	let handlingConnectionSuccess = false;
	let connectionOpened = false;
	listenToSocket('CB:success', async node => {
		if (closed || connectionOpened || handlingConnectionSuccess) return;
		handlingConnectionSuccess = true;
		if (loginPayloadSentAt) {
			reportStartupPhase('login-success-response', loginPayloadSentAt);
			loginPayloadSentAt = 0;
		}
		try {
			try {
				updateServerTimeOffset(node);
				const preKeyPhaseStartedAt = Date.now();
				initialPreKeyValidationPromise = uploadPreKeysToServerIfRequired();
				const startupChecks = [(async () => {
					try {
						await initialPreKeyValidationPromise;
					} finally {
						reportStartupPhase('pre-key-validation', preKeyPhaseStartedAt);
					}
				})()];
				if (!config.masqueradeAsPrimary) {
					startupChecks.push((async () => {
						const startedAt = Date.now();
						try {
							await sendPassiveIq('active');
						} catch (error) {
							onUnexpectedError(error, 'sending initial passive IQ');
						} finally {
							reportStartupPhase('passive-iq', startedAt);
						}
					})());
				}
				startupChecks.push((async () => {
					const startedAt = Date.now();
					try {
						await digestKeyBundle();
					} catch (error) {
						onUnexpectedError(error, 'validating key-bundle digest after login');
					} finally {
						reportStartupPhase('key-bundle-digest', startedAt);
					}
				})());
				try {
					await Promise.all(startupChecks);
				} finally {
					initialPreKeyValidationPromise = null;
				}
			} catch (err) {
				onUnexpectedError(err, 'preparing connection after login');
			}
			if (closed) return;
			connectionOpened = true;
			logger.info('opened connection to WA');
			clearTimeout(qrTimer);

			publicWAMBuffer.events.push({
				Login: {
					props: { loginResult: 1, loginT: Date.now() - connectionStartTs, connectionOrigin: 1, passive: false },
					globals: {}
				}
			});
			void flushWAMEvents();
			ev.emit('creds.update', { me: { ...authState.creds.me, lid: node.attrs.lid } });
			if (config.syncFullHistory && authState.creds.initialFullSyncDone !== true) {
				logger.debug('initial full history sync completed, persisting one-time flag');
				ev.emit('creds.update', { initialFullSyncDone: true });
			}
			ev.emit('connection.update', { connection: 'open' });
			reportStartupPhase('connection-open', connectionStartTs);
			void sendUnifiedSession();
			if (node.attrs.lid && authState.creds.me?.id) {
				const myLID = node.attrs.lid;
				process.nextTick(async () => {
					try {
						const myPN = authState.creds.me.id;

						await signalRepository.lidMapping.storeLIDPNMappings([{ lid: myLID, pn: myPN }]);

						const { user, device } = WABinary.jidDecode(myPN);
						await authState.keys.set({
							'device-list': {
								[user]: [device?.toString() || '0']
							}
						});

						await signalRepository.migrateSession(myPN, myLID);
						logger.info({ myPN, myLID }, 'Own LID session created successfully');
					} catch (error) {
						logger.error({ error, lid: myLID }, 'Failed to create own LID session');
					}
				});
			}
		} finally {
			handlingConnectionSuccess = false;
		}
	});
	listenToSocket('CB:stream:error', node => {
		const [reasonNode] = WABinary.getAllBinaryNodeChildren(node);
		logger.error({ reasonNode, fullErrorNode: node }, 'stream errored out');
		const { reason, statusCode } = Utils.getErrorCodeFromStreamError(node);
		void end(new Boom.Boom(`Stream Errored (${reason})`, { statusCode, data: reasonNode || node }));
	});

	listenToSocket('CB:failure', node => {
		const reason = +(node.attrs.reason || 500);
		void end(new Boom.Boom('Connection Failure', { statusCode: reason, data: node.attrs }));
	});
	listenToSocket('CB:ib,,downgrade_webclient', () => {
		void end(
			new Boom.Boom('Multi-device beta not joined', { statusCode: Types.DisconnectReason.multideviceMismatch })
		);
	});
	listenToSocket('CB:ib,,dirty', node => {
		const dirtyNode = WABinary.getBinaryNodeChild(node, 'dirty');
		const dirtyType = dirtyNode?.attrs?.type;
		const dirtyTs = dirtyNode?.attrs?.timestamp ? +dirtyNode.attrs.timestamp : undefined;

		logger.debug({ dirtyType, dirtyTs }, 'received dirty flag');
		ev.emit('account.dirty', { type: dirtyType, timestamp: dirtyTs });
	});
	listenToSocket('CB:ib,,offline_preview', () => {
		startOfflineResume();
	});
	listenToSocket('CB:ib,,thread_metadata', node => {
		const tmNode = WABinary.getBinaryNodeChild(node, 'thread_metadata');
		const items = WABinary.getBinaryNodeChildren(tmNode, 'item');
		if (items.length) {
			ev.emit(
				'thread-metadata.update',
				items.map(item => ({
					jid: item.attrs.from,
					t: item.attrs.t ? +item.attrs.t : undefined
				}))
			);
		}
	});
	listenToSocket('CB:ib,,edge_routing', node => {
		const edgeRoutingNode = WABinary.getBinaryNodeChild(node, 'edge_routing');
		const routingInfo = WABinary.getBinaryNodeChild(edgeRoutingNode, 'routing_info');
		if (routingInfo?.content) {
			authState.creds.routingInfo = Buffer.from(routingInfo?.content);
			ev.emit('creds.update', authState.creds);
		}
	});
	let didStartBuffer = false;
	const OFFLINE_BATCH_SIZE = 100;
	const OFFLINE_BATCH_REQUEST_INTERVAL_MS = 100;
	const OFFLINE_BATCH_RETRY_INTERVAL_MS = 10000;
	let offlineResumeState;
	const clearOfflineResumeTimers = resume => {
		if (resume.batchTimer) {
			clearTimeout(resume.batchTimer);
			resume.batchTimer = undefined;
		}
		if (resume.retryTimer) {
			clearInterval(resume.retryTimer);
			resume.retryTimer = undefined;
		}
	};
	const buildOfflineResumeMetrics = (resume, status, serverCount) => ({
		status,
		durationMs: Date.now() - resume.startedAt,
		firstStanzaMs: resume.firstStanzaAt === undefined ? undefined : resume.firstStanzaAt - resume.startedAt,
		offlineStanzasReceived: resume.stanzasReceived,
		offlineBatchRequests: resume.batchRequests,
		offlineBatchFailures: resume.batchFailures,
		...(Number.isFinite(serverCount) ? { serverReportedCount: serverCount } : {})
	});
	const finishOfflineResume = (status, serverCount) => {
		const resume = offlineResumeState;
		if (!resume || !resume.active) return undefined;
		resume.active = false;
		clearOfflineResumeTimers(resume);
		offlineResumeState = undefined;
		return buildOfflineResumeMetrics(resume, status, serverCount);
	};

	const sendOfflineBatch = async (resume, reason, force = false) => {
		if (offlineResumeState !== resume || !resume.active || closed || !ws.isOpen) return;
		if (resume.batchInFlight && !force) return;
		resume.batchInFlight = true;
		resume.lastBatchRequestAt = Date.now();
		resume.stanzasSinceBatch = 0;
		resume.batchRequests++;
		try {
			await sendNode({
				tag: 'ib',
				attrs: {},
				content: [{ tag: 'offline_batch', attrs: { count: String(OFFLINE_BATCH_SIZE) } }]
			});
		} catch (error) {
			if (offlineResumeState !== resume || !resume.active) return;
			resume.batchInFlight = false;
			resume.batchFailures++;
			resume.batchRetries++;
			logger.warn({ err: error, reason, attempt: resume.batchRetries }, 'failed to request offline batch');
			if (resume.batchRetries <= 3) scheduleOfflineBatch(resume);
		}
	};
	const scheduleOfflineBatch = resume => {
		if (offlineResumeState !== resume || !resume.active || resume.batchInFlight || resume.batchTimer) return;
		const elapsedMs = Date.now() - resume.lastBatchRequestAt;
		const delayMs = Math.max(0, OFFLINE_BATCH_REQUEST_INTERVAL_MS - elapsedMs);
		resume.batchTimer = setTimeout(() => {
			resume.batchTimer = undefined;
			if (offlineResumeState === resume && resume.active) {
				void sendOfflineBatch(resume, 'offline batch reached');
			}
		}, delayMs);
	};
	const startOfflineResume = () => {
		if (offlineResumeState?.active) return;
		const resume = {
			active: true,
			startedAt: Date.now(),
			firstStanzaAt: undefined,
			lastBatchRequestAt: 0,
			stanzasReceived: 0,
			stanzasSinceBatch: 0,
			batchRequests: 0,
			batchFailures: 0,
			batchRetries: 0,
			batchInFlight: false,
			batchTimer: undefined,
			retryTimer: undefined
		};
		offlineResumeState = resume;
		void sendOfflineBatch(resume, 'offline preview');
		resume.retryTimer = setInterval(() => {
			if (offlineResumeState !== resume || !resume.active || closed || !ws.isOpen) return;
			if (resume.batchTimer) {
				clearTimeout(resume.batchTimer);
				resume.batchTimer = undefined;
			}
			void sendOfflineBatch(resume, 'offline catch-up retry', true);
		}, OFFLINE_BATCH_RETRY_INTERVAL_MS);
	};
	const trackOfflineStanza = node => {
		const resume = offlineResumeState;
		if (!resume?.active || !node?.attrs || node.attrs.offline === undefined) return;
		const now = Date.now();
		resume.firstStanzaAt ??= now;
		resume.stanzasReceived++;
		resume.stanzasSinceBatch++;
		resume.batchRetries = 0;
		if (resume.stanzasSinceBatch >= OFFLINE_BATCH_SIZE) {
			resume.batchInFlight = false;
			scheduleOfflineBatch(resume);
		}
	};
	const stopOfflineResume = () => {
		if (!offlineResumeState) return;
		offlineResumeState.active = false;
		clearOfflineResumeTimers(offlineResumeState);
		offlineResumeState = undefined;
	};

	listenToSocket('CB:ib,,offline', node => {
		const child = WABinary.getBinaryNodeChild(node, 'offline');
		const offlineNotifs = +(child?.attrs.count || 0);
		const offlineDrain = finishOfflineResume('complete', offlineNotifs);
		if (didStartBuffer) {
			ev.flush();
			logger.trace('flushed events for initial buffer');
		}
		ev.emit('connection.update', {
			receivedPendingNotifications: true,
			offlineNotifications: offlineNotifs,
			...(offlineDrain ? { offlineDrain } : {})
		});
	});

	ev.on('creds.update', update => {
		const name = update.me?.name;

		if (typeof name === 'string' && name.length > 0 && creds.me?.name !== name) {
			logger.debug({ name }, 'updated pushName');
			sendNode({
				tag: 'presence',
				attrs: { name: name }
			}).catch(err => {
				logger.warn({ trace: err.stack }, 'error in sending presence update on name change');
			});
		}
		Object.assign(creds, update);
	});
	const updateServerTimeOffset = ({ attrs }) => {
		const tValue = attrs?.t;
		if (!tValue) {
			return;
		}
		const parsed = Number(tValue);
		if (Number.isNaN(parsed) || parsed <= 0) {
			return;
		}
		const localMs = Date.now();
		serverTimeOffsetMs = parsed * 1000 - localMs;
		logger.debug({ offset: serverTimeOffsetMs }, 'calculated server time offset');
	};
	const getUnifiedSessionId = () => {
		const offsetMs = 3 * Defaults.TimeMs.Day;
		const now = Date.now() + serverTimeOffsetMs;
		const id = (now + offsetMs) % Defaults.TimeMs.Week;
		return id.toString();
	};
	const sendUnifiedSession = async () => {
		if (closed || !ws.isOpen) {
			return;
		}
		const node = {
			tag: 'ib',
			attrs: {},
			content: [
				{
					tag: 'unified_session',
					attrs: {
						id: getUnifiedSessionId()
					}
				}
			]
		};
		try {
			await sendNode(node);
		} catch (error) {
			logger.debug({ error }, 'failed to send unified_session telemetry');
		}
	};
	const fetchAccountReachoutTimelock = async () => {
		const queryResult = await mex.executeWMexQuery(
			{},
			Types.QueryIds.REACHOUT_TIMELOCK,
			Types.XWAPaths.xwa2_fetch_account_reachout_timelock,
			query,
			generateMessageTag
		);
		const result = {
			isActive: !!queryResult?.is_active,
			timeEnforcementEnds:
				queryResult?.time_enforcement_ends && queryResult?.time_enforcement_ends !== '0'
					? new Date(parseInt(queryResult.time_enforcement_ends, 10) * 1000)
					: undefined,
			enforcementType: queryResult?.enforcement_type ?? Types.ReachoutTimelockEnforcementType.DEFAULT
		};
		ev.emit('connection.update', { reachoutTimeLock: result });
		return result;
	};
	const fetchNewChatMessageCap = async () => {
		return mex.executeWMexQuery(
			{ input: { type: 'INDIVIDUAL_NEW_CHAT_MSG' } },
			Types.QueryIds.MESSAGE_CAPPING_INFO,
			Types.XWAPaths.xwa2_message_capping_info,
			query,
			generateMessageTag
		);
	};
	ws.connect();
	process.nextTick(() => {
		if (closed) return;
		if (creds.me?.id) {
			ev.buffer();
			didStartBuffer = true;
		}
		ev.emit('connection.update', { connection: 'connecting', receivedPendingNotifications: false, qr: undefined });
	});

	return {
		type: 'md',
		ws,
		ev,
		authState: { creds, keys },
		signalRepository,
		get user() {
			return authState.creds.me;
		},
		generateMessageTag,
		query,
		waitForMessage,
		waitForSocketOpen,
		sendRawMessage,
		sendNode,
		logout,
		end,
		onUnexpectedError,
		uploadPreKeys,
		uploadPreKeysToServerIfRequired,
		digestKeyBundle,
		rotateSignedPreKey,
		requestPairingCode,
		updateServerTimeOffset,
		sendUnifiedSession,
		wamBuffer: publicWAMBuffer,

		waitForConnectionUpdate: Utils.bindWaitForConnectionUpdate(ev),
		sendWAMBuffer,
		executeUSyncQuery,
		onWhatsApp,
		fetchAccountReachoutTimelock,
		fetchNewChatMessageCap,
		logger,
		requestOptions: config.options || {},
		maxMediaDownloadSize: config.maxMediaDownloadSize,
		masqueradeAsPrimary: config.masqueradeAsPrimary
	};
};

function mapWebSocketError(handler) {
	return error =>
		handler(
			new Boom.Boom(`WebSocket Error (${error?.message})`, {
				statusCode: Utils.getCodeFromWSError(error),
				data: { code: error?.code, message: error?.message, originalError: error }
			})
		);
}
