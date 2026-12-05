import * as WAProto from '../../WAProto/index.js';
import * as Types from '../Types/index.js';
import * as messages from './messages.js';
import * as WABinary from '../WABinary/index.js';
import * as crypto from './crypto.js';
import * as generics from './generics.js';
import * as history from './history.js';
import * as tcTokenUtils from './tc-token-utils.js';
import * as decodeWaMessage from './decode-wa-message.js';
import * as signalStoreMaintenance from './signal-store-maintenance.js';
export { getChatId, shouldIncrementChatUnread, isRealMessage, cleanMessage, decryptPollVote, decryptEventResponse, decryptMessageEdit, decryptComment, decryptReaction, unwrapSecretEncryptedMessage };

async function storeTcTokensFromHistorySync(chats, signalRepository, keyStore, logger) {
	const getLIDForPN = signalRepository.lidMapping.getLIDForPN.bind(signalRepository.lidMapping);
	const candidates = [];
	for (const chat of chats) {
		const ts = chat.tcTokenTimestamp ? generics.toNumber(chat.tcTokenTimestamp) : 0;
		if (chat.tcToken?.length && ts > 0) {
			const jid = WABinary.jidNormalizedUser(chat.id);
			const storageJid = await tcTokenUtils.resolveTcTokenJid(jid, getLIDForPN);
			candidates.push({
				storageJid,
				token: Buffer.from(chat.tcToken),
				ts,
				senderTs: chat.tcTokenSenderTimestamp ? generics.toNumber(chat.tcTokenSenderTimestamp) : undefined
			});
		}
	}
	if (!candidates.length) return;
	const jids = candidates.map(c => c.storageJid);
	const existing = await keyStore.get('tctoken', jids);
	const entries = {};
	for (const c of candidates) {
		const existingEntry = existing[c.storageJid];
		const existingTs = existingEntry?.timestamp ? Number(existingEntry.timestamp) : 0;
		if (existingTs > 0 && existingTs >= c.ts) continue;
		entries[c.storageJid] = {
			...existingEntry,
			token: c.token,
			timestamp: String(c.ts),
			...(c.senderTs !== undefined ? { senderTimestamp: c.senderTs } : {})
		};
	}
	const entryKeys = Object.keys(entries);
	if (entryKeys.length) {
		logger?.debug({ count: entryKeys.length }, 'storing tctokens from history sync');
		try {
			const indexWrite = await tcTokenUtils.buildMergedTcTokenIndexWrite(keyStore, entryKeys);
			await keyStore.set({ tctoken: { ...entries, ...indexWrite } });
		} catch (err) {
			logger?.warn({ err }, 'failed to store tctokens from history sync');
		}
	}
}
const REAL_MSG_STUB_TYPES = new Set([
	Types.WAMessageStubType.CALL_MISSED_GROUP_VIDEO,
	Types.WAMessageStubType.CALL_MISSED_GROUP_VOICE,
	Types.WAMessageStubType.CALL_MISSED_VIDEO,
	Types.WAMessageStubType.CALL_MISSED_VOICE
]);
const REAL_MSG_REQ_ME_STUB_TYPES = new Set([Types.WAMessageStubType.GROUP_PARTICIPANT_ADD]);

const cleanMessage = (message, meId, meLid) => {

	if (WABinary.isHostedPnUser(message.key.remoteJid) || WABinary.isHostedLidUser(message.key.remoteJid)) {
		message.key.remoteJid = WABinary.jidEncode(
			WABinary.jidDecode(message.key?.remoteJid)?.user,
			WABinary.isHostedPnUser(message.key.remoteJid) ? 's.whatsapp.net' : 'lid'
		);
	} else {
		message.key.remoteJid = WABinary.jidNormalizedUser(message.key.remoteJid);
	}
	if (
		WABinary.isHostedPnUser(message.key.participant) ||
		WABinary.isHostedLidUser(message.key.participant)
	) {
		message.key.participant = WABinary.jidEncode(
			WABinary.jidDecode(message.key.participant)?.user,
			WABinary.isHostedPnUser(message.key.participant) ? 's.whatsapp.net' : 'lid'
		);
	} else {
		message.key.participant = WABinary.jidNormalizedUser(message.key.participant);
	}
	const content = messages.normalizeMessageContent(message.message);

	if (content?.reactionMessage) {
		normaliseKey(content.reactionMessage.key);
	}
	if (content?.pollUpdateMessage) {
		normaliseKey(content.pollUpdateMessage.pollCreationMessageKey);
	}
	function normaliseKey(msgKey) {

		if (!message.key.fromMe) {

			msgKey.fromMe = !msgKey.fromMe
				? WABinary.areJidsSameUser(msgKey.participant || msgKey.remoteJid, meId) ||
					WABinary.areJidsSameUser(msgKey.participant || msgKey.remoteJid, meLid)
				:

					false;

			msgKey.remoteJid = message.key.remoteJid;

			msgKey.participant = msgKey.participant || message.key.participant;
		}
	}
};

const isRealMessage = message => {

	if (REAL_MSG_STUB_TYPES.has(message.messageStubType) || REAL_MSG_REQ_ME_STUB_TYPES.has(message.messageStubType)) {
		return true;
	}
	const normalizedContent = messages.normalizeMessageContent(message.message);
	const hasSomeContent = !!messages.getContentType(normalizedContent);
	return (
		!!normalizedContent &&
		hasSomeContent &&
		!normalizedContent?.protocolMessage &&
		!normalizedContent?.reactionMessage &&
		!normalizedContent?.pollUpdateMessage &&
		!normalizedContent?.secretEncryptedMessage
	);
};

const shouldIncrementChatUnread = message => !message.key.fromMe && !message.messageStubType;

const getChatId = ({ remoteJid, participant, fromMe }) => {
	if (WABinary.isJidBroadcast(remoteJid) && !WABinary.isJidStatusBroadcast(remoteJid) && !fromMe) {
		return participant;
	}
	return remoteJid;
};

function decryptPollVote({ encPayload, encIv }, { pollCreatorJid, pollMsgId, pollEncKey, voterJid }) {
	const sign = Buffer.concat([
		toBinary(pollMsgId),
		toBinary(pollCreatorJid),
		toBinary(voterJid),
		toBinary('Poll Vote'),
		new Uint8Array([1])
	]);
	const key0 = crypto.hmacSign(pollEncKey, new Uint8Array(32), 'sha256');
	const decKey = crypto.hmacSign(sign, key0, 'sha256');
	const aad = toBinary(`${pollMsgId}\u0000${voterJid}`);
	const decrypted = crypto.aesDecryptGCM(encPayload, decKey, encIv, aad);
	return WAProto.proto.Message.PollVoteMessage.decode(decrypted);
	function toBinary(txt) {
		return Buffer.from(txt);
	}
}

function decryptEventResponse({ encPayload, encIv }, { eventCreatorJid, eventMsgId, eventEncKey, responderJid }) {
	const sign = Buffer.concat([
		toBinary(eventMsgId),
		toBinary(eventCreatorJid),
		toBinary(responderJid),
		toBinary('Event Response'),
		new Uint8Array([1])
	]);
	const key0 = crypto.hmacSign(eventEncKey, new Uint8Array(32), 'sha256');
	const decKey = crypto.hmacSign(sign, key0, 'sha256');
	const aad = toBinary(`${eventMsgId}\u0000${responderJid}`);
	const decrypted = crypto.aesDecryptGCM(encPayload, decKey, encIv, aad);
	return WAProto.proto.Message.EventResponseMessage.decode(decrypted);
	function toBinary(txt) {
		return Buffer.from(txt);
	}
}

function decryptMessageEdit(
	{ encPayload, encIv },
	{ origMsgId, origMsgSenderJid, editorJid, msgEncKey, label = 'Message Edit' }
) {
	const sign = Buffer.concat([
		toBinary(origMsgId),
		toBinary(origMsgSenderJid),
		toBinary(editorJid),
		toBinary(label),
		new Uint8Array([1])
	]);
	const key0 = crypto.hmacSign(msgEncKey, new Uint8Array(32), 'sha256');
	const decKey = crypto.hmacSign(sign, key0, 'sha256');

	const decrypted = crypto.aesDecryptGCM(encPayload, decKey, encIv, new Uint8Array(0));
	return WAProto.proto.Message.decode(decrypted);
	function toBinary(txt) {
		return Buffer.from(txt);
	}
}

function decryptComment({ encPayload, encIv }, { origMsgId, origMsgSenderJid, commenterJid, msgEncKey }) {
	const sign = Buffer.concat([
		toBinary(origMsgId),
		toBinary(origMsgSenderJid),
		toBinary(commenterJid),
		toBinary('Enc Comment'),
		new Uint8Array([1])
	]);
	const key0 = crypto.hmacSign(msgEncKey, new Uint8Array(32), 'sha256');
	const decKey = crypto.hmacSign(sign, key0, 'sha256');
	const decrypted = crypto.aesDecryptGCM(encPayload, decKey, encIv, new Uint8Array(0));
	return WAProto.proto.Message.decode(decrypted);
	function toBinary(txt) {
		return Buffer.from(txt);
	}
}

function decryptReaction({ encPayload, encIv }, { origMsgId, origMsgSenderJid, reactorJid, msgEncKey }) {
	const sign = Buffer.concat([
		toBinary(origMsgId),
		toBinary(origMsgSenderJid),
		toBinary(reactorJid),
		toBinary('Enc Reaction'),
		new Uint8Array([1])
	]);
	const key0 = crypto.hmacSign(msgEncKey, new Uint8Array(32), 'sha256');
	const decKey = crypto.hmacSign(sign, key0, 'sha256');
	const decrypted = crypto.aesDecryptGCM(encPayload, decKey, encIv, new Uint8Array(0));
	return WAProto.proto.Message.ReactionMessage.decode(decrypted);
	function toBinary(txt) {
		return Buffer.from(txt);
	}
}

const expandIdentity = async (base, { isMe, meId, meLid, signalRepository }) => {
	const out = new Set();
	const add = j => {
		if (j) out.add(WABinary.jidNormalizedUser(j));
	};
	add(base);
	if (isMe) {
		add(meId);
		add(meLid);
	}
	try {
		const norm = WABinary.jidNormalizedUser(base);
		if (WABinary.isLidUser(norm)) {
			add(await signalRepository.lidMapping.getPNForLID(norm));
		} else {
			add(await signalRepository.lidMapping.getLIDForPN(norm));
		}
	} catch (e) {}
	return [...out].filter(Boolean);
};

const decryptWithIdentities = (fn, enc, { origMsgId, creators, modifiers, msgEncKey, creatorField, modifierField }) => {
	for (const c of creators) {
		for (const mo of modifiers) {
			try {
				return fn(enc, { origMsgId, [creatorField]: c, [modifierField]: mo, msgEncKey });
			} catch (e) {}
		}
	}
	return null;
};

const tryIdentities = (fn, enc, { creators, modifiers, buildCtx }) => {
	for (const c of creators) {
		for (const mo of modifiers) {
			try {
				return fn(enc, buildCtx(c, mo));
			} catch (e) {}
		}
	}
	return null;
};

const coerceSecret = s => {
	if (!s) return null;
	if (Buffer.isBuffer(s)) return s;
	if (typeof s === 'string') return Buffer.from(s, 'base64');
	if (Array.isArray(s) || ArrayBuffer.isView(s)) return Buffer.from(s);
	if (s.type === 'Buffer' && Array.isArray(s.data)) return Buffer.from(s.data);
	try {
		return Buffer.from(Object.values(s));
	} catch (e) {
		return null;
	}
};

const resolveMsgSecret = async (getMessage, targetKey) => {
	let raw = null;
	if (targetKey) {
		const msg = await getMessage(targetKey);
		const inner =
			msg?.viewOnceMessage?.message || msg?.botInvokeMessage?.message || msg?.ephemeralMessage?.message || msg;
		raw = inner?.messageContextInfo?.messageSecret || msg?.messageContextInfo?.messageSecret || null;
	}
	if (!raw) raw = decodeWaMessage.getBotMessageSecret(targetKey?.id);
	return coerceSecret(raw);
};

const secretIdentities = async (targetKey, actorKey, { creds, signalRepository }) => {
	const creators = await expandIdentity(targetKey?.participant || targetKey?.remoteJid, {
		isMe: !!targetKey?.fromMe,
		meId: creds.me.id,
		meLid: creds.me.lid,
		signalRepository
	});
	const modifiers = await expandIdentity(actorKey?.participant || actorKey?.remoteJid, {
		isMe: !!actorKey?.fromMe,
		meId: creds.me.id,
		meLid: creds.me.lid,
		signalRepository
	});
	return { creators, modifiers };
};

const unwrapSecretEncryptedMessage = async (message, { creds, getMessage, logger }) => {
	const content = messages.normalizeMessageContent(message.message);
	const secretEnc = content?.secretEncryptedMessage;
	const SET = WAProto.proto.Message.SecretEncryptedMessage.SecretEncType;
	const SECRET_ENC_LABELS = {
		[SET.EVENT_EDIT]: 'Event Edit',
		[SET.MESSAGE_EDIT]: 'Message Edit',
		[SET.MESSAGE_SCHEDULE]: 'Message Schedule',
		[SET.POLL_EDIT]: 'Poll Edit',
		[SET.POLL_ADD_OPTION]: 'Poll Add Option'
	};
	const label = SECRET_ENC_LABELS[secretEnc?.secretEncType];
	if (!secretEnc?.encPayload || !secretEnc.encIv || !label) {
		return;
	}
	const targetKey = secretEnc.targetMessageKey;
	if (!targetKey?.id) {
		return;
	}
	try {

		const origMsg = await getMessage({
			...targetKey,
			remoteJid: message.key.remoteJid,
			fromMe: message.key.fromMe,
			participant: message.key.participant
		});
		let msgEncKey = origMsg?.messageContextInfo?.messageSecret;
		if (typeof msgEncKey === 'string') {

			msgEncKey = Buffer.from(msgEncKey, 'base64');
		}
		if (!msgEncKey?.length) {
			logger?.warn({ targetKey }, 'message edit: missing messageSecret for decryption');
			return;
		}

		const meIdNormalised = WABinary.jidNormalizedUser(creds.me.id);
		const candidates = [];
		const candidateSet = new Set();
		for (const jid of [
			...(message.key.fromMe
				? [meIdNormalised, creds.me?.lid]
				: [message.key.participant || message.key.remoteJid, message.key.participantAlt || message.key.remoteJidAlt]),
			targetKey.remoteJid
		]) {
			if (!jid) continue;
			const normalized = WABinary.jidNormalizedUser(jid);
			if (!candidateSet.has(normalized)) {
				candidateSet.add(normalized);
				candidates.push(normalized);
			}
		}
		let decoded;
		let lastError;
		for (const authorJid of candidates) {
			try {
				decoded = decryptMessageEdit(secretEnc, {
					origMsgId: targetKey.id,
					origMsgSenderJid: authorJid,
					editorJid: authorJid,
					msgEncKey,
					label
				});
				break;
			} catch (err) {
				lastError = err;
			}
		}
		if (!decoded) {
			throw lastError;
		}
		if (secretEnc.secretEncType === SET.MESSAGE_EDIT && !decoded.protocolMessage) {

			decoded = WAProto.proto.Message.fromObject({
				protocolMessage: {
					key: targetKey,
					type: WAProto.proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
					editedMessage: decoded
				}
			});
		}
		if (!decoded.messageContextInfo && content?.messageContextInfo) {
			decoded.messageContextInfo = content.messageContextInfo;
		}
		message.message = decoded;
		logger?.debug({ targetKey, label }, 'decrypted secretEncryptedMessage');
	} catch (err) {
		logger?.warn({ err, targetKey }, 'failed to decrypt secretEncryptedMessage edit');
	}
};

const processMessage = async (
	message,
	{
		shouldProcessHistoryMsg,
		placeholderResendCache,
		ev,
		creds,
		signalRepository,
		keyStore,
		logger,
		options,
		getMessage
	}
) => {
	const meId = creds.me.id;
	const { accountSettings } = creds;
	const chat = { id: WABinary.jidNormalizedUser((0, getChatId)(message.key)) };
	const isRealMsg = (0, isRealMessage)(message);
	if (isRealMsg) {
		chat.messages = [{ message }];
		chat.conversationTimestamp = generics.toNumber(message.messageTimestamp);

		if ((0, shouldIncrementChatUnread)(message)) {
			chat.unreadCount = (chat.unreadCount || 0) + 1;
		}
	}
	if (message.statusPsa) {
		ev.emit('status.psa', {
			key: message.key,
			psa: message.statusPsa,
			chatId: chat.id
		});
	}
	if (message.quarantinedMessage) {
		ev.emit('message.quarantined', {
			key: message.key,
			quarantineInfo: message.quarantinedMessage,
			chatId: chat.id
		});
	}
	if (message.interactiveMessageAdditionalMetadata?.isGalaxyFlowCompleted) {
		ev.emit('galaxy.flow.completed', {
			key: message.key,
			chatId: chat.id
		});
	}
	if (message.ephemeralExpirationTimestamp) {
		Object.assign(chat, {
			ephemeralExpirationTimestamp: generics.toNumber(message.ephemeralExpirationTimestamp)
		});
	}
	const applyAcp2Setting = acp2Setting => {
		if (!acp2Setting) {
			return;
		}
		Object.assign(chat, {
			acp2Enabled: acp2Setting.enabled || false,
			acp2SettingTimestamp:
				generics.toNumber(acp2Setting.settingTimestamp) || generics.toNumber(message.messageTimestamp),
			acp2Trigger: acp2Setting.trigger,
			acp2InitiatedByMe: acp2Setting.initiatedByMe || false
		});
	};
	if (message.message?.acp2SettingMessage) {
		applyAcp2Setting(message.messageContextInfo?.acp2Setting);
	}
	const content = messages.normalizeMessageContent(message.message);

	if ((isRealMsg || content?.reactionMessage?.key?.fromMe) && accountSettings?.unarchiveChats) {
		chat.archived = false;
		chat.readOnly = false;
	}
	const protocolMsg = content?.protocolMessage;
	if (protocolMsg) {
		switch (protocolMsg.type) {
			case WAProto.proto.Message.ProtocolMessage.Type.EPHEMERAL_SYNC_RESPONSE:
				logger?.debug({ key: message.key }, 'got ephemeral sync response');
				break;
			case WAProto.proto.Message.ProtocolMessage.Type.APP_STATE_SYNC_KEY_REQUEST:
				if (protocolMsg.appStateSyncKeyRequest) {
					ev.emit('app-state-sync-key.request', {
						key: message.key,
						keyIds: protocolMsg.appStateSyncKeyRequest.keyIds
					});
				}
				break;
			case WAProto.proto.Message.ProtocolMessage.Type.MSG_FANOUT_BACKFILL_REQUEST:
				logger?.debug({ key: message.key }, 'got message fanout backfill request');
				break;
			case WAProto.proto.Message.ProtocolMessage.Type.INITIAL_SECURITY_NOTIFICATION_SETTING_SYNC:
				if (protocolMsg.initialSecurityNotificationSettingSync) {
					ev.emit('creds.update', {
						initialSecurityNotificationSettingSync:
							protocolMsg.initialSecurityNotificationSettingSync.securityNotificationEnabled
					});
				}
				break;
			case WAProto.proto.Message.ProtocolMessage.Type.APP_STATE_FATAL_EXCEPTION_NOTIFICATION:
				if (protocolMsg.appStateFatalExceptionNotification) {
					logger?.warn(
						{ notification: protocolMsg.appStateFatalExceptionNotification },
						'got app state fatal exception notification'
					);
					ev.emit('app-state.sync-error', {
						notification: protocolMsg.appStateFatalExceptionNotification
					});
				}
				break;
			case WAProto.proto.Message.ProtocolMessage.Type.SHARE_PHONE_NUMBER:
				logger?.debug({ key: message.key, invokerJid: protocolMsg.invokerJid }, 'got share phone number request');
				break;
			case WAProto.proto.Message.ProtocolMessage.Type.PEER_DATA_OPERATION_REQUEST_MESSAGE:
				if (protocolMsg.peerDataOperationRequestMessage) {
					ev.emit('peer-data-operation.request', {
						key: message.key,
						request: protocolMsg.peerDataOperationRequestMessage
					});
				}
				break;
			case WAProto.proto.Message.ProtocolMessage.Type.LIMIT_SHARING:
				if (protocolMsg.limitSharing) {
					ev.emit('messages.update', [
						{
							key: message.key,
							update: { limitSharing: protocolMsg.limitSharing }
						}
					]);
				}
				break;
			case WAProto.proto.Message.ProtocolMessage.Type.AI_METADATA_OPERATION:
				if (protocolMsg.aiMetadataOperation) {
					ev.emit('bot.metadata-operation', {
						key: message.key,
						metadataOperation: protocolMsg.aiMetadataOperation,
						chatId: chat.id
					});
				}
				break;
			case WAProto.proto.Message.ProtocolMessage.Type.MARK_AS_VERIFIED_ACTION:
				if (protocolMsg.markAsVerifiedAction) {
					ev.emit('chats.update', [
						{
							id: chat.id,
							markAsVerifiedAction: protocolMsg.markAsVerifiedAction
						}
					]);
				}
				break;
			case WAProto.proto.Message.ProtocolMessage.Type.COEX_STATE_SYNC:
				if (protocolMsg.coexStateSync) {
					ev.emit('coex.state-sync', {
						key: message.key,
						coexStateSync: protocolMsg.coexStateSync
					});
				}
				break;
			case WAProto.proto.Message.ProtocolMessage.Type.HISTORY_SYNC_NOTIFICATION:
				const histNotification = protocolMsg.historySyncNotification;
				const process = shouldProcessHistoryMsg;
				const isLatest = !creds.processedHistoryMessages?.length;
				logger?.info(
					{
						histNotification,
						process,
						id: message.key.id,
						isLatest
					},
					'got history notification'
				);
				if (process) {

					if (histNotification.syncType !== WAProto.proto.HistorySync.HistorySyncType.ON_DEMAND) {
						ev.emit('creds.update', {
							processedHistoryMessages: [
								...(creds.processedHistoryMessages || []),
								{ key: message.key, messageTimestamp: message.messageTimestamp }
							]
						});
					}
					const data = await history.downloadAndProcessHistorySyncNotification(histNotification, options, logger);
					if (data.lidPnMappings?.length) {
						logger?.debug({ count: data.lidPnMappings.length }, 'processing LID-PN mappings from history sync');
						await signalRepository.lidMapping
							.storeLIDPNMappings(data.lidPnMappings)
							.catch(err => logger?.warn({ err }, 'failed to store LID-PN mappings from history sync'));
					}
					await storeTcTokensFromHistorySync(data.chats, signalRepository, keyStore, logger);
					ev.emit('messaging-history.set', {
						...data,
						isLatest:
							histNotification.syncType !== WAProto.proto.HistorySync.HistorySyncType.ON_DEMAND
								? isLatest
								: undefined,
						peerDataRequestSessionId: histNotification.peerDataRequestSessionId
					});
				}
				break;
			case WAProto.proto.Message.ProtocolMessage.Type.APP_STATE_SYNC_KEY_SHARE:
				const keys = protocolMsg.appStateSyncKeyShare.keys;
				if (keys?.length) {
					let newAppStateSyncKeyId = '';
					await keyStore.transaction(async () => {
						const newKeys = [];
						for (const { keyData, keyId } of keys) {
							const strKeyId = Buffer.from(keyId.keyId).toString('base64');
							newKeys.push(strKeyId);
							await keyStore.set({ 'app-state-sync-key': { [strKeyId]: keyData } });
							newAppStateSyncKeyId = strKeyId;
						}
						logger?.info({ newAppStateSyncKeyId, newKeys }, 'injecting new app state sync keys');
					}, meId);
					ev.emit('creds.update', { myAppStateKeyId: newAppStateSyncKeyId });
				} else {
					logger?.info({ protocolMsg }, 'recv app state sync with 0 keys');
				}
				break;
			case WAProto.proto.Message.ProtocolMessage.Type.REVOKE:
				ev.emit('messages.update', [
					{
						key: {
							...message.key,
							id: protocolMsg.key.id
						},
						update: { message: null, messageStubType: Types.WAMessageStubType.REVOKE, key: message.key }
					}
				]);
				break;
			case WAProto.proto.Message.ProtocolMessage.Type.EPHEMERAL_SETTING:
				Object.assign(chat, {
					ephemeralSettingTimestamp: generics.toNumber(message.messageTimestamp),
					ephemeralExpiration: protocolMsg.ephemeralExpiration || null
				});
				break;
			case WAProto.proto.Message.ProtocolMessage.Type.ACP2_SETTING:
				applyAcp2Setting(protocolMsg.acp2Setting);
				break;
			case WAProto.proto.Message.ProtocolMessage.Type.PEER_DATA_OPERATION_REQUEST_RESPONSE_MESSAGE:
				const response = protocolMsg.peerDataOperationRequestResponseMessage;
				if (response) {

					const peerDataOperationResult = response.peerDataOperationResult || [];
					for (const result of peerDataOperationResult) {
						const retryResponse = result?.placeholderMessageResendResponse;

						if (!retryResponse?.webMessageInfoBytes) {
							continue;
						}

						try {
							const webMessageInfo = WAProto.proto.WebMessageInfo.decode(retryResponse.webMessageInfoBytes);
							const msgId = webMessageInfo.key?.id;

							const cachedData = msgId ? await placeholderResendCache?.get(msgId) : undefined;

							if (msgId) {
								await placeholderResendCache?.del(msgId);
							}
							let finalMsg;

							if (cachedData && typeof cachedData === 'object') {

								cachedData.message = webMessageInfo.message;

								if (webMessageInfo.messageTimestamp) {
									cachedData.messageTimestamp = webMessageInfo.messageTimestamp;
								}
								finalMsg = cachedData;
							} else {
								finalMsg = webMessageInfo;
							}
							logger?.debug({ msgId, requestId: response.stanzaId }, 'received placeholder resend');
							ev.emit('messages.upsert', {
								messages: [finalMsg],
								type: 'notify',
								requestId: response.stanzaId
							});
						} catch (err) {
							logger?.warn({ err, stanzaId: response.stanzaId }, 'failed to decode placeholder resend response');
						}
					}
				}
				break;
			case WAProto.proto.Message.ProtocolMessage.Type.MESSAGE_EDIT:
				ev.emit('messages.update', [
					{

						key: { ...message.key, id: protocolMsg.key?.id },
						update: {
							message: {
								editedMessage: {
									message: protocolMsg.editedMessage
								}
							},
							messageTimestamp: protocolMsg.timestampMs
								? Math.floor(generics.toNumber(protocolMsg.timestampMs) / 1000)
								: message.messageTimestamp
						}
					}
				]);
				break;
			case WAProto.proto.Message.ProtocolMessage.Type.GROUP_MEMBER_LABEL_CHANGE:
				const labelAssociationMsg = protocolMsg.memberLabel;
				if (labelAssociationMsg) {

					ev.emit('group.member-tag.update', {
						groupId: chat.id,
						label: labelAssociationMsg.label || '',
						participant: message.key.participant,
						participantAlt: message.key.participantAlt,
						messageTimestamp: Number(message.messageTimestamp)
					});
				}
				break;
			case WAProto.proto.Message.ProtocolMessage.Type.BOT_FEEDBACK_MESSAGE:
				if (protocolMsg.botFeedbackMessage) {
					ev.emit('bot.feedback', {
						key: message.key,
						botFeedback: protocolMsg.botFeedbackMessage,
						targetKey: protocolMsg.key
					});
				}
				break;
			case WAProto.proto.Message.ProtocolMessage.Type.CLOUD_API_THREAD_CONTROL_NOTIFICATION:
				if (protocolMsg.cloudAPIThreadControlNotification) {
					ev.emit('cloud.thread.control', {
						key: message.key,
						notification: protocolMsg.cloudAPIThreadControlNotification,
						chatId: chat.id
					});
				}
				break;
			case WAProto.proto.Message.ProtocolMessage.Type.CHAT_THEME_SETTING:
				if (protocolMsg.chatThemeSetting) {
					ev.emit('chats.update', [
						{
							id: chat.id,
							chatThemeSetting: protocolMsg.chatThemeSetting
						}
					]);
				}
				break;
			case WAProto.proto.Message.ProtocolMessage.Type.STOP_GENERATION_MESSAGE:
				ev.emit('bot.stop-generation', {
					key: message.key,
					targetKey: protocolMsg.key,
					chatId: chat.id
				});
				break;
			case WAProto.proto.Message.ProtocolMessage.Type.MEDIA_NOTIFY_MESSAGE:
				if (protocolMsg.mediaNotifyMessage) {
					ev.emit('media.notify', {
						key: message.key,
						mediaNotify: protocolMsg.mediaNotifyMessage
					});
				}
				break;
			case WAProto.proto.Message.ProtocolMessage.Type.REQUEST_WELCOME_MESSAGE:
				ev.emit('bot.welcome-request', {
					key: message.key,
					chatId: chat.id,
					timestamp: message.messageTimestamp
				});
				break;
			case WAProto.proto.Message.ProtocolMessage.Type.BOT_MEMU_ONBOARDING_MESSAGE:
				ev.emit('bot.memu-onboarding', {
					key: message.key,
					chatId: chat.id
				});
				break;
			case WAProto.proto.Message.ProtocolMessage.Type.STATUS_MENTION_MESSAGE:
				if (protocolMsg.statusMentionMessage) {
					ev.emit('status.mention', {
						key: message.key,
						statusMention: protocolMsg.statusMentionMessage,
						chatId: chat.id
					});
				}
				break;
			case WAProto.proto.Message.ProtocolMessage.Type.AI_PSI_METADATA:
				if (protocolMsg.aiPsiMetadata) {
					ev.emit('bot.psi-metadata', {
						key: message.key,
						psiMetadata: protocolMsg.aiPsiMetadata,
						chatId: chat.id
					});
				}
				break;
			case WAProto.proto.Message.ProtocolMessage.Type.AI_QUERY_FANOUT:
				if (protocolMsg.aiQueryFanout) {
					ev.emit('bot.query-fanout', {
						key: message.key,
						queryFanout: protocolMsg.aiQueryFanout,
						chatId: chat.id
					});
				}
				break;
			case WAProto.proto.Message.ProtocolMessage.Type.AI_MEDIA_COLLECTION_MESSAGE:
				if (protocolMsg.aiMediaCollectionMessage) {
					ev.emit('bot.media-collection', {
						key: message.key,
						collection: protocolMsg.aiMediaCollectionMessage,
						chatId: chat.id
					});
				}
				break;
			case WAProto.proto.Message.ProtocolMessage.Type.REMINDER_MESSAGE:
				ev.emit('reminder.update', {
					key: message.key,
					chatId: chat.id,
					timestamp: message.messageTimestamp
				});
				break;
			case WAProto.proto.Message.ProtocolMessage.Type.MESSAGE_UNSCHEDULE:
				if (protocolMsg.key) {
					ev.emit('messages.update', [
						{
							key: { ...message.key, id: protocolMsg.key.id },
							update: { scheduledMessageMetadata: null }
						}
					]);
				}
				break;
			case WAProto.proto.Message.ProtocolMessage.Type.LID_MIGRATION_MAPPING_SYNC:
				logger?.debug('lid migration mapping sync payload type removed from WAProto, skipping decode');
		}
	} else if (content?.reactionMessage) {
		const reaction = {
			...content.reactionMessage,
			key: message.key
		};
		ev.emit('messages.reaction', [
			{
				reaction,
				key: content.reactionMessage?.key
			}
		]);
	} else if (content?.keepInChatMessage) {
		const kic = content.keepInChatMessage;
		if (kic.key) {
			ev.emit('messages.update', [
				{
					key: kic.key,
					update: { keepInChat: { keepType: kic.keepType, serverTimestamp: message.messageTimestamp, key: kic.key } }
				}
			]);
		}
	} else if (content?.encReactionMessage) {
		const encR = content.encReactionMessage;
		const targetKey = encR.targetMessageKey;
		try {
			const origMsg = targetKey ? await getMessage(targetKey) : null;
			let msgEncKey = origMsg?.messageContextInfo?.messageSecret;
			if (!msgEncKey) {
				msgEncKey = decodeWaMessage.getBotMessageSecret(targetKey?.id);
			}
			if (!msgEncKey) {
				logger?.warn({ targetKey }, 'enc reaction: missing messageSecret, forwarding raw');
				ev.emit('messages.update', [{ key: targetKey, update: { encReactionMessage: encR } }]);
			} else {
				const creators = await expandIdentity(targetKey.participant || targetKey.remoteJid, {
					isMe: !!targetKey.fromMe,
					meId: creds.me.id,
					meLid: creds.me.lid,
					signalRepository
				});
				const modifiers = await expandIdentity(message.key.participant || message.key.remoteJid, {
					isMe: !!message.key.fromMe,
					meId: creds.me.id,
					meLid: creds.me.lid,
					signalRepository
				});
				const reactionMessage = decryptWithIdentities(decryptReaction, encR, {
					origMsgId: targetKey.id,
					creators,
					modifiers,
					msgEncKey,
					creatorField: 'origMsgSenderJid',
					modifierField: 'reactorJid'
				});
				if (reactionMessage) {
					ev.emit('messages.reaction', [
						{ reaction: { ...reactionMessage, key: message.key }, key: reactionMessage.key || targetKey }
					]);

					ev.emit('messages.upsert', {
						messages: [
							{ ...message, message: { reactionMessage }, reactionContext: { targetKey, reactionKey: message.key } }
						],
						type: 'notify'
					});
				} else {
					logger?.warn({ targetKey }, 'enc reaction: no identity combo authenticated, forwarding raw');
					ev.emit('messages.update', [{ key: targetKey, update: { encReactionMessage: encR } }]);
				}
			}
		} catch (err) {
			logger?.warn({ err, targetKey }, 'failed to decrypt enc reaction');
			ev.emit('messages.update', [{ key: targetKey, update: { encReactionMessage: encR } }]);
		}
	} else if (content?.commentMessage) {
		if (content.commentMessage.targetMessageKey) {
			ev.emit('message.comment', {
				comment: content.commentMessage,
				commentKey: message.key,
				targetKey: content.commentMessage.targetMessageKey
			});
		}
	} else if (content?.encCommentMessage) {
		const encC = content.encCommentMessage;
		const targetKey = encC.targetMessageKey;
		let decrypted = null;
		let decryptError = null;
		try {
			const origMsg = targetKey ? await getMessage(targetKey) : null;
			let msgEncKey = origMsg?.messageContextInfo?.messageSecret;
			let secretSrc = msgEncKey ? 'getMessage' : null;
			if (!msgEncKey) {
				msgEncKey = decodeWaMessage.getBotMessageSecret(targetKey?.id);
				if (msgEncKey) secretSrc = 'botSecrets';
			}

			if (msgEncKey && !Buffer.isBuffer(msgEncKey)) {
				if (typeof msgEncKey === 'string') {
					msgEncKey = Buffer.from(msgEncKey, 'base64');
				} else if (Array.isArray(msgEncKey) || ArrayBuffer.isView(msgEncKey)) {
					msgEncKey = Buffer.from(msgEncKey);
				} else if (msgEncKey.type === 'Buffer' && Array.isArray(msgEncKey.data)) {
					msgEncKey = Buffer.from(msgEncKey.data);
				} else {
					msgEncKey = Buffer.from(Object.values(msgEncKey));
				}
			}
			const secDbg = msgEncKey
				? `${secretSrc}:${msgEncKey.length}b:${Buffer.from(msgEncKey).subarray(0, 6).toString('hex')}`
				: 'none';
			if (!msgEncKey) {
				decryptError = 'missing_secret';
				logger?.warn({ targetKey }, 'enc comment: missing messageSecret, forwarding raw');
			} else {
				const creators = await expandIdentity(targetKey.participant || targetKey.remoteJid, {
					isMe: !!targetKey.fromMe,
					meId: creds.me.id,
					meLid: creds.me.lid,
					signalRepository
				});
				const modifiers = await expandIdentity(message.key.participant || message.key.remoteJid, {
					isMe: !!message.key.fromMe,
					meId: creds.me.id,
					meLid: creds.me.lid,
					signalRepository
				});
				decrypted = decryptWithIdentities(decryptComment, encC, {
					origMsgId: targetKey.id,
					creators,
					modifiers,
					msgEncKey,
					creatorField: 'origMsgSenderJid',
					modifierField: 'commenterJid'
				});
				if (!decrypted) {
					decryptError =
						'no_identity secret=' + secDbg + ' creators=' + creators.join(',') + ' modifiers=' + modifiers.join(',');
					logger?.warn({ targetKey, secDbg, creators, modifiers }, 'enc comment: no identity combo authenticated');
				}
			}
		} catch (err) {
			decryptError = 'error:' + (err?.message || err);
			logger?.warn({ err, targetKey }, 'failed to decrypt enc comment');
		}
		ev.emit('message.comment', {
			comment: encC,
			commentKey: message.key,
			decryptError,
			targetKey,
			encrypted: true,
			decrypted
		});

		if (decrypted) {
			const decMsg = {
				...message,
				message: decrypted,

				commentContext: { targetKey, commentKey: message.key }
			};
			ev.emit('messages.upsert', { messages: [decMsg], type: 'notify' });
		}
	} else if (content?.bcallMessage) {
		ev.emit('call', [
			{
				id: content.bcallMessage.sessionId || message.key.id,
				from: message.key.participant || message.key.remoteJid,
				chatId: chat.id,
				isVideo: content.bcallMessage.mediaType === WAProto.proto.Message.BCallMessage.MediaType.VIDEO,
				isBroadcast: true,
				caption: content.bcallMessage.caption
			}
		]);
	} else if (content?.pollAddOptionMessage) {
		const pao = content.pollAddOptionMessage;
		if (pao.pollCreationMessageKey) {
			ev.emit('poll.add-option', {
				pollKey: pao.pollCreationMessageKey,
				addedOption: pao.addOption,
				addedBy: message.key.participant || message.key.remoteJid,
				messageKey: message.key
			});
		}
	} else if (content?.scheduledCallCreationMessage) {
		ev.emit('call.scheduled', {
			messageKey: message.key,
			scheduledCall: content.scheduledCallCreationMessage,
			chatId: chat.id
		});
	} else if (content?.scheduledCallEditMessage) {
		ev.emit('call.schedule-cancelled', {
			messageKey: message.key,
			editedCallKey: content.scheduledCallEditMessage.key,
			chatId: chat.id
		});
	} else if (content?.splitPaymentMessage) {
		ev.emit('payment.split', {
			messageKey: message.key,
			splitPayment: content.splitPaymentMessage,
			chatId: chat.id
		});
	} else if (content?.p2PPaymentReminderNotification) {
		ev.emit('payment.reminder', {
			messageKey: message.key,
			reminder: content.p2PPaymentReminderNotification,
			chatId: chat.id
		});
	} else if (content?.encEventResponseMessage) {
		const encEventResponse = content.encEventResponseMessage;
		const creationMsgKey = encEventResponse.eventCreationMessageKey;
		try {
			const eventEncKey = await resolveMsgSecret(getMessage, creationMsgKey);
			if (!eventEncKey) {
				logger?.warn({ creationMsgKey }, 'event response: missing messageSecret for decryption');
			} else {
				const { creators, modifiers } = await secretIdentities(creationMsgKey, message.key, { creds, signalRepository });
				const responseMsg = tryIdentities(decryptEventResponse, encEventResponse, {
					creators,
					modifiers,
					buildCtx: (c, mo) => ({ eventEncKey, eventCreatorJid: c, eventMsgId: creationMsgKey.id, responderJid: mo })
				});
				if (responseMsg) {
					ev.emit('messages.update', [
						{
							key: creationMsgKey,
							update: {
								eventResponses: [
									{
										eventResponseMessageKey: message.key,
										senderTimestampMs: responseMsg.timestampMs,
										response: responseMsg
									}
								]
							}
						}
					]);
					ev.emit('messages.upsert', {
						messages: [
							{
								...message,
								message: { eventResponseMessage: responseMsg },
								eventContext: { creationMsgKey, responseKey: message.key }
							}
						],
						type: 'notify'
					});
				} else {
					logger?.warn({ creationMsgKey, creators, modifiers }, 'event response: no identity combo authenticated');
				}
			}
		} catch (err) {
			logger?.warn({ err, creationMsgKey }, 'failed to decrypt event response');
		}
	} else if (message.messageStubType) {
		const jid = message.key?.remoteJid;

		let participants;
		const emitParticipantsUpdate = (action, leaveReason) =>
			ev.emit('group-participants.update', {
				id: jid,
				author: message.key.participant,
				authorPn: message.key.participantAlt,
				authorUsername: message.key.participantUsername,
				participants,
				action,
				timestamp: generics.toNumber(message.messageTimestamp),
				...(leaveReason !== undefined ? { leaveReason } : {})
			});
		const emitGroupUpdate = update => {
			ev.emit('groups.update', [
				{
					id: jid,
					...update,
					author: message.key.participant,
					authorPn: message.key.participantAlt,
					authorUsername: message.key.participantUsername
				}
			]);
		};
		const emitGroupRequestJoin = (participant, action, method) => {
			ev.emit('group.join-request', {
				id: jid,
				author: message.key.participant,
				authorPn: message.key.participantAlt,
				authorUsername: message.key.participantUsername,
				participant: participant.lid,
				participantPn: participant.pn,
				action,
				method: method
			});
		};
		const resetSenderKeyDistributionMemory = async () => {
			if (shouldProcessHistoryMsg) return;
			await signalStoreMaintenance.resetGroupSenderKeyDistributionMemory(keyStore, jid, logger);
		};
		const participantsIncludesMe = () =>
			participants.some(jid => WABinary.areJidsSameUser(meId, jid.phoneNumber));
		switch (message.messageStubType) {
			case Types.WAMessageStubType.GROUP_PARTICIPANT_CHANGE_NUMBER:
				participants = message.messageStubParameters.map(a => JSON.parse(a)) || [];
				await resetSenderKeyDistributionMemory();
				emitParticipantsUpdate('modify');
				break;
			case Types.WAMessageStubType.GROUP_PARTICIPANT_LEAVE:
			case Types.WAMessageStubType.GROUP_PARTICIPANT_REMOVE:
				participants = message.messageStubParameters.map(a => JSON.parse(a)) || [];
				await resetSenderKeyDistributionMemory();
				emitParticipantsUpdate(
					'remove',
					message.messageStubType === Types.WAMessageStubType.GROUP_PARTICIPANT_LEAVE ? 0 : 1
				);

				if (participantsIncludesMe()) {
					chat.readOnly = true;
				}
				break;
			case Types.WAMessageStubType.GROUP_PARTICIPANT_ADD:
			case Types.WAMessageStubType.GROUP_PARTICIPANT_INVITE:
			case Types.WAMessageStubType.GROUP_PARTICIPANT_ADD_REQUEST_JOIN:
				participants = message.messageStubParameters.map(a => JSON.parse(a)) || [];
				if (participantsIncludesMe()) {
					chat.readOnly = false;
				}
				emitParticipantsUpdate('add');
				break;
			case Types.WAMessageStubType.GROUP_PARTICIPANT_DEMOTE:
				participants = message.messageStubParameters.map(a => JSON.parse(a)) || [];
				emitParticipantsUpdate('demote');
				break;
			case Types.WAMessageStubType.GROUP_PARTICIPANT_PROMOTE:
				participants = message.messageStubParameters.map(a => JSON.parse(a)) || [];
				emitParticipantsUpdate('promote');
				break;
			case Types.WAMessageStubType.GROUP_CHANGE_ANNOUNCE:
				const announceValue = message.messageStubParameters?.[0];
				emitGroupUpdate({ announce: announceValue === 'true' || announceValue === 'on' });
				break;
			case Types.WAMessageStubType.GROUP_CHANGE_RESTRICT:
				const restrictValue = message.messageStubParameters?.[0];
				emitGroupUpdate({ restrict: restrictValue === 'true' || restrictValue === 'on' });
				break;
			case Types.WAMessageStubType.GROUP_CHANGE_SUBJECT:
				const name = message.messageStubParameters?.[0];
				chat.name = name;
				emitGroupUpdate({ subject: name });
				break;
			case Types.WAMessageStubType.GROUP_CHANGE_DESCRIPTION:
				const description = message.messageStubParameters?.[0];
				chat.description = description;
				emitGroupUpdate({ desc: description });
				break;
			case Types.WAMessageStubType.GROUP_CHANGE_INVITE_LINK:
				const code = message.messageStubParameters?.[0];
				emitGroupUpdate({ inviteCode: code });
				break;
			case Types.WAMessageStubType.GROUP_MEMBER_ADD_MODE:
				const memberAddValue = message.messageStubParameters?.[0];
				emitGroupUpdate({ memberAddMode: memberAddValue === 'all_member_add' });
				break;
			case Types.WAMessageStubType.GROUP_MEMBERSHIP_JOIN_APPROVAL_MODE:
				const approvalMode = message.messageStubParameters?.[0];
				emitGroupUpdate({ joinApprovalMode: approvalMode === 'on' });
				break;
			case Types.WAMessageStubType.GROUP_MEMBERSHIP_JOIN_APPROVAL_REQUEST_NON_ADMIN_ADD:
				const participant = JSON.parse(message.messageStubParameters?.[0]);
				const action = message.messageStubParameters?.[1];
				const method = message.messageStubParameters?.[2];
				emitGroupRequestJoin(participant, action, method);
				break;
			case Types.WAMessageStubType.GROUP_CREATE:
				emitGroupUpdate({ subject: message.messageStubParameters?.[0] });
				break;
			case Types.WAMessageStubType.GROUP_CHANGE_ICON:
				emitGroupUpdate({ pictureId: message.messageStubParameters?.[0] });
				break;
			case Types.WAMessageStubType.GROUP_DELETE:
				emitGroupUpdate({ readOnly: true, deleted: true });
				break;
			case Types.WAMessageStubType.GROUP_CREATING:
				emitGroupUpdate({ subject: message.messageStubParameters?.[0], creating: true });
				break;
			case Types.WAMessageStubType.GROUP_CREATE_FAILED:
				emitGroupUpdate({ createFailed: true });
				break;
			case Types.WAMessageStubType.GROUP_BOUNCED:
				emitGroupUpdate({ bounced: true });
				break;
			case Types.WAMessageStubType.CHANGE_EPHEMERAL_SETTING:
				const ephValue = message.messageStubParameters?.[0];
				emitGroupUpdate({ ephemeralDuration: ephValue ? +ephValue : 0 });
				break;
			case Types.WAMessageStubType.DISAPPEARING_MODE:
				const disappearingValue = message.messageStubParameters?.[0];
				emitGroupUpdate({ ephemeralDuration: disappearingValue ? +disappearingValue : 0 });
				break;
			case Types.WAMessageStubType.ADMIN_REVOKE:
				emitGroupUpdate({ adminRevoked: true, revokedBy: message.messageStubParameters?.[0] });
				break;
			case Types.WAMessageStubType.BLOCK_CONTACT:
				ev.emit('contacts.update', [{ id: jid, isBlocked: true }]);
				break;
			case Types.WAMessageStubType.CHANGE_USERNAME:
				ev.emit('contacts.update', [
					{ id: message.key.participant || jid, username: message.messageStubParameters?.[0] }
				]);
				break;
			case Types.WAMessageStubType.GROUP_PARTICIPANT_ACCEPT:
				participants =
					message.messageStubParameters?.map(a => {
						try {
							return JSON.parse(a);
						} catch {
							return a;
						}
					}) || [];
				emitParticipantsUpdate('accept');
				break;
			case Types.WAMessageStubType.GROUP_PARTICIPANT_LINKED_GROUP_JOIN:
				participants =
					message.messageStubParameters?.map(a => {
						try {
							return JSON.parse(a);
						} catch {
							return a;
						}
					}) || [];
				emitParticipantsUpdate('linked-group-join');
				break;
			case Types.WAMessageStubType.EPHEMERAL_KEEP_IN_CHAT:
				ev.emit('messages.update', [{ key: message.key, update: { keepInChat: true } }]);
				break;
			case Types.WAMessageStubType.PINNED_MESSAGE_IN_CHAT:
				ev.emit('messages.update', [
					{
						key: message.key,
						update: {
							pinInChat: {
								pinned: true,
								pinnedMessageKey: message.messageStubParameters?.[0]
									? { id: message.messageStubParameters[0] }
									: undefined,
								senderTimestampMs: message.messageTimestamp
									? generics.toNumber(message.messageTimestamp) * 1000
									: undefined
							}
						}
					}
				]);
				break;
			case Types.WAMessageStubType.CHAT_PSA:
				ev.emit('chats.update', [{ id: jid, psa: { urlParams: message.messageStubParameters } }]);
				break;
			case Types.WAMessageStubType.CHAT_POLL_CREATION_MESSAGE:

				break;
			case Types.WAMessageStubType.BIZ_CHAT_ASSIGNMENT:
				ev.emit('chats.update', [
					{
						id: jid,
						bizAssignment: {
							assigned: true,
							assignee: message.messageStubParameters?.[0],
							agent: message.messageStubParameters?.[1]
						}
					}
				]);
				break;
			case Types.WAMessageStubType.BIZ_CHAT_ASSIGNMENT_UNASSIGN:
				ev.emit('chats.update', [{ id: jid, bizAssignment: { assigned: false } }]);
				break;
			case Types.WAMessageStubType.SILENCED_UNKNOWN_CALLER_AUDIO:
			case Types.WAMessageStubType.SILENCED_UNKNOWN_CALLER_VIDEO:
				ev.emit('call', [
					{
						id: message.messageStubParameters?.[0] || message.key.id,
						from: jid,
						isVideo: message.messageStubType === Types.WAMessageStubType.SILENCED_UNKNOWN_CALLER_VIDEO,
						status: 'silenced',
						isUnknown: true,
						timestamp: generics.toNumber(message.messageTimestamp)
					}
				]);
				break;
			case Types.WAMessageStubType.SCHEDULED_CALL_START_MESSAGE:
				ev.emit('call', [
					{
						id: message.messageStubParameters?.[0] || message.key.id,
						from: message.key.participant || jid,
						status: 'scheduled-start',
						timestamp: generics.toNumber(message.messageTimestamp)
					}
				]);
				break;
			case Types.WAMessageStubType.SCHEDULED_CALL_CANCEL:
				ev.emit('call', [
					{
						id: message.messageStubParameters?.[0] || message.key.id,
						from: message.key.participant || jid,
						status: 'schedule-cancelled',
						timestamp: generics.toNumber(message.messageTimestamp)
					}
				]);
				break;
			case Types.WAMessageStubType.COMMUNITY_CREATE:
				emitGroupUpdate({ isCommunity: true, subject: message.messageStubParameters?.[0] });
				break;
			case Types.WAMessageStubType.COMMUNITY_LINK_PARENT_GROUP:
			case Types.WAMessageStubType.COMMUNITY_LINK_PARENT_GROUP_RICH:
				emitGroupUpdate({ linkedParent: message.messageStubParameters?.[0] });
				break;
			case Types.WAMessageStubType.COMMUNITY_LINK_SUB_GROUP:
			case Types.WAMessageStubType.COMMUNITY_LINK_SIBLING_GROUP:
				emitGroupUpdate({ linkedSubGroup: message.messageStubParameters?.[0] });
				break;
			case Types.WAMessageStubType.COMMUNITY_UNLINK_PARENT_GROUP:
				emitGroupUpdate({ linkedParent: undefined });
				break;
			case Types.WAMessageStubType.COMMUNITY_UNLINK_SUB_GROUP:
			case Types.WAMessageStubType.COMMUNITY_UNLINK_SIBLING_GROUP:
				emitGroupUpdate({ unlinkedSubGroup: message.messageStubParameters?.[0] });
				break;
			case Types.WAMessageStubType.COMMUNITY_PARTICIPANT_PROMOTE:
				participants =
					message.messageStubParameters?.map(a => {
						try {
							return JSON.parse(a);
						} catch {
							return a;
						}
					}) || [];
				emitParticipantsUpdate('promote');
				break;
			case Types.WAMessageStubType.COMMUNITY_PARTICIPANT_DEMOTE:
				participants =
					message.messageStubParameters?.map(a => {
						try {
							return JSON.parse(a);
						} catch {
							return a;
						}
					}) || [];
				emitParticipantsUpdate('demote');
				break;
			case Types.WAMessageStubType.COMMUNITY_PARENT_GROUP_DELETED:
				emitGroupUpdate({ parentDeleted: true, readOnly: true });
				break;
			case Types.WAMessageStubType.COMMUNITY_PARENT_GROUP_SUBJECT_CHANGED:
				emitGroupUpdate({ parentSubject: message.messageStubParameters?.[0] });
				break;
			case Types.WAMessageStubType.COMMUNITY_LINK_PARENT_GROUP_MEMBERSHIP_APPROVAL:
				emitGroupUpdate({ linkedParentMembershipApproval: message.messageStubParameters?.[0] === 'true' });
				break;
			case Types.WAMessageStubType.COMMUNITY_INVITE_RICH:
			case Types.WAMessageStubType.COMMUNITY_INVITE_AUTO_ADD_RICH:
				participants =
					message.messageStubParameters?.map(a => {
						try {
							return JSON.parse(a);
						} catch {
							return a;
						}
					}) || [];
				emitParticipantsUpdate('add');
				break;
			case Types.WAMessageStubType.COMMUNITY_PARTICIPANT_ADD_RICH:
				participants =
					message.messageStubParameters?.map(a => {
						try {
							return JSON.parse(a);
						} catch {
							return a;
						}
					}) || [];
				emitParticipantsUpdate('add');
				break;
			case Types.WAMessageStubType.COMMUNITY_CHANGE_DESCRIPTION:
				const communityDesc = message.messageStubParameters?.[0];
				emitGroupUpdate({ desc: communityDesc });
				break;
			case Types.WAMessageStubType.COMMUNITY_ALLOW_MEMBER_ADDED_GROUPS:
				emitGroupUpdate({ communityMemberAddGroupMode: message.messageStubParameters?.[0] });
				break;
			case Types.WAMessageStubType.EMPTY_SUBGROUP_CREATE:
				emitGroupUpdate({ subject: message.messageStubParameters?.[0], isEmpty: true });
				break;
			case Types.WAMessageStubType.COMMUNITY_DEACTIVATE_SIBLING_GROUP:
				emitGroupUpdate({ deactivated: true, linkedSibling: message.messageStubParameters?.[0] });
				break;
			case Types.WAMessageStubType.COMMUNITY_OWNER_UPDATED:
				emitGroupUpdate({ owner: message.messageStubParameters?.[0] });
				break;
			case Types.WAMessageStubType.COMMUNITY_SUB_GROUP_VISIBILITY_HIDDEN:
				emitGroupUpdate({ hidden: true });
				break;
		}
	} else if (content?.pollUpdateMessage) {
		const creationMsgKey = content.pollUpdateMessage.pollCreationMessageKey;
		try {
			const pollEncKey = await resolveMsgSecret(getMessage, creationMsgKey);
			if (!pollEncKey) {
				logger?.warn({ creationMsgKey }, 'poll: messageSecret missing, cannot decrypt vote');
			} else {
				const { creators, modifiers } = await secretIdentities(creationMsgKey, message.key, { creds, signalRepository });
				const voteMsg = tryIdentities(decryptPollVote, content.pollUpdateMessage.vote, {
					creators,
					modifiers,
					buildCtx: (c, mo) => ({ pollEncKey, pollCreatorJid: c, pollMsgId: creationMsgKey.id, voterJid: mo })
				});
				if (voteMsg) {
					ev.emit('messages.update', [
						{
							key: creationMsgKey,
							update: {
								pollUpdates: [
									{
										pollUpdateMessageKey: message.key,
										vote: voteMsg,
										senderTimestampMs: generics.toNumber(content.pollUpdateMessage.senderTimestampMs)
									}
								]
							}
						}
					]);
					ev.emit('messages.upsert', {
						messages: [
							{
								...message,
								message: { pollUpdateMessage: { ...content.pollUpdateMessage, vote: voteMsg } },
								pollContext: { creationMsgKey, voteKey: message.key }
							}
						],
						type: 'notify'
					});
				} else {
					logger?.warn({ creationMsgKey, creators, modifiers }, 'poll: no identity combo authenticated');
				}
			}
		} catch (err) {
			logger?.warn({ err, creationMsgKey }, 'failed to decrypt poll vote');
		}
	}
	if (Object.keys(chat).length > 1) {
		ev.emit('chats.update', [chat]);
	}
};
export default processMessage;
