import * as WAProto from '../../WAProto/index.js';
import * as Defaults from '../Defaults/index.js';
import * as labelassociation from '../Types/LabelAssociation.js';
import * as Utils from '../Utils/index.js';
import * as WABinary from '../WABinary/index.js';
import * as makeOrderedDictionary from './make-ordered-dictionary.js';
import * as objectRepository from './object-repository.js';
import KeyedDB from '@adiwajshing/keyed-db';
import * as nodeFs from 'node:fs';
export { waChatKey, waMessageID, waLabelAssociationKey, makeInMemoryStore };

const waChatKey = pin => ({
	key: c =>
		(pin ? (c.pinned ? '1' : '0') : '') +
		(c.archived ? '0' : '1') +
		(c.conversationTimestamp ? c.conversationTimestamp.toString(16).padStart(8, '0') : '') +
		c.id,
	compare: (k1, k2) => k2.localeCompare(k1)
});

const waMessageID = m => m.key.id || '';

const waLabelAssociationKey = {
	key: la =>
		la.type === labelassociation.LabelAssociationType.Chat
			? la.chatId + la.labelId
			: la.chatId + la.messageId + la.labelId,
	compare: (k1, k2) => k2.localeCompare(k1)
};

const makeMessagesDictionary = () => makeOrderedDictionary.makeOrderedDictionary(waMessageID);

const makeInMemoryStore = config => {
	const socket = config.socket;
	const chatKey = config.chatKey || waChatKey(true);
	const labelAssociationKey = config.labelAssociationKey || waLabelAssociationKey;
	const logger =
		config.logger ||
		Defaults.DEFAULT_CONNECTION_CONFIG.logger.child({
			stream: 'in-mem-store'
		});
	const chats = new KeyedDB(chatKey, c => c.id);
	const messages = {};
	const maxMessagesPerChat = Number.isSafeInteger(config.maxMessagesPerChat) && config.maxMessagesPerChat > 0
		? config.maxMessagesPerChat
		: Infinity;
	const trimMessageList = list => {
		if (list.array.length <= maxMessagesPerChat) return;
		const retainedMessages = list.array.slice(-maxMessagesPerChat);
		list.fromJSON(retainedMessages);
	};
	const contacts = {};
	let contactUpdateQueue = Promise.resolve();
	const contactHashCache = new Map();
	let contactHashIndex = null;
	const groupMetadata = {};
	const presences = {};
	const state = { connection: 'close' };
	const labels = new objectRepository.ObjectRepository();
	const labelAssociations = new KeyedDB(labelAssociationKey, labelAssociationKey.key);
	const assertMessageList = jid => {
		if (!messages[jid]) {
			messages[jid] = makeMessagesDictionary();
		}
		return messages[jid];
	};
	const contactsUpsert = (newContacts, trackRemoved = false) => {
		const oldContacts = trackRemoved ? new Set(Object.keys(contacts)) : null;
		let hasNewContacts = false;
		for (const contact of newContacts) {
			oldContacts?.delete(contact.id);
			let existing = contacts[contact.id];
			if (!existing) {
				existing = contacts[contact.id] = {};
				hasNewContacts = true;
			}
			Object.assign(existing, contact);
		}
		if (hasNewContacts) contactHashIndex = null;
		return oldContacts;
	};
	const getContactHashIndex = async () => {
		if (contactHashIndex) return contactHashIndex;
		const index = new Map();
		for (const contactId of Object.keys(contacts)) {
			let hash = contactHashCache.get(contactId);
			if (!hash) {
				const { user } = WABinary.jidDecode(contactId);
				if (!user) continue;
				hash = (await Utils.md5(Buffer.from(user + 'WA_ADD_NOTIF', 'utf8'))).toString('base64').slice(0, 3);
				contactHashCache.set(contactId, hash);
			}
			let contactIds = index.get(hash);
			if (!contactIds) index.set(hash, (contactIds = []));
			contactIds.push(contactId);
		}
		contactHashIndex = index;
		return index;
	};
	const labelsUpsert = newLabels => {
		for (const label of newLabels) {
			labels.upsertById(label.id, label);
		}
	};

	const bind = ev => {
		ev.on('connection.update', update => {
			Object.assign(state, update);
		});
		ev.on(
			'messaging-history.set',
			({ chats: newChats, contacts: newContacts, messages: newMessages, statusV3Messages = [], isLatest, syncType }) => {
				if (syncType === WAProto.proto.HistorySync.HistorySyncType.ON_DEMAND) {

					return;
				}
				if (isLatest) {
					chats.clear();
					contactHashCache.clear();
					contactHashIndex = null;
					for (const id in messages) {
						delete messages[id];
					}
				}
				const chatsAdded = chats.insertIfAbsent(...newChats).length;
				logger.debug({ chatsAdded }, 'synced chats');
				const oldContacts = contactsUpsert(newContacts, isLatest);
				if (isLatest) {
					for (const jid of oldContacts) {
						delete contacts[jid];
					}
				}
				logger.debug({ deletedContacts: isLatest ? oldContacts.size : 0, newContacts }, 'synced contacts');
				const messagesByJid = new Map();
				for (const messageBatch of [newMessages, statusV3Messages]) {
					for (const msg of messageBatch) {
						const jid = WABinary.jidNormalizedUser(msg.key.remoteJid);
						let messagesForJid = messagesByJid.get(jid);
						if (!messagesForJid) messagesByJid.set(jid, (messagesForJid = []));
						messagesForJid.push(msg);
					}
				}
				for (const [jid, messagesForJid] of messagesByJid) {
					const list = assertMessageList(jid);
					list.upsertMany(messagesForJid, 'prepend');
					trimMessageList(list);
				}
				logger.debug({ messages: newMessages.length, statusV3Messages: statusV3Messages.length }, 'synced messages');
			}
		);
		ev.on('contacts.upsert', contacts => {
			contactsUpsert(contacts);
		});
		ev.on('contacts.update', updates => {
			contactUpdateQueue = contactUpdateQueue.then(async () => {
				for (const update of updates) {
					try {
						let contact = contacts[update.id];
						if (!contact) {
							const contactIds = (await getContactHashIndex()).get(update.id);
							if (contactIds?.length) contact = contacts[contactIds[0]];
						}
						if (!contact) {
							logger.debug({ update }, 'got update for non-existant contact');
							continue;
						}
						const { imgUrl, ...fields } = update;
						delete fields.id;
						Object.assign(contact, Utils.trimUndefined(fields));
						if (imgUrl === 'changed') {
							contact.imgUrl = socket ? await socket.profilePictureUrl(contact.id) : undefined;
						} else if (imgUrl === 'removed') {
							delete contact.imgUrl;
						}
					} catch (error) {
						logger.error({ error, update }, 'failed to process contact update');
					}
				}
			}).catch(error => logger.error({ error }, 'failed to process contact updates'));
		});
		ev.on('chats.upsert', newChats => {
			chats.upsert(...newChats);
		});
		ev.on('chats.update', updates => {
			for (let update of updates) {
				const result = chats.update(update.id, chat => {
					if (update.unreadCount > 0) {
						update = { ...update };
						update.unreadCount = (chat.unreadCount || 0) + update.unreadCount;
					}
					Object.assign(chat, update);
				});
				if (!result) {
					logger.debug({ update }, 'got update for non-existant chat');
				}
			}
		});
		ev.on('labels.edit', label => {
			if (label.deleted) {
				return labels.deleteById(label.id);
			}

			if (labels.count() < 20) {
				return labels.upsertById(label.id, label);
			}
			logger.error('Labels count exceed');
		});
		ev.on('labels.association', ({ type, association }) => {
			switch (type) {
				case 'add':
					labelAssociations.upsert(association);
					break;
				case 'remove':
					labelAssociations.delete(association);
					break;
				default:
					logger.error({ type }, 'unknown label association operation type');
			}
		});
		ev.on('presence.update', ({ id, presences: update }) => {
			presences[id] = presences[id] || {};
			Object.assign(presences[id], update);
		});
		ev.on('chats.delete', deletions => {
			for (const item of deletions) {
				if (chats.get(item)) {
					chats.deleteById(item);
				}
			}
		});
		ev.on('messages.upsert', ({ messages: newMessages, type }) => {
			switch (type) {
				case 'append':
				case 'notify':
					const touchedLists = new Set();
					for (const incomingMessage of newMessages) {
						const jid = WABinary.jidNormalizedUser(incomingMessage.key.remoteJid);
						const list = assertMessageList(jid);
						const existingMessage = list.get(incomingMessage.key.id);
						let msg = incomingMessage;
						if (existingMessage) {
							msg = { ...existingMessage, ...incomingMessage, key: { ...existingMessage.key, ...incomingMessage.key } };
							if (existingMessage.messageStubType === WAProto.proto.WebMessageInfo.StubType.REVOKE) {
								msg.message = null;
								msg.messageStubType = existingMessage.messageStubType;
								if (existingMessage.messageStubParameters) msg.messageStubParameters = existingMessage.messageStubParameters;
							} else if (existingMessage.message?.editedMessage && !incomingMessage.message?.editedMessage) {
								msg.message = existingMessage.message;
							}
							if (
								typeof existingMessage.status === 'number' &&
								(typeof msg.status !== 'number' || existingMessage.status > msg.status)
							) {
								msg.status = existingMessage.status;
							}
							if (existingMessage.userReceipt?.length || msg.userReceipt?.length) {
								msg.userReceipt = [...(msg.userReceipt || [])];
								for (const receipt of existingMessage.userReceipt || []) {
									Utils.updateMessageWithReceipt(msg, receipt);
								}
							}
							if (existingMessage.reactions?.length || msg.reactions?.length) {
								const reactionState = { reactions: [] };
								for (const reaction of existingMessage.reactions || []) {
									Utils.updateMessageWithReaction(reactionState, reaction);
								}
								for (const reaction of msg.reactions || []) {
									Utils.updateMessageWithReaction(reactionState, reaction);
								}
								msg.reactions = reactionState.reactions;
							}
						}
						list.upsert(msg, 'append');
						touchedLists.add(list);
						if (type === 'notify' && !chats.get(jid)) {
							ev.emit('chats.upsert', [
								{
									id: jid,
									conversationTimestamp: Utils.toNumber(msg.messageTimestamp),
									unreadCount: 1
								}
							]);
						}
					}
					for (const list of touchedLists) trimMessageList(list);
					break;
			}
		});
		ev.on('messages.update', updates => {
			for (const { update, key } of updates) {
				const list = assertMessageList(WABinary.jidNormalizedUser(key.remoteJid));
				const normalizedUpdate = { ...update };
				if (typeof normalizedUpdate.status === 'number') {
					const listStatus = list.get(key.id)?.status;
					if (typeof listStatus === 'number' && normalizedUpdate.status <= listStatus) {
						logger.debug({ update: normalizedUpdate, storedStatus: listStatus }, 'status stored newer then update');
						delete normalizedUpdate.status;
					}
				}
				const result = list.updateAssign(key.id, normalizedUpdate);
				if (!result) {
					logger.debug({ update: normalizedUpdate }, 'got update for non-existent message');
				}
			}
		});
		ev.on('messages.delete', item => {
			if ('all' in item) {
				const jid = WABinary.jidNormalizedUser(item.jid);
				messages[jid]?.clear();
			} else {
				const keysByJid = new Map();
				for (const key of item.keys || []) {
					const jid = WABinary.jidNormalizedUser(key.remoteJid);
					if (!keysByJid.has(jid)) keysByJid.set(jid, new Set());
					keysByJid.get(jid).add(key.id);
				}
				for (const [jid, idSet] of keysByJid) {
					const list = messages[jid];
					list?.filter(message => !idSet.has(message.key.id));
				}
			}
		});
		ev.on('groups.update', updates => {
			for (const update of updates) {
				const id = update.id;
				if (groupMetadata[id]) {
					Object.assign(groupMetadata[id], update);
				} else {
					logger.debug({ update }, 'got update for non-existant group metadata');
				}
			}
		});
		ev.on('group-participants.update', ({ id, participants, action }) => {
			const metadata = groupMetadata[id];
			if (metadata) {
				switch (action) {
					case 'add':
						metadata.participants.push(
							...participants.map(id => ({
								id,
								isAdmin: false,
								isSuperAdmin: false
							}))
						);
						break;
					case 'demote':
					case 'promote': {
						const participantSet = new Set(participants);
						for (const participant of metadata.participants) {
							if (participantSet.has(participant.id)) {
								participant.isAdmin = action === 'promote';
							}
						}
						break;
					}
					case 'remove': {
						const participantSet = new Set(participants);
						metadata.participants = metadata.participants.filter(p => !participantSet.has(p.id));
						break;
					}
				}
			}
		});
		ev.on('message-receipt.update', updates => {
			for (const { key, receipt } of updates) {
				const obj = messages[WABinary.jidNormalizedUser(key.remoteJid)];
				const msg = obj?.get(key.id);
				if (msg) {
					Utils.updateMessageWithReceipt(msg, receipt);
				}
			}
		});
		ev.on('messages.reaction', reactions => {
			for (const { key, reaction } of reactions) {
				const obj = messages[WABinary.jidNormalizedUser(key.remoteJid)];
				const msg = obj?.get(key.id);
				if (msg) {
					Utils.updateMessageWithReaction(msg, reaction);
				}
			}
		});
		ev.on('settings.update', ({ setting, value }) => {
			state.settings = state.settings || {};
			state.settings[setting] = value;
		});
		ev.on('labels.reorder', ({ labelIds }) => {
			let order = 0;
			for (const id of labelIds) {
				const label = labels.findById(id);
				if (label) {
					labels.upsertById(id, { ...label, order: order++ });
				}
				order++;
			}
		});
		ev.on('call.scheduled', ({ messageKey, scheduledCall, chatId }) => {
			state.scheduledCalls = state.scheduledCalls || {};
			state.scheduledCalls[messageKey.id] = { key: messageKey, scheduledCall, chatId };
		});
		ev.on('call.schedule-cancelled', ({ editedCallKey }) => {
			if (state.scheduledCalls?.[editedCallKey?.id]) {
				delete state.scheduledCalls[editedCallKey.id];
			}
		});
		ev.on('payment.split', ({ messageKey, splitPayment }) => {
			const list = assertMessageList(WABinary.jidNormalizedUser(messageKey.remoteJid));
			const msg = list?.get(messageKey.id);
			if (msg) {
				msg.splitPayment = splitPayment;
			}
		});
		ev.on('message.comment', ({ targetKey }) => {
			const list = assertMessageList(WABinary.jidNormalizedUser(targetKey.remoteJid));
			const msg = list?.get(targetKey.id);
			if (msg) {
				msg.commentCount = (msg.commentCount || 0) + 1;
			}
		});
		ev.on('poll.add-option', ({ pollKey, addedOption }) => {
			const list = assertMessageList(WABinary.jidNormalizedUser(pollKey.remoteJid));
			const msg = list?.get(pollKey.id);
			if (msg?.message) {
				const poll =
					msg.message.pollCreationMessage ||
					msg.message.pollCreationMessageV3 ||
					msg.message.pollCreationMessageV5 ||
					msg.message.pollCreationMessageV6;
				if (poll && addedOption) {
					poll.options = [...(poll.options || []), addedOption];
				}
			}
		});
		ev.on('chats.lock', ({ id, locked }) => {
			const result = chats.update(id, chat => {
				chat.locked = locked;
			});
			if (!result) logger.debug({ id }, 'got chats.lock for non-existent chat');
		});
		ev.on('messaging-history.status', ({ syncType, status }) => {
			state.historySyncStatus = state.historySyncStatus || {};
			state.historySyncStatus[syncType] = status;
		});
	};
	const toJSON = () => ({
		chats,
		contacts,
		messages,
		labels,
		labelAssociations
	});
	const fromJSON = json => {
		chats.upsert(...json.chats);
		labelAssociations.upsert(...(json.labelAssociations || []));
		contactsUpsert(Object.values(json.contacts));
		labelsUpsert(Object.values(json.labels || {}));
		for (const jid in json.messages) {
			const list = assertMessageList(jid);
			for (const msg of json.messages[jid]) {
				list.upsert(WAProto.proto.WebMessageInfo.fromObject(msg), 'append');
			}
			trimMessageList(list);
		}
	};
	return {
		chats,
		contacts,
		messages,
		groupMetadata,
		state,
		presences,
		labels,
		labelAssociations,
		bind,

		loadMessages: async (jid, count, cursor) => {
			const list = assertMessageList(jid);
			const mode = !cursor || 'before' in cursor ? 'before' : 'after';
			const cursorKey = !!cursor ? ('before' in cursor ? cursor.before : cursor.after) : undefined;
			const cursorValue = cursorKey ? list.get(cursorKey.id) : undefined;
			let messages;
			if (list && mode === 'before' && (!cursorKey || cursorValue)) {
				if (cursorValue) {
					const msgIdx = list.array.findIndex(m => m.key.id === cursorKey?.id);
					messages = list.array.slice(0, msgIdx);
				} else {
					messages = list.array;
				}
				const diff = count - messages.length;
				if (diff < 0) {
					messages = messages.slice(-count);
				}
			} else {
				messages = [];
			}
			return messages;
		},

		getLabels: () => {
			return labels;
		},

		getChatLabels: chatId => {
			return labelAssociations.filter(la => la.chatId === chatId).all();
		},

		getMessageLabels: messageId => {
			const associations = labelAssociations.filter(la => la.messageId === messageId).all();
			return associations.map(({ labelId }) => labelId);
		},
		loadMessage: async (jid, id) => messages[jid]?.get(id),
		mostRecentMessage: async jid => {
			const message = messages[jid]?.array.slice(-1)[0];
			return message;
		},
		fetchImageUrl: async (jid, suki) => {
			const contact = contacts[jid];
			if (!contact) {
				return suki?.profilePictureUrl(jid);
			}
			if (contact.imgUrl === undefined) {
				contact.imgUrl = await suki?.profilePictureUrl(jid);
			}
			return contact.imgUrl;
		},
		fetchGroupMetadata: async (jid, suki) => {
			if (!groupMetadata[jid]) {
				const metadata = await suki?.groupMetadata(jid);
				if (metadata) {
					groupMetadata[jid] = metadata;
				}
			}
			return groupMetadata[jid];
		},

		fetchMessageReceipts: async ({ remoteJid, id }) => {
			const list = messages[remoteJid];
			const msg = list?.get(id);
			return msg?.userReceipt;
		},
		toJSON,
		fromJSON,
		writeToFile: path => {

			const { writeFileSync } = nodeFs;
			writeFileSync(path, JSON.stringify(toJSON()));
		},
		readFromFile: path => {

			const { readFileSync, existsSync } = nodeFs;
			if (existsSync(path)) {
				logger.debug({ path }, 'reading from file');
				const jsonStr = readFileSync(path, { encoding: 'utf-8' });
				const json = JSON.parse(jsonStr);
				fromJSON(json);
			}
		}
	};
};
