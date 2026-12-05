import * as nodeUtil from 'node:util';
import * as nodeZlib from 'node:zlib';
import * as WAProto from '../../WAProto/index.js';
import * as Types from '../Types/index.js';
import * as WABinary from '../WABinary/index.js';
import * as generics from './generics.js';
import * as messages from './messages.js';
import * as messagesMedia from './messages-media.js';
export { getHistoryMsg, downloadAndProcessHistorySyncNotification, processHistoryMessage, downloadHistory };

const inflatePromise = nodeUtil.promisify(nodeZlib.inflate);
const extractPnFromMessages = messages => {
	for (const msgItem of messages) {
		const message = msgItem.message;

		if (!message?.key?.fromMe || !message.userReceipt?.length) {
			continue;
		}
		const userJid = message.userReceipt[0]?.userJid;
		if (userJid && (WABinary.isPnUser(userJid) || WABinary.isHostedPnUser(userJid))) {
			return userJid;
		}
	}
	return undefined;
};
const downloadHistory = async (msg, options) => {
	const stream = await messagesMedia.downloadContentFromMessage(msg, 'md-msg-hist', { options });
	const bufferArray = [];
	for await (const chunk of stream) {
		bufferArray.push(chunk);
	}
	let buffer = Buffer.concat(bufferArray);

	buffer = await inflatePromise(buffer);
	const syncData = WAProto.proto.HistorySync.decode(buffer);
	return syncData;
};

const processHistoryMessage = (item, logger) => {
	const messages = [];
	const contacts = [];
	const chats = [];
	const lidPnMappings = [];
	const callLogRecords = [];
	const pastParticipants = [];
	const recentStickers = [];
	const favoriteStickers = [];
	const omittedConversations = [];
	let globalSettings = undefined;
	let statusV3Messages = undefined;
	logger?.trace({ progress: item.progress }, 'processing history of type ' + item.syncType?.toString());

	for (const m of item.phoneNumberToLidMappings || []) {
		if (m.lidJid && m.pnJid) {
			lidPnMappings.push({ lid: m.lidJid, pn: m.pnJid });
		}
	}

	for (const c of item.inlineContacts || []) {
		if (c.lidJid && c.pnJid) {
			lidPnMappings.push({ lid: c.lidJid, pn: c.pnJid });
		}
		if (c.pnJid) {
			contacts.push({
				id: c.pnJid,
				name: c.fullName || c.firstName || c.username || undefined,
				notify: c.pushname || undefined,
				username: c.username || undefined,
				shortName: c.shortName || undefined,
				verifiedName: c.verifiedBizName || undefined,
				businessName: c.verifiedBizName || undefined,
				lid: c.lidJid || undefined
			});
		}
	}

	for (const rec of item.callLogRecords || []) {
		callLogRecords.push({
			...rec,
			callType: rec.callType,
			duration: rec.duration ? generics.toNumber(rec.duration) : undefined,
			isVideo: rec.isVideo,
			callInitiator: rec.callInitiatorJid,
			callEndReason: rec.callResult,
			timestamp: rec.startTime ? generics.toNumber(rec.startTime) : undefined
		});
	}

	const stickerKeys = new Set();
	for (const s of item.recentStickers || []) {
		const stickerKey = s.fileSha256 ? Buffer.from(s.fileSha256).toString('base64') : undefined;
		if (!stickerKey || !stickerKeys.has(stickerKey)) {
			if (stickerKey) stickerKeys.add(stickerKey);
			recentStickers.push(s);
		}
	}

	const favoriteStickerKeys = new Set();
	for (const s of item.favoriteStickers || []) {
		const stickerKey = s.fileSha256 ? Buffer.from(s.fileSha256).toString('base64') : undefined;
		if (!stickerKey || !favoriteStickerKeys.has(stickerKey)) {
			if (stickerKey) favoriteStickerKeys.add(stickerKey);
			favoriteStickers.push(s);
		}
	}

	for (const oc of item.omittedConversations || []) {
		omittedConversations.push({ id: oc.historyChatId, accountLid: oc.accountLid || undefined });
	}
	switch (item.syncType) {
		case WAProto.proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP:
		case WAProto.proto.HistorySync.HistorySyncType.RECENT:
		case WAProto.proto.HistorySync.HistorySyncType.FULL:
		case WAProto.proto.HistorySync.HistorySyncType.ON_DEMAND:
		case WAProto.proto.HistorySync.HistorySyncType.NON_BLOCKING_DATA:

			if (item.globalSettings) {
				const gs = item.globalSettings;
				globalSettings = {
					...gs,

					autoDownloadSettings: {
						photos: gs.autoDownloadPhotos,
						audio: gs.autoDownloadAudio,
						documents: gs.autoDownloadDocuments,
						videos: gs.autoDownloadVideos
					},
					disappearingMode: gs.disappearingMode
						? {
								duration: gs.disappearingMode.duration
									? generics.toNumber(gs.disappearingMode.duration)
									: undefined,
								isDefaultDisappearingMode: gs.disappearingMode.isDefaultDisappearingMode ?? false
							}
						: undefined,
					archiveChats: gs.archiveChats,
					wallpaper: gs.wallpaper,
					mediaEncryptionBackupEnabled: gs.mediaEncryptionBackupEnabled,
					lightWeightContactsEnabled: gs.lightWeightContactsEnabled,
					privacySettings: gs.privacy
						? {
								readReceipts: gs.privacy.readreceipts,
								lastSeen: gs.privacy.lastseen,
								status: gs.privacy.status,
								profile: gs.privacy.profile,
								groupsAddPrivacy: gs.privacy.groupadd,
								callPrivacy: gs.privacy.calladd
							}
						: undefined
				};
			}

			if (item.statusV3Messages?.length) {
				const now = Math.floor(Date.now() / 1000);
				statusV3Messages = item.statusV3Messages.filter(s => {
					const ts = s.message?.messageTimestamp;
					if (!ts) return true;
					const timestamp = generics.toNumber(ts);
					return timestamp + 24 * 60 * 60 > now;
				});
			}
			for (const chat of item.conversations) {
				contacts.push({
					id: chat.id,
					name: chat.displayName || chat.name || chat.username || undefined,
					username: chat.username || undefined,
					lid: chat.lidJid || chat.accountLid || undefined,
					phoneNumber: chat.pnJid || undefined
				});
				const chatId = chat.id;
				const isLid = WABinary.isLidUser(chatId) || WABinary.isHostedLidUser(chatId);
				const isPn = WABinary.isPnUser(chatId) || WABinary.isHostedPnUser(chatId);
				if (isLid && chat.pnJid) {
					lidPnMappings.push({ lid: chatId, pn: chat.pnJid });
				} else if (isPn && chat.lidJid) {
					lidPnMappings.push({ lid: chat.lidJid, pn: chatId });
				} else if (isLid && !chat.pnJid) {

					const pnFromReceipt = extractPnFromMessages(chat.messages || []);
					if (pnFromReceipt) {
						lidPnMappings.push({ lid: chatId, pn: pnFromReceipt });
					}
				}
				const msgs = chat.messages || [];
				delete chat.messages;
				for (const item of msgs) {
					const message = item.message;
					messages.push(message);
					if (!chat.messages?.length) {

						chat.messages = [{ message }];
					}
					if (!message.key.fromMe && !chat.lastMessageRecvTimestamp) {
						chat.lastMessageRecvTimestamp = generics.toNumber(message.messageTimestamp);
					}
					if (
						(message.messageStubType === Types.WAMessageStubType.BIZ_PRIVACY_MODE_TO_BSP ||
							message.messageStubType === Types.WAMessageStubType.BIZ_PRIVACY_MODE_TO_FB) &&
						message.messageStubParameters?.[0]
					) {
						contacts.push({
							id: message.key.participant || message.key.remoteJid,
							verifiedName: message.messageStubParameters?.[0]
						});
					}
				}

				if (chat.id && WABinary.isJidGroup(chat.id)) {

				}
				chats.push({ ...chat });
			}

			for (const pp of item.pastParticipants || []) {
				pastParticipants.push(pp);
			}
			break;
		case WAProto.proto.HistorySync.HistorySyncType.INITIAL_STATUS_V3: {
			const now = Math.floor(Date.now() / 1000);
			statusV3Messages = (item.statusV3Messages || []).filter(s => {
				const ts = s.message?.messageTimestamp;
				if (!ts) return true;
				return generics.toNumber(ts) + 24 * 60 * 60 > now;
			});
			break;
		}
		case WAProto.proto.HistorySync.HistorySyncType.PUSH_NAME:
			for (const c of item.pushnames) {
				contacts.push({ id: c.id, notify: c.pushname });
			}
			break;
	}
	return {
		chats,
		contacts,
		messages,
		lidPnMappings,
		syncType: item.syncType,
		progress: item.progress,
		globalSettings,
		callLogRecords,
		recentStickers,
		favoriteStickers,
		omittedConversations,
		omittedConversationsProvided: item.omittedConversationsProvided ?? false,
		pastParticipants,
		statusV3Messages
	};
};

const downloadAndProcessHistorySyncNotification = async (msg, options, logger) => {
	let historyMsg;
	if (msg.initialHistBootstrapInlinePayload) {
		historyMsg = WAProto.proto.HistorySync.decode(await inflatePromise(msg.initialHistBootstrapInlinePayload));
	} else {
		historyMsg = await (0, downloadHistory)(msg, options);
	}
	return (0, processHistoryMessage)(historyMsg, logger);
};

const getHistoryMsg = message => {
	const normalizedContent = !!message ? messages.normalizeMessageContent(message) : undefined;
	const anyHistoryMsg = normalizedContent?.protocolMessage?.historySyncNotification;
	return anyHistoryMsg;
};
