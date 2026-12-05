import Boom from '@hapi/boom';
import * as WAProto from '../../WAProto/index.js';
import * as WABinary from '../WABinary/index.js';
import * as generics from './generics.js';
import * as metaAiMsmsg from './meta-ai-msmsg.js';
import * as messages from './messages.js';
import { LRUCache } from 'lru-cache';
let SERVER_ERROR_CODES, NACK_REASONS, DECRYPTION_RETRY_CONFIG, MISSING_KEYS_ERROR_TEXT, NO_MESSAGE_FOUND_ERROR_TEXT;
export { decryptMessageNode, extractAddressingContext, SERVER_ERROR_CODES, NACK_REASONS, DECRYPTION_RETRY_CONFIG, MISSING_KEYS_ERROR_TEXT, NO_MESSAGE_FOUND_ERROR_TEXT, getDecryptionJid, decodeMessageNode, setBotMessageSecret, getBotMessageSecret };

const MUSE_AI_JID = '1807055946647697@bot';
const MAX_SECRETS_PER_CHAT = 20;

const botMessageSecrets = new LRUCache({
	max: 4096,
	ttl: 24 * 60 * 60 * 1000
});
const botRecentSecretsByChat = new LRUCache({
	max: 512,
	ttl: 24 * 60 * 60 * 1000
});
const pushRecentChatSecret = (chatJid, id, secretBuf) => {
	if (!chatJid || !secretBuf) return;
	const existing = botRecentSecretsByChat.get(chatJid) || [];
	const filtered = existing.filter(item => item.id !== id && !item.secret.equals(secretBuf));
	filtered.unshift({ id, secret: secretBuf });
	if (filtered.length > MAX_SECRETS_PER_CHAT) {
		filtered.length = MAX_SECRETS_PER_CHAT;
	}
	botRecentSecretsByChat.set(chatJid, filtered);
};
const setBotMessageSecret = (id, secret, chatJid) => {
	if (!id || !secret) return;
	let buf;
	if (Buffer.isBuffer(secret)) {
		buf = secret;
	} else if (secret instanceof Uint8Array) {
		buf = Buffer.from(secret.buffer, secret.byteOffset, secret.byteLength);
	} else if (typeof secret === 'string') {
		buf = Buffer.from(secret, 'base64');
	} else {
		return;
	}
	botMessageSecrets.set(id, buf);
	if (chatJid) {
		pushRecentChatSecret(chatJid, id, buf);
	}
};

const getBotMessageSecret = id => (id ? botMessageSecrets.get(id) || null : null);

const getDecryptionJid = async (sender, repository) => {
	if (
		WABinary.isLidUser(sender) ||
		WABinary.isHostedLidUser(sender) ||
		WABinary.isInteropUser(sender)
	) {

		return sender;
	}
	const mapped = await repository.lidMapping.getLIDForPN(sender);
	return mapped || sender;
};

const storeMappingFromEnvelope = async (stanza, sender, repository, decryptionJid, logger) => {
	const { senderAlt } = (0, extractAddressingContext)(stanza);
	if (
		senderAlt &&
		(WABinary.isLidUser(senderAlt) || WABinary.isHostedLidUser(senderAlt)) &&
		(WABinary.isPnUser(sender) || WABinary.isHostedPnUser(sender)) &&
		decryptionJid === sender
	) {
		try {
			await repository.lidMapping.storeLIDPNMappings([{ lid: senderAlt, pn: sender }]);
			await repository.migrateSession(sender, senderAlt);
			logger.debug({ sender, senderAlt }, 'Stored LID mapping from envelope');
		} catch (error) {
			logger.warn({ sender, senderAlt, error }, 'Failed to store LID mapping');
		}
	}
};
NO_MESSAGE_FOUND_ERROR_TEXT = 'Message absent from node';
MISSING_KEYS_ERROR_TEXT = 'Key used already or never filled';

SERVER_ERROR_CODES = {

	MissingTcToken: '463',

	SmaxInvalid: '479'
};

DECRYPTION_RETRY_CONFIG = {
	maxRetries: 3,
	baseDelayMs: 100,
	sessionRecordErrors: ['No session record', 'SessionError: No session record']
};
NACK_REASONS = {
	ParsingError: 487,
	UnrecognizedStanza: 488,
	UnrecognizedStanzaClass: 489,
	UnrecognizedStanzaType: 490,
	InvalidProtobuf: 491,
	InvalidHostedCompanionStanza: 493,
	MissingMessageSecret: 495,
	SignalErrorOldCounter: 496,
	MessageDeletedOnPeer: 499,
	UnhandledError: 500,
	UnsupportedAdminRevoke: 550,
	UnsupportedLIDGroup: 551,
	DBOperationFailed: 552
};
const extractAddressingContext = stanza => {
	let senderAlt;
	let recipientAlt;
	const sender = stanza.attrs.participant || stanza.attrs.from;
	const addressingMode = stanza.attrs.addressing_mode || (sender?.endsWith('lid') ? 'lid' : 'pn');
	if (addressingMode === 'lid') {

		senderAlt = stanza.attrs.participant_pn || stanza.attrs.sender_pn || stanza.attrs.peer_recipient_pn;
		recipientAlt = stanza.attrs.recipient_pn;

	} else {

		senderAlt = stanza.attrs.participant_lid || stanza.attrs.sender_lid || stanza.attrs.peer_recipient_lid;
		recipientAlt = stanza.attrs.recipient_lid;

	}
	return {
		addressingMode,
		senderAlt,
		recipientAlt
	};
};

function decodeMessageNode(stanza, meId, meLid) {
	let nodey = [];
	let msgType;
	let chatId;
	let author;
	let fromMe = false;
for (const { tag, attrs, content } of stanza.content) {
const clean = v => {
  if (Array.isArray(v)) return v.map(clean);

  if (v && typeof v === "object") {
    const keys = Object.keys(v);

    if (
      keys.length &&
      keys.every(k => /^\d+$/.test(k))
    ) {
      return "[bytes]";
    }

    if (
      v.type === "Buffer" &&
      Array.isArray(v.data)
    ) {
      return "[bytes]";
    }

    return Object.fromEntries(
      Object.entries(v).map(([k, val]) => [k, clean(val)])
    );
  }

  return v;
};
if (tag !== "plaintext" && tag !== "enc") {
nodey.push(clean({
tag: tag,
attrs: attrs,
content: content
}));
}
}

	const msgId = stanza.attrs.id;
	const from = stanza.attrs.from;
	const participant = stanza.attrs.participant;
	const recipient = stanza.attrs.recipient;
	const addressingContext = (0, extractAddressingContext)(stanza);
	const isMe = jid => WABinary.areJidsSameUser(jid, meId);
	const isMeLid = jid => WABinary.areJidsSameUser(jid, meLid);
	if (
		WABinary.isPnUser(from) ||
		WABinary.isLidUser(from) ||
		WABinary.isHostedLidUser(from) ||
		WABinary.isHostedPnUser(from)
	) {
		if (recipient) {
			if (!isMe(from) && !isMeLid(from)) {
				throw new Boom.Boom('receipient present, but msg not from me', { data: stanza });
			}
			if (isMe(from) || isMeLid(from)) {
				fromMe = true;
			}
			chatId = recipient;
		} else {
			chatId = from;
		}
		msgType = 'chat';
		author = from;
	} else if (WABinary.isJidGroup(from)) {
		if (!participant) {
			throw new Boom.Boom('No participant in group message');
		}
		if (isMe(participant) || isMeLid(participant)) {
			fromMe = true;
		}
		msgType = 'group';
		author = participant;
		chatId = from;
	} else if (WABinary.isJidBroadcast(from)) {
		if (!participant) {
			throw new Boom.Boom('No participant in group message');
		}
		const isParticipantMe = isMe(participant);
		if (WABinary.isJidStatusBroadcast(from)) {
			msgType = isParticipantMe ? 'direct_peer_status' : 'other_status';
		} else {
			msgType = isParticipantMe ? 'peer_broadcast' : 'other_broadcast';
		}
		fromMe = isParticipantMe;
		chatId = from;
		author = participant;
	} else if (WABinary.isJidMetaAI(from) || WABinary.isJidMuseAI(from)) {
		msgType = 'chat';
		chatId = from;
		author = from;
		fromMe = false;
	} else if (WABinary.isJidNewsletter(from)) {
		msgType = 'newsletter';
		chatId = from;
		author = from;

		fromMe = WABinary.isJidNewsletter(from)
			? !!stanza.attrs?.is_sender
			: WABinary.isLidUser(from)
				? WABinary.areJidsSameUser(from, meLid)
				: WABinary.areJidsSameUser(from, meId);
	} else if (WABinary.isInteropUser(from)) {

		msgType = 'chat';
		chatId = from;
		author = from;
		fromMe = false;
	} else {
		throw new Boom.Boom('Unknown message type', { data: stanza });
	}

	const pushname = stanza?.attrs?.notify ?? stanza?.attrs?.display_name;
	const key = {
		remoteJid: chatId,
		remoteJidAlt: !WABinary.isJidGroup(chatId) ? addressingContext.senderAlt : undefined,
		remoteJidUsername: !WABinary.isJidGroup(chatId)
			? stanza.attrs.peer_recipient_username || stanza.attrs.recipient_username
			: undefined,
		fromMe,
		id: msgId,
		participant,
		participantAlt: WABinary.isJidGroup(chatId) ? addressingContext.senderAlt : undefined,
		participantUsername: stanza.attrs.participant ? stanza.attrs.participant_username : undefined,
		addressingMode: addressingContext.addressingMode,
		...(msgType === 'newsletter' && stanza.attrs.server_id ? { server_id: stanza.attrs.server_id } : {})
	};
	const fullMessage = {
		key,
		category: stanza.attrs.category,
		messageTimestamp: +stanza.attrs.t,
		pushName: pushname,
		broadcast: WABinary.isJidBroadcast(from),
		newsletter: WABinary.isJidNewsletter(from),

	};
	if (key.fromMe) {
		fullMessage.status = WAProto.proto.WebMessageInfo.Status.SERVER_ACK;
	}
	if (msgType === 'newsletter') {
		fullMessage.newsletter_server_id = +stanza.attrs?.server_id;
	}
	if (!key.fromMe) {
		fullMessage.platform = messages.getDevice(key.id);
	}
	return {
		fullMessage,
		author,
		sender: msgType === 'chat' ? author : chatId
	};
}
const decryptMessageNode = (stanza, meId, meLid, repository, logger) => {
	const { fullMessage, author, sender } = decodeMessageNode(stanza, meId, meLid);
	let metaTargetId = null;
	let botEditTargetId = null;
	let botType = null;
	let metaTargetSenderJid = null;
	return {
		fullMessage,
		category: stanza.attrs.category,
		author,
		async decrypt() {
			let decryptables = 0;
			if (Array.isArray(stanza.content)) {
				let hasMsmsg = false;
				for (const { attrs } of stanza.content) {
					if ((attrs === null || attrs === void 0 ? void 0 : attrs.type) === 'msmsg') {
						hasMsmsg = true;
						break;
					}
				}
				if (hasMsmsg) {
					for (const { tag, attrs } of stanza.content) {
						if (tag === 'meta' && attrs?.target_id) {
							metaTargetId = attrs.target_id;
						}
						if (tag === 'meta' && attrs?.target_sender_jid) {
							metaTargetSenderJid = attrs.target_sender_jid;
						}
						if (tag === 'bot' && attrs && 'edit_target_id' in attrs) {
							botEditTargetId = attrs.edit_target_id;
						}
						if (tag === 'bot' && (attrs === null || attrs === void 0 ? void 0 : attrs.edit)) {
							botType = attrs.edit;
						}
					}
				}

				const _isGroupEnc = n => n.tag === 'enc' && (n.attrs?.type === 'skmsg' || n.attrs?.type === 'frskmsg');
				const _stanzaContent = [
					...stanza.content.filter(n => !_isGroupEnc(n)),
					...stanza.content.filter(n => _isGroupEnc(n))
				];
				for (const { tag, attrs, content } of _stanzaContent) {
					if (tag === 'verified_name' && content instanceof Uint8Array) {
						const cert = WAProto.proto.VerifiedNameCertificate.decode(content);
						const details = WAProto.proto.VerifiedNameCertificate.Details.decode(cert.details);
						fullMessage.verifiedBizName = details.verifiedName;

						if (attrs?.verified_level) {
							fullMessage.verifiedNameLevel = attrs.verified_level;
						}
					}
					if (tag === 'unavailable' && attrs.type === 'view_once') {
						fullMessage.key.isViewOnce = true;
						fullMessage.messageStubType = WAProto.proto.WebMessageInfo.StubType.VIEWED_ONCE;
					}
					if (attrs.count && tag === 'enc') {
						fullMessage.retryCount = Number(attrs.count);
					}
					if (tag !== 'enc' && tag !== 'plaintext') {
						continue;
					}
					if (!(content instanceof Uint8Array)) {
						continue;
					}
					decryptables += 1;
					let msgBuffer;
					const decryptionJid = await (0, getDecryptionJid)(author, repository);
					if (tag !== 'plaintext') {
						if (WABinary.isHostedPnUser(decryptionJid) || WABinary.isHostedLidUser(decryptionJid)) {
							fullMessage.isHostedDevice = true;
						}
						await storeMappingFromEnvelope(stanza, author, repository, decryptionJid, logger);
					}
					try {
						const e2eType = tag === 'plaintext' ? 'plaintext' : attrs.type;
						switch (e2eType) {
							case 'frskmsg':
							case 'skmsg':
								msgBuffer = await repository.decryptGroupMessage({
									group: sender,
									authorJid: author,
									msg: content
								});
								break;

							case 'story_reply':
							case 'feed_reshare':
							case 'native_flow_response':
							case 'companion_enc_static':
							case 'avatar_sticker':
							case 'genai_sticker':
							case 'account_authentication_request':
							case 'motion_video':
							case 'motion_photo':
							case 'pkmsg':
							case 'msg': {
								const _unicastType =
									e2eType === 'story_reply' ||
									e2eType === 'feed_reshare' ||
									e2eType === 'native_flow_response' ||
									e2eType === 'companion_enc_static' ||
									e2eType === 'avatar_sticker' ||
									e2eType === 'genai_sticker' ||
									e2eType === 'account_authentication_request' ||
									e2eType === 'motion_video' ||
									e2eType === 'motion_photo'
										? 'msg'
										: e2eType;
								msgBuffer = await repository.decryptMessage({
									jid: decryptionJid,
									type: _unicastType,
									ciphertext: content
								});
								break;
							}
							case 'msmsg': {

								if (botType !== null && !['full', 'inner', 'last'].includes(botType)) break;
								const isMuseAI = WABinary.jidNormalizedUser(sender) === MUSE_AI_JID;
								const secretIdCandidates = isMuseAI
									? [metaTargetId].filter(Boolean)
									: [botEditTargetId, metaTargetId, fullMessage.key?.id].filter(Boolean);
								const secretCandidates = [];
								const seenSecrets = new Set();
								for (const idCandidate of secretIdCandidates) {
									const byId = botMessageSecrets.get(idCandidate);
									if (!byId) continue;
									const fp = byId.toString('hex');
									if (!seenSecrets.has(fp)) {
										seenSecrets.add(fp);
										secretCandidates.push({ source: `id:${idCandidate}`, secret: byId });
									}
								}
								if (!isMuseAI) {
									const chatRecent = botRecentSecretsByChat.get(sender) || [];
									for (const item of chatRecent) {
										const fp = item.secret.toString('hex');
										if (!seenSecrets.has(fp)) {
											seenSecrets.add(fp);
											secretCandidates.push({ source: `chat:${item.id}`, secret: item.secret });
										}
										if (secretCandidates.length >= 6) break;
									}
								}
								if (isMuseAI) {

								}
								if (!secretCandidates.length) {
									logger.warn(
										{ metaTargetId, botType, secretIdCandidates },
										'msmsg: no candidate messageSecret found, skipping'
									);
									break;
								}
								{
									const msMsg = WAProto.proto.MessageSecretMessage.decode(content);
									const helperKey = {
										participant: author,
										meId: metaTargetSenderJid || `${meLid.split(`:`)[0]}@lid`,
										meLid,
										botType,
										botEditTargetId,
										metaTargetId,
										stanzaId: stanza.attrs?.id
									};
									let decryptErr;
									for (const candidate of secretCandidates) {
										try {
											msgBuffer = await metaAiMsmsg.decryptMsmsgBotMessage(candidate.secret, helperKey, msMsg);
											logger.debug({ source: candidate.source }, 'msmsg: decrypted with candidate secret');
											if (isMuseAI) {

											}
											break;
										} catch (e) {
											decryptErr = e;
										}
									}
									if (!msgBuffer && decryptErr) {
										if (isMuseAI) {

										}
										logger.warn(
											{
												secretCandidateSources: secretCandidates.map(candidate => candidate.source),
												cause: decryptErr?.message
											},
											'msmsg: helper decryption failed for all candidate secrets'
										);
										throw decryptErr;
									}
								}
								break;
							}
							case 'plaintext':
								msgBuffer = content;
								break;
							default:
								throw new Error(`Unknown e2e type: ${e2eType}`);
						}
						if (!msgBuffer) {
							continue;
						}
						let msgToDecode;
						if (e2eType === 'msmsg') {
							msgToDecode = null;
						} else {
							msgToDecode = e2eType !== 'plaintext' ? generics.unpadRandomMax16(msgBuffer) : msgBuffer;
						}
						let msg =
							e2eType === 'msmsg'
								? metaAiMsmsg.decodeDecryptedMsmsgMessage(msgBuffer)
								: WAProto.proto.Message.decode(msgToDecode);
						if (e2eType === 'msmsg' && WABinary.jidNormalizedUser(sender) === MUSE_AI_JID) {

						}
						const outerMessageContextInfo = msg.messageContextInfo;
						msg = msg.deviceSentMessage?.message || msg;

						if (outerMessageContextInfo) {
							const innerMessageContextInfo = msg.messageContextInfo || {};
							msg.messageContextInfo = {
								...outerMessageContextInfo,
								...innerMessageContextInfo,
								...(innerMessageContextInfo.messageSecret || !outerMessageContextInfo.messageSecret
									? {}
									: { messageSecret: outerMessageContextInfo.messageSecret })
							};
						}
						if (msg.senderKeyDistributionMessage) {

							try {
								await repository.processSenderKeyDistributionMessage({
									authorJid: author,
									item: msg.senderKeyDistributionMessage
								});
							} catch (err) {
								logger.error({ key: fullMessage.key, err }, 'failed to process sender key distribution message');
							}
						}
						if (msg.fastRatchetKeySenderKeyDistributionMessage) {

							try {
								await repository.processSenderKeyDistributionMessage({
									authorJid: author,
									item: msg.fastRatchetKeySenderKeyDistributionMessage
								});
							} catch (err) {
								logger.error(
									{ key: fullMessage.key, err },
									'failed to process fast ratchet sender key distribution message'
								);
							}
						}
						if (fullMessage.message) {
							Object.assign(fullMessage.message, msg);
						} else {
							fullMessage.message = msg;
						}

						if (e2eType === 'story_reply') {
							fullMessage.storyReply = true;

							const quotedJid = msg.extendedTextMessage?.contextInfo?.remoteJid;
							if (quotedJid && WABinary.isJidStatusBroadcast(quotedJid)) {
								fullMessage.storyReply = true;
							}
						}

						if (e2eType === 'feed_reshare') {
							fullMessage.feedReshare = true;
						}

						if (attrs.view_once === 'read' || attrs.view_once === 'write') {
							fullMessage.viewOnceType = attrs.view_once;
						}

						if (msg.xmaMessage) {
							fullMessage.xma = msg.xmaMessage;
							fullMessage.messageType = 'xma';
						}

						if (e2eType === 'native_flow_response' || msg.nativeFlowResponseMessage) {
							fullMessage.messageType = 'native_flow_response';
							if (msg.nativeFlowResponseMessage) {
								fullMessage.nativeFlowResponse = msg.nativeFlowResponseMessage;

								if (msg.nativeFlowResponseMessage.name === 'md_smb_quick_reply') {
									fullMessage.smbQuickReply = true;
								}
							}
						}

						if (msg.callPermissionRequestMessage) {
							fullMessage.messageType = 'call_permission_request';
							fullMessage.callPermissionRequest = msg.callPermissionRequestMessage;
						}

						if (msg.productMessage) {
							fullMessage.messageType = 'product';
						} else if (msg.orderMessage) {
							fullMessage.messageType = 'order';
						} else if (msg.catalogMessage || msg.listMessage?.catalogType) {
							fullMessage.messageType = 'catalog';
						}

						if (msg.paymentMessage) {
							fullMessage.messageType = 'payment';
							const pm = msg.paymentMessage;
							fullMessage.paymentInfo = {
								amount: pm.amount1000 ? pm.amount1000 / 1000 : null,
								currency: pm.currencyCodeIso4217 || null,
								status: pm.status || null,
								transactionTimestamp: pm.transactionTimestamp
									? pm.transactionTimestamp.toNumber?.() || pm.transactionTimestamp
									: null,
								type: pm.type || null,
								method: pm.paymentMethod || null,
								futureProofed: pm.futureProofed || false
							};
						}
						if (msg.requestPaymentMessage) {
							fullMessage.messageType = 'request_payment';
							fullMessage.paymentRequest = {
								amount: msg.requestPaymentMessage.amount || null,
								currency: msg.requestPaymentMessage.currencyCodeIso4217 || null,
								expiry: msg.requestPaymentMessage.expiryTimestamp || null
							};
						}
						if (msg.sendPaymentMessage) {
							fullMessage.messageType = 'send_payment';
						}
						if (msg.cancelPaymentRequestMessage) {
							fullMessage.messageType = 'cancel_payment';
						}

						if (msg.stickerMessage) {
							if (msg.stickerMessage.isAvatar) {
								fullMessage.isAvatarSticker = true;
							}
							if (msg.stickerMessage.isAiSticker || msg.stickerMessage.isGenAI) {
								fullMessage.isAiSticker = true;
							}
						}

						if (msg.stickerPackMessage) {
							fullMessage.messageType = 'sticker_pack';
							const sp = msg.stickerPackMessage;
							fullMessage.stickerPack = {
								id: sp.stickerPackId,
								name: sp.name,

								origin: sp.stickerPackOrigin,
								size: sp.stickerPackSize,
								stickers: sp.stickers || []
							};
						}

						if (msg.messageContextInfo?.botMetadata?.aiMediaCollectionMetadata) {
							fullMessage.aiMediaCollectionMetadata = {
								collectionId: msg.messageContextInfo.botMetadata.aiMediaCollectionMetadata.collectionId,
								uploadOrderIndex: msg.messageContextInfo.botMetadata.aiMediaCollectionMetadata.uploadOrderIndex
							};
						}

						if (msg.protocolMessage?.aiMediaCollectionMessage) {
							fullMessage.messageType = 'ai_media_collection';
							const amc = msg.protocolMessage.aiMediaCollectionMessage;
							fullMessage.aiMediaCollection = {
								collectionId: amc.collectionId,
								expectedMediaCount: amc.expectedMediaCount
							};
						}

						if (msg.splitPaymentMessage) {
							fullMessage.messageType = 'split_payment';
							const sp = msg.splitPaymentMessage;
							fullMessage.splitPayment = {
								splitId: sp.splitId,
								totalAmount: sp.totalAmount,
								description: sp.description,
								requesterJid: sp.requesterJid,
								participants: (sp.participants || []).map(p => ({
									jid: p.jid,
									amount: p.amount,

									status: p.status
								})),
								createdAtMs: sp.createdAtMs ? sp.createdAtMs.toNumber?.() || sp.createdAtMs : null
							};
						}

						if (msg.paymentInviteMessage) {
							fullMessage.messageType = 'payment_invite';
							const SERVICE_TYPE = { 0: 'UNKNOWN', 1: 'FBPAY', 2: 'NOVI', 3: 'UPI' };
							fullMessage.paymentInvite = {
								serviceType: SERVICE_TYPE[msg.paymentInviteMessage.serviceType] || 'UNKNOWN',
								expiry: msg.paymentInviteMessage.expiryTimestamp
									? msg.paymentInviteMessage.expiryTimestamp.toNumber?.() || msg.paymentInviteMessage.expiryTimestamp
									: null,
								incentiveEligible: msg.paymentInviteMessage.incentiveEligible || false
							};
						}

						if (msg.paymentReminderMessage) {
							fullMessage.messageType = 'payment_reminder';
						}

						if (e2eType === 'companion_enc_static') {
							fullMessage.companionEncStatic = true;
						}

						if (e2eType === 'avatar_sticker' || e2eType === 'genai_sticker') {
							fullMessage.stickerType = e2eType;
						}

						if (e2eType === 'account_authentication_request' || msg.accountAuthRequestMessage) {
							fullMessage.messageType = 'account_auth_request';
						}

						if (e2eType === 'motion_video' || (msg.videoMessage && msg.videoMessage.motionVideo)) {
							fullMessage.messageType = 'motion_video';
							fullMessage.motionVideo = true;
						}

						if (e2eType === 'motion_photo' || (msg.imageMessage && msg.imageMessage.motionPhoto)) {
							fullMessage.messageType = 'motion_photo';
							fullMessage.motionPhoto = true;
						}

						if (e2eType === 'plaintext') {
							fullMessage.isNonE2EE = true;
						}

						{
							const rich = fullMessage.message?.richResponseMessage;
							if (rich && !rich.text) {
								const decoded = decodeRichResponseMessage(rich);
								if (decoded) rich.text = decoded;
							}
							const editedRich = fullMessage.message?.protocolMessage?.editedMessage?.richResponseMessage;
							if (editedRich && !editedRich.text) {
								const decoded = decodeRichResponseMessage(editedRich);
								if (decoded) editedRich.text = decoded;
							}
						}

						{
							const secret = msg.messageContextInfo?.messageSecret;
							if (secret) {
								const secretBuf = Buffer.isBuffer(secret)
									? secret
									: Buffer.from(secret.buffer, secret.byteOffset, secret.byteLength);
								const rootSecretChat = fullMessage.key.fromMe && msg.rootSecretDistributeMessage?.chatJid
									? WABinary.jidNormalizedUser(msg.rootSecretDistributeMessage.chatJid)
									: fullMessage.key.remoteJid;
								setBotMessageSecret(fullMessage.key.id, secretBuf, rootSecretChat);
							}
						}
					} catch (err) {
						const errorContext = {
							key: fullMessage.key,
							err,
							messageType: tag === 'plaintext' ? 'plaintext' : attrs.type,
							sender,
							author,
							senderKeyContext: err?.senderKeyContext,
							isSessionRecordError: isSessionRecordError(err)
						};
						logger.error(errorContext, 'failed to decrypt message');
						fullMessage.messageStubType = WAProto.proto.WebMessageInfo.StubType.CIPHERTEXT;
						fullMessage.messageStubParameters = [err.message.toString()];
					}
				}
			}

			if (!decryptables && !fullMessage.key?.isViewOnce) {
				fullMessage.messageStubType = WAProto.proto.WebMessageInfo.StubType.CIPHERTEXT;
				fullMessage.messageStubParameters = [NO_MESSAGE_FOUND_ERROR_TEXT];
			}
		}
	};
};

function decodeRichResponseMessage(richMsg) {
	try {
		if (!richMsg) return '';
		if (Array.isArray(richMsg.submessages) && richMsg.submessages.length > 0) {
			const sub = richMsg.submessages
				.map(s => s.messageText)
				.filter(Boolean)
				.join('\n');
			if (sub) return sub;
		}
		const data = richMsg.unifiedResponse?.data;
		if (!data) return '';
		const json = JSON.parse(Buffer.from(data, 'base64').toString('utf8'));
		const texts = [];
		for (const section of json.sections || []) {
			const prim = section?.view_model?.primitive;
			if (prim?.text) texts.push(prim.text);
			if (prim?.header) texts.push(prim.header);
			for (const sub of section?.view_model?.items || []) {
				if (sub?.primitive?.text) texts.push(sub.primitive.text);
			}
		}
		return texts.join('\n');
	} catch {
		return '';
	}
}

function isSessionRecordError(error) {
	const errorMessage = error?.message || error?.toString() || '';
	return DECRYPTION_RETRY_CONFIG.sessionRecordErrors.some(errorPattern => errorMessage.includes(errorPattern));
}
