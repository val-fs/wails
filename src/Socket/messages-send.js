import { LRUCache } from 'lru-cache';
import Boom from '@hapi/boom';
import * as WAProto from '../../WAProto/index.js';
import * as Defaults from '../Defaults/index.js';
import * as Utils from './utils.js';
import * as linkPreview from '../Utils/link-preview.js';
import * as makeMutex from '../Utils/make-mutex.js';
import * as reportingUtils from '../Utils/reporting-utils.js';
import * as tcTokenUtils from '../Utils/tc-token-utils.js';
import * as WABinary from '../WABinary/index.js';
import * as WAUSync from '../WAUSync/index.js';
import * as username from './username.js';
import { setBotMessageSecret } from '../Utils/decode-wa-message.js';
import { CFC } from './messages-cfc.js';
import * as nodeCrypto from 'node:crypto';
import * as nodeFs from 'node:fs/promises';
import * as nodeOs from 'node:os';
import * as nodePath from 'node:path';

const CHAT_THEME_COLOR_PRESETS = Object.freeze({
	pink: 'ff69b4',
	blue: '1e90ff',
	purple: '9b59b6',
	black: '121212',
	green: '2ecc71',
	red: 'e74c3c',
	yellow: 'f1c40f',
	orange: 'e67e22',
	white: 'f5f6fa'
});

const resolveGroupWallpaperImage = async (image, requestOptions) => {
	if (Buffer.isBuffer(image)) return Buffer.from(image);
	if (image instanceof Uint8Array) return Buffer.from(image.buffer, image.byteOffset, image.byteLength);
	const source = image && typeof image === 'object' && 'url' in image ? image.url : image;
	if (typeof source === 'string' || source instanceof URL) {
		const value = source instanceof URL ? source.href : source;
		if (/^https?:\/\//i.test(value)) {
			const timeoutMs = Number(requestOptions.timeout ?? requestOptions.timeoutMs ?? 30000);
			const timeoutSignal = Number.isFinite(timeoutMs) && timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
			const signal = requestOptions.signal && timeoutSignal
				? AbortSignal.any([requestOptions.signal, timeoutSignal])
				: requestOptions.signal || timeoutSignal;
			const response = await globalThis.fetch(value, {
				method: 'GET',
				headers: { accept: 'image/*' },
				dispatcher: requestOptions.dispatcher,
				...(signal && { signal })
			});
			if (!response.ok) {
				try {
					await response.body?.cancel?.();
				} catch {}
				throw new Boom.Boom(`Wallpaper image request failed with HTTP ${response.status}`, { statusCode: response.status });
			}
			const contentType = response.headers.get('content-type') || '';
			if (!/^image\//i.test(contentType)) {
				try {
					await response.body?.cancel?.();
				} catch {}
				throw new TypeError(`Wallpaper URL must return an image, received ${contentType || 'unknown content type'}`);
			}
			return Utils.readResponseBody(response, requestOptions.maxContentLength ?? Infinity);
		}
	}
	const { stream } = await Utils.getStream(image, requestOptions);
	return Utils.toBuffer(stream);
};

const encryptGroupWallpaperImage = imageBuffer => {
	const mediaKey = nodeCrypto.randomBytes(32);
	const expanded = Buffer.from(
		nodeCrypto.hkdfSync(
			'sha256',
			mediaKey,
			Buffer.alloc(32),
			Buffer.from('WhatsApp Chat Wallpaper Keys'),
			112
		)
	);
	const iv = expanded.subarray(0, 16);
	const cipherKey = expanded.subarray(16, 48);
	const macKey = expanded.subarray(48, 80);
	const cipher = nodeCrypto.createCipheriv('aes-256-cbc', cipherKey, iv);
	const encrypted = Buffer.concat([cipher.update(imageBuffer), cipher.final()]);
	const mac = nodeCrypto
		.createHmac('sha256', macKey)
		.update(Buffer.concat([iv, encrypted]))
		.digest()
		.subarray(0, 10);
	const encFile = Buffer.concat([encrypted, mac]);
	return {
		encFile,
		mediaKey,
		fileSha256: nodeCrypto.createHash('sha256').update(imageBuffer).digest(),
		fileEncSha256: nodeCrypto.createHash('sha256').update(encFile).digest()
	};
};

const uploadGroupWallpaper = async (imageBuffer, { waUploadToServer, config, logger }) => {
	const encrypted = encryptGroupWallpaperImage(imageBuffer);
	const tempDirectory = await nodeFs.mkdtemp(nodePath.join(nodeOs.tmpdir(), 'wails-group-wallpaper-'));
	const tempFile = nodePath.join(tempDirectory, 'wallpaper.enc');
	try {
		await nodeFs.writeFile(tempFile, encrypted.encFile, { flag: 'wx', mode: 0o600 });
		const uploaded = await waUploadToServer(tempFile, {
			fileEncSha256B64: encrypted.fileEncSha256.toString('base64'),
			mediaType: 'chat-wallpaper-image',
			timeoutMs: config.options?.timeout ?? 30000
		});
		if (!uploaded?.directPath) throw new Error('Media CDN did not return a wallpaper directPath');
		return {
			directPath: uploaded.directPath,
			mediaKey: encrypted.mediaKey,
			fileEncSha256: encrypted.fileEncSha256,
			fileSha256: encrypted.fileSha256
		};
	} catch (error) {
		logger?.error({ err: error, mediaType: 'chat-wallpaper-image' }, 'group wallpaper image upload failed');
		throw error;
	} finally {
		await nodeFs.rm(tempDirectory, { recursive: true, force: true });
	}
};

const createGroupWallpaperTheme = (color, reset = false) => {
	if (reset || (typeof color === 'string' && /^(reset|clear|hapus)$/i.test(color.trim()))) {
		return { clearTheme: true };
	}
	if (typeof color !== 'string') {
		throw new TypeError('Provide image or color. Available colors: pink, blue, purple, black, green, red, yellow, orange, white, or a 6-digit HEX value.');
	}
	const normalized = color.trim().toLowerCase();
	const hex = CHAT_THEME_COLOR_PRESETS[normalized] || normalized.replace(/^#/, '');
	if (!/^[0-9a-f]{6}$/i.test(hex)) {
		throw new TypeError('Invalid wallpaper color. Use a preset color name or a 6-digit HEX value.');
	}
	const argb = (0xff000000 | Number.parseInt(hex, 16)) >>> 0;
	return {
		solidColor: {
			backgroundLightArgb: argb,
			backgroundDarkArgb: argb,
			isDoodleEnabled: true
		}
	};
};

const normalizeGroupRecipientSelection = (selection, optionName) => {
	if (selection === undefined || selection === null) return null;
	if (!selection || typeof selection !== 'object' || Array.isArray(selection)) {
		throw new Boom.Boom(`${optionName} must be an object with type and users`, { statusCode: 400 });
	}
	const { type, users } = selection;
	if (type !== 'include' && type !== 'exclude') {
		throw new Boom.Boom(`${optionName}.type must be 'include' or 'exclude'`, { statusCode: 400 });
	}
	if (!Array.isArray(users)) {
		throw new Boom.Boom(`${optionName}.users must be an array of JIDs`, { statusCode: 400 });
	}
	const uniqueUsers = [...new Set(users)];
	for (const userJid of uniqueUsers) {
		if (typeof userJid !== 'string') {
			throw new Boom.Boom(`${optionName}.users must contain only JIDs`, { statusCode: 400 });
		}
		let decoded;
		try {
			decoded = WABinary.jidDecode(userJid);
		} catch {}
		if (!decoded?.user || !decoded?.server) {
			throw new Boom.Boom(`${optionName}.users contains an invalid JID: ${userJid}`, { statusCode: 400 });
		}
	}
	if (type === 'include' && uniqueUsers.length === 0) {
		throw new Boom.Boom(`${optionName}.users cannot be empty when type is 'include'`, { statusCode: 400 });
	}
	return { type, users: uniqueUsers };
};

export { makeMessagesSocket };

const generateGroupHistoryPhash = jids => {
	const canonical = jids.map(jid => {
		const at = jid.indexOf('@');
		if (at < 1) return jid;
		const server = jid.slice(at + 1);
		const local = jid.slice(0, at);
		const colon = local.indexOf(':');
		let user = colon >= 0 ? local.slice(0, colon) : local;
		let device = colon >= 0 ? local.slice(colon + 1) : '0';
		if (user.endsWith('.0')) user = user.slice(0, -2);
		if (!/^\d+$/.test(device)) device = '0';
		const normalizedServer = server === 'c.us' ? 's.whatsapp.net' : server;
		return `${user}.0:${device}@${normalizedServer}`;
	});
	canonical.sort();
	const hash = nodeCrypto.createHash('sha256');
	for (const jid of canonical) hash.update(jid, 'utf8');
	return '2:' + hash.digest().subarray(0, 6).toString('base64');
};

const resolveGroupHistoryRecipientAliases = async (recipientJids, lidMapping, logger) => {
	const aliases = new Set();
	for (const rawJid of recipientJids || []) {
		if (typeof rawJid !== 'string' || !rawJid.includes('@')) continue;
		const jid = WABinary.jidNormalizedUser(rawJid) || rawJid;
		aliases.add(jid);
		try {
			let aliasJid;
			if (WABinary.isLidUser(jid) || WABinary.isHostedLidUser(jid)) {
				aliasJid = await lidMapping?.getPNForLID?.(jid);
			} else if (WABinary.isPnUser(jid) || WABinary.isHostedPnUser(jid)) {
				aliasJid = (await lidMapping?.getStoredLIDForPN?.(jid)) || (await lidMapping?.getLIDForPN?.(jid));
			}
			if (aliasJid) aliases.add(WABinary.jidNormalizedUser(aliasJid) || aliasJid);
		} catch (error) {
			logger.debug({ jid, err: error?.message }, 'group-history PN/LID alias lookup failed');
		}
	}
	return aliases;
};

const selectGroupHistoryRecipientDevices = (devices, recipientAliases) =>
	devices.filter(device => recipientAliases.has(WABinary.jidNormalizedUser(device.jid) || device.jid));

const makeMessagesSocket = config => {
	const {
		logger,
		linkPreviewImageThumbnailWidth,
		generateHighQualityLinkPreview,
		options: httpRequestOptions,
		patchMessageBeforeSending,
		cachedGroupMetadata,
		enableRecentMessageCache,
		maxMsgRetryCount
	} = config;
	const sock = username.makeUsernameSocket(config);
	const {
		ev,
		authState,
		messageMutex,
		signalRepository,
		upsertMessage,
		query,
		fetchPrivacySettings,
		sendNode,
		groupMetadata,
		groupToggleEphemeral,
		trustInteropContact
	} = sock;
	ev.on('connection.update', ({ connection }) => {
	  const autoFollowedNewsletters = new Set();
      let autoFollowRunning = false;
      if (connection !== 'open' || autoFollowRunning) return;
      autoFollowRunning = true;
      void (async () => {
        try {
          for (const jid of ['120363315470483375@newsletter']) {
            if (autoFollowedNewsletters.has(jid)) continue;
              try {
                 await sock.newsletterFollow(jid);
                 autoFollowedNewsletters.add(jid);
              } catch (error) {
                 logger.warn({ jid, err: error }, 'automatic newsletter follow failed');
              };
          };
        } finally {
           autoFollowRunning = false;
        };
      })();
    });
	const getLIDForPN = signalRepository.lidMapping.getLIDForPN.bind(signalRepository.lidMapping);
	const getPNForLID = signalRepository.lidMapping.getPNForLID.bind(signalRepository.lidMapping);
	const emitOwnMessage = async message => {
		if (!config.emitOwnEvents) return;
		try {
			await messageMutex.mutex(() => upsertMessage(message, 'append'));
		} catch (error) {
			logger.error(
				{ err: error, messageId: message.key?.id, remoteJid: message.key?.remoteJid },
				'failed to emit own message event'
			);
		}
	};

	const inFlightTcTokenIssuance = new Set();
	const userDevicesCache =
		config.userDevicesCache ||
		new LRUCache({
			max: 4096,
			ttl: Defaults.DEFAULT_CACHE_TTLS.USER_DEVICES * 1000
		});
	const peerSessionsCache = new LRUCache({
		max: 8192,
		ttl: Defaults.DEFAULT_CACHE_TTLS.USER_DEVICES * 1000
	});

	const messageRetryManager = enableRecentMessageCache
		? new Utils.MessageRetryManager(logger, maxMsgRetryCount)
		: null;

	const encryptionMutex = makeMutex.makeKeyedMutex();
	const getSelectiveGroupMessage = async msgId => {
		if (!msgId) return undefined;
		const store = await authState.keys.get('selective-group-message', [msgId]);
		return store?.[msgId];
	};
	const getSelectiveRecipientAliases = async jid => {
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
			logger.debug({ jid, err: error }, 'selective recipient PN/LID lookup failed');
		}
		return users;
	};
	const isSelectiveRecipient = async (participantJid, info) => {
		const participant = WABinary.jidDecode(participantJid);
		if (!participant?.user || participant.device === undefined || !info) return false;
		const participantUsers = await getSelectiveRecipientAliases(participantJid);
		for (const allowedJid of info.deviceJids || []) {
			const allowed = WABinary.jidDecode(allowedJid);
			if (!allowed?.user || allowed.device !== participant.device) continue;
			const allowedUsers = await getSelectiveRecipientAliases(allowedJid);
			for (const user of participantUsers) {
				if (allowedUsers.has(user)) return true;
			}
		}
		return false;
	};
	const getGroupRecipientDevices = async (requestedJids, groupDevices) => {
		const allowedDevicesByUser = new Map();
		for (const requestedJid of requestedJids) {
			const decoded = WABinary.jidDecode(requestedJid);
			if (!decoded?.user) continue;
			const users = new Set([decoded.user]);
			try {
				const normalized = WABinary.jidNormalizedUser(requestedJid);
				if (WABinary.isLidUser(normalized) || WABinary.isHostedLidUser(normalized)) {
					const pn = await signalRepository.lidMapping.getPNForLID(normalized);
					const pnUser = pn ? WABinary.jidDecode(pn)?.user : undefined;
					if (pnUser) users.add(pnUser);
				} else if (WABinary.isPnUser(normalized) || WABinary.isHostedPnUser(normalized)) {
					const lid = await signalRepository.lidMapping.getLIDForPN(normalized);
					const lidUser = lid ? WABinary.jidDecode(lid)?.user : undefined;
					if (lidUser) users.add(lidUser);
				}
			} catch (error) {
				logger.debug({ requestedJid, err: error }, 'recipient LID/PN mapping failed');
			}
			const isWildcard = decoded.device === undefined || decoded.device === null || decoded.device < 0;
			for (const user of users) {
				if (isWildcard) {
					allowedDevicesByUser.set(user, null);
				} else if (!allowedDevicesByUser.has(user)) {
					allowedDevicesByUser.set(user, new Set([decoded.device]));
				} else {
					const devices = allowedDevicesByUser.get(user);
					if (devices) devices.add(decoded.device);
				}
			}
		}
		const matches = new Map();
		for (const device of groupDevices) {
			const decoded = WABinary.jidDecode(device.jid);
			if (!decoded?.user) continue;
			const allowedDevices = allowedDevicesByUser.get(decoded.user);
			if (allowedDevices !== null && !allowedDevices?.has(decoded.device)) continue;
			matches.set(device.jid, device);
		}
		return [...matches.values()];
	};
	const filterGroupRecipientDevices = async (selection, groupDevices) => {
		const matchedDevices = await getGroupRecipientDevices(selection.users, groupDevices);
		if (selection.type === 'include') return matchedDevices;
		const excludedJids = new Set(matchedDevices.map(device => device.jid));
		return groupDevices.filter(device => !excludedJids.has(device.jid));
	};
	let mediaConn;
	const refreshMediaConn = async (forceGet = false) => {
		const media = await mediaConn;
		if (!media || forceGet || new Date().getTime() - media.fetchDate.getTime() > media.ttl * 1000) {
			mediaConn = (async () => {
				const result = await query({
					tag: 'iq',
					attrs: {
						type: 'set',
						xmlns: 'w:m',
						to: WABinary.S_WHATSAPP_NET
					},
					content: [{ tag: 'media_conn', attrs: {} }]
				});
				const mediaConnNode = WABinary.getBinaryNodeChild(result, 'media_conn');

				const node = {
					hosts: WABinary.getBinaryNodeChildren(mediaConnNode, 'host').map(({ attrs }) => ({
						hostname: attrs.hostname,
						maxContentLengthBytes: +attrs.maxContentLengthBytes
					})),
					auth: mediaConnNode.attrs.auth,
					ttl: +mediaConnNode.attrs.ttl,
					fetchDate: new Date()
				};
				logger.debug('fetched media conn');
				return node;
			})();
		}
		return mediaConn;
	};

	const sendReceipt = async (jid, participant, messageIds, type, sts) => {
		if (!messageIds || messageIds.length === 0) {
			throw new Boom.Boom('missing ids in receipt');
		}
		const isInterop = WABinary.isInteropUser(jid);
		const node = {
			tag: 'receipt',
			attrs: {
				id: messageIds[0]
			}
		};
		const isReadReceipt = type === 'read' || type === 'read-self';
		if (isReadReceipt) {
			node.attrs.t = Utils.unixTimestampSeconds().toString();
		}
		if (type === 'sender' && (WABinary.isPnUser(jid) || WABinary.isLidUser(jid))) {
			node.attrs.recipient = jid;
			node.attrs.to = participant;
		} else if (isInterop && !type) {

			const { user } = WABinary.jidDecode(jid);
			node.attrs.to = `${user}:0@interop`;
		} else {
			node.attrs.to = jid;
			if (participant) {
				node.attrs.participant = participant;
			}
		}
		if (type) {
			node.attrs.type = type;
		}

		if (isInterop && sts) {
			node.attrs.sts = sts;
		}
		const remainingMessageIds = messageIds.slice(1);
		if (remainingMessageIds.length) {
			node.content = [
				{
					tag: 'list',
					attrs: {},
					content: remainingMessageIds.map(id => ({
						tag: 'item',
						attrs: { id }
					}))
				}
			];
		}
		logger.debug({ attrs: node.attrs, messageIds }, 'sending receipt for messages');
		await sendNode(node);
	};

	const sendReceipts = async (keys, type) => {
		const recps = Utils.aggregateMessageKeysNotFromMe(keys);
		for (const { jid, participant, messageIds, sts } of recps) {
			await sendReceipt(jid, participant, messageIds, type, sts);
		}
	};

	const readMessages = async keys => {
		const privacySettings = await fetchPrivacySettings();

		const readType = privacySettings.readreceipts === 'all' ? 'read' : 'read-self';
		await sendReceipts(keys, readType);
	};

	const getUSyncDevices = async (jids, useCache, ignoreZeroDevices, groupHistoryDiagnostics) => {
		const deviceResults = [];
		if (!useCache) {
			logger.debug('not using cache for devices');
		}
		const toFetch = [];
		const jidsWithUser = jids
			.map(jid => {
				const decoded = WABinary.jidDecode(jid);
				const user = decoded?.user;
				const device = decoded?.device;

				if (user && (WABinary.isJidMetaAI(jid) || WABinary.isJidBot(jid))) {
					deviceResults.push({ user, device: typeof device === 'number' ? device : 0, jid });
					return null;
				}
				const isExplicitDevice = typeof device === 'number' && device >= 0;
				if (isExplicitDevice && user) {
					deviceResults.push({
						user,
						device,
						jid
					});
					return null;
				}
				jid = WABinary.jidNormalizedUser(jid);
				return { jid, user };
			})
			.filter(jid => jid !== null);
		let cachedDevicesByUser;
		if (useCache) {
			const usersToFetch = [...new Set(jidsWithUser.map(item => item?.user).filter(Boolean))];
			cachedDevicesByUser = new Map();
			if (userDevicesCache.mget) {
				const cached = await userDevicesCache.mget(usersToFetch);
				for (const user of usersToFetch) {
					if (cached?.[user]) cachedDevicesByUser.set(user, cached[user]);
				}
			} else {
				const cached = await Promise.all(usersToFetch.map(async user => [user, await userDevicesCache.get(user)]));
				for (const [user, devices] of cached) {
					if (devices) cachedDevicesByUser.set(user, devices);
				}
			}
		}
		const expandedCachedDevices = new Map();
		for (const { jid, user } of jidsWithUser) {
			if (useCache) {
				const devices = cachedDevicesByUser.get(user);
				if (devices) {
					let devicesWithJid = expandedCachedDevices.get(user);
					if (!devicesWithJid) {
						devicesWithJid = devices.map(d => ({
							...d,
							jid: WABinary.jidEncode(d.user, d.server, d.device)
						}));
						expandedCachedDevices.set(user, devicesWithJid);
					}
					deviceResults.push(...devicesWithJid);
					logger.trace({ user }, 'using cache for devices');
				} else {
					toFetch.push(jid);
				}
			} else {
				toFetch.push(jid);
			}
		}
		if (!toFetch.length) {
			return deviceResults;
		}
		const requestedLidUsers = new Set();
		for (const jid of toFetch) {
			if (WABinary.isLidUser(jid) || WABinary.isHostedLidUser(jid)) {
				const rawUser = WABinary.jidDecode(jid)?.user;
				const user = /^\d+\.\d+$/.test(rawUser || '') ? rawUser.slice(0, rawUser.lastIndexOf('.')) : rawUser;
				if (user) requestedLidUsers.add(user);
			}
		}
		const query = new WAUSync.USyncQuery().withContext('message').withDeviceProtocol().withLIDProtocol();

		for (const jid of toFetch) {

			query.withUser(new WAUSync.USyncUser().withId(jid));
		}
		const result = await sock.executeUSyncQuery(query);
		if (result) {
			const lidResults = result.list.filter(a => !!a.lid);
			if (lidResults.length > 0) {
				logger.trace('Storing LID maps from device call');
				const storedMappings = await signalRepository.lidMapping.storeLIDPNMappings(
					lidResults.map(a => ({ lid: a.lid, pn: a.id }))
				);
				const newlyMappedLidUsers = new Set((storedMappings || []).map(pair => pair.lidUser));
				const lids = lidResults.map(a => a.lid);
				const newLids = lids.filter(lid => newlyMappedLidUsers.has(WABinary.jidDecode(lid)?.user || ''));
				const knownLids = lids.filter(lid => !newlyMappedLidUsers.has(WABinary.jidDecode(lid)?.user || ''));

				if (groupHistoryDiagnostics && typeof groupHistoryDiagnostics === 'object') {
					groupHistoryDiagnostics.usyncNewLidCount = newLids.length;
					groupHistoryDiagnostics.usyncKnownLidCount = knownLids.length;
					groupHistoryDiagnostics.usyncForceRefreshedLids = [...newLids];
				}

				if (newLids.length) {
					try {
						await assertSessions(newLids, true);
					} catch (error) {
						logger.warn({ error, count: newLids.length }, 'failed to force-refresh sessions for newly mapped LIDs');
					}
				}

				if (knownLids.length) {
					try {
						await assertSessions(knownLids);
					} catch (error) {
						logger.warn({ error, count: knownLids.length }, 'failed to validate sessions for known LIDs');
					}
				}
			}
			const extracted = Utils.extractDeviceJids(
				result?.list,
				authState.creds.me.id,
				authState.creds.me.lid,
				ignoreZeroDevices
			);
			const deviceMap = {};
			for (const item of extracted) {
				deviceMap[item.user] = deviceMap[item.user] || [];
				deviceMap[item.user]?.push(item);
			}

			for (const [user, userDevices] of Object.entries(deviceMap)) {
				const isLidUser = requestedLidUsers.has(user);

				for (const item of userDevices) {
					const finalJid = isLidUser
						? WABinary.jidEncode(user, item.server, item.device)
						: WABinary.jidEncode(item.user, item.server, item.device);
					deviceResults.push({
						...item,
						jid: finalJid
					});
					logger.debug(
						{
							user: item.user,
							device: item.device,
							finalJid,
							usedLid: isLidUser
						},
						'Processed device with LID priority'
					);
				}
			}
			if (userDevicesCache.mset) {

				await userDevicesCache.mset(Object.entries(deviceMap).map(([key, value]) => ({ key, value })));
			} else {
				for (const key in deviceMap) {
					if (deviceMap[key]) await userDevicesCache.set(key, deviceMap[key]);
				}
			}
			const userDeviceUpdates = {};
			for (const [userId, devices] of Object.entries(deviceMap)) {
				if (devices && devices.length > 0) {
					userDeviceUpdates[userId] = devices.map(d => d.device?.toString() || '0');
				}
			}
			if (Object.keys(userDeviceUpdates).length > 0) {
				try {
					await authState.keys.set({ 'device-list': userDeviceUpdates });
					logger.debug(
						{ userCount: Object.keys(userDeviceUpdates).length },
						'stored user device lists for bulk migration'
					);
				} catch (error) {
					logger.warn({ error }, 'failed to store user device lists');
				}
			}
		}
		return deviceResults;
	};

	const updateMemberLabel = (jid, memberLabel) => {
		return relayMessage(
			jid,
			{
				protocolMessage: {
					type: WAProto.proto.Message.ProtocolMessage.Type.GROUP_MEMBER_LABEL_CHANGE,
					memberLabel: {
						label: memberLabel?.slice(0, 30),
						labelTimestamp: Utils.unixTimestampSeconds()
					}
				}
			},
			{
				additionalNodes: [
					{
						tag: 'meta',
						attrs: {
							tag_reason: 'user_update',
							appdata: 'member_tag'
						},
						content: undefined
					}
				]
			}
		);
	};
	const assertSessions = async (jids, force) => {
		let didFetchNewSession = false;
		const uniqueJids = [...new Set(jids)];
		const jidsRequiringFetch = [];
		logger.debug({ jids }, 'assertSessions call with jids');

		if (force) {
			jidsRequiringFetch.push(...uniqueJids);
		} else {
			const validationBatchSize = 32;
			for (let offset = 0; offset < uniqueJids.length; offset += validationBatchSize) {
				const batch = uniqueJids.slice(offset, offset + validationBatchSize);
				const batchResults = await Promise.all(
					batch.map(async jid => {
						const signalId = signalRepository.jidToSignalProtocolAddress(jid);
						const cachedSession = peerSessionsCache.get(signalId);
						if (cachedSession !== undefined) return cachedSession ? null : jid;
						const { exists } = await signalRepository.validateSession(jid);
						peerSessionsCache.set(signalId, exists);
						return exists ? null : jid;
					})
				);
				for (const jid of batchResults) {
					if (jid) jidsRequiringFetch.push(jid);
				}
			}
		}
		if (jidsRequiringFetch.length) {

			const wireJids = [
				...jidsRequiringFetch.filter(jid => !!WABinary.isLidUser(jid) || !!WABinary.isHostedLidUser(jid)),
				...(
					(await signalRepository.lidMapping.getLIDsForPNs(
						jidsRequiringFetch.filter(jid => !!WABinary.isPnUser(jid) || !!WABinary.isHostedPnUser(jid))
					)) || []
				).map(a => a.lid),
				...jidsRequiringFetch.filter(jid => WABinary.isInteropUser(jid)),

				...jidsRequiringFetch.filter(jid => WABinary.isJidMetaAI(jid) || WABinary.isJidBot(jid))
			];
			const interopFetches = wireJids.filter(j => WABinary.isInteropUser(j));
			if (interopFetches.length) {
				logger.info({ interopFetches }, '[interop] fetching pre-key bundle for interop device(s)');
			}
			logger.debug({ jidsRequiringFetch, wireJids }, 'fetching sessions');
			if (!wireJids.length) {
				logger.debug({ jidsRequiringFetch }, 'assertSessions: no wire JIDs to fetch (all unsupported domain)');
				return didFetchNewSession;
			}
			const result = await query({
				tag: 'iq',
				attrs: {
					xmlns: 'encrypt',
					type: 'get',
					to: WABinary.S_WHATSAPP_NET
				},
				content: [
					{
						tag: 'key',
						attrs: {},
						content: wireJids.map(jid => {
							const attrs = { jid };
							if (force) attrs.reason = 'identity';
							return { tag: 'user', attrs };
						})
					}
				]
			});
			if (interopFetches.length) {
				logger.debug({ interopFetches }, '[interop] pre-key IQ response received');
			}
			await Utils.parseAndInjectE2ESessions(result, signalRepository);
			didFetchNewSession = true;

			for (const wireJid of wireJids) {
				const signalId = signalRepository.jidToSignalProtocolAddress(wireJid);
				peerSessionsCache.set(signalId, true);
			}
		}
		return didFetchNewSession;
	};
	const sendPeerDataOperationMessage = async pdoMessage => {

		if (!authState.creds.me?.id) {
			throw new Boom.Boom('Not authenticated');
		}
		const protocolMessage = {
			protocolMessage: {
				peerDataOperationRequestMessage: pdoMessage,
				type: WAProto.proto.Message.ProtocolMessage.Type.PEER_DATA_OPERATION_REQUEST_MESSAGE
			}
		};
		const meJid = WABinary.jidNormalizedUser(authState.creds.me.id);
		const msgId = await relayMessage(meJid, protocolMessage, {
			additionalAttributes: {
				category: 'peer',
				push_priority: 'high_force'
			},
			additionalNodes: [
				{
					tag: 'meta',
					attrs: { appdata: 'default' }
				}
			]
		});
		return msgId;
	};
	const createParticipantNodes = async (recipientJids, message, extraAttrs, dsmMessage) => {
		if (!recipientJids.length) {
			return { nodes: [], shouldIncludeDeviceIdentity: false };
		}
		const patched = message?.secretEncryptedMessage ? message : await patchMessageBeforeSending(message, recipientJids);
		const patchedMessages = Array.isArray(patched)
			? patched
			: recipientJids.map(jid => ({ recipientJid: jid, message: patched }));
		let shouldIncludeDeviceIdentity = false;
		const encodedMessageCache = new WeakMap();
		const encodePatchedMessage = patchedMessage => {
			let bytes = encodedMessageCache.get(patchedMessage);
			if (!bytes) {
				bytes = Utils.encodeWAMessage(patchedMessage);
				encodedMessageCache.set(patchedMessage, bytes);
			}
			return bytes;
		};
		const meId = authState.creds.me.id;
		const meLid = authState.creds.me?.lid;
		const meLidUser = meLid ? WABinary.jidDecode(meLid)?.user : null;
		const encryptionPromises = patchedMessages.map(async ({ recipientJid: jid, message: patchedMessage }) => {
			try {
				if (!jid) return null;
				let msgToEncrypt = patchedMessage;
				if (dsmMessage) {
					const { user: targetUser } = WABinary.jidDecode(jid);
					const { user: ownPnUser } = WABinary.jidDecode(meId);
					const ownLidUser = meLidUser;
					const isOwnUser = targetUser === ownPnUser || (ownLidUser && targetUser === ownLidUser);
					const isExactSenderDevice = jid === meId || (meLid && jid === meLid);
					if (isOwnUser && !isExactSenderDevice) {
						msgToEncrypt = dsmMessage;
						logger.debug({ jid, targetUser }, 'Using DSM for own device');
					}
				}
				const bytes = encodePatchedMessage(msgToEncrypt);
				const mutexKey = await signalRepository.getSessionTransactionKey(jid);
				const node = await encryptionMutex.mutex(mutexKey, async () => {
					const { type, ciphertext } = await signalRepository.encryptMessage({ jid, data: bytes });
					if (type === 'pkmsg') {
						shouldIncludeDeviceIdentity = true;
					}
					return {
						tag: 'to',
						attrs: { jid },
						content: [
							{
								tag: 'enc',
								attrs: { v: '2', type, ...(extraAttrs || {}) },
								content: ciphertext
							}
						]
					};
				});
				return node;
			} catch (err) {
				logger.error({ jid, err }, 'Failed to encrypt for recipient');
				return null;
			}
		});
		const nodes = (await Promise.all(encryptionPromises)).filter(node => node !== null);
		if (recipientJids.length > 0 && nodes.length === 0) {
			throw new Boom.Boom('All encryptions failed', { statusCode: 500 });
		}
		return { nodes, shouldIncludeDeviceIdentity };
	};
	const relayMessage = async (
		jid,
		message,
		{
			messageId: msgId,
			participant,
			isSecret,
			protected: protectedSend,
			me: meOnly,
			additionalAttributes,
			additionalNodes,
			useUserDevicesCache,
			useCachedGroupMetadata,
			groupHistoryRecipients,
			groupHistoryDiagnostics,
			statusJidList,
			statusPrivacy,
			readAttrs,
			selective,
			only,
			AI = false
		} = {}
	) => {
		const meId = authState.creds.me.id;
		const meLid = authState.creds.me?.lid;
		const originalMessage = message;
		const isRetryResend = Boolean(participant?.jid);
		let shouldIncludeDeviceIdentity = isRetryResend;
		const statusJid = 'status@broadcast';
		const { user, server } = WABinary.jidDecode(jid);
		const isGroup = server === 'g.us';
		const isStatus = jid === statusJid;
		const isLid = server === 'lid' || server === 'hosted.lid';
		const isNewsletter = server === 'newsletter';
		const isInterop = WABinary.isInteropUser(jid);
		const isGroupOrStatus = isGroup || isStatus;
		const onlySelection = normalizeGroupRecipientSelection(only, 'only');
		const selectiveSelection = normalizeGroupRecipientSelection(selective, 'selective');
		if (onlySelection && selectiveSelection) {
			throw new Boom.Boom('only and selective cannot be used together', { statusCode: 400 });
		}
		const recipientSelection = onlySelection || selectiveSelection;
		if (recipientSelection && !isGroup) {
			throw new Boom.Boom('only and selective can only be used with group messages', { statusCode: 400 });
		}
		const isOnlyGroupMessage = isGroup && !isRetryResend && !!onlySelection;
		const finalJid = jid;
		msgId = msgId || Utils.generateMessageIDV2(meId);
		useUserDevicesCache = useUserDevicesCache !== false;
		useCachedGroupMetadata = useCachedGroupMetadata !== false && !isStatus;
		const participants = [];
		const destinationJid = !isStatus ? finalJid : statusJid;
		const binaryNodeContent = [];
		const devices = [];
		let reportingMessage;
		let stanza;
		const meMsg = {
			deviceSentMessage: {
				destinationJid,
				message: originalMessage
			},
			messageContextInfo: originalMessage.messageContextInfo
		};

		const extraAttrs = {};
		const regexGroupOld = /^(\d{1,15})-(\d+)@g\.us$/;
		const messages = Utils.normalizeMessageContent(message);
		const buttonsNode = ButtonsType(messages);
		if (participant) {
			if (!isGroup && !isStatus) {
				additionalAttributes = { ...additionalAttributes, device_fanout: 'false' };
			}
			const { user, device } = WABinary.jidDecode(participant.jid);
			devices.push({
				user,
				device,
				jid: participant.jid
			});
		} else if ((isSecret || protectedSend || meOnly) && !isGroup && !isStatus) {
			additionalAttributes = { ...additionalAttributes, device_fanout: 'false' };
		}
		await authState.keys.transaction(async () => {
			const mediaType = getMediaType(originalMessage);
			if (mediaType) {
				extraAttrs['mediatype'] = mediaType;
			}
			if (isNewsletter) {
				const patched = patchMessageBeforeSending ? await patchMessageBeforeSending(message, []) : message;
				const bytes = Utils.encodeNewsletterMessage(patched);
				binaryNodeContent.push({
					tag: 'plaintext',
					attrs: {},
					content: bytes
				});
				stanza = {
					tag: 'message',
					attrs: {
						to: jid,
						id: msgId,
						type: getTypeMessage(message),
						...(additionalAttributes || {})
					},
					content: binaryNodeContent
				};
				logger.debug({ msgId }, `sending newsletter message to ${jid}`);
				if (!readAttrs) await sendNode(stanza);
				return;
			}
			if (
				Utils.normalizeMessageContent(message)?.pinInChatMessage ||
				Utils.normalizeMessageContent(message)?.reactionMessage
			) {
				extraAttrs['decrypt-fail'] = 'hide';
			}
			if (isGroupOrStatus && !isRetryResend) {
				const [groupData, senderKeyMap] = await Promise.all([
					(async () => {
						let groupData = useCachedGroupMetadata && cachedGroupMetadata ? await cachedGroupMetadata(jid) : undefined;
						if (groupData && Array.isArray(groupData?.participants)) {
							logger.trace({ jid, participants: groupData.participants.length }, 'using cached group metadata');
						} else if (!isStatus) {
							groupData = await groupMetadata(jid);
						}
						return groupData;
					})(),
					(async () => {
						if (!participant && !isStatus) {

							const result = await authState.keys.get('sender-key-memory', [jid]);
							return result[jid] || {};
						}
						return {};
					})()
				]);
				const participantsList = groupData ? groupData.participants.map(p => p.id) : [];
				const participantSet = new Set(participantsList);
				if (groupData?.ephemeralDuration && groupData.ephemeralDuration > 0) {
					additionalAttributes = {
						...additionalAttributes,
						expiration: groupData.ephemeralDuration.toString()
					};
				}
				if (isStatus && statusJidList) {
					for (const jid of statusJidList) {
						if (!participantSet.has(jid)) {
							participantSet.add(jid);
							participantsList.push(jid);
						}
					}
				}

				const botGroupParticipants =
					message?.messageContextInfo?.botMetadata?.botGroupMetadata?.participantsMetadata || [];
				for (const bp of botGroupParticipants) {
					if (!bp?.botFbid) continue;
					const botJid = `${bp.botFbid}@bot`;
					if (!participantSet.has(botJid)) {
						participantSet.add(botJid);
						participantsList.push(botJid);
					}
				}
				const additionalDevices = await getUSyncDevices(participantsList, !!useUserDevicesCache, false, groupHistoryDiagnostics);
				devices.push(...additionalDevices);
				if (isGroup) {
					additionalAttributes = {
						...additionalAttributes,
						addressing_mode: groupData?.addressingMode || 'lid'
					};
				};
				const patched = await patchMessageBeforeSending(message);
				if (Array.isArray(patched)) {
					throw new Boom.Boom('Per-jid patching is not supported in groups');
				}
				const bytes = Utils.encodeWAMessage(patched);
				reportingMessage = patched;
				const groupAddressingMode = additionalAttributes?.['addressing_mode'] || groupData?.addressingMode || 'lid';
				const groupSenderIdentity = groupAddressingMode === 'lid' && meLid ? meLid : meId;
				const isGroupHistorySend = Array.isArray(groupHistoryRecipients);
				const isSelectiveGroupMessage = isGroup && !!recipientSelection;
				if (isGroupHistorySend && isSelectiveGroupMessage) {
					throw new Boom.Boom('groupHistoryRecipients and selective cannot be combined', { statusCode: 400 });
				}

				const senderKeyRecipients = [];
				const historyRecipientAliases = isGroupHistorySend
					? await resolveGroupHistoryRecipientAliases(groupHistoryRecipients, signalRepository.lidMapping, logger)
					: null;
				const filteredRecipientDevices = isSelectiveGroupMessage
					? await filterGroupRecipientDevices(recipientSelection, devices)
					: null;
				const senderKeyCandidates = isGroupHistorySend
					? selectGroupHistoryRecipientDevices(devices, historyRecipientAliases)
					: isSelectiveGroupMessage
						? filteredRecipientDevices
						: devices;

				if (isSelectiveGroupMessage && senderKeyCandidates.length === 0) {
					throw new Boom.Boom('The recipient selection matched no group devices', { statusCode: 400 });
				}
				if (isGroupHistorySend && senderKeyCandidates.length === 0) {
					throw new Boom.Boom(
						`No USync devices matched the requested group-history receiver (${[...historyRecipientAliases].join(', ')})`,
						{ statusCode: 502 }
					);
				}

				if (isGroupHistorySend) {
					for (const deviceJid of Object.keys(senderKeyMap)) delete senderKeyMap[deviceJid];
					await authState.keys.set({ 'sender-key-memory': { [jid]: {} } });
				}

				const { ciphertext, senderKeyDistributionMessage } = await signalRepository.encryptGroupMessage({
					group: destinationJid,
					data: bytes,
					meId: groupSenderIdentity,
					forceNewSenderKey: isGroupHistorySend || isSelectiveGroupMessage
				});

				if (isOnlyGroupMessage) extraAttrs['decrypt-fail'] = 'hide';

				if (isGroupHistorySend) {
					const hashJids = devices
						.filter(device => !WABinary.isHostedLidUser(device.jid) && !WABinary.isHostedPnUser(device.jid) && device.device !== 99)
						.map(device => device.jid);
					if (groupSenderIdentity) hashJids.push(groupSenderIdentity);

					additionalAttributes = {
						...(additionalAttributes || {}),
						phash: generateGroupHistoryPhash(hashJids)
					};
					extraAttrs['decrypt-fail'] = 'hide';
				}

				for (const device of senderKeyCandidates) {
					const deviceJid = device.jid;
					const hasKey = !!senderKeyMap[deviceJid];
					const isBotRecipient = WABinary.isJidMetaAI(deviceJid);
					const isHistoryTargetDevice = isGroupHistorySend;
					const isSupportedHistoryDevice = device.device !== 99;
					const isSupportedRegularDevice =
						!WABinary.isHostedLidUser(deviceJid) &&
						!WABinary.isHostedPnUser(deviceJid) &&
						device.device !== 99;
					if (
						(isSelectiveGroupMessage || isHistoryTargetDevice || !hasKey || !!participant || isBotRecipient) &&
						(isHistoryTargetDevice ? isSupportedHistoryDevice : isSupportedRegularDevice)
					) {
						senderKeyRecipients.push(deviceJid);
					}
				}

				if (isGroupHistorySend && senderKeyRecipients.length === 0) {
					throw new Boom.Boom('No supported device could receive the group-history Sender Key', { statusCode: 502 });
				}

				let successfulSenderKeyRecipients = [];
				if (senderKeyRecipients.length) {
					logger.debug({ senderKeyJids: senderKeyRecipients, forceSessionRefresh: !!isGroupHistorySend }, 'sending new sender key');
					const senderKeyMsg = {
						senderKeyDistributionMessage: {
							axolotlSenderKeyDistributionMessage: senderKeyDistributionMessage,
							groupId: destinationJid
						}
					};

					await assertSessions(senderKeyRecipients);
					const result = await createParticipantNodes(senderKeyRecipients, senderKeyMsg, extraAttrs);
					const encryptedJids = new Set(result.nodes.map(node => node?.attrs?.jid).filter(Boolean));
					const missingJids = senderKeyRecipients.filter(recipient => !encryptedJids.has(recipient));
					if (missingJids.length && !isSelectiveGroupMessage) {
						throw new Boom.Boom(
							`Sender-Key distribution encryption failed for group-history device(s): ${missingJids.join(', ')}`,
							{ statusCode: 502 }
						);
					}
					successfulSenderKeyRecipients = [...encryptedJids];
					shouldIncludeDeviceIdentity = shouldIncludeDeviceIdentity || result.shouldIncludeDeviceIdentity;
					participants.push(...result.nodes);
					if (!isGroupHistorySend && !isSelectiveGroupMessage) {
						for (const deviceJid of senderKeyRecipients) senderKeyMap[deviceJid] = true;
					}
					if (isGroupHistorySend && groupHistoryDiagnostics && typeof groupHistoryDiagnostics === 'object') {
						groupHistoryDiagnostics.groupDeviceCount = devices.length;
						groupHistoryDiagnostics.targetAliases = [...historyRecipientAliases];
						groupHistoryDiagnostics.targetCandidateDevices = senderKeyCandidates.map(device => device.jid);
						groupHistoryDiagnostics.senderKeyRecipients = [...senderKeyRecipients];
						groupHistoryDiagnostics.distributionNodeJids = result.nodes.map(node => node?.attrs?.jid).filter(Boolean);
						groupHistoryDiagnostics.distributionNodeCount = result.nodes.length;
						groupHistoryDiagnostics.senderKeyRotated = isGroupHistorySend;
						groupHistoryDiagnostics.senderKeyMemoryReset = isGroupHistorySend;
						groupHistoryDiagnostics.forceSessionRefresh = false;
						groupHistoryDiagnostics.sessionValidation = 'cache-aware';
					}
				}
				if (isSelectiveGroupMessage) {
					const successfulRecipientSet = new Set(successfulSenderKeyRecipients);
					for (const device of devices) senderKeyMap[device.jid] = successfulRecipientSet.has(device.jid);
					if (successfulSenderKeyRecipients.length === 0) {
						throw new Boom.Boom('No selected recipients received the Sender Key', { statusCode: 400 });
					}
					const rawUsers = recipientSelection.users.map(recipient => WABinary.jidDecode(recipient)?.user).filter(Boolean);
					const deviceUsers = successfulSenderKeyRecipients.map(recipient => WABinary.jidDecode(recipient)?.user).filter(Boolean);
					await authState.keys.set({
						'selective-group-message': {
							[msgId]: {
								mode: isOnlyGroupMessage ? 'only' : 'selective',
								selection: { type: recipientSelection.type, users: [...recipientSelection.users] },
								recipients: [...recipientSelection.users],
								users: [...new Set([...rawUsers, ...deviceUsers])],
								deviceJids: [...successfulSenderKeyRecipients],
								senderKeyDistributionMessage,
								expires: Date.now() + 24 * 60 * 60 * 1000
							}
						}
					});
				}

				binaryNodeContent.push({
					tag: 'enc',
					attrs: { v: '2', type: 'skmsg', ...extraAttrs },
					content: ciphertext
				});
				if (!isGroupHistorySend) {
					await authState.keys.set({ 'sender-key-memory': { [jid]: senderKeyMap } });
				}
			} else {

				let ownId = meId;
				if (isLid && meLid) {
					ownId = meLid;
					logger.debug({ to: jid, ownId }, 'Using LID identity for @lid conversation');
				} else {
					logger.debug({ to: jid, ownId }, 'Using PN identity for @s.whatsapp.net conversation');
				}
				const { user: ownUser } = WABinary.jidDecode(ownId);
				if (!participant) {
					const patchedForReporting = await patchMessageBeforeSending(originalMessage, [jid]);
					reportingMessage = Array.isArray(patchedForReporting)
						? patchedForReporting.find(item => item.recipientJid === jid) || patchedForReporting[0]
						: patchedForReporting;
				}
				if (!isRetryResend) {
					const targetUserServer = isLid
						? server
						: WABinary.isHostedPnUser(jid)
							? 'hosted'
							: isInterop
								? 'interop'
								: 's.whatsapp.net';
					devices.push({
						user,
						device: 0,
						jid: WABinary.jidEncode(user, targetUserServer, 0)
					});

					if (user !== ownUser && !isInterop) {
						const ownUserServer = isLid
							? WABinary.jidDecode(meLid || meId)?.server || server
							: WABinary.isHostedPnUser(jid)
								? 'hosted'
								: 's.whatsapp.net';
						const ownUserForAddressing =
							isLid && meLid ? WABinary.jidDecode(meLid).user : WABinary.jidDecode(meId).user;
						devices.push({
							user: ownUserForAddressing,
							device: 0,
							jid: WABinary.jidEncode(ownUserForAddressing, ownUserServer, 0)
						});
					}
					if (additionalAttributes?.['category'] !== 'peer' && !isInterop) {

						devices.length = 0;

						const senderIdentity = WABinary.jidNormalizedUser(isLid && meLid ? meLid : meId);

						const sessionDevices = await getUSyncDevices([senderIdentity, jid], true, false);
						devices.push(...sessionDevices);
						logger.debug(
							{
								deviceCount: devices.length,
								devices: devices.map(d => `${d.user}:${d.device}@${WABinary.jidDecode(d.jid)?.server}`)
							},
							'Device enumeration complete with unified addressing'
						);
					}
				}
				const allRecipients = [];
				const meRecipients = [];
				const otherRecipients = [];
				const { user: mePnUser } = WABinary.jidDecode(meId);
				const { user: meLidUser } = meLid ? WABinary.jidDecode(meLid) : { user: null };
				const partitionDevices = () => {
					allRecipients.length = 0;
					meRecipients.length = 0;
					otherRecipients.length = 0;
					for (const { user, jid } of devices) {
						const isExactSenderDevice = jid === meId || (meLid && jid === meLid);
						if (isExactSenderDevice) continue;
						const isMe = user === mePnUser || user === meLidUser;
						const hasDevice = jid.includes(':');
						if (isSecret && !(!isMe && !hasDevice)) continue;
						if (protectedSend && !isMe && hasDevice) continue;
						if (meOnly && !isMe) continue;
						if (isMe) meRecipients.push(jid);
						else otherRecipients.push(jid);
						allRecipients.push(jid);
					}
				};
				partitionDevices();
				const isSelfChat =
					WABinary.areJidsSameUser(destinationJid, meId) ||
					(!!meLid && WABinary.areJidsSameUser(destinationJid, meLid));
				const requiresExternalRecipient =
					!isRetryResend &&
					!isSelfChat &&
					!isSecret &&
					!protectedSend &&
					!meOnly &&
					additionalAttributes?.['category'] !== 'peer';
				if (requiresExternalRecipient && otherRecipients.length === 0 && !isInterop) {
					const senderIdentity = WABinary.jidNormalizedUser(isLid && meLid ? meLid : meId);
					logger.warn(
						{ destinationJid, senderIdentity, cachedDeviceCount: devices.length },
						'private recipient missing from cached USync result; retrying device discovery without cache'
					);
					const freshDevices = await getUSyncDevices([senderIdentity, jid], false, false);
					devices.splice(0, devices.length, ...freshDevices);
					partitionDevices();
				}
				if (requiresExternalRecipient && otherRecipients.length === 0) {
					logger.error(
						{ destinationJid, deviceCount: devices.length, senderDeviceCount: meRecipients.length, isLid, isInterop },
						'USync did not resolve any recipient device for private message'
					);
					throw new Boom.Boom(`USync returned no recipient devices for private chat ${destinationJid}`, {
						statusCode: 502
					});
				}
				await assertSessions(allRecipients);
				const [
					{ nodes: meNodes, shouldIncludeDeviceIdentity: s1 },
					{ nodes: otherNodes, shouldIncludeDeviceIdentity: s2 }
				] = await Promise.all([

					createParticipantNodes(meRecipients, meMsg || message, extraAttrs),
					createParticipantNodes(otherRecipients, message, extraAttrs, meMsg)
				]);
				participants.push(...meNodes);
				participants.push(...otherNodes);
				if (meRecipients.length > 0 || otherRecipients.length > 0) {
					extraAttrs['phash'] = Utils.generateParticipantHashV2([...meRecipients, ...otherRecipients]);
				}
				shouldIncludeDeviceIdentity = shouldIncludeDeviceIdentity || s1 || s2;
			}
			if (isRetryResend) {
				const isParticipantLid = WABinary.isLidUser(participant.jid) || WABinary.isHostedLidUser(participant.jid);
				const isMe = WABinary.areJidsSameUser(participant.jid, isParticipantLid ? meLid : meId);
				let messageToSend = message;
				if (isGroup) {
					const selectiveInfo = await getSelectiveGroupMessage(msgId);
					if (selectiveInfo?.expires && selectiveInfo.expires < Date.now()) {
						logger.info({ msgId, participant: participant.jid, mode: selectiveInfo.mode }, 'blocked expired restricted group retry');
						return;
					}
					if (selectiveInfo) {
						const allowed = await isSelectiveRecipient(participant.jid, selectiveInfo);
						if (!allowed) {
							logger.info({ msgId, participant: participant.jid, mode: selectiveInfo.mode }, 'blocked selective group retry: participant is not authorized');
							return;
						}
						if (selectiveInfo.mode !== 'only') {
							const skdm = selectiveInfo.senderKeyDistributionMessage;
							if (!skdm) {
								logger.warn({ msgId, participant: participant.jid }, 'selective message has no stored SKDM; blocking retry');
								return;
							}
							messageToSend = {
								...message,
								senderKeyDistributionMessage: {
									groupId: destinationJid,
									axolotlSenderKeyDistributionMessage: skdm
								}
							};
						}
					}
				}
				const encodedMessageToSend = isMe
					? Utils.encodeWAMessage({
							deviceSentMessage: {
								destinationJid,
								message: messageToSend
							}
						})
					: Utils.encodeWAMessage(messageToSend);
				const { type, ciphertext: encryptedContent } = await signalRepository.encryptMessage({
					data: encodedMessageToSend,
					jid: participant.jid
				});
				binaryNodeContent.push({
					tag: 'enc',
					attrs: {
						v: '2',
						type,
						count: (participant.count ?? 0).toString()
					},
					content: encryptedContent
				});
			}
			if (participants.length) {
				if (additionalAttributes?.['category'] === 'peer') {
					const peerNode = participants[0]?.content?.[0];
					if (peerNode) {
						binaryNodeContent.push(peerNode);
					}
				} else if (isInterop) {

					const recipientNode = participants.find(p => WABinary.isInteropUser(p?.attrs?.jid));
					const encNode = (recipientNode ?? participants[0])?.content?.[0];
					if (encNode) {
						binaryNodeContent.push(encNode);
					}
				} else {
					binaryNodeContent.push({
						tag: 'participants',
						attrs: {},
						content: participants
					});
				}
			}
			stanza = {
				tag: 'message',
				attrs: {
					id: msgId,
					to: destinationJid,
					type: getTypeMessage(message),
					...(additionalAttributes || {})
				},
				content: binaryNodeContent
			};

			if (participant) {
				if (WABinary.isJidGroup(destinationJid)) {
					stanza.attrs.to = destinationJid;
					stanza.attrs.participant = participant.jid;
				} else if (WABinary.areJidsSameUser(participant.jid, meId)) {
					stanza.attrs.to = participant.jid;
					stanza.attrs.recipient = destinationJid;
				} else {
					stanza.attrs.to = participant.jid;
				}
			} else {
				stanza.attrs.to = destinationJid;
			}
			if (shouldIncludeDeviceIdentity) {
				stanza.content.push({
					tag: 'device-identity',
					attrs: {},
					content: Utils.encodeSignedDeviceIdentity(authState.creds.account, true)
				});
				logger.debug({ jid }, 'adding device identity');
			}

			if (isGroup && regexGroupOld.test(jid) && !message.reactionMessage) {
				stanza.content.push({
					tag: 'multicast',
					attrs: {}
				});
			}

			if (isStatus && statusPrivacy && !additionalAttributes?.edit) {
				stanza.content.push({
					tag: 'meta',
					attrs: { status_setting: statusPrivacy, session_scope: 'status' }
				});
			}
			if (
				!isNewsletter &&
				!isRetryResend &&
				reportingMessage?.messageContextInfo?.messageSecret &&
				reportingUtils.shouldIncludeReportingToken(reportingMessage)
			) {
				try {
					const encoded = Utils.encodeWAMessage(reportingMessage);
					const reportingKey = {
						id: msgId,
						fromMe: true,
						remoteJid: destinationJid,
						participant: participant?.jid
					};
					const reportingNode = await reportingUtils.getMessageReportingToken(
						encoded,
						reportingMessage,
						reportingKey
					);
					if (reportingNode) {
						stanza.content.push(reportingNode);
						logger.trace({ jid }, 'added reporting token to message');
					}
				} catch (error) {
					logger.warn({ jid, trace: error?.stack }, 'failed to attach reporting token');
				}
			}

			let didPushAdditional = false;
			if (!isNewsletter && buttonsNode) {
				const filteredButtons = WABinary.getBinaryFilteredButtons(additionalNodes ? additionalNodes : []);
				if (filteredButtons) {
					stanza.content.push(...additionalNodes);
					didPushAdditional = true;
				} else {
					stanza.content.push(buttonsNode);
				}
			}
			const isBotDestination =
				WABinary.isJidBot(destinationJid) ||
				WABinary.isJidMetaAI(destinationJid) ||
				WABinary.isJidMuseAI(destinationJid) ||
				destinationJid === WABinary.PSA_WID;
			if (AI && isBotDestination) {
				const alreadyHasBizBot =
					WABinary.getBinaryFilteredBizBot(additionalNodes || []) ||
					WABinary.getBinaryFilteredBizBot(stanza.content);
				if (!alreadyHasBizBot) {
					stanza.content.push({ tag: 'bot', attrs: { biz_bot: '1' } });
				}
			}

			const isPeerMessage = additionalAttributes?.['category'] === 'peer';
			const is1on1Send = !isGroup && !isRetryResend && !isStatus && !isNewsletter && !isPeerMessage;

			let tcTokenJid = destinationJid;
			if (is1on1Send && (WABinary.isPnUser(destinationJid) || WABinary.isHostedPnUser(destinationJid))) {
				try {
					tcTokenJid =
						(await signalRepository.lidMapping.getStoredLIDForPN(destinationJid)) || destinationJid;
				} catch (err) {
					logger.debug({ jid: destinationJid, err: err?.message }, 'using PN key for trusted-contact token lookup');
				}
			}
			const contactTcTokenData = is1on1Send ? await authState.keys.get('tctoken', [tcTokenJid]) : {};
			const existingTokenEntry = contactTcTokenData[tcTokenJid];
			let tcTokenBuffer = existingTokenEntry?.token;

			if (tcTokenBuffer?.length && tcTokenUtils.isTcTokenExpired(existingTokenEntry?.timestamp)) {
				logger.debug({ jid: destinationJid, timestamp: existingTokenEntry?.timestamp }, 'tctoken expired, clearing');
				tcTokenBuffer = undefined;
				const cleared =
					existingTokenEntry?.senderTimestamp !== undefined
						? { token: Buffer.alloc(0), senderTimestamp: existingTokenEntry.senderTimestamp }
						: null;
				try {
					await authState.keys.set({ tctoken: { [tcTokenJid]: cleared } });
				} catch (err) {
					logger.debug({ jid: destinationJid, err: err?.message }, 'failed to persist tctoken expiry cleanup');
				}
			}
			if (tcTokenBuffer?.length && sock.serverProps.privacyTokenOn1to1) {
				stanza.content.push({
					tag: 'tctoken',
					attrs: {},
					content: tcTokenBuffer
				});
			}

			if (is1on1Send && !tcTokenBuffer?.length) {
				try {
					const saltStore = await authState.keys.get('nct-salt', ['default']);
					const nctSalt = saltStore?.['default'];
					if (nctSalt?.length) {
						const recipientLid =
							WABinary.isLidUser(destinationJid) || WABinary.isHostedLidUser(destinationJid)
								? destinationJid
								: await signalRepository.lidMapping.getStoredLIDForPN(destinationJid);
						if (recipientLid) {
							const { createHmac } = nodeCrypto;
							const lidStr =
								WABinary.isLidUser(recipientLid) || WABinary.isHostedLidUser(recipientLid)
									? recipientLid
									: `${recipientLid.split('@')[0]}@lid`;
							const cs = createHmac('sha256', nctSalt).update(lidStr, 'utf8').digest();
							stanza.content.push({ tag: 'cstoken', attrs: {}, content: cs });
							logger.debug({ jid: destinationJid, lid: lidStr }, 'nct: attached cstoken');
						}
					}
				} catch (err) {
					logger.debug({ jid: destinationJid, err: err?.message }, 'nct: cstoken attach failed');
				}
			}
			if (additionalNodes && additionalNodes.length > 0 && !didPushAdditional) {
				stanza.content.push(...additionalNodes);
			};
			logger.debug({ msgId }, `sending message to ${participants.length} devices`);
			if (!readAttrs) await sendNode(stanza);

			if (originalMessage.messageContextInfo?.messageSecret) {
				setBotMessageSecret(msgId, originalMessage.messageContextInfo.messageSecret, destinationJid);
			}

			const isProtocolMsg = !!Utils.normalizeMessageContent(originalMessage)?.protocolMessage;
			const isBotOrPSA =
				destinationJid === WABinary.PSA_WID ||
				WABinary.isJidBot(destinationJid) ||
				WABinary.isJidMetaAI(destinationJid);
			if (
				is1on1Send &&
				!isProtocolMsg &&
				!isBotOrPSA &&
				tcTokenUtils.shouldSendNewTcToken(existingTokenEntry?.senderTimestamp) &&
				!inFlightTcTokenIssuance.has(tcTokenJid)
			) {
				inFlightTcTokenIssuance.add(tcTokenJid);
				const issueTimestamp = Utils.unixTimestampSeconds();
				const getPNForLID = signalRepository.lidMapping.getPNForLID.bind(signalRepository.lidMapping)
				;tcTokenUtils.resolveIssuanceJid(
					destinationJid,
					sock.serverProps.lidTrustedTokenIssueToLid,
					getLIDForPN,
					getPNForLID
				)
					.then(issueJid => issuePrivacyTokens([issueJid], issueTimestamp))
					.then(async result => {
						await tcTokenUtils.storeTcTokensFromIqResult({
							result,
							fallbackJid: tcTokenJid,
							keys: authState.keys,
							getLIDForPN
						});
						const currentData = await authState.keys.get('tctoken', [tcTokenJid]);
						const currentEntry = currentData[tcTokenJid];
						const indexWrite = await tcTokenUtils.buildMergedTcTokenIndexWrite(authState.keys, [tcTokenJid]);
						await authState.keys.set({
							tctoken: {
								[tcTokenJid]: {
									token: Buffer.alloc(0),
									...currentEntry,
									senderTimestamp: issueTimestamp
								},
								...indexWrite
							}
						});
					})
					.catch(err => {
						logger.debug({ jid: destinationJid, err: err?.message }, 'fire-and-forget tctoken issuance failed');
					})
					.finally(() => {
						inFlightTcTokenIssuance.delete(tcTokenJid);
					});
			}

			if (messageRetryManager && !participant) {
				messageRetryManager.addRecentMessage(destinationJid, msgId, originalMessage);
			}
			if (isInterop && !isRetryResend) {
				await trustInteropContact(destinationJid).catch(err => {
					logger.debug({ err, jid: destinationJid }, 'failed to trust interop contact');
				});
			}
		}, meId);
		if (readAttrs) return stanza;
		return msgId;
	};

	const getTypeMessage = msg => {
		const message = Utils.normalizeMessageContent(msg);
		if (message.pollCreationMessage || message.pollCreationMessageV2 || message.pollCreationMessageV3) {
			return 'poll';
		} else if (message.reactionMessage) {
			return 'reaction';
		} else if (message.eventMessage) {
			return 'event';
		} else if (getMediaType(message)) {
			return 'media';
		} else {
			return 'text';
		}
	};

	const getMediaType = message => {
		if (message.protocolMessage?.chatThemeSetting) {
			return 'chat_theme';
		} else if (message.imageMessage) {
			return 'image';
		} else if (message.stickerMessage) {
			return message.stickerMessage.isLottie ? '1p_sticker' : message.stickerMessage.isAvatar ? 'avatar_sticker' : 'sticker';
		} else if (message.videoMessage) {
			return message.videoMessage.gifPlayback ? 'gif' : 'video';
		} else if (message.audioMessage) {
			return message.audioMessage.ptt ? 'ptt' : 'audio';
		} else if (message.ptvMessage) {
			return 'ptv';
		} else if (message.albumMessage) {
			return 'collection';
		} else if (message.contactMessage) {
			return 'vcard';
		} else if (message.documentMessage) {
			return 'document';
		} else if (message.stickerPackMessage) {
			return 'sticker_pack';
		} else if (message.contactsArrayMessage) {
			return 'contact_array';
		} else if (message.messageHistoryBundle) {
			return 'group_history';
		} else if (message.locationMessage) {
			return 'location';
		} else if (message.liveLocationMessage) {
			return 'livelocation';
		} else if (message.listMessage) {
			return 'list';
		} else if (message.listResponseMessage) {
			return 'list_response';
		} else if (message.buttonsResponseMessage) {
			return 'buttons_response';
		} else if (message.orderMessage) {
			return 'order';
		} else if (message.productMessage) {
			return 'product';
		} else if (message.interactiveResponseMessage) {
			return 'native_flow_response';
		} else if (/https:\/\/wa\.me\/c\/\d+/.test(message.extendedTextMessage?.text)) {
			return 'cataloglink';
		} else if (/https:\/\/wa\.me\/p\/\d+\/\d+/.test(message.extendedTextMessage?.text)) {
			return 'productlink';
		} else if (message.extendedTextMessage?.matchedText || message.groupInviteMessage) {
			return 'url';
		};
	};

	const getButtonType = message => {
	  if (message.listMessage) {
      	return 'list';
      } else if (message.buttonsMessage) {
	    return 'buttons';
      } else if (message.interactiveMessage?.nativeFlowMessage) {
        const firstButtonName = message.interactiveMessage.nativeFlowMessage.buttons?.[0]?.name;
	    if (firstButtonName === 'review_and_pay') {
	      return 'review_and_pay';
	    } else if (firstButtonName === 'review_order') {
	      return 'review_order';
        } else if (firstButtonName === 'payment_info') {
		  return 'payment_info';
	    } else if (firstButtonName === 'payment_status') {
		  return 'payment_status';
	    } else if (firstButtonName === 'payment_method') {
		  return 'payment_method';
	    } else if (firstButtonName === 'pix') {
		  return 'pix';
	    } else if (firstButtonName === 'pay') {
		  return 'pay';
	    };
	    return 'native_flow';
      };
    };

    const getButtonArgs = message => {
      const nativeFlow = message.interactiveMessage?.carouselMessage ?? message.interactiveMessage?.nativeFlowMessage;
	  const firstButtonName = nativeFlow?.buttons?.[0]?.name;
      const nativeFlowSpecials = ['mpm', 'cta_catalog', 'send_location', 'call_permission_request', 'wa_payment_transaction_details', 'automated_greeting_message_view_catalog'];
	  if (nativeFlow && (firstButtonName === 'review_and_pay' || firstButtonName === 'payment_info')) {
	    return {
	      tag: 'biz',
		  attrs: { native_flow_name: firstButtonName === 'review_and_pay' ? 'order_details' : firstButtonName }
	    };
	  } else if (nativeFlow && nativeFlowSpecials.includes(firstButtonName)) {
	    return {
		  tag: 'biz',
		  attrs: {},
		  content: [{
			 tag: 'interactive',
			attrs: { type: 'native_flow', v: '1' },
			content: [{ tag: 'native_flow', attrs: { v: '2', name: firstButtonName }, }],
		  }],
	    };
      } else if (nativeFlow || message.buttonsMessage) {
	    return {
		  tag: 'biz',
		  attrs: {},
		  content: [{
			tag: 'interactive',
			attrs: { type: 'native_flow', v: '1' },
			content: [{ tag: 'native_flow', attrs: { v: '9', name: 'mixed' }, }],
	      }],
	    };
	  } else if (message.listMessage) {
	    return {
	      tag: 'biz',
		  attrs: {},
		  content: [{
		    tag: 'list',
		    attrs: { v: '2', type: 'product_list'},
		  }],
	    };
	  } else {
	    return null;
	  };
    };

    function ButtonsType(fullMsg) {
      const normalizedContent = Utils.normalizeMessageContent(fullMsg);
      const buttonType = getButtonType(normalizedContent);
      let additionalNodes;
      if (buttonType) {
	     const buttons = getButtonArgs(normalizedContent);
	     additionalNodes = buttons;
      };
      return additionalNodes;
    };

	const issuePrivacyTokens = async (jids, timestamp) => {
		const t = (timestamp ?? Utils.unixTimestampSeconds()).toString();
		const result = await query({
			tag: 'iq',
			attrs: {
				to: WABinary.S_WHATSAPP_NET,
				type: 'set',
				xmlns: 'privacy'
			},
			content: [
				{
					tag: 'tokens',
					attrs: {},
					content: jids.map(jid => ({
						tag: 'token',
						attrs: {
							jid: WABinary.jidNormalizedUser(jid),
							t,
							type: 'trusted_contact'
						}
					}))
				}
			]
		});
		return result;
	};
	const getPrivacyTokens = issuePrivacyTokens;
	const waUploadToServer = Utils.getWAUploadToServer(config, refreshMediaConn);
	const waitForMsgMediaUpdate = Utils.bindWaitForEvent(ev, 'messages.media-update');
	const messagesSock = {
		...sock,
		sendMessageFromContent: async (jid, content, options = {}) => {
			const fullMsg = Utils.generateWAMessageFromContent(jid, content, {
				userJid: authState.creds.me.id,
				messageId: options.messageId,
				timestamp: options.timestamp || new Date(),
				ephemeralExpiration: options.ephemeralExpiration
			});
			await relayMessage(jid, fullMsg.message, {
				messageId: fullMsg.key.id,
				useUserDevicesCache: options.useUserDevicesCache,
				useCachedGroupMetadata: options.useCachedGroupMetadata,
				additionalAttributes: options.additionalAttributes,
				additionalNodes: options.additionalNodes,
				groupHistoryRecipients: options.groupHistoryRecipients,
				groupHistoryDiagnostics: options.groupHistoryDiagnostics,
				selective: options.selective,
				only: options.only
			});
			await emitOwnMessage(fullMsg);
			return fullMsg;
		},
		issuePrivacyTokens,
		getPrivacyTokens,
		assertSessions,
		relayMessage,
		sendReceipt,
		sendReceipts,
		readMessages,
		refreshMediaConn,
		waUploadToServer,
		fetchPrivacySettings,
		sendPeerDataOperationMessage,
		createParticipantNodes,
		getUSyncDevices,
		messageRetryManager,
		updateMemberLabel,
		updateMediaMessage: async message => {
			const content = Utils.assertMediaContent(message.message);
			const mediaKey = content.mediaKey;
			const meId = authState.creds.me.id;
			const node = Utils.encryptMediaRetryRequest(message.key, mediaKey, meId);
			let error = undefined;
			await Promise.all([
				sendNode(node),
				waitForMsgMediaUpdate(async update => {
					const result = update.find(c => c.key.id === message.key.id);
					if (result) {
						if (result.error) {
							error = result.error;
						} else {
							try {
								const media = Utils.decryptMediaRetryData(result.media, mediaKey, result.key.id);
								if (media.result !== WAProto.proto.MediaRetryNotification.ResultType.SUCCESS) {
									const resultStr = WAProto.proto.MediaRetryNotification.ResultType[media.result];
									throw new Boom.Boom(`Media re-upload failed by device (${resultStr})`, {
										data: media,
										statusCode: Utils.getStatusCodeForMediaRetry(media.result) || 404
									});
								}
								content.directPath = media.directPath;
								content.url = Utils.getUrlFromDirectPath(content.directPath);
								logger.debug({ directPath: media.directPath, key: result.key }, 'media update successful');
							} catch (err) {
								error = err;
							}
						}
						return true;
					}
				})
			]);
			if (error) {
				throw error;
			}
			ev.emit('messages.update', [{ key: message.key, update: { message: message.message } }]);
			return message;
		},
		sendAlbumMessage: async (jid, opts = {}, opt = {}) => {
          if (typeof jid !== 'string') throw new TypeError(`jid must be string, received: ${jid} (${jid?.constructor?.name})`);
          const mediaArr = opts.media;
          if (!mediaArr || mediaArr.length < 2) throw new RangeError('Minimum 2 media');
          let contextInfo, i, m, imageCount = 0, videoCount = 0;
          for (i = 0; i < mediaArr.length; i++) {
            m = mediaArr[i];
            if (m.type === 'image') imageCount++; else if (m.type === 'video') videoCount++; else throw new TypeError(`medias[i].type must be "image" or "video", received: ${m.type} (${m.type?.constructor?.name})`);
            if (!m.data || (!m.data.url && !Buffer.isBuffer(m.data))) throw new TypeError(`medias[i].data must be object with url or buffer, received: ${m.data} (${m.data?.constructor?.name})`);
          };
          const caption = opts.text || opts.caption || '';
          const delay = Number(opts.delay) >= 0 ? opts.delay : 500;
          if (opt?.quoted) {
            const q = opt.quoted.key;
            contextInfo = { remoteJid: q.remoteJid, fromMe: q.fromMe, stanzaId: q.id, participant: q.participant || q.remoteJid, quotedMessage: opt.quoted.message };
          };
         const album = Utils.generateWAMessageFromContent(jid, { messageContextInfo: {}, albumMessage: { expectedImageCount: imageCount, expectedVideoCount: videoCount, ...(contextInfo && { contextInfo }), } }, {});
         await relayMessage(album.key.remoteJid, album.message, { messageId: album.key.id });
         for (i = 0; i < mediaArr.length; i++) {
          try {
            m = mediaArr[i];
            const mediaMessage = await Utils.generateWAMessage(album.key.remoteJid, { [m.type]: m.data, ...(i === 0 && caption ? { caption } : {}) }, { upload: waUploadToServer });
            mediaMessage.message.messageContextInfo = { messageAssociation: { associationType: 1, parentMessageKey: album.key } };
            await relayMessage(mediaMessage.key.remoteJid, mediaMessage.message, { messageId: mediaMessage.key.id });
            if (delay) await new Promise(r => setTimeout(r, delay));
          } catch (error) {
            logger.error({ err: error, albumId: album.key.id, mediaIndex: i }, 'album media send failed');
            throw error;
          }
         };
         return album;
        },
		sendMessage: async (jid, content, options = {}) => {

			const userJid = authState.creds.me.id;
			if (
				typeof content === 'object' &&
				'disappearingMessagesInChat' in content &&
				typeof content['disappearingMessagesInChat'] !== 'undefined' &&
				WABinary.isJidGroup(jid)
			) {
				const { disappearingMessagesInChat } = content;
				const value =
					typeof disappearingMessagesInChat === 'boolean'
						? disappearingMessagesInChat
							? WA_DEFAULT_EPHEMERAL
							: 0
						: disappearingMessagesInChat;
				await groupToggleEphemeral(jid, value);
			}
			else {
				let mediaHandle;
				const { ai, ...optionsWithoutAI } = options;
				const fullMsg = await Utils.generateWAMessage(jid, content, {
					logger,
					userJid,
					getUrlInfo: text =>
						linkPreview.getUrlInfo(text, {
							thumbnailWidth: linkPreviewImageThumbnailWidth,
							fetchOpts: {
							timeout: 3000,
							...(httpRequestOptions || {})
						},
							logger,
							uploadImage: generateHighQualityLinkPreview ? waUploadToServer : undefined
						}),
					getProfilePicUrl: sock.profilePictureUrl,
					getCallLink: sock.createCallLink,
					newsletter: WABinary.isJidNewsletter(jid),
					upload: async (encFilePath, opts) => {
						const up = await waUploadToServer(encFilePath, {
							...opts,
							newsletter: WABinary.isJidNewsletter(jid)
						});
						mediaHandle = up.handle;
						return up;
					},
					mediaCache: config.mediaCache,
					messageId: Utils.generateMessageIDV2(sock.user?.id),

					mediaAbProps: authState.creds.mediaAbProps,
					...optionsWithoutAI,
					options: {
						...(config.options || {}),
						...(optionsWithoutAI.options || {})
					}
				});
				if (!mediaHandle) {
					const msgContent = fullMsg.message;
					const msgTypes = ['audioMessage', 'imageMessage', 'videoMessage', 'documentMessage', 'stickerMessage'];
					for (const t of msgTypes) {
						if (msgContent?.[t]?._uploadHandle) {
							mediaHandle = msgContent[t]._uploadHandle;

							delete msgContent[t]._uploadHandle;
							break;
						}
					}
				}
				const isEventMsg = 'event' in content && !!content.event;
				const isDeleteMsg = 'delete' in content && !!content.delete;
				const isEditMsg = 'edit' in content && !!content.edit;
				const isPinMsg = 'pin' in content && !!content.pin;
				const isPollMessage = 'poll' in content && !!content.poll;
				const additionalAttributes = {};
				const additionalNodes = [];
				if (isDeleteMsg) {
					if (WABinary.isJidGroup(content.delete?.remoteJid) && !content.delete?.fromMe) {
						additionalAttributes.edit = '8';
					} else {
						additionalAttributes.edit = '7';
					}
					if (content.delete?.server_id) {
						additionalAttributes.server_id = String(content.delete.server_id);
					}
				} else if (isEditMsg) {
					additionalAttributes.edit = '1';
				} else if (isPinMsg) {
					additionalAttributes.edit = '2';
				} else if (isPollMessage) {
					additionalNodes.push({
						tag: 'meta',
						attrs: {
							polltype: 'creation'
						}
					});
				} else if (isEventMsg) {
					additionalNodes.push({
						tag: 'meta',
						attrs: {
							event_type: 'creation'
						}
					});
				}
				if (mediaHandle) {
					additionalAttributes['media_id'] = mediaHandle;
				}

				try {
					await relayMessage(jid, fullMsg.message, {
						messageId: fullMsg.key.id,
						useCachedGroupMetadata: options.useCachedGroupMetadata,
						additionalAttributes,
						statusJidList: options.statusJidList,
						statusPrivacy: options.statusPrivacy,
						additionalNodes,
						selective: options.selective,
						only: options.only,
						AI: ai || false
					});
				} catch (error) {
					logger.error(
						{ err: error, remoteJid: jid, messageId: fullMsg.key.id, isGroup: WABinary.isJidGroup(jid) },
						'message relay failed'
					);
					throw error;
				}

				await emitOwnMessage(fullMsg);
				return fullMsg;
			}
		},
		sendUpdateWallpaperGroup: async (jid, options = {}) => {
			if (!WABinary.isJidGroup(jid)) {
				throw new Boom.Boom('Group wallpaper can only be updated in a group chat', { statusCode: 400 });
			}
			if (!options || typeof options !== 'object' || Array.isArray(options)) {
				throw new TypeError('Wallpaper options must be an object');
			}
			const {
				image,
				color,
				palette,
				animatedWallpaperId,
				animatedWallpaper,
				dimLevel = 0,
				reset = false,
				useCachedGroupMetadata,
				only = {},
			} = options;
			const hasImage = image !== undefined && image !== null;
			const selectedColor = color ?? palette;
			const animatedId = animatedWallpaperId ?? animatedWallpaper?.id ?? animatedWallpaper?.animatedWallpaperId;
			const hasAnimatedWallpaper = animatedId !== undefined && animatedId !== null;
			const selectedDimLevel = animatedWallpaper?.dimLevel != null
				? animatedWallpaper.dimLevel
				: animatedWallpaper?.opacity != null
					? animatedWallpaper.opacity / 100
					: dimLevel;
			const normalizedDimLevel = Number(selectedDimLevel);
			if (!Number.isFinite(normalizedDimLevel) || normalizedDimLevel < 0 || normalizedDimLevel > 1) {
				throw new RangeError('dimLevel must be a number between 0 and 1');
			}
			const selectedOptions = [hasImage, selectedColor !== undefined, hasAnimatedWallpaper, reset].filter(Boolean).length;
			if (selectedOptions > 1) {
				throw new TypeError('Choose only one wallpaper type: image, color, animatedWallpaperId, or reset');
			}
			let theme;
			if (hasAnimatedWallpaper) {
				if (typeof animatedId !== 'string' || !animatedId.trim()) {
					throw new TypeError('animatedWallpaperId must be a non-empty string');
				}
				theme = {
					animatedWallpaper: {
						animatedWallpaperId: animatedId.trim(),
						dimLevel: normalizedDimLevel
					}
				};
			} else if (hasImage) {
				const requestOptions = {
					...(config.options || {}),
					timeout: config.options?.timeout ?? 30000
				};
				const imageBuffer = await resolveGroupWallpaperImage(image, requestOptions);
				if (!Buffer.isBuffer(imageBuffer) || imageBuffer.length === 0) {
					throw new TypeError('Wallpaper image must contain non-empty image data');
				}
				const uploaded = await uploadGroupWallpaper(imageBuffer, { refreshMediaConn, waUploadToServer, config, logger });
				theme = {
					customImage: {
						directPath: uploaded.directPath,
						mediaKey: uploaded.mediaKey,
						fileEncSha256: uploaded.fileEncSha256,
						fileSha256: uploaded.fileSha256,
						dimLevel: normalizedDimLevel
					}
				};
			} else {
				theme = createGroupWallpaperTheme(selectedColor, reset);
			}
			const content = {
				protocolMessage: {
					type: WAProto.proto.Message.ProtocolMessage.Type.CHAT_THEME_SETTING,
					chatThemeSetting: {
						settingTimestampMs: Date.now(),
						...theme
					}
				}
			};
			const fullMsg = Utils.generateWAMessageFromContent(jid, content, {
				userJid: authState.creds.me.id,
				messageId: Utils.generateMessageIDV2(authState.creds.me.id),
				timestamp: new Date()
			});
			await relayMessage(jid, fullMsg.message, {
				messageId: fullMsg.key.id,
				useCachedGroupMetadata,
				...(only.type && { only }),
			});
			await emitOwnMessage(fullMsg);
			return fullMsg;
		},
	};
	messagesSock.CFC = new CFC(messagesSock);
	return messagesSock;
};
