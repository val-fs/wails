import * as WAProto from '../../WAProto/index.js';
import * as Utils from './utils.js';
import * as WABinary from '../WABinary/index.js';
import * as Defaults from '../Defaults/index.js';

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { deflate, inflateSync } from 'node:zlib';
import { promisify } from 'node:util';

const deflateAsync = promisify(deflate);
const PARTICIPANT_JID_PATTERN = /^\d+(?:\.\d+)?(?::\d+)?@(s\.whatsapp\.net|lid)$/;

const createTimeoutSignal = (signal, timeoutMs) => {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
};

function createMessageAckWaiter(sock, messageId, stage, timeoutMs = 60000) {
  const ws = sock?.ws;
  const ev = sock?.ev;
  if (!ws || typeof ws.on !== 'function' || typeof ws.off !== 'function' || !ev || typeof ev.on !== 'function' || typeof ev.off !== 'function') {
    throw new Error('socket does not expose the WhatsApp ACK event stream');
  };

  const events = [`${Defaults.DEF_TAG_PREFIX}${messageId}`, 'CB:ack'];
  const listeners = [];
  let settled = false;
  let finish;
  let timer;

  const onConnectionUpdate = update => {
    if (update?.connection !== 'close') return;
    finish(update.lastDisconnect?.error || new Error(`Connection closed while waiting for WhatsApp ACK for ${stage} ${messageId}`));
  };

  const cleanup = () => {
    clearTimeout(timer);
    for (const [eventName, listener] of listeners) ws.off(eventName, listener);
    listeners.length = 0;
    ev.off('connection.update', onConnectionUpdate);
  };

  const promise = new Promise((resolve, reject) => {
    finish = (error, node) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve(node);
    };

    const inspect = node => {
      const attrs = node?.attrs || {};
      if (node?.tag !== 'ack' || attrs.id !== messageId) return;
      if (attrs.error || attrs.type === 'error') {
        const error = new Error(`WhatsApp rejected group-history ${stage} ${messageId} (${attrs.error || attrs.type})`);
        error.code = attrs.error || attrs.type;
        error.stage = stage;
        error.ack = attrs;
        finish(error);
        return;
      };
      finish(null, node);
    };

    for (const eventName of events) {
      const listener = inspect;
      ws.on(eventName, listener);
      listeners.push([eventName, listener]);
    };
    ev.on('connection.update', onConnectionUpdate);
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        const error = new Error(`Timed out waiting for WhatsApp ACK for ${stage} ${messageId} after ${timeoutMs}ms`);
        error.code = 'WHATSAPP_ACK_TIMEOUT';
        error.stage = stage;
        error.timeoutMs = timeoutMs;
        finish(error);
      }, timeoutMs);
    }
  });

  promise.catch(() => {});
  return {
    promise,
    cancel(error) {
      finish?.(error || new Error(`ACK wait cancelled for group-history ${stage} ${messageId}`));
    },
  };
};

async function sendAndConfirmNative(sock, jid, content, options, stage) {
  const messageId = options.messageId || newId();
  const timeoutMs = Number.isSafeInteger(options.ackTimeoutMs) && options.ackTimeoutMs > 0 ? options.ackTimeoutMs : 60000;
  const waiter = createMessageAckWaiter(sock, messageId, stage, timeoutMs);
  try {
    const [result, ack] = await Promise.all([
      sock.sendMessageFromContent(jid, content, { ...options, messageId }),
      waiter.promise
    ]);
    return { result, ack };
  } catch (error) {
    waiter.cancel(error);
    throw error;
  };
};

const newId = () => Utils.generateMessageIDV2();
const sha256 = data => crypto.createHash('sha256').update(data).digest();

function assertString(value, name) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new TypeError(`${name} must be a non-empty string`);
  };
};

function assertParticipantJid(value, name = 'participant') {
  if (typeof value !== 'string' || !PARTICIPANT_JID_PATTERN.test(value)) {
    throw new TypeError(`${name} must be a numeric JID ending in @s.whatsapp.net or @lid`);
  };
  return value;
};

function assertTimestamp(value) {
  const timestamp = Number(value);
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0) {
    throw new TypeError('timestamp must be a positive Unix timestamp in seconds');
  };
};

async function encodeGroupHistory(messages, outOfWindowPinnedMessages = []) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new Error('at least one history message is required');
  };
  if (!Array.isArray(outOfWindowPinnedMessages)) {
    throw new TypeError('outOfWindowPinnedMessages must be an array');
  };

  const serialized = Buffer.from(WAProto.proto.GroupHistory.encode({
    messages,
    ...(outOfWindowPinnedMessages.length ? { outOfWindowPinnedMessages } : {}),
  }).finish());
  const compressed = Buffer.from(await deflateAsync(serialized));
  return { serialized, compressed };
};

function encryptMedia(serialized) {
  const mediaKey = crypto.randomBytes(32);
  const expanded = Buffer.from(crypto.hkdfSync('sha256', mediaKey, Buffer.alloc(0), Buffer.from('Group History'), 112));
  const iv = expanded.subarray(0, 16);
  const cipherKey = expanded.subarray(16, 48);
  const macKey = expanded.subarray(48, 80);
  const cipher = crypto.createCipheriv('aes-256-cbc', cipherKey, iv);
  const ciphertext = Buffer.concat([cipher.update(serialized), cipher.final()]);
  const mac = crypto.createHmac('sha256', macKey).update(Buffer.concat([iv, ciphertext])).digest().subarray(0, 10);
  const encrypted = Buffer.concat([ciphertext, mac]);

  return {
    mediaKey,
    encrypted,
    fileSha256: sha256(serialized),
    fileEncSha256: sha256(encrypted)
  };
};

async function verifyUploadedBundle(upload, encrypted, expectedMessageCount, timeoutMs = 20000, requestOptions = {}) {
  if (typeof upload?.directPath !== 'string' || !upload.directPath.startsWith('/')) {
    throw new Error('Cannot verify group-history upload: invalid directPath');
  };

  const downloadUrl = Utils.getUrlFromDirectPath(upload.directPath);
  let response;
  try {
    response = await globalThis.fetch(downloadUrl, {
      dispatcher: requestOptions?.dispatcher,
      signal: createTimeoutSignal(requestOptions?.signal, timeoutMs)
    });
  } catch (cause) {
    const error = new Error(`group-history CDN read-back failed: ${cause?.message || cause}`);
    error.code = 'GROUP_HISTORY_READBACK_FAILED';
    error.cause = cause;
    throw error;
  };

  if (!response.ok) {
    await response.body?.cancel?.().catch?.(() => {});
    const error = new Error(`group-history CDN read-back returned HTTP ${response.status}`);
    error.code = 'GROUP_HISTORY_READBACK_HTTP_ERROR';
    error.statusCode = response.status;
    throw error;
  };

  const expectedLength = encrypted.encrypted.length;
  const contentLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > expectedLength) {
    await response.body?.cancel?.();
    const error = new Error(`group-history CDN response exceeds expected size: ${contentLength} bytes`);
    error.code = 'GROUP_HISTORY_READBACK_SIZE_MISMATCH';
    throw error;
  }
  const chunks = [];
  let downloadedLength = 0;
  if (response.body) {
    const reader = response.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        downloadedLength += value.byteLength;
        if (downloadedLength > expectedLength) {
          try {
            await reader.cancel();
          } catch {}
          const error = new Error(`group-history CDN response exceeds expected size: ${downloadedLength} bytes`);
          error.code = 'GROUP_HISTORY_READBACK_SIZE_MISMATCH';
          throw error;
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock();
    }
  }
  const downloaded = Buffer.concat(chunks, downloadedLength);
  if (downloaded.length !== expectedLength) {
    const error = new Error(
      `group-history CDN size mismatch: uploaded ${encrypted.encrypted.length} bytes, downloaded ${downloaded.length}`
    );
    error.code = 'GROUP_HISTORY_READBACK_SIZE_MISMATCH';
    throw error;
  };

  const downloadedEncSha256 = sha256(downloaded);
  if (!crypto.timingSafeEqual(downloadedEncSha256, encrypted.fileEncSha256)) {
    const error = new Error('group-history CDN ciphertext SHA-256 does not match fileEncSha256');
    error.code = 'GROUP_HISTORY_READBACK_ENC_HASH_MISMATCH';
    throw error;
  };

  const expanded = Buffer.from(crypto.hkdfSync('sha256', encrypted.mediaKey, Buffer.alloc(32), Buffer.from('Group History'), 112));
  const iv = expanded.subarray(0, 16);
  const cipherKey = expanded.subarray(16, 48);
  const macKey = expanded.subarray(48, 80);
  const ciphertext = downloaded.subarray(0, -10);
  const receivedMac = downloaded.subarray(-10);
  const expectedMac = crypto.createHmac('sha256', macKey).update(iv).update(ciphertext).digest().subarray(0, 10);

  if (!crypto.timingSafeEqual(receivedMac, expectedMac)) {
    const error = new Error('group-history CDN file MAC verification failed');
    error.code = 'GROUP_HISTORY_READBACK_MAC_MISMATCH';
    throw error;
  };

  let plaintext;
  try {
    const decipher = crypto.createDecipheriv('aes-256-cbc', cipherKey, iv);
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch (cause) {
    const error = new Error(`group-history CDN file AES-CBC decryption failed: ${cause?.message || cause}`);
    error.code = 'GROUP_HISTORY_READBACK_DECRYPT_FAILED';
    error.cause = cause;
    throw error;
  };

  if (!crypto.timingSafeEqual(sha256(plaintext), encrypted.fileSha256)) {
    const error = new Error('group-history plaintext SHA-256 does not match fileSha256');
    error.code = 'GROUP_HISTORY_READBACK_PLAIN_HASH_MISMATCH';
    throw error;
  };

  let decoded;
  let inflated;
  try {
    inflated = inflateSync(plaintext);
    decoded = WAProto.proto.GroupHistory.decode(inflated);
  } catch (cause) {
    const error = new Error(`group-history compressed protobuf read-back failed: ${cause?.message || cause}`);
    error.code = 'GROUP_HISTORY_READBACK_PROTOBUF_INVALID';
    error.cause = cause;
    throw error;
  };

  if ((decoded.messages || []).length !== expectedMessageCount) {
    const error = new Error(
      `group-history protobuf message count mismatch: expected ${expectedMessageCount}, decoded ${(decoded.messages || []).length}`
    );
    error.code = 'GROUP_HISTORY_READBACK_MESSAGE_COUNT_MISMATCH';
    throw error;
  };

  return {
    downloaded: true,
    bytes: downloaded.length,
    inflatedBytes: inflated.length,
    compression: 'zlib-deflate',
    encryptedHash: true,
    mac: true,
    decrypted: true,
    plaintextHash: true,
    protobuf: true,
    messages: decoded.messages.length
  };
};

async function normalizeJidForGroup(sock, jid, addressingMode, { required = false } = {}) {
  if (typeof jid !== 'string' || !jid.includes('@')) return jid;

  const normalized = WABinary.jidNormalizedUser(jid) || jid;
  const mapping = sock.signalRepository?.lidMapping;

  if (addressingMode === 'lid' && (WABinary.isPnUser(normalized) || WABinary.isHostedPnUser(normalized))) {
    const mapped =
      (await mapping?.getStoredLIDForPN?.(normalized)) ||
      (await mapping?.getLIDForPN?.(normalized));
    if (mapped) return WABinary.jidNormalizedUser(mapped) || mapped;
    if (required) {
      throw new Error(`Cannot resolve ${normalized} to its LID for this LID-addressed group`);
    };
  } else if (addressingMode !== 'lid' && (WABinary.isLidUser(normalized) || WABinary.isHostedLidUser(normalized))) {
    const mapped = await mapping?.getPNForLID?.(normalized);
    if (mapped) return WABinary.jidNormalizedUser(mapped) || mapped;
    if (required) {
      throw new Error(`Cannot resolve ${normalized} to its phone-number JID for this group`);
    };
  };

  return normalized;
};

async function getJidIdentityAliases(sock, jid) {
  if (typeof jid !== 'string' || !jid.includes('@')) return new Set();

  const normalized = WABinary.jidNormalizedUser(jid) || jid;
  const aliases = new Set([normalized]);
  const mapping = sock.signalRepository?.lidMapping;

  try {
    if (WABinary.isPnUser(normalized) || WABinary.isHostedPnUser(normalized)) {
      const lid =
        (await mapping?.getStoredLIDForPN?.(normalized)) ||
        (await mapping?.getLIDForPN?.(normalized));
      const normalizedLid = lid && (WABinary.jidNormalizedUser(lid) || lid);
      if (normalizedLid) aliases.add(normalizedLid);
    } else if (WABinary.isLidUser(normalized) || WABinary.isHostedLidUser(normalized)) {
      const pn = await mapping?.getPNForLID?.(normalized);
      const normalizedPn = pn && (WABinary.jidNormalizedUser(pn) || pn);
      if (normalizedPn) aliases.add(normalizedPn);
    }
  } catch {};

  return aliases;
}

function participantMatchesJids(participant, candidateJids) {
  const participantJids = [participant?.id, participant?.lid, participant?.phoneNumber].filter(Boolean);
  return participantJids.some(jid => {
    const normalized = WABinary.jidNormalizedUser(jid) || jid;
    return candidateJids.has(normalized);
  });
};

function participantAddressInMode(participant, addressingMode) {
  const candidates = addressingMode === 'lid'
    ? [participant?.id, participant?.lid]
    : [participant?.id, participant?.phoneNumber];

  return candidates.find(jid => {
    if (typeof jid !== 'string') return false;
    return addressingMode === 'lid'
      ? WABinary.isLidUser(jid) || WABinary.isHostedLidUser(jid)
      : WABinary.isPnUser(jid) || WABinary.isHostedPnUser(jid);
  }) || null;
}

async function prepareImageMessage(sock, source) {
  if (source && typeof source === 'object' && !Buffer.isBuffer(source)) {
    if (source.directPath || source.url) return source;
    throw new Error('imageMessage object must have directPath/url');
  };

  let buffer;
  if (Buffer.isBuffer(source)) {
    buffer = source;
  } else if (typeof source === 'string') {
    if (/^https?:\/\//i.test(source)) {
      const response = await globalThis.fetch(source, {
        dispatcher: sock.requestOptions?.dispatcher,
        signal: createTimeoutSignal(sock.requestOptions?.signal, 20000)
      });
      if (!response.ok) {
        await response.body?.cancel?.().catch?.(() => {});
        throw new Error(`fetch image failed: HTTP ${response.status}`);
      }
      const configuredMaxSize = Number(sock.maxMediaDownloadSize);
      const maxSize = Number.isSafeInteger(configuredMaxSize) && configuredMaxSize > 0 ? configuredMaxSize : 25 * 1024 * 1024;
      buffer = await Utils.readResponseBody(response, maxSize);
    } else {
      buffer = await fs.readFile(source);
    };
  } else {
    throw new TypeError('image source must be a path, URL, Buffer, or imageMessage object');
  };

  const prepared = await Utils.prepareWAMessageMedia(
    { image: buffer },
    { upload: sock.waUploadToServer }
  );
  if (!prepared?.imageMessage) throw new Error('Utils.prepareWAMessageMedia failed');
  return prepared.imageMessage;
};

function decorateMessage(info, builder) {
  const methods = {
    addText: (...args) => builder.addText(...args),
    addImage: (...args) => builder.addImage(...args),
    addRaw: (...args) => builder.addRaw(...args),
    addReaction: (emoji, options) => builder.addReaction(info, emoji, options),
    send: (...args) => builder.send(...args)
  };

  for (const [key, fn] of Object.entries(methods)) {
    Object.defineProperty(info, key, { value: fn, enumerable: false, configurable: true });
  };
  Object.defineProperty(info, 'builder', { value: builder, enumerable: false, configurable: true });
  return info;
};

async function sendBundle(sock, groupJid, messages, targetJid, options = {}) {
  assertString(groupJid, 'groupJid');
  assertString(targetJid, 'targetJid');
  if (!groupJid.endsWith('@g.us')) throw new TypeError('groupJid must end with @g.us');
  if (!Array.isArray(messages) || messages.length === 0) throw new Error('messages must be a non-empty array');
  const requiredTransport = [
    ['waUploadToServer', sock.waUploadToServer],
    ['getUSyncDevices', sock.getUSyncDevices],
    ['assertSessions', sock.assertSessions],
    ['createParticipantNodes', sock.createParticipantNodes],
    ['sendNode', sock.sendNode],
    ['encryptGroupMessage', sock.signalRepository?.encryptGroupMessage]
  ];
  const missingTransport = requiredTransport.filter(([, method]) => typeof method !== 'function').map(([name]) => name);
  if (missingTransport.length) {
    throw new Error(`CFC native group-history transport is incomplete: ${missingTransport.join(', ')}`);
  };

  const groupMetadata = await sock.groupMetadata(groupJid);
  if (!groupMetadata) throw new Error(`could not load group metadata for ${groupJid}`);
  const addressingMode = groupMetadata.addressingMode || 'lid';
  const participants = groupMetadata.participants || [];

  const rawTarget = WABinary.jidNormalizedUser(targetJid) || targetJid;
  const directTargetAliases = new Set([rawTarget]);
  let targetParticipant = participants.find(participant => participantMatchesJids(participant, directTargetAliases));
  if (!targetParticipant) {
    const mappedTargetAliases = await getJidIdentityAliases(sock, targetJid);
    targetParticipant = participants.find(participant => participantMatchesJids(participant, mappedTargetAliases));
  };
  if (!targetParticipant) {
    throw new Error(`history receiver ${rawTarget} is not a current participant of ${groupJid}`);
  };

  const normalizedTarget = participantAddressInMode(targetParticipant, addressingMode)
    || await normalizeJidForGroup(sock, targetJid, addressingMode, { required: true });

  const me = sock.authState?.creds?.me || {};
  const directSelfAliases = new Set([me.id, me.lid].filter(Boolean).map(jid => WABinary.jidNormalizedUser(jid) || jid));
  let selfParticipant = participants.find(participant => participantMatchesJids(participant, directSelfAliases));
  if (!selfParticipant) {
    const mappedSelfAliases = new Set();
    for (const jid of [me.id, me.lid].filter(Boolean)) {
      const aliases = await getJidIdentityAliases(sock, jid);
      for (const alias of aliases) mappedSelfAliases.add(alias);
    };
    selfParticipant = participants.find(participant => participantMatchesJids(participant, mappedSelfAliases));
  };
  if (!selfParticipant) {
    throw new Error(
      `could not match the connected account to a participant of ${groupJid}; verify group membership and the account PN/LID mapping`
    );
  };
  if (targetParticipant === selfParticipant) {
    throw new Error('Cannot share group history with this account itself');
  };

  const senderIsAdmin = selfParticipant.admin === 'admin' || selfParticipant.admin === 'superadmin';
  const membersMayShare =
    groupMetadata.memberShareHistoryMode === 'all_member_share' ||
    groupMetadata.memberShareHistoryMode === 'all_member_share_toggle_on';
  if (!senderIsAdmin && !(membersMayShare && groupMetadata.memberAddMode === true && groupMetadata.joinApprovalMode !== true)) {
    throw new Error('this account is not eligible to share group history under the current group permissions');
  };

  const prepareHistoryMessages = (entries, label) => {
    if (!Array.isArray(entries)) {
      throw new TypeError(`${label} must be an array`);
    };

    return entries.map((item, index) => {
      if (!item || typeof item !== 'object' || !item.key || !item.message) {
        throw new TypeError(`${label}[${index}] must contain a key and a message`);
      };

      return {
        ...item,
        key: { ...item.key, remoteJid: groupJid },
        ...(Array.isArray(item.reactions)
          ? {
              reactions: item.reactions.map(reaction => ({
                ...reaction,
                key: { ...(reaction.key || {}), remoteJid: groupJid }
              }))
            }
          : {})
      };
    });
  };

  const historyMessages = prepareHistoryMessages(messages, 'messages');
  const outOfWindowPinnedMessages = options.outOfWindowPinnedMessages ?? [];
  const preparedPinnedMessages = prepareHistoryMessages(outOfWindowPinnedMessages, 'outOfWindowPinnedMessages');
  const { serialized, compressed } = await encodeGroupHistory(historyMessages, preparedPinnedMessages);
  const encrypted = encryptMedia(compressed);

  const tempFile = path.join(os.tmpdir(), `wails-cfc-${crypto.randomBytes(8).toString('hex')}.enc`);
  let upload;
  try {
    await fs.writeFile(tempFile, encrypted.encrypted);
    upload = await sock.waUploadToServer(tempFile, {
      mediaType: 'group-history',
      fileEncSha256B64: encrypted.fileEncSha256.toString('base64'),
      timeoutMs: 60000
    });
  } finally {
    await fs.unlink(tempFile).catch(() => {});
  };

  if (!upload?.directPath) throw new Error('group-history upload failed: directPath is empty');

  const uploadVerification = options.verifyUpload === true
    ? await verifyUploadedBundle(
        upload,
        encrypted,
        historyMessages.length,
        Number.isSafeInteger(options.verifyUploadTimeoutMs) && options.verifyUploadTimeoutMs > 0
          ? options.verifyUploadTimeoutMs
          : 20000,
        sock.requestOptions
      )
    : undefined;

  const oldestTimestamp = historyMessages.reduce(
    (oldest, message) => Math.min(oldest, Number(message.messageTimestamp)),
    Number.POSITIVE_INFINITY
  );
  const oldestPinnedTimestamp = preparedPinnedMessages.reduce(
    (oldest, message) => Math.min(oldest, Number(message.messageTimestamp)),
    Number.POSITIVE_INFINITY
  );
  if (!Number.isSafeInteger(oldestTimestamp) || oldestTimestamp <= 0) {
    throw new Error('history messages contain an invalid messageTimestamp');
  };
  const oldestBundleTimestamp = Math.min(oldestTimestamp, oldestPinnedTimestamp);

  const metadata = {
    historyReceivers: [normalizedTarget],
    nonHistoryReceivers: [],
    messageCount: historyMessages.length,
    oldestMessageTimestampInWindow: oldestTimestamp,
    oldestMessageTimestampInBundle: oldestBundleTimestamp
  };

  const uploadedTimestamp = Number(upload.mediaKeyTimestamp ?? upload.ts);
  const mediaKeyTimestamp = Number.isSafeInteger(uploadedTimestamp) && uploadedTimestamp > 0
    ? uploadedTimestamp
    : Utils.unixTimestampSeconds();

  const bundleMessage = {
    messageHistoryBundle: {
      mimetype: 'application/protobuf',
      fileSha256: encrypted.fileSha256,
      mediaKey: encrypted.mediaKey,
      fileEncSha256: encrypted.fileEncSha256,
      directPath: upload.directPath,
      mediaKeyTimestamp,
      messageHistoryMetadata: metadata
    },
    messageContextInfo: { messageSecret: crypto.randomBytes(32) }
  };

  if (typeof sock.sendMessageFromContent !== 'function') {
    throw new Error('CFC requires the native sendMessageFromContent transport');
  };

  const messageId = options.messageId || newId();
  const senderIdentity = addressingMode === 'lid' && me.lid ? me.lid : me.id;
  const groupHistoryDiagnostics = {};
  const { result: bundleResult, ack: bundleAck } = await sendAndConfirmNative(
    sock,
    groupJid,
    bundleMessage,
    {
      messageId,
      useUserDevicesCache: false,
      useCachedGroupMetadata: false,
      additionalAttributes: { addressing_mode: addressingMode },
      groupHistoryRecipients: [normalizedTarget],
      groupHistoryDiagnostics
    },
    'bundle'
  );

  const publishedMessageId = bundleResult?.key?.id || messageId;

  let noticeId;
  let noticeError;
  if (options.sendNotice !== false) {
    if (typeof sock.sendMessageFromContent !== 'function') {
      throw new Error('CFC requires the native sendMessageFromContent transport');
    };
    try {
      const { result: notice } = await sendAndConfirmNative(
        sock,
        groupJid,
        { messageHistoryNotice: { messageHistoryMetadata: metadata } },
        {
          useUserDevicesCache: false,
          useCachedGroupMetadata: false,
          additionalAttributes: { addressing_mode: addressingMode },
          additionalNodes: [{ tag: 'meta', attrs: { appdata: 'group_history' } }]
        },
        'notice'
      );
      noticeId = notice?.key?.id;
      if (!noticeId) throw new Error('Native group-history notice did not return a message id');
    } catch (error) {
      noticeError = error?.message || String(error);
      throw Object.assign(new Error(`Group-history bundle was submitted but its group notice failed: ${noticeError}`), {
        code: 'GROUP_HISTORY_NOTICE_FAILED',
        noticeError,
        bundleId: publishedMessageId
      });
    };
  };

  return {
    ok: true,
    id: publishedMessageId,
    ...(noticeId ? { noticeId } : {}),
    ...(noticeError ? { noticeError } : {}),
    group: groupJid,
    target: normalizedTarget,
    historyReceivers: [normalizedTarget],
    nonHistoryReceivers: [],
    messages: historyMessages.length,
    customParticipants: [...new Set(historyMessages.map(message => message.participant || message.key?.participant).filter(Boolean))],
    participantJidsPreserved: true,
    upload: upload.directPath,
    serialized: serialized.length,
    compressed: compressed.length,
    encrypted: encrypted.encrypted.length,
    sender: senderIdentity,
    bundleTransport: 'native-relayMessage-groupHistoryRecipients',
    senderKeyFanout: {
      groupDeviceCount: groupHistoryDiagnostics.groupDeviceCount || 0,
      targetAliases: groupHistoryDiagnostics.targetAliases || [],
      targetCandidateDevices: groupHistoryDiagnostics.targetCandidateDevices || [],
      senderKeyRecipients: groupHistoryDiagnostics.senderKeyRecipients || [],
      distributionNodeJids: groupHistoryDiagnostics.distributionNodeJids || [],
      distributionNodeCount: groupHistoryDiagnostics.distributionNodeCount || 0,
      senderKeyRotated: groupHistoryDiagnostics.senderKeyRotated === true,
      senderKeyMemoryReset: groupHistoryDiagnostics.senderKeyMemoryReset === true,
      forceSessionRefresh: groupHistoryDiagnostics.forceSessionRefresh === true,
      sessionValidation: groupHistoryDiagnostics.sessionValidation || 'cache-aware'
    },
    ...(uploadVerification ? { uploadVerification } : {}),
    transportSubmitted: true,
    acknowledgement: { bundle: bundleAck?.attrs || null, notice: noticeId ? 'confirmed' : 'not-sent' }
  };
};

export class CFC {
  constructor(sock) {
    if (!sock) throw new Error('socket must be provided');
    this.sock = sock;
  };

  builder() {
    return new CFCBuilder(this.sock);
  };

  async send(groupJid, targetJid, messages, options) {
    return sendBundle(this.sock, groupJid, messages, targetJid, options);
  };
};

class CFCBuilder {
  constructor(sock) {
    if (!sock) throw new Error('socket must be provided');
    this.sock = sock;
    this.messages = [];
    this.byId = new Map();
  };

  _quoteContext(quoted) {
    if (!quoted) return undefined;

    if (typeof quoted === 'string') {
      const found = this.byId.get(quoted);
      if (!found) throw new Error(`quoted messageId does not exist in builder: ${quoted}`);
      return {
        stanzaId: quoted,
        participant: found.key.participant,
        quotedMessage: found.message
      };
    };

    const key = quoted.key || {};
    const id = key.id || quoted.id;
    let participant = key.participant || quoted.participant;
    let message = quoted.message;

    if (id && this.byId.has(id)) {
      const found = this.byId.get(id);
      participant = participant || found.key.participant;
      message = message || found.message;
    };

    if (!id || !participant || !message) {
      throw new Error('quoted must contain id, participant and message, or a messageId from this builder');
    };

    return { stanzaId: id, participant, quotedMessage: message };
  };

  addRaw({ participant, timestamp, message, fromMe = false, messageId, pushName } = {}) {
    assertParticipantJid(participant);
    assertTimestamp(timestamp);
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      throw new TypeError('message must be a WAProto.proto.Message object');
    };
    if ('fromMe' in message || 'participant' in message || 'messageTimestamp' in message) {
      throw new Error('fromMe, participant and messageTimestamp must be top-level WebMessageInfo fields');
    };

    const id = messageId || newId();
    if (this.byId.has(id)) throw new Error(`duplicate messageId in CFC builder: ${id}`);

    const info = {
      key: { remoteJid: null, fromMe: !!fromMe, id, participant },
      message,
      messageTimestamp: Number(timestamp),
      participant,
      pushName,
      status: 2
    };

    this.messages.push(info);
    this.byId.set(id, info);
    return decorateMessage(info, this);
  }

  addText(text, { participant, timestamp, fromMe = false, messageId, pushName, quoted = null, mentions = [] } = {}) {
    if (typeof text !== 'string') throw new TypeError('text must be a string');
    if (!Array.isArray(mentions)) throw new TypeError('mentions must be an array');
    for (const jid of mentions) assertParticipantJid(jid, 'mention JID');

    const message = { extendedTextMessage: { text } };
    const contextInfo = {};
    if (quoted) Object.assign(contextInfo, this._quoteContext(quoted));
    if (mentions.length) contextInfo.mentionedJid = [...new Set(mentions)];
    if (Object.keys(contextInfo).length) message.extendedTextMessage.contextInfo = contextInfo;

    return this.addRaw({ participant, timestamp, fromMe, messageId, pushName, message });
  };

  async addImage(source, { participant, timestamp, fromMe = false, messageId, pushName, caption, quoted = null } = {}) {
    const imageMessage = { ...(await prepareImageMessage(this.sock, source)) };
    if (typeof caption === 'string') imageMessage.caption = caption;
    if (quoted) imageMessage.contextInfo = { ...(imageMessage.contextInfo || {}), ...this._quoteContext(quoted) };
    return this.addRaw({
      participant,
      timestamp,
      fromMe,
      messageId,
      pushName,
      message: { imageMessage }
    });
  };

  addReaction(target, emoji, { participant, timestamp, fromMe = false, messageId } = {}) {
    if (typeof emoji !== 'string' || !emoji) throw new TypeError('reaction emoji must be a non-empty string');
    assertParticipantJid(participant);
    assertTimestamp(timestamp);

    const info = typeof target === 'string' ? this.byId.get(target) : target;
    if (!info?.key?.id || !info.message) throw new Error('reaction target does not exist in this builder');

    const reaction = {
      key: {
        remoteJid: info.key.remoteJid,
        fromMe: !!fromMe,
        id: messageId || newId(),
        participant
      },
      text: emoji,
      senderTimestampMs: Number(timestamp) * 1000,
      unread: false
    };

    if (!Array.isArray(info.reactions)) info.reactions = [];
    info.reactions.push(reaction);
    return decorateMessage(info, this);
  };

  build() {
    return [...this.messages];
  };

  materialize(groupJid) {
    return [...this.messages].reverse().map(message => {
      const materialized = {
        ...message,
        key: { ...message.key, remoteJid: groupJid }
      };
      const reactionKey = materialized.message?.reactionMessage?.key;
      if (reactionKey) reactionKey.remoteJid = groupJid;
      return materialized;
    });
  };

  async send(groupJid, targetJid, options) {
    assertString(groupJid, 'groupJid');
    assertString(targetJid, 'targetJid');
    return sendBundle(this.sock, groupJid, this.materialize(groupJid), targetJid, options);
  };
};
