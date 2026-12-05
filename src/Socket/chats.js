import { LRUCache } from 'lru-cache';
import Boom from '@hapi/boom';
import * as WAProto from '../../WAProto/index.js';
import * as Defaults from '../Defaults/index.js';
import * as Types from './types.js';
import * as state from '../Types/State.js';
import * as Utils from './utils.js';
import * as makeMutex from '../Utils/make-mutex.js';
import processMessage, { unwrapSecretEncryptedMessage } from '../Utils/process-message.js';
import * as tcTokenUtils from '../Utils/tc-token-utils.js';
import * as WABinary from '../WABinary/index.js';
import * as WAUSync from '../WAUSync/index.js';
import * as socket from './socket.js';
import * as interop from './interop.js';
export { makeChatsSocket };

const MUSE_AI_JID = '1807055946647697@bot';
const MUSE_ROOT_SECRET_MARKER = '__muse_root_secret_snapshot_v1__';

const makeChatsSocket = config => {
	const startupStartedAt = Date.now();
	let connectionOpenedAt;
	let pendingNotificationsWaitMs;
	let pendingNotificationsCount;
	let offlineDrainInfo;
	const reportStartupPhase = (phase, details = {}) => {
		const reportedAt = Date.now();
		try {
			config.onStartupPhase?.({
				phase,
				durationMs: reportedAt - startupStartedAt,
				...(connectionOpenedAt ? { sinceConnectionOpenMs: reportedAt - connectionOpenedAt } : {}),
				...(phase === 'history-online' && pendingNotificationsWaitMs !== undefined
					? { pendingNotificationsWaitMs, pendingNotificationsCount }
					: {}),
				...(phase === 'history-online' && offlineDrainInfo ? { offlineDrain: offlineDrainInfo } : {}),
				...details
			});
		} catch (error) {
			config.logger?.warn?.({ err: error, phase }, 'startup observer failed');
		}
	};
	const {
		logger,
		markOnlineOnConnect,
		fireInitQueries,
		appStateMacVerification,
		shouldIgnoreJid,
		shouldSyncHistoryMessage,
		getMessage
	} = config;
	const maxMessageAgeToEmitMs = Number.isFinite(config.maxMessageAgeToEmitMs)
		? Math.max(0, config.maxMessageAgeToEmitMs)
		: Defaults.DEFAULT_CONNECTION_CONFIG.maxMessageAgeToEmitMs;
	const sock = interop.makeInteropSocket(socket.makeSocket(config));
	const {
		ev,
		ws,
		authState,
		generateMessageTag,
		sendNode,
		query,
		signalRepository,
		onUnexpectedError,
		sendUnifiedSession,
		initInterop,
		fetchIntegrators,
		acceptInteropTOS,
		optInIntegrators,
		optOutIntegrators,
		resolveInteropUser,
		resolveInteropUsers,
		getReachabilitySettings,
		setReachabilitySettings,
		blockInteropUser,
		unblockInteropUser,
		reportInteropSpam,
		trustInteropContact,
		createInteropGroup,
		leaveInteropGroup,
		getInteropGroupAddPrivacy,
		INTEGRATOR_BIRDYCHAT,
		INTEGRATOR_HAIKET
	} = sock;
	const getLIDForPN = signalRepository.lidMapping.getLIDForPN.bind(signalRepository.lidMapping);
	let privacySettings;

	const serverProps = {

		privacyTokenOn1to1: true,

		profilePicPrivacyToken: true,

		lidTrustedTokenIssueToLid: false
	};
	let syncState = state.SyncState.Connecting;

	const messageMutex = makeMutex.makeMutex();

	const receiptMutex = makeMutex.makeMutex();

	const appStatePatchMutex = makeMutex.makeMutex();

	const notificationMutex = makeMutex.makeMutex();

	let awaitingSyncTimeout;

	const historySyncStatus = {
		initialBootstrapComplete: false,
		recentSyncComplete: false
	};
	let historySyncPausedTimeout;

	const blockedCollections = new Set();

	const _nlServerIdCache = new LRUCache({
		max: 16384,
		ttl: 7 * 24 * 60 * 60 * 1000
	});
	const placeholderCache =
		config.placeholderResendCache ||
		new LRUCache({ max: 10000, ttl: Defaults.DEFAULT_CACHE_TTLS.MSG_RETRY * 1000 });
	const placeholderResendCache = typeof placeholderCache.del === 'function'
		? placeholderCache
		: {
			get: key => placeholderCache.get(key),
			set: (...args) => placeholderCache.set(...args),
			del: key => placeholderCache.delete(key) ? 1 : 0
		};
	if (!config.placeholderResendCache) {
		config.placeholderResendCache = placeholderResendCache;
	}

	const getAppStateSyncKey = async keyId => {
		const { [keyId]: key } = await authState.keys.get('app-state-sync-key', [keyId]);
		return key;
	};
	const persistWasaRootSecrets = async mutation => {
		const action = mutation?.syncAction?.value?.wasaRootSecretAction;
		if (!action) return false;
		const index = Array.isArray(mutation?.index) ? mutation.index : [];
		const rawChatJid = index.find(value => {
			if (typeof value !== 'string') return false;
			const normalized = WABinary.jidNormalizedUser(value);
			return WABinary.isJidBot(normalized);
		});
		if (!rawChatJid) {
			logger.warn({ index, entryCount: action.secrets?.length || 0 }, 'WASA root secrets received without a bot JID');

			return false;
		}
		const chatJid = WABinary.jidNormalizedUser(rawChatJid);
		const senderJids = [...new Set([
			authState.creds.me?.lid,
			authState.creds.me?.id
		].filter(value => typeof value === 'string' && value.length).map(jid => WABinary.jidNormalizedUser(jid)))];
		if (!senderJids.length) {
			logger.warn({ chatJid }, 'WASA root secrets received before own JIDs were available');
			return false;
		}
		const records = {};
		const memoryRecords = [];
		const activeEntries = [];
		for (const entry of action.secrets || []) {
			const id = typeof entry?.id === 'string' ? entry.id : '';
			const rawSecret = entry?.rootSecret;
			if (!id || !rawSecret) {
				continue;
			}
			let secret;
			if (Buffer.isBuffer(rawSecret) || rawSecret instanceof Uint8Array || Array.isArray(rawSecret)) {
				secret = Buffer.from(rawSecret);
			} else if (typeof rawSecret === 'string') {
				secret = Buffer.from(rawSecret, 'base64');
			} else {
				continue;
			}
			if (secret.length !== 32) {
				continue;
			}
			for (const senderJid of senderJids) {
				records[`${chatJid}|${senderJid}|${id}`] = secret.toString('base64');
			}
			memoryRecords.push({ id, secret });
			if (Number(entry.status) === WAProto.proto.SyncActionValue.WASARootSecretAction.RootSecretEntry.Status.ACTIVE) {
				activeEntries.push({ id, epoch: Number(entry.epoch) || 0 });
			}
		}
		if (!action.secrets?.length || !memoryRecords.length) {

			return false;
		}
		activeEntries.sort((a, b) => b.epoch - a.epoch);
		const activeRootId = activeEntries[0]?.id || '';
		records[`${chatJid}|active-root`] = activeRootId;
		await authState.keys.set({ 'bot-message-secrets': records });
		for (const { id, secret } of memoryRecords) {
			Utils.setBotMessageSecret(id, secret, chatJid);
		}

		return Boolean(activeRootId);
	};

	const fetchPrivacySettings = async (force = false) => {
		if (!privacySettings || force) {
			const { content } = await query({
				tag: 'iq',
				attrs: {
					xmlns: 'privacy',
					to: WABinary.S_WHATSAPP_NET,
					type: 'get'
				},
				content: [{ tag: 'privacy', attrs: {} }]
			});
			const privacyNode = content?.[0];
			privacySettings = WABinary.reduceBinaryNodeToDictionary(privacyNode, 'category');

			const onlinePrivacy =
				privacySettings['online'] ||
				WABinary.getBinaryNodeChild(privacyNode, 'online_privacy_setting')?.attrs?.value ||
				'all';

			const enhancedBlockEnabled =
				privacyNode?.attrs?.enhanced_block_enabled === 'true' ||
				WABinary.getBinaryNodeChild(privacyNode, 'enhanced_block')?.attrs?.enabled === 'true';

			const mdPrivacyV2 =
				privacyNode?.attrs?.md_privacy_v2 === 'true' ||
				WABinary.getBinaryNodeChild(privacyNode, 'md_privacy_v2')?.attrs?.value === 'true';

			const syncdClearChatDeleteChatEnabled =
				privacyNode?.attrs?.syncd_clear_chat_delete_chat_enabled === 'true' ||
				WABinary.getBinaryNodeChild(privacyNode, 'syncd_clear_chat')?.attrs?.delete_chat_enabled === 'true';

			const syncdAntiTamperingEnabled =
				privacyNode?.attrs?.syncd_anti_tampering_fatal_exception_enabled === 'true' ||
				WABinary.getBinaryNodeChild(privacyNode, 'syncd_anti_tampering')?.attrs?.fatal_exception_enabled ===
					'true';

			const keyRotationEnabled =
				privacyNode?.attrs?.syncd_key_rotation_enabled === 'true' ||
				WABinary.getBinaryNodeChild(privacyNode, 'syncd_key_rotation')?.attrs?.enabled === 'true';

			ev.emit('settings.update', {
				onlinePrivacy,
				enhancedBlockEnabled,
				mdPrivacyV2,
				syncdClearChatDeleteChatEnabled,
				...(syncdAntiTamperingEnabled ? { syncdAntiTamperingEnabled: true } : {}),
				keyRotationEnabled
			});

			ev.emit('creds.update', {
				privacySettings: {
					onlinePrivacy,
					enhancedBlockEnabled,
					mdPrivacyV2,
					syncdClearChatDeleteChatEnabled,
					syncdAntiTamperingEnabled,
					keyRotationEnabled
				}
			});
		}
		return privacySettings;
	};

	const privacyQuery = async (name, value) => {
		await query({
			tag: 'iq',
			attrs: {
				xmlns: 'privacy',
				to: WABinary.S_WHATSAPP_NET,
				type: 'set'
			},
			content: [
				{
					tag: 'privacy',
					attrs: {},
					content: [
						{
							tag: 'category',
							attrs: { name, value }
						}
					]
				}
			]
		});
	};
	const updateMessagesPrivacy = async value => {
		await privacyQuery('messages', value);
	};
	const updateCallPrivacy = async value => {
		await privacyQuery('calladd', value);
	};
	const updateLastSeenPrivacy = async value => {
		await privacyQuery('last', value);
	};
	const updateOnlinePrivacy = async value => {
		await privacyQuery('online', value);
	};
	const updateProfilePicturePrivacy = async value => {
		await privacyQuery('profile', value);
	};
	const updateStatusPrivacy = async value => {
		await privacyQuery('status', value);
	};

	const getStatusPrivacy = async () => {
		const result = await query({
			tag: 'iq',
			attrs: {
				xmlns: 'status',
				to: WABinary.S_WHATSAPP_NET,
				type: 'get'
			},
			content: [{ tag: 'privacy', attrs: {} }]
		});
		const privacyNode = result?.content?.[0];
		if (!privacyNode) return null;
		const lists = [];
		for (const listNode of privacyNode.content || []) {
			const { type, id, listname, emoji, selected, deleted } = listNode.attrs || {};
			const members = (listNode.content || []).map(u => u.attrs?.jid).filter(Boolean);
			lists.push({ type, id, listname, emoji, selected: selected === 'true', deleted: deleted === 'true', members });
		}
		return lists;
	};

	const setStatusPrivacy = async (type, jids = [], customLists = []) => {
		const content = [];

		const mainList = {
			tag: 'list',
			attrs: { type },
			content: jids.map(jid => ({ tag: 'user', attrs: { jid }, content: [] }))
		};
		content.push(mainList);

		for (const cl of customLists) {
			const attrs = { type: 'customlist', id: cl.id, listname: cl.listname };
			if (cl.emoji) attrs.emoji = cl.emoji;
			if (cl.selected) attrs.selected = 'true';
			if (cl.deleted) attrs.deleted = 'true';
			content.push({
				tag: 'list',
				attrs,
				content: (cl.members || []).map(jid => ({ tag: 'user', attrs: { jid }, content: [] }))
			});
		}
		await query({
			tag: 'iq',
			attrs: {
				xmlns: 'status',
				to: WABinary.S_WHATSAPP_NET,
				type: 'set'
			},
			content: [{ tag: 'privacy', attrs: {}, content }]
		});
	};
	const updateReadReceiptsPrivacy = async value => {
		await privacyQuery('readreceipts', value);
	};
	const updateGroupsAddPrivacy = async value => {
		await privacyQuery('groupadd', value);
	};
	const updateDefaultDisappearingMode = async duration => {
		await query({
			tag: 'iq',
			attrs: {
				xmlns: 'disappearing_mode',
				to: WABinary.S_WHATSAPP_NET,
				type: 'set'
			},
			content: [
				{
					tag: 'disappearing_mode',
					attrs: {
						duration: duration.toString()
					}
				}
			]
		});
	};

	const fetchBroadcastListQuota = async () => {
		const result = await query(
			{
				tag: 'iq',
				attrs: {
					xmlns: 'w:biz',
					to: WABinary.S_WHATSAPP_NET,
					type: 'get'
				},
				content: [{ tag: 'broadcast_list_quota', attrs: {}, content: [] }]
			},
			32000
		);
		const limitsNode = WABinary.getBinaryNodeChild(result, 'limits');
		const timeframeNode = WABinary.getBinaryNodeChild(result, 'timeframe');
		if (!limitsNode) return null;
		return {
			messagesLeft: parseInt(
				limitsNode.attrs?.messages_left ??
					WABinary.getBinaryNodeChild(limitsNode, 'messages_left')?.content ??
					'0',
				10
			),
			totalLimit: parseInt(
				limitsNode.attrs?.total_limit ?? WABinary.getBinaryNodeChild(limitsNode, 'total_limit')?.content ?? '0',
				10
			),
			isHeavySender:
				(limitsNode.attrs?.is_heavy_sender ??
					WABinary.getBinaryNodeChild(limitsNode, 'is_heavy_sender')?.content) === 'true',
			startTs: parseInt(
				timeframeNode?.attrs?.start_ts_s ??
					WABinary.getBinaryNodeChild(timeframeNode, 'start_ts_s')?.content ??
					'0',
				10
			),
			endTs: parseInt(
				timeframeNode?.attrs?.end_ts_s ?? WABinary.getBinaryNodeChild(timeframeNode, 'end_ts_s')?.content ?? '0',
				10
			),
			resetTs: parseInt(
				timeframeNode?.attrs?.reset_ts_s ??
					WABinary.getBinaryNodeChild(timeframeNode, 'reset_ts_s')?.content ??
					'0',
				10
			)
		};
	};

	const getBotListV2 = async () => {
		const resp = await query({
			tag: 'iq',
			attrs: {
				xmlns: 'bot',
				to: WABinary.S_WHATSAPP_NET,
				type: 'get'
			},
			content: [
				{
					tag: 'bot',
					attrs: {
						v: '2'
					}
				}
			]
		});
		const botNode = WABinary.getBinaryNodeChild(resp, 'bot');
		const botList = [];
		for (const section of WABinary.getBinaryNodeChildren(botNode, 'section')) {
			if (section.attrs.type === 'all') {
				for (const bot of WABinary.getBinaryNodeChildren(section, 'bot')) {
					botList.push({
						jid: bot.attrs.jid,
						personaId: bot.attrs['persona_id']
					});
				}
			}
		}
		return botList;
	};

	const getChatBlockingStatus = async () => {
		const result = await query({
			tag: 'iq',
			attrs: {
				to: WABinary.S_WHATSAPP_NET,
				xmlns: 'w:comms:chat',
				type: 'get'
			},
			content: [{ tag: 'query', attrs: {}, content: [{ tag: 'blocking_status', attrs: {} }] }]
		});
		const blocking =
			WABinary.getBinaryNodeChild(result, 'blocking') ||
			WABinary.getBinaryNodeChild(WABinary.getBinaryNodeChild(result, 'query'), 'blocking');
		return blocking?.attrs?.status;
	};

	const updateChatBlockingStatus = async action => {
		const result = await query({
			tag: 'iq',
			attrs: {
				to: WABinary.S_WHATSAPP_NET,
				xmlns: 'w:comms:chat',
				type: 'set'
			},
			content: [{ tag: 'blocking', attrs: { action } }]
		});
		const blocking = WABinary.getBinaryNodeChild(result, 'blocking');
		return blocking?.attrs?.status;
	};

	const getUserDisclosures = async (t = 0) => {
		const result = await query({
			tag: 'iq',
			attrs: { to: WABinary.S_WHATSAPP_NET, xmlns: 'tos', type: 'get' },
			content: [{ tag: 'get_user_disclosures', attrs: { t: String(t) } }]
		});
		return WABinary.getBinaryNodeChildren(result, 'notice').map(n => ({ ...n.attrs }));
	};

	const acceptTosNotice = async (noticeId, result = '105') => {
		await query({
			tag: 'iq',
			attrs: { to: WABinary.S_WHATSAPP_NET, xmlns: 'tos', type: 'set' },
			content: [{ tag: 'trackable', attrs: { id: String(noticeId), result: String(result) } }]
		});
	};

	const reportSpam = async (jid, messages, spamFlow = 'contact_info_report', subject) => {
		const msgNodes = (messages || []).map(m => ({
			tag: 'message',
			attrs: {
				from: String(jid),
				t: String(m.t),
				id: String(m.id)
			}
		}));
		await query({
			tag: 'iq',
			attrs: { to: WABinary.S_WHATSAPP_NET, xmlns: 'spam', type: 'set' },
			content: [
				{
					tag: 'spam_list',
					attrs: {
						jid: String(jid),
						spam_flow: String(spamFlow),
						...(subject ? { subject: String(subject) } : {})
					},
					content: msgNodes
				}
			]
		});
	};

	const getOptOutList = async () => {
		return query({
			tag: 'iq',
			attrs: { to: WABinary.S_WHATSAPP_NET, xmlns: 'optoutlist', type: 'get' }
		});
	};

	const signPrivateCredential = async blindedCredential => {
		const result = await query({
			tag: 'iq',
			attrs: { to: WABinary.S_WHATSAPP_NET, xmlns: 'privatestats', type: 'get' },
			content: [
				{
					tag: 'sign_credential',
					attrs: { version: '1' },
					content: [{ tag: 'blinded_credential', attrs: {}, content: blindedCredential }]
				}
			]
		});
		const signedNode = WABinary.getBinaryNodeChild(result, 'sign_credential');
		const signedBytes = WABinary.getBinaryNodeChild(signedNode, 'signed_credential');
		return signedBytes?.content instanceof Uint8Array ? Buffer.from(signedBytes.content) : undefined;
	};

	const getPushConfig = async () => {
		const result = await query({
			tag: 'iq',
			attrs: { to: WABinary.S_WHATSAPP_NET, xmlns: 'urn:xmpp:whatsapp:push', type: 'get' },
			content: [{ tag: 'settings', attrs: {} }]
		});
		return WABinary.getBinaryNodeChild(result, 'settings');
	};

	const setPushConfig = async config => {
		await query({
			tag: 'iq',
			attrs: { to: WABinary.S_WHATSAPP_NET, xmlns: 'urn:xmpp:whatsapp:push', type: 'set' },
			content: [{ tag: 'config', attrs: config }]
		});
	};
	const fetchStatus = async (...jids) => {
		const usyncQuery = new WAUSync.USyncQuery().withStatusProtocol();
		for (const jid of jids) {
			usyncQuery.withUser(new WAUSync.USyncUser().withId(jid));
		}
		const result = await executeUSyncQuery(usyncQuery);
		if (result) {
			return result.list;
		}
	};
	const fetchDisappearingDuration = async (...jids) => {
		const usyncQuery = new WAUSync.USyncQuery().withDisappearingModeProtocol();
		for (const jid of jids) {
			usyncQuery.withUser(new WAUSync.USyncUser().withId(jid));
		}
		const result = await executeUSyncQuery(usyncQuery);
		if (result) {
			return result.list;
		}
	};

	const updateProfilePicture = async (jid, content, dimensions) => {
		let targetJid;
		if (!jid) {
			throw new Boom.Boom(
				'Illegal no-jid profile update. Please specify either your ID or the ID of the chat you wish to update'
			);
		}
		if (WABinary.jidNormalizedUser(jid) !== WABinary.jidNormalizedUser(authState.creds.me.id)) {
			targetJid = WABinary.jidNormalizedUser(jid);
		} else {
			targetJid = undefined;
		}
		const { img } = await Utils.generateProfilePicture(content, dimensions);
		await query({
			tag: 'iq',
			attrs: {
				to: WABinary.S_WHATSAPP_NET,
				type: 'set',
				xmlns: 'w:profile:picture',
				...(targetJid ? { target: targetJid } : {})
			},
			content: [
				{
					tag: 'picture',
					attrs: { type: 'image' },
					content: img
				}
			]
		});
	};

	const removeProfilePicture = async jid => {
		let targetJid;
		if (!jid) {
			throw new Boom.Boom(
				'Illegal no-jid profile update. Please specify either your ID or the ID of the chat you wish to update'
			);
		}
		if (WABinary.jidNormalizedUser(jid) !== WABinary.jidNormalizedUser(authState.creds.me.id)) {
			targetJid = WABinary.jidNormalizedUser(jid);
		} else {
			targetJid = undefined;
		}
		await query({
			tag: 'iq',
			attrs: {
				to: WABinary.S_WHATSAPP_NET,
				type: 'set',
				xmlns: 'w:profile:picture',
				...(targetJid ? { target: targetJid } : {})
			}
		});
	};

	const updateProfileStatus = async status => {
		await query({
			tag: 'iq',
			attrs: {
				to: WABinary.S_WHATSAPP_NET,
				type: 'set',
				xmlns: 'status'
			},
			content: [
				{
					tag: 'status',
					attrs: {},
					content: Buffer.from(status, 'utf-8')
				}
			]
		});
	};
	const updateProfileName = async name => {
		await chatModify({ pushNameSetting: name }, '');
	};

	const fetchBlocklist = async (dhash = null) => {
		const result = await query({
			tag: 'iq',
			attrs: {
				xmlns: 'blocklist',
				to: WABinary.S_WHATSAPP_NET,
				type: 'get'
			},
			content: dhash ? [{ tag: 'item', attrs: { dhash } }] : null
		});
		const listNode = WABinary.getBinaryNodeChild(result, 'list');
		const jids = WABinary.getBinaryNodeChildren(listNode, 'item').map(n => n.attrs.jid);
		ev.emit('blocklist.set', { blocklist: jids });
		return jids;
	};
	const updateBlockStatus = async (jid, action) => {
		await query({
			tag: 'iq',
			attrs: {
				xmlns: 'blocklist',
				to: WABinary.S_WHATSAPP_NET,
				type: 'set'
			},
			content: [
				{
					tag: 'item',
					attrs: {
						action,
						jid
					}
				}
			]
		});
	};
	const getBusinessProfile = async jid => {

		const [results, verifiedNameResult] = await Promise.all([
			query({
				tag: 'iq',
				attrs: {
					to: 's.whatsapp.net',
					xmlns: 'w:biz',
					type: 'get'
				},
				content: [
					{
						tag: 'business_profile',
						attrs: { v: '116' },
						content: [
							{
								tag: 'profile',
								attrs: { jid }
							}
						]
					}
				]
			}),
			query({
				tag: 'iq',
				attrs: {
					to: 's.whatsapp.net',
					xmlns: 'w:biz',
					type: 'get'
				},
				content: [
					{
						tag: 'verified_name',
						attrs: { jid }
					}
				]
			})
		]);

		const verifiedNameNode = WABinary.getBinaryNodeChild(verifiedNameResult, 'verified_name');
		let verifiedNameCert;
		if (verifiedNameNode) {
			const certNode = WABinary.getBinaryNodeChild(verifiedNameNode, 'certificate');
			if (certNode) {
				const detailsNode = WABinary.getBinaryNodeChild(certNode, 'details');
				const localizedNames = WABinary.getBinaryNodeChildren(certNode, 'localized_name').map(n => ({
					lg: n.attrs?.lg,
					lc: n.attrs?.lc,
					verifiedName: n.attrs?.verified_name || n.content?.toString()
				}));
				verifiedNameCert = {
					certSerial: certNode.attrs?.serial ? +certNode.attrs.serial : undefined,
					issuer: certNode.attrs?.issuer,
					details: {
						verifiedName: detailsNode?.attrs?.verified_name || detailsNode?.content?.toString(),
						localizedNames
					}
				};
			}
		}
		const profileNode = WABinary.getBinaryNodeChild(results, 'business_profile');
		const profiles = WABinary.getBinaryNodeChild(profileNode, 'profile');
		if (profiles) {
			const address = WABinary.getBinaryNodeChild(profiles, 'address');
			const description = WABinary.getBinaryNodeChild(profiles, 'description');
			const website = WABinary.getBinaryNodeChild(profiles, 'website');
			const email = WABinary.getBinaryNodeChild(profiles, 'email');
			const category = WABinary.getBinaryNodeChild(
				WABinary.getBinaryNodeChild(profiles, 'categories'),
				'category'
			);
			const businessHours = WABinary.getBinaryNodeChild(profiles, 'business_hours');
			const businessHoursConfig = businessHours
				? WABinary.getBinaryNodeChildren(businessHours, 'business_hours_config')
				: undefined;
			const websiteStr = website?.content?.toString();

			const catalogStatus = {
				exists: profiles.attrs?.catalog_exists === 'true' || profiles.attrs?.catalog_exists === true || false,
				sendAll: profiles.attrs?.catalog_send_all === 'true' || profiles.attrs?.catalog_send_all === true || false
			};

			const cartEnabled =
				profiles.attrs?.cart_enabled !== undefined
					? profiles.attrs.cart_enabled === 'true' || profiles.attrs.cart_enabled === true
					: undefined;
			const webCartEnabled =
				profiles.attrs?.web_cart_enabled !== undefined
					? profiles.attrs.web_cart_enabled === 'true' || profiles.attrs.web_cart_enabled === true
					: undefined;
			const webCartOnOff = profiles.attrs?.web_cart_on_off;

			const commerceExperience = profiles.attrs?.commerce_experience;

			return {
				wid: profiles.attrs?.jid,
				address: address?.content?.toString(),
				businessAddress: address?.content?.toString(),
				description: description?.content?.toString() || '',
				website: websiteStr ? [websiteStr] : [],
				email: email?.content?.toString(),
				category: category?.content?.toString(),
				business_hours: {
					timezone: businessHours?.attrs?.timezone,
					business_config: businessHoursConfig?.map(({ attrs }) => attrs)
				},
				businessHours: businessHoursConfig
					? {
							timezone: businessHours?.attrs?.timezone ?? null,
							config: businessHoursConfig.map(({ attrs }) => ({
								dayOfWeek: attrs?.day_of_week ?? null,
								openTime: attrs?.open_time ?? null,
								closeTime: attrs?.close_time ?? null,
								mode: attrs?.mode ?? null
							}))
						}
					: null,
				catalogStatus,
				cartEnabled,
				webCartEnabled,
				webCartOnOff,
				commerceExperience,
				verifiedNameCert
			};
		}
	};
	const cleanDirtyBits = async (type, fromTimestamp) => {
		logger.info({ fromTimestamp }, 'clean dirty bits ' + type);
		await sendNode({
			tag: 'iq',
			attrs: {
				to: WABinary.S_WHATSAPP_NET,
				type: 'set',
				xmlns: 'urn:xmpp:whatsapp:dirty',
				id: generateMessageTag()
			},
			content: [
				{
					tag: 'clean',
					attrs: {
						type,
						...(fromTimestamp ? { timestamp: fromTimestamp.toString() } : null)
					}
				}
			]
		});
	};
	const newAppStateChunkHandler = isInitialSync => {
		return {
			async onMutation(mutation) {
				await persistWasaRootSecrets(mutation)

				;Utils.processSyncAction(
					mutation,
					ev,
					authState.creds.me,
					isInitialSync ? { accountSettings: authState.creds.accountSettings } : undefined,
					logger
				);

				const _nctSalt = mutation?.syncAction?.value?.nctSaltSyncAction?.salt;
				if (_nctSalt?.length) {
					authState.keys
						.set({ 'nct-salt': { default: Buffer.from(_nctSalt) } })
						.catch(err => logger.debug({ err: err?.message }, 'nct: failed to persist salt'));
				}
			}
		};
	};
	const resyncAppState = ev.createBufferedFunction(async (collections, isInitialSync) => {
		const appStateSyncKeyCache = new Map();
		const getCachedAppStateSyncKey = async keyId => {
			if (appStateSyncKeyCache.has(keyId)) {
				return appStateSyncKeyCache.get(keyId);
			}
			const key = await getAppStateSyncKey(keyId);
			appStateSyncKeyCache.set(keyId, key ?? null);
			return key;
		};

		const initialVersionMap = {};
		const globalMutationMap = {};
		const rootSecretMutations = [];
		const rootSecretSnapshotMarker = MUSE_ROOT_SECRET_MARKER;
		let rootSecretSnapshotRequested = false;
		let rootSecretSnapshotLoaded = false;
		await authState.keys.transaction(async () => {
			const collectionsToHandle = new Set(collections);
			const activeRootKey = `${MUSE_AI_JID}|active-root`;
			const rootSecretMarkerState = await authState.keys.get('bot-message-secrets', [rootSecretSnapshotMarker, activeRootKey]);
			const activeRootId = rootSecretMarkerState[activeRootKey];
			const ownLid = authState.creds.me?.lid ? WABinary.jidNormalizedUser(authState.creds.me.lid) : '';
			const activeRootSecretKey = activeRootId && ownLid ? `${MUSE_AI_JID}|${ownLid}|${activeRootId}` : '';
			const activeRootSecretState = activeRootSecretKey ? await authState.keys.get('bot-message-secrets', [activeRootSecretKey]) : {};
			const needsRootSecretSnapshot = collectionsToHandle.has('regular_high') && (!activeRootSecretState[activeRootSecretKey] || rootSecretMarkerState[rootSecretSnapshotMarker] !== '1');
			if (needsRootSecretSnapshot) {
				rootSecretSnapshotRequested = true;

			}

			const attemptsMap = {};
			const forceSnapshotCollections = new Set();
			const retryMissingCollection = (name, reason, version) => {
				attemptsMap[name] = (attemptsMap[name] || 0) + 1;
				const logData = { name, attempt: attemptsMap[name], version, reason };
				if (attemptsMap[name] >= Utils.MAX_SYNC_ATTEMPTS) {
					logger.warn(logData, `${name} App State collection could not be synchronized, parking after ${attemptsMap[name]} attempts`);
					blockedCollections.add(name);
					collectionsToHandle.delete(name);
				} else {
					logger.info(logData, `${name} App State collection response incomplete, retrying with snapshot`);
					forceSnapshotCollections.add(name);
				}
			};

			while (collectionsToHandle.size) {
				const states = {};
				const nodes = [];
				for (const name of collectionsToHandle) {
					const result = await authState.keys.get('app-state-sync-version', [name]);
					let state = result[name];
					if (state) {
						if (initialVersionMap[name] === undefined) {
							initialVersionMap[name] = state.version;
						}
					} else {
						state = Utils.newLTHashState();
					}
					states[name] = state;
					const shouldForceSnapshot = forceSnapshotCollections.has(name) || (name === 'regular_high' && needsRootSecretSnapshot && !rootSecretSnapshotLoaded);
					if (forceSnapshotCollections.has(name)) {
						forceSnapshotCollections.delete(name);
					}
					logger.info(`resyncing ${name} from v${state.version}${shouldForceSnapshot ? ' (forcing snapshot)' : ''}`);
					nodes.push({
						tag: 'collection',
						attrs: {
							name,
							...(shouldForceSnapshot || !state.version ? {} : { version: state.version.toString() }),
							return_snapshot: (shouldForceSnapshot || !state.version).toString()
						}
					});
				}
				const result = await query({
					tag: 'iq',
					attrs: {
						to: WABinary.S_WHATSAPP_NET,
						xmlns: 'w:sync:app:state',
						type: 'set'
					},
					content: [
						{
							tag: 'sync',
							attrs: {},
							content: nodes
						}
					]
				});

				const decoded = await Utils.extractSyncdPatches(result, config?.options);
				for (const name of collectionsToHandle) {
					if (!Object.prototype.hasOwnProperty.call(decoded, name)) {
						retryMissingCollection(name, 'missing_collection_response', states[name]?.version || 0);
					}
				}
				for (const key in decoded) {
					const name = key;
					if (!collectionsToHandle.has(name)) continue;
					const { patches, hasMorePatches, snapshot } = decoded[name];
					try {
						if (hasMorePatches && !snapshot && !patches.length) {
							retryMissingCollection(name, 'has_more_without_patches', states[name]?.version || 0);
							continue;
						}
						if (snapshot) {
							const { state: newState, mutationMap, rootSecretMutations: snapshotRootSecrets = [] } = await Utils.decodeSyncdSnapshot(
								name,
								snapshot,
								getCachedAppStateSyncKey,
								initialVersionMap[name],
								appStateMacVerification.snapshot
							);
							states[name] = newState;
							Object.assign(globalMutationMap, mutationMap);
							if (name === 'regular_high') {
								rootSecretMutations.push(...snapshotRootSecrets);
								rootSecretSnapshotLoaded = true;

							}
							logger.info(`restored state of ${name} from snapshot to v${newState.version} with mutations`);
							await authState.keys.set({ 'app-state-sync-version': { [name]: newState } });
						} else if (name === 'regular_high' && rootSecretSnapshotRequested && !rootSecretSnapshotLoaded) {

						}

						if (patches.length) {
							const { state: newState, mutationMap } = await Utils.decodePatches(
								name,
								patches,
								states[name],
								getCachedAppStateSyncKey,
								config.options,
								initialVersionMap[name],
								logger,
								appStateMacVerification.patch
							);
							await authState.keys.set({ 'app-state-sync-version': { [name]: newState } });
							logger.info(`synced ${name} to v${newState.version}`);
							initialVersionMap[name] = newState.version;
							Object.assign(globalMutationMap, mutationMap);
						}
						if (hasMorePatches) {
							logger.info(`${name} has more patches...`);
						} else {

							collectionsToHandle.delete(name);
						}
					} catch (error) {
						attemptsMap[name] = (attemptsMap[name] || 0) + 1;
						const logData = {
							name,
							attempt: attemptsMap[name],
							version: states[name].version,
							statusCode: error.output?.statusCode,
							errorType: error.name,
							error: error.stack
						};
						if (Utils.isMissingKeyError(error) && attemptsMap[name] >= Utils.MAX_SYNC_ATTEMPTS) {
							logger.warn(
								logData,
								`${name} blocked on missing key from v${states[name].version}, parking after ${attemptsMap[name]} attempts`
							);
							blockedCollections.add(name);
							collectionsToHandle.delete(name);
						} else if (Utils.isMissingKeyError(error)) {
							logger.info(
								logData,
								`${name} blocked on missing key from v${states[name].version}, retrying with snapshot`
							);
							forceSnapshotCollections.add(name);
						} else if (Utils.isAppStateSyncIrrecoverable(error, attemptsMap[name])) {
							logger.warn(logData, `failed to sync ${name} from v${states[name].version}, giving up`);
							collectionsToHandle.delete(name);
						} else {
							logger.info(logData, `failed to sync ${name} from v${states[name].version}, forcing snapshot retry`);
							forceSnapshotCollections.add(name);
						}
					}
				}
			}
		}, authState?.creds?.me?.id || 'resync-app-state');
		for (const mutation of rootSecretMutations) {
			await persistWasaRootSecrets(mutation);
		}
		if (rootSecretSnapshotLoaded) {
			const activeRootState = await authState.keys.get('bot-message-secrets', [`${MUSE_AI_JID}|active-root`]);
			const activeRootId = activeRootState[`${MUSE_AI_JID}|active-root`];
			const ownLid = authState.creds.me?.lid ? WABinary.jidNormalizedUser(authState.creds.me.lid) : '';
			const activeRootSecretKey = activeRootId && ownLid ? `${MUSE_AI_JID}|${ownLid}|${activeRootId}` : '';
			const activeRootSecretState = activeRootSecretKey ? await authState.keys.get('bot-message-secrets', [activeRootSecretKey]) : {};
			if (activeRootId && activeRootSecretState[activeRootSecretKey]) {
				await authState.keys.set({ 'bot-message-secrets': { [rootSecretSnapshotMarker]: '1' } });

			} else {

			}
		} else if (rootSecretSnapshotRequested) {

		}
		const { onMutation } = newAppStateChunkHandler(isInitialSync);
		for (const key in globalMutationMap) {
			await onMutation(globalMutationMap[key]);
		}
	});

	const profilePictureUrl = async (jid, type = 'preview', timeoutMs) => {

		const picAttrs = { type, query: 'url' };
		const baseContent = [{ tag: 'picture', attrs: picAttrs }];

		const normalizedJid = WABinary.jidNormalizedUser(jid);
		const isUserJid = WABinary.isPnUser(normalizedJid) || WABinary.isLidUser(normalizedJid);
		const me = authState.creds.me;
		const isSelf =
			me &&
			(normalizedJid === WABinary.jidNormalizedUser(me.id) ||
				(me.lid && normalizedJid === WABinary.jidNormalizedUser(me.lid)));
		let content = baseContent;
		if (serverProps.profilePicPrivacyToken && isUserJid && !isSelf) {
			content = await tcTokenUtils.buildTcTokenFromJid({
				authState,
				jid: normalizedJid,
				baseContent,
				getLIDForPN
			});
		}
		jid = WABinary.jidNormalizedUser(jid);
		const result = await query(
			{
				tag: 'iq',
				attrs: {
					target: jid,
					to: WABinary.S_WHATSAPP_NET,
					type: 'get',
					xmlns: 'w:profile:picture'
				},
				content
			},
			timeoutMs
		);
		const child = WABinary.getBinaryNodeChild(result, 'picture');
		return child?.attrs?.url;
	};
	const createCallLink = async (type, event, timeoutMs) => {
		const result = await query(
			{
				tag: 'call',
				attrs: {
					id: generateMessageTag(),
					to: '@call'
				},
				content: [
					{
						tag: 'link_create',
						attrs: { media: type },
						content: event ? [{ tag: 'event', attrs: { start_time: String(event.startTime) } }] : undefined
					}
				]
			},
			timeoutMs
		);
		const child = WABinary.getBinaryNodeChild(result, 'link_create');
		return child?.attrs?.token;
	};

	const toggleCallLinkWaitingRoom = async (linkToken, enabled, media = 'audio') => {
		const result = await query({
			tag: 'call',
			attrs: { id: generateMessageTag(), to: '@call' },
			content: [
				{
					tag: 'waiting_room_toggle',
					attrs: { enabled: enabled ? '1' : '0', 'link-token': linkToken, media }
				}
			]
		});
		const child = WABinary.getBinaryNodeChild(result, 'waiting_room_toggle');
		return child?.attrs;
	};
	const sendPresenceUpdate = async (type, toJid) => {
		const me = authState.creds.me;
		const isAvailableType = type === 'available';
		if (isAvailableType || type === 'unavailable') {
			if (!me.name) {
				logger.warn('no name present, ignoring presence update request...');
				return;
			}
			ev.emit('connection.update', { isOnline: isAvailableType });
			if (isAvailableType) {
				void sendUnifiedSession();
			}
			await sendNode({
				tag: 'presence',
				attrs: {
					name: me.name.replace(/@/g, ''),
					type
				}
			});
		} else {
			const { server } = WABinary.jidDecode(toJid);
			const isLid = server === 'lid';
			await sendNode({
				tag: 'chatstate',
				attrs: {
					from: isLid ? me.lid : me.id,
					to: toJid
				},
				content: [
					{
						tag: type === 'recording' ? 'composing' : type,
						attrs: type === 'recording' ? { media: 'audio' } : {}
					}
				]
			});
		}
	};

	const storePrivacyTokens = async entries => {
		if (!entries?.length) return;
		const write = {};
		for (const { jid, privacyToken, privacyModeTs } of entries) {
			if (!jid || !privacyToken?.length) continue;
			write[jid] = {
				token: Buffer.isBuffer(privacyToken) ? privacyToken : Buffer.from(privacyToken),
				ts: String(privacyModeTs || '')
			};
		}
		if (Object.keys(write).length) {
			await authState.keys.set({ 'privacy-token': write });
		}
	};

	const executeUSyncQuery = async usyncQuery => {
		const result = await sock.executeUSyncQuery(usyncQuery);
		if (!result) return result;

		const privacyEntries = [];
		const blockedContacts = [];
		for (const entry of [...(result.list || []), ...(result.sideList || [])]) {
			if (entry.privacy?.token) {
				privacyEntries.push({
					jid: entry.id,
					privacyToken: entry.privacy.token,
					privacyModeTs: entry.privacy.modeTs
				});
			}

			if (entry.isBlockedByContact) {
				blockedContacts.push({ id: entry.id, isBlockedByContact: true });
			}
		}
		if (privacyEntries.length) {
			storePrivacyTokens(privacyEntries).catch(err => logger.warn({ err }, 'failed to store privacy tokens from usync'));
		}
		if (blockedContacts.length) {
			ev.emit('contacts.update', blockedContacts);
		}
		return result;
	};

	const presenceSubscribe = async (toJid, { presenceType, presenceName, groupJid } = {}) => {

		const normalizedToJid = WABinary.jidNormalizedUser(toJid);
		const isUserJid = WABinary.isPnUser(normalizedToJid) || WABinary.isLidUser(normalizedToJid);

		const presenceAttrs = {
			to: toJid,
			id: generateMessageTag(),
			type: 'subscribe'
		};

		const presenceContent = [];

		if (isUserJid) {
			try {
				const storageJid = await tcTokenUtils.resolveTcTokenJid(normalizedToJid, getLIDForPN);
				const tcTokenData = await authState.keys.get('tctoken', [storageJid]);
				const entry = tcTokenData?.[storageJid];
				const tcTokenBuffer = entry?.token;
				if (tcTokenBuffer?.length && !tcTokenUtils.isTcTokenExpired(entry?.timestamp)) {
					presenceAttrs.tc_token = tcTokenBuffer.toString('base64');
				}
			} catch (e) {

			}

			try {
				const privTokenData = await authState.keys.get('privacy-token', [normalizedToJid]);
				const privEntry = privTokenData?.[normalizedToJid];
				if (privEntry?.token?.length) {
					const privTokenAttrs = {};
					if (privEntry.ts) privTokenAttrs.t = privEntry.ts;
					presenceContent.push({
						tag: 'privacy_token',
						attrs: privTokenAttrs,
						content: privEntry.token
					});
				}
			} catch (e) {

			}
		}

		if (presenceType) {
			presenceAttrs.presenceType = presenceType;
		}
		if (presenceName) {
			presenceAttrs.presenceName = presenceName;
		}

		if (groupJid) {
			presenceAttrs.context = 'group';
			presenceAttrs.group_jid = WABinary.jidNormalizedUser(groupJid);
		}

		return sendNode({
			tag: 'presence',
			attrs: presenceAttrs,
			content: presenceContent.length ? presenceContent : undefined
		});
	};
	const handlePresenceUpdate = ({ tag, attrs, content }) => {
		let presence;
		const jid = attrs.from;
		const participant = attrs.participant || attrs.from;
		if (shouldIgnoreJid(jid) && jid !== WABinary.S_WHATSAPP_NET) {
			return;
		}
		if (tag === 'presence' && WABinary.isJidGroup(jid) && !attrs.participant) {
			const count = attrs.count !== undefined ? +attrs.count : attrs.type === 'unavailable' ? 0 : undefined;
			if (count !== undefined) {
				ev.emit('presence.update', {
					id: jid,
					presences: { [jid]: { lastKnownPresence: 'available', groupOnlineCount: count } }
				});
			}
			return;
		} else if (tag === 'presence') {
			presence = {
				lastKnownPresence: attrs.type === 'unavailable' ? 'unavailable' : 'available',
				lastSeen: attrs.last && attrs.last !== 'deny' ? +attrs.last : undefined
			};
		} else if (Array.isArray(content)) {
			const [firstChild] = content;
			let type = firstChild.tag;
			if (type === 'paused') {
				type = 'available';
			}
			if (firstChild.attrs?.media === 'audio') {
				type = 'recording';
			}
			presence = { lastKnownPresence: type };
		} else {
			logger.error({ tag, attrs, content }, 'recv invalid presence node');
		}
		if (presence) {
			ev.emit('presence.update', { id: jid, presences: { [participant]: presence } });
		}
	};
	const appPatch = async patchCreate => {
		const name = patchCreate.type;
		const myAppStateKeyId = authState.creds.myAppStateKeyId;
		if (!myAppStateKeyId) {
			throw new Boom.Boom('App state key not present!', { statusCode: 400 });
		}
		let initial;
		let encodeResult;
		await appStatePatchMutex.mutex(async () => {
			await authState.keys.transaction(async () => {
				logger.debug({ patch: patchCreate }, 'applying app patch');
				await resyncAppState([name], false);
				const { [name]: currentSyncVersion } = await authState.keys.get('app-state-sync-version', [name]);
				initial = currentSyncVersion || Utils.newLTHashState();
				encodeResult = await Utils.encodeSyncdPatch(patchCreate, myAppStateKeyId, initial, getAppStateSyncKey);
				const { patch, state } = encodeResult;
				const node = {
					tag: 'iq',
					attrs: {
						to: WABinary.S_WHATSAPP_NET,
						type: 'set',
						xmlns: 'w:sync:app:state'
					},
					content: [
						{
							tag: 'sync',
							attrs: {},
							content: [
								{
									tag: 'collection',
									attrs: {
										name,
										version: (state.version - 1).toString(),
										return_snapshot: 'false'
									},
									content: [
										{
											tag: 'patch',
											attrs: {},
											content: WAProto.proto.SyncdPatch.encode(patch).finish()
										}
									]
								}
							]
						}
					]
				};
				await query(node);
				await authState.keys.set({ 'app-state-sync-version': { [name]: state } });
			}, authState?.creds?.me?.id || 'app-patch');
		});
		if (config.emitOwnEvents) {
			const { onMutation } = newAppStateChunkHandler(false);
			const { mutationMap } = await Utils.decodePatches(
				name,
				[{ ...encodeResult.patch, version: { version: encodeResult.state.version } }],
				initial,
				getAppStateSyncKey,
				config.options,
				undefined,
				logger
			);
			for (const key in mutationMap) {
				await onMutation(mutationMap[key]);
			}
		}
	};

	const fetchProps = async () => {

		const resultNode = await query({
			tag: 'iq',
			attrs: {
				to: WABinary.S_WHATSAPP_NET,
				xmlns: 'w',
				type: 'get'
			},
			content: [
				{
					tag: 'props',
					attrs: {
						protocol: '2',
						hash: authState?.creds?.lastPropHash || ''
					}
				}
			]
		});
		const propsNode = WABinary.getBinaryNodeChild(resultNode, 'props');
		let props = {};
		if (propsNode) {
			if (propsNode.attrs?.hash) {

				authState.creds.lastPropHash = propsNode?.attrs?.hash;
				ev.emit('creds.update', authState.creds);
			}
			props = WABinary.reduceBinaryNodeToDictionary(propsNode, 'prop');
		}

		const privacyTokenProp = props['10518'] ?? props['privacy_token_sending_on_all_1_on_1_messages'];
		if (privacyTokenProp !== undefined) {
			serverProps.privacyTokenOn1to1 = privacyTokenProp === 'true' || privacyTokenProp === '1';
		}
		const profilePicProp = props['9666'] ?? props['profile_scraping_privacy_token_in_photo_iq'];
		if (profilePicProp !== undefined) {
			serverProps.profilePicPrivacyToken = profilePicProp === 'true' || profilePicProp === '1';
		}
		const lidIssueProp = props['14303'] ?? props['lid_trusted_token_issue_to_lid'];
		if (lidIssueProp !== undefined) {
			serverProps.lidTrustedTokenIssueToLid = lidIssueProp === 'true' || lidIssueProp === '1';
		}
		logger.debug({ serverProps }, 'fetched props');
		return props;
	};

	const chatModify = (mod, jid) => {
		const patch = Utils.chatModificationToAppPatch(mod, jid);
		return appPatch(patch);
	};

	const updateDisableLinkPreviewsPrivacy = isPreviewsDisabled => {
		return chatModify(
			{
				disableLinkPreviews: { isPreviewsDisabled }
			},
			''
		);
	};

	const updateRelayAllCallsPrivacy = isEnabled => {
		return chatModify(
			{
				relayAllCalls: { isEnabled }
			},
			''
		);
	};

	const star = (jid, messages, star) => {
		return chatModify(
			{
				star: {
					messages,
					star
				}
			},
			jid
		);
	};

	const addOrEditContact = (jid, contact) => {
		return chatModify(
			{
				contact
			},
			jid
		);
	};

	const removeContact = jid => {
		return chatModify(
			{
				contact: null
			},
			jid
		);
	};

	const addLabel = (jid, labels) => {
		return chatModify(
			{
				addLabel: {
					...labels
				}
			},
			jid
		);
	};

	const addChatLabel = (jid, labelId) => {
		return chatModify(
			{
				addChatLabel: {
					labelId
				}
			},
			jid
		);
	};

	const removeChatLabel = (jid, labelId) => {
		return chatModify(
			{
				removeChatLabel: {
					labelId
				}
			},
			jid
		);
	};

	const addMessageLabel = (jid, messageId, labelId) => {
		return chatModify(
			{
				addMessageLabel: {
					messageId,
					labelId
				}
			},
			jid
		);
	};

	const removeMessageLabel = (jid, messageId, labelId) => {
		return chatModify(
			{
				removeMessageLabel: {
					messageId,
					labelId
				}
			},
			jid
		);
	};

	const addOrEditQuickReply = quickReply => {
		return chatModify(
			{
				quickReply
			},
			''
		);
	};

	const removeQuickReply = timestamp => {
		return chatModify(
			{
				quickReply: { timestamp, deleted: true }
			},
			''
		);
	};

	const renameAIThread = (jid, title) => {
		return chatModify({ aiThreadRename: { title } }, jid);
	};

	const pinThreadMessage = (jid, messageId, pinned = true) => {
		return chatModify({ threadPin: { pinned, messageId } }, jid);
	};

	const updatePrivateProcessingSetting = enabled => {
		return chatModify({ privateProcessingSetting: enabled ? 'enabled' : 'disabled' }, '');
	};

	const updateAIFeatures = (status = 'enabled', replyMode = 'suggestions') => {
		const statusEnum =
			WAProto.proto.SyncActionValue.MaibaAIFeaturesControlAction.MaibaAIFeatureStatus;
		const replyModeEnum =
			WAProto.proto.SyncActionValue.MaibaAIFeaturesControlAction.MaibaAIReplyMode;
		const statusMap = {
			enabled: statusEnum.ENABLED,
			enabled_has_learning: statusEnum.ENABLED_HAS_LEARNING,
			disabled: statusEnum.DISABLED
		};
		const replyModeMap = {
			muted: replyModeEnum.MUTED,
			ai_agent: replyModeEnum.AI_AGENT,
			suggestions: replyModeEnum.SUGGESTIONS
		};
		return chatModify(
			{
				maibaAIFeatures: {
					status: statusMap[status] ?? statusEnum.ENABLED,
					replyMode: replyModeMap[replyMode] ?? replyModeEnum.SUGGESTIONS
				}
			},
			''
		);
	};

	const updateBioPrivacy = async value => {
		await privacyQuery('about', value);
	};

	const blockBot = async botJid => {
		await query({
			tag: 'iq',
			attrs: {
				xmlns: 'disappearing_mode',
				to: WABinary.S_WHATSAPP_NET,
				type: 'set'
			},
			content: [
				{
					tag: 'block',
					attrs: { jid: botJid }
				}
			]
		});
	};

	const unblockBot = async botJid => {
		await updateBlockStatus(botJid, 'unblock');
	};

	const muteContactStatus = (jid, muted = true) => {
		return chatModify({ muteStatus: { muted } }, jid);
	};

	const toggleFavorite = (jid, isFavorite = true) => {
		return chatModify({ favorite: { isFavorite } }, jid);
	};

	const reorderLabels = sortedLabelIds => {
		return chatModify({ reorderLabel: { sortedLabelIds } }, '');
	};

	const deleteCallLog = (callId, jid = '') => {
		return chatModify({ deleteCallLog: { callId } }, jid);
	};

	const setChatNote = (jid, note) => {
		return chatModify({ noteEdit: { note } }, jid);
	};

	const deleteChatNote = jid => {
		return chatModify({ noteEdit: { note: '', deleted: true } }, jid);
	};

	const markChatAsUnread = (jid, lastMessages) => {
		return chatModify({ markAsUnread: true, lastMessages }, jid);
	};

	const setChatEphemeral = (jid, duration) => {
		return chatModify({ setChatEphemeral: duration }, jid);
	};

	const silenceChat = (jid, silent = true, until = null) => {
		return chatModify({ silenceChat: { silent, until } }, jid);
	};

	const clearChat = (jid, lastMessages) => {
		return chatModify({ clear: true, lastMessages }, jid);
	};

	const pinChat = (jid, pinned = true) => {
		return chatModify({ pin: { pinned } }, jid);
	};

	const starMessages = (jid, messageIds, starred = true) => {
		return chatModify({ star: { messages: messageIds, star: starred } }, jid);
	};

	const setQuickReply = (text, shortcut) => {
		return chatModify({ quickReply: { text, shortcut } }, '');
	};

	const fetchBotProfiles = async jids => {
		const { USyncQuery, USyncUser, USyncBotProfileProtocol } = WAUSync;
		const q = new USyncQuery();
		q.protocols.push(new USyncBotProfileProtocol());
		for (const jid of jids) {
			q.withUser(new USyncUser().withId(jid));
		}
		const result = await executeUSyncQuery(q);
		return result?.list || [];
	};

	const updateChatLock = (jid, locked) => {
		return chatModify({ chatLock: { locked } }, jid);
	};

	const updateChatWallpaper = (jid, wallpaper) => {
		if (!wallpaper) {
			return chatModify({ wallpaper: { remove: true } }, jid);
		}
		return chatModify({ wallpaper }, jid);
	};

	const updateChatMediaVisibility = (jid, visibility) => {
		return chatModify({ mediaVisibility: visibility }, jid);
	};

	const getBotProfile = async botJid => {
		const resp = await query({
			tag: 'iq',
			attrs: {
				xmlns: 'bot',
				to: WABinary.S_WHATSAPP_NET,
				type: 'get'
			},
			content: [
				{
					tag: 'bot',
					attrs: { v: '2', jid: botJid }
				}
			]
		});
		const botNode = WABinary.getBinaryNodeChild(resp, 'bot');
		if (!botNode) return null;
		return {
			jid: botNode.attrs.jid,
			personaId: botNode.attrs['persona_id'],
			name: botNode.attrs.name,
			description: botNode.attrs.description
		};
	};

	const fetchABProps = async (protocol = '1', hash = '', refreshId = null, group = null) => {
		const propAttrs =
			group != null
				? { group: String(group) }
				: {
						protocol,
						...(hash ? { hash } : {}),
						...(refreshId != null ? { refresh_id: String(refreshId) } : {})
					};
		const result = await query({
			tag: 'iq',
			attrs: { to: WABinary.S_WHATSAPP_NET, xmlns: 'abt', type: 'get' },
			content: [{ tag: 'props', attrs: propAttrs }]
		});
		const propsNode = WABinary.getBinaryNodeChild(result, 'props');
		if (!propsNode) return {};
		return WABinary.reduceBinaryNodeToDictionary(propsNode, 'prop');
	};

	const removeCompanionDevice = async (jid, reason = 'user_initiated') => {
		await query({
			tag: 'iq',
			attrs: { to: WABinary.S_WHATSAPP_NET, xmlns: 'md', type: 'set' },
			content: [
				{
					tag: 'remove-companion-device',
					attrs: { jid, reason }
				}
			]
		});
	};

	const updateKeyIndexList = async (ts, content) => {
		await query({
			tag: 'iq',
			attrs: { to: WABinary.S_WHATSAPP_NET, xmlns: 'md', type: 'set' },
			content: [
				{
					tag: 'key-index-list',
					attrs: { ts: String(ts) },
					content
				}
			]
		});
	};

	const sendKeyIndexList = async () => {
		const account = authState.creds.account;
		const signedIdentityKey = authState.creds.signedIdentityKey;
		if (!account?.details || !signedIdentityKey?.private) {
			logger.debug('no ADV account / signed identity key, skipping key-index-list');
			return;
		}
		const deviceIdentity = WAProto.proto.ADVDeviceIdentity.decode(account.details);
		if (deviceIdentity.keyIndex !== 0) {
			logger.debug({ keyIndex: deviceIdentity.keyIndex }, 'skipping key-index-list from companion device');
			return;
		}
		const keyIndex = deviceIdentity.keyIndex;
		const accountType = deviceIdentity.accountType ?? WAProto.proto.ADVEncryptionType.E2EE;
		const isHosted = accountType === WAProto.proto.ADVEncryptionType.HOSTED;
		const ts = Math.floor(Date.now() / 1000);
		const details = WAProto.proto.ADVKeyIndexList.encode({
			rawId: deviceIdentity.rawId || 0,
			timestamp: ts,
			currentIndex: keyIndex,
			validIndexes: [keyIndex],
			accountType
		}).finish();
		const sigPrefix = isHosted
			? Defaults.WA_ADV_HOSTED_KEY_INDEX_LIST_SIG_PREFIX
			: Defaults.WA_ADV_KEY_INDEX_LIST_SIG_PREFIX;
		const accountSignature = Utils.Curve.sign(signedIdentityKey.private, Buffer.concat([sigPrefix, details]));
		const signedKeyIndexList = { details, accountSignature };
		if (isHosted && account.accountSignatureKey?.length) {
			signedKeyIndexList.accountSignatureKey = account.accountSignatureKey;
		}
		const content = WAProto.proto.ADVSignedKeyIndexList.encode(signedKeyIndexList).finish();
		await updateKeyIndexList(ts, Buffer.from(content));
		logger.info({ ts, keyIndex }, 'sent key-index-list');
	};

	const fetchMediaConn = async (lastId = null) => {
		const attrs = {};
		if (lastId != null) attrs.last_id = String(lastId);
		const result = await query({
			tag: 'iq',
			attrs: { to: WABinary.S_WHATSAPP_NET, xmlns: 'w:m', type: 'set' },
			content: [{ tag: 'media_conn', attrs }]
		});
		return WABinary.getBinaryNodeChild(result, 'media_conn') || null;
	};

	const deleteBroadcastList = async listId => {
		await query({
			tag: 'iq',
			attrs: { to: WABinary.S_WHATSAPP_NET, xmlns: 'w:b', type: 'set' },
			content: [
				{
					tag: 'delete',
					attrs: {},
					content: [{ tag: 'list', attrs: { id: String(listId) } }]
				}
			]
		});
	};

	const fetchQRCode = async (code, addressingMode = null) => {
		const attrs = { code };
		if (addressingMode) attrs.addressing_mode = addressingMode;
		const result = await query({
			tag: 'iq',
			attrs: { to: WABinary.S_WHATSAPP_NET, xmlns: 'w:qr', type: 'get' },
			content: [{ tag: 'qr', attrs }]
		});
		return WABinary.getBinaryNodeChild(result, 'qr') || null;
	};

	const confirmDeviceLogout = async (id, approve = true) => {
		await query({
			tag: 'iq',
			attrs: {

				id: String(id),
				to: WABinary.S_WHATSAPP_NET,
				xmlns: 'w:account_defence',
				type: 'set',
				smax_id: '87'
			},
			content: [
				{
					tag: 'device_logout',
					attrs: { approve: approve ? 'true' : 'false', id: String(id) }
				}
			]
		});
	};

	const executeInitQueries = async () => {

		const shouldInitInterop = authState.creds.interopEnabled !== false;
		const [, , , abProps] = await Promise.all([
			fetchProps(),
			fetchBlocklist(),
			fetchPrivacySettings(),
			fetchABProps(),
			...(shouldInitInterop ? [initInterop()] : [])
		]);
		const INTEROP_FLAGS = ['stella_interop_enabled', 'stella_ios_enabled'];
		for (const flag of INTEROP_FLAGS) {
			if (flag in abProps) {
				const enabled = abProps[flag] === 'true' || abProps[flag] === '1';
				ev.emit('interop.feature-update', { feature: flag, enabled });
			}
		}

		const abCredsUpdate = {};
		if ('stella_interop_enabled' in abProps) {
			abCredsUpdate.interopEnabled =
				abProps['stella_interop_enabled'] === 'true' || abProps['stella_interop_enabled'] === '1';
		}
		if ('stella_ios_enabled' in abProps) {
			abCredsUpdate.interopIosEnabled =
				abProps['stella_ios_enabled'] === 'true' || abProps['stella_ios_enabled'] === '1';
		}
		if ('md_privacy_v2' in abProps) {
			abCredsUpdate.mdPrivacyV2 = abProps['md_privacy_v2'] === 'true' || abProps['md_privacy_v2'] === '1';
		}

		const MEDIA_AB_PROPS = [
			'hd_image_dual_upload',
			'hd_video_dual_upload',
			'hevc_video_dual_upload',
			'partial_pjpeg_enabled',
			'multi_scan_pjpeg',
			'media_poll'
		];
		const mediaAbProps = {};
		for (const prop of MEDIA_AB_PROPS) {
			if (prop in abProps) {
				mediaAbProps[prop] = abProps[prop] === 'true' || abProps[prop] === '1';
			}
		}
		if (Object.keys(mediaAbProps).length) {
			abCredsUpdate.mediaAbProps = { ...(authState.creds.mediaAbProps || {}), ...mediaAbProps };
		}
		if (Object.keys(abCredsUpdate).length) {
			ev.emit('creds.update', abCredsUpdate);
		}
	};
	const upsertMessage = ev.createBufferedFunction(async (msg, type, options = {}) => {

		if (msg.newsletter && msg.newsletter_server_id && msg.key?.id) {
			_nlServerIdCache.set(msg.key.id, msg.newsletter_server_id);
		}

		if (msg.message) {
			const ci = Object.values(msg.message).find(v => v?.contextInfo)?.contextInfo;
			if (ci?.stanzaId && WABinary.isJidNewsletter(ci.remoteJid)) {
				const sid = _nlServerIdCache.get(ci.stanzaId);
				if (sid != null) msg.quotedNewsletterServerId = sid;
			}
		}
		if (msg.message?.secretEncryptedMessage || msg.message?.editedMessage?.message?.secretEncryptedMessage) {

			await unwrapSecretEncryptedMessage(msg, { creds: authState.creds, getMessage, logger });
		}
		if (options.emitMessage !== false) {
			const messageTimestamp = Utils.toNumber(msg.messageTimestamp);
			const hasMessageTimestamp = Number.isFinite(messageTimestamp) && messageTimestamp > 0;
			const messageAgeMs = hasMessageTimestamp ? Date.now() - messageTimestamp * 1000 : 0;
			if (msg.key?.fromMe || !hasMessageTimestamp || messageAgeMs <= maxMessageAgeToEmitMs) {
				ev.emit('messages.upsert', { messages: [msg], type });
			} else {
				logger.debug(
					{ msgId: msg.key?.id, messageAgeMs, maxMessageAgeToEmitMs },
					'suppressing expired message event'
				);
			}
		}
		if (!!msg.pushName) {
			let jid = msg.key.fromMe ? authState.creds.me.id : msg.key.participant || msg.key.remoteJid;
			jid = WABinary.jidNormalizedUser(jid);
			if (!msg.key.fromMe) {
				ev.emit('contacts.update', [{ id: jid, notify: msg.pushName, verifiedName: msg.verifiedBizName }]);
			}

			if (msg.key.fromMe && msg.pushName && authState.creds.me?.name !== msg.pushName) {
				ev.emit('creds.update', { me: { ...authState.creds.me, name: msg.pushName } });
			}
		}
		const historyMsg = Utils.getHistoryMsg(msg.message);
		const shouldProcessHistoryMsg = historyMsg
			? shouldSyncHistoryMessage(historyMsg) && Defaults.PROCESSABLE_HISTORY_TYPES.includes(historyMsg.syncType)
			: false;
		if (historyMsg && shouldProcessHistoryMsg) {
			const syncType = historyMsg.syncType;

			if (
				syncType === WAProto.proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP &&
				!historySyncStatus.initialBootstrapComplete
			) {
				historySyncStatus.initialBootstrapComplete = true;
				ev.emit('messaging-history.status', {
					syncType,
					status: 'complete',
					explicit: true
				});
			}

			if (
				syncType === WAProto.proto.HistorySync.HistorySyncType.RECENT &&
				historyMsg.progress === 100 &&
				!historySyncStatus.recentSyncComplete
			) {
				historySyncStatus.recentSyncComplete = true;
				clearTimeout(historySyncPausedTimeout);
				historySyncPausedTimeout = undefined;
				ev.emit('messaging-history.status', {
					syncType,
					status: 'complete',
					explicit: true
				});
			}

			if (syncType === WAProto.proto.HistorySync.HistorySyncType.RECENT && !historySyncStatus.recentSyncComplete) {
				clearTimeout(historySyncPausedTimeout);
				historySyncPausedTimeout = setTimeout(() => {
					if (!historySyncStatus.recentSyncComplete) {
						historySyncStatus.recentSyncComplete = true;
						ev.emit('messaging-history.status', {
							syncType: WAProto.proto.HistorySync.HistorySyncType.RECENT,
							status: 'paused',
							explicit: false
						});
					}
					historySyncPausedTimeout = undefined;
				}, Defaults.HISTORY_SYNC_PAUSED_TIMEOUT_MS);
			}
		}

		if (historyMsg && syncState === state.SyncState.AwaitingInitialSync) {
			if (awaitingSyncTimeout) {
				clearTimeout(awaitingSyncTimeout);
				awaitingSyncTimeout = undefined;
			}
			if (shouldProcessHistoryMsg) {
				syncState = state.SyncState.Syncing;
				logger.info('Transitioned to Syncing state');

			} else {
				syncState = state.SyncState.Online;
				reportStartupPhase('history-online', { reason: 'history-skipped' });
				logger.info('History sync skipped, transitioning to Online state and flushing buffer');
				ev.flush();
			}
		}
		const doAppStateSync = async () => {
			if (syncState === state.SyncState.Syncing) {

				blockedCollections.clear();
				logger.info('Doing app state sync');
				await resyncAppState(Types.ALL_WA_PATCH_NAMES, true);

				syncState = state.SyncState.Online;
				reportStartupPhase('history-online', { reason: 'app-state-sync-complete' });
				logger.info('App state sync complete, transitioning to Online state and flushing buffer');
				ev.flush();
				const accountSyncCounter = (authState.creds.accountSyncCounter || 0) + 1;
				ev.emit('creds.update', { accountSyncCounter });
			}
		};
		await Promise.all([
			(async () => {
				if (shouldProcessHistoryMsg) {
					await doAppStateSync();
				}
			})(),
			processMessage(msg, {
				signalRepository,
				shouldProcessHistoryMsg,
				placeholderResendCache,
				ev,
				creds: authState.creds,
				keyStore: authState.keys,
				logger,
				options: config.options,
				getMessage
			})
		]);

		if (msg.message?.protocolMessage?.appStateSyncKeyShare && syncState === state.SyncState.Syncing) {
			logger.info('App state sync key arrived, triggering app state sync');
			await doAppStateSync();
		}
	});
	ws.on('CB:presence', handlePresenceUpdate);
	ws.on('CB:chatstate', handlePresenceUpdate);

	ws.on('CB:iq,xmlns:w:account_defence', async node => {
		try {
			const deviceLogout = WABinary.getBinaryNodeChild(node, 'device_logout');
			if (!deviceLogout) return;
			const id = node.attrs.id;
			logger.info({ id }, 'received account_defence device_logout challenge, approving');
			await confirmDeviceLogout(id, true);
		} catch (error) {
			onUnexpectedError(error, 'account_defence device_logout approve');
		}
	});
	ws.on('CB:ib,,dirty', async node => {
		try {
			const { attrs } = WABinary.getBinaryNodeChild(node, 'dirty');
			const type = attrs.type;
			switch (type) {
				case 'account_sync':
					if (attrs.timestamp) {
						let { lastAccountSyncTimestamp } = authState.creds;
						if (lastAccountSyncTimestamp) await cleanDirtyBits('account_sync', lastAccountSyncTimestamp);
						lastAccountSyncTimestamp = +attrs.timestamp;
						ev.emit('creds.update', { lastAccountSyncTimestamp });
					}
					break;
				case 'groups':
					break;
				default:
					logger.info({ node }, 'received unknown sync');
					break;
			}
		} catch (error) {
			onUnexpectedError(error, 'processing dirty notification');
		}
	});
	let museRootBootstrapRunning = false;
	ev.on('connection.update', ({ connection, receivedPendingNotifications, offlineNotifications, offlineDrain }) => {
		if (connection === 'close') {
			offlineDrainInfo = undefined;
			museRootBootstrapRunning = false;
			blockedCollections.clear();
			clearTimeout(historySyncPausedTimeout);
			historySyncPausedTimeout = undefined;
			clearTimeout(awaitingSyncTimeout);
			awaitingSyncTimeout = undefined;
		}
		if (connection === 'open') {
			connectionOpenedAt = Date.now();
			if (!museRootBootstrapRunning) {
				museRootBootstrapRunning = true;
				Promise.resolve().then(async () => {
					const activeRootKey = `${MUSE_AI_JID}|active-root`;
					const stored = await authState.keys.get('bot-message-secrets', [activeRootKey, MUSE_ROOT_SECRET_MARKER]);
					const activeRootId = stored[activeRootKey];
					const ownLid = authState.creds.me?.lid ? WABinary.jidNormalizedUser(authState.creds.me.lid) : '';
					const rootSecretKey = activeRootId && ownLid ? `${MUSE_AI_JID}|${ownLid}|${activeRootId}` : '';
					const rootSecretState = rootSecretKey ? await authState.keys.get('bot-message-secrets', [rootSecretKey]) : {};
					if (!rootSecretState[rootSecretKey] || stored[MUSE_ROOT_SECRET_MARKER] !== '1') {

						await resyncAppState(['regular_high'], false);
					} else {

					}
				}).catch(error => {
					museRootBootstrapRunning = false;
					onUnexpectedError(error, 'Muse root secret bootstrap');
				});
			}
			if (fireInitQueries) {
				executeInitQueries().catch(error => onUnexpectedError(error, 'init queries'));
			}
			sendPresenceUpdate(markOnlineOnConnect ? 'available' : 'unavailable').catch(error =>
				onUnexpectedError(error, 'presence update requests')
			);

			sendKeyIndexList().catch(error => onUnexpectedError(error, 'send key-index-list'));
		}
		if (!receivedPendingNotifications || syncState !== state.SyncState.Connecting) {
			return;
		}
		pendingNotificationsWaitMs = connectionOpenedAt ? Date.now() - connectionOpenedAt : undefined;
		pendingNotificationsCount = Number.isFinite(offlineNotifications) ? offlineNotifications : undefined;
		offlineDrainInfo = offlineDrain;
		historySyncStatus.initialBootstrapComplete = false;
		historySyncStatus.recentSyncComplete = false;
		clearTimeout(historySyncPausedTimeout);
		historySyncPausedTimeout = undefined;
		syncState = state.SyncState.AwaitingInitialSync;
		logger.info('Connection is now AwaitingInitialSync, buffering events');
		ev.buffer();
		const willSyncHistory = shouldSyncHistoryMessage(
			WAProto.proto.Message.HistorySyncNotification.create({
				syncType: WAProto.proto.HistorySync.HistorySyncType.RECENT
			})
		);
		if (!willSyncHistory) {
			logger.info('History sync is disabled by config, not waiting for notification. Transitioning to Online.');
			syncState = state.SyncState.Online;
			reportStartupPhase('history-online', { reason: 'sync-disabled' });
			setTimeout(() => ev.flush(), 0);
			return;
		}

		if (authState.creds.accountSyncCounter > 0) {
			logger.info('Reconnection with existing sync data, skipping history sync wait. Transitioning to Online.');
			syncState = state.SyncState.Online;
			reportStartupPhase('history-online', { reason: 'existing-sync-state' });
			setTimeout(() => ev.flush(), 0);
			return;
		}
		logger.info('First connection, awaiting history sync notification with a 20s timeout.');
		if (awaitingSyncTimeout) {
			clearTimeout(awaitingSyncTimeout);
		}
		awaitingSyncTimeout = setTimeout(() => {
			if (syncState === state.SyncState.AwaitingInitialSync) {
				logger.warn('Timeout in AwaitingInitialSync, forcing state to Online and flushing buffer');
				syncState = state.SyncState.Online;
				reportStartupPhase('history-online', { reason: 'initial-sync-timeout' });
				ev.flush();

				const accountSyncCounter = (authState.creds.accountSyncCounter || 0) + 1;
				ev.emit('creds.update', { accountSyncCounter });
			}
		}, 20000);
	});

	ev.on('creds.update', ({ myAppStateKeyId }) => {
		if (!myAppStateKeyId || blockedCollections.size === 0) {
			return;
		}

		if (syncState === state.SyncState.Syncing) {
			blockedCollections.clear();
			return;
		}
		const collections = [...blockedCollections];
		blockedCollections.clear();
		logger.info({ collections }, 'app state sync key arrived, re-syncing blocked collections');
		resyncAppState(collections, false).catch(error => onUnexpectedError(error, 'blocked collections resync'));
	});
	ev.on('lid-mapping.update', async ({ lid, pn }) => {
		try {
			await signalRepository.lidMapping.storeLIDPNMappings([{ lid, pn }]);
		} catch (error) {
			logger.warn({ lid, pn, error }, 'Failed to store LID-PN mapping');
		}
	});
	return {
		...sock,
		serverProps,
		createCallLink,
		toggleCallLinkWaitingRoom,
		getBotListV2,
		getChatBlockingStatus,
		updateChatBlockingStatus,
		getUserDisclosures,
		acceptTosNotice,
		reportSpam,
		getOptOutList,
		getPushConfig,
		setPushConfig,
		signPrivateCredential,
		messageMutex,
		receiptMutex,
		appStatePatchMutex,
		notificationMutex,
		fetchPrivacySettings,
		upsertMessage,
		appPatch,
		sendPresenceUpdate,
		presenceSubscribe,
		profilePictureUrl,
		fetchBlocklist,
		fetchStatus,
		fetchDisappearingDuration,
		updateProfilePicture,
		removeProfilePicture,
		updateProfileStatus,
		updateProfileName,
		updateBlockStatus,
		updateDisableLinkPreviewsPrivacy,
		updateRelayAllCallsPrivacy,
		updateCallPrivacy,
		updateMessagesPrivacy,
		updateLastSeenPrivacy,
		updateOnlinePrivacy,
		updateProfilePicturePrivacy,
		updateStatusPrivacy,
		getStatusPrivacy,
		setStatusPrivacy,
		updateReadReceiptsPrivacy,
		updateGroupsAddPrivacy,
		updateDefaultDisappearingMode,
		fetchBroadcastListQuota,
		getBusinessProfile,
		resyncAppState,
		chatModify,
		cleanDirtyBits,
		addOrEditContact,
		removeContact,
		addLabel,
		addChatLabel,
		removeChatLabel,
		addMessageLabel,
		removeMessageLabel,
		star,
		addOrEditQuickReply,
		removeQuickReply,
		renameAIThread,
		pinThreadMessage,
		updatePrivateProcessingSetting,
		updateAIFeatures,
		updateBioPrivacy,
		blockBot,
		unblockBot,
		getBotProfile,
		muteContactStatus,
		toggleFavorite,
		reorderLabels,
		deleteCallLog,
		setChatNote,
		deleteChatNote,
		markChatAsUnread,
		setChatEphemeral,
		silenceChat,
		clearChat,
		pinChat,
		starMessages,
		setQuickReply,
		fetchBotProfiles,
		updateChatLock,
		updateChatWallpaper,
		updateChatMediaVisibility,
		fetchIntegrators,
		acceptInteropTOS,
		optInIntegrators,
		optOutIntegrators,
		resolveInteropUser,
		resolveInteropUsers,
		getReachabilitySettings,
		setReachabilitySettings,
		blockInteropUser,
		unblockInteropUser,
		reportInteropSpam,
		trustInteropContact,
		initInterop,
		createInteropGroup,
		leaveInteropGroup,
		getInteropGroupAddPrivacy,
		INTEGRATOR_BIRDYCHAT,
		INTEGRATOR_HAIKET,
		fetchABProps,
		removeCompanionDevice,
		updateKeyIndexList,
		fetchMediaConn,
		deleteBroadcastList,
		fetchQRCode,
		confirmDeviceLogout,
		updateKeyIndexList,
		sendKeyIndexList,
		storePrivacyTokens,
		executeUSyncQuery,
		newsletterServerIdCache: _nlServerIdCache
	};
};
