import { aesDecryptGCM } from './crypto.js';
import { hkdfSync } from 'node:crypto';
import { proto } from '../../WAProto/index.js';
export { decodeDecryptedMsmsgMessage, decryptMsmsgBotMessage, parseUnifiedResponseData, decodeUnifiedResponseInPlace, textFromUnifiedResponse, textFromRichResponse, extractMetaAiText };

const BOT_MESSAGE_INFO = 'Bot Message';
const KEY_LENGTH = 32;
const hkdf32 = (key, info) => Buffer.from(hkdfSync('sha256', toBuffer(key), Buffer.alloc(0), typeof info === 'string' ? Buffer.from(info) : toBuffer(info), KEY_LENGTH));

const unpadRandomMax16 = value => {
	const bytes = new Uint8Array(value);
	if (!bytes.length) {
		throw new Error('unpadPkcs7 given empty bytes');
	}
	const padLength = bytes[bytes.length - 1];
	if (padLength > bytes.length) {
		throw new Error(`unpad given ${bytes.length} bytes, but pad is ${padLength}`);
	}
	return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length - padLength);
};

const toBuffer = value => {
	if (Buffer.isBuffer(value)) return value;
	if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
	return Buffer.from(value);
};

const normalizeLidJid = jid => {
	if (!jid || !jid.endsWith('@lid') || !jid.includes(':')) return jid;
	return `${jid.split(':')[0]}@lid`;
};

const selectMsgIdCandidates = messageKey => {
	const seen = new Set();
	const result = [];
	const editIds = ['inner', 'last'].includes(messageKey?.botType) && messageKey?.botEditTargetId
		? [messageKey.botEditTargetId, messageKey.stanzaId]
		: [messageKey?.stanzaId];
	for (const id of editIds) {
		const s = id ? String(id) : '';
		if (s && !seen.has(s)) {
			seen.add(s);
			result.push(s);
		}
	}
	return result;
};

const selectTargetJidCandidates = messageKey => {
	const seen = new Set();
	const result = [];
	for (const jid of [normalizeLidJid(messageKey?.meId), normalizeLidJid(messageKey?.meLid)]) {
		const s = jid ? String(jid) : '';
		if (s && !seen.has(s)) {
			seen.add(s);
			result.push(s);
		}
	}
	return result;
};

const decodeDecryptedMsmsgMessage = decrypted => {
	const buf = toBuffer(decrypted);
	try {
		const unpadded = Buffer.from(unpadRandomMax16(buf));
		const decoded = proto.Message.decode(unpadded);
		const hasContent = Object.keys(decoded).some(k => k !== 'messageContextInfo' && decoded[k] != null);
		if (hasContent) return decodeUnifiedResponseInPlace(decoded);
	} catch {}
	return decodeUnifiedResponseInPlace(proto.Message.decode(buf));
};

const decryptMsmsgBotMessage = async (messageSecret, messageKey, msMsg) => {
	if (!messageSecret || (messageSecret instanceof Uint8Array && !messageSecret.byteLength)) {
		throw new Error('Missing required messageSecret for msmsg decryption');
	}
	if (!messageKey?.participant) throw new Error('Missing required participant for msmsg decryption');
	if (!messageKey?.meId) throw new Error('Missing required meId for msmsg decryption');
	if (!msMsg?.encIv) throw new Error('Missing required encIv for msmsg decryption');
	if (!msMsg?.encPayload) throw new Error('Missing required encPayload for msmsg decryption');

	const msgIdCandidates = selectMsgIdCandidates(messageKey);
	if (!msgIdCandidates.length) throw new Error('Missing required target message id for msmsg decryption');

	const targetJidCandidates = selectTargetJidCandidates(messageKey);
	if (!targetJidCandidates.length) throw new Error('Missing required target JID for msmsg decryption');

	const botJidBuf = Buffer.from(String(messageKey.participant));
	const payload = toBuffer(msMsg.encPayload);
	const iv = toBuffer(msMsg.encIv);

	const baseKey = hkdf32(toBuffer(messageSecret), BOT_MESSAGE_INFO);

	let lastError;
	for (const msgId of msgIdCandidates) {

		const idBuf = Buffer.from(msgId);
		for (const targetJid of targetJidCandidates) {
			const info = Buffer.concat([idBuf, Buffer.from(targetJid), botJidBuf]);
			const key = hkdf32(baseKey, info);
			const aad = Buffer.concat([idBuf, Buffer.from([0x00]), botJidBuf]);
			try {
				return Buffer.from(aesDecryptGCM(payload, key, iv, aad));
			} catch (e) {
				lastError = e;
			}
		}
	}

	const err = new Error('msmsg decryption failed: all key derivation candidates exhausted');
	err.cause = lastError;
	throw err;
};

const parseUnifiedResponseData = data => {
	if (!data) return null;
	try {
		let buf;
		if (Buffer.isBuffer(data)) buf = data;
		else if (data instanceof Uint8Array) buf = Buffer.from(data);
		else if (typeof data === 'string') buf = Buffer.from(data, 'base64');
		else if (data.type === 'Buffer' && Array.isArray(data.data)) buf = Buffer.from(data.data);
		else return null;
		return JSON.parse(buf.toString('utf8'));
	} catch {
		return null;
	}
};

const textFromUnifiedResponse = data => {
	const j = parseUnifiedResponseData(data);
	if (!j) return null;
	const parts = [];
	for (const section of j.sections || []) {
		const t = section?.view_model?.primitive?.text;
		if (t) parts.push(t);
	}
	return parts.length ? parts.join('\n') : null;
};

const textFromRichResponse = rr => {
	if (!rr) return null;
	if (Array.isArray(rr.submessages)) {
		const parts = rr.submessages
			.map(sm => sm?.messageText)
			.filter(t => typeof t === 'string' && t.length);
		if (parts.length) return parts.join('\n');
	}
	return textFromUnifiedResponse(rr.unifiedResponse?.data);
};

const extractMetaAiText = message => {
	if (!message) return null;
	const body = message.protocolMessage?.editedMessage || message;
	return (
		body.extendedTextMessage?.text ??
		body.conversation ??
		textFromRichResponse(body.richResponseMessage) ??
		null
	);
};

const decodeUnifiedResponseInPlace = message => {
	if (!message || typeof message !== 'object') return message;
	const bodies = [
		message,
		message.protocolMessage?.editedMessage,
		message.editedMessage
	].filter(Boolean);
	for (const body of bodies) {
		const ur = body.richResponseMessage?.unifiedResponse;
		if (ur && ur.data != null && ur.decodedData === undefined) {
			ur.decodedData = parseUnifiedResponseData(ur.data);
			const txt = textFromUnifiedResponse(ur.data);
			if (txt != null) ur.text = txt;
		}
	}
	return message;
};
