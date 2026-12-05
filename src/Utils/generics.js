import Boom from '@hapi/boom';
import * as nodeCrypto from 'node:crypto';
import { sha256 } from './crypto.js';
import * as Defaults from '../Defaults/index.js';
import * as WAProto from '../../WAProto/index.js';
import * as Types from '../Types/index.js';
import * as WABinary from '../WABinary/index.js';
import * as crypto from './crypto.js';
let BufferJSON;
export { isWABusinessPlatform, getCodeFromWSError, getCallStatusFromNode, getErrorCodeFromStreamError, getStatusFromReceiptType, generateMdTagPrefix, fetchLatestWaWebVersion, fetchLatestBaileysVersion, bindWaitForConnectionUpdate, generateMessageID, generateMessageIDV2, delayCancellable, delay, debouncedTimeout, unixTimestampSeconds, toNumber, encodeBigEndian, generateRegistrationId, encodeWAMessage, generateParticipantHashV2, unpadRandomMax16, writeRandomPadMax16, isStringNullOrEmpty, getKeyAuthor, BufferJSON, exponentialBackoff, bytesToHex, hexToBytes, bytesToBase64Url, sha256Hex, hmacSha256, normalizeJidBatch, sleep, withRetry, promiseTimeout, bindWaitForEvent, trimUndefined, bytesToCrockford, encodeNewsletterMessage };

BufferJSON = {

	replacer: (_, value) => {
		if (Buffer.isBuffer(value) || value instanceof Uint8Array || value?.type === 'Buffer') {
			return { type: 'Buffer', data: Buffer.from(value?.data || value).toString('base64') };
		}
		return value;
	},

	reviver: (_, value) => {
		if (typeof value === 'object' && value !== null && value.type === 'Buffer' && typeof value.data === 'string') {
			return Buffer.from(value.data, 'base64');
		}
		if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
			const keys = Object.keys(value);
			if (keys.length > 0) {
				let isBufferData = true;
				for (const key of keys) {
					if (isNaN(parseInt(key, 10)) || typeof value[key] !== 'number') {
						isBufferData = false;
						break;
					}
				}
				if (isBufferData) return Buffer.from(keys.map(key => value[key]));
			}
		}
		return value;
	}
};
const getKeyAuthor = (key, meId = 'me') =>
	(key?.fromMe ? meId : key?.participantAlt || key?.remoteJidAlt || key?.participant || key?.remoteJid) || '';

const isStringNullOrEmpty = value =>

	value == null || value === '';

const writeRandomPadMax16 = msg => {
	const pad = nodeCrypto.randomBytes(1);
	const padLength = (pad[0] & 0x0f) + 1;
	return Buffer.concat([msg, Buffer.alloc(padLength, padLength)]);
};

const unpadRandomMax16 = e => {
	const t = new Uint8Array(e);
	if (0 === t.length) {
		throw new Error('unpadPkcs7 given empty bytes');
	}
	var r = t[t.length - 1];
	if (r > t.length) {
		throw new Error(`unpad given ${t.length} bytes, but pad is ${r}`);
	}
	return new Uint8Array(t.buffer, t.byteOffset, t.length - r);
};

const generateParticipantHashV2 = participants => {
	const canonicalParticipants = [...participants].sort();
	const sha256Hash = crypto.sha256(Buffer.from(canonicalParticipants.join(''))).toString('base64');
	return '2:' + sha256Hash.slice(0, 6);
};

const encodeWAMessage = message => (0, writeRandomPadMax16)(WAProto.proto.Message.encode(message).finish());

const generateRegistrationId = () => {
	return Uint16Array.from(nodeCrypto.randomBytes(2))[0] & 16383;
};

const encodeBigEndian = (e, t = 4) => {
	let r = e;
	const a = new Uint8Array(t);
	for (let i = t - 1; i >= 0; i--) {
		a[i] = 255 & r;
		r >>>= 8;
	}
	return a;
};

const toNumber = t => (typeof t === 'object' && t ? ('toNumber' in t ? t.toNumber() : t.low) : t || 0);

const unixTimestampSeconds = (date = new Date()) => Math.floor(date.getTime() / 1000);

const debouncedTimeout = (intervalMs = 1000, task) => {
	let timeout;
	return {
		start: (newIntervalMs, newTask) => {
			task = newTask || task;
			intervalMs = newIntervalMs || intervalMs;
			timeout && clearTimeout(timeout);
			timeout = setTimeout(() => task?.(), intervalMs);
		},
		cancel: () => {
			timeout && clearTimeout(timeout);
			timeout = undefined;
		},
		setTask: newTask => (task = newTask),
		setInterval: newInterval => (intervalMs = newInterval)
	};
};

const delay = ms => (0, delayCancellable)(ms).delay;

const delayCancellable = ms => {
	const stack = new Error().stack;
	let timeout;
	let reject;
	const delay = new Promise((resolve, _reject) => {
		timeout = setTimeout(resolve, ms);
		reject = _reject;
	});
	const cancel = () => {
		clearTimeout(timeout);
		reject(
			new Boom.Boom('Cancelled', {
				statusCode: 500,
				data: {
					stack
				}
			})
		);
	};
	return { delay, cancel };
};

async function promiseTimeout(ms, promise) {
	if (!ms) {
		return new Promise(promise);
	}
	const stack = new Error().stack;

	const { delay, cancel } = (0, delayCancellable)(ms);
	const p = new Promise((resolve, reject) => {
		delay
			.then(() =>
				reject(
					new Boom.Boom('Timed Out', {
						statusCode: Types.DisconnectReason.timedOut,
						data: {
							stack
						}
					})
				)
			)
			.catch(err => reject(err));
		promise(resolve, reject);
	}).finally(cancel);
	return p;
}

const generateMessageIDV2 = userId => {
	const data = Buffer.alloc(8 + 20 + 16);
	data.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 1000)));
	if (userId) {
		const id = WABinary.jidDecode(userId);
		if (id?.user) {
			data.write(id.user, 8);
			data.write('@c.us', 8 + id.user.length);
		}
	}
	const random = nodeCrypto.randomBytes(16);
	random.copy(data, 28);
	const hash = Buffer.from(sha256(data));
	return '3EB0' + hash.toString('hex').toUpperCase().substring(0, 18);
};

const generateMessageID = () => '3EB0' + nodeCrypto.randomBytes(18).toString('hex').toUpperCase();

function bindWaitForEvent(ev, event) {
	return async (check, timeoutMs) => {
		let listener;
		let closeListener;
		await promiseTimeout(timeoutMs, (resolve, reject) => {
			closeListener = ({ connection, lastDisconnect }) => {
				if (connection === 'close') {
					reject(
						lastDisconnect?.error ||
							new Boom.Boom('Connection Closed', { statusCode: Types.DisconnectReason.connectionClosed })
					);
				}
			};
			ev.on('connection.update', closeListener);
			listener = update => {
				Promise.resolve()
					.then(() => check(update))
					.then(matches => {
						if (matches) resolve();
					})
					.catch(reject);
			};
			ev.on(event, listener);
		}).finally(() => {
			ev.off(event, listener);
			ev.off('connection.update', closeListener);
		});
	};
}
const bindWaitForConnectionUpdate = ev => bindWaitForEvent(ev, 'connection.update');

const fetchLatestBaileysVersion = async (options = {}) => {
	const URL = 'https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/src/Defaults/index.ts';
	const controller = new AbortController();
	const configuredTimeout = Number(options.timeout);
	const timeoutMs = Number.isFinite(configuredTimeout) && configuredTimeout > 0
		? Math.min(Math.trunc(configuredTimeout), 2147483647)
		: 5000;
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
	try {
		const response = await globalThis.fetch(URL, {
			method: 'GET',
			headers: options.headers,
			dispatcher: options.dispatcher,
			signal
		});
		if (!response.ok) {
			throw new Boom.Boom(`Failed to fetch latest Baileys version: ${response.statusText}`, {
				statusCode: response.status
			});
		}
		const text = await response.text();
		const versionMatch = text.match(/(?:const|export\s+const)\s+version\s*=\s*\[(\d+),\s*(\d+),\s*(\d+)\]/);
		if (versionMatch) {
			const version = [parseInt(versionMatch[1], 10), parseInt(versionMatch[2], 10), parseInt(versionMatch[3], 10)];
			return { version, isLatest: true };
		}
		throw new Error('Could not parse version from Defaults/index.ts');
	} catch (error) {
		return { version: Defaults.VERSION, isLatest: false, error };
	} finally {
		clearTimeout(timer);
	}
};

const fetchLatestWaWebVersion = async (options = {}) => {
	const headers = new Headers({
		'sec-fetch-site': 'none',
		'user-agent':
			'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
	});
	if (options.headers) {
		for (const [key, value] of new Headers(options.headers)) headers.set(key, value);
	}
	const controller = new AbortController();
	const configuredTimeout = Number(options.timeout);
	const timeoutMs = Number.isFinite(configuredTimeout) && configuredTimeout > 0
		? Math.min(Math.trunc(configuredTimeout), 2147483647)
		: 5000;
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
	try {
		const response = await globalThis.fetch('https://web.whatsapp.com/sw.js', {
			method: 'GET',
			headers,
			dispatcher: options.dispatcher,
			signal
		});
		if (!response.ok) {
			throw new Boom.Boom(`Failed to fetch sw.js: ${response.statusText}`, { statusCode: response.status });
		}
		const data = await response.text();
		const regex = /\\?"client_revision\\?":\s*(\d+)/;
		const match = data.match(regex);
		if (!match?.[1]) {
			return {
				version: Defaults.VERSION,
				isLatest: false,
				error: { message: 'Could not find client revision in the fetched content' }
			};
		}
		return { version: [2, 3000, +match[1]], isLatest: true };
	} catch (error) {
		return { version: Defaults.VERSION, isLatest: false, error };
	} finally {
		clearTimeout(timer);
	}
};

const generateMdTagPrefix = () => {
	const bytes = nodeCrypto.randomBytes(4);
	return `${bytes.readUInt16BE()}.${bytes.readUInt16BE(2)}-`;
};

const STATUS_MAP = {
	sender: WAProto.proto.WebMessageInfo.Status.SERVER_ACK,
	played: WAProto.proto.WebMessageInfo.Status.PLAYED,
	'played-self': WAProto.proto.WebMessageInfo.Status.PLAYED,
	read: WAProto.proto.WebMessageInfo.Status.READ,
	'read-self': WAProto.proto.WebMessageInfo.Status.READ
};

const getStatusFromReceiptType = type => {
	const status = STATUS_MAP[type];
	if (typeof type === 'undefined') {
		return WAProto.proto.WebMessageInfo.Status.DELIVERY_ACK;
	}
	return status;
};

const CODE_MAP = {
	conflict: Types.DisconnectReason.connectionReplaced
};

const getErrorCodeFromStreamError = node => {
	const [reasonNode] = WABinary.getAllBinaryNodeChildren(node);
	let reason = reasonNode?.tag || 'unknown';
	const statusCode = +(node.attrs.code || CODE_MAP[reason] || Types.DisconnectReason.badSession);
	if (statusCode === Types.DisconnectReason.restartRequired) {
		reason = 'restart required';
	}
	return {
		reason,
		statusCode
	};
};

const getCallStatusFromNode = ({ tag, attrs }) => {
	let status;
	switch (tag) {
		case 'offer':
		case 'offer_notice':
			status = 'offer';
			break;
		case 'terminate':

			switch (attrs.reason) {
				case 'timeout':
				case 'Timeout':
					status = 'timeout';
					break;
				case 'RejectDoNotDisturb':
					status = 'reject_do_not_disturb';
					break;
				case 'MicPermissionDenied':
					status = 'mic_permission_denied';
					break;
				case 'CameraPermissionDenied':
					status = 'camera_permission_denied';
					break;
				case 'RemoteBusy':
					status = 'remote_busy';
					break;
				case 'RemoteOffline':
					status = 'remote_offline';
					break;
				default:

					status = 'terminate';
					break;
			}
			break;
		case 'reject':
			status = 'reject';
			break;
		case 'accept':
			status = 'accept';
			break;
		case 'preaccept':
			status = 'preaccept';
			break;
		case 'accept_ack':
			status = 'accept_ack';
			break;
		case 'transport':
			status = 'transport';
			break;
		case 'enc-rekey':
		case 'enc_rekey':
			status = 'enc_rekey';
			break;
		case 'peer_state':
			status = 'peer_state';
			break;
		case 'group_info':
			status = 'group_info';
			break;
		case 'group_update':
			status = 'group_update';
			break;
		case 'group_call_ended':
			status = 'group_call_ended';
			break;
		case 'video_state':
			status = 'video_state';
			break;
		case 'video_state_ack':
			status = 'video_state_ack';
			break;
		case 'video':
			status = 'video';
			break;
		case 'flow_control':
			status = 'flow_control';
			break;
		case 'relaylatency':
			status = 'relaylatency';
			break;
		case 'mute_v2':
			status = 'mute';
			break;
		case 'waiting_room_request':
			status = 'waiting_room_request';
			break;
		case 'duration':
			status = 'duration';
			break;
		case 'lobby':
			status = 'lobby';
			break;
		case 'heartbeat':
			status = 'heartbeat';
			break;
		case 'link_query':
			status = 'link_query';
			break;
		case 'signal':

			switch (attrs.type) {
				case '13':
					status = 'preaccept';
					break;
				case '15':
					status = 'video_state';
					break;
				case '17':
					status = 'group_info';
					break;
				case '20':
					status = 'video_state_ack';
					break;
				case '21':
					status = 'flow_control';
					break;
				case '23':
					status = 'accept_ack';
					break;
				case '1002':
				case '1007':
					status = 'peer_state';
					break;
				case '1008':
					status = 'enc_rekey';
					break;
				case '12':
					status = 'mute';
					break;
				default:
					status = 'ringing';
					break;
			}
			break;
		default:
			status = 'ringing';
			break;
	}
	return status;
};

const UNEXPECTED_SERVER_CODE_TEXT = 'Unexpected server response: ';
const getCodeFromWSError = error => {
	let statusCode = 500;
	if (error?.message?.includes(UNEXPECTED_SERVER_CODE_TEXT)) {
		const code = +error?.message.slice(UNEXPECTED_SERVER_CODE_TEXT.length);
		if (!Number.isNaN(code) && code >= 400) {
			statusCode = code;
		}
	} else if (
		(typeof error?.code === 'string' && error.code.startsWith('E')) ||
		error?.message?.includes('timed out')
	) {

		statusCode = 408;
	}
	return statusCode;
};

const isWABusinessPlatform = platform => {
	return platform === 'smbi' || platform === 'smba';
};

function trimUndefined(obj) {
	for (const key in obj) {
		if (typeof obj[key] === 'undefined') {
			delete obj[key];
		}
	}
	return obj;
}
const CROCKFORD_CHARACTERS = '123456789ABCDEFGHJKLMNPQRSTVWXYZ';
function bytesToCrockford(buffer) {
	let value = 0;
	let bitCount = 0;
	const crockford = [];
	for (const element of buffer) {
		value = (value << 8) | (element & 0xff);
		bitCount += 8;
		while (bitCount >= 5) {
			crockford.push(CROCKFORD_CHARACTERS.charAt((value >>> (bitCount - 5)) & 31));
			bitCount -= 5;
		}
	}
	if (bitCount > 0) {
		crockford.push(CROCKFORD_CHARACTERS.charAt((value << (5 - bitCount)) & 31));
	}
	return crockford.join('');
}
function encodeNewsletterMessage(message) {
	return WAProto.proto.Message.encode(message).finish();
}

const exponentialBackoff = (attempt, baseMs = 500, maxMs = 30000) => {
	return Math.min(baseMs * Math.pow(2, attempt), maxMs);
};

const bytesToHex = buf => Buffer.from(buf).toString('hex');

const hexToBytes = hex => Buffer.from(hex, 'hex');

const bytesToBase64Url = buf => Buffer.from(buf).toString('base64url');

const sha256Hex = data => nodeCrypto.createHash('sha256').update(data).digest('hex');

const hmacSha256 = (data, key) => nodeCrypto.createHmac('sha256', key).update(data).digest();

const normalizeJidBatch = (jids, normalizer) => {
	const seen = new Set();
	const result = [];
	for (const jid of jids) {
		if (!jid) continue;
		const normalized = normalizer ? normalizer(jid) : jid;
		if (!seen.has(normalized)) {
			seen.add(normalized);
			result.push(normalized);
		}
	}
	return result;
};

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const withRetry = async (fn, maxAttempts = 3, baseDelayMs = 500) => {
	let lastErr;
	for (let i = 0; i < maxAttempts; i++) {
		try {
			return await fn();
		} catch (err) {
			lastErr = err;
			if (i < maxAttempts - 1) {
				await sleep(exponentialBackoff(i, baseDelayMs));
			}
		}
	}
	throw lastErr;
};
