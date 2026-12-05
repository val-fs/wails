import * as Types from './types.js';
import * as Utils from './utils.js';
import * as WABinary from '../WABinary/index.js';
import * as groups from './groups.js';
export { makeAIGroupsSocket };

const makeAIGroupsSocket = config => {
	const sock = groups.makeGroupsSocket(config);
	const { ev, query } = sock;

	const aiGroupQuery = async (jid, type, content) =>
		query({
			tag: 'iq',
			attrs: {
				type,
				xmlns: 'w:g2',
				to: jid
			},
			content
		});

	const aiGroupMetadata = async jid => {
		const result = await aiGroupQuery(jid, 'get', [{ tag: 'query', attrs: { request: 'interactive' } }]);
		return (0, extractAIGroupMetadata)(result);
	};

	sock.ws.on('CB:notification,w:gp2', async node => {
		try {
			const { attrs, content } = node;
			if (!Array.isArray(content) || content.length === 0) return;

			const inner = content[0];
			const tag = inner.tag;
			const groupId =
				typeof attrs.from === 'string'
					? attrs.from
					: attrs.from?.$1?.user
						? WABinary.jidEncode(attrs.from.$1.user, 'g.us')
						: undefined;

			if (!groupId) return;

			if (tag === 'create') {

				try {
					const meta = await aiGroupMetadata(groupId);
					ev.emit('groups.upsert', [meta]);
				} catch {

					ev.emit('groups.upsert', [{ id: groupId }]);
				}
			} else if (tag === 'promote' || tag === 'demote' || tag === 'remove' || tag === 'add') {
				const participants = WABinary.getBinaryNodeChildren(inner, 'participant')
					.map(p => {
						const jid = p.attrs.jid;
						if (typeof jid === 'string') return jid;
						if (jid?.$1) {
							return WABinary.jidEncode(jid.$1.user, jid.$1.server || 's.whatsapp.net');
						}
						return undefined;
					})
					.filter(Boolean);

				ev.emit('group-participants.update', {
					id: groupId,
					participants,
					action: tag
				});
			} else if (tag === 'subject') {
				ev.emit('groups.update', [{ id: groupId, subject: inner.attrs?.subject }]);
			}

			await sock.sendMessageAck(node);
		} catch (error) {
			sock.onUnexpectedError(error, 'processing AI group notification');
		}
	});

	return {
		...sock,
		aiGroupMetadata,
		aiGroupCreate: async (subject, participants = [], options = {}) => {
			if (!Array.isArray(participants)) participants = [];
			const key = Utils.generateMessageIDV2();
			const {
				ephemeralExpiration = 86400,
				memberAddMode = 'all_member_add',
				memberShareGroupHistoryMode = 'all_member_share',
				memberLinkMode = 'all_member_link'
			} = options;
			const result = await aiGroupQuery('@g.us', 'set', [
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
			return (0, extractAIGroupMetadata)(result);
		},
		aiGroupAddBot: async (jid, botUser = '867051314767696') => {
			const result = await aiGroupQuery(jid, 'set', [
				{
					tag: 'add',
					attrs: {},
					content: [
						{
							tag: 'participant',
							attrs: { jid: `${botUser}@bot` }
						}
					]
				}
			]);
			const node = WABinary.getBinaryNodeChild(result, 'add');
			const participantsAffected = WABinary.getBinaryNodeChildren(node, 'participant');
			return participantsAffected.map(p => ({
				status: p.attrs.error || '200',
				jid: p.attrs.jid
			}));
		},
		aiGroupLeave: async id => {
			await aiGroupQuery('@g.us', 'set', [
				{
					tag: 'leave',
					attrs: {},
					content: [{ tag: 'group', attrs: { id } }]
				}
			]);
		},
		aiGroupParticipantsUpdate: async (jid, participants, action) => {
			const result = await aiGroupQuery(jid, 'set', [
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
			return participantsAffected.map(p => ({
				status: p.attrs.error || '200',
				jid: p.attrs.jid,
				content: p
			}));
		},
		aiGroupUpdateSubject: async (jid, subject) => {
			await aiGroupQuery(jid, 'set', [
				{
					tag: 'subject',
					attrs: {},
					content: Buffer.from(subject, 'utf-8')
				}
			]);
		},
		aiGroupInviteCode: async jid => {
			const result = await aiGroupQuery(jid, 'get', [{ tag: 'invite', attrs: {} }]);
			const inviteNode = WABinary.getBinaryNodeChild(result, 'invite');
			return inviteNode?.attrs.code;
		},
		aiGroupRevokeInvite: async jid => {
			const result = await aiGroupQuery(jid, 'set', [{ tag: 'invite', attrs: {} }]);
			const inviteNode = WABinary.getBinaryNodeChild(result, 'invite');
			return inviteNode?.attrs.code;
		},
		aiGroupAcceptInvite: async code => {
			const results = await aiGroupQuery('@g.us', 'set', [{ tag: 'invite', attrs: { code } }]);
			const result = WABinary.getBinaryNodeChild(results, 'group');
			return result?.attrs.jid;
		},
		aiGroupSettingUpdate: async (jid, setting) => {
			await aiGroupQuery(jid, 'set', [{ tag: setting, attrs: {} }]);
		},
		aiGroupToggleEphemeral: async (jid, ephemeralExpiration) => {
			const content = ephemeralExpiration
				? { tag: 'ephemeral', attrs: { expiration: ephemeralExpiration.toString() } }
				: { tag: 'not_ephemeral', attrs: {} };
			await aiGroupQuery(jid, 'set', [content]);
		}
	};
};

const extractAIGroupMetadata = result => {

	const createNode = WABinary.getBinaryNodeChild(result, 'create');
	const group =
		WABinary.getBinaryNodeChild(createNode || result, 'group') ||
		WABinary.getBinaryNodeChild(result, 'group');
	const descChild = WABinary.getBinaryNodeChild(group, 'description');
	let desc, descId, descOwner, descOwnerPn, descTime;
	if (descChild) {
		desc = WABinary.getBinaryNodeChildString(descChild, 'body');
		descOwner = descChild.attrs.participant ? WABinary.jidNormalizedUser(descChild.attrs.participant) : undefined;
		descOwnerPn = descChild.attrs.participant_pn
			? WABinary.jidNormalizedUser(descChild.attrs.participant_pn)
			: undefined;
		descTime = +descChild.attrs.t;
		descId = descChild.attrs.id;
	}
	const groupId = group.attrs.id.includes('@') ? group.attrs.id : WABinary.jidEncode(group.attrs.id, 'g.us');
	const eph = WABinary.getBinaryNodeChild(group, 'ephemeral')?.attrs.expiration;
	const metadata = {
		id: groupId,
		subject: group.attrs.subject,
		subjectTime: +group.attrs.s_t,
		creation: +group.attrs.creation,
		owner: group.attrs.creator ? WABinary.jidNormalizedUser(group.attrs.creator) : undefined,
		ownerPn: group.attrs.creator_pn ? WABinary.jidNormalizedUser(group.attrs.creator_pn) : undefined,
		owner_country_code: group.attrs.creator_country_code,
		size: group.attrs.size ? +group.attrs.size : WABinary.getBinaryNodeChildren(group, 'participant').length,
		desc,
		descId,
		descOwner,
		descOwnerPn,
		descTime,
		isAIGroup: true,
		addressingMode:
			group.attrs.addressing_mode === 'lid' ? Types.WAMessageAddressingMode.LID : Types.WAMessageAddressingMode.PN,
		participants: WABinary.getBinaryNodeChildren(group, 'participant').map(({ attrs }) => ({
			id: attrs.jid,
			phoneNumber:
				WABinary.isLidUser(attrs.jid) && WABinary.isPnUser(attrs.phone_number)
					? attrs.phone_number
					: undefined,
			lid: WABinary.isPnUser(attrs.jid) && WABinary.isLidUser(attrs.lid) ? attrs.lid : undefined,
			admin: attrs.type || null
		})),
		ephemeralDuration: eph ? +eph : undefined
	};
	return metadata;
};
