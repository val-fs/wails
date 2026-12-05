import * as WAProto from '../../WAProto/index.js';
import * as Types from './types.js';
import * as Utils from './utils.js';
import * as WABinary from '../WABinary/index.js';
import * as chats from './chats.js';
import * as mex from './mex.js';
export { extractGroupMetadata, makeGroupsSocket };

const GROUP_MEX_QUERY_IDS = {
	QUERY_INFO: '27508847222068472',
	QUERY_INFO_INCLUDE_BOTS: '27795062750123057',
	QUERY_IS_INTERNAL: '34119218944390847',
	QUERY_INFO_BY_CODE: '24576337542042464',
	QUERY_BATCH: '26440064815661176',
	QUERY_INVITE_LINK: '29247029834912157',
	QUERY_PARTICIPATING: '26664341543184776',
	QUERY_SUGGESTED: '26012055225051916',
	QUERY_LINKED: '25629003043401452',
	QUERY_SUBGROUPS: '25554052094203120',
	ADD_PARTICIPANTS_V2: '32627550323510250',
	ADD_PARTICIPANTS_V3: '26581073158212628',
	SET_PROPERTY: '9418211574894172',
	RESET_INVITE_LINK: '24812851838367452',
	CREATE_INVITE_CODE: '28250338504572715',
	CREATE_GROUP: '32341779532133480',
	ALLOW_NON_ADMIN_GROUP_CREATION: '32024438593867696',
	GET_INVITE_INFO: '24745668928467084',
	GET_PRE_REG_ADD_REQUESTS: '25018599251091280',
	GET_SUGGESTED_CONTACTS: '27208468032086900',
	STORE_INVITES_SMS: '26810859745268181',
	LOG_SERVER_SENT_INVITE: '28486062674347663',
	QUERY_ONLINE_STATUS: '24599444653063564',
	QUERY_ONLINE_STATUS_LAST_SEEN: '24653084284365540'
};

const makeGroupsSocket = config => {
	const sock = chats.makeChatsSocket(config);
	const { authState, ev, query, generateMessageTag, upsertMessage } = sock;
	const groupQuery = async (jid, type, content) =>
		query({
			tag: 'iq',
			attrs: {
				type,
				xmlns: 'w:g2',
				to: jid
			},
			content
		});
	const PAST_PARTICIPANTS_KEY = 'group-past-participants';
	const pastParticipantsByGroup = new Map();
	const MAX_PAST_PARTICIPANT_GROUP_CACHE = 128;
	const pendingPastParticipantsByGroup = new Map();
	let pastParticipantsWriteQueue = Promise.resolve();
	let pastParticipantsWriteScheduled = false;
	const cachePastParticipants = (groupJid, participants) => {
		pastParticipantsByGroup.delete(groupJid);
		pastParticipantsByGroup.set(groupJid, participants);
		while (pastParticipantsByGroup.size > MAX_PAST_PARTICIPANT_GROUP_CACHE) {
			const oldestGroupJid = pastParticipantsByGroup.keys().next().value;
			if (oldestGroupJid === undefined) break;
			pastParticipantsByGroup.delete(oldestGroupJid);
		}
	};
	const normalizePastParticipantsGroupJid = jid => typeof jid === 'string' ? WABinary.jidNormalizedUser(jid) || jid : '';
	const mergePastParticipants = (existing = [], incoming = []) => {
		const merged = [];
		const signatures = new Set();
		for (const participant of [...existing, ...incoming]) {
			if (typeof participant?.userJid !== 'string' || !participant.userJid) continue;
			const normalized = {
				userJid: WABinary.jidNormalizedUser(participant.userJid) || participant.userJid,
				leaveReason: participant.leaveReason,
				...(participant.leaveTs !== undefined && participant.leaveTs !== null
					? { leaveTs: String(participant.leaveTs) }
					: {})
			};
			const signature = `${normalized.userJid}:${normalized.leaveTs ?? ''}:${normalized.leaveReason ?? ''}`;
			if (signatures.has(signature)) continue;
			signatures.add(signature);
			merged.push(normalized);
		}
		return merged;
	};
	const persistPastParticipants = async entries => {
		const incomingByGroup = new Map();
		for (const entry of entries || []) {
			if (!entry?.groupJid) continue;
			const groupJid = normalizePastParticipantsGroupJid(entry.groupJid);
			if (!groupJid) continue;
			let participants = incomingByGroup.get(groupJid);
			if (!participants) {
				participants = [];
				incomingByGroup.set(groupJid, participants);
			}
			participants.push(...(entry.pastParticipants || []));
		}
		if (!incomingByGroup.size) return;
		const groupJids = [...incomingByGroup.keys()];
		const stored = await authState.keys.get(PAST_PARTICIPANTS_KEY, groupJids);
		const writes = {};
		const mergedByGroup = new Map();
		for (const [groupJid, incoming] of incomingByGroup) {
			const storedParticipants = pastParticipantsByGroup.get(groupJid) ?? stored[groupJid];
			const current = Array.isArray(storedParticipants) ? storedParticipants : [];
			const merged = mergePastParticipants(current, incoming);
			mergedByGroup.set(groupJid, merged);
			if (merged.length !== current.length) writes[groupJid] = merged;
		}
		if (Object.keys(writes).length) {
			await authState.keys.set({ [PAST_PARTICIPANTS_KEY]: writes });
		}
		for (const [groupJid, merged] of mergedByGroup) {
			cachePastParticipants(groupJid, merged);
		}
	};
	const schedulePastParticipantsPersistence = () => {
		if (pastParticipantsWriteScheduled || !pendingPastParticipantsByGroup.size) return;
		pastParticipantsWriteScheduled = true;
		pastParticipantsWriteQueue = pastParticipantsWriteQueue
			.then(async () => {
				while (pendingPastParticipantsByGroup.size) {
					const batch = [...pendingPastParticipantsByGroup].map(([groupJid, value]) => ({
						groupJid,
						pastParticipants: value.pastParticipants,
						source: value.source
					}));
					pendingPastParticipantsByGroup.clear();
					const entries = batch.map(({ groupJid, pastParticipants }) => ({ groupJid, pastParticipants }));
					try {
						await persistPastParticipants(entries);
					} catch (error) {
						sock.logger?.error?.({ err: error, sources: [...new Set(batch.map(item => item.source))] }, 'failed to persist group past participants');
					}
				}
			})
			.catch(error => sock.logger?.error?.({ err: error }, 'failed to process group past participants queue'))
			.finally(() => {
				pastParticipantsWriteScheduled = false;
				if (pendingPastParticipantsByGroup.size) schedulePastParticipantsPersistence();
			});
	};
	const queuePastParticipantsPersistence = (entries, source) => {
		if (!entries?.length) return;
		for (const entry of entries) {
			const groupJid = normalizePastParticipantsGroupJid(entry?.groupJid);
			if (!groupJid || !entry?.pastParticipants?.length) continue;
			const pending = pendingPastParticipantsByGroup.get(groupJid);
			pendingPastParticipantsByGroup.set(groupJid, {
				pastParticipants: mergePastParticipants(pending?.pastParticipants || [], entry.pastParticipants),
				source
			});
		}
		schedulePastParticipantsPersistence();
	};
	ev.on('messaging-history.set', event => {
		queuePastParticipantsPersistence(event?.pastParticipants, 'history-sync');
	});
	ev.on('group-participants.update', event => {
		if (event?.action !== 'remove' || !event.id || !event.participants?.length) return;
		const authorJids = [event.author, event.authorPn]
			.map(normalizePastParticipantsGroupJid)
			.filter(Boolean);
		const pastParticipants = [];
		for (const participant of event.participants) {
			const participantJids = typeof participant === 'string'
				? [participant]
				: [participant?.id, participant?.lid, participant?.phoneNumber, participant?.pn];
			const normalizedJids = participantJids
				.map(normalizePastParticipantsGroupJid)
				.filter(Boolean);
			const userJid = normalizedJids[0];
			if (!userJid) continue;
			const leaveReason = event.leaveReason !== undefined
				? event.leaveReason
				: authorJids.length
					? (normalizedJids.some(jid => authorJids.includes(jid)) ? 0 : 1)
					: undefined;
			const timestamp = Number(event.timestamp);
			pastParticipants.push({
				userJid,
				...(leaveReason !== undefined ? { leaveReason } : {}),
				leaveTs: Number.isFinite(timestamp) && timestamp > 0 ? timestamp : Utils.unixTimestampSeconds()
			});
		}
		queuePastParticipantsPersistence([{ groupJid: event.id, pastParticipants }], 'group-participants-update');
	});

	const persistParticipantLidMappings = async participantLists => {
		const pairs = [];
		for (const participants of participantLists) {
			for (const p of participants || []) {
				if (p.phoneNumber) pairs.push({ lid: p.id, pn: p.phoneNumber });
				else if (p.lid) pairs.push({ lid: p.lid, pn: p.id });
			}
		}
		if (!pairs.length) return;
		try {
			await sock.signalRepository.lidMapping.storeLIDPNMappings(pairs);
		} catch (error) {
			sock.logger?.warn?.({ error }, 'failed to store LID/PN mappings from group metadata');
		}
	};

	const mexQuery = (variables, queryId, dataPath) =>
		mex.executeWMexQuery(variables, queryId, dataPath, query, generateMessageTag);
	const groupMetadata = async jid => {
		const result = await groupQuery(jid, 'get', [{ tag: 'query', attrs: { request: 'interactive' } }]);
		const metadata = (0, extractGroupMetadata)(result);
		persistParticipantLidMappings([metadata.participants]).catch(() => {});
		return metadata;
	};

	const groupAcknowledge = async jid => {
		await groupQuery(jid, 'set', [{ tag: 'ack', attrs: {} }]);
	};

	const groupGetLinkedParticipants = async jid => {
		const result = await groupQuery(jid, 'get', [{ tag: 'linked_groups_participants', attrs: {} }]);
		const node = WABinary.getBinaryNodeChild(result, 'linked_groups_participants');
		return WABinary.getBinaryNodeChildren(node, 'participant').map(p => ({
			jid: p.attrs.jid,
			phoneNumber: p.attrs.phone_number || p.attrs.pn || undefined
		}));
	};

	const groupJoinLinked = async (parentJid, linkedGroupJid, type) => {
		const result = await groupQuery(parentJid, 'set', [
			{ tag: 'join_linked_group', attrs: { jid: linkedGroupJid, ...(type ? { type } : {}) } }
		]);
		return { approvalRequested: !!WABinary.getBinaryNodeChild(result, 'membership_approval_request') };
	};

	const getGroupProfilePictures = async (jids, type = 'preview') => {
		const result = await groupQuery(WABinary.S_WHATSAPP_NET, 'get', [
			{
				tag: 'pictures',
				attrs: {},
				content: jids.map(id => ({ tag: 'picture', attrs: { id, type } }))
			}
		]);
		return WABinary.getBinaryNodeChildren(result, 'picture').map(pic => ({
			jid: pic.attrs.id || pic.attrs.jid,
			type: pic.attrs.type,
			directPath: pic.attrs['direct_path'],
			url: pic.attrs.url
		}));
	};

	const groupCreateSubGroupSuggestion = async (parentJid, suggestion) => {
		await groupQuery(parentJid, 'set', [{ tag: 'sub_group_suggestion', attrs: {}, content: suggestion }]);
	};

	const groupSubGroupSuggestionsAction = async (parentJid, action, suggestions) => {
		await groupQuery(parentJid, 'set', [
			{
				tag: 'sub_group_suggestions_action',
				attrs: {},
				content: [
					{
						tag: action,
						attrs: {},
						content: suggestions.map(s => ({
							tag: 'sub_group_suggestion',
							attrs: action === 'cancel' ? { jid: s.jid } : { creator: s.creator }
						}))
					}
				]
			}
		]);
	};
	const groupFetchAllParticipating = async () => {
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
		const groupsChild = WABinary.getBinaryNodeChild(result, 'groups');
		if (groupsChild) {
			const groups = WABinary.getBinaryNodeChildren(groupsChild, 'group');
			for (const groupNode of groups) {
				const meta = (0, extractGroupMetadata)({
					tag: 'result',
					attrs: {},
					content: [groupNode]
				});
				data[meta.id] = meta;
			}
		}
		const allGroups = Object.values(data);
		persistParticipantLidMappings(allGroups.map(g => g.participants)).catch(() => {});
		sock.ev.emit('groups.update', allGroups);
		return data;
	};
	sock.ws.on('CB:ib,,dirty', async node => {
		try {
			const { attrs } = WABinary.getBinaryNodeChild(node, 'dirty');
			if (attrs.type !== 'groups') return;
			await groupFetchAllParticipating();
			await sock.cleanDirtyBits('groups');
		} catch (error) {
			sock.onUnexpectedError(error, 'processing group dirty notification');
		}
	});
	return {
		...sock,
		groupMetadata,
		groupAcknowledge,
		groupGetLinkedParticipants,
		groupJoinLinked,
		getGroupProfilePictures,
		groupCreateSubGroupSuggestion,
		groupSubGroupSuggestionsAction,
		groupCreate: async (subject, participants) => {
			const key = Utils.generateMessageIDV2();
			const result = await groupQuery('@g.us', 'set', [
				{
					tag: 'create',
					attrs: {
						subject,
						key
					},
					content: participants.map(jid => ({
						tag: 'participant',
						attrs: { jid }
					}))
				}
			]);
			return (0, extractGroupMetadata)(result);
		},
		groupLeave: async id => {
			await groupQuery('@g.us', 'set', [
				{
					tag: 'leave',
					attrs: {},
					content: [{ tag: 'group', attrs: { id } }]
				}
			]);
		},
		groupUpdateSubject: async (jid, subject) => {
			await groupQuery(jid, 'set', [
				{
					tag: 'subject',
					attrs: {},
					content: Buffer.from(subject, 'utf-8')
				}
			]);
		},
		groupRequestParticipantsList: async jid => {
			const result = await groupQuery(jid, 'get', [
				{
					tag: 'membership_approval_requests',
					attrs: {}
				}
			]);
			const node = WABinary.getBinaryNodeChild(result, 'membership_approval_requests');
			const participants = WABinary.getBinaryNodeChildren(node, 'membership_approval_request');
			return participants.map(v => v.attrs);
		},
		groupRequestParticipantsUpdate: async (jid, participants, action) => {
			const result = await groupQuery(jid, 'set', [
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
		groupCancelMembershipRequest: async (jid, participantJid) => {
			const result = await groupQuery(jid, 'set', [
				{
					tag: 'cancel_membership_requests',
					attrs: {},
					content: [{ tag: 'participant', attrs: { jid: participantJid } }]
				}
			]);
			return !!result;
		},
		groupRevokeRequestCode: async (jid, participantJids) => {
			const result = await groupQuery(jid, 'set', [
				{
					tag: 'revoke',
					attrs: {},
					content: participantJids.map(jid => ({
						tag: 'participant',
						attrs: { jid }
					}))
				}
			]);
			return !!result;
		},
		groupParticipantsUpdate: async (jid, participants, action) => {
			const result = await groupQuery(jid, 'set', [
				{
					tag: action,
					attrs: {},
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
		groupUpdateDescription: async (jid, description) => {
			const metadata = await groupMetadata(jid);
			const prev = metadata.descId ?? null;
			await groupQuery(jid, 'set', [
				{
					tag: 'description',
					attrs: {
						...(description ? { id: Utils.generateMessageIDV2() } : { delete: 'true' }),
						...(prev ? { prev } : {})
					},
					content: description ? [{ tag: 'body', attrs: {}, content: Buffer.from(description, 'utf-8') }] : undefined
				}
			]);
		},
		groupInviteCode: async jid => {
			const result = await groupQuery(jid, 'get', [{ tag: 'invite', attrs: {} }]);
			const inviteNode = WABinary.getBinaryNodeChild(result, 'invite');
			return inviteNode?.attrs.code;
		},
		groupRevokeInvite: async jid => {
			const result = await groupQuery(jid, 'set', [{ tag: 'invite', attrs: {} }]);
			const inviteNode = WABinary.getBinaryNodeChild(result, 'invite');
			return inviteNode?.attrs.code;
		},
		groupAcceptInvite: async code => {
			const results = await groupQuery('@g.us', 'set', [{ tag: 'invite', attrs: { code } }]);
			const result = WABinary.getBinaryNodeChild(results, 'group');
			return result?.attrs.jid;
		},

		groupRevokeInviteV4: async (groupJid, invitedJid) => {
			const result = await groupQuery(groupJid, 'set', [
				{ tag: 'revoke', attrs: {}, content: [{ tag: 'participant', attrs: { jid: invitedJid } }] }
			]);
			return !!result;
		},

		groupAcceptInviteV4: ev.createBufferedFunction(async (key, inviteMessage) => {
			key = typeof key === 'string' ? { remoteJid: key } : key;
			const results = await groupQuery(inviteMessage.groupJid, 'set', [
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
		groupGetInviteInfo: async code => {
			const results = await groupQuery('@g.us', 'get', [{ tag: 'invite', attrs: { code } }]);
			return (0, extractGroupMetadata)(results);
		},
		groupToggleEphemeral: async (jid, ephemeralExpiration) => {
			const content = ephemeralExpiration
				? { tag: 'ephemeral', attrs: { expiration: ephemeralExpiration.toString() } }
				: { tag: 'not_ephemeral', attrs: {} };
			await groupQuery(jid, 'set', [content]);
		},
		groupSettingUpdate: async (jid, setting) => {
			await groupQuery(jid, 'set', [{ tag: setting, attrs: {} }]);
		},
		groupMemberAddMode: async (jid, mode) => {
			await groupQuery(jid, 'set', [{ tag: 'member_add_mode', attrs: {}, content: mode }]);
		},
		groupJoinApprovalMode: async (jid, mode) => {
			await groupQuery(jid, 'set', [
				{ tag: 'membership_approval_mode', attrs: {}, content: [{ tag: 'group_join', attrs: { state: mode } }] }
			]);
		},

		groupGetPastParticipants: async jid => {
			const groupJid = normalizePastParticipantsGroupJid(jid);
			if (!groupJid) return [];
			await pastParticipantsWriteQueue;
			let participants = pastParticipantsByGroup.get(groupJid);
			if (participants) {
				cachePastParticipants(groupJid, participants);
			} else {
				const stored = await authState.keys.get(PAST_PARTICIPANTS_KEY, [groupJid]);
				participants = Array.isArray(stored[groupJid]) ? stored[groupJid] : [];
				if (participants.length) cachePastParticipants(groupJid, participants);
			}
			return participants.map(participant => ({
				jid: participant.userJid,
				leaveReason: participant.leaveReason,
				leaveTimestamp: participant.leaveTs !== undefined ? Number(participant.leaveTs) : undefined
			}));
		},

		groupCreateSubgroup: async (communityJid, subject, participants = []) => {
			const key = Utils.generateMessageIDV2();
			const result = await groupQuery('@g.us', 'set', [
				{
					tag: 'create',
					attrs: { subject, key },
					content: [
						...participants.map(jid => ({ tag: 'participant', attrs: { jid } })),
						{ tag: 'linked_parent', attrs: { jid: communityJid } }
					]
				}
			]);
			return (0, extractGroupMetadata)(result);
		},

		groupLinkToCommunity: async (communityJid, groupJid) => {
			await groupQuery(communityJid, 'set', [
				{
					tag: 'links',
					attrs: {},
					content: [
						{ tag: 'link', attrs: { link_type: 'sub_group' }, content: [{ tag: 'group', attrs: { jid: groupJid } }] }
					]
				}
			]);
		},

		groupUnlinkFromCommunity: async (communityJid, groupJid) => {
			await groupQuery(communityJid, 'set', [
				{
					tag: 'unlinks',
					attrs: {},
					content: [
						{ tag: 'unlink', attrs: { link_type: 'sub_group' }, content: [{ tag: 'group', attrs: { jid: groupJid } }] }
					]
				}
			]);
		},

		groupSetMemberLabel: async (jid, participantJid, label) => {
			await groupQuery(jid, 'set', [
				{
					tag: 'member_add_mode',
					attrs: {},
					content: [
						{
							tag: 'participant',
							attrs: { jid: participantJid, label: label || '' }
						}
					]
				}
			]);
		},

		groupGetLinkedSubgroups: async communityJid => {
			const result = await groupQuery(communityJid, 'get', [{ tag: 'links', attrs: { link_type: 'sub_group' } }]);
			const linksNode = WABinary.getBinaryNodeChild(result, 'links');
			if (!linksNode) return [];
			return WABinary.getBinaryNodeChildren(linksNode, 'link')
				.map(link => {
					const group = WABinary.getBinaryNodeChild(link, 'group');
					return { jid: group?.attrs?.jid, linkType: link.attrs?.link_type };
				})
				.filter(l => !!l.jid);
		},

		groupGetReportedMessages: async jid => {
			const result = await groupQuery(jid, 'get', [{ tag: 'reports', attrs: {} }]);
			const node = WABinary.getBinaryNodeChild(result, 'reports');
			if (!node) return [];
			const reports = WABinary.getBinaryNodeChildren(node, 'report');
			return reports.map(r => ({
				messageId: r.attrs.message_id,
				reporters: WABinary.getBinaryNodeChildren(r, 'reporter').map(reporter => ({
					jid: reporter.attrs.jid,
					timestamp: reporter.attrs.timestamp ? Number(reporter.attrs.timestamp) : undefined
				}))
			}));
		},

		groupReportMessage: async (jid, messageId) => {
			await groupQuery(jid, 'set', [
				{ tag: 'reports', attrs: {}, content: [{ tag: 'report', attrs: { message_id: messageId } }] }
			]);
		},
		groupFetchAllParticipating,

		groupQueryInfo: jid => mexQuery({ group_id: jid }, GROUP_MEX_QUERY_IDS.QUERY_INFO, 'xwa2_group_query_by_id'),

		groupQueryInfoIncludeBots: jid =>
			mexQuery(
				{ group_input: { group_id: jid, query_context: 'INTERACTIVE' } },
				GROUP_MEX_QUERY_IDS.QUERY_INFO_INCLUDE_BOTS,
				'xwa2_group_query_by_id'
			),

		groupQueryIsInternal: async jid => {
			const result = await mexQuery(
				{ group_input: { group_id: jid, query_context: 'INTERACTIVE' } },
				GROUP_MEX_QUERY_IDS.QUERY_IS_INTERNAL,
				'xwa2_group_query_by_id'
			);
			return result?.properties?.internal === true;
		},

		groupQueryInfoByCode: code =>
			mexQuery(
				{ group_input: { invite_code: code } },
				GROUP_MEX_QUERY_IDS.QUERY_INFO_BY_CODE,
				'xwa2_group_query_by_id'
			),

		groupQueryBatch: jids =>
			mexQuery(
				{ groups_input: jids.map(group_id => ({ group_id })) },
				GROUP_MEX_QUERY_IDS.QUERY_BATCH,
				'xwa2_group_query_batch'
			),

		groupQueryInviteLink: jid =>
			mexQuery({ group_input: { group_id: jid } }, GROUP_MEX_QUERY_IDS.QUERY_INVITE_LINK, 'xwa2_group_query_by_id'),

		groupQueryParticipating: () =>
			mexQuery({}, GROUP_MEX_QUERY_IDS.QUERY_PARTICIPATING, 'xwa2_group_query_participating'),

		groupQuerySuggested: communityJid =>
			mexQuery(
				{ group_input: { group_id: communityJid } },
				GROUP_MEX_QUERY_IDS.QUERY_SUGGESTED,
				'xwa2_group_query_by_id'
			),

		groupQueryLinked: jid =>
			mexQuery({ group_input: { group_id: jid } }, GROUP_MEX_QUERY_IDS.QUERY_LINKED, 'xwa2_group_query_by_id'),

		groupQuerySubgroups: communityJid =>
			mexQuery(
				{ group_input: { group_id: communityJid } },
				GROUP_MEX_QUERY_IDS.QUERY_SUBGROUPS,
				'xwa2_group_query_by_id'
			),

		groupAddParticipantsMex: (jid, participants) =>
			mexQuery(
				{ group_id: jid, participants: participants.map(p => ({ user_jid: p })) },
				GROUP_MEX_QUERY_IDS.ADD_PARTICIPANTS_V2,
				'xwa2_group_add_participants'
			),

		groupSetProperty: (jid, property, value) =>
			mexQuery({ group_id: jid, [property]: value }, GROUP_MEX_QUERY_IDS.SET_PROPERTY, 'xwa2_group_update_property'),

		groupResetInviteLinkMex: jid =>
			mexQuery({ group_jid: jid }, GROUP_MEX_QUERY_IDS.RESET_INVITE_LINK, 'xwa2_group_reset_invite_link'),

		groupCreateMex: (subject, participantJids) =>
			mexQuery(
				{ input: { subject, participants: participantJids.map(jid => ({ jid })) } },
				GROUP_MEX_QUERY_IDS.CREATE_GROUP,
				'xwa2_group_create'
			),

		groupAllowNonAdminCreation: (communityJid, allow) =>
			mexQuery(
				{ group_jid: communityJid, allow_non_admin_sub_group_creation: allow },
				GROUP_MEX_QUERY_IDS.ALLOW_NON_ADMIN_GROUP_CREATION,
				'xwa2_group_allow_non_admin_creation'
			),

		groupGetInviteInfo: inviteCode =>
			mexQuery({ invite_code: inviteCode }, GROUP_MEX_QUERY_IDS.GET_INVITE_INFO, 'xwa2_group_get_invite_info'),

		groupPreRegAddRequests: jid =>
			mexQuery({ group_jid: jid }, GROUP_MEX_QUERY_IDS.GET_PRE_REG_ADD_REQUESTS, 'xwa2_group_pre_reg_add_requests'),

		groupSuggestedContacts: jid =>
			mexQuery({ group_jid: jid }, GROUP_MEX_QUERY_IDS.GET_SUGGESTED_CONTACTS, 'xwa2_group_suggested_contacts'),

		groupStoreInvitesSms: (jid, invites) =>
			mexQuery(
				{ group_jid: jid, invites: invites.map(({ phone, inviteCode }) => ({ phone, invite_code: inviteCode })) },
				GROUP_MEX_QUERY_IDS.STORE_INVITES_SMS,
				'xwa2_group_store_invites_sms'
			),

		groupLogServerSentInvite: (jid, inviteCode) =>
			mexQuery(
				{ group_jid: jid, invite_code: inviteCode },
				GROUP_MEX_QUERY_IDS.LOG_SERVER_SENT_INVITE,
				'xwa2_group_log_server_sent_invite'
			),

		queryOnlineStatus: jids => mexQuery({ jids }, GROUP_MEX_QUERY_IDS.QUERY_ONLINE_STATUS, 'xwa2_query_online_status'),

		queryOnlineStatusLastSeen: jids =>
			mexQuery({ jids }, GROUP_MEX_QUERY_IDS.QUERY_ONLINE_STATUS_LAST_SEEN, 'xwa2_query_online_status_last_seen'),

		GROUP_MEX_QUERY_IDS
	};
};

const extractGroupMetadata = result => {
	const group = WABinary.getBinaryNodeChild(result, 'group');
	const descChild = WABinary.getBinaryNodeChild(group, 'description');
	let desc;
	let descId;
	let descOwner;
	let descOwnerPn;
	let descOwnerUsername;
	let descTime;
	if (descChild) {
		desc = WABinary.getBinaryNodeChildString(descChild, 'body');
		descOwner = descChild.attrs.participant ? WABinary.jidNormalizedUser(descChild.attrs.participant) : undefined;
		descOwnerPn = descChild.attrs.participant_pn
			? WABinary.jidNormalizedUser(descChild.attrs.participant_pn)
			: undefined;
		descOwnerUsername = descChild.attrs.participant_username || undefined;
		descTime = +descChild.attrs.t;
		descId = descChild.attrs.id;
	}
	const groupId = group.attrs.id.includes('@') ? group.attrs.id : WABinary.jidEncode(group.attrs.id, 'g.us');
	const eph = WABinary.getBinaryNodeChild(group, 'ephemeral')?.attrs.expiration;
	const memberAddMode = WABinary.getBinaryNodeChildString(group, 'member_add_mode') === 'all_member_add';
	const linkedParentNode = WABinary.getBinaryNodeChild(group, 'linked_parent');
	const communityMemberAddGroupNode = WABinary.getBinaryNodeChild(group, 'allow_non_admin_sub_group_creation');
	const membershipApprovalNode = WABinary.getBinaryNodeChild(group, 'membership_approval_mode');
	const capiNode = WABinary.getBinaryNodeChild(group, 'capi');
	const appealStatusNode = WABinary.getBinaryNodeChild(group, 'appeal_status');
	const defaultSubGroupNode = WABinary.getBinaryNodeChild(group, 'default_sub_group');
	const generalChatNode = WABinary.getBinaryNodeChild(group, 'general_chat');
	const hiddenGroupNode = WABinary.getBinaryNodeChild(group, 'hidden_group');
	const metadata = {
		id: groupId,
		notify: group.attrs.notify,
		addressingMode:
			group.attrs.addressing_mode === 'lid' ? Types.WAMessageAddressingMode.LID : Types.WAMessageAddressingMode.PN,
		subject: group.attrs.subject,
		subjectOwner: group.attrs.s_o,
		subjectOwnerPn: group.attrs.s_o_pn,
		subjectOwnerUsername: group.attrs.s_o_username,
		subjectTime: +group.attrs.s_t,
		size: group.attrs.size ? +group.attrs.size : WABinary.getBinaryNodeChildren(group, 'participant').length,
		creation: +group.attrs.creation,
		owner: group.attrs.creator ? WABinary.jidNormalizedUser(group.attrs.creator) : undefined,
		ownerPn: group.attrs.creator_pn ? WABinary.jidNormalizedUser(group.attrs.creator_pn) : undefined,
		ownerUsername: group.attrs.creator_username || undefined,
		owner_country_code: group.attrs.creator_country_code,
		desc,
		descId,
		descOwner,
		descOwnerPn,
		descOwnerUsername,
		descTime,
		linkedParent: linkedParentNode?.attrs.jid || undefined,
		restrict: !!WABinary.getBinaryNodeChild(group, 'locked'),
		announce: !!WABinary.getBinaryNodeChild(group, 'announcement'),
		isCommunity: !!WABinary.getBinaryNodeChild(group, 'parent'),
		isCommunityAnnounce: !!WABinary.getBinaryNodeChild(group, 'default_sub_group'),
		joinApprovalMode: !!membershipApprovalNode,
		memberAddMode,
		memberShareHistoryMode:
			WABinary.getBinaryNodeChildString(group, 'member_share_group_history_mode') || undefined,
		memberLinkMode: WABinary.getBinaryNodeChildString(group, 'member_link_mode') || undefined,
		limitSharing: !!WABinary.getBinaryNodeChild(group, 'limit_sharing_enabled'),
		communityMemberAddGroupMode: communityMemberAddGroupNode?.attrs.state || undefined,
		capiCreatedGroup: !!capiNode || undefined,
		appealStatus: appealStatusNode?.attrs.type || undefined,
		isSubGroupHidden: group.attrs.sub_group_visibility === 'hidden' || undefined,
		membershipApprovalMode: group.attrs.membership_approval_mode || undefined,
		joinPermissions: group.attrs.join_permissions || undefined,
		isDefaultSubgroup: !!defaultSubGroupNode || undefined,
		isGeneralSubgroup: !!generalChatNode || undefined,
		isHiddenSubgroup: !!hiddenGroupNode || undefined,
		participants: WABinary.getBinaryNodeChildren(group, 'participant').map(({ attrs }) => {
			const groupHistorySent =
				attrs.group_history_sent === 'true' ? true : attrs.group_history_sent === 'false' ? false : undefined;

			return {
				id: attrs.jid,
				phoneNumber:
					WABinary.isLidUser(attrs.jid) && WABinary.isPnUser(attrs.phone_number)
						? attrs.phone_number
						: undefined,
				lid: WABinary.isPnUser(attrs.jid) && WABinary.isLidUser(attrs.lid) ? attrs.lid : undefined,
				username: attrs.participant_username || attrs.username || undefined,
				admin: attrs.type || null,
				memberLabel: attrs.label || undefined,
				memberLabelTimestamp: attrs.label_ts ? +attrs.label_ts : undefined,
				groupHistorySent,
				isBanned: attrs.error === '402' || attrs.ban === 'true' || undefined,
				uuid: attrs.uuid || attrs.participant_uuid || undefined
			};
		}),
		bannedParticipants: WABinary.getBinaryNodeChildren(group, 'participant')
			.filter(({ attrs }) => attrs.error === '402' || attrs.ban === 'true')
			.map(({ attrs }) => ({
				id: attrs.jid,
				phoneNumber: attrs.phone_number || undefined,
				lid: attrs.lid || undefined
			})),
		ephemeralDuration: eph ? +eph : undefined
	};
	return metadata;
};
