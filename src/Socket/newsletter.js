import * as Types from './types.js';
import * as messagesMedia from '../Utils/messages-media.js';
import * as WABinary from '../WABinary/index.js';
import * as aigroups from './aigroups.js';
import * as mex from './mex.js';
export { makeNewsletterSocket };

const mapNewsletterRole = raw => {
	if (!raw) return Types.NewsletterRole.GUEST;
	const upper = String(raw).toUpperCase();
	switch (upper) {
		case 'OWNER':
			return Types.NewsletterRole.OWNER;
		case 'ADMIN':
			return Types.NewsletterRole.ADMIN;
		case 'SUBSCRIBER':
			return Types.NewsletterRole.SUBSCRIBER;
		default:
			return Types.NewsletterRole.GUEST;
	}
};

const mapNewsletterState = raw => {
	if (!raw) return Types.NewsletterState.UNKNOWN;
	const upper = String(raw).toUpperCase();
	switch (upper) {
		case 'ACTIVE':
			return Types.NewsletterState.ACTIVE;
		case 'SUSPENDED':
			return Types.NewsletterState.SUSPENDED;
		case 'GEO_SUSPENDED':
			return Types.NewsletterState.GEO_SUSPENDED;
		default:
			return Types.NewsletterState.UNKNOWN;
	}
};

const mapReactionSetting = raw => {
	if (!raw) return Types.NewsletterReactionSetting.NONE;
	const upper = String(raw).toUpperCase();
	switch (upper) {
		case 'ALLOWLIST':
			return Types.NewsletterReactionSetting.ALLOWLIST;
		case 'BLOCKLIST':
			return Types.NewsletterReactionSetting.BLOCKLIST;
		default:
			return Types.NewsletterReactionSetting.NONE;
	}
};

const mergeDsaCountries = (a, b) => {
	if (!a && !b) return null;
	const merged = [...(Array.isArray(a) ? a : a ? [a] : []), ...(Array.isArray(b) ? b : b ? [b] : [])];
	return merged.length ? [...new Set(merged)] : null;
};

const enrichNewsletterMetadata = raw => {
	if (!raw || typeof raw !== 'object') return raw;
	const thread = raw.thread_metadata || {};
	const viewer = raw.viewer_metadata || {};
	const dsaCountries = mergeDsaCountries(
		thread.dsa_eligibility_countries ?? raw.dsa_eligibility_countries ?? null,
		thread.dsa_eligible_countries ?? raw.dsa_eligible_countries ?? null
	);
	return {
		...raw,
		role: mapNewsletterRole(viewer.role ?? raw.role),
		newsletterState: mapNewsletterState(raw.state ?? thread.state),
		reactionSetting: mapReactionSetting(
			thread.reaction_codes ?? thread.reaction_setting ?? raw.reaction_codes ?? raw.reaction_setting
		),
		dsaEligibilityCountries: dsaCountries,
		dsaDecision: thread.dsa_decision ?? raw.dsa_decision ?? null,
		pinnedMessage:
			thread.pinned_message_server_id ??
			thread.pinned_message_id ??
			raw.pinned_message_server_id ??
			raw.pinned_message_id ??
			null,
		hasQuestionsFeature: !!(thread.has_questions_feature ?? raw.has_questions_feature ?? false),
		hasMusicFeature: !!(
			thread.has_music_feature ??
			thread.music_enabled ??
			raw.has_music_feature ??
			raw.music_enabled ??
			false
		),
		viewsCount:
			thread.views_count != null
				? parseInt(thread.views_count, 10)
				: raw.views_count != null
					? parseInt(raw.views_count, 10)
					: null,
		subscriberCount:
			thread.subscriber_count != null
				? parseInt(thread.subscriber_count, 10)
				: raw.subscriber_count != null
					? parseInt(raw.subscriber_count, 10)
					: null
	};
};

const parseNewsletterCreateResponse = response => {
	const { id, thread_metadata: thread, viewer_metadata: viewer } = response;
	const dsaCountries = mergeDsaCountries(
		thread.dsa_eligibility_countries ?? null,
		thread.dsa_eligible_countries ?? null
	);
	const base = {
		id: id,
		owner: undefined,
		name: thread.name.text,
		creation_time: parseInt(thread.creation_time, 10),
		description: thread.description.text,
		invite: thread.invite,
		subscribers: parseInt(thread.subscribers_count, 10),
		verification: thread.verification,
		picture: {
			id: thread.picture.id,
			directPath: thread.picture.direct_path
		},
		mute_state: viewer.mute,
		role: mapNewsletterRole(viewer.role),
		newsletterState: mapNewsletterState(thread.state),
		reactionSetting: mapReactionSetting(thread.reaction_codes ?? thread.reaction_setting),
		dsaEligibilityCountries: dsaCountries,
		dsaDecision: thread.dsa_decision ?? null,
		pinnedMessage: thread.pinned_message_server_id ?? thread.pinned_message_id ?? null,
		hasQuestionsFeature: !!(thread.has_questions_feature ?? false),
		hasMusicFeature: !!(thread.has_music_feature ?? thread.music_enabled ?? false)
	};
	return base;
};
const parseNewsletterMetadata = result => {
	if (typeof result !== 'object' || result === null) {
		return null;
	}
	if ('id' in result && typeof result.id === 'string') {
		return enrichNewsletterMetadata(result);
	}
	if ('result' in result && typeof result.result === 'object' && result.result !== null && 'id' in result.result) {
		return enrichNewsletterMetadata(result.result);
	}
	return null;
};
const makeNewsletterSocket = config => {
	const sock = aigroups.makeAIGroupsSocket(config);
	const { query, generateMessageTag, sendNode } = sock;
	const executeWMexQuery = (variables, queryId, dataPath) => {
		return mex.executeWMexQuery(variables, queryId, dataPath, query, generateMessageTag);
	};
	const newsletterUpdate = async (jid, updates) => {
		const variables = {
			newsletter_id: jid,
			updates: {
				...updates,
				settings: null
			}
		};
		return executeWMexQuery(variables, Types.QueryIds.UPDATE_METADATA, 'xwa2_newsletter_update');
	};
	return {
		...sock,
		newsletterCreate: async (name, description) => {
			const variables = {
				input: {
					name,
					description: description ?? null
				}
			};
			const rawResponse = await executeWMexQuery(
				variables,
				Types.QueryIds.CREATE,
				Types.XWAPaths.xwa2_newsletter_create
			);
			return parseNewsletterCreateResponse(rawResponse);
		},
		newsletterUpdate,
		newsletterSubscribers: async jid => {
			return executeWMexQuery(
				{ newsletter_id: jid },
				Types.QueryIds.SUBSCRIBERS,
				Types.XWAPaths.xwa2_newsletter_followers
			);
		},
		newsletterMetadata: async (type, key) => {
			const variables = {
				fetch_creation_time: true,
				fetch_full_image: true,
				fetch_viewer_metadata: true,
				input: {
					key,
					type: type.toUpperCase()
				}
			};
			const result = await executeWMexQuery(
				variables,
				Types.QueryIds.METADATA,
				Types.XWAPaths.xwa2_newsletter_metadata
			);
			return parseNewsletterMetadata(result);
		},

		newsletterDehydrated: async (type, key, options = {}) => {
			const { viewRole = 'GUEST', fetchPinnedMessages = false, fetchWamoSub = false } = options;
			const variables = {
				input: {
					key,
					type: type.toUpperCase(),
					view_role: viewRole
				},
				fetch_wamo_sub: fetchWamoSub,
				fetch_pinned_messages: fetchPinnedMessages
			};
			const result = await executeWMexQuery(
				variables,
				Types.QueryIds.DEHYDRATED,
				Types.XWAPaths.xwa2_newsletter_metadata
			);
			return parseNewsletterMetadata(result);
		},
		newsletterFollow: jid => {
			return executeWMexQuery({ newsletter_id: jid }, Types.QueryIds.FOLLOW, Types.XWAPaths.xwa2_newsletter_join_v2);
		},
		newsletterUnfollow: jid => {
			return executeWMexQuery(
				{ newsletter_id: jid },
				Types.QueryIds.UNFOLLOW,
				Types.XWAPaths.xwa2_newsletter_leave_v2
			);
		},
		newsletterMute: jid => {
			return executeWMexQuery({ newsletter_id: jid }, Types.QueryIds.MUTE, Types.XWAPaths.xwa2_newsletter_mute_v2);
		},
		newsletterUnmute: jid => {
			return executeWMexQuery(
				{ newsletter_id: jid },
				Types.QueryIds.UNMUTE,
				Types.XWAPaths.xwa2_newsletter_unmute_v2
			);
		},
		newsletterUpdateName: async (jid, name) => {
			return await newsletterUpdate(jid, { name });
		},
		newsletterUpdateDescription: async (jid, description) => {
			return await newsletterUpdate(jid, { description });
		},
		newsletterUpdatePicture: async (jid, content) => {
			const { img } = await messagesMedia.generateProfilePicture(content);
			return await newsletterUpdate(jid, { picture: img.toString('base64') });
		},
		newsletterRemovePicture: async jid => {
			return await newsletterUpdate(jid, { picture: '' });
		},
		newsletterReactMessage: async (jid, serverId, reaction) => {
			await query({
				tag: 'message',
				attrs: {
					to: jid,
					...(reaction ? {} : { edit: '7' }),
					type: 'reaction',
					server_id: serverId,
					id: generateMessageTag()
				},
				content: [
					{
						tag: 'reaction',
						attrs: reaction ? { code: reaction } : {}
					}
				]
			});
		},
		newsletterFetchMessages: async (jid, count, since, after) => {
			const messageUpdateAttrs = {
				count: count.toString()
			};
			if (typeof since === 'number') {
				messageUpdateAttrs.since = since.toString();
			}
			if (after) {
				messageUpdateAttrs.after = after.toString();
			}
			const result = await query({
				tag: 'iq',
				attrs: {
					id: generateMessageTag(),
					type: 'get',
					xmlns: 'newsletter',
					to: jid
				},
				content: [
					{
						tag: 'message_updates',
						attrs: messageUpdateAttrs
					}
				]
			});
			return result;
		},

		newsletterGetServerId: async (jid, messageId, limit = 50) => {
			let result;
			try {
				result = await query(
					{
						tag: 'iq',
						attrs: {
							id: generateMessageTag(),
							type: 'get',
							xmlns: 'newsletter',
							to: jid
						},
						content: [{ tag: 'message_updates', attrs: { count: String(limit) } }]
					},
					5000
				);
			} catch {
				return null;
			}
			if (!result) return null;
			const updatesNode = WABinary.getBinaryNodeChild(result, 'message_updates');
			const messages = WABinary.getBinaryNodeChildren(updatesNode ?? result, 'message');
			for (const msg of messages) {
				if (msg.attrs.message_id === messageId || msg.attrs.id === messageId) {
					return msg.attrs.server_id ? +msg.attrs.server_id : null;
				}
			}
			return null;
		},
		subscribeNewsletterUpdates: async jid => {
			const result = await query({
				tag: 'iq',
				attrs: {
					id: generateMessageTag(),
					type: 'set',
					xmlns: 'newsletter',
					to: jid
				},
				content: [{ tag: 'live_updates', attrs: {}, content: [] }]
			});
			const liveUpdatesNode = WABinary.getBinaryNodeChild(result, 'live_updates');
			const duration = liveUpdatesNode?.attrs?.duration;
			return duration ? { duration: duration } : null;
		},
		newsletterAdminCount: async jid => {
			const response = await executeWMexQuery(
				{ newsletter_id: jid },
				Types.QueryIds.ADMIN_COUNT,
				Types.XWAPaths.xwa2_newsletter_admin_count
			);
			return response.admin_count;
		},
		newsletterAdminCapabilities: async jid => {
			const response = await executeWMexQuery(
				{ newsletter_id: jid },
				Types.QueryIds.ADMIN_CAPABILITIES,
				Types.XWAPaths.xwa2_newsletter_admin
			);
			return response.capabilities;
		},
		newsletterChangeOwner: async (jid, newOwnerJid) => {
			await executeWMexQuery(
				{ newsletter_id: jid, user_id: newOwnerJid },
				Types.QueryIds.CHANGE_OWNER,
				Types.XWAPaths.xwa2_newsletter_change_owner
			);
		},
		newsletterDemote: async (jid, userJid) => {
			await executeWMexQuery(
				{ newsletter_id: jid, user_id: userJid },
				Types.QueryIds.DEMOTE,
				Types.XWAPaths.xwa2_newsletter_admin_demote
			);
		},
		newsletterDelete: async jid => {
			await executeWMexQuery(
				{ newsletter_id: jid },
				Types.QueryIds.DELETE,
				Types.XWAPaths.xwa2_newsletter_delete_v2
			);
		},

		newsletterUpdateCategory: async (jid, category) => {
			return newsletterUpdate(jid, { topic: category });
		},

		newsletterUpdateSettings: async (jid, settings) => {
			const variables = { newsletter_id: jid, updates: { settings } };
			return executeWMexQuery(variables, Types.QueryIds.UPDATE_METADATA, 'xwa2_newsletter_update');
		},

		newsletterPromoteAdmin: async (jid, userJid) => {
			await query({
				tag: 'iq',
				attrs: {
					id: generateMessageTag(),
					type: 'set',
					xmlns: 'newsletter',
					to: jid
				},
				content: [
					{
						tag: 'admin_promote',
						attrs: {},
						content: [{ tag: 'participant', attrs: { jid: userJid } }]
					}
				]
			});
		},

		newsletterViewStats: async (jid, serverId) => {
			const result = await query({
				tag: 'iq',
				attrs: {
					id: generateMessageTag(),
					type: 'get',
					xmlns: 'newsletter',
					to: jid
				},
				content: [
					{
						tag: 'message_updates',
						attrs: { count: '1', server_id: String(serverId) }
					}
				]
			});
			return result;
		},

		newsletterSendPost: async (jid, content) => {
			const result = await query({
				tag: 'iq',
				attrs: {
					id: generateMessageTag(),
					type: 'set',
					xmlns: 'newsletter',
					to: jid
				},
				content: [
					{
						tag: 'publish',
						attrs: {},
						content: Array.isArray(content) ? content : [content]
					}
				]
			});
			return result;
		},

		newsletterRevokeMessage: async (jid, serverId) => {
			await sendNode({
				tag: 'message',
				attrs: {
					to: jid,
					type: 'text',
					edit: '7',
					server_id: String(serverId),
					id: generateMessageTag()
				},
				content: []
			});
		},

		newsletterPinMessage: async (jid, serverId, durationSecs = 86400) => {
			await query({
				tag: 'iq',
				attrs: {
					id: generateMessageTag(),
					type: 'set',
					xmlns: 'newsletter',
					to: jid
				},
				content: [
					{
						tag: 'pin',
						attrs: { server_id: String(serverId), duration: String(durationSecs) }
					}
				]
			});
		},

		newsletterUnpinMessage: async (jid, serverId) => {
			await query({
				tag: 'iq',
				attrs: {
					id: generateMessageTag(),
					type: 'set',
					xmlns: 'newsletter',
					to: jid
				},
				content: [
					{
						tag: 'unpin',
						attrs: { server_id: String(serverId) }
					}
				]
			});
		},

		newsletterInviteAdmin: async (jid, userJid) => {
			return executeWMexQuery(
				{ newsletter_id: jid, user_id: userJid },
				Types.QueryIds.ADMIN_INVITE,
				Types.XWAPaths.xwa2_newsletter_admin_invite_create
			);
		},

		newsletterRevokeAdminInvite: async (jid, userJid) => {
			return executeWMexQuery(
				{ newsletter_id: jid, user_id: userJid },
				Types.QueryIds.ADMIN_INVITE_REVOKE,
				Types.XWAPaths.xwa2_newsletter_admin_invite_revoke
			);
		},

		newsletterAcceptAdminInvite: async jid => {
			return executeWMexQuery(
				{ newsletter_id: jid },
				Types.QueryIds.ADMIN_INVITE_ACCEPT,
				Types.XWAPaths.xwa2_newsletter_admin_invite_accept
			);
		},

		newsletterAdminMetadata: async (jid, options = {}) => {
			const {
				fetchPendingAdmins = true,
				fetchAdminCount = true,
				fetchCapabilities = false,
				fetchAdminProfile = false,
				includeAdminSettings = false,
				includeJarvisConfig = false
			} = options;
			return executeWMexQuery(
				{
					jid,
					include_thread_metadata: false,
					include_messages: false,
					fetch_pending_admin_invites: fetchPendingAdmins,
					fetch_admin_count: fetchAdminCount,
					fetch_capabilities: fetchCapabilities,
					fetch_admin_profile: fetchAdminProfile,
					include_admin_settings: includeAdminSettings,
					include_jarvis_config: includeJarvisConfig
				},
				Types.QueryIds.ADMIN_METADATA,
				Types.XWAPaths.xwa2_newsletter_admin
			);
		},

		newsletterAdminInfo: async jid =>
			executeWMexQuery({ newsletter_id: jid }, Types.QueryIds.ADMIN_INFO, Types.XWAPaths.xwa2_newsletter_admin),

		newsletterAdminProfileUpdate: async (jid, updates) => {
			return executeWMexQuery(
				{ newsletter_id: jid, updates },
				Types.QueryIds.ADMIN_PROFILE_UPDATE,
				Types.XWAPaths.xwa2_newsletter_admin_profile_update
			);
		},

		newsletterDirectoryList: async (options = {}) => {
			const { limit = 20, interests = null, sortField = 'SUBSCRIBER_COUNT', sortOrder = 'DESC' } = options;
			const variables = { limit, sort_field: sortField, sort_order: sortOrder };
			if (interests?.length) variables.interests = interests;
			return executeWMexQuery(
				variables,
				Types.QueryIds.DIRECTORY_LIST,
				Types.XWAPaths.xwa2_newsletters_directory_list
			);
		},

		newsletterDirectorySearch: async (searchText, options = {}) => {
			const { limit = 20, startCursor = null, categories = null } = options;
			const variables = { search_text: searchText, limit };
			if (startCursor) variables.start_cursor = startCursor;
			if (categories?.length) variables.categories = categories;
			return executeWMexQuery(
				variables,
				Types.QueryIds.DIRECTORY_SEARCH,
				Types.XWAPaths.xwa2_newsletters_directory_search
			);
		},

		newsletterDirectoryCategoryPreview: async (limit = 5) => {
			return executeWMexQuery(
				{ limit },
				Types.QueryIds.DIRECTORY_CATEGORY_PREVIEW,
				Types.XWAPaths.xwa2_newsletters_directory_category_preview
			);
		},

		newsletterSearch: async (query, limit = 20, startCursor = null) => {
			const variables = { query, limit };
			if (startCursor) variables.start_cursor = startCursor;
			return executeWMexQuery(variables, Types.QueryIds.SEARCH, Types.XWAPaths.xwa2_newsletters_search);
		},

		newsletterRecommended: async (limit = 10, numFollowed = null) => {
			const variables = { limit };
			if (numFollowed != null) variables.num_newsletters_followed = numFollowed;
			return executeWMexQuery(variables, Types.QueryIds.RECOMMENDED, Types.XWAPaths.xwa2_newsletters_recommended);
		},

		newsletterSimilar: async (jid, limit = 10) => {
			return executeWMexQuery(
				{ newsletter_id: jid, limit },
				Types.QueryIds.SIMILAR,
				Types.XWAPaths.xwa2_newsletters_similar
			);
		},

		newsletterFollowingList: async (startCursor = null, limit = 20) => {
			const variables = { limit };
			if (startCursor) variables.start_cursor = startCursor;
			return executeWMexQuery(variables, Types.QueryIds.FOLLOWING_LIST, Types.XWAPaths.xwa2_newsletter_following);
		},

		newsletterInsights: async (jid, period = null) => {
			const variables = { newsletter_id: jid };
			if (period) variables.period = period;
			return executeWMexQuery(variables, Types.QueryIds.INSIGHTS, Types.XWAPaths.xwa2_newsletter_admin_insights);
		},

		newsletterPollVoterList: async (jid, serverId, option = null, startCursor = null) => {
			const variables = { id: jid, server_id: serverId };
			if (option != null) variables.option = option;
			if (startCursor) variables.start_cursor = startCursor;
			return executeWMexQuery(
				variables,
				Types.QueryIds.POLL_VOTER_LIST,
				Types.XWAPaths.xwa2_newsletters_poll_voter_list
			);
		},

		newsletterReactionSenders: async (jid, serverId, startCursor = null) => {
			const variables = { id: jid, server_id: serverId };
			if (startCursor) variables.start_cursor = startCursor;
			return executeWMexQuery(
				variables,
				Types.QueryIds.REACTION_SENDERS_LIST,
				Types.XWAPaths.xwa2_newsletters_reaction_sender_list
			);
		},

		newsletterBlockUser: async (jid, userJid) => {
			return executeWMexQuery(
				{ newsletter_id: jid, user_id: userJid },
				Types.QueryIds.BLOCK_USER,
				'xwa2_newsletter_block_user'
			);
		},

		newsletterEnableWamo: async jid => {
			return executeWMexQuery(
				{ newsletter_id: jid },
				Types.QueryIds.WAMO_ENABLE_SUB,
				'xwa2_newsletter_wamo_enable_sub'
			);
		},

		newsletterDisableWamo: async jid => {
			return executeWMexQuery(
				{ newsletter_id: jid },
				Types.QueryIds.WAMO_DISABLE_SUB,
				'xwa2_newsletter_wamo_disable_sub'
			);
		},

		newsletterChangeWamo: async (jid, subConfig) => {
			return executeWMexQuery(
				{ newsletter_id: jid, ...subConfig },
				Types.QueryIds.WAMO_CHANGE_SUB,
				'xwa2_newsletter_wamo_change_sub'
			);
		},

		wamoAfsAgeCollection: async jid =>
			executeWMexQuery(
				{ newsletter_id: jid },
				Types.QueryIds.WAMO_AFS_AGE_COLLECTION,
				Types.XWAPaths.xwa2_wamo_afs_age_collection
			),

		wamoAssetCollection: async jid =>
			executeWMexQuery(
				{ newsletter_id: jid },
				Types.QueryIds.WAMO_ASSET_COLLECTION,
				Types.XWAPaths.xwa2_wamo_asset_collection
			),

		wamoFetchAdhocNotice: async noticeId =>
			executeWMexQuery(
				{ notice_id: noticeId },
				Types.QueryIds.WAMO_FETCH_ADHOC_NOTICE,
				Types.XWAPaths.xwa2_wamo_fetch_adhoc_notice_by_id
			),

		wamoFetchIdentityToken: async jid =>
			executeWMexQuery(
				{ newsletter_id: jid },
				Types.QueryIds.WAMO_FETCH_IDENTITY_TOKEN,
				Types.XWAPaths.xwa2_wamo_fetch_identity_token
			),

		wamoSubComplianceInfo: async jid =>
			executeWMexQuery(
				{ newsletter_id: jid },
				Types.QueryIds.WAMO_SUB_COMPLIANCE_INFO,
				Types.XWAPaths.xwa2_wamo_sub_get_compliance_info
			),

		wamoUserIdVersion: async jid =>
			executeWMexQuery(
				{ newsletter_id: jid },
				Types.QueryIds.WAMO_USER_ID_VERSION,
				Types.XWAPaths.xwa2_wamo_user_id_version
			),

		wamoSetUserIdVersion: async (jid, version) =>
			executeWMexQuery(
				{ newsletter_id: jid, version },
				Types.QueryIds.WAMO_SET_USER_ID_VERSION,
				Types.XWAPaths.xwa2_wamo_set_user_id_version
			),

		newsletterLeave: async jid =>
			executeWMexQuery({ newsletter_id: jid }, Types.QueryIds.LEAVE, Types.XWAPaths.xwa2_newsletter_leave_v2),

		newsletterCreateVerified: async (name, description = null) =>
			executeWMexQuery(
				{ input: { name, description } },
				Types.QueryIds.CREATE_VERIFIED,
				Types.XWAPaths.xwa2_newsletter_create_verified
			),

		newsletterEnforcements: async jid =>
			executeWMexQuery(
				{ newsletter_id: jid },
				Types.QueryIds.ENFORCEMENTS,
				Types.XWAPaths.xwa2_newsletter_enforcements
			),

		newsletterUserReports: async (jid, cursor = null) => {
			const variables = { newsletter_id: jid };
			if (cursor) variables.cursor = cursor;
			return executeWMexQuery(variables, Types.QueryIds.USER_REPORTS, Types.XWAPaths.xwa2_newsletter_user_reports);
		},

		newsletterCreateReportAppeal: async (jid, reason) =>
			executeWMexQuery(
				{ newsletter_id: jid, reason },
				Types.QueryIds.CREATE_REPORT_APPEAL,
				Types.XWAPaths.xwa2_newsletter_create_report_appeal
			),

		newsletterLinkPreviewCheck: async url =>
			executeWMexQuery(
				{ url },
				Types.QueryIds.LINK_PREVIEW_CHECK,
				Types.XWAPaths.xwa2_newsletter_link_preview_check
			),

		newsletterUpdateVerification: async (jid, verification) =>
			executeWMexQuery(
				{ newsletter_id: jid, verification },
				Types.QueryIds.UPDATE_VERIFICATION,
				Types.XWAPaths.xwa2_newsletter_update_verification
			),

		newsletterLabelPaidPartnership: async (jid, serverId, messageType = 'MESSAGE') =>
			executeWMexQuery(
				{ newsletter_id: jid, server_id: String(serverId), message_type: messageType },
				Types.QueryIds.LABEL_PAID_PARTNERSHIP,
				Types.XWAPaths.xwa2_newsletter_label_paid_partnership
			),

		newsletterLabelAiContent: async (jid, serverId, messageType = 'MESSAGE') =>
			executeWMexQuery(
				{ newsletter_id: jid, server_id: String(serverId), message_type: messageType },
				Types.QueryIds.LABEL_AI_CONTENT,
				Types.XWAPaths.xwa2_newsletter_label_ai_content
			),

		newsletterLogExposures: async events =>
			executeWMexQuery({ events }, Types.QueryIds.LOG_EXPOSURES, Types.XWAPaths.xwa2_newsletter_log_exposures),

		newsletterUpdateUserSetting: async (jid, setting) =>
			executeWMexQuery(
				{ newsletter_id: jid, ...setting },
				Types.QueryIds.UPDATE_USER_SETTING,
				Types.XWAPaths.xwa2_newsletter_update_user_setting
			),

		newsletterRankingFeatures: async jid =>
			executeWMexQuery(
				{ newsletter_id: jid },
				Types.QueryIds.RANKING_FEATURES,
				Types.XWAPaths.xwa2_newsletter_ranking_features
			),

		fetchReachoutTimelock: async () =>
			executeWMexQuery({}, Types.QueryIds.REACHOUT_TIMELOCK, Types.XWAPaths.xwa2_fetch_account_reachout_timelock),

		fetchMessageCappingInfo: async () =>
			executeWMexQuery({}, Types.QueryIds.MESSAGE_CAPPING_INFO, Types.XWAPaths.xwa2_message_capping_info),

		newsletterQuestionResponseStateUpdate: async (jid, serverId, state) =>
			executeWMexQuery(
				{ newsletter_id: jid, server_id: serverId, state },
				Types.QueryIds.QUESTION_RESPONSE_STATE_UPDATE,
				Types.XWAPaths.xwa2_newsletter_question_response_state_update
			),

		newsletterSendViewReceipt: async (jid, serverMessageIds) => {
			const ids = Array.isArray(serverMessageIds) ? serverMessageIds : [serverMessageIds];
			const receiptId = generateMessageTag();
			await query({
				tag: 'receipt',
				attrs: {
					to: jid,
					id: receiptId,
					type: 'view'
				},
				content: [
					{
						tag: 'list',
						attrs: {},
						content: ids.map(id => ({ tag: 'item', attrs: { server_id: String(id) } }))
					}
				]
			});
		}
	};
};
