import { EventEmitter } from 'node:events';
import * as Types from '../Types/index.js';
import * as generics from './generics.js';
import { isRealMessage, shouldIncrementChatUnread } from './process-message.js';
import { updateMessageWithReaction, updateMessageWithReceipt } from './message-inspect.js';
export { makeEventBuffer };

const BUFFERABLE_EVENT = [
	'messaging-history.set',
	'chats.upsert',
	'chats.update',
	'chats.delete',
	'contacts.upsert',
	'contacts.update',
	'messages.upsert',
	'messages.update',
	'messages.delete',
	'messages.reaction',
	'message-receipt.update',
	'groups.update'
];
const BUFFERABLE_EVENT_SET = new Set(BUFFERABLE_EVENT);

const makeEventBuffer = logger => {
	const ev = new EventEmitter();
	const historyCache = new Set();
	let data = makeBufferData();
	let isBuffering = false;
	let manualBuffer = false;
	let activeBufferedFunctions = 0;
	let bufferTimeout = null;
	let flushPendingTimeout = null;
	let flushRequested = false;
	let bufferedMessageUpsertType = null;
	const BUFFER_TIMEOUT_MS = 30000;

	const clearBufferTimeout = () => {
		if (bufferTimeout) {
			clearTimeout(bufferTimeout);
			bufferTimeout = null;
		}
	};
	const clearFlushPendingTimeout = () => {
		if (flushPendingTimeout) {
			clearTimeout(flushPendingTimeout);
			flushPendingTimeout = null;
		}
	};
	const startBuffering = () => {
		if (!isBuffering) {
			isBuffering = true;
			logger.debug('Event buffer activated');
		}
		clearBufferTimeout();
		bufferTimeout = setTimeout(() => {
			if (!isBuffering) return;
			logger.warn('Buffer timeout reached, auto-flushing');
			manualBuffer = false;
			flushRequested = true;
			if (activeBufferedFunctions === 0) flushNow();
		}, BUFFER_TIMEOUT_MS);
	};
	const flushNow = () => {
		if (!isBuffering || activeBufferedFunctions > 0 || manualBuffer) return false;
		isBuffering = false;
		flushRequested = false;
		clearBufferTimeout();
		clearFlushPendingTimeout();
		const currentData = data;
		const newData = makeBufferData();
		newData.conditionalChatUpdates = currentData.conditionalChatUpdates;
		data = newData;
		bufferedMessageUpsertType = null;
		const conditionalChatUpdatesLeft = newData.conditionalChatUpdates.length;
		const consolidatedData = consolidateEvents(currentData);
		if (Object.keys(consolidatedData).length) {
			ev.emit('event', consolidatedData);
		}
		logger.trace({ conditionalChatUpdatesLeft }, 'released buffered events');
		return true;
	};
	const scheduleFlush = () => {
		if (!isBuffering || manualBuffer || activeBufferedFunctions > 0 || flushPendingTimeout) return;
		flushPendingTimeout = setTimeout(() => {
			flushPendingTimeout = null;
			if (activeBufferedFunctions === 0 && !manualBuffer) flushNow();
		}, 100);
	};
	const applyPendingConditionalChatUpdates = chat => {
		if (!chat?.id || !data.conditionalChatUpdates.length) return;
		const previousUpsert = data.chatUpserts[chat.id];
		data.chatUpserts[chat.id] = chat;
		const pending = [];
		for (const update of data.conditionalChatUpdates) {
			if (update.id !== chat.id) {
				pending.push(update);
				continue;
			}
			const conditionMatches = update.conditional ? update.conditional(data) : true;
			if (conditionMatches === undefined) {
				pending.push(update);
			} else if (conditionMatches) {
				const appliedUpdate = { ...update };
				delete appliedUpdate.conditional;
				concatChats(chat, appliedUpdate);
			}
		}
		data.conditionalChatUpdates = pending;
		if (previousUpsert) data.chatUpserts[chat.id] = previousUpsert;
		else delete data.chatUpserts[chat.id];
	};
	const purgeMessageData = jid => {
		const matchesJid = key => key?.remoteJid === jid;
		for (const key in data.historySets.messages) {
			if (!Object.prototype.hasOwnProperty.call(data.historySets.messages, key)) continue;
			if (matchesJid(data.historySets.messages[key].key)) delete data.historySets.messages[key];
		}
		for (const key in data.historySets.statusV3Messages) {
			if (!Object.prototype.hasOwnProperty.call(data.historySets.statusV3Messages, key)) continue;
			if (matchesJid(data.historySets.statusV3Messages[key].key)) delete data.historySets.statusV3Messages[key];
		}
		for (const key in data.messageUpserts) {
			if (!Object.prototype.hasOwnProperty.call(data.messageUpserts, key)) continue;
			if (matchesJid(data.messageUpserts[key].message.key)) delete data.messageUpserts[key];
		}
		for (const key in data.messageUpdates) {
			if (!Object.prototype.hasOwnProperty.call(data.messageUpdates, key)) continue;
			if (matchesJid(data.messageUpdates[key].key)) delete data.messageUpdates[key];
		}
		for (const key in data.messageDeletes) {
			if (!Object.prototype.hasOwnProperty.call(data.messageDeletes, key)) continue;
			if (matchesJid(data.messageDeletes[key])) delete data.messageDeletes[key];
		}
		for (const key in data.messageReactions) {
			if (!Object.prototype.hasOwnProperty.call(data.messageReactions, key)) continue;
			if (matchesJid(data.messageReactions[key].key)) delete data.messageReactions[key];
		}
		for (const key in data.messageReceipts) {
			if (!Object.prototype.hasOwnProperty.call(data.messageReceipts, key)) continue;
			if (matchesJid(data.messageReceipts[key].key)) delete data.messageReceipts[key];
		}
		for (const key of historyCache) {
			if (key.startsWith(`${jid},`) || key.startsWith(`status:${jid},`)) historyCache.delete(key);
		}
	};

	ev.on('event', map => {
		for (const event in map) {
			ev.emit(event, map[event]);
		}
	});

	return {
		process(handler) {
			let active = true;
			let processing = false;
			let paused = false;
			let pending = [];
			let pendingHead = 0;
			const start = async () => {
				if (!active || processing || paused) return;
				processing = true;
				try {
					while (active && !paused && pendingHead < pending.length) {
						try {
							await handler(pending[pendingHead]);
							pending[pendingHead] = undefined;
							pendingHead++;
							if (pendingHead === pending.length) {
								pending = [];
								pendingHead = 0;
							} else if (pendingHead >= 1024 && pendingHead * 2 >= pending.length) {
								pending = pending.slice(pendingHead);
								pendingHead = 0;
							}
						} catch (error) {
							paused = true;
							logger.error({ error }, 'event buffer processor failed');
						}
					}
				} finally {
					processing = false;
				}
			};
			const listener = map => {
				pending.push(map);
				if (paused) paused = false;
				void start();
			};
			ev.on('event', listener);
			const unsubscribe = () => {
				active = false;
				ev.off('event', listener);
			};
			unsubscribe.resume = () => {
				if (active) {
					paused = false;
					void start();
				}
			};
			return unsubscribe;
		},
		emit(event, evData) {
			if (event === 'messages.upsert') {
				const { type, messages } = evData;
				if (bufferedMessageUpsertType !== null && bufferedMessageUpsertType !== type) {
					const existingUpserts = Object.values(data.messageUpserts);
					logger.debug({ bufferedType: bufferedMessageUpsertType, newType: type }, 'messages.upsert type mismatch, emitting buffered messages');
					data.messageUpserts = {};
					bufferedMessageUpsertType = null;
					if (existingUpserts.length) {
						ev.emit('event', {
							'messages.upsert': {
								messages: existingUpserts.map(item => item.message),
								type: existingUpserts[0].type
							}
						});
					}
				}
				if (messages?.length && bufferedMessageUpsertType === null && isBuffering) {
					bufferedMessageUpsertType = type;
				}
			}
			if (isBuffering && event === 'messages.delete' && evData && 'all' in evData) {
				purgeMessageData(evData.jid);
				return ev.emit('event', { [event]: evData });
			}
			if (isBuffering && BUFFERABLE_EVENT_SET.has(event)) {
				append(data, historyCache, event, evData, logger);
				return true;
			}
			if (!isBuffering && event === 'chats.upsert') {
				for (const chat of evData) applyPendingConditionalChatUpdates(chat);
			}
			if (!isBuffering && event === 'messaging-history.set') {
				for (const chat of evData.chats || []) applyPendingConditionalChatUpdates(chat);
			}
			if (!isBuffering && event === 'chats.delete') {
				const deleted = new Set(evData);
				data.conditionalChatUpdates = data.conditionalChatUpdates.filter(update => !deleted.has(update.id));
			}
			if (!isBuffering && event === 'chats.update' && Array.isArray(evData)) {
				const pending = evData.filter(update => typeof update.conditional === 'function');
				if (pending.length) {
					data.conditionalChatUpdates.push(...pending);
					const immediate = evData.filter(update => typeof update.conditional !== 'function');
					if (!immediate.length) return true;
					ev.emit('event', { [event]: immediate });
					return true;
				}
			}
			return ev.emit('event', { [event]: evData });
		},
		isBuffering() {
			return isBuffering;
		},
		buffer() {
			manualBuffer = true;
			clearFlushPendingTimeout();
			startBuffering();
		},
		flush() {
			manualBuffer = false;
			if (!isBuffering) return false;
			flushRequested = true;
			if (activeBufferedFunctions > 0) return false;
			return flushNow();
		},
		createBufferedFunction(work) {
			return async (...args) => {
				activeBufferedFunctions++;
				clearFlushPendingTimeout();
				startBuffering();
				try {
					return await work(...args);
				} finally {
					activeBufferedFunctions = Math.max(0, activeBufferedFunctions - 1);
					if (activeBufferedFunctions === 0) {
						if (flushRequested && !manualBuffer) flushNow();
						else scheduleFlush();
					}
				}
			};
		},
		on: (...args) => ev.on(...args),
		off: (...args) => ev.off(...args),
		once: (...args) => ev.once(...args),
		removeAllListeners: (...args) => ev.removeAllListeners(...args)
	};
};
const MAX_HISTORY_CACHE_SIZE = 10000;

function rememberHistoryKey(historyCache, key) {
	if (historyCache.has(key)) return;

	if (historyCache.size >= MAX_HISTORY_CACHE_SIZE) {
		const oldestKey = historyCache.values().next().value;
		if (oldestKey !== undefined) {
			historyCache.delete(oldestKey);
		}
	}

	historyCache.add(key);
}

const makeBufferData = () => {
	return {
		historySets: {
			chats: {},
			messages: {},
			statusV3Messages: {},
			pastParticipants: new Map(),
			contacts: {},
			isLatest: false,
			empty: true
		},
		chatUpserts: {},
		chatUpdates: {},
		conditionalChatUpdates: [],
		chatDeletes: new Set(),
		contactUpserts: {},
		contactUpdates: {},
		messageUpserts: {},
		messageUpdates: {},
		messageReactions: {},
		messageDeletes: {},
		messageReceipts: {},
		groupUpdates: {}
	};
};
function append(
	data,
	historyCache,
	event,

	eventData,
	logger
) {
	switch (event) {
		case 'messaging-history.set':
			for (const chat of eventData.chats) {
				const id = chat.id || '';
				const existingChat = data.historySets.chats[id];
				if (existingChat) {
					existingChat.endOfHistoryTransferType = chat.endOfHistoryTransferType;
				}
				if (!existingChat && !historyCache.has(id)) {
					data.historySets.chats[id] = chat;
					rememberHistoryKey(historyCache, id);
					absorbingChatUpdate(chat);
				}
			}
			for (const contact of eventData.contacts) {
				const existingContact = data.historySets.contacts[contact.id];
				if (existingContact) {
					Object.assign(existingContact, generics.trimUndefined(contact));
				} else {
					const historyContactId = `c:${contact.id}`;
					const hasAnyName = contact.notify || contact.name || contact.verifiedName;
					if (!historyCache.has(historyContactId) || hasAnyName) {
						data.historySets.contacts[contact.id] = contact;
						rememberHistoryKey(historyCache, historyContactId);
					}
				}
			}
			for (const message of eventData.messages || []) {
				const key = stringifyMessageKey(message.key);
				const existingMsg = data.historySets.messages[key];
				if (!existingMsg && !historyCache.has(key)) {
					data.historySets.messages[key] = message;
					rememberHistoryKey(historyCache, key);
				}
			}
			for (const message of eventData.statusV3Messages || []) {
				const key = `status:${stringifyMessageKey(message.key)}`;
				if (!data.historySets.statusV3Messages[key] && !historyCache.has(key)) {
					data.historySets.statusV3Messages[key] = message;
					rememberHistoryKey(historyCache, key);
				}
			}
			for (const entry of eventData.pastParticipants || []) {
				if (!entry?.groupJid) continue;
				let existing = data.historySets.pastParticipants.get(entry.groupJid);
				if (!existing) {
					existing = { groupJid: entry.groupJid, pastParticipants: [], signatures: new Set() };
					data.historySets.pastParticipants.set(entry.groupJid, existing);
				}
				for (const participant of entry.pastParticipants || []) {
					if (!participant?.userJid) continue;
					const signature = `${participant.userJid}:${participant.leaveTs?.toString?.() ?? participant.leaveTs ?? ''}:${participant.leaveReason ?? ''}`;
					if (existing.signatures.has(signature)) continue;
					existing.signatures.add(signature);
					existing.pastParticipants.push(participant);
				}
			}
			data.historySets.empty = false;
			data.historySets.syncType = eventData.syncType;
			data.historySets.progress = eventData.progress;
			data.historySets.peerDataRequestSessionId = eventData.peerDataRequestSessionId;
			data.historySets.isLatest = eventData.isLatest || data.historySets.isLatest;
			break;
		case 'chats.upsert':
			for (const chat of eventData) {
				const id = chat.id || '';
				let upsert = data.chatUpserts[id];
				if (id && !upsert) {
					upsert = data.historySets.chats[id];
					if (upsert) {
						logger.debug({ chatId: id }, 'absorbed chat upsert in chat set');
					}
				}
				if (upsert) {
					upsert = concatChats(upsert, chat);
				} else {
					upsert = chat;
					data.chatUpserts[id] = upsert;
				}
				absorbingChatUpdate(upsert);
				if (data.chatDeletes.has(id)) {
					data.chatDeletes.delete(id);
				}
			}
			break;
		case 'chats.update':
			for (const update of eventData) {
				const chatId = update.id;
				const conditionMatches = update.conditional ? update.conditional(data) : true;
				if (conditionMatches === undefined) {
					data.conditionalChatUpdates.push(update);
				} else if (conditionMatches) {
					const appliedUpdate = { ...update };
					delete appliedUpdate.conditional;
					const upsert = data.historySets.chats[chatId] || data.chatUpserts[chatId];
					if (upsert) {
						concatChats(upsert, appliedUpdate);
					} else {
						const chatUpdate = data.chatUpdates[chatId] || { id: chatId };
						data.chatUpdates[chatId] = concatChats(chatUpdate, appliedUpdate);
					}
				}
				if (data.chatDeletes.has(chatId)) data.chatDeletes.delete(chatId);
			}
			break;
		case 'chats.delete':
			for (const chatId of eventData) {
				if (!data.chatDeletes.has(chatId)) {
					data.chatDeletes.add(chatId);
				}

				if (data.chatUpdates[chatId]) delete data.chatUpdates[chatId];
				data.conditionalChatUpdates = data.conditionalChatUpdates.filter(update => update.id !== chatId);
				if (data.chatUpserts[chatId]) {
					delete data.chatUpserts[chatId];
				}
				if (data.historySets.chats[chatId]) {
					delete data.historySets.chats[chatId];
				}
			}
			break;
		case 'contacts.upsert':
			for (const contact of eventData) {
				let upsert = data.contactUpserts[contact.id];
				if (!upsert) {
					upsert = data.historySets.contacts[contact.id];
					if (upsert) {
						logger.debug({ contactId: contact.id }, 'absorbed contact upsert in contact set');
					}
				}
				if (upsert) {
					upsert = Object.assign(upsert, generics.trimUndefined(contact));
				} else {
					upsert = contact;
					data.contactUpserts[contact.id] = upsert;
				}
				if (data.contactUpdates[contact.id]) {
					upsert = Object.assign(data.contactUpdates[contact.id], generics.trimUndefined(contact));
					delete data.contactUpdates[contact.id];
				}
			}
			break;
		case 'contacts.update':
			const contactUpdates = eventData;
			for (const update of contactUpdates) {
				const id = update.id;

				const upsert = data.historySets.contacts[id] || data.contactUpserts[id];
				if (upsert) {
					Object.assign(upsert, update);
				} else {

					const contactUpdate = data.contactUpdates[id] || {};
					data.contactUpdates[id] = Object.assign(contactUpdate, update);
				}
			}
			break;
		case 'messages.upsert':
			const { messages, type } = eventData;
			for (const message of messages) {
				const key = stringifyMessageKey(message.key);
				delete data.messageDeletes[key];
				let existing = data.messageUpserts[key]?.message;
				if (!existing) {
					existing = data.historySets.messages[key];
					if (existing) {
						logger.debug({ messageId: key }, 'absorbed message upsert in message set');
					}
				}
				if (existing) {
					message.messageTimestamp = existing.messageTimestamp;
				}
				if (data.messageUpdates[key]) {
					logger.debug('absorbed prior message update in message upsert');
					Object.assign(message, data.messageUpdates[key].update);
					delete data.messageUpdates[key];
				}
				if (data.historySets.messages[key]) {
					data.historySets.messages[key] = message;
				} else {
					data.messageUpserts[key] = {
						message,
						type: type === 'notify' || data.messageUpserts[key]?.type === 'notify' ? 'notify' : type
					};
				}
			}
			break;
		case 'messages.update':
			const msgUpdates = eventData;
			for (const { key, update } of msgUpdates) {
				const keyStr = stringifyMessageKey(key);
				const existing = data.historySets.messages[keyStr] || data.messageUpserts[keyStr]?.message;
				if (existing) {
					Object.assign(existing, update);

					if (update.status === Types.WAMessageStatus.READ && !key.fromMe) {
						decrementChatReadCounterIfMsgDidUnread(existing);
					}
				} else {
					const msgUpdate = data.messageUpdates[keyStr] || { key, update: {} };
					Object.assign(msgUpdate.update, update);
					data.messageUpdates[keyStr] = msgUpdate;
				}
			}
			break;
		case 'messages.delete':
			const deleteData = eventData;
			if ('keys' in deleteData) {
				const { keys } = deleteData;
				for (const key of keys) {
					const keyStr = stringifyMessageKey(key);
					data.messageDeletes[keyStr] = key;
					delete data.historySets.messages[keyStr];
					if (data.messageUpserts[keyStr]) {
						delete data.messageUpserts[keyStr];
					}
					if (data.messageUpdates[keyStr]) delete data.messageUpdates[keyStr];
					delete data.messageReactions[keyStr];
					delete data.messageReceipts[keyStr];
					historyCache.delete(keyStr);
				}
			}
			break;
		case 'messages.reaction':
			const reactions = eventData;
			for (const { key, reaction } of reactions) {
				const keyStr = stringifyMessageKey(key);
				const existing = data.messageUpserts[keyStr];
				if (existing) {
					updateMessageWithReaction(existing.message, reaction);
				} else {
					data.messageReactions[keyStr] = data.messageReactions[keyStr] || { key, reactions: [] };
					updateMessageWithReaction(data.messageReactions[keyStr], reaction);
				}
			}
			break;
		case 'message-receipt.update':
			const receipts = eventData;
			for (const { key, receipt } of receipts) {
				const keyStr = stringifyMessageKey(key);
				const existing = data.messageUpserts[keyStr];
				if (existing) {
					updateMessageWithReceipt(existing.message, receipt);
				} else {
					data.messageReceipts[keyStr] = data.messageReceipts[keyStr] || { key, userReceipt: [] };
					updateMessageWithReceipt(data.messageReceipts[keyStr], receipt);
				}
			}
			break;
		case 'groups.update':
			const groupUpdates = eventData;
			for (const update of groupUpdates) {
				const id = update.id;
				const groupUpdate = data.groupUpdates[id] || { id };
				data.groupUpdates[id] = Object.assign(groupUpdate, update);
			}
			break;
		default:
			throw new Error(`"${event}" cannot be buffered`);
	}
	function absorbingChatUpdate(existing) {
		const chatId = existing.id || '';
		const update = data.chatUpdates[chatId];
		if (update) {
			concatChats(existing, update);
			delete data.chatUpdates[chatId];
		}
		const pending = [];
		for (const conditionalUpdate of data.conditionalChatUpdates) {
			if (conditionalUpdate.id !== chatId) {
				pending.push(conditionalUpdate);
				continue;
			}
			const conditionMatches = conditionalUpdate.conditional ? conditionalUpdate.conditional(data) : true;
			if (conditionMatches === undefined) {
				pending.push(conditionalUpdate);
			} else if (conditionMatches) {
				const appliedUpdate = { ...conditionalUpdate };
				delete appliedUpdate.conditional;
				concatChats(existing, appliedUpdate);
			} else {
				logger.debug({ chatId }, 'chat update condition failed, removing');
			}
		}
		data.conditionalChatUpdates = pending;
	}
	function decrementChatReadCounterIfMsgDidUnread(message) {

		const chatId = message.key.remoteJid;
		const chat = data.chatUpdates[chatId] || data.chatUpserts[chatId];
		if (
			isRealMessage(message) &&
			shouldIncrementChatUnread(message) &&
			typeof chat?.unreadCount === 'number' &&
			chat.unreadCount > 0
		) {
			logger.debug({ chatId: chat.id }, 'decrementing chat counter');
			chat.unreadCount -= 1;
			if (chat.unreadCount === 0) {
				delete chat.unreadCount;
			}
		}
	}
}
function consolidateEvents(data) {
	const map = {};
	if (!data.historySets.empty) {
		map['messaging-history.set'] = {
			chats: Object.values(data.historySets.chats),
			messages: Object.values(data.historySets.messages),
			statusV3Messages: Object.values(data.historySets.statusV3Messages),
			pastParticipants: Array.from(data.historySets.pastParticipants.values(), ({ groupJid, pastParticipants }) => ({ groupJid, pastParticipants })),
			contacts: Object.values(data.historySets.contacts),
			syncType: data.historySets.syncType,
			progress: data.historySets.progress,
			isLatest: data.historySets.isLatest,
			peerDataRequestSessionId: data.historySets.peerDataRequestSessionId
		};
	}
	const chatUpsertList = Object.values(data.chatUpserts);
	if (chatUpsertList.length) {
		map['chats.upsert'] = chatUpsertList;
	}
	const chatUpdateList = Object.values(data.chatUpdates);
	if (chatUpdateList.length) {
		map['chats.update'] = chatUpdateList;
	}
	const chatDeleteList = Array.from(data.chatDeletes);
	if (chatDeleteList.length) {
		map['chats.delete'] = chatDeleteList;
	}
	const messageUpsertList = Object.values(data.messageUpserts);
	if (messageUpsertList.length) {
		const type = messageUpsertList[0].type;
		map['messages.upsert'] = {
			messages: messageUpsertList.map(m => m.message),
			type
		};
	}
	const messageUpdateList = Object.values(data.messageUpdates);
	if (messageUpdateList.length) {
		map['messages.update'] = messageUpdateList;
	}
	const messageDeleteList = Object.values(data.messageDeletes);
	if (messageDeleteList.length) {
		map['messages.delete'] = { keys: messageDeleteList };
	}
	const messageReactionList = Object.values(data.messageReactions).flatMap(({ key, reactions }) =>
		reactions.flatMap(reaction => ({ key, reaction }))
	);
	if (messageReactionList.length) {
		map['messages.reaction'] = messageReactionList;
	}
	const messageReceiptList = Object.values(data.messageReceipts).flatMap(({ key, userReceipt }) =>
		userReceipt.flatMap(receipt => ({ key, receipt }))
	);
	if (messageReceiptList.length) {
		map['message-receipt.update'] = messageReceiptList;
	}
	const contactUpsertList = Object.values(data.contactUpserts);
	if (contactUpsertList.length) {
		map['contacts.upsert'] = contactUpsertList;
	}
	const contactUpdateList = Object.values(data.contactUpdates);
	if (contactUpdateList.length) {
		map['contacts.update'] = contactUpdateList;
	}
	const groupUpdateList = Object.values(data.groupUpdates);
	if (groupUpdateList.length) {
		map['groups.update'] = groupUpdateList;
	}
	return map;
}
function concatChats(a, b) {
	if (
		b.unreadCount === null &&
		a.unreadCount < 0
	) {
		a.unreadCount = undefined;
		b.unreadCount = undefined;
	}
	if (typeof a.unreadCount === 'number' && typeof b.unreadCount === 'number') {
		b = { ...b };
		if (b.unreadCount >= 0) {
			b.unreadCount = Math.max(b.unreadCount, 0) + Math.max(a.unreadCount, 0);
		}
	}
	return Object.assign(a, b);
}
const stringifyMessageKey = key => `${key.remoteJid},${key.id},${key.fromMe ? '1' : '0'}`;
