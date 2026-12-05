import { LRUCache } from 'lru-cache';
import Boom from '@hapi/boom';
import * as nodeCrypto from 'node:crypto';
import * as WAProto from '../../WAProto/index.js';
import * as Defaults from '../Defaults/index.js';
import * as Types from './types.js';
import * as Utils from './utils.js';
import * as jidDisplayNormalization from '../Utils/jid-display-normalization.js';
import * as makeMutex from '../Utils/make-mutex.js';
import * as offlineNodeProcessor from '../Utils/offline-node-processor.js';
import * as stanzaAck from '../Utils/stanza-ack.js';
import { CALL_SIGNAL_TAGS, getCallSignalContext, isPerDeviceReject } from '../Utils/call-signaling.js';
import * as tcTokenUtils from '../Utils/tc-token-utils.js';
import * as WABinary from '../WABinary/index.js';
import * as groups from './groups.js';
import * as signalStoreMaintenance from '../Utils/signal-store-maintenance.js';
import * as messagesSend from './messages-send.js';
import * as waCall from './wa-call.js';
import * as waCallMedia from './wa-call-media.js';
export { makeMessagesRecvSocket };

const MUSE_AI_JID = '1807055946647697@bot';
const isOfflineFlag = value => {
	if (value === true) return true;
	if (typeof value === 'number') return Number.isFinite(value) && value > 0;
	if (typeof value !== 'string' || value.length === 0) return false;
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed > 0 : value.toLowerCase() === 'true';
};

const makeMessagesRecvSocket = config => {
	const { logger, retryRequestDelayMs, maxMsgRetryCount, getMessage, shouldIgnoreJid, enableAutoSessionRecreation } =
		config;
	const sock = messagesSend.makeMessagesSocket(config);
	let waCallMediaManager;
	let waCallManager;
	const {
		ev,
		authState,
		ws,
		messageMutex,
		notificationMutex,
		receiptMutex,
		signalRepository,
		query,
		upsertMessage,
		sendMessageFromContent,
		resyncAppState,
		onUnexpectedError,
		assertSessions,
		sendNode,
		relayMessage,
		sendReceipt,
		uploadPreKeys,
		sendPeerDataOperationMessage,
		messageRetryManager,
		issuePrivacyTokens,
		getUSyncDevices,
		createParticipantNodes,
		newsletterServerIdCache,
		serverProps
	} = sock;
	if (messageRetryManager) {
		const disposeRetryManager = update => {
			if (update?.connection !== 'close') return;
			ev.off('connection.update', disposeRetryManager);
			messageRetryManager.dispose();
		};
		ev.on('connection.update', disposeRetryManager);
	}
	const getLIDForPN = signalRepository.lidMapping.getLIDForPN.bind(signalRepository.lidMapping);
	const getPNForLID = signalRepository.lidMapping.getPNForLID.bind(signalRepository.lidMapping);
	const getSelectiveRetryAliases = async jid => {
		const decoded = WABinary.jidDecode(jid);
		const users = new Set(decoded?.user ? [decoded.user] : []);
		try {
			const normalized = WABinary.jidNormalizedUser(jid);
			let alias;
			if (WABinary.isLidUser(normalized) || WABinary.isHostedLidUser(normalized)) {
				alias = await getPNForLID(normalized);
			} else if (WABinary.isPnUser(normalized) || WABinary.isHostedPnUser(normalized)) {
				alias = await getLIDForPN(normalized);
			}
			const aliasUser = alias ? WABinary.jidDecode(alias)?.user : undefined;
			if (aliasUser) users.add(aliasUser);
		} catch (error) {
			logger.debug({ jid, err: error }, 'selective retry PN/LID lookup failed');
		}
		return users;
	};
	const isSelectiveRetryAllowed = async (participantJid, selectiveInfo) => {
		const participant = WABinary.jidDecode(participantJid);
		if (!participant?.user || participant.device === undefined) return false;
		const participantUsers = await getSelectiveRetryAliases(participantJid);
		for (const allowedJid of selectiveInfo?.deviceJids || []) {
			const allowed = WABinary.jidDecode(allowedJid);
			if (!allowed?.user || allowed.device !== participant.device) continue;
			const allowedUsers = await getSelectiveRetryAliases(allowedJid);
			for (const user of participantUsers) {
				if (allowedUsers.has(user)) return true;
			}
		}
		return false;
	};

	const socketCreatedAt = Math.floor(Date.now() / 1000);
	const callCreatorById = new LRUCache({ max: 2048, ttl: Defaults.DEFAULT_CACHE_TTLS.CALL_SESSION * 1000 });
	let isConnected = false;

	const retryMutex = makeMutex.makeMutex();
	const incomingMessageMutex = makeMutex.makeKeyedMutex();
	const msgRetryCache = config.msgRetryCounterCache || new LRUCache({
		max: 10000,
		ttl: Defaults.DEFAULT_CACHE_TTLS.MSG_RETRY * 1000
	});
	const callOfferCache = config.callOfferCache || new LRUCache({
		max: 1024,
		ttl: Defaults.DEFAULT_CACHE_TTLS.CALL_OFFER * 1000
	});
	const callSignalDedupCache = new LRUCache({ max: 1024, ttl: 3000 });
	const placeholderResendCache = config.placeholderResendCache || new LRUCache({
		max: 10000,
		ttl: Defaults.DEFAULT_CACHE_TTLS.MSG_RETRY * 1000
	});
	const identityAssertDebounce = new LRUCache({ max: 2048, ttl: 5000 });
	const deleteCacheEntry = async (cache, key) => {
		if (typeof cache.del === 'function') return cache.del(key);
		return cache.delete(key) ? 1 : 0;
	};
	let sendActiveReceipts = false;
	const fetchMessageHistory = async (count, oldestMsgKey, oldestMsgTimestamp) => {
		if (!authState.creds.me?.id) {
			throw new Boom.Boom('Not authenticated');
		}
		const pdoMessage = {
			historySyncOnDemandRequest: {
				chatJid: oldestMsgKey.remoteJid,
				oldestMsgFromMe: oldestMsgKey.fromMe,
				oldestMsgId: oldestMsgKey.id,
				oldestMsgTimestampMs: oldestMsgTimestamp,
				onDemandMsgCount: count
			},
			peerDataOperationRequestType: WAProto.proto.Message.PeerDataOperationRequestType.HISTORY_SYNC_ON_DEMAND
		};
		return sendPeerDataOperationMessage(pdoMessage);
	};
	const requestPlaceholderResend = async (messageKey, msgData) => {
		if (!authState.creds.me?.id) {
			throw new Boom.Boom('Not authenticated');
		}
		if (await placeholderResendCache.get(messageKey?.id)) {
			logger.debug({ messageKey }, 'already requested resend');
			return;
		} else {

			await placeholderResendCache.set(messageKey?.id, msgData || true);
		}
		await Utils.delay(2000);
		if (!(await placeholderResendCache.get(messageKey?.id))) {
			logger.debug({ messageKey }, 'message received while resend requested');
			return 'RESOLVED';
		}
		const pdoMessage = {
			placeholderMessageResendRequest: [
				{
					messageKey
				}
			],
			peerDataOperationRequestType: WAProto.proto.Message.PeerDataOperationRequestType.PLACEHOLDER_MESSAGE_RESEND
		};
		setTimeout(async () => {
			if (await placeholderResendCache.get(messageKey?.id)) {
				logger.debug({ messageKey }, 'PDO message without response after 8 seconds. Phone possibly offline');
				await deleteCacheEntry(placeholderResendCache, messageKey?.id);
			}
		}, 8000);
		return sendPeerDataOperationMessage(pdoMessage);
	};

	const requestWaffleNonce = async () => {
		if (!authState.creds.me?.id) {
			throw new Boom.Boom('Not authenticated');
		}
		return sendPeerDataOperationMessage({
			peerDataOperationRequestType: WAProto.proto.Message.PeerDataOperationRequestType.WAFFLE_LINKING_NONCE_FETCH
		});
	};

	const requestCompanionCanonicalNonce = async registrationTraceId => {
		if (!authState.creds.me?.id) {
			throw new Boom.Boom('Not authenticated');
		}
		return sendPeerDataOperationMessage({
			companionCanonicalUserNonceFetchRequest: registrationTraceId ? { registrationTraceId } : {},
			peerDataOperationRequestType:
				WAProto.proto.Message.PeerDataOperationRequestType.COMPANION_CANONICAL_USER_NONCE_FETCH
		});
	};

	const requestCompanionMetaNonce = async () => {
		if (!authState.creds.me?.id) {
			throw new Boom.Boom('Not authenticated');
		}
		return sendPeerDataOperationMessage({
			peerDataOperationRequestType: WAProto.proto.Message.PeerDataOperationRequestType.COMPANION_META_NONCE_FETCH
		});
	};

	const handleMexNotification = async node => {
		const updateNodes = WABinary.getBinaryNodeChildren(node, 'update');
		if (!updateNodes.length) {
			logger.debug({ node }, 'mex notification with no update children');
			return;
		}
		for (const updateNode of updateNodes) {
			const opName = updateNode.attrs?.op_name;
			if (!opName) continue;
			let payload;
			try {
				const raw = updateNode.content?.text ?? updateNode.content?.toString?.();
				payload = raw ? JSON.parse(raw) : null;
			} catch (e) {
				logger.error({ err: e, opName }, 'failed to parse mex update payload');
				continue;
			}
			if (!payload?.data) {
				logger.debug({ opName }, 'mex update with no data field');
				continue;
			}
			const d = payload.data;
			switch (opName) {
				case 'NotificationNewsletterUpdate': {

					const upd = d.xwa2_notify_newsletter_on_metadata_update;
					if (upd?.id) {
						ev.emit('newsletter-settings.update', {
							id: upd.id,
							update: upd.thread_metadata?.settings ?? {}
						});
					}
					break;
				}
				case 'NotificationNewsletterJoin': {

					const upd = d.xwa2_notify_newsletter_on_join;
					if (upd?.id) {
						ev.emit('newsletter-participants.update', {
							id: upd.id,
							author: node.attrs.from,
							user: WABinary.jidNormalizedUser(node.attrs.from),
							new_role: upd.viewer_metadata?.role ?? 'SUBSCRIBER',
							action: 'join',
							metadata: upd.thread_metadata
						});
					}
					break;
				}
				case 'NotificationNewsletterMuteChange': {

					const upd = d.xwa2_notify_newsletter_on_mute_change;
					if (upd?.id) {
						ev.emit('newsletter-settings.update', {
							id: upd.id,
							update: { mute: upd.mute }
						});
					}
					break;
				}
				case 'NotificationNewsletterUserSettingChange': {

					const upd = d.xwa2_notify_newsletter_on_user_setting_change;
					if (upd?.id && upd.setting) {
						ev.emit('newsletter-settings.update', {
							id: upd.id,
							update: { userSetting: upd.setting }
						});
					}
					break;
				}
				case 'NotificationNewsletterAdminPromote': {

					const upd = d.xwa2_notify_newsletter_on_admin_promote;
					if (upd?.id) {
						ev.emit('newsletter-participants.update', {
							id: upd.id,
							author: node.attrs.from,
							user: upd.user,
							new_role: 'ADMIN',
							action: 'promote'
						});
					}
					break;
				}
				case 'NotificationGroupMemberLinkPropertyUpdate': {

					const upd = d.xwa2_notify_group_on_prop_change;
					if (upd?.id && upd.properties?.member_link_mode !== undefined) {
						ev.emit('groups.update', [
							{
								id: upd.id,
								memberAddMode: upd.properties.member_link_mode
							}
						]);
					}
					break;
				}
				case 'NotificationGroupLimitSharingPropertyUpdate': {

					const upd = d.xwa2_notify_group_on_prop_change;
					if (upd?.id && upd.properties?.limit_sharing !== undefined) {
						ev.emit('groups.update', [
							{
								id: upd.id,
								limitSharing: upd.properties.limit_sharing
							}
						]);
					}
					break;
				}
				case 'NotificationGroupMemberShareGroupHistoryModePropertyUpdate': {

					const upd = d.xwa2_notify_group_on_prop_change;
					if (upd?.id && upd.properties?.member_share_group_history_mode !== undefined) {
						ev.emit('groups.update', [
							{
								id: upd.id,
								memberShareHistoryMode: upd.properties.member_share_group_history_mode
							}
						]);
					}
					break;
				}
				default:
					logger.debug({ opName, from: node.attrs.from }, 'unhandled mex op');
			}
		}
	};

	const handleNewsletterNotification = async node => {
		const from = node.attrs.from;
		const child = WABinary.getAllBinaryNodeChildren(node)[0];
		const author = node.attrs.participant;
		logger.info({ from, child }, 'got newsletter notification');
		switch (child.tag) {
			case 'reaction':
				const reactionUpdate = {
					id: from,
					server_id: child.attrs.message_id,
					reaction: {
						code: WABinary.getBinaryNodeChildString(child, 'reaction'),
						count: 1
					}
				};
				ev.emit('newsletter.reaction', reactionUpdate);
				break;
			case 'view':
				const viewUpdate = {
					id: from,
					server_id: child.attrs.message_id,
					count: parseInt(child.content?.toString() || '0', 10)
				};
				ev.emit('newsletter.view', viewUpdate);
				break;
			case 'participant':
				const participantUpdate = {
					id: from,
					author,
					user: child.attrs.jid,
					action: child.attrs.action,
					new_role: child.attrs.role
				};
				ev.emit('newsletter-participants.update', participantUpdate);
				break;
			case 'update':
				const settingsNode = WABinary.getBinaryNodeChild(child, 'settings');
				if (settingsNode) {
					const update = {};
					const nameNode = WABinary.getBinaryNodeChild(settingsNode, 'name');
					if (nameNode?.content) update.name = nameNode.content.toString();
					const descriptionNode = WABinary.getBinaryNodeChild(settingsNode, 'description');
					if (descriptionNode?.content) update.description = descriptionNode.content.toString();
					ev.emit('newsletter-settings.update', {
						id: from,
						update
					});
				}
				break;
			case 'message': {
				const viewCount = child.attrs.view_count !== undefined ? +child.attrs.view_count : undefined;
				const impressionCount = child.attrs.impression_count !== undefined ? +child.attrs.impression_count : undefined;
				const plaintextNode = WABinary.getBinaryNodeChild(child, 'plaintext');
				if (plaintextNode?.content) {
					try {
						const contentBuf =
							typeof plaintextNode.content === 'string'
								? Buffer.from(plaintextNode.content, 'binary')
								: Buffer.from(plaintextNode.content);
						const messageProto = WAProto.proto.Message.decode(contentBuf).toJSON();
						const fullMessage = WAProto.proto.WebMessageInfo.fromObject({
							key: {
								remoteJid: from,
								id: child.attrs.message_id || child.attrs.server_id,

								fromMe: false
							},
							message: messageProto,
							messageTimestamp: +child.attrs.t
						}).toJSON();

						if (viewCount !== undefined) fullMessage.views = viewCount;
						if (impressionCount !== undefined) fullMessage.impressions = impressionCount;
						await upsertMessage(fullMessage, 'append');
						logger.info('Processed plaintext newsletter message');
					} catch (error) {
						logger.error({ error }, 'Failed to decode plaintext newsletter message');
					}
				}
				break;
			}
			case 'live_updates': {

				const messagesNode = WABinary.getBinaryNodeChild(child, 'messages');
				const msgTs = messagesNode?.attrs?.t ? +messagesNode.attrs.t : undefined;
				for (const msgNode of WABinary.getBinaryNodeChildren(messagesNode ?? child, 'message')) {
					const serverId = msgNode.attrs.server_id;
					const fwdNode = WABinary.getBinaryNodeChild(msgNode, 'forwards_count');
					const forwardsCount = fwdNode?.attrs?.count !== undefined ? +fwdNode.attrs.count : undefined;
					const reactionsNode = WABinary.getBinaryNodeChild(msgNode, 'reactions');
					const reactions = WABinary.getBinaryNodeChildren(reactionsNode ?? msgNode, 'reaction').map(r => ({
						code: r.attrs.code,
						count: +r.attrs.count
					}));
					ev.emit('newsletter.live-update', {
						id: from,
						server_id: serverId,
						timestamp: msgTs,
						forwardsCount,
						reactions
					});
				}
				break;
			}
			case 'pin': {
				const pinnedServerId = child.attrs.message_id || child.attrs.server_id;
				const isPinned = child.attrs.action !== 'unpin';
				ev.emit('newsletter.pin', {
					id: from,
					server_id: pinnedServerId,
					pinned: isPinned
				});

				ev.emit('newsletters.update', [{ id: from, pinnedMessage: isPinned ? pinnedServerId : null }]);
				break;
			}
			case 'category':
				ev.emit('newsletter-settings.update', {
					id: from,
					update: { category: child.attrs.value || child.content?.toString() }
				});
				break;
			case 'invite':
				ev.emit('newsletter.invite', {
					id: from,
					inviteCode: child.attrs.code,
					inviter: child.attrs.jid || author,
					role: child.attrs.role || 'SUBSCRIBER'
				});
				break;
			default:
				logger.warn({ node }, 'Unknown newsletter notification');
				break;
		}
	};

	const handleNewsletterStatus = async node => {
		const { id, from, server_id, t, is_sender, offline, type, edit } = node.attrs;
		const serverId = server_id ? +server_id : undefined;
		const timestamp = t ? +t : undefined;
		const isSender = is_sender === 'true';
		const offlineIndex = offline !== undefined ? +offline : undefined;

		if (id && serverId != null) {
			newsletterServerIdCache?.set(id, serverId);
		}

		const metaNode = WABinary.getBinaryNodeChild(node, 'meta');
		const meta = metaNode
			? {
					...(metaNode.attrs.msg_edit_t ? { editedAt: +metaNode.attrs.msg_edit_t } : {}),
					...(metaNode.attrs.original_msg_t ? { originalTimestamp: +metaNode.attrs.original_msg_t } : {}),
					...(metaNode.attrs.interaction_type ? { interactionType: metaNode.attrs.interaction_type } : {}),
					...(metaNode.attrs.parent_server_id ? { parentServerId: +metaNode.attrs.parent_server_id } : {}),
					...(metaNode.attrs.response_server_id ? { responseServerId: +metaNode.attrs.response_server_id } : {})
				}
			: undefined;

		const viewsNode = WABinary.getBinaryNodeChild(node, 'views_count');
		const viewsCount = viewsNode?.attrs?.count !== undefined ? +viewsNode.attrs.count : undefined;
		const responsesNode = WABinary.getBinaryNodeChild(node, 'responses_count');
		const responsesCount = responsesNode?.attrs?.count !== undefined ? +responsesNode.attrs.count : undefined;
		const reactionsNode = WABinary.getBinaryNodeChild(node, 'reactions');
		const reactionCounts = WABinary.getBinaryNodeChildren(reactionsNode ?? { content: [] }, 'reaction').map(
			r => ({ code: r.attrs.code, count: +r.attrs.count })
		);

		let content = null;
		let mediaType = undefined;

		if (type === 'reaction') {
			const reactionNode = WABinary.getBinaryNodeChild(node, 'reaction');
			content = { type: 'reaction', code: reactionNode?.attrs?.code };
		} else if (type === 'text' || type === 'media') {
			const plaintextNode = WABinary.getBinaryNodeChild(node, 'plaintext');
			if (type === 'media') mediaType = plaintextNode?.attrs?.mediatype;
			if (edit === '7' || edit === '8') {
				content = { type: 'revoke', edit };
			} else if (plaintextNode?.content) {
				try {
					const buf = Buffer.isBuffer(plaintextNode.content)
						? plaintextNode.content
						: Buffer.from(plaintextNode.content);
					const message = WAProto.proto.Message.decode(buf).toJSON();
					content = { type, message, ...(mediaType ? { mediaType } : {}) };
				} catch (err) {
					logger.error({ err }, 'Failed to decode newsletter status plaintext');
					content = { type, raw: true, ...(mediaType ? { mediaType } : {}) };
				}
			}
		}

		const ackType = type === 'reaction' ? 'reaction' : edit ? 'revoke' : type;
		await sendNode({
			tag: 'ack',
			attrs: { id, to: from, class: 'status', type: ackType || 'text' },
			content: undefined
		});

		ev.emit('newsletter.status', {
			id: from,
			messageId: id,
			serverId,
			timestamp,
			isSender,
			...(offlineIndex !== undefined ? { offlineIndex } : {}),
			...(meta ? { meta } : {}),
			...(viewsCount !== undefined ? { viewsCount } : {}),
			...(responsesCount !== undefined ? { responsesCount } : {}),
			...(reactionCounts.length ? { reactionCounts } : {}),
			content
		});
	};
	const sendMessageAck = async (node, errorCode) => {

		const stanza = stanzaAck.buildAckStanza(node, errorCode, authState.creds.me?.id);
		logger.debug({ recv: { tag: node.tag, attrs: node.attrs }, sent: stanza.attrs }, 'sent ack');
		await sendNode(stanza);
	};

	const sendCallNode = async (stanza, timeoutMs = config.defaultQueryTimeoutMs || Defaults.DEFAULT_CONNECTION_CONFIG.defaultQueryTimeoutMs, options = {}) => {
		const id = stanza.attrs.id || Utils.generateMessageID();
		stanza.attrs.id = id;
		let timer;
		let settled = false;
		let resolveAck;
		let rejectAck;
		const cleanup = () => {
			if (timer) clearTimeout(timer);
			ws.off('CB:ack', onAck);
			ws.off(`${Defaults.DEF_TAG_PREFIX}${id}`, onAck);
			ev.off('connection.update', onConnectionUpdate);
		};
		const finish = (error, ack) => {
			if (settled) return;
			settled = true;
			cleanup();
			if (error) rejectAck(error);
			else resolveAck(ack);
		};
		const onAck = node => {

			if (node?.tag !== 'ack' || String(node.attrs?.id || '') !== String(id)) return;
			if (node.attrs.error || node.attrs.type === 'error') {
				const errorChild = WABinary.getBinaryNodeChild(node, 'error');
				const errorCode = String(node.attrs.error || errorChild?.attrs?.code || node.attrs.code || node.attrs.type);
				if (!options.nonFatalErrors?.includes(errorCode)) {
					const actionNode = Array.isArray(stanza.content) ? stanza.content.find(child => child && typeof child === 'object' && typeof child.tag === 'string') : undefined;
					const isGroupCall = !!actionNode?.attrs?.['group-jid'] || String(stanza.attrs?.to || '').endsWith('@call');
					const error = new Error(`WhatsApp rejected call stanza ${id} (${errorCode}).`);
					error.code = isGroupCall ? 'WHATSAPP_GROUP_CALL_REJECTED' : 'WHATSAPP_CALL_REJECTED';
					error.data = {
						id,
						errorCode,
						groupJid: actionNode?.attrs?.['group-jid'],
						callId: actionNode?.attrs?.['call-id'],
						to: stanza.attrs?.to
					};

					finish(error);
					return;
				}
			}

			finish(undefined, node);
		};
		const onConnectionUpdate = update => {
			if (update?.connection === 'close') {
				finish(update.lastDisconnect?.error || new Error(`Connection closed while waiting for call ACK ${id}`));
			}
		};
		const ackPromise = new Promise((resolve, reject) => {
			resolveAck = resolve;
			rejectAck = reject;
		});
		ackPromise.catch(() => {});
		ws.on('CB:ack', onAck);
		ws.on(`${Defaults.DEF_TAG_PREFIX}${id}`, onAck);
		ev.on('connection.update', onConnectionUpdate);
		if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
			timer = setTimeout(() => {
				const actionNode = Array.isArray(stanza.content) ? stanza.content.find(child => child && typeof child === 'object' && typeof child.tag === 'string') : undefined;
				const error = new Error(`Timed out waiting for WhatsApp call ACK ${id} after ${timeoutMs}ms`);
				error.code = 'WHATSAPP_CALL_ACK_TIMEOUT';
				error.data = {
					id,
					timeoutMs,
					action: actionNode?.tag,
					callId: actionNode?.attrs?.['call-id'],
					to: stanza.attrs?.to,
					isGroup: !!actionNode?.attrs?.['group-jid'] ||
					String(stanza.attrs?.to || '').endsWith('@call') ||
					(Array.isArray(actionNode?.content) && actionNode.content.some(child => child?.tag === 'group_info'))
				};
				finish(error);
			}, timeoutMs);
		}
		try {
			await sendNode(stanza);
			const ack = await ackPromise;
			try {
				await waCallMediaManager?.handleAck(stanza, ack);
			} catch (mediaError) {
				logger.debug({ mediaError, id }, 'call media ACK processing failed');
			}
			const actionNode = Array.isArray(stanza.content) ? stanza.content.find(child => child && typeof child === 'object' && typeof child.tag === 'string') : undefined;
			if (actionNode?.tag === 'offer' && String(stanza.attrs?.to || '').endsWith('@call')) {
				const findGroupInfo = node => {
					if (!node || typeof node !== 'object') return null;
					if (node.tag === 'group_info') return node;
					for (const child of WABinary.getAllBinaryNodeChildren(node)) {
						const found = findGroupInfo(child);
						if (found) return found;
					}
					return null;
				};
				const groupInfoNode = findGroupInfo(ack);
				if (groupInfoNode) {
					try {
						const transactionId = Number(groupInfoNode.attrs?.['transaction-id'] ?? ack.attrs?.['transaction-id'] ?? 0);
						await sendGroupCallRekey(actionNode.attrs['call-id'], actionNode.attrs['call-creator'], transactionId, groupInfoNode);
					} catch (rekeyError) {
						logger.warn({ callId: actionNode.attrs?.['call-id'], rekeyError }, 'failed to distribute group-call key from offer ACK');
					}
				}
			}
			return ack;
		} catch (error) {
			finish(error);
			throw error;
		}
	};

	const generateCallStanzaId = () => nodeCrypto.randomBytes(16).toString('hex').toUpperCase();
	const getCallCreatorJid = () => authState.creds.me?.lid || authState.creds.me?.id;
	const getGroupCallCreatorJid = async () => {
		const ownJid = authState.creds.me?.id;
		const ownLid = authState.creds.me?.lid;
		if (!ownJid) return ownLid;
		const ownDevice = WABinary.jidDecode(ownJid);
		const ownLidDecoded = WABinary.jidDecode(ownLid);
		if (ownLidDecoded?.user && ownLidDecoded.server) {
			return WABinary.jidEncode(ownLidDecoded.user, ownLidDecoded.server, ownDevice?.device ?? ownLidDecoded.device ?? 0);
		}
		return ownJid;
	};
	const resolveCallPeerJid = async jid => {
		const normalized = WABinary.jidNormalizedUser(jid);
		if (WABinary.isPnUser(normalized) || WABinary.isHostedPnUser(normalized)) {
			const lid = await getLIDForPN(normalized);
			if (lid) return WABinary.jidNormalizedUser(lid);
		}
		return normalized;
	};
	const normalizeCallDeviceJid = jid => {
		const decoded = WABinary.jidDecode(jid);
		if (!decoded?.user || !decoded.server) return null;
		if (decoded.device === 99 && decoded.server !== 'hosted' && decoded.server !== 'hosted.lid') return null;
		return WABinary.jidEncode(decoded.user, decoded.server, decoded.device ?? 0);
	};
	const isLidCallJid = jid => WABinary.isLidUser(jid) || WABinary.isHostedLidUser(jid);
	const sharesCallAccount = (left, right) => [...left].some(user => right.has(user));

	const decodeGroupCallAddress = jid => {
		const decoded = WABinary.jidDecode(jid);
		if (!decoded?.user || !decoded.server) return null;
		const encodedDevice = /^(\d+)\.(\d+)$/.exec(decoded.user);
		return {
			user: encodedDevice ? encodedDevice[1] : decoded.user,
			server: decoded.server === 'c.us' ? 's.whatsapp.net' : decoded.server,
			device: decoded.device ?? (encodedDevice ? Number(encodedDevice[2]) : undefined)
		};
	};

	const canonicalizeGroupCallServer = server => {
		if (server === 'hosted') return 's.whatsapp.net';
		if (server === 'hosted.lid') return 'lid';
		if (server === 'c.us') return 's.whatsapp.net';
		return server;
	};
	const groupCallAccountKey = jid => {
		const address = decodeGroupCallAddress(jid);
		return address ? `${address.user}@${canonicalizeGroupCallServer(address.server)}` : null;
	};

	const resolveGroupCallLidJid = async jid => {
		const address = decodeGroupCallAddress(jid);
		if (!address) return null;
		if (isLidCallJid(jid)) {
			return WABinary.jidEncode(address.user, address.server, address.device ?? 0);
		}
		if (!WABinary.isPnUser(jid) && !WABinary.isHostedPnUser(jid)) return null;
		try {
			const pnJid = WABinary.jidEncode(address.user, address.server, 0);
			const lidJid = await getLIDForPN(pnJid);
			const lidAddress = decodeGroupCallAddress(lidJid);
			if (!lidAddress || !isLidCallJid(lidJid)) return null;
			const targetServer = address.server === 'hosted' ? 'hosted.lid' : 'lid';
			return WABinary.jidEncode(lidAddress.user, targetServer, address.device ?? 0);
		} catch {
			return null;
		}
	};

	const normalizeGroupCallDeviceJid = jid => {
		const address = decodeGroupCallAddress(jid);
		if (!address) return null;
		return WABinary.jidEncode(address.user, address.server, address.device ?? 0);
	};

	const normalizeGroupCallParticipantDevices = (userJid, deviceJids) => {
		const account = decodeGroupCallAddress(userJid);
		if (!account) throw new TypeError(`Invalid group-call participant JID: ${userJid}`);

		const accountKey = groupCallAccountKey(userJid);
		if (!Array.isArray(deviceJids) || deviceJids.length < 1 || deviceJids.length > 5) {
			return [WABinary.jidEncode(account.user, account.server, 0)];
		}
		const userIsLid = isLidCallJid(userJid);
		const normalized = [];
		for (const candidate of deviceJids) {
			const address = decodeGroupCallAddress(candidate);
			if (!address) throw new TypeError(`Invalid group-call device JID: ${candidate}`);

			if (groupCallAccountKey(candidate) !== accountKey || isLidCallJid(candidate) !== userIsLid) {
				throw new TypeError(`Device ${candidate} does not belong to participant ${userJid}`);
			}
			const deviceJid = WABinary.jidEncode(address.user, address.server, address.device ?? 0);
			if (!normalized.includes(deviceJid)) normalized.push(deviceJid);
		}

		const primary = normalized.find(jid => (decodeGroupCallAddress(jid)?.device ?? 0) === 0);
		return primary ? [primary, ...normalized.filter(jid => jid !== primary)] : normalized;
	};
	const offerCall = async (toJid, isVideo = false, hooks = {}) => {
		const peerJid = await resolveCallPeerJid(toJid);
		const peer = WABinary.jidDecode(peerJid);
		if (!peer?.user || WABinary.isJidGroup(peerJid) || peer.server === 'call') {
			throw new TypeError('offerCall requires an individual user JID');
		}
		const callCreator = getCallCreatorJid();
		if (!callCreator) throw new Error('The current account JID is unavailable');
		let displayJid = WABinary.jidNormalizedUser(toJid);
		if (isLidCallJid(displayJid)) {
			try {
				const pnJid = await getPNForLID(displayJid);
				if (pnJid) displayJid = WABinary.jidNormalizedUser(pnJid);
			} catch {
			}
		}

		const callId = generateCallStanzaId();
		const encKey = nodeCrypto.randomBytes(32);
		let mediaPrepared = false;
		try {
			const deviceResults = await getUSyncDevices([peerJid], false, false);
			const devices = [...new Set(deviceResults
				.map(item => item.jid || WABinary.jidEncode(item.user, item.server, item.device))
				.map(normalizeCallDeviceJid)
				.filter(Boolean))];
			if (!devices.length) {
				throw new Error(`No device sessions were found for call recipient ${peerJid}`);
			}
			await assertSessions(devices, true);
			const { nodes: destinations, shouldIncludeDeviceIdentity } = await createParticipantNodes(
				devices,
				{ call: { callKey: new Uint8Array(encKey) } },
				{ count: '0' }
			);
			if (destinations.length !== devices.length) {
				throw new Error(`Call key encryption completed for ${destinations.length} of ${devices.length} devices`);
			}

			callCreatorById.set(callId, callCreator);
			mediaPrepared = true;
			await hooks.onPrepared?.({
				id: callId,
				to: peerJid,
				displayJid,
				callKey: new Uint8Array(encKey),
				deviceJids: devices
			});
			await callOfferCache.set(callId, {
				id: callId,
				peerJid,
				chatId: displayJid,
				displayJid,
				callCreator,
				expectedDeviceJids: devices,
				isVideo: !!isVideo,
				isGroup: false,
				updatedAt: Date.now()
			});

			const offerContent = [];
			try {
				const tokenJid = await tcTokenUtils.resolveTcTokenJid(peerJid, getLIDForPN);
				const tokenData = await authState.keys.get('tctoken', [tokenJid]);
				const tokenEntry = tokenData?.[tokenJid];
				if (tokenEntry?.token?.length && !tcTokenUtils.isTcTokenExpired(tokenEntry.timestamp)) {
					offerContent.push({ tag: 'privacy', attrs: {}, content: Buffer.from(tokenEntry.token) });
				}
			} catch (error) {
				logger.trace({ peerJid, error }, 'failed to load call privacy token');
			}
			offerContent.push(
				{ tag: 'audio', attrs: { enc: 'opus', rate: '8000' }, content: undefined },
				{ tag: 'audio', attrs: { enc: 'opus', rate: '16000' }, content: undefined }
			);
			if (isVideo) {
				offerContent.push({
					tag: 'video',
					attrs: {
						enc: 'h.264',
						dec: 'H264',
						screen_width: '1920',
						screen_height: '1080',
						device_orientation: '0'
					},
					content: undefined
				});
			}
			offerContent.push(
				{ tag: 'net', attrs: { medium: '3' }, content: undefined },
				{
					tag: 'capability',
					attrs: { ver: '1' },
					content: isVideo
						? new Uint8Array([1, 5, 247, 9, 224, 250, 3])
						: new Uint8Array([1, 5, 247, 9, 228, 187, 7])
				},
				{ tag: 'destination', attrs: {}, content: destinations },
				{ tag: 'encopt', attrs: { keygen: '2' }, content: undefined }
			);
			if (shouldIncludeDeviceIdentity) {
				offerContent.push({
					tag: 'device-identity',
					attrs: {},
					content: Utils.encodeSignedDeviceIdentity(authState.creds.account, true)
				});
			}
			const stanza = {
				tag: 'call',
				attrs: { to: peerJid, id: generateCallStanzaId() },
				content: [{
					tag: 'offer',
					attrs: { 'call-id': callId, 'call-creator': callCreator },
					content: offerContent
				}]
			};
			const ack = await sendCallNode(stanza);
			hooks.onAck?.(ack, { id: callId, to: peerJid, displayJid, deviceJids: devices });
			return { id: callId, to: peerJid, displayJid, callCreator, deviceJids: devices };
		} catch (error) {
			callCreatorById.delete(callId);
			await deleteCacheEntry(callOfferCache, callId);
			if (mediaPrepared) await waCallMediaManager?.stopCallMedia(callId, 'offer_failed').catch(() => {});
			throw error;
		}
	};

	const offerGroupCall = async (groupJid, participants, isVideo = false, hooks = {}) => {
		const normalizedGroupJid = WABinary.jidNormalizedUser(groupJid);
		if (!WABinary.isJidGroup(normalizedGroupJid)) {
			throw new TypeError('offerGroupCall requires a group JID');
		}
		if (!Array.isArray(participants)) {
			throw new TypeError('Group calls require a participants array');
		}
		let callCreator = await getGroupCallCreatorJid();
		if (!callCreator) throw new Error('The current account JID is unavailable');
		const creatorDeviceJid = await resolveGroupCallLidJid(callCreator);
		if (!creatorDeviceJid) {
			const error = new Error('Could not resolve the caller device to its LID for a group call');
			error.code = 'WA_GROUP_CALL_CREATOR_LID_RESOLUTION_FAILED';
			throw error;
		}
		callCreator = creatorDeviceJid;
		const creatorJid = WABinary.jidNormalizedUser(callCreator);
		const creatorAccountKey = groupCallAccountKey(creatorJid);
		const normalizedParticipants = [];
		const seenAccounts = new Set(creatorAccountKey ? [creatorAccountKey] : []);
		for (const participant of participants) {
			const rawJid = typeof participant === 'string' ? participant : participant?.jid;
			if (typeof rawJid !== 'string' || !rawJid) {
				throw new TypeError('Every group-call participant requires a JID');
			}
			const participantJid = await resolveCallPeerJid(rawJid);
			const decoded = WABinary.jidDecode(participantJid);
			if (!decoded?.user || WABinary.isJidGroup(participantJid) || decoded.server === 'call') {
				throw new TypeError(`Invalid group-call participant JID: ${participantJid}`);
			}
			const accountKey = groupCallAccountKey(participantJid);
			if (!accountKey) continue;
			if (seenAccounts.has(accountKey)) {
				continue;
			}
			seenAccounts.add(accountKey);
			const requestedDevices = typeof participant === 'object' && Array.isArray(participant.devices)
				? participant.devices.map(device => typeof device === 'string' ? device : device?.jid).filter(Boolean)
				: [];
			normalizedParticipants.push({ jid: WABinary.jidNormalizedUser(participantJid), accountKey, requestedDevices });
		}
		if (!normalizedParticipants.length) {
			throw new Error('A group call requires at least one other participant');
		}
		const maxRemoteGroupCallParticipants = 30;
		if (normalizedParticipants.length > maxRemoteGroupCallParticipants) {
			const error = new Error(`Group calls support up to ${maxRemoteGroupCallParticipants} remote participants; received ${normalizedParticipants.length}`);
			error.code = 'WA_GROUP_CALL_PARTICIPANT_LIMIT';
			error.data = { groupJid: normalizedGroupJid, requestedRemoteParticipants: normalizedParticipants.length, maxRemoteParticipants: maxRemoteGroupCallParticipants };
			throw error;
		}

		const unresolved = normalizedParticipants.filter(participant => !participant.requestedDevices.length);
		const devicesByAccount = new Map();
		let unresolvedLidParticipantCount = 0;
		if (unresolved.length) {
			try {
				const resolvedDevices = await getUSyncDevices(unresolved.map(participant => participant.jid), false, false);
				for (const item of resolvedDevices) {
					const rawJid = item.jid || WABinary.jidEncode(item.user, item.server, item.device);
					const jid = await resolveGroupCallLidJid(rawJid);
					if (!jid) continue;
					const key = groupCallAccountKey(jid);
					if (!key) continue;
					let accountDevices = devicesByAccount.get(key);
					if (!accountDevices) {
						accountDevices = [];
						devicesByAccount.set(key, accountDevices);
					}
					accountDevices.push(jid);
				}
			} catch (error) {
				logger.warn({ error, groupJid: normalizedGroupJid }, 'group-call device synchronization failed; using primary participant devices');
			}
		}

		const canonicalParticipants = [];
		const canonicalSeenAccounts = new Set(creatorAccountKey ? [creatorAccountKey] : []);
		for (const participant of normalizedParticipants) {
			const resolvedJid = await resolveCallPeerJid(participant.jid);
			const accountKey = groupCallAccountKey(resolvedJid);
			if (!accountKey) continue;
			if (canonicalSeenAccounts.has(accountKey)) {
				continue;
			}
			canonicalSeenAccounts.add(accountKey);
			if (!isLidCallJid(resolvedJid)) unresolvedLidParticipantCount++;
			canonicalParticipants.push({ ...participant, jid: WABinary.jidNormalizedUser(resolvedJid), accountKey });
		}
		normalizedParticipants.splice(0, normalizedParticipants.length, ...canonicalParticipants);
		if (!normalizedParticipants.length) {
			throw new Error('A group call requires at least one other participant after excluding this account');
		}

		if (unresolvedLidParticipantCount) {
			const error = new Error(`Could not resolve ${unresolvedLidParticipantCount} group-call participant(s) to LID after USync`);
			error.code = 'WA_GROUP_CALL_LID_RESOLUTION_FAILED';
			error.data = { groupJid: normalizedGroupJid, unresolvedLidParticipantCount, participantCount: normalizedParticipants.length };
			throw error;
		}

		for (const participant of normalizedParticipants) {
			if (participant.requestedDevices.length) {
				const mappedDevices = [];
				for (const deviceJid of participant.requestedDevices) {
					const mapped = await resolveGroupCallLidJid(deviceJid);
					if (mapped) mappedDevices.push(mapped);
				}
				participant.requestedDevices = mappedDevices;
			}
		}
		const groupInfo = [{
			tag: 'user',
			attrs: { jid: creatorJid },
			content: [{
				tag: 'device',
				attrs: { jid: normalizeGroupCallDeviceJid(callCreator) },
				content: [{
					tag: 'capability',
					attrs: { ver: '1' },
					content: isVideo
						? new Uint8Array([1, 5, 247, 9, 224, 250, 3])
						: new Uint8Array([1, 5, 247, 9, 228, 187, 7])
				}]
			}]
		}];
		const resolvedParticipants = [];
		for (const participant of normalizedParticipants) {
			const candidates = participant.requestedDevices.length
				? participant.requestedDevices
				: (devicesByAccount.get(participant.accountKey) || []);
			const devices = normalizeGroupCallParticipantDevices(participant.jid, candidates);
			resolvedParticipants.push({ jid: participant.jid, devices });
			groupInfo.push({
				tag: 'user',
				attrs: { jid: participant.jid },
				content: devices.map(jid => ({ tag: 'device', attrs: { jid }, content: undefined }))
			});
		}
		const callId = generateCallStanzaId();
		const to = `${callId}@call`;
		callCreatorById.set(callId, callCreator);
		let mediaPrepared = false;
		try {
			mediaPrepared = true;
			const groupDeviceJids = [...new Set(resolvedParticipants.flatMap(participant => participant.devices))];
			await hooks.onPrepared?.({
				id: callId,
				to,
				groupJid: normalizedGroupJid,
				deviceJids: groupDeviceJids
			});
			await callOfferCache.set(callId, {
				id: callId,
				peerJid: to,
				chatId: normalizedGroupJid,
				displayJid: normalizedGroupJid,
				callCreator,
				expectedDeviceJids: groupDeviceJids,
				isVideo: !!isVideo,
				isGroup: true,
				groupJid: normalizedGroupJid,
				updatedAt: Date.now()
			});
			const stanza = {
				tag: 'call',
				attrs: { to, id: generateCallStanzaId() },
				content: [{
					tag: 'offer',
					attrs: {
						'call-id': callId,
						'call-creator': callCreator,
						'group-jid': normalizedGroupJid
					},
					content: [
						{ tag: 'audio', attrs: { enc: 'opus', rate: '8000' }, content: undefined },
						{ tag: 'audio', attrs: { enc: 'opus', rate: '16000' }, content: undefined },
						...(isVideo ? [{ tag: 'video', attrs: { enc: 'h.264', dec: 'H264', screen_width: '1920', screen_height: '1080', device_orientation: '0' }, content: undefined }] : []),
						{ tag: 'net', attrs: { medium: '3' }, content: undefined },
						{ tag: 'group_info', attrs: {}, content: groupInfo }
					]
				}]
			};
			const ack = await sendCallNode(stanza, undefined, { nonFatalErrors: ['207'] });
			hooks.onAck?.(ack, { id: callId, to, groupJid: normalizedGroupJid });
			return {
				id: callId,
				to,
				groupJid: normalizedGroupJid,
				callCreator,
				participants: resolvedParticipants,
				isVideo: !!isVideo
			};
		} catch (error) {
			callCreatorById.delete(callId);
			await deleteCacheEntry(callOfferCache, callId);
			if (mediaPrepared) await waCallMediaManager?.stopCallMedia(callId, 'group_offer_failed').catch(() => {});
			throw error;
		}
	};

	const rejectCall = async (callId, callFrom, callCreator = callFrom) => {
		const stanza = {
			tag: 'call',
			attrs: {
				from: authState.creds.me.id,
				to: callFrom
			},
			content: [
				{
					tag: 'reject',
					attrs: {
						'call-id': callId,
						'call-creator': callCreator,
						count: '0'
					},
					content: undefined
				}
			]
		};
		await sendCallNode(stanza);
	};

	const acceptCall = async (callId, callFrom, callCreator = callFrom, isVideo = false, isGroup = false) => {
		await waCallMediaManager?.prepareIncoming({ callId, peerJid: callFrom, isVideo, isGroup });
		if (!isGroup) {
			const transportStanza = {
				tag: 'call',
				attrs: { to: callFrom, id: generateCallStanzaId() },
				content: [{
					tag: 'transport',
					attrs: {
						'call-id': callId,
						'call-creator': callCreator,
						'transport-message-type': '1',
						'p2p-cand-round': '1'
					},
					content: [{ tag: 'net', attrs: { medium: '2', protocol: '0' }, content: undefined }]
				}]
			};
			await sendCallNode(transportStanza);
		}
		const content = [
			{ tag: 'audio', attrs: { enc: 'opus', rate: '16000' }, content: undefined },
			...(isVideo ? [{ tag: 'video', attrs: { enc: 'h.264', dec: 'H264', screen_width: '1920', screen_height: '1080', device_orientation: '0' }, content: undefined }] : []),
			{ tag: 'net', attrs: { medium: '3' }, content: undefined }
		];
		if (isGroup) content.push({ tag: 'encopt', attrs: { keygen: '2' }, content: undefined });
		const stanza = {
			tag: 'call',
			attrs: {
				from: authState.creds.me.id,
				to: callFrom,
				id: generateCallStanzaId()
			},
			content: [{
				tag: 'accept',
				attrs: {
					'call-id': callId,
					'call-creator': callCreator,
					...(isGroup ? { count: '0' } : {})
				},
				content
			}]
		};
		await sendCallNode(stanza);
		await waCallMediaManager?.setAccepted(callId, true).catch(() => {});
	};
	const sendVideoState = async ({ callId, peerJid, callCreator, state, transactionId }) => {
		const attrs = {
			'call-id': callId,
			'call-creator': callCreator,
			state: String(state),
			device_orientation: '0',
			dec: 'H264',
			'transaction-id': String(transactionId)
		};
		if (state === 3 || state === 11) attrs.voip_settings = 'video';
		await sendCallNode({
			tag: 'call',
			attrs: { to: peerJid, id: generateCallStanzaId() },
			content: [{ tag: 'video', attrs, content: undefined }]
		});
	};

	const terminateCall = async (callId, callFrom, callCreator = callFrom) => {
		const stanza = {
			tag: 'call',
			attrs: {
				from: authState.creds.me.id,
				to: callFrom
			},
			content: [
				{
					tag: 'terminate',
					attrs: {
						'call-id': callId,
						'call-creator': callCreator,
						...(!callFrom?.endsWith('@call') ? { reason: 'user-terminated' } : {}),
						count: '0'
					},
					content: undefined
				}
			]
		};
		await sendCallNode(stanza);
	};

	const rekeyCall = async (callId, callFrom, encryptedKeyBytes, count = 0) => {
		const stanza = {
			tag: 'call',
			attrs: {
				from: authState.creds.me.id,
				to: callFrom
			},
			content: [
				{
					tag: 'enc_rekey',
					attrs: {
						'call-id': callId,
						'call-creator': callFrom,
						count: count.toString()
					},
					content: [
						{
							tag: 'enc',
							attrs: { v: '2', type: 'msg' },
							content: encryptedKeyBytes
						}
					]
				}
			]
		};
		await sendCallNode(stanza);
	};

	const joinCallLink = async (callId, callCreator, linkToken) => {
		const stanza = {
			tag: 'call',
			attrs: {
				from: authState.creds.me.id,
				to: callCreator
			},
			content: [
				{
					tag: 'link_join',
					attrs: {
						'call-id': callId,
						'call-creator': callCreator,
						token: linkToken
					},
					content: undefined
				}
			]
		};
		await sendCallNode(stanza);
	};

	const queryCallLink = async (callLinkCode, to) => {
		const stanza = {
			tag: 'call',
			attrs: {
				from: authState.creds.me.id,
				to
			},
			content: [
				{
					tag: 'link_query',
					attrs: { code: callLinkCode },
					content: undefined
				}
			]
		};
		return query(stanza);
	};
	const sendRetryRequest = async (node, forceIncludeKeys = false) => {
		const { fullMessage } = Utils.decodeMessageNode(node, authState.creds.me.id, authState.creds.me.lid || '');
		const { key: msgKey } = fullMessage;
		const msgId = msgKey.id;
		if (messageRetryManager) {

			if (messageRetryManager.hasExceededMaxRetries(msgId, msgKey.remoteJid)) {
				logger.debug({ msgId }, 'reached retry limit with new retry manager, clearing');
				messageRetryManager.markRetryFailed(msgId, msgKey.remoteJid);
				return;
			}

			const retryCount = messageRetryManager.incrementRetryCount(msgId, msgKey.remoteJid);

			const key = `${msgId}:${msgKey?.participant}`;
			await msgRetryCache.set(key, retryCount);
		} else {

			const key = `${msgId}:${msgKey?.participant}`;
			let retryCount = (await msgRetryCache.get(key)) || 0;
			if (retryCount >= maxMsgRetryCount) {
				logger.debug({ retryCount, msgId }, 'reached retry limit, clearing');
				await deleteCacheEntry(msgRetryCache, key);
				return;
			}
			retryCount += 1;
			await msgRetryCache.set(key, retryCount);
		}
		const key = `${msgId}:${msgKey?.participant}`;
		const retryCount = (await msgRetryCache.get(key)) || 1;
		const { account, signedPreKey, signedIdentityKey: identityKey } = authState.creds;
		const fromJid = node.attrs.from;

		let shouldRecreateSession = false;
		let recreateReason = '';
		if (enableAutoSessionRecreation && messageRetryManager && retryCount > 1) {
			try {

				const hasSession = await signalRepository.validateSession(fromJid);
				const result = messageRetryManager.shouldRecreateSession(fromJid, hasSession.exists);
				shouldRecreateSession = result.recreate;
				recreateReason = result.reason;
				if (shouldRecreateSession) {
					logger.debug({ fromJid, retryCount, reason: recreateReason }, 'recreating session for retry');

					await signalRepository.deleteSession([fromJid]);
					forceIncludeKeys = true;
				}
			} catch (error) {
				logger.warn({ error, fromJid }, 'failed to check session recreation');
			}
		}
		if (retryCount <= 2) {

			if (messageRetryManager) {

				messageRetryManager.schedulePhoneRequest(msgId, async () => {
					try {
						const requestId = await requestPlaceholderResend(msgKey);
						logger.debug(
							`sendRetryRequest: requested placeholder resend (${requestId}) for message ${msgId} (scheduled)`
						);
					} catch (error) {
						logger.warn({ error, msgId }, 'failed to send scheduled phone request');
					}
				}, undefined, msgKey.remoteJid);
			} else {

				const msgId = await requestPlaceholderResend(msgKey);
				logger.debug(`sendRetryRequest: requested placeholder resend for message ${msgId}`);
			}
		}
		const deviceIdentity = Utils.encodeSignedDeviceIdentity(account, true);
		await authState.keys.transaction(async () => {
			const receipt = {
				tag: 'receipt',
				attrs: {
					id: msgId,
					type: 'retry',
					to: node.attrs.from
				},
				content: [
					{
						tag: 'retry',
						attrs: {
							count: retryCount.toString(),
							id: node.attrs.id,
							t: node.attrs.t,
							v: '1',

							error: '1'
						}
					},
					{
						tag: 'registration',
						attrs: {},
						content: Utils.encodeBigEndian(authState.creds.registrationId)
					}
				]
			};
			if (node.attrs.recipient) {
				receipt.attrs.recipient = node.attrs.recipient;
			}
			if (node.attrs.participant) {
				receipt.attrs.participant = node.attrs.participant;
			}
			if (retryCount > 1 || forceIncludeKeys || shouldRecreateSession) {
				const { update, preKeys } = await Utils.getNextPreKeys(authState, 1);
				const [keyId] = Object.keys(preKeys);
				const key = preKeys[+keyId];
				const content = receipt.content;
				content.push({
					tag: 'keys',
					attrs: {},
					content: [
						{ tag: 'type', attrs: {}, content: Buffer.from(Defaults.KEY_BUNDLE_TYPE) },
						{ tag: 'identity', attrs: {}, content: identityKey.public },
						Utils.xmppPreKey(key, +keyId),
						Utils.xmppSignedPreKey(signedPreKey),
						{ tag: 'device-identity', attrs: {}, content: deviceIdentity }
					]
				});
				ev.emit('creds.update', update);
			}
			await sendNode(receipt);
			logger.info({ msgAttrs: node.attrs, retryCount }, 'sent retry receipt');
		}, authState?.creds?.me?.id || 'sendRetryRequest');
	};

	const reissueTcTokenAfterIdentityChange = from => {
		void (async () => {
			const normalizedJid = WABinary.jidNormalizedUser(from);
			const tcJid = await tcTokenUtils.resolveTcTokenJid(normalizedJid, getLIDForPN);
			const tcTokenData = await authState.keys.get('tctoken', [tcJid]);
			const senderTs = tcTokenData?.[tcJid]?.senderTimestamp;
			if (senderTs == null || tcTokenUtils.isTcTokenExpired(senderTs)) {
				return;
			}
			logger.debug({ jid: normalizedJid, senderTimestamp: senderTs }, 'identity changed, re-issuing tctoken');
			const getPNForLID = signalRepository.lidMapping.getPNForLID.bind(signalRepository.lidMapping);
			const issueJid = await tcTokenUtils.resolveIssuanceJid(
				normalizedJid,
				sock.serverProps.lidTrustedTokenIssueToLid,
				getLIDForPN,
				getPNForLID
			);
			const result = await issuePrivacyTokens([issueJid], senderTs);
			await tcTokenUtils.storeTcTokensFromIqResult({
				result,
				fallbackJid: tcJid,
				keys: authState.keys,
				getLIDForPN,
				onNewJidStored: trackTcTokenJid
			});
		})().catch(err => {
			logger.debug({ jid: from, err: err?.message }, 'failed to re-issue tctoken after identity change');
		});
	};
	const handleEncryptNotification = async node => {
		const from = node.attrs.from;
		if (from === WABinary.S_WHATSAPP_NET) {
			const countChild = WABinary.getBinaryNodeChild(node, 'count');
			const count = +countChild.attrs.value;
			const shouldUploadMorePreKeys = count < Defaults.MIN_PREKEY_COUNT;
			logger.debug({ count, shouldUploadMorePreKeys }, 'recv pre-key count');
			if (shouldUploadMorePreKeys) {
				await uploadPreKeys();
			}
		} else {
			const result = await Utils.handleIdentityChange(node, {
				meId: authState.creds.me?.id,
				meLid: authState.creds.me?.lid,
				validateSession: signalRepository.validateSession,
				assertSessions,
				debounceCache: identityAssertDebounce,
				logger,
				onBeforeSessionRefresh: reissueTcTokenAfterIdentityChange
			});
			if (result.action === 'no_identity_node') {
				logger.info({ node }, 'unknown encrypt notification');
			}
		}
	};

	const storeParticipantLidPairs = participants => {
		const pairs = [];
		for (const p of participants || []) {
			if (p.phoneNumber) pairs.push({ lid: p.id, pn: p.phoneNumber });
			else if (p.lid) pairs.push({ lid: p.lid, pn: p.id });
		}
		if (!pairs.length) return;
		signalRepository.lidMapping
			.storeLIDPNMappings(pairs)
			.catch(error => logger.debug({ error }, 'failed to store LID/PN mappings from group notification'));
	};
	const handleGroupNotification = (fullNode, child, msg) => {

		const actingParticipantLid = fullNode.attrs.participant;
		const actingParticipantPn = fullNode.attrs.participant_pn;
		const actingParticipantUsername = fullNode.attrs.participant_username;
		const affectedParticipantLid =
			WABinary.getBinaryNodeChild(child, 'participant')?.attrs?.jid || actingParticipantLid;
		const affectedParticipantPn =
			WABinary.getBinaryNodeChild(child, 'participant')?.attrs?.phone_number || actingParticipantPn;
		switch (child?.tag) {
			case 'create':
				const metadata = groups.extractGroupMetadata(child);
				msg.messageStubType = Types.WAMessageStubType.GROUP_CREATE;
				msg.messageStubParameters = [metadata.subject];
				msg.key = { participant: metadata.owner, participantAlt: metadata.ownerPn };
				storeParticipantLidPairs(metadata.participants);
				ev.emit('chats.upsert', [
					{
						id: metadata.id,
						name: metadata.subject,
						conversationTimestamp: metadata.creation
					}
				]);
				ev.emit('groups.upsert', [
					{
						...metadata,
						author: actingParticipantLid,
						authorPn: actingParticipantPn,
						authorUsername: actingParticipantUsername
					}
				]);
				break;
			case 'ephemeral':
			case 'not_ephemeral':
				msg.message = {
					protocolMessage: {
						type: WAProto.proto.Message.ProtocolMessage.Type.EPHEMERAL_SETTING,
						ephemeralExpiration: +(child.attrs.expiration || 0)
					}
				};
				break;
			case 'modify':
				const oldNumber = WABinary.getBinaryNodeChildren(child, 'participant').map(p => p.attrs.jid);
				msg.messageStubParameters = oldNumber || [];
				msg.messageStubType = Types.WAMessageStubType.GROUP_PARTICIPANT_CHANGE_NUMBER;
				break;
			case 'promote':
			case 'demote':
			case 'remove':
			case 'add':
			case 'leave':
				const stubType = `GROUP_PARTICIPANT_${child.tag.toUpperCase()}`;
				msg.messageStubType = Types.WAMessageStubType[stubType];
				const participants = WABinary.getBinaryNodeChildren(child, 'participant').map(({ attrs }) => {
					return {
						id: attrs.jid,
						phoneNumber:
							WABinary.isLidUser(attrs.jid) && WABinary.isPnUser(attrs.phone_number)
								? attrs.phone_number
								: undefined,
						lid: WABinary.isPnUser(attrs.jid) && WABinary.isLidUser(attrs.lid) ? attrs.lid : undefined,
						username: attrs.participant_username || attrs.username || undefined,
						admin: attrs.type || null,
						uuid: attrs.uuid || attrs.participant_uuid || undefined
					};
				});
				if (
					participants.length === 1 &&

					(WABinary.areJidsSameUser(participants[0].id, actingParticipantLid) ||
						WABinary.areJidsSameUser(participants[0].id, actingParticipantPn)) &&
					child.tag === 'remove'
				) {
					msg.messageStubType = Types.WAMessageStubType.GROUP_PARTICIPANT_LEAVE;
				}
				storeParticipantLidPairs(participants);
				msg.messageStubParameters = participants.map(a => JSON.stringify(a));
				break;
			case 'subject':
				msg.messageStubType = Types.WAMessageStubType.GROUP_CHANGE_SUBJECT;
				msg.messageStubParameters = [child.attrs.subject];
				break;
			case 'description':
				const description = WABinary.getBinaryNodeChild(child, 'body')?.content?.toString();
				msg.messageStubType = Types.WAMessageStubType.GROUP_CHANGE_DESCRIPTION;
				msg.messageStubParameters = description ? [description] : undefined;
				break;
			case 'announcement':
			case 'not_announcement':
				msg.messageStubType = Types.WAMessageStubType.GROUP_CHANGE_ANNOUNCE;
				msg.messageStubParameters = [child.tag === 'announcement' ? 'on' : 'off'];
				break;
			case 'locked':
			case 'unlocked':
				msg.messageStubType = Types.WAMessageStubType.GROUP_CHANGE_RESTRICT;
				msg.messageStubParameters = [child.tag === 'locked' ? 'on' : 'off'];
				break;
			case 'invite':
				msg.messageStubType = Types.WAMessageStubType.GROUP_CHANGE_INVITE_LINK;
				msg.messageStubParameters = [child.attrs.code];
				break;
			case 'member_add_mode':
				const addMode = child.content;
				if (addMode) {
					msg.messageStubType = Types.WAMessageStubType.GROUP_MEMBER_ADD_MODE;
					msg.messageStubParameters = [addMode.toString()];
				}
				break;
			case 'membership_approval_mode':
				const approvalMode = WABinary.getBinaryNodeChild(child, 'group_join');
				if (approvalMode) {
					msg.messageStubType = Types.WAMessageStubType.GROUP_MEMBERSHIP_JOIN_APPROVAL_MODE;
					msg.messageStubParameters = [approvalMode.attrs.state];
				}
				break;
			case 'created_membership_requests':
				msg.messageStubType = Types.WAMessageStubType.GROUP_MEMBERSHIP_JOIN_APPROVAL_REQUEST_NON_ADMIN_ADD;
				msg.messageStubParameters = [
					JSON.stringify({ lid: affectedParticipantLid, pn: affectedParticipantPn }),
					'created',
					child.attrs.request_method
				];
				break;
			case 'revoked_membership_requests':
				const isDenied = WABinary.areJidsSameUser(affectedParticipantLid, actingParticipantLid);
				if (WABinary.isLidUser(affectedParticipantLid) && WABinary.isPnUser(affectedParticipantPn)) {
					storeParticipantLidPairs([{ id: affectedParticipantLid, phoneNumber: affectedParticipantPn }]);
				}
				msg.messageStubType = Types.WAMessageStubType.GROUP_MEMBERSHIP_JOIN_APPROVAL_REQUEST_NON_ADMIN_ADD;
				msg.messageStubParameters = [
					JSON.stringify({ lid: affectedParticipantLid, pn: affectedParticipantPn }),
					isDenied ? 'revoked' : 'rejected'
				];
				break;
			case 'sibling_link': {
				const linkedGroupJid = WABinary.getBinaryNodeChild(child, 'group')?.attrs?.jid || child.attrs?.jid;
				ev.emit('groups.update', [
					{
						id: fullNode.attrs.from,
						siblingGroupLinked: linkedGroupJid || true,
						author: actingParticipantLid,
						authorPn: actingParticipantPn
					}
				]);
				break;
			}
			case 'sibling_unlink': {
				const unlinkedGroupJid = WABinary.getBinaryNodeChild(child, 'group')?.attrs?.jid || child.attrs?.jid;
				ev.emit('groups.update', [
					{
						id: fullNode.attrs.from,
						siblingGroupUnlinked: unlinkedGroupJid || true,
						author: actingParticipantLid,
						authorPn: actingParticipantPn
					}
				]);
				break;
			}
			case 'clear_history': {
				const historyClearTimestamp = child.attrs?.t ? +child.attrs.t : (0, Date)();
				ev.emit('groups.update', [
					{
						id: fullNode.attrs.from,
						historyClearTimestamp,
						author: actingParticipantLid,
						authorPn: actingParticipantPn
					}
				]);
				break;
			}
		}
	};
	const normalizeNotificationParticipant = async (jid, groupData) => {
		if (!jid || typeof jid !== 'string') {
			return jid;
		}
		if (!WABinary.isLidUser(jid) && !WABinary.isHostedLidUser(jid)) {
			return jid;
		}
		const normalized = await jidDisplayNormalization.normalizeMentionedJidsForSend(
			[jid],
			groupData,
			signalRepository,
			logger
		);
		return normalized?.[0] || jid;
	};
	const getNotificationGroupData = async node => {
		const groupJid = WABinary.jidNormalizedUser(node?.attrs?.from);
		if (!WABinary.isJidGroup(groupJid)) {
			return undefined;
		}
		try {
			return (
				(config.useCachedGroupMetadata && config.cachedGroupMetadata
					? await config.cachedGroupMetadata(groupJid)
					: undefined) || (await sock.groupMetadata(groupJid))
			);
		} catch (error) {
			logger.debug({ error, groupJid }, 'failed to fetch group metadata for notification normalization');
			return undefined;
		}
	};
	const normalizeNotificationStubParameters = async (stubParameters, groupData) => {
		if (!Array.isArray(stubParameters)) {
			return stubParameters;
		}
		const normalized = [];
		for (const entry of stubParameters) {
			if (typeof entry !== 'string') {
				normalized.push(entry);
				continue;
			}
			if (WABinary.isLidUser(entry) || WABinary.isHostedLidUser(entry)) {
				normalized.push(await normalizeNotificationParticipant(entry, groupData));
				continue;
			}
			if (entry.startsWith('{') && entry.includes('"id"')) {
				try {
					const parsed = JSON.parse(entry);
					const explicitPn =
						typeof parsed?.phoneNumber === 'string'
							? parsed.phoneNumber
							: typeof parsed?.pn === 'string'
								? parsed.pn
								: undefined;
					if (WABinary.isPnUser(explicitPn) || WABinary.isHostedPnUser(explicitPn)) {
						parsed.id = explicitPn;
						parsed.pn = explicitPn;
						normalized.push(JSON.stringify(parsed));
						continue;
					}
					if (parsed?.id) {
						parsed.id = await normalizeNotificationParticipant(parsed.id, groupData);
					}
					if (parsed?.lid && !parsed?.pn) {
						parsed.pn = await normalizeNotificationParticipant(parsed.lid, groupData);
					}
					normalized.push(JSON.stringify(parsed));
					continue;
				} catch (err) {
					logger.debug({ err, entry }, 'failed to normalize stub parameter JSON');
				}
			}
			normalized.push(entry);
		}
		return normalized;
	};
	const normalizeCallEventJids = async (call, infoChild) => {
		if (!call) {
			return call;
		}
		const callContextGroupJid = call.groupJid || (WABinary.isJidGroup(call.chatId) ? call.chatId : undefined);
		let groupData;
		if (callContextGroupJid) {
			try {
				groupData =
					(config.useCachedGroupMetadata && config.cachedGroupMetadata
						? await config.cachedGroupMetadata(callContextGroupJid)
						: undefined) || (await sock.groupMetadata(callContextGroupJid));
			} catch (error) {
				logger.debug({ error, groupJid: callContextGroupJid }, 'failed to fetch group metadata for call normalization');
			}
		}
		if (call.chatId && !call.isGroup) {
			call.chatId = await normalizeNotificationParticipant(call.chatId, groupData);
		}
		if (call.from) {
			call.from = await normalizeNotificationParticipant(call.from, groupData);
		}
		if (call.groupJid) {
			call.groupJid = await normalizeNotificationParticipant(call.groupJid, groupData);
		}
		if (!call.callerPn && infoChild?.attrs?.caller_lid) {
			call.callerPn = await normalizeNotificationParticipant(infoChild.attrs.caller_lid, groupData);
		}
		if (!call.callerPn && call.from) {
			call.callerPn = call.from;
		}
		return call;
	};
	const normalizeNotificationResult = async (node, result, groupData) => {
		const groupJid = WABinary.jidNormalizedUser(node?.attrs?.from);
		if (!WABinary.isJidGroup(groupJid)) {
			return;
		}
		if (result?.key?.participant) {
			result.key.participant = await normalizeNotificationParticipant(result.key.participant, groupData);
		}
		if (result?.participant) {
			result.participant = await normalizeNotificationParticipant(result.participant, groupData);
		}
		if (Array.isArray(result?.messageStubParameters)) {
			result.messageStubParameters = await normalizeNotificationStubParameters(result.messageStubParameters, groupData);
		}
	};

	const handleInteropNotification = async (node, child) => {
		const childTag = child?.tag;
		const attrs = child?.attrs || {};

		if (childTag === 'feature') {
			const feature = attrs.name;
			const enabled = attrs.value === 'true' || attrs.value === '1';
			logger.info({ feature, enabled }, '[interop] feature flag update');
			ev.emit('interop.feature-update', { feature, enabled });
			return;
		}

		if (childTag === 'ig_profile') {
			const contactUpdate = {
				id: WABinary.jidNormalizedUser(node.attrs.from),
				...(attrs.ig_handle ? { igHandle: attrs.ig_handle } : {}),
				...(attrs.ig_professional !== undefined ? { igProfessional: attrs.ig_professional === 'true' } : {}),
				...(attrs.followers !== undefined ? { igFollowers: parseInt(attrs.followers, 10) } : {})
			};
			logger.debug({ contactUpdate }, '[interop] ig_profile update');
			ev.emit('contacts.update', [contactUpdate]);
			return;
		}

		if (childTag === 'peer_device_presence') {
			const jid = attrs.jid || WABinary.jidNormalizedUser(node.attrs.from);
			const presence = attrs.type === 'unavailable' ? 'unavailable' : 'available';
			const isIosInterop = !!authState.creds.interopIosEnabled;
			logger.debug({ jid, presence, isIosInterop }, '[interop] peer_device_presence');
			ev.emit('presence.update', { id: jid, presences: { [jid]: { lastKnownPresence: presence } }, isIosInterop });
			return;
		}

		if (childTag === 'fbid_thread' || childTag === 'fbid_devices') {
			const isIosInterop = !!authState.creds.interopIosEnabled;
			logger.debug({ childTag, attrs, from: node.attrs.from, isIosInterop }, '[interop] fbid association update');
			ev.emit('interop.fbid-update', { type: childTag, jid: node.attrs.from, attrs, isIosInterop });
			return;
		}

		if (childTag === 'participants') {
			const groupJid = node.attrs.from;
			const action = attrs.type;
			const participants = WABinary.getBinaryNodeChildren(child, 'participant').map(p => p.attrs.jid);
			if (action === 'remove' || action === 'leave' || action === 'modify') {
				await signalStoreMaintenance.resetGroupSenderKeyDistributionMemory(authState.keys, groupJid, logger, '[interop] group membership change');
			}
			logger.info({ groupJid, action, participants }, '[interop] group participants update');
			ev.emit('group-participants.update', { id: groupJid, participants, action });
			return;
		}

		logger.debug({ childTag, from: node.attrs.from }, '[interop] unhandled interop notification subtype');
	};

	const processNotification = async node => {
		const result = {};
		const [child] = WABinary.getAllBinaryNodeChildren(node);
		const nodeType = node.attrs.type;
		const from = WABinary.jidNormalizedUser(node.attrs.from);
		switch (nodeType) {
			case 'newsletter':
				await handleNewsletterNotification(node);
				break;
			case 'mex':
				await handleMexNotification(node);
				break;
			case 'w:gp2':
				if (child?.tag === 'groups_dirty') {

					const dirtyGroupJids = WABinary.getBinaryNodeChildren(child, 'group')
						.map(g => g.attrs.jid)
						.filter(Boolean);
					if (dirtyGroupJids.length) {
						ev.emit(
							'groups.update',
							dirtyGroupJids.map(jid => ({ id: jid }))
						);
					}
					break;
				}

				const groupData = await getNotificationGroupData(node);
				handleGroupNotification(node, child, result);

				await normalizeNotificationResult(node, result, groupData);
				break;
			case 'mediaretry':
				const event = Utils.decodeMediaRetryNode(node);
				ev.emit('messages.media-update', [event]);
				break;
			case 'encrypt':
				await handleEncryptNotification(node);
				break;
			case 'devices': {

				const addNode = WABinary.getBinaryNodeChild(node, 'add');
				const removeNode = WABinary.getBinaryNodeChild(node, 'remove');
				const changedNode = addNode || removeNode;
				if (!changedNode) {
					logger.debug({ node }, 'devices hash refresh, no add/remove list to report');
					break;
				}
				const isAdded = !!addNode;
				const devices = WABinary.getBinaryNodeChildren(changedNode, 'device');
				const deviceOwnerJid = from;
				const deviceData = devices.map(d => ({
					id: d.attrs.jid,
					lid: d.attrs.lid,

					keyIndex: d.attrs['key-index'] ? +d.attrs['key-index'] : undefined,
					platform: d.attrs.platform || undefined,
					isCompanion: d.attrs.companion === 'true' || undefined
				}));
				const isSelf =
					WABinary.areJidsSameUser(from, authState.creds.me?.id) ||
					WABinary.areJidsSameUser(from, authState.creds.me?.lid);
				if (isSelf) {
					logger.info({ deviceData, isAdded }, 'my own devices changed');
				}
				if (!isAdded) {
					await signalStoreMaintenance.removeSessionsForDevices(signalRepository, deviceData, logger);
				}
				if (deviceOwnerJid) {
					ev.emit('devices.update', { id: deviceOwnerJid, devices: deviceData, isSelf, added: isAdded });
				}
				break;
			}
			case 'server_sync':
				const update = WABinary.getBinaryNodeChild(node, 'collection');
				if (update) {
					const name = update.attrs.name;
					await resyncAppState([name], false);
				}
				break;
			case 'picture': {
				const setPicture = WABinary.getBinaryNodeChild(node, 'set');
				const delPicture = WABinary.getBinaryNodeChild(node, 'delete');
				const pictureOwnerJid = WABinary.jidNormalizedUser(node?.attrs?.from);
				if (!pictureOwnerJid) {

					logger.debug({ node }, 'picture notification missing "from", skipping contacts.update');
					break;
				}
				ev.emit('contacts.update', [
					{
						id: pictureOwnerJid,
						imgUrl: setPicture ? 'changed' : 'removed'
					}
				]);
				if (WABinary.isJidGroup(from)) {
					const node = setPicture || delPicture;
					result.messageStubType = Types.WAMessageStubType.GROUP_CHANGE_ICON;
					if (setPicture) {
						result.messageStubParameters = [setPicture.attrs.id];
					}
					result.participant = node?.attrs.author;
					result.key = {
						...(result.key || {}),
						participant: setPicture?.attrs.author
					};
				}
				break;
			}
			case 'account_sync':
				if (child.tag === 'disappearing_mode') {
					const newDuration = +child.attrs.duration;
					const timestamp = +child.attrs.t;
					logger.info({ newDuration }, 'updated account disappearing mode');
					ev.emit('creds.update', {
						accountSettings: {
							...authState.creds.accountSettings,
							defaultDisappearingMode: {
								ephemeralExpiration: newDuration,
								ephemeralSettingTimestamp: timestamp
							}
						}
					});
				} else if (child.tag === 'blocklist') {

					sock.fetchBlocklist().catch(error => logger.warn({ error }, 'failed to refresh blocklist after account_sync'));
				} else if (child.tag === 'devices') {

					const dhash = child.attrs.dhash;
					const deviceNodes = WABinary.getBinaryNodeChildren(child, 'device');
					const keyIndexListNode = WABinary.getBinaryNodeChild(child, 'key-index-list');
					const devices = deviceNodes.map(d => ({
						jid: d.attrs.jid ? String(d.attrs.jid) : undefined,
						keyIndex: d.attrs['key-index'] ? +d.attrs['key-index'] : undefined
					}));
					logger.info({ dhash, deviceCount: devices.length }, 'account devices list synced');
					ev.emit('account.devices-synced', {
						dhash,
						devices,
						keyIndexListTimestamp: keyIndexListNode?.attrs?.ts ? +keyIndexListNode.attrs.ts : undefined,
						keyIndexList: keyIndexListNode?.content ? Buffer.from(keyIndexListNode.content) : undefined
					});
				}
				break;
			case 'disappearing_mode': {

				const newDuration = +child.attrs.duration;
				const timestamp = +child.attrs.t;
				logger.info({ newDuration }, 'updated account disappearing mode');
				ev.emit('creds.update', {
					accountSettings: {
						...authState.creds.accountSettings,
						defaultDisappearingMode: {
							ephemeralExpiration: newDuration,
							ephemeralSettingTimestamp: timestamp
						}
					}
				});
				break;
			}
			case 'contacts': {

				const updateChild = WABinary.getBinaryNodeChild(node, 'update');
				if (updateChild?.attrs?.jid) {
					ev.emit('contacts.update', [{ id: WABinary.jidNormalizedUser(updateChild.attrs.jid) }]);
				} else {
					logger.debug({ node }, 'contacts list changed (hash/sync signal), no per-contact jid to update');
				}
				break;
			}
			case 'business':
				if (child?.tag === 'privacy') {

					ev.emit('business.privacy-settings-sync', {
						jid: from,
						categories: WABinary.getBinaryNodeChildren(child, 'category').map(c => ({
							name: c.attrs.name,
							value: c.attrs.value
						})),
						attrs: child.attrs
					});
				} else if (child?.tag === 'profile') {

					ev.emit('contacts.update', [
						{
							id: WABinary.jidNormalizedUser(child.attrs.jid || from),
							businessProfileTag: child.attrs.tag
						}
					]);
				} else if (child?.tag === 'verified_name') {

					ev.emit('contacts.update', [
						{
							id: WABinary.jidNormalizedUser(child.attrs.jid || from),
							verifiedName: {
								verifiedLevel: child.attrs.verified_level,
								serial: child.attrs.serial,
								version: child.attrs.v
							}
						}
					]);
				} else if (child?.tag === 'remove') {

					if (child.attrs.jid) {
						ev.emit('contacts.update', [{ id: WABinary.jidNormalizedUser(child.attrs.jid), isBusiness: false }]);
					}
				} else if (child?.tag === 'wa_ad_account_nonce') {

					ev.emit('business.ctwa-nonce', {
						jid: from,
						nonce: child.content ? Buffer.from(child.content).toString('utf-8') : undefined
					});
				}
				break;
			case 'hosted':

				if (child?.tag === 'onboarding_status') {
					ev.emit('coexistence.update', {
						jid: from,
						kind: 'onboarding',
						status: child.attrs.status,
						productSurface: child.attrs['product_surface']
					});
				} else if (child?.tag === 'offboarding') {
					ev.emit('coexistence.update', {
						jid: from,
						kind: 'offboarding',
						productSurface: child.attrs['product_surface']
					});
				}
				break;
			case 'link_code_companion_reg':
				const linkCodeCompanionReg = WABinary.getBinaryNodeChild(node, 'link_code_companion_reg');
				const refBuffer = WABinary.getBinaryNodeChildBuffer(linkCodeCompanionReg, 'link_code_pairing_ref');
				const primaryIdentityPublicKeyBuffer = WABinary.getBinaryNodeChildBuffer(
					linkCodeCompanionReg,
					'primary_identity_pub'
				);
				const primaryEphemeralPublicKeyWrappedBuffer = WABinary.getBinaryNodeChildBuffer(
					linkCodeCompanionReg,
					'link_code_pairing_wrapped_primary_ephemeral_pub'
				);
				if (
					refBuffer === undefined ||
					primaryIdentityPublicKeyBuffer === undefined ||
					primaryEphemeralPublicKeyWrappedBuffer === undefined
				) {

					logger.debug({ id: node.attrs.id, type: node.attrs.type }, 'skipping empty link code companion registration');
					break;
				}
				const ref = toRequiredBuffer(refBuffer);
				const primaryIdentityPublicKey = toRequiredBuffer(primaryIdentityPublicKeyBuffer);
				const primaryEphemeralPublicKeyWrapped = toRequiredBuffer(primaryEphemeralPublicKeyWrappedBuffer);
				const codePairingPublicKey = await decipherLinkPublicKey(primaryEphemeralPublicKeyWrapped);
				const companionSharedKey = Utils.Curve.sharedKey(
					authState.creds.pairingEphemeralKeyPair.private,
					codePairingPublicKey
				);
				const random = nodeCrypto.randomBytes(32);
				const linkCodeSalt = nodeCrypto.randomBytes(32);
				const linkCodePairingExpanded = Utils.hkdf(companionSharedKey, 32, {
					salt: linkCodeSalt,
					info: 'link_code_pairing_key_bundle_encryption_key'
				});
				const encryptPayload = Buffer.concat([
					Buffer.from(authState.creds.signedIdentityKey.public),
					primaryIdentityPublicKey,
					random
				]);
				const encryptIv = nodeCrypto.randomBytes(12);
				const encrypted = Utils.aesEncryptGCM(
					encryptPayload,
					linkCodePairingExpanded,
					encryptIv,
					Buffer.alloc(0)
				);
				const encryptedPayload = Buffer.concat([linkCodeSalt, encryptIv, encrypted]);
				const identitySharedKey = Utils.Curve.sharedKey(
					authState.creds.signedIdentityKey.private,
					primaryIdentityPublicKey
				);
				const identityPayload = Buffer.concat([companionSharedKey, identitySharedKey, random]);
				authState.creds.advSecretKey = Buffer.from(
					Utils.hkdf(identityPayload, 32, { info: 'adv_secret' })
				).toString('base64');
				await query({
					tag: 'iq',
					attrs: {
						to: WABinary.S_WHATSAPP_NET,
						type: 'set',
						id: sock.generateMessageTag(),
						xmlns: 'md'
					},
					content: [
						{
							tag: 'link_code_companion_reg',
							attrs: {
								jid: authState.creds.me.id,
								stage: 'companion_finish'
							},
							content: [
								{
									tag: 'link_code_pairing_wrapped_key_bundle',
									attrs: {},
									content: encryptedPayload
								},
								{
									tag: 'companion_identity_public',
									attrs: {},
									content: authState.creds.signedIdentityKey.public
								},
								{
									tag: 'link_code_pairing_ref',
									attrs: {},
									content: ref
								}
							]
						}
					]
				});
				authState.creds.registered = true;
				ev.emit('creds.update', authState.creds);
				break;
			case 'privacy_token':
				await handlePrivacyTokenNotification(node);
				break;
			case 'security':

				const securityType = child?.tag || node.attrs.type;
				const securityData = {
					type: securityType,
					jid: from,
					timestamp: node.attrs.t ? +node.attrs.t : Math.floor(Date.now() / 1000),
					details: child?.attrs || {}
				};
				logger.warn({ securityData }, 'received security notification');
				ev.emit('security.alert', securityData);
				break;
			case 'identity':

				const identityJid = node.attrs.from;
				const identityNewKey = child?.content ? Buffer.from(child.content) : undefined;
				ev.emit('identity.update', {
					jid: WABinary.jidNormalizedUser(identityJid),
					newIdentityKey: identityNewKey,
					timestamp: node.attrs.t ? +node.attrs.t : Math.floor(Date.now() / 1000)
				});
				break;
			case 'server':

				const serverTag = child?.tag;
				if (serverTag === 'config') {
					const configData = {};
					for (const attr of Object.keys(child?.attrs || {})) {
						configData[attr] = child.attrs[attr];
					}
					ev.emit('server.config', configData);
				} else if (serverTag === 'app_state_key') {

					logger.info('server pushed app state key update');
					await resyncAppState(['critical_block', 'regular_high', 'regular_low'], false);
				} else {
					logger.debug({ node }, 'unhandled server notification');
				}
				break;
			case 'status':

				const statusOwner = node.attrs.from;
				const statusText = child?.content ? child.content.toString() : undefined;
				if (statusOwner && statusText !== undefined) {
					ev.emit('contacts.update', [
						{
							id: WABinary.jidNormalizedUser(statusOwner),
							status: statusText
						}
					]);
				}
				break;
			case 'usync':

				const usyncResults = WABinary.getBinaryNodeChildren(child || node, 'user');
				if (usyncResults.length) {
					const updates = usyncResults
						.map(u => ({
							id: WABinary.jidNormalizedUser(u.attrs.jid),
							...(u.attrs.lid ? { lid: u.attrs.lid } : {}),
							...(u.attrs.username ? { username: u.attrs.username } : {}),
							...(u.attrs.status ? { status: u.attrs.status } : {})
						}))
						.filter(u => u.id);
					if (updates.length) {
						ev.emit('contacts.update', updates);
					}
				}
				break;
			case 'interop':

				await handleInteropNotification(node, child);
				break;
		}
		if (Object.keys(result).length) {
			return result;
		}
	};

	const tcTokenKnownJids = new Set();
	const tcTokenIndexLoaded = (async () => {
		try {
			const jids = await tcTokenUtils.readTcTokenIndex(authState.keys);
			for (const jid of jids) tcTokenKnownJids.add(jid);
			logger.debug({ count: tcTokenKnownJids.size }, 'loaded tctoken index');
		} catch (err) {
			logger.warn({ err: err?.message }, 'failed to load tctoken index');
		}
	})();
	let tcTokenIndexTimer;
	async function flushTcTokenIndex() {
		if (tcTokenIndexTimer) {
			clearTimeout(tcTokenIndexTimer);
			tcTokenIndexTimer = undefined;
		}
		const write = await tcTokenUtils.buildMergedTcTokenIndexWrite(authState.keys, tcTokenKnownJids);
		return authState.keys.set({ tctoken: write });
	}
	function scheduleTcTokenIndexSave() {
		if (tcTokenIndexTimer) {
			clearTimeout(tcTokenIndexTimer);
		}
		tcTokenIndexTimer = setTimeout(() => {
			tcTokenIndexTimer = undefined;
			flushTcTokenIndex().catch(err => {
				logger.warn({ err: err?.message }, 'failed to save tctoken index');
			});
		}, 5000);
	}
	function trackTcTokenJid(jid) {
		if (jid && jid !== tcTokenUtils.TC_TOKEN_INDEX_KEY && !tcTokenKnownJids.has(jid)) {
			tcTokenKnownJids.add(jid);
			scheduleTcTokenIndexSave();
		}
	}
	const handlePrivacyTokenNotification = async node => {
		const tokensNode = WABinary.getBinaryNodeChild(node, 'tokens');
		if (!tokensNode) return;
		const from = WABinary.jidNormalizedUser(node.attrs.from);

		const senderLid =
			node.attrs.sender_lid && WABinary.isLidUser(WABinary.jidNormalizedUser(node.attrs.sender_lid))
				? WABinary.jidNormalizedUser(node.attrs.sender_lid)
				: undefined;
		const fallbackJid = senderLid ?? (await tcTokenUtils.resolveTcTokenJid(from, getLIDForPN));
		logger.debug({ from, storageJid: fallbackJid }, 'processing privacy token notification');
		await tcTokenUtils.storeTcTokensFromIqResult({
			result: node,
			fallbackJid,
			keys: authState.keys,
			getLIDForPN,
			onNewJidStored: trackTcTokenJid
		});
	};
	async function decipherLinkPublicKey(data) {
		const buffer = toRequiredBuffer(data);
		const salt = buffer.slice(0, 32);
		const secretKey = await Utils.derivePairingCodeKey(authState.creds.pairingCode, salt);
		const iv = buffer.slice(32, 48);
		const payload = buffer.slice(48, 80);
		return Utils.aesDecryptCTR(payload, secretKey, iv);
	}
	function toRequiredBuffer(data) {
		if (data === undefined) {
			throw new Boom.Boom('Invalid buffer', { statusCode: 400 });
		}
		return data instanceof Buffer ? data : Buffer.from(data);
	}
	const willSendMessageAgain = async (id, participant) => {
		const key = `${id}:${participant}`;
		const retryCount = (await msgRetryCache.get(key)) || 0;
		return retryCount < maxMsgRetryCount;
	};
	const updateSendMessageAgainCount = async (id, participant) => {
		const key = `${id}:${participant}`;
		const newValue = ((await msgRetryCache.get(key)) || 0) + 1;
		await msgRetryCache.set(key, newValue);
	};
	const sendMessagesAgain = async (key, ids, retryNode) => {
		const remoteJid = key.remoteJid;
		const participant = key.participant || remoteJid;
		const retryCount = Number(retryNode?.attrs?.count) || 1;

		const msgs = [];
		for (const id of ids) {
			let msg;

			if (messageRetryManager) {
				const cachedMsg = messageRetryManager.getRecentMessage(remoteJid, id);
				if (cachedMsg) {
					msg = cachedMsg.message;
					logger.debug({ jid: remoteJid, id }, 'found message in retry cache');
				}
			}

			if (!msg) {
				msg = await getMessage({ ...key, id });
				if (msg) {
					logger.debug({ jid: remoteJid, id }, 'found message via getMessage');
				}
			}
			msgs.push(msg);
		}

		const sendToAll = WABinary.jidDecode(participant)?.device === undefined;

		let shouldRecreateSession = false;
		let recreateReason = '';
		if (enableAutoSessionRecreation && messageRetryManager && retryCount > 1) {
			try {
				const hasSession = await signalRepository.validateSession(participant);
				const result = messageRetryManager.shouldRecreateSession(participant, hasSession.exists);
				shouldRecreateSession = result.recreate;
				recreateReason = result.reason;
				if (shouldRecreateSession) {
					logger.debug({ participant, retryCount, reason: recreateReason }, 'recreating session for outgoing retry');
					await signalRepository.deleteSession([participant]);
				}
			} catch (error) {
				logger.warn({ error, participant }, 'failed to check session recreation for outgoing retry');
			}
		}
		await assertSessions([participant], true);
		if (WABinary.isJidGroup(remoteJid)) {
			await authState.keys.set({ 'sender-key-memory': { [remoteJid]: null } });
		}
		logger.debug({ participant, sendToAll, shouldRecreateSession, recreateReason }, 'forced new session for retry recp');
		for (const [i, msg] of msgs.entries()) {
			if (!ids[i]) continue;
			if (msg && (await willSendMessageAgain(ids[i], participant))) {
				const selectiveStore = await authState.keys.get('selective-group-message', [ids[i]]);
				const selectiveInfo = selectiveStore?.[ids[i]];
				if (selectiveInfo) {
					const expired = selectiveInfo.expires !== undefined && selectiveInfo.expires < Date.now();
					const allowed = !sendToAll && !expired && await isSelectiveRetryAllowed(participant, selectiveInfo);
					if (!allowed) {
						if (expired) {
							await authState.keys.set({ 'selective-group-message': { [ids[i]]: null } });
						}
						logger.info({ msgId: ids[i], participant, sendToAll, mode: selectiveInfo.mode }, 'blocked unauthorized selective group retry');
						continue;
					}
				}
				await updateSendMessageAgainCount(ids[i], participant);
				const msgRelayOpts = { messageId: ids[i] };
				if (selectiveInfo && selectiveInfo.mode !== 'only') {
					msgRelayOpts.selective = selectiveInfo.selection || { type: 'include', users: selectiveInfo.recipients || [] };
				}
				if (sendToAll) {
					msgRelayOpts.useUserDevicesCache = false;
				} else {
					msgRelayOpts.participant = {
						jid: participant,
						count: retryCount
					};
				}
				await relayMessage(key.remoteJid, msg, msgRelayOpts);
				messageRetryManager?.markRetrySuccess(ids[i], remoteJid);
			} else {
				logger.debug({ jid: key.remoteJid, id: ids[i] }, 'recv retry request, but message not available');
			}
		}
	};
	const handleReceipt = async node => {
		const { attrs, content } = node;
		const callOfferReceipt = WABinary.getBinaryNodeChild(node, 'offer');
		if (callOfferReceipt?.attrs?.['call-id']) {
			ev.emit('wa-call.receipt', {
				callId: callOfferReceipt.attrs['call-id'],
				callCreator: callOfferReceipt.attrs['call-creator'],
				from: attrs.participant || attrs.from,
				to: attrs.recipient,
				id: attrs.id,
				timestamp: attrs.t ? Number(attrs.t) * 1000 : undefined
			});
		}
		const senderJid = attrs.participant || attrs.from;
		const senderServer = WABinary.jidDecode(senderJid)?.server;
		const isLid = senderServer === 'lid' || senderServer === 'hosted.lid';
		const ownJid = isLid ? authState.creds.me?.lid : authState.creds.me?.id;
		const isNodeFromMe = !!senderJid && !!ownJid && WABinary.areJidsSameUser(senderJid, ownJid);
		const remoteJid = !isNodeFromMe || WABinary.isJidGroup(attrs.from) ? attrs.from : attrs.recipient;
		const fromMe = !attrs.recipient || ((attrs.type === 'retry' || attrs.type === 'sender') && isNodeFromMe);
		const key = {
			remoteJid,
			id: '',
			fromMe,
			participant: attrs.participant
		};
		if (shouldIgnoreJid(remoteJid) && remoteJid !== WABinary.S_WHATSAPP_NET) {
			logger.debug({ remoteJid }, 'ignoring receipt from jid');
			await sendMessageAck(node);
			return;
		}
		const ids = [...new Set([attrs.id, ...(Array.isArray(content) ? content
			.filter(child => child?.tag === 'list')
			.flatMap(listNode => WABinary.getBinaryNodeChildren(listNode, 'item').map(item => item.attrs?.id)) : [])].filter(Boolean))];

		if (attrs.type === 'media-retry') {
			const mediaRetryNode =
				WABinary.getBinaryNodeChild(node, 'media-retry') ||
				WABinary.getBinaryNodeChild(node, 'media_retry');
			ev.emit('messages.media-retry', {
				ids,
				from: attrs.from,
				participant: attrs.participant,
				t: attrs.t,
				retryAttrs: mediaRetryNode?.attrs
			});
			await sendMessageAck(node).catch(ackError => {
				logger.error({ ackError }, 'failed to ack media-retry receipt');
				throw ackError;
			});
			return;
		}

		if (attrs.type === 'server-error') {
			const errorNode = WABinary.getBinaryNodeChild(node, 'error');
			ev.emit('messages.server-error', {
				ids,
				from: attrs.from,
				participant: attrs.participant,
				t: attrs.t,
				errorCode: errorNode?.attrs?.code || attrs.error_code,
				errorText: errorNode?.attrs?.text || errorNode?.content?.toString?.()
			});
			await sendMessageAck(node).catch(ackError => {
				logger.error({ ackError }, 'failed to ack server-error receipt');
				throw ackError;
			});
			return;
		}

		if (attrs.receipt_agg) {
			ev.emit('receipt.batched', {
				ids,
				from: attrs.from,
				participant: attrs.participant,
				type: attrs.type,
				t: attrs.t,
				receiptAgg: attrs.receipt_agg
			});

		}
		try {
			await Promise.all([
				receiptMutex.mutex(async () => {
					const status = Utils.getStatusFromReceiptType(attrs.type);
					if (
						typeof status !== 'undefined' &&

						(status >= WAProto.proto.WebMessageInfo.Status.SERVER_ACK || !isNodeFromMe)
					) {
						if (WABinary.isJidGroup(remoteJid) || WABinary.isJidStatusBroadcast(remoteJid)) {
							if (attrs.participant) {
								const updateKey = status === WAProto.proto.WebMessageInfo.Status.PLAYED
									? 'playedTimestamp'
									: status === WAProto.proto.WebMessageInfo.Status.READ
										? 'readTimestamp'
										: 'receiptTimestamp';
								ev.emit(
									'message-receipt.update',
									ids.map(id => ({
										key: { ...key, id },
										receipt: {
											userJid: WABinary.jidNormalizedUser(attrs.participant),
											[updateKey]: +attrs.t
										}
									}))
								);
							}
						} else {
							ev.emit(
								'messages.update',
								ids.map(id => ({
									key: { ...key, id },
									update: { status, messageTimestamp: Utils.toNumber(+(attrs.t ?? 0)) }
								}))
							);
						}
					}
					if (attrs.type === 'retry') {

						key.participant = key.participant || attrs.from;
						const retryNode = WABinary.getBinaryNodeChild(node, 'retry');
						if (ids.length && key.participant) {
							if (key.fromMe) {
								try {
									logger.debug({ attrs, key }, 'recv retry request');
									await sendMessagesAgain(key, ids, retryNode);
								} catch (error) {
									logger.error(
										{ key, ids, trace: error instanceof Error ? error.stack : 'Unknown error' },
										'error in sending message again'
									);
								}
							} else {
								logger.info({ attrs, key }, 'recv retry for not fromMe message');
							}
						} else {
							logger.info({ attrs, key, ids }, 'will not process retry receipt without message IDs or participant');
						}
					}
				})
			]);
		} catch (error) {
			logger.error({ error, node }, 'failed to process receipt');
			await sendMessageAck(node, Utils.NACK_REASONS.UnhandledError).catch(ackError => {
				logger.error({ ackError }, 'failed to nack receipt');
				throw ackError;
			});
			return;
		}
		await sendMessageAck(node).catch(ackError => {
			logger.error({ ackError }, 'failed to ack receipt');
			throw ackError;
		});
	};
	const handleNotification = async node => {
		const remoteJid = node.attrs.from;
		if (shouldIgnoreJid(remoteJid) && remoteJid !== WABinary.S_WHATSAPP_NET) {
			logger.debug({ remoteJid, id: node.attrs.id }, 'ignored notification');
			await sendMessageAck(node);
			return;
		}
		try {
			await Promise.all([
				notificationMutex.mutex(async () => {
					const msg = await processNotification(node);
					if (msg) {
						const fromMe = WABinary.areJidsSameUser(node.attrs.participant || remoteJid, authState.creds.me.id);
						const { senderAlt: participantAlt, addressingMode } = Utils.extractAddressingContext(node);
						msg.key = {
							remoteJid,
							fromMe,
							participant: node.attrs.participant,
							participantAlt,
							participantUsername: node.attrs.participant_username,
							addressingMode,
							id: node.attrs.id,
							...(msg.key || {})
						};
						msg.participant ?? (msg.participant = node.attrs.participant);
						msg.messageTimestamp = +node.attrs.t;
						let groupDataForNormalization;
						if (WABinary.isJidGroup(msg?.key?.remoteJid)) {
							try {
								groupDataForNormalization =
									(config.useCachedGroupMetadata && config.cachedGroupMetadata
										? await config.cachedGroupMetadata(msg.key.remoteJid)
										: undefined) || (await sock.groupMetadata(msg.key.remoteJid));
							} catch (error) {
								logger.debug(
									{ error, jid: msg.key.remoteJid },
									'failed to fetch group metadata for recv jid normalization'
								);
							}
						}
						await jidDisplayNormalization.normalizeMessageForDisplayJids(
							msg,
							signalRepository,
							logger,
							groupDataForNormalization
						);
						const fullMsg = WAProto.proto.WebMessageInfo.fromObject(msg);
						await upsertMessage(fullMsg, 'append');
					}
				})
			]);
		} catch (error) {
			logger.error({ error, node }, 'failed to process notification');
			await sendMessageAck(node, Utils.NACK_REASONS.UnhandledError).catch(ackError => {
				logger.error({ ackError }, 'failed to nack notification');
				throw ackError;
			});
			return;
		}
		await sendMessageAck(node).catch(ackError => {
			logger.error({ ackError }, 'failed to ack notification');
			throw ackError;
		});
	};
	const handleMessageInternal = async node => {
		const isInteropNode = WABinary.isInteropUser(node.attrs.from);
		if (isInteropNode) {
			logger.info(
				{
					from: node.attrs.from,
					id: node.attrs.id,
					type: node.attrs.type,
					sts: node.attrs.sts,
					display_name: node.attrs.display_name,
					encType: WABinary.getBinaryNodeChild(node, 'enc')?.attrs?.type
				},
				'[interop] node arrived'
			);
		}
		if (shouldIgnoreJid(node.attrs.from) && node.attrs.from !== WABinary.S_WHATSAPP_NET) {
			if (isInteropNode) logger.warn({ from: node.attrs.from }, '[interop] node dropped by shouldIgnoreJid');
			logger.debug({ key: node.attrs.key }, 'ignored message');
			await sendMessageAck(node, Utils.NACK_REASONS.UnhandledError);
			return;
		}
		const groupJid = node.attrs.from;
		const communityJid = linkedParentMap[groupJid];
		const encNode = WABinary.getBinaryNodeChild(node, 'enc');

		if (encNode?.attrs.type === 'msmsg') {
			const metaNode = WABinary.getBinaryNodeChild(node, 'meta');
			const botNode = WABinary.getBinaryNodeChild(node, 'bot');
			const isMuseMessage = WABinary.jidNormalizedUser(node.attrs.from || '') === MUSE_AI_JID;
			const targetIds = isMuseMessage
				? [metaNode?.attrs?.target_id].filter(Boolean)
				: [...new Set([metaNode?.attrs?.target_id, botNode?.attrs?.edit_target_id].filter(Boolean))];
			let secretFound = false;
			if (isMuseMessage && targetIds.length) {
				const chatJid = WABinary.jidNormalizedUser(node.attrs.from);
				const senderJids = [...new Set([
					metaNode?.attrs?.target_sender_jid,
					authState.creds.me.lid,
					authState.creds.me.id
				].filter(Boolean).map(jid => WABinary.jidNormalizedUser(jid)))];
				const storageKeys = senderJids.map(senderJid => `${chatJid}|${senderJid}|${targetIds[0]}`);
				try {
					const storedSecrets = await authState.keys.get('bot-message-secrets', storageKeys);
					for (const storageKey of storageKeys) {
						const stored = storedSecrets[storageKey];
						if (!stored) continue;
						const secret = typeof stored === 'string'
							? Buffer.from(stored, 'base64')
							: Buffer.isBuffer(stored)
								? stored
								: stored instanceof Uint8Array
									? Buffer.from(stored.buffer, stored.byteOffset, stored.byteLength)
									: null;
						if (!secret || secret.length !== 32) continue;
						Utils.setBotMessageSecret(targetIds[0], secret, chatJid);
						secretFound = true;

						break;
					}
				} catch (error) {
					logger.error({ error, chatJid, targetId: targetIds[0] }, 'failed to restore Muse root message secret');
				}
				if (!secretFound) {

				}
			}
			if (getMessage && (!isMuseMessage || !secretFound)) {
				const remoteJids = isMuseMessage
					? [node.attrs.from].filter(Boolean)
					: [...new Set([node.attrs.from, node.attrs.recipient].filter(value => typeof value === 'string' && value.length))];
				for (const targetId of targetIds) {
					for (const remoteJid of remoteJids) {
						try {
							const targetMessage = await getMessage({ remoteJid, id: targetId, fromMe: true });
							const secretOptions = [
								targetMessage?.messageContextInfo?.messageSecret,
								targetMessage?.message?.messageContextInfo?.messageSecret,
								targetMessage?.deviceSentMessage?.message?.messageContextInfo?.messageSecret,
								targetMessage?.message?.deviceSentMessage?.message?.messageContextInfo?.messageSecret
							];
							const secret = secretOptions.find(value => value && (value.length === 32 || value.byteLength === 32));
							if (secret) {
								Utils.setBotMessageSecret(targetId, secret, node.attrs.from);
								secretFound = true;
								if (isMuseMessage) {
									const secretBuffer = Buffer.isBuffer(secret)
										? secret
										: secret instanceof Uint8Array
										? Buffer.from(secret.buffer, secret.byteOffset, secret.byteLength)
										: typeof secret === 'string'
											? Buffer.from(secret, 'base64')
											: null;
									if (secretBuffer?.length === 32) {
										const chatJid = WABinary.jidNormalizedUser(node.attrs.from);
										const senderJids = [...new Set([
											metaNode?.attrs?.target_sender_jid,
											authState.creds.me.lid,
											authState.creds.me.id
										].filter(Boolean).map(jid => WABinary.jidNormalizedUser(jid)))];
										const entries = {};
										for (const senderJid of senderJids) {
											entries[`${chatJid}|${senderJid}|${targetId}`] = secretBuffer.toString('base64');
										}
										await authState.keys.set({ 'bot-message-secrets': entries });

									}
								}
								break;
							}
						} catch (err) {
							logger.debug({ err: err?.message, targetId, remoteJid }, 'failed to retrieve message secret for msmsg');
						}
					}
					if (secretFound) break;
				}
			}
			if (isMuseMessage && !secretFound) {

			}
		}
		let acked = false;
		let msg;
		try {
			const {
				fullMessage: decryptedMsg,
				category,
				author,
				decrypt
			} = Utils.decryptMessageNode(
				node,
				authState.creds.me.id,
				authState.creds.me.lid || '',
				signalRepository,
				logger
			);
			msg = decryptedMsg;
			if (isInteropNode) {
				logger.info(
					{ remoteJid: msg.key.remoteJid, id: msg.key.id, fromMe: msg.key.fromMe, pushName: msg.pushName },
					'[interop] decodeMessageNode OK'
				);
			}
			const alt = msg.key.participantAlt || msg.key.remoteJidAlt;

			if (!!alt) {
				const altServer = WABinary.jidDecode(alt)?.server;
				const primaryJid = msg.key.participant || msg.key.remoteJid;
				if (altServer === 'lid') {
					if (!(await signalRepository.lidMapping.getPNForLID(alt))) {
						await signalRepository.lidMapping.storeLIDPNMappings([{ lid: alt, pn: primaryJid }]);
						await signalRepository.migrateSession(primaryJid, alt);
					}
				} else {
					await signalRepository.lidMapping.storeLIDPNMappings([{ lid: primaryJid, pn: alt }]);
					await signalRepository.migrateSession(alt, primaryJid);
				}
			} else if (msg.key.addressingMode === 'lid') {

				const primaryJid = msg.key.participant || msg.key.remoteJid;
				if (WABinary.isLidUser(primaryJid)) {
					try {
						const pn = await signalRepository.lidMapping.getPNForLID(primaryJid);

						const pnJid = pn ? WABinary.jidNormalizedUser(pn) : '';
						if (pnJid) {
							if (WABinary.isJidGroup(msg.key.remoteJid)) {
								msg.key.participantAlt = pnJid;
							} else {
								msg.key.remoteJidAlt = pnJid;
							}
							logger.debug({ lid: primaryJid, pn: pnJid }, 'recovered alt JID from LID mapping store');
						}
					} catch (err) {

						logger.warn({ err, lid: primaryJid }, 'failed to recover alt JID from LID mapping store');
					}
				}
			}
			await messageMutex.mutex(async () => {
				await decrypt();
				const museRootMessage = msg.message?.deviceSentMessage?.message || msg.message;
				const museRootChatJid = museRootMessage?.rootSecretDistributeMessage?.chatJid;
				const museMessageSecret = msg.message?.messageContextInfo?.messageSecret || museRootMessage?.messageContextInfo?.messageSecret;
				if (msg.key?.fromMe && museRootChatJid && museMessageSecret) {
					const secret = Buffer.isBuffer(museMessageSecret)
						? museMessageSecret
						: museMessageSecret instanceof Uint8Array
							? Buffer.from(museMessageSecret.buffer, museMessageSecret.byteOffset, museMessageSecret.byteLength)
							: null;
					if (secret?.length === 32 && msg.key.id) {
						const chatJid = WABinary.jidNormalizedUser(museRootChatJid);
						const senderJids = [...new Set([
							authState.creds.me.lid,
							authState.creds.me.id
						].filter(Boolean).map(jid => WABinary.jidNormalizedUser(jid)))];
						const entries = {};
						for (const senderJid of senderJids) {
							entries[`${chatJid}|${senderJid}|${msg.key.id}`] = secret.toString('base64');
						}
						try {
							await authState.keys.set({ 'bot-message-secrets': entries });
							Utils.setBotMessageSecret(msg.key.id, secret, chatJid);

						} catch (error) {
							logger.error({ error, chatJid, rootId: msg.key.id }, 'failed to persist Muse root message secret');
						}
					}
				}
				if (isInteropNode) {
					const stubType = msg.messageStubType;
					const stubText = msg.messageStubParameters?.[0];
					logger.info(
						{
							id: msg.key.id,
							hasMessage: !!msg.message,
							messageKeys: msg.message ? Object.keys(msg.message) : [],
							stubType,
							stubText
						},
						'[interop] decrypt() done'
					);
				}
				if (msg.key?.remoteJid && msg.key?.id && msg.message && messageRetryManager) {
					messageRetryManager.addRecentMessage(msg.key.remoteJid, msg.key.id, msg.message);
				}

				if (msg.messageStubType === WAProto.proto.WebMessageInfo.StubType.CIPHERTEXT && msg.category !== 'peer') {
					const errorMessage = msg?.messageStubParameters?.[0] || '';
					if (msg?.messageStubParameters?.[0] === Utils.MISSING_KEYS_ERROR_TEXT) {
						if (isInteropNode) logger.warn({ id: msg.key.id }, '[interop] decrypt failed: MISSING_KEYS');
						acked = true;
						return sendMessageAck(node, Utils.NACK_REASONS.ParsingError);
					}
					const oldSenderKeyCounter = /^Received message with old counter:\s*(\d+),\s*(\d+)$/.exec(errorMessage);
					if (
						oldSenderKeyCounter &&
						(encNode?.attrs?.type === 'skmsg' || encNode?.attrs?.type === 'frskmsg')
					) {
						logger.debug(
							{
								messageId: msg.key.id,
								group: msg.key.remoteJid,
								author: msg.key.participant,
								storedIteration: Number(oldSenderKeyCounter[1]),
								incomingIteration: Number(oldSenderKeyCounter[2])
							},
							'dropping group message with an already-consumed sender-key counter'
						);
						acked = true;
						return sendMessageAck(node, Utils.NACK_REASONS.SignalErrorOldCounter);
					}
					if (msg.messageStubParameters?.[0] === Utils.NO_MESSAGE_FOUND_ERROR_TEXT) {

						const unavailableNode = WABinary.getBinaryNodeChild(node, 'unavailable');
						const unavailableType = unavailableNode?.attrs?.type;
						if (
							unavailableType === 'bot_unavailable_fanout' ||
							unavailableType === 'hosted_unavailable_fanout' ||
							unavailableType === 'view_once_unavailable_fanout'
						) {
							logger.debug(
								{ msgId: msg.key.id, unavailableType },
								'skipping placeholder resend for excluded unavailable type'
							);
							acked = true;
							return sendMessageAck(node);
						}
						const messageAge = Utils.unixTimestampSeconds() - Utils.toNumber(msg.messageTimestamp);
						if (messageAge > Defaults.PLACEHOLDER_MAX_AGE_SECONDS) {
							logger.debug({ msgId: msg.key.id, messageAge }, 'skipping placeholder resend for old message');
							acked = true;
							return sendMessageAck(node);
						}

						const cleanKey = {
							remoteJid: msg.key.remoteJid,
							fromMe: msg.key.fromMe,
							id: msg.key.id,
							participant: msg.key.participant
						};

						const msgData = {
							key: msg.key,
							messageTimestamp: msg.messageTimestamp,
							pushName: msg.pushName,
							participant: msg.participant,
							verifiedBizName: msg.verifiedBizName
						};
						requestPlaceholderResend(cleanKey, msgData)
							.then(requestId => {
								if (requestId && requestId !== 'RESOLVED') {
									logger.debug({ msgId: msg.key.id, requestId }, 'requested placeholder resend for unavailable message');
									ev.emit('messages.update', [
										{
											key: msg.key,
											update: { messageStubParameters: [Utils.NO_MESSAGE_FOUND_ERROR_TEXT, requestId] }
										}
									]);
								}
							})
							.catch(err => {
								logger.warn({ err, msgId: msg.key.id }, 'failed to request placeholder resend for unavailable message');
							});
						acked = true;
						await sendMessageAck(node);

					} else {

						if (WABinary.isJidStatusBroadcast(msg.key.remoteJid)) {
							const messageAge = Utils.unixTimestampSeconds() - Utils.toNumber(msg.messageTimestamp);
							if (messageAge > Defaults.STATUS_EXPIRY_SECONDS) {
								logger.debug(
									{ msgId: msg.key.id, messageAge, remoteJid: msg.key.remoteJid },
									'skipping retry for expired status message'
								);
								acked = true;
								return sendMessageAck(node);
							}
						}
						const isPreKeyError = errorMessage.includes('PreKey');
						logger.debug(`[handleMessage] Attempting retry request for failed decryption`);

						await retryMutex.mutex(async () => {
							try {
								if (!ws.isOpen) {
									logger.debug({ node }, 'Connection closed, skipping retry');
									return;
								}

								if (isPreKeyError) {
									logger.info({ error: errorMessage }, 'PreKey error detected, uploading and retrying');
									try {
										logger.debug('Uploading pre-keys for error recovery');
										await uploadPreKeys(5);
										logger.debug('Waiting for server to process new pre-keys');
										await Utils.delay(1000);
									} catch (uploadErr) {
										logger.error({ uploadErr }, 'Pre-key upload failed, proceeding with retry anyway');
									}
								}
								const encNode = WABinary.getBinaryNodeChild(node, 'enc');
								await sendRetryRequest(node, !encNode);
								if (retryRequestDelayMs) {
									await Utils.delay(retryRequestDelayMs);
								}
							} catch (err) {
								logger.error({ err, isPreKeyError }, 'Failed to handle retry, attempting basic retry');

								try {
									const encNode = WABinary.getBinaryNodeChild(node, 'enc');
									await sendRetryRequest(node, !encNode);
								} catch (retryErr) {
									logger.error({ retryErr }, 'Failed to send retry after error handling');
								}
							}
							acked = true;
							await sendMessageAck(node, Utils.NACK_REASONS.UnhandledError);
						});
					}
				} else {
					if (messageRetryManager && msg.key.id) {
						messageRetryManager.cancelPendingPhoneRequest(msg.key.id, msg.key.remoteJid);
					}
					const isNewsletter = WABinary.isJidNewsletter(msg.key.remoteJid);
					if (!isNewsletter) {

						let type = undefined;
						let participant = msg.key.participant;
						if (communityJid) {
							msg.communityJid = communityJid;
						}
						if (category === 'peer') {

							type = 'peer_msg';
						} else if (msg.key.fromMe) {

							type = 'sender';

							if (WABinary.isLidUser(msg.key.remoteJid) || WABinary.isLidUser(msg.key.remoteJidAlt)) {
								participant = author;
							}
						} else if (!sendActiveReceipts) {
							type = 'inactive';
						}
						acked = true;

						const interopSts = WABinary.isInteropUser(msg.key.remoteJid) ? node.attrs.sts : undefined;
						await sendReceipt(msg.key.remoteJid, participant, [msg.key.id], type, interopSts);

						const isAnyHistoryMsg = Utils.getHistoryMsg(msg.message);
						if (isAnyHistoryMsg) {
							const jid = WABinary.jidNormalizedUser(msg.key.remoteJid);
							await sendReceipt(jid, undefined, [msg.key.id], 'hist_sync');
						}
					} else {
						acked = true;
						await sendMessageAck(node);
						logger.debug({ key: msg.key }, 'processed newsletter message without receipts');
					}
				}
				;Utils.cleanMessage(msg, authState.creds.me.id, authState.creds.me.lid);
				const msgTs = Utils.toNumber(msg.messageTimestamp);
				const isOfflineMessage = isOfflineFlag(node.attrs.offline) || msgTs < socketCreatedAt;
				const isPending = !isConnected || isOfflineMessage;
				if (isInteropNode) {
					logger.info(
						{
							id: msg.key.id,
							isPending,
							isConnected,
							offline: node.attrs.offline,
							msgTs,
							socketCreatedAt
						},
						isPending ? '[interop] upsert as append (pending/offline)' : '[interop] upsert as notify'
					);
				}
				if (isPending) {
					await upsertMessage(msg, 'append', {
						emitMessage: !isOfflineMessage || config.emitOfflineMessages
					});
					return;
				}
				let groupDataForNormalization;
				if (WABinary.isJidGroup(msg?.key?.remoteJid)) {
					try {
						groupDataForNormalization =
							(config.useCachedGroupMetadata && config.cachedGroupMetadata
								? await config.cachedGroupMetadata(msg.key.remoteJid)
								: undefined) || (await sock.groupMetadata(msg.key.remoteJid));
					} catch (error) {
						logger.debug({ error, jid: msg.key.remoteJid }, 'failed to fetch group metadata for recv jid normalization');
					}
				}
				await jidDisplayNormalization.normalizeMessageForDisplayJids(
					msg,
					signalRepository,
					logger,
					groupDataForNormalization
				);
				await upsertMessage(msg, 'notify');
			});
		} catch (error) {
			if (isInteropNode) {
				logger.error(
					{ error: error?.message, stack: error?.stack, from: node.attrs.from, id: node.attrs.id },
					'[interop] unhandled error in handleMessage'
				);
			}
			logger.error({ error, node: WABinary.binaryNodeToString(node) }, 'error in handling message');
			if (!acked) {

				const nackReason = WABinary.isJidStatusBroadcast(msg?.key?.remoteJid)
					? undefined
					: Utils.NACK_REASONS.UnhandledError;
				await sendMessageAck(node, nackReason).catch(ackError => {
					logger.error({ ackError }, 'failed to nack message after error');
					throw ackError;
				});
			}
		}
	};

	const handleMessage = node => {

		const conversationJid = node?.attrs?.from || node?.attrs?.participant || '';
		return incomingMessageMutex.mutex(conversationJid, () => handleMessageInternal(node));
	};

	const parseGroupCallRoster = groupInfoNode => {
		const rosterNode = groupInfoNode?.tag === 'group_info' ? groupInfoNode : WABinary.getBinaryNodeChild(groupInfoNode || {}, 'group_info') || groupInfoNode;
		const members = [
			...WABinary.getBinaryNodeChildren(rosterNode || {}, 'user'),
			...WABinary.getBinaryNodeChildren(rosterNode || {}, 'participant')
		];
		return members.map(memberNode => ({
			jid: memberNode.attrs?.jid,
			state: memberNode.attrs?.state,
			userPn: memberNode.attrs?.user_pn,
			reason: memberNode.attrs?.reason || memberNode.attrs?.error,
			nacked: !!(memberNode.attrs?.reason || memberNode.attrs?.error),
			tosNotAccepted: memberNode.attrs?.tos_not_accepted === '1' || memberNode.attrs?.tos_not_accepted === 'true',
			pid: memberNode.attrs?.pid === undefined ? undefined : Number(memberNode.attrs.pid),
			rekey: memberNode.attrs?.rekey === '1' || memberNode.attrs?.rekey === 'true',
			devices: WABinary.getBinaryNodeChildren(memberNode, 'device').map(deviceNode => ({
				jid: deviceNode.attrs?.jid,
				platform: deviceNode.attrs?.platform,
				pid: deviceNode.attrs?.pid === undefined ? undefined : Number(deviceNode.attrs.pid)
			}))
		}));
	};
	const decryptCallKeyFromNode = async (container, senderJid) => {
		const encNode = container?.tag === 'enc' ? container : WABinary.getBinaryNodeChild(container || {}, 'enc');
		if (!encNode?.content || !(Buffer.isBuffer(encNode.content) || encNode.content instanceof Uint8Array)) return null;
		const jid = senderJid || container?.attrs?.from;
		if (!jid) return null;
		const decrypted = await signalRepository.decryptMessage({
			jid,
			type: encNode.attrs?.type || 'msg',
			ciphertext: Buffer.from(encNode.content)
		});
		const message = WAProto.proto.Message.decode(Utils.unpadRandomMax16(decrypted));
		const callKey = message?.call?.callKey;
		return callKey?.length === 32 ? Buffer.from(callKey) : null;
	};
	const sendGroupCallRekey = async (callId, callCreator, transactionId, groupInfoNode) => {
		if (!callId || !callCreator || !groupInfoNode) return;
		const members = [
			...WABinary.getBinaryNodeChildren(groupInfoNode, 'user'),
			...WABinary.getBinaryNodeChildren(groupInfoNode, 'participant')
		];
		const rootRequestsRekey = ['1', 'true'].includes(String(groupInfoNode.attrs?.rekey || '').toLowerCase());
		const requestedMembers = new Set(members.filter(member =>
			['1', 'true'].includes(String(member.attrs?.rekey || '').toLowerCase())
		));
		if (!rootRequestsRekey && !requestedMembers.size) return;
		const selfJid = authState.creds.me?.lid || authState.creds.me?.id;
		const ownAliases = await getSelectiveRetryAliases(selfJid);
		const recipients = [];
		for (const userNode of members) {
			const memberRequestsRekey = requestedMembers.has(userNode);
			if (!rootRequestsRekey && !memberRequestsRekey) continue;
			const state = String(userNode.attrs?.state ?? '').toLowerCase();
			const isParticipant = userNode.tag === 'participant';
			const isConnected = state === 'connected' || state === '1';
			const pid = Number(userNode.attrs?.pid);
			if ((!isParticipant && !isConnected && !memberRequestsRekey) || (state && !isConnected) || ['1', 'true'].includes(String(userNode.attrs?.tos_not_accepted || '').toLowerCase()) || userNode.attrs?.reason || userNode.attrs?.error) continue;
			const userJid = userNode.attrs?.jid;
			if (!userJid || sharesCallAccount(await getSelectiveRetryAliases(userJid), ownAliases)) continue;
			if (isParticipant && Number.isInteger(pid) && pid >= 0) {
				const deviceJid = normalizeCallDeviceJid(userJid);
				if (deviceJid) recipients.push(deviceJid);
				continue;
			}
			for (const deviceNode of WABinary.getBinaryNodeChildren(userNode, 'device')) {
				const devicePid = Number(deviceNode.attrs?.pid);
				if (deviceNode.attrs?.pid === undefined || !Number.isInteger(devicePid) || devicePid < 0) continue;
				const deviceJid = normalizeCallDeviceJid(deviceNode.attrs?.jid);
				if (deviceJid) recipients.push(deviceJid);
			}
		}
		const uniqueRecipients = [...new Set(recipients)];
		if (!uniqueRecipients.length) return;
		const key = nodeCrypto.randomBytes(32);
		try {
			await assertSessions(uniqueRecipients, true);
			let sent = 0;
			for (const deviceJid of uniqueRecipients) {
				const { nodes, shouldIncludeDeviceIdentity } = await createParticipantNodes(
					[deviceJid],
					{ call: { callKey: new Uint8Array(key) } },
					{ count: '0' }
				);
				const findEnc = candidate => {
					if (!candidate || typeof candidate !== 'object') return null;
					if (candidate.tag === 'enc') return candidate;
					for (const child of WABinary.getAllBinaryNodeChildren(candidate)) {
						const found = findEnc(child);
						if (found) return found;
					}
					return null;
				};
				const encNode = nodes.map(findEnc).find(Boolean);
				if (!encNode) throw new Error(`Call key encryption produced no enc node for ${deviceJid}`);
				const content = [
					{ tag: 'encopt', attrs: { keygen: '2' }, content: undefined },
					{ ...encNode, attrs: { ...encNode.attrs, type: encNode.attrs?.type || 'msg' } }
				];
				if (shouldIncludeDeviceIdentity) {
					content.push({ tag: 'device-identity', attrs: {}, content: Utils.encodeSignedDeviceIdentity(authState.creds.account, true) });
				}
				await sendCallNode({
					tag: 'call',
					attrs: { to: deviceJid, id: generateCallStanzaId() },
					content: [{
						tag: 'enc_rekey',
						attrs: { 'call-id': callId, 'call-creator': callCreator, 'transaction-id': String(transactionId) },
						content
					}]
				});
				sent++;
			}

			await waCallMediaManager?.setCallKey(callId, key);
			logger.debug({ callId, transactionId, recipients: sent }, 'group-call media key distributed');
		} finally {
			key.fill(0);
		}
	};

const resolveCallDeviceJid = (signalNode, envelopeNode, status, callCreator) => {
	const signalAttrs = signalNode?.attrs || {};
	const envelopeAttrs = envelopeNode?.attrs || {};
	const directChildren = WABinary.getAllBinaryNodeChildren(signalNode || {});
	const childDeviceJids = directChildren
		.filter(child => child?.tag === 'device' || child?.tag === 'participant')
		.map(child => child.attrs?.jid || child.attrs?.participant)
		.filter(Boolean);
	const candidates = [
		signalAttrs['device-jid'],
		signalAttrs.device_jid,
		signalAttrs.participant,
		envelopeAttrs.participant,
		...childDeviceJids,
		signalAttrs.from,
		envelopeAttrs.from,
		...(status === 'offer' ? [callCreator] : [])
	];
	for (const candidate of candidates) {
		if (typeof candidate !== 'string' || !candidate.includes('@')) continue;
		const decoded = WABinary.jidDecode(candidate);
		if (decoded?.user && decoded?.server && Number(decoded.device) > 0) {
			return normalizeCallDeviceJid(candidate);
		}
	}
	return undefined;
};

const getCallSignalFingerprint = (envelopeNode, signalNode) => {
	const envelopeAttrs = envelopeNode?.attrs || {};
	const signalAttrs = signalNode?.attrs || {};
	const routingContext = JSON.stringify({
		from: signalAttrs.from || signalAttrs['call-creator'] || envelopeAttrs.from || '',
		to: envelopeAttrs.to || signalAttrs.to || '',
		participant: envelopeAttrs.participant || signalAttrs.participant || ''
	});
	return nodeCrypto.createHash('sha256')
		.update(routingContext)
		.update(WABinary.binaryNodeToString(signalNode))
		.digest('hex');
};

const handleCallSignal = async envelopeNode => {
	const context = getCallSignalContext(envelopeNode);
	const infoChild = context?.node;
	if (!infoChild) {
		logger.warn({ tag: envelopeNode?.tag, attrs: envelopeNode?.attrs }, 'ignoring unsupported call stanza');
		await sendMessageAck(envelopeNode, Utils.NACK_REASONS.UnhandledError)
			.catch(error => logger.error({ error }, 'failed to nack unsupported call stanza'));
		return;
	}

	const envelopeAttrs = envelopeNode?.tag === 'call' ? (envelopeNode.attrs || {}) : (infoChild.attrs || {});
	const attrs = infoChild.attrs || {};
	const status = Utils.getCallStatusFromNode(infoChild);
	const callId = attrs['call-id'] || envelopeAttrs['call-id'];
	const dedupKey = callId ? getCallSignalFingerprint(envelopeNode, infoChild) : null;
	let signalProcessed = false;

	if (dedupKey && callSignalDedupCache.has(dedupKey)) {
		await sendMessageAck(envelopeNode)
			.catch(error => logger.warn({ callId, error }, 'failed to ACK duplicate call signal'));
		return;
	}

	if (dedupKey) callSignalDedupCache.set(dedupKey, true);

	const senderJid = attrs.from || envelopeAttrs.from;
	const callCreator = attrs['call-creator'] || envelopeAttrs['call-creator'] || (status === 'offer' ? senderJid : undefined);
	const from = senderJid || (status === 'offer' ? callCreator : undefined);
	const call = {
		chatId: envelopeAttrs.from || attrs.from || callCreator,
		peerJid: envelopeAttrs.from || attrs.from || callCreator,
		from,
		...(callCreator ? { callCreator } : {}),
		callerPn: attrs['caller_pn'] || envelopeAttrs['caller_pn'],
		id: callId,
		date: (envelopeAttrs.t || attrs.t) ? new Date(+(envelopeAttrs.t || attrs.t) * 1000) : new Date(),
		offline: isOfflineFlag(envelopeAttrs.offline) || isOfflineFlag(attrs.offline),
		status,
		reason: attrs.reason || WABinary.getBinaryNodeChild(infoChild, 'reject')?.attrs?.reason || envelopeAttrs.reason
	};
	call.deviceJid = resolveCallDeviceJid(infoChild, envelopeNode, status, callCreator);
	call.mediaPeerJid = call.deviceJid || (status === 'offer' ? normalizeCallDeviceJid(callCreator) : undefined);

	try {
		if (status === 'offer') {
			const videoNode = WABinary.getBinaryNodeChild(infoChild, 'video');
			const audioNodes = WABinary.getBinaryNodeChildren(infoChild, 'audio');
			call.isVideo = !!videoNode;
			call.isGroup = attrs.type === 'group' || !!attrs['group-jid'] || !!WABinary.getBinaryNodeChild(infoChild, 'group_info');
			call.groupJid = attrs['group-jid'];
			const groupInfoNode = WABinary.getBinaryNodeChild(infoChild, 'group_info');
			if (groupInfoNode) call.participants = parseGroupCallRoster(groupInfoNode);
			if (audioNodes.length) {
				call.audioCodecs = audioNodes.map(node => ({ enc: node.attrs.enc, rate: node.attrs.rate ? +node.attrs.rate : undefined }));
				call.audioCodec = audioNodes[0].attrs.enc;
			}
			if (videoNode?.attrs?.dec) call.videoCodec = videoNode.attrs.dec;

			const encNodes = [
				...WABinary.getBinaryNodeChildren(infoChild, 'enc'),
				...WABinary.getBinaryNodeChildren(WABinary.getBinaryNodeChild(infoChild, 'destination') || {}, 'to')
					.flatMap(toNode => WABinary.getBinaryNodeChildren(toNode, 'enc'))
			];
			for (const encNode of encNodes) {
				if (!encNode?.content || !(Buffer.isBuffer(encNode.content) || encNode.content instanceof Uint8Array)) continue;
				try {
					const decrypted = await signalRepository.decryptMessage({
						jid: envelopeAttrs.from || from,
						type: encNode.attrs?.type || 'msg',
						ciphertext: Buffer.from(encNode.content)
					});
					const callMsg = WAProto.proto.Message.decode(Utils.unpadRandomMax16(decrypted));
					const callKey = callMsg?.call?.callKey;
					if (callKey?.length === 32) {
						call.callKey = Buffer.from(callKey);
						break;
					}
				} catch (error) {
					logger.debug({ error }, 'failed to decrypt call key candidate');
				}
			}
		} else if (status === 'waiting_room_request') {
			call.peerJid = attrs.from || attrs['peer-jid'] || attrs['user-jid'] || call.peerJid;
		}

		const existingCall = callId ? await callOfferCache.get(callId) : undefined;
		if (existingCall) {
			call.isVideo = existingCall.isVideo ?? call.isVideo;
			call.isGroup = existingCall.isGroup ?? call.isGroup;
			call.groupJid = call.groupJid || existingCall.groupJid;
			call.chatId = call.chatId || existingCall.chatId;
			call.peerJid = call.peerJid || existingCall.peerJid || call.chatId;
			call.mediaPeerJid = call.mediaPeerJid || existingCall.mediaPeerJid;
			call.deviceJid = call.deviceJid || existingCall.deviceJid;
			call.expectedDeviceJids = call.expectedDeviceJids || existingCall.expectedDeviceJids;
			call.displayJid = call.displayJid || existingCall.displayJid;
			call.callCreator = call.callCreator || existingCall.callCreator;
			call.callerPn = call.callerPn || existingCall.callerPn;
			call.audioCodecs = call.audioCodecs || existingCall.audioCodecs;
			call.audioCodec = call.audioCodec || existingCall.audioCodec;
			call.videoCodec = call.videoCodec || existingCall.videoCodec;
			call.callKey = call.callKey || existingCall.callKey;
		}

		const localCall = callId ? waCallManager?.getCall(callId) : null;
		call.isGroup = !!call.isGroup || !!localCall?.isGroup;
		call.isVideo = !!call.isVideo || !!localCall?.isVideo;
		call.groupJid = call.groupJid || localCall?.call?.groupJid;
		call.callCreator = call.callCreator || callCreatorById.get(callId) || localCall?.call?.callCreator;
		call.expectedDeviceJids = call.expectedDeviceJids || localCall?.expectedDeviceJids || [];
		call.peerJid = localCall?.peerJid || call.peerJid || call.chatId || call.from;

		if (status === 'peer_state') {
			const stateChild = WABinary.getBinaryNodeChild(infoChild, 'peer_state');
			call.state = stateChild?.attrs?.state || attrs.state;
		} else if (status === 'group_info' || status === 'group_update') {
			call.payload = attrs;
			call.isGroup = true;
			call.participants = parseGroupCallRoster(infoChild);
		} else if (status === 'video_state' || status === 'video_state_ack' || status === 'video') {
			const videoNode = WABinary.getBinaryNodeChild(infoChild, 'video_state') || infoChild;
			const enabledRaw = videoNode?.attrs?.enabled ?? attrs.enabled;
			const stateRaw = videoNode?.attrs?.state ?? attrs.state;
			call.enabled = enabledRaw === 'true' || enabledRaw === '1';
			if (stateRaw !== undefined) call.videoState = Number(stateRaw);
			call.transactionId = Number(videoNode?.attrs?.['transaction-id'] ?? attrs['transaction-id']) || undefined;
			call.deviceOrientation = Number(videoNode?.attrs?.device_orientation ?? attrs.device_orientation) || 0;
			call.videoCodec = videoNode?.attrs?.dec ?? attrs.dec ?? 'H264';
		} else if (status === 'enc_rekey') {
			try {
				call.callKey = await decryptCallKeyFromNode(infoChild, envelopeAttrs.from || from);
			} catch (error) {
				logger.debug({ error }, 'failed to decrypt call key during rekey');
			}
			const rekeyNode = WABinary.getBinaryNodeChild(infoChild, 'enc-rekey') || WABinary.getBinaryNodeChild(infoChild, 'enc_rekey');
			if (rekeyNode?.content && Buffer.isBuffer(rekeyNode.content)) {
				try {
					call.rekeyPayload = Utils.decodeE2eRekeyPayload(rekeyNode.content);
				} catch (error) {
					logger.debug({ error }, 'failed to decode call rekey payload');
				}
			}
		} else if (status === 'transport') {
			call.payload = { ...attrs, net: WABinary.getBinaryNodeChildren(infoChild, 'net').map(net => ({ ...net.attrs })) };
			call.transport = call.payload;
		} else if (status === 'relaylatency') {
			const teNode = WABinary.getBinaryNodeChild(infoChild, 'te');
			const latencyMs = teNode?.attrs?.latency ? Number(teNode.attrs.latency) : undefined;
			if (Number.isFinite(latencyMs)) call.latencyMs = latencyMs;
			call.relayName = teNode?.attrs?.relay_name;
			call.dlBw = teNode?.attrs?.dl_bw;
		} else if (status === 'mute') {
			call.muted = attrs['mute-state'] === '1';
		} else if (status === 'duration') {
			call.peer = attrs.peer;
			if (attrs.audio_duration) call.audioDurationMs = +attrs.audio_duration;
			if (attrs.video_duration) call.videoDurationMs = +attrs.video_duration;
		}

		const perDeviceReject = isPerDeviceReject(status, call.reason);
		if (callId && !perDeviceReject && (
			status === 'reject' ||
			status === 'timeout' ||
			status === 'terminate' ||
			status === 'reject_do_not_disturb' ||
			status === 'mic_permission_denied' ||
			status === 'camera_permission_denied' ||
			status === 'remote_busy' ||
			status === 'remote_offline' ||
			status === 'group_call_ended'
		)) {
			if (attrs.duration) call.durationMs = +attrs.duration;
			if (attrs.audio_duration) call.audioDurationMs = +attrs.audio_duration;
			if (attrs.video_duration) call.videoDurationMs = +attrs.video_duration;
			await deleteCacheEntry(callOfferCache, callId);
			callCreatorById.delete(callId);
		}

		if ((status === 'group_info' || status === 'group_update') && callId) {
			const groupInfoNode = infoChild.tag === 'group_info' ? infoChild : WABinary.getBinaryNodeChild(infoChild, 'group_info');
			if (groupInfoNode && call.callCreator) {
				await sendGroupCallRekey(callId, call.callCreator, Number(groupInfoNode.attrs?.['transaction-id'] || attrs['transaction-id'] || 0), groupInfoNode);
			}
		}

		await normalizeCallEventJids(call, infoChild);
		if (!call.isGroup) {
			call.displayJid = call.chatId || call.from || call.peerJid;
			call.peerJid = call.chatId || call.peerJid || call.from;
			call.mediaPeerJid = call.deviceJid || call.mediaPeerJid;
		}
		const terminalSignal = !perDeviceReject && ['reject', 'timeout', 'terminate', 'reject_do_not_disturb', 'mic_permission_denied', 'camera_permission_denied', 'remote_busy', 'remote_offline', 'group_call_ended'].includes(status);
		if (callId && !terminalSignal) {
			await callOfferCache.set(callId, {
				...(existingCall || {}),
				id: callId,
				peerJid: call.peerJid,
				chatId: call.chatId,
				mediaPeerJid: call.mediaPeerJid,
				deviceJid: call.deviceJid,
				expectedDeviceJids: call.expectedDeviceJids || [],
				displayJid: call.displayJid,
				callCreator: call.callCreator,
				callerPn: call.callerPn,
				isVideo: !!call.isVideo,
				isGroup: !!call.isGroup,
				groupJid: call.groupJid,
				callKey: call.callKey || existingCall?.callKey,
				audioCodecs: call.audioCodecs || existingCall?.audioCodecs,
				audioCodec: call.audioCodec || existingCall?.audioCodec,
				videoCodec: call.videoCodec || existingCall?.videoCodec,
				updatedAt: Date.now()
			});
		}
		ev.emit('wa-call.media.signal', { call, node: infoChild, envelope: envelopeNode });
		ev.emit('call', [call]);
		signalProcessed = true;
		await sendMessageAck(envelopeNode);
	} catch (error) {
		if (dedupKey && !signalProcessed) callSignalDedupCache.delete(dedupKey);
		logger.error({ error, node: WABinary.binaryNodeToString(envelopeNode) }, 'error routing call signal');
		await sendMessageAck(envelopeNode, Utils.NACK_REASONS.UnhandledError).catch(ackError => {
			logger.error({ ackError }, 'failed to NACK call signal');
		});
	}
};

const handleCall = handleCallSignal;
	const handleBadAck = async ({ attrs }) => {
		const key = { remoteJid: attrs.from, fromMe: true, id: attrs.id };

		if (attrs.error) {
			if (attrs.error === Utils.SERVER_ERROR_CODES.MissingTcToken) {

				logger.warn(
					{ msgId: attrs.id, from: attrs.from },
					'error 463: account restricted or missing tctoken for contact'
				);
			} else if (attrs.error === Utils.SERVER_ERROR_CODES.SmaxInvalid) {
				logger.warn(
					{ msgId: attrs.id, from: attrs.from },
					'smax-invalid (479): stanza rejected by server — likely stale device session or malformed addressing'
				);
			} else {
				logger.warn({ attrs }, 'received error in ack');
			}
			ev.emit('messages.update', [
				{
					key,
					update: {
						status: Types.WAMessageStatus.ERROR,
						messageStubParameters: [attrs.error]
					}
				}
			]);
		} else {
			const messageTimestamp = Utils.toNumber(+(attrs.t ?? 0));
			logger.info(
				{ msgId: attrs.id, from: attrs.from, messageTimestamp },
				'received positive server acknowledgement for outgoing message'
			);
			ev.emit('messages.update', [
				{
					key,
					update: {
						status: Types.WAMessageStatus.SERVER_ACK,
						messageTimestamp
					}
				}
			]);
		}
	};
	const handleChatstate = async node => {
		const { from } = node.attrs;
		if (!from) return;
		const isTyping = !!WABinary.getBinaryNodeChild(node, 'composing');
		ev.emit('presence.update', [
			{
				id: from,
				presences: {
					[from]: isTyping ? 'composing' : 'paused'
				}
			}
		]);
	};
	const handlePresence = async node => {
		const { from, type } = node.attrs;
		if (!from || !type) return;
		const presenceMap = {
			available: 'available',
			unavailable: 'unavailable'
		};
		const presence = presenceMap[type] || type;
		ev.emit('presence.update', [
			{
				id: from,
				presences: {
					[from]: presence
				},
				lastSeen: node.attrs.t ? Number(node.attrs.t) * 1000 : undefined
			}
		]);
	};

	const handleStatus = node => {
		const from = node?.attrs?.from;
		return WABinary.isJidNewsletter(from) ? handleNewsletterStatus(node) : handleMessage(node);
	};
	const processNodeWithBuffer = ev.createBufferedFunction((node, identifier, exec) => exec(node, false));
	const offlineNodeProcessorInstance = offlineNodeProcessor.makeOfflineNodeProcessor(
		new Map([
			['message', node => processNodeWithBuffer(node, 'processing offline message', handleMessage)],
			['call', node => processNodeWithBuffer(node, 'processing offline call', handleCall)],
			['receipt', node => processNodeWithBuffer(node, 'processing offline receipt', handleReceipt)],
			['notification', node => processNodeWithBuffer(node, 'processing offline notification', handleNotification)],
			['status', node => processNodeWithBuffer(node, 'processing offline status', handleStatus)]
		]),
		{
			isWsOpen: () => ws.isOpen,
			onUnexpectedError,
			yieldToEventLoop: () => new Promise(resolve => setImmediate(resolve))
		}
	);
	ws.on('open', offlineNodeProcessorInstance.resume);
	const processNode = async (type, node, identifier, exec) => {
		const isOffline = isOfflineFlag(node.attrs.offline);
		if (isOffline) {
			offlineNodeProcessorInstance.enqueue(type, node);
		} else {
			try {
				await processNodeWithBuffer(node, identifier, exec);
			} catch (error) {
				onUnexpectedError(error, identifier);
			}
		}
	};
	let latestNodeInMemory = null;
	const nodelogger = node => {
		if (!node) return null;
		latestNodeInMemory = node;
		return latestNodeInMemory;
	};
	const setNodeLoggerListener = () => {
		return latestNodeInMemory;
	};

	ws.on('CB:message', async node => {
		nodelogger(node);
		await processNode('message', node, 'processing message', handleMessage);
	});
	ws.on('CB:call', async node => {
		nodelogger(node);
		await processNode('call', node, 'handling call', handleCallSignal);
	});

	for (const callTag of CALL_SIGNAL_TAGS) {
		ws.on('CB:' + callTag, node => {
			nodelogger(node);
			void processNode('call', node, `handling call signal ${callTag}`, handleCallSignal)
			.catch(error => onUnexpectedError(error, `handling call signal ${callTag}`));
		});
	}
	ws.on('CB:receipt', async node => {
		nodelogger(node);
		await processNode('receipt', node, 'handling receipt', handleReceipt);
	});
	ws.on('CB:notification', async node => {
		nodelogger(node);
		await processNode('notification', node, 'handling notification', handleNotification);
	});
	ws.on('CB:status', async node => {
		nodelogger(node);
		await processNode('status', node, 'handling status', handleStatus);
	});
	ws.on('CB:chatstate', async node => {
		nodelogger(node);
		await handleChatstate(node).catch(error => onUnexpectedError(error, 'handling chatstate'));
	});
	ws.on('CB:presence', async node => {
		nodelogger(node);
		await handlePresence(node).catch(error => onUnexpectedError(error, 'handling presence'));
	});
	ws.on('CB:ack,class:message', node => {
		nodelogger(node);
		handleBadAck(node).catch(error => onUnexpectedError(error, 'handling bad ack'));
	});
	const linkedParentMap = {};
	ws.on('CB:iq', node => {
		if (node && node.tag === 'iq' && node.attrs.type === 'result') {
			const groups = node.content;

			if (Array.isArray(groups)) {
				for (const group of groups) {
					const groupId = group.attrs.id + '@g.us';

					if (group && Array.isArray(group.content)) {
						for (const item of group.content) {
							if (item.tag === 'linked_parent' && item.attrs && item.attrs.jid) {
								linkedParentMap[groupId] = item.attrs.jid;
							}
						}
					}
				}
			}
		}
	});
	const upsertOutgoingCallCard = async call => {
		if (!call.isGroup) return;
		const remoteJid = call.groupJid;
		if (!remoteJid) throw new Error(`No group JID is available for outgoing call ${call.callId}`);
		const msg = {
			key: { remoteJid, id: call.callId, fromMe: true },
			messageTimestamp: Utils.unixTimestampSeconds(new Date()),
			message: { call: { callKey: Buffer.from(call.callId) } }
		};
		await upsertMessage(WAProto.proto.WebMessageInfo.fromObject(msg), 'notify');
	};
	const updateOutgoingCallCard = async call => {
		if (call.isGroup) return;
		const remoteJid = WABinary.jidNormalizedUser(call.displayJid || call.peerJid);
		if (!remoteJid || (!WABinary.isPnUser(remoteJid) && !WABinary.isHostedPnUser(remoteJid))) {
			throw new Error(`A private PN chat JID is required to send call history for ${call.callId}`);
		}
		let outcome = 'failed';
		if (call.connected) outcome = 'connected';
		else if (call.reason === 'rejected' || call.status === 'reject' || call.status === 'remote_busy' || call.reason === 'busy') outcome = 'rejected';
		else if (call.status === 'timeout' || call.reason === 'timeout' || call.status === 'remote_offline' || call.reason === 'offline') outcome = 'missed';
		const timestamp = call.endedAt || new Date();
		const durationSecs = Math.max(0, Math.floor((call.durationMs || 0) / 1000));
		const messageId = Utils.generateMessageIDV2(authState.creds.me?.id);
		const fullMsg = await sendMessageFromContent(remoteJid, {
			callLogMessage: {
				isVideo: !!call.isVideo,
				callOutcome: outcome,
				durationSecs,
				callType: 'regular',
				participants: [{ jid: remoteJid, outcome }]
			}
		}, { messageId, timestamp });
		if (!config.emitOwnEvents) await upsertMessage(fullMsg, 'notify');
		return fullMsg;
	};

	ev.on('call', async calls => {
		for (const call of Array.isArray(calls) ? calls : [calls]) {
			try {
				if (!call) continue;
				nodelogger(call);

				if (call.status === 'timeout' || (call.status === 'offer' && call.isGroup)) {
					const msg = {
						key: {
							remoteJid: call.chatId,
							id: call.id,
							fromMe: false
						},
						messageTimestamp: Utils.unixTimestampSeconds(call.date)
					};
					if (call.status === 'timeout') {
						if (call.isGroup) {
							msg.messageStubType = call.isVideo
								? Types.WAMessageStubType.CALL_MISSED_GROUP_VIDEO
								: Types.WAMessageStubType.CALL_MISSED_GROUP_VOICE;
						} else {
							msg.messageStubType = call.isVideo
								? Types.WAMessageStubType.CALL_MISSED_VIDEO
								: Types.WAMessageStubType.CALL_MISSED_VOICE;
						}
					} else {
						msg.message = { call: { callKey: Buffer.from(call.id) } };
					}
					const protoMsg = WAProto.proto.WebMessageInfo.fromObject(msg);
					await upsertMessage(protoMsg, call.offline ? 'append' : 'notify');
				}
			} catch (error) {
				onUnexpectedError(error, 'processing call event');
			}
		}
	});
	let lastTcTokenPruneTs = 0;
	ev.on('connection.update', ({ isOnline, connection }) => {
		if (connection === 'open') {
			isConnected = true;
		}
		if (typeof isOnline !== 'undefined') {
			sendActiveReceipts = isOnline;
			logger.trace(`sendActiveReceipts set to "${sendActiveReceipts}"`);
		}

		if (isOnline) {
			const now = Date.now();
			const DAY_MS = 24 * 60 * 60 * 1000;
			if (now - lastTcTokenPruneTs >= DAY_MS) {
				lastTcTokenPruneTs = now;
				void pruneExpiredTcTokens();
			}
		}
	});
	async function pruneExpiredTcTokens() {
		try {
			await tcTokenIndexLoaded;
			const persisted = await tcTokenUtils.readTcTokenIndex(authState.keys);
			const allJids = new Set(tcTokenKnownJids);
			for (const jid of persisted) allJids.add(jid);
			if (!allJids.size) return;
			const jids = [...allJids];
			const allTokens = await authState.keys.get('tctoken', jids);
			const writes = {};
			const survivors = new Set();
			let mutated = 0;
			for (const jid of jids) {
				const entry = allTokens[jid];
				if (!entry) {
					mutated++;
					continue;
				}
				const hasPeerToken = !!entry.token?.length;
				const peerTokenExpired = hasPeerToken && tcTokenUtils.isTcTokenExpired(entry.timestamp);
				const hasSenderTs = entry.senderTimestamp !== undefined;
				const senderTsExpired = hasSenderTs && tcTokenUtils.isTcTokenExpired(entry.senderTimestamp);
				const keepPeerToken = hasPeerToken && !peerTokenExpired;
				const keepSenderTs = hasSenderTs && !senderTsExpired;
				if (!keepPeerToken && !keepSenderTs) {
					writes[jid] = null;
					mutated++;
				} else if (peerTokenExpired && keepSenderTs) {
					writes[jid] = { token: Buffer.alloc(0), senderTimestamp: entry.senderTimestamp };
					survivors.add(jid);
					mutated++;
				} else {
					survivors.add(jid);
				}
			}
			if (mutated === 0) return;
			await authState.keys.set({
				tctoken: {
					...writes,
					[tcTokenUtils.TC_TOKEN_INDEX_KEY]: {
						token: Buffer.from(JSON.stringify([...survivors]))
					}
				}
			});
			tcTokenKnownJids.clear();
			for (const jid of survivors) tcTokenKnownJids.add(jid);
			logger.debug({ mutated, remaining: survivors.size }, 'pruned expired tctokens');
		} catch (err) {
			logger.warn({ err: err?.message }, 'failed to prune expired tctokens');
		}
	}
	waCallMediaManager = waCallMedia.makeWaCallMediaManager({ ev, authState, logger });
	waCallManager = waCall.makeWaCallManager({
		ev,
		offerCall,
		offerGroupCall,
		acceptCall,
		rejectCall,
		terminateCall,
		sendVideoState,
		onOutgoingCall: upsertOutgoingCallCard,
		onCallFinished: updateOutgoingCallCard,
		onCallPrepared: waCallMediaManager.prepareOutgoing,
		logger
	});
	const disposeWaCallManager = update => {
		if (update?.connection !== 'close') return;
		ev.off('connection.update', disposeWaCallManager);
		waCallManager.destroyAllCalls();
		void waCallMediaManager?.destroy();
	};
	ev.on('connection.update', disposeWaCallManager);
	return {
		...sock,
		sendMessageAck,
		sendRetryRequest,
		offerCall,
		destroyCalls: waCallManager.destroyAllCalls,
		startCall: waCallManager.startCall,
		rejectCall: waCallManager.rejectCall,
		acceptCall: waCallManager.acceptCall,
		terminateCall: waCallManager.terminateCall,
		endCall: waCallManager.endCall,
		requestVideoUpgrade: waCallManager.requestVideoUpgrade,
		acceptVideoUpgrade: waCallManager.acceptVideoUpgrade,
		rejectVideoUpgrade: waCallManager.rejectVideoUpgrade,
		cancelVideoUpgrade: waCallManager.cancelVideoUpgrade,
		setVideoEnabled: waCallManager.setVideoEnabled,
		setCallMediaMuted: waCallMediaManager.setMuted,
		playCallAudioFile: waCallMediaManager.playAudioFile,
		stopCallAudioFile: waCallMediaManager.stopAudioFile,
		playCallVideoFile: waCallMediaManager.playVideoFile,
		stopCallVideoFile: waCallMediaManager.stopVideoFile,
		pushCallAudio: waCallMediaManager.pushCapture,
		pullCallAudio: waCallMediaManager.pullPlayout,
		sendCallVideoFrame: waCallMediaManager.sendVideoFrame,
		getCallMediaStats: waCallMediaManager.getStats,
		loadCallMediaEngine: waCallMediaManager.loadCallMediaEngine,
		prepareCallMediaSession: waCallMediaManager.prepareCallMediaSession,
		setCallRelayData: waCallMediaManager.setCallRelayData,
		getCallMediaCapabilities: waCallMediaManager.getCallMediaCapabilities,
		attachCallMediaNegotiation: waCallMediaManager.attachVerifiedRelayNegotiation,
		stopCallMedia: waCallMediaManager.stopCallMedia,
		getCall: waCallManager.getCall,
		getCalls: waCallManager.getCalls,
		rekeyCall,
		joinCallLink,
		queryCallLink,
		nodelogger,
		setNodeLoggerListener,
		fetchMessageHistory,
		requestPlaceholderResend,
		requestWaffleNonce,
		requestCompanionCanonicalNonce,
		requestCompanionMetaNonce,
		messageRetryManager
	};
};
