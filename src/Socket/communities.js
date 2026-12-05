import * as WAProto from '../../WAProto/index.js';
import * as Types from './types.js';
import * as Utils from './utils.js';
import logger from '../Utils/logger.js';
import * as WABinary from '../WABinary/index.js';
import * as business from './business.js';
import * as mex from './mex.js';
export { makeCommunitiesSocket };

const COMMUNITY_MEX_QUERY_IDS = {
	QUERY_PARTICIPANT_COUNT: '31981537024824320',
	QUERY_SUBGROUPS: '25554052094203120',
	QUERY_SUBGROUP_PARTICIPANT_COUNT: '24079399904996141',
	QUERY_SUBGROUP_SUGGESTIONS: '23972005349071865',
	UPDATE_OWNER: '24781435194845316'
};

const makeCommunitiesSocket = config => {
	const sock = business.makeBusinessSocket(config);
	const { authState, ev, query, generateMessageTag, upsertMessage } = sock;

	const mexQuery = (variables, queryId, dataPath) =>
		mex.executeWMexQuery(variables, queryId, dataPath, query, generateMessageTag);
	const communityQuery = async (jid, type, content) =>
		query({
			tag: 'iq',
			attrs: {
				type,
				xmlns: 'w:g2',
				to: jid
			},
			content
		});
	const communityMetadata = async jid => {
		const result = await communityQuery(jid, 'get', [{ tag: 'query', attrs: { request: 'interactive' } }]);
		return (0, extractCommunityMetadata)(result);
	};
	const communityFetchAllParticipating = async () => {
		const result = await query({
			tag: 'iq',
			attrs: {
				to: '@g.us',
				xmlns: 'w:g2',
				type: 'get'
			},
			content: [
				{
					tag: 'participating',
					attrs: {},
					content: [
						{ tag: 'participants', attrs: {} },
						{ tag: 'description', attrs: {} }
					]
				}
			]
		});
		const data = {};
		const communitiesChild = WABinary.getBinaryNodeChild(result, 'communities');
		if (communitiesChild) {
			const communities = WABinary.getBinaryNodeChildren(communitiesChild, 'community');
			for (const communityNode of communities) {
				const meta = (0, extractCommunityMetadata)({
					tag: 'result',
					attrs: {},
					content: [communityNode]
				});
				data[meta.id] = meta;
			}
		}
		sock.ev.emit('groups.update', Object.values(data));
		return data;
	};
	async function parseGroupResult(node) {
		logger.info({ node }, 'parseGroupResult');
		const groupNode = WABinary.getBinaryNodeChild(node, 'group');
		if (groupNode) {
			try {
				const metadata = await sock.groupMetadata(`${groupNode.attrs.id}@g.us`);
				return metadata ? metadata : Optional.empty();
			} catch (error) {
				logger.error({ error }, 'Error fetching community group metadata');
				return Optional.empty();
			}
		}
		return Optional.empty();
	}
	const Optional = {
		empty: () => null,
		of: value => (value !== null ? { value } : null)
	};
	sock.ws.on('CB:ib,,dirty', async node => {
		try {
			const { attrs } = WABinary.getBinaryNodeChild(node, 'dirty');
			if (attrs.type !== 'communities') return;
			await communityFetchAllParticipating();
			await sock.cleanDirtyBits('communities');
		} catch (error) {
			sock.onUnexpectedError(error, 'processing community dirty notification');
		}
	});
	return {
		...sock,
		communityMetadata,
		communityCreate: async (subject, body) => {
			const descriptionId = Utils.generateMessageID().substring(0, 12);
			const result = await communityQuery('@g.us', 'set', [
				{
					tag: 'create',
					attrs: { subject },
					content: [
						{
							tag: 'description',
							attrs: { id: descriptionId },
							content: [
								{
									tag: 'body',
									attrs: {},
									content: Buffer.from(body || '', 'utf-8')
								}
							]
						},
						{
							tag: 'parent',
							attrs: { default_membership_approval_mode: 'request_required' }
						},
						{
							tag: 'allow_non_admin_sub_group_creation',
							attrs: {}
						},
						{
							tag: 'create_general_chat',
							attrs: {}
						}
					]
				}
			]);
			return await parseGroupResult(result);
		},
		communityCreateGroup: async (subject, participants, parentCommunityJid) => {
			const key = Utils.generateMessageIDV2();
			const result = await communityQuery('@g.us', 'set', [
				{
					tag: 'create',
					attrs: {
						subject,
						key
					},
					content: [
						...participants.map(jid => ({
							tag: 'participant',
							attrs: { jid }
						})),
						{ tag: 'linked_parent', attrs: { jid: parentCommunityJid } }
					]
				}
			]);
			return await parseGroupResult(result);
		},
		communityLeave: async id => {
			await communityQuery('@g.us', 'set', [
				{
					tag: 'leave',
					attrs: {},
					content: [{ tag: 'community', attrs: { id } }]
				}
			]);
		},
		communityUpdateSubject: async (jid, subject) => {
			await communityQuery(jid, 'set', [
				{
					tag: 'subject',
					attrs: {},
					content: Buffer.from(subject, 'utf-8')
				}
			]);
		},
		communityLinkGroup: async (groupJid, parentCommunityJid) => {
			await communityQuery(parentCommunityJid, 'set', [
				{
					tag: 'links',
					attrs: {},
					content: [
						{
							tag: 'link',
							attrs: { link_type: 'sub_group' },
							content: [{ tag: 'group', attrs: { jid: groupJid } }]
						}
					]
				}
			]);
		},
		communityUnlinkGroup: async (groupJid, parentCommunityJid, removeOrphanMembers = false) => {
			await communityQuery(parentCommunityJid, 'set', [
				{
					tag: 'unlink',
					attrs: { unlink_type: 'sub_group' },
					content: [
						{
							tag: 'group',
							attrs: removeOrphanMembers ? { jid: groupJid, remove_orphaned_members: 'true' } : { jid: groupJid }
						}
					]
				}
			]);
		},
		communityFetchLinkedGroups: async jid => {
			let communityJid = jid;
			let isCommunity = false;

			const metadata = await sock.groupMetadata(jid);
			if (metadata.linkedParent) {

				communityJid = metadata.linkedParent;
			} else {

				isCommunity = true;
			}

			const result = await communityQuery(communityJid, 'get', [{ tag: 'sub_groups', attrs: {} }]);
			const linkedGroupsData = [];
			const subGroupsNode = WABinary.getBinaryNodeChild(result, 'sub_groups');
			if (subGroupsNode) {
				const groupNodes = WABinary.getBinaryNodeChildren(subGroupsNode, 'group');
				for (const groupNode of groupNodes) {
					linkedGroupsData.push({
						id: groupNode.attrs.id ? WABinary.jidEncode(groupNode.attrs.id, 'g.us') : undefined,
						subject: groupNode.attrs.subject || '',
						creation: groupNode.attrs.creation ? Number(groupNode.attrs.creation) : undefined,
						owner: groupNode.attrs.creator ? WABinary.jidNormalizedUser(groupNode.attrs.creator) : undefined,
						size: groupNode.attrs.size ? Number(groupNode.attrs.size) : undefined
					});
				}
			}
			return {
				communityJid,
				isCommunity,
				linkedGroups: linkedGroupsData
			};
		},
		communityRequestParticipantsList: async jid => {
			const result = await communityQuery(jid, 'get', [
				{
					tag: 'membership_approval_requests',
					attrs: {}
				}
			]);
			const node = WABinary.getBinaryNodeChild(result, 'membership_approval_requests');
			const participants = WABinary.getBinaryNodeChildren(node, 'membership_approval_request');
			return participants.map(v => v.attrs);
		},
		communityRequestParticipantsUpdate: async (jid, participants, action) => {
			const result = await communityQuery(jid, 'set', [
				{
					tag: 'membership_requests_action',
					attrs: {},
					content: [
						{
							tag: action,
							attrs: {},
							content: participants.map(jid => ({
								tag: 'participant',
								attrs: { jid }
							}))
						}
					]
				}
			]);
			const node = WABinary.getBinaryNodeChild(result, 'membership_requests_action');
			const nodeAction = WABinary.getBinaryNodeChild(node, action);
			const participantsAffected = WABinary.getBinaryNodeChildren(nodeAction, 'participant');
			return participantsAffected.map(p => {
				return { status: p.attrs.error || '200', jid: p.attrs.jid };
			});
		},
		communityParticipantsUpdate: async (jid, participants, action) => {
			const result = await communityQuery(jid, 'set', [
				{
					tag: action,
					attrs: action === 'remove' ? { linked_groups: 'true' } : {},
					content: participants.map(jid => ({
						tag: 'participant',
						attrs: { jid }
					}))
				}
			]);
			const node = WABinary.getBinaryNodeChild(result, action);
			const participantsAffected = WABinary.getBinaryNodeChildren(node, 'participant');
			return participantsAffected.map(p => {
				return { status: p.attrs.error || '200', jid: p.attrs.jid, content: p };
			});
		},
		communityUpdateDescription: async (jid, description) => {
			const metadata = await communityMetadata(jid);
			const prev = metadata.descId ?? null;
			await communityQuery(jid, 'set', [
				{
					tag: 'description',
					attrs: {
						...(description ? { id: Utils.generateMessageID() } : { delete: 'true' }),
						...(prev ? { prev } : {})
					},
					content: description ? [{ tag: 'body', attrs: {}, content: Buffer.from(description, 'utf-8') }] : undefined
				}
			]);
		},
		communityInviteCode: async jid => {
			const result = await communityQuery(jid, 'get', [{ tag: 'invite', attrs: {} }]);
			const inviteNode = WABinary.getBinaryNodeChild(result, 'invite');
			return inviteNode?.attrs.code;
		},
		communityRevokeInvite: async jid => {
			const result = await communityQuery(jid, 'set', [{ tag: 'invite', attrs: {} }]);
			const inviteNode = WABinary.getBinaryNodeChild(result, 'invite');
			return inviteNode?.attrs.code;
		},
		communityAcceptInvite: async code => {
			const results = await communityQuery('@g.us', 'set', [{ tag: 'invite', attrs: { code } }]);
			const result = WABinary.getBinaryNodeChild(results, 'community');
			return result?.attrs.jid;
		},

		communityRevokeInviteV4: async (communityJid, invitedJid) => {
			const result = await communityQuery(communityJid, 'set', [
				{ tag: 'revoke', attrs: {}, content: [{ tag: 'participant', attrs: { jid: invitedJid } }] }
			]);
			return !!result;
		},

		communityAcceptInviteV4: ev.createBufferedFunction(async (key, inviteMessage) => {
			key = typeof key === 'string' ? { remoteJid: key } : key;
			const results = await communityQuery(inviteMessage.groupJid, 'set', [
				{
					tag: 'accept',
					attrs: {
						code: inviteMessage.inviteCode,
						expiration: inviteMessage.inviteExpiration.toString(),
						admin: key.remoteJid
					}
				}
			]);

			if (key.id) {

				inviteMessage = WAProto.proto.Message.GroupInviteMessage.fromObject(inviteMessage);
				inviteMessage.inviteExpiration = 0;
				inviteMessage.inviteCode = '';
				ev.emit('messages.update', [
					{
						key,
						update: {
							message: {
								groupInviteMessage: inviteMessage
							}
						}
					}
				]);
			}

			await upsertMessage(
				{
					key: {
						remoteJid: inviteMessage.groupJid,
						id: Utils.generateMessageIDV2(sock.user?.id),
						fromMe: false,
						participant: key.remoteJid
					},
					messageStubType: Types.WAMessageStubType.GROUP_PARTICIPANT_ADD,
					messageStubParameters: [JSON.stringify(authState.creds.me)],
					participant: key.remoteJid,
					messageTimestamp: Utils.unixTimestampSeconds()
				},
				'notify'
			);
			return results.attrs.from;
		}),
		communityMemberAddMode: async (jid, mode) => {
			await communityQuery(jid, 'set', [{ tag: 'member_add_mode', attrs: {}, content: mode }]);
		},
		communityJoinApprovalMode: async (jid, mode) => {
			await communityQuery(jid, 'set', [
				{ tag: 'membership_approval_mode', attrs: {}, content: [{ tag: 'group_join', attrs: { state: mode } }] }
			]);
		},

		communityUpdatePicture: async (jid, content) => {
			const { img } = await Utils.generateProfilePicture(content);
			await communityQuery(jid, 'set', [
				{
					tag: 'picture',
					attrs: { type: 'image' },
					content: img
				}
			]);
		},

		communityRemovePicture: async jid => {
			await communityQuery(jid, 'set', [{ tag: 'picture', attrs: { type: 'delete' } }]);
		},

		communitySettingUpdate: async (jid, setting) => {
			await communityQuery(jid, 'set', [{ tag: setting, attrs: {} }]);
		},

		communityDeactivate: async jid => {
			await communityQuery(jid, 'set', [{ tag: 'delete_parent', attrs: {} }]);
		},

		communityGetInviteInfo: async code => {
			const results = await communityQuery('@g.us', 'get', [{ tag: 'invite', attrs: { code } }]);
			return (0, extractCommunityMetadata)(results);
		},

		communityToggleEphemeral: async (jid, ephemeralExpiration) => {
			const content = ephemeralExpiration
				? { tag: 'ephemeral', attrs: { expiration: ephemeralExpiration.toString() } }
				: { tag: 'not_ephemeral', attrs: {} };
			await communityQuery(jid, 'set', [content]);
		},
		communityFetchAllParticipating,

		communityParticipantCount: async jid => {
			const result = await mexQuery(
				{ group_input: { group_id: jid } },
				COMMUNITY_MEX_QUERY_IDS.QUERY_PARTICIPANT_COUNT,
				'xwa2_group_query_by_id'
			);
			return result?.participant_count ?? result?.participantCount ?? result?.count ?? result;
		},

		communitySubgroupsMex: async jid => {
			const result = await mexQuery(
				{ group_input: { group_id: jid } },
				COMMUNITY_MEX_QUERY_IDS.QUERY_SUBGROUPS,
				'xwa2_group_query_by_id'
			);
			return result?.subgroups ?? result?.linked_groups ?? result?.sub_groups ?? result;
		},

		communitySubgroupParticipantCount: async subgroupJid => {
			const result = await mexQuery(
				{ group_input: { group_id: subgroupJid } },
				COMMUNITY_MEX_QUERY_IDS.QUERY_SUBGROUP_PARTICIPANT_COUNT,
				'xwa2_group_query_by_id'
			);
			return result?.participant_count ?? result?.participantCount ?? result?.count ?? result;
		},

		communitySubgroupSuggestions: async (communityJid, subGroupHintId = '', queryContext = 'INTERACTIVE') => {
			const result = await mexQuery(
				{ group_input: { group_id: communityJid, query_context: queryContext, sub_group_hint: subGroupHintId } },
				COMMUNITY_MEX_QUERY_IDS.QUERY_SUBGROUP_SUGGESTIONS,
				'xwa2_group_query_by_id'
			);
			const edges = result?.sub_group_suggestions?.edges;
			return Array.isArray(edges) ? edges.map(edge => edge?.node).filter(Boolean) : [];
		},

		communityTransferOwnershipMex: async (communityJid, newOwnerJid) => {
			const result = await mexQuery(
				{
					group_id: communityJid,
					role_updates: [{ user_jid: newOwnerJid, new_role: 'SUPERADMIN_MEMBER' }]
				},
				COMMUNITY_MEX_QUERY_IDS.UPDATE_OWNER,
				'xwa2_community_update_owner'
			);
			return result?.status === 'ok' || !!result?.success || !!result;
		},

		COMMUNITY_MEX_QUERY_IDS
	};
};

const extractCommunityMetadata = result => {
	const community = WABinary.getBinaryNodeChild(result, 'community');
	const descChild = WABinary.getBinaryNodeChild(community, 'description');
	let desc;
	let descId;
	if (descChild) {
		desc = WABinary.getBinaryNodeChildString(descChild, 'body');
		descId = descChild.attrs.id;
	}
	const communityId = community.attrs.id?.includes('@')
		? community.attrs.id
		: WABinary.jidEncode(community.attrs.id || '', 'g.us');
	const eph = WABinary.getBinaryNodeChild(community, 'ephemeral')?.attrs.expiration;
	const memberAddMode = WABinary.getBinaryNodeChildString(community, 'member_add_mode') === 'all_member_add';
	const linkedGroupsNode = WABinary.getBinaryNodeChild(community, 'linked_groups');
	const linkLimit = community.attrs.parent_group_link_limit
		? +community.attrs.parent_group_link_limit
		: linkedGroupsNode?.attrs?.parent_group_link_limit
			? +linkedGroupsNode.attrs.parent_group_link_limit
			: undefined;
	const metadata = {
		id: communityId,
		subject: community.attrs.subject || '',
		subjectOwner: community.attrs.s_o,
		subjectTime: Number(community.attrs.s_t || 0),
		size: WABinary.getBinaryNodeChildren(community, 'participant').length,
		creation: Number(community.attrs.creation || 0),
		owner: community.attrs.creator ? WABinary.jidNormalizedUser(community.attrs.creator) : undefined,
		desc,
		descId,
		linkedParent: WABinary.getBinaryNodeChild(community, 'linked_parent')?.attrs.jid || undefined,
		restrict: !!WABinary.getBinaryNodeChild(community, 'locked'),
		announce: !!WABinary.getBinaryNodeChild(community, 'announcement'),
		isCommunity: !!WABinary.getBinaryNodeChild(community, 'parent'),
		isCommunityAnnounce: !!WABinary.getBinaryNodeChild(community, 'default_sub_community'),
		joinApprovalMode: !!WABinary.getBinaryNodeChild(community, 'membership_approval_mode'),
		memberAddMode,
		participants: WABinary.getBinaryNodeChildren(community, 'participant').map(({ attrs }) => {
			return {
				id: attrs.jid,
				admin: attrs.type || null,
				...(attrs.lid ? { lid: attrs.lid } : {}),
				...(attrs.pn ? { pn: attrs.pn } : {})
			};
		}),
		ephemeralDuration: eph ? +eph : undefined,
		addressingMode: WABinary.getBinaryNodeChildString(community, 'addressing_mode'),
		linkLimit,
		suspendAppealStatus: community.attrs.suspend_appeal_status || community.attrs.appeal_status || undefined,
		allowMemberSuggestM3:
			community.attrs.parent_group_allow_member_suggest_existing_m3 === 'true'
				? true
				: community.attrs.parent_group_allow_member_suggest_existing_m3 === 'false'
					? false
					: undefined,
		allowMemberSuggestM3ForAdmin:
			community.attrs.parent_group_allow_member_suggest_existing_m3_for_admin === 'true'
				? true
				: community.attrs.parent_group_allow_member_suggest_existing_m3_for_admin === 'false'
					? false
					: undefined,
		subgroupPollInterval: community.attrs.improve_subgroup_activation_subgroup_poll_interval
			? Number(community.attrs.improve_subgroup_activation_subgroup_poll_interval)
			: undefined,
		isGeneralSubgroup:
			community.attrs.general_subgroup != null
				? community.attrs.general_subgroup === 'true' || community.attrs.general_subgroup === true
				: undefined,
		isHiddenSubgroup:
			community.attrs.hidden_subgroup != null
				? community.attrs.hidden_subgroup === 'true' || community.attrs.hidden_subgroup === true
				: undefined
	};
	return metadata;
};
