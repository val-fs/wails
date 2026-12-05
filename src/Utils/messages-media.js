import Boom from '@hapi/boom';
import * as nodeChildProcess from 'node:child_process';
import * as nodeCrypto from 'node:crypto';
import * as nodeEvents from 'node:events';
import * as nodeFs from 'node:fs';
import * as nodeOs from 'node:os';
import * as nodePath from 'node:path';
import * as nodeStream from 'node:stream';
import * as nodeUrl from 'node:url';
import * as WAProto from '../../WAProto/index.js';
import * as Defaults from '../Defaults/index.js';
import * as WABinary from '../WABinary/index.js';
import * as crypto from './crypto.js';
import * as generics from './generics.js';
export { getStatusCodeForMediaRetry, decryptMediaRetryData, decodeMediaRetryNode, encryptMediaRetryRequest, getWAUploadToServer, uploadWithNodeHttp, downloadEncryptedContent, downloadContentFromMessage, getUrlFromDirectPath, getMediaProp, encryptedStream, getHttpStream, readResponseBody, getStream, toBuffer, toReadable, mediaMessageSHA256B64, generateProfilePicture, encodeBase64EncodedStringForUpload, extractImageThumb, getRawMediaUploadData, hkdfInfoKey, getMediaKeys, getAudioDuration, getAudioWaveform, generateThumbnail, extensionForMediaMessage, downloadMediaChunk, streamMediaChunks, isFetchDispatcher, uploadMedia };

const getTmpFilesDirectory = () => nodeOs.tmpdir();
const getImageProcessingLibrary = async () => {

	const [jimp, sharp] = await Promise.all([
		Promise.resolve()
			.then(() => import("jimp"))
			.catch(() => {}),
		Promise.resolve()
			.then(() => import("sharp"))
			.catch(() => {})
	]);
	if (sharp) {
		return { sharp };
	}
	if (jimp) {
		return { jimp };
	}
	throw new Boom.Boom('No image processing library available');
};
const hkdfInfoKey = type => {
	const hkdfInfo = Defaults.MEDIA_HKDF_KEY_MAPPING[type];
	return `WhatsApp ${hkdfInfo} Keys`;
};

const getRawMediaUploadData = async (media, mediaType, logger) => {
	const { stream } = await (0, getStream)(media);
	logger?.debug('got stream for raw upload');
	const hasher = nodeCrypto.createHash('sha256');
	const filePath = nodePath.join(nodeOs.tmpdir(), mediaType + generics.generateMessageIDV2());
	const fileWriteStream = nodeFs.createWriteStream(filePath);
	let fileLength = 0;
	try {
		for await (const data of stream) {
			fileLength += data.length;
			hasher.update(data);
			if (!fileWriteStream.write(data)) {
				await nodeEvents.once(fileWriteStream, 'drain');
			}
		}
		fileWriteStream.end();
		await nodeEvents.once(fileWriteStream, 'finish');
		stream.destroy?.();
		const fileSha256 = hasher.digest();
		logger?.debug('hashed data for raw upload');
		return {
			filePath: filePath,
			fileSha256,
			fileLength
		};
	} catch (error) {
		fileWriteStream.destroy();
		stream.destroy?.();
		try {
			await nodeFs.promises.unlink(filePath);
		} catch {

		}
		throw error;
	}
};

async function getMediaKeys(buffer, mediaType) {
	if (!buffer) {
		throw new Boom.Boom('Cannot derive from empty media key');
	}
	if (typeof buffer === 'string') {
		buffer = Buffer.from(buffer.replace('data:;base64,', ''), 'base64');
	}

	const expandedMediaKey = crypto.hkdf(buffer, 112, { info: (0, hkdfInfoKey)(mediaType) });
	return {
		iv: expandedMediaKey.slice(0, 16),
		cipherKey: expandedMediaKey.slice(16, 48),
		macKey: expandedMediaKey.slice(48, 80)
	};
}

const extractVideoThumb = async (path, destPath, time, size) =>
	new Promise((resolve, reject) => {
		const width = Number(size?.width);
		if (!Number.isFinite(width) || width <= 0) {
			reject(new TypeError('Thumbnail width must be a positive number'));
			return;
		}
		const child = nodeChildProcess.spawn('ffmpeg', [
			'-ss', String(time),
			'-i', String(path),
			'-y',
			'-vf', `scale=${Math.trunc(width)}:-1`,
			'-vframes', '1',
			'-f', 'image2',
			String(destPath)
		], { stdio: 'ignore' });
		child.once('error', reject);
		child.once('close', code => {
			if (code === 0) resolve();
			else reject(new Error(`ffmpeg exited with code ${code}`));
		});
	});
const extractImageThumb = async (bufferOrFilePath, width = 32) => {

	if (bufferOrFilePath instanceof nodeStream.Readable) {
		bufferOrFilePath = await (0, toBuffer)(bufferOrFilePath);
	}
	const lib = await getImageProcessingLibrary();
	if ('sharp' in lib && typeof lib.sharp?.default === 'function') {
		const img = lib.sharp.default(bufferOrFilePath);
		const dimensions = await img.metadata();
		const buffer = await img.resize(width).jpeg({ quality: 50 }).toBuffer();
		return {
			buffer,
			original: {
				width: dimensions.width,
				height: dimensions.height
			}
		};
	} else if ('jimp' in lib && typeof lib.jimp?.Jimp?.read === 'function') {
		const jimp = await lib.jimp.Jimp.read(bufferOrFilePath);
		const dimensions = {
			width: jimp.width,
			height: jimp.height
		};
		const buffer = await jimp
			.resize({ w: width, mode: lib.jimp.ResizeStrategy.BILINEAR })
			.getBuffer('image/jpeg', { quality: 50 });
		return {
			buffer,
			original: dimensions
		};
	} else {
		throw new Boom.Boom('No image processing library available');
	}
};

const encodeBase64EncodedStringForUpload = b64 =>
	encodeURIComponent(b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/\=+$/, ''));

const generateProfilePicture = async (mediaUpload, dimensions) => {
	let buffer;
	const { width: w = 640, height: h = 640 } = dimensions || {};
	if (Buffer.isBuffer(mediaUpload)) {
		buffer = mediaUpload;
	} else {

		const { stream } = await (0, getStream)(mediaUpload);

		buffer = await (0, toBuffer)(stream);
	}
	const lib = await getImageProcessingLibrary();
	let img;
	if ('sharp' in lib && typeof lib.sharp?.default === 'function') {
		img = lib.sharp
			.default(buffer)
			.resize(w, h)
			.jpeg({
				quality: 50
			})
			.toBuffer();
	} else if ('jimp' in lib && typeof lib.jimp?.Jimp === 'function') {
		const jimp = await lib.jimp.Jimp.read(buffer);
		const min = Math.min(jimp.width, jimp.height);
		const cropped = jimp.crop({ x: 0, y: 0, w: min, h: min });
		img = cropped.resize({ w, h, mode: lib.jimp.ResizeStrategy.BILINEAR }).getBuffer('image/jpeg', { quality: 50 });
	} else {
		throw new Boom.Boom('No image processing library available');
	}
	return {
		img: await img
	};
};

const mediaMessageSHA256B64 = message => {
	const media = Object.values(message)[0];
	return media?.fileSha256 && Buffer.from(media.fileSha256).toString('base64');
};

async function getAudioDuration(buffer) {
	const musicMetadata = await Promise.resolve().then(() => import("music-metadata"));
	let metadata;
	const options = {
		duration: true
	};
	if (Buffer.isBuffer(buffer)) {
		metadata = await musicMetadata.parseBuffer(buffer, undefined, options);
	} else if (typeof buffer === 'string') {
		metadata = await musicMetadata.parseFile(buffer, options);
	} else {
		metadata = await musicMetadata.parseStream(buffer, undefined, options);
	}
	return metadata.format.duration;
}

async function getAudioWaveform(buffer, logger) {
	try {

		const { default: decoder } = await Promise.resolve().then(() => import("audio-decode"));
		let audioData;
		if (Buffer.isBuffer(buffer)) {
			audioData = buffer;
		} else if (typeof buffer === 'string') {
			const rStream = nodeFs.createReadStream(buffer);
			audioData = await (0, toBuffer)(rStream);
		} else {
			audioData = await (0, toBuffer)(buffer);
		}
		const audioBuffer = await decoder(audioData);
		const rawData = audioBuffer.getChannelData(0);
		const samples = 64;
		const filteredData = new Array(samples);
		for (let i = 0; i < samples; i++) {
			const blockStart = Math.floor(i * rawData.length / samples);
			const blockEnd = Math.max(blockStart + 1, Math.floor((i + 1) * rawData.length / samples));
			let sum = 0;
			for (let j = blockStart; j < Math.min(blockEnd, rawData.length); j++) {
				sum += Math.abs(rawData[j]);
			}
			filteredData[i] = rawData.length ? sum / Math.max(1, Math.min(blockEnd, rawData.length) - blockStart) : 0;
		}

		let peak = 0;
		for (const value of filteredData) peak = Math.max(peak, value);
		const waveform = new Uint8Array(filteredData.map(value => peak > 0 ? Math.min(100, Math.floor(100 * value / peak)) : 0));
		return waveform;
	} catch (e) {
		logger?.debug('Failed to generate waveform: ' + e);
	}
}
const toReadable = buffer => {
	const readable = new nodeStream.Readable({ read: () => {} });
	readable.push(buffer);
	readable.push(null);
	return readable;
};

const toBuffer = async stream => {
	const chunks = [];
	try {
		for await (const chunk of stream) {
			chunks.push(chunk);
		}
		return Buffer.concat(chunks);
	} finally {
		stream.destroy?.();
	}
};

const getStream = async (item, opts) => {
	if (Buffer.isBuffer(item) || item instanceof Uint8Array) {
		const buffer = Buffer.isBuffer(item) ? item : Buffer.from(item.buffer, item.byteOffset, item.byteLength);
		return { stream: (0, toReadable)(buffer), type: 'buffer' };
	}
	if (item && typeof item === 'object' && 'stream' in item) {
		if (!item.stream) throw new TypeError('Media stream is empty');
		return { stream: item.stream, type: 'readable' };
	}
	const source = typeof item === 'string' || item instanceof URL ? item : item?.url;
	if (source === undefined || source === null) {
		throw new TypeError('Media source must be a Buffer, stream, URL, or file path');
	}
	const urlStr = source.toString();
	if (urlStr.startsWith('data:')) {
		const separator = urlStr.indexOf(',');
		if (separator < 0) throw new TypeError('Invalid data URL');
		const metadata = urlStr.slice(0, separator);
		const payload = urlStr.slice(separator + 1);
		const buffer = /;base64/i.test(metadata) ? Buffer.from(payload, 'base64') : Buffer.from(decodeURIComponent(payload));
		return { stream: (0, toReadable)(buffer), type: 'buffer' };
	}
	if (urlStr.startsWith('http://') || urlStr.startsWith('https://')) {
		return { stream: await (0, getHttpStream)(urlStr, opts), type: 'remote' };
	}
	return { stream: nodeFs.createReadStream(urlStr), type: 'file' };
};

async function generateThumbnail(file, mediaType, options) {
	let thumbnail;
	let originalImageDimensions;
	if (mediaType === 'image') {
		const { buffer, original } = await (0, extractImageThumb)(file);
		thumbnail = buffer.toString('base64');
		if (original.width && original.height) {
			originalImageDimensions = {
				width: original.width,
				height: original.height
			};
		}
	} else if (mediaType === 'video') {
		const imgFilename = nodePath.join(getTmpFilesDirectory(), generics.generateMessageIDV2() + '.jpg');
		try {
			await extractVideoThumb(file, imgFilename, '00:00:00', { width: 32, height: 32 });
			const buff = await nodeFs.promises.readFile(imgFilename);
			thumbnail = buff.toString('base64');
		} catch (err) {
			options?.logger?.debug('could not generate video thumb: ' + err);
		} finally {
			await nodeFs.promises.unlink(imgFilename).catch(() => {});
		}
	}
	return {
		thumbnail,
		originalImageDimensions
	};
}
const readResponseBody = async (response, maxBytes = Infinity) => {
	const limit = Number(maxBytes);
	if (!response?.body) return Buffer.alloc(0);
	const contentLength = Number(response.headers?.get?.('content-length'));
	if (Number.isFinite(limit) && limit >= 0 && Number.isFinite(contentLength) && contentLength > limit) {
		try {
			await response.body.cancel?.();
		} catch {}
		throw new Boom.Boom(`Response exceeds maximum allowed size of ${limit} bytes`, {
			statusCode: 413,
			data: { contentLength, maxBytes: limit }
		});
	}
	const reader = response.body.getReader();
	const chunks = [];
	let totalLength = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			const chunk = Buffer.from(value);
			totalLength += chunk.length;
			if (Number.isFinite(limit) && limit >= 0 && totalLength > limit) {
				try {
					await reader.cancel();
				} catch {}
				throw new Boom.Boom(`Response exceeds maximum allowed size of ${limit} bytes`, {
					statusCode: 413,
					data: { received: totalLength, maxBytes: limit }
				});
			}
			chunks.push(chunk);
		}
	} finally {
		reader.releaseLock?.();
	}
	return Buffer.concat(chunks, totalLength);
};

const getHttpStream = async (url, options = {}) => {
	const timeoutMs = Number(options.timeout ?? options.timeoutMs);
	const timeoutSignal = Number.isFinite(timeoutMs) && timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
	const signal = options.signal && timeoutSignal
		? AbortSignal.any([options.signal, timeoutSignal])
		: options.signal || timeoutSignal;
	const response = await globalThis.fetch(url.toString(), {
		method: 'GET',
		headers: options.headers,
		dispatcher: options.dispatcher,
		signal
	});
	if (!response.ok) {
		try {
			await response.body?.cancel?.();
		} catch {}
		throw new Boom.Boom(`Failed to fetch stream from ${url}`, { statusCode: response.status, data: { url } });
	}
	if (!response.body) return nodeStream.Readable.from([]);
	return response.body instanceof nodeStream.Readable ? response.body : nodeStream.Readable.fromWeb(response.body);
};

const encryptedStream = async (media, mediaType, { logger, saveOriginalFileIfRequired, opts } = {}) => {
	const { stream, type } = await (0, getStream)(media, opts);
	logger?.debug('fetched media stream');
	const mediaKey = nodeCrypto.randomBytes(32);
	const { cipherKey, iv, macKey } = await getMediaKeys(mediaKey, mediaType);
	const encFilePath = nodePath.join(
		getTmpFilesDirectory(),
		mediaType + generics.generateMessageIDV2() + '-enc'
	);
	const encFileWriteStream = nodeFs.createWriteStream(encFilePath);
	let originalFileStream;
	let originalFilePath;
	if (saveOriginalFileIfRequired) {
		originalFilePath = nodePath.join(
			getTmpFilesDirectory(),
			mediaType + generics.generateMessageIDV2() + '-original'
		);
		originalFileStream = nodeFs.createWriteStream(originalFilePath);
	}
	let fileLength = 0;
	const aes = nodeCrypto.createCipheriv('aes-256-cbc', cipherKey, iv);
	const hmac = nodeCrypto.createHmac('sha256', macKey).update(iv);
	const sha256Plain = nodeCrypto.createHash('sha256');
	const sha256Enc = nodeCrypto.createHash('sha256');
	const onChunk = async buff => {
		sha256Enc.update(buff);
		hmac.update(buff);

		if (!encFileWriteStream.write(buff)) {
			await nodeEvents.once(encFileWriteStream, 'drain');
		}
	};
	try {
		for await (const data of stream) {
			const nextFileLength = fileLength + data.length;
			const maxContentLength = Number(opts?.maxContentLength);
			if (type === 'remote' && Number.isFinite(maxContentLength) && maxContentLength > 0 && nextFileLength > maxContentLength) {
				throw new Boom.Boom(`content length exceeded when encrypting "${type}"`, {
					data: { media, type, maxContentLength, received: nextFileLength }
				});
			}
			fileLength = nextFileLength;
			if (originalFileStream) {
				if (!originalFileStream.write(data)) {
					await nodeEvents.once(originalFileStream, 'drain');
				}
			}
			sha256Plain.update(data);
			await onChunk(aes.update(data));
		}
		await onChunk(aes.final());
		const mac = hmac.digest().slice(0, 10);
		sha256Enc.update(mac);
		const fileSha256 = sha256Plain.digest();
		const fileEncSha256 = sha256Enc.digest();
		encFileWriteStream.write(mac);
		const encFinishPromise = nodeEvents.once(encFileWriteStream, 'finish');
		const originalFinishPromise = originalFileStream
			? nodeEvents.once(originalFileStream, 'finish')
			: Promise.resolve();
		encFileWriteStream.end();
		originalFileStream?.end?.();
		stream.destroy?.();

		await encFinishPromise;
		await originalFinishPromise;
		logger?.debug('encrypted data successfully');
		return {
			mediaKey,
			originalFilePath,
			encFilePath,
			mac,
			fileEncSha256,
			fileSha256,
			fileLength
		};
	} catch (error) {

		encFileWriteStream.destroy();
		originalFileStream?.destroy?.();
		aes.destroy();
		hmac.destroy();
		sha256Plain.destroy();
		sha256Enc.destroy();
		stream.destroy?.();
		try {
			await nodeFs.promises.unlink(encFilePath);
			if (originalFilePath) {
				await nodeFs.promises.unlink(originalFilePath);
			}
		} catch (err) {
			logger?.error({ err }, 'failed deleting tmp files');
		}
		throw error;
	}
};

const DEF_HOST = 'mmg.whatsapp.net';
const AES_CHUNK_SIZE = 16;
const toSmallestChunkSize = num => {
	return Math.floor(num / AES_CHUNK_SIZE) * AES_CHUNK_SIZE;
};
const getUrlFromDirectPath = directPath => `https://${DEF_HOST}${directPath}`;

const getMediaProp = (mediaAbProps, propName) => {
	if (!mediaAbProps || typeof mediaAbProps !== 'object') return false;
	return !!mediaAbProps[propName];
};

const downloadContentFromMessage = async ({ mediaKey, directPath, url }, type, opts = {}) => {
	const directUrl = directPath ? (0, getUrlFromDirectPath)(directPath) : undefined;
	const fallbackUrl = url?.startsWith('https://') ? url : undefined;

	let downloadUrl;
	if (directUrl) {
		downloadUrl = directUrl;
	} else if (fallbackUrl) {
		downloadUrl = fallbackUrl;
	} else {
		throw new Boom.Boom('No valid media URL or directPath present in message', { statusCode: 400 });
	}
	const keys = await getMediaKeys(mediaKey, type);

	const mediaAbProps = opts.mediaAbProps;
	const pjpegHeaders = {};
	if (type === 'image' && getMediaProp(mediaAbProps, 'partial_pjpeg_enabled')) {

		pjpegHeaders['X-WhatsApp-PJPEG'] = '1';
	}
	if (type === 'image' && getMediaProp(mediaAbProps, 'multi_scan_pjpeg')) {
		pjpegHeaders['X-WhatsApp-Multi-Scan-PJPEG'] = '1';
	}
	const mergedOpts = Object.keys(pjpegHeaders).length
		? { ...opts, options: { ...(opts.options || {}), headers: { ...(opts.options?.headers || {}), ...pjpegHeaders } } }
		: opts;
	try {
		return await (0, downloadEncryptedContent)(downloadUrl, keys, mergedOpts);
	} catch (err) {

		if (directUrl && fallbackUrl && fallbackUrl !== directUrl) {
			return (0, downloadEncryptedContent)(fallbackUrl, keys, mergedOpts);
		}
		throw err;
	}
};

const downloadMediaChunk = (message, type, startByte, endByte, opts = {}) =>
	downloadContentFromMessage(message, type, { ...opts, startByte, endByte });

async function* streamMediaChunks(message, type, opts = {}) {
	const requestedChunkSize = Number(opts.chunkSize);
	const chunkSize = Number.isSafeInteger(requestedChunkSize) && requestedChunkSize > 0 ? requestedChunkSize : 2 * 1024 * 1024;
	const fileLength = Number(message.fileLength);
	if (!fileLength || fileLength <= chunkSize) {
		yield downloadContentFromMessage(message, type, opts);
		return;
	}
	for (let offset = 0; offset < fileLength; offset += chunkSize) {
		const endByte = Math.min(offset + chunkSize - 1, fileLength - 1);
		yield downloadContentFromMessage(message, type, { ...opts, startByte: offset, endByte });
	}
}

const downloadEncryptedContent = async (downloadUrl, { cipherKey, iv }, { startByte, endByte, options } = {}) => {
	let bytesFetched = 0;
	let startChunk = 0;
	let firstBlockIsIV = false;

	if (Number.isFinite(startByte) && startByte > 0) {
		const chunk = toSmallestChunkSize(startByte);
		if (chunk) {
			startChunk = chunk - AES_CHUNK_SIZE;
			bytesFetched = chunk;
			firstBlockIsIV = true;
		}
	}
	const endChunk = Number.isFinite(endByte) && endByte >= 0 ? toSmallestChunkSize(endByte) + AES_CHUNK_SIZE : undefined;
	const headers = new Headers(options?.headers);
	headers.set('Origin', Defaults.DEFAULT_ORIGIN);
	if (startChunk || endChunk) {
		headers.set('Range', `bytes=${startChunk}-${endChunk ?? ''}`);
	}

	const fetched = await (0, getHttpStream)(downloadUrl, {
		...(options || {}),
		headers
	});
	let remainingBytes = Buffer.from([]);
	let aes;
	const pushBytes = (bytes, push) => {
		if (startByte !== undefined || endByte !== undefined) {
			const start = startByte === undefined || bytesFetched >= startByte ? undefined : Math.max(startByte - bytesFetched, 0);
			const endExclusive = endByte === undefined ? undefined : endByte + 1;
			const end = endExclusive === undefined || bytesFetched + bytes.length < endExclusive ? undefined : Math.max(endExclusive - bytesFetched, 0);
			push(bytes.slice(start, end));
			bytesFetched += bytes.length;
		} else {
			push(bytes);
		}
	};
	const output = new nodeStream.Transform({
		transform(chunk, _, callback) {
			let data = Buffer.concat([remainingBytes, chunk]);
			const decryptLength = toSmallestChunkSize(data.length);
			remainingBytes = data.slice(decryptLength);
			data = data.slice(0, decryptLength);
			if (!aes) {
				let ivValue = iv;
				if (firstBlockIsIV) {
					ivValue = data.slice(0, AES_CHUNK_SIZE);
					data = data.slice(AES_CHUNK_SIZE);
				}
				aes = nodeCrypto.createDecipheriv('aes-256-cbc', cipherKey, ivValue);

				if (endByte !== undefined) {
					aes.setAutoPadding(false);
				}
			}
			try {
				pushBytes(aes.update(data), b => this.push(b));
				callback();
			} catch (error) {
				callback(error);
			}
		},
		final(callback) {
			try {
				pushBytes(aes.final(), b => this.push(b));
				callback();
			} catch (error) {
				callback(error);
			}
		}
	})

	;nodeStream.pipeline(fetched, output, error => {
		if (error && !output.destroyed) {
			output.destroy(error);
		}
	});
	return output;
};

function extensionForMediaMessage(message) {
	const getExtension = mimetype => mimetype.split(';')[0]?.split('/')[1];
	const type = Object.keys(message)[0];
	let extension;
	if (type === 'locationMessage' || type === 'liveLocationMessage' || type === 'productMessage') {
		extension = '.jpeg';
	} else {
		const messageContent = message[type];
		extension = getExtension(messageContent.mimetype);
	}
	return extension;
}
const isNodeRuntime = () => {
	return (
		typeof process !== 'undefined' &&
		process.versions?.node !== null &&
		typeof process.versions.bun === 'undefined' &&
		typeof globalThis.Deno === 'undefined'
	);
};

const isFetchDispatcher = agent => {
	return !!agent && typeof agent.dispatch === 'function';
};

const uploadWithNodeHttp = async ({ url, filePath, headers, timeoutMs, agent }, redirectCount = 0) => {
	if (redirectCount > 5) {
		throw new Error('Too many redirects');
	}
	const parsedUrl = new nodeUrl.URL(url);
	const httpModule =
		parsedUrl.protocol === 'https:'
			? await Promise.resolve().then(() => import("node:https"))
			: await Promise.resolve().then(() => import("node:http"));

	const fileStats = await nodeFs.promises.stat(filePath);
	const fileSize = fileStats.size;
	return new Promise((resolve, reject) => {
		const req = httpModule.request(
			{
				hostname: parsedUrl.hostname,
				port: parsedUrl.port || (parsedUrl.protocol === 'https:' ? 443 : 80),
				path: parsedUrl.pathname + parsedUrl.search,
				method: 'POST',
				headers: {
					...headers,
					'Content-Length': fileSize
				},
				agent: isFetchDispatcher(agent) ? undefined : agent,
				timeout: timeoutMs
			},
			res => {

				if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
					res.resume();
					const newUrl = new nodeUrl.URL(res.headers.location, url).toString();
					resolve(
						(0, uploadWithNodeHttp)(
							{
								url: newUrl,
								filePath,
								headers,
								timeoutMs,
								agent
							},
							redirectCount + 1
						)
					);
					return;
				}
				let body = '';
				res.on('data', chunk => (body += chunk));
				res.on('end', () => {
					try {
						resolve(JSON.parse(body));
					} catch {
						resolve(undefined);
					}
				});
			}
		);
		req.on('error', reject);
		req.on('timeout', () => {
			req.destroy();
			reject(new Error('Upload timeout'));
		});
		const stream = nodeFs.createReadStream(filePath);
		stream.pipe(req);
		stream.on('error', err => {
			req.destroy();
			reject(err);
		});
	});
};

const uploadWithFetch = async ({ url, filePath, headers, timeoutMs, agent }) => {
	const fileStream = nodeFs.createReadStream(filePath);
	const dispatcher = isFetchDispatcher(agent) ? agent : undefined;
	try {
		const response = await globalThis.fetch(url, {
			...(dispatcher ? { dispatcher } : {}),
			method: 'POST',
			body: nodeStream.Readable.toWeb(fileStream),
			headers,
			duplex: 'half',
			signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined
		});
		try {
			return await response.json();
		} catch {
			return undefined;
		}
	} finally {
		fileStream.destroy();
	}
};

const uploadMedia = async (params, logger) => {
	if (isNodeRuntime()) {
		logger?.debug('Using Node.js HTTP module for media upload');
		return (0, uploadWithNodeHttp)(params);
	}
	logger?.debug('Using Fetch API for media upload');
	return uploadWithFetch(params);
};

const getWAUploadToServer = ({ customUploadHosts = [], fetchAgent, logger, options }, refreshMediaConn) => {
	return async (filePath, { mediaType, fileEncSha256B64, timeoutMs }) => {

		let uploadInfo = await refreshMediaConn(false);
		let urls;
		const hosts = [...customUploadHosts, ...uploadInfo.hosts];
		fileEncSha256B64 = (0, encodeBase64EncodedStringForUpload)(fileEncSha256B64);

		const customHeaders = Object.fromEntries(new Headers(options?.headers).entries());
		const headers = {
			...customHeaders,
			'Content-Type': 'application/octet-stream',
			Origin: Defaults.DEFAULT_ORIGIN
		};
		for (const { hostname } of hosts) {
			logger.debug(`uploading to "${hostname}"`);
			const auth = encodeURIComponent(uploadInfo.auth);
			const url = `https://${hostname}${Defaults.MEDIA_PATH_MAP[mediaType]}/${fileEncSha256B64}?auth=${auth}&token=${fileEncSha256B64}`;
			let result;
			try {
				result = await uploadMedia(
					{
						url,
						filePath,
						headers,
						timeoutMs,
						agent: fetchAgent
					},
					logger
				);
				if (result?.url || result?.direct_path) {
					urls = {
						mediaUrl: result.url,
						directPath: result.direct_path,
						meta_hmac: result.meta_hmac,
						fbid: result.fbid,
						ts: result.ts
					};
					break;
				} else {
					uploadInfo = await refreshMediaConn(true);
					throw new Error(`upload failed, reason: ${JSON.stringify(result)}`);
				}
			} catch (error) {
				const isLast = hosts[hosts.length - 1]?.hostname === hostname;
				logger.warn(
					{ trace: error?.stack, uploadResult: result },
					`Error in uploading to ${hostname} ${isLast ? '' : ', retrying...'}`
				);
			}
		}
		if (!urls) {
			throw new Boom.Boom('Media upload failed on all hosts', { statusCode: 500 });
		}
		return urls;
	};
};

const getMediaRetryKey = mediaKey => {
	if (typeof mediaKey === 'string') {
		mediaKey = Buffer.from(mediaKey.replace('data:;base64,', ''), 'base64');
	}
	return crypto.hkdf(mediaKey, 32, { info: 'WhatsApp Media Retry Notification' });
};

const encryptMediaRetryRequest = (key, mediaKey, meId) => {
	const recp = { stanzaId: key.id };
	const recpBuffer = WAProto.proto.ServerErrorReceipt.encode(recp).finish();
	const iv = nodeCrypto.randomBytes(12);
	const retryKey = getMediaRetryKey(mediaKey);
	const ciphertext = crypto.aesEncryptGCM(recpBuffer, retryKey, iv, Buffer.from(key.id));
	const req = {
		tag: 'receipt',
		attrs: {
			id: key.id,
			to: WABinary.jidNormalizedUser(meId),
			type: 'server-error'
		},
		content: [

			{
				tag: 'encrypt',
				attrs: {},
				content: [
					{ tag: 'enc_p', attrs: {}, content: ciphertext },
					{ tag: 'enc_iv', attrs: {}, content: iv }
				]
			},
			{
				tag: 'rmr',
				attrs: {
					jid: key.remoteJid,
					from_me: (!!key.fromMe).toString(),

					participant: key.participant || undefined
				}
			}
		]
	};
	return req;
};

const decodeMediaRetryNode = node => {
	const rmrNode = WABinary.getBinaryNodeChild(node, 'rmr');
	const event = {
		key: {
			id: node.attrs.id,
			remoteJid: rmrNode.attrs.jid,
			fromMe: rmrNode.attrs.from_me === 'true',
			participant: rmrNode.attrs.participant
		}
	};
	const errorNode = WABinary.getBinaryNodeChild(node, 'error');
	if (errorNode) {
		const errorCode = +errorNode.attrs.code;
		event.error = new Boom.Boom(`Failed to re-upload media (${errorCode})`, {
			data: errorNode.attrs,
			statusCode: (0, getStatusCodeForMediaRetry)(errorCode)
		});
	} else {
		const encryptedInfoNode = WABinary.getBinaryNodeChild(node, 'encrypt');
		const ciphertext = WABinary.getBinaryNodeChildBuffer(encryptedInfoNode, 'enc_p');
		const iv = WABinary.getBinaryNodeChildBuffer(encryptedInfoNode, 'enc_iv');
		if (ciphertext && iv) {
			event.media = { ciphertext, iv };
		} else {
			event.error = new Boom.Boom('Failed to re-upload media (missing ciphertext)', { statusCode: 404 });
		}
	}
	return event;
};

const decryptMediaRetryData = ({ ciphertext, iv }, mediaKey, msgId) => {
	const retryKey = getMediaRetryKey(mediaKey);
	const plaintext = crypto.aesDecryptGCM(ciphertext, retryKey, iv, Buffer.from(msgId));
	return WAProto.proto.MediaRetryNotification.decode(plaintext);
};

const getStatusCodeForMediaRetry = code => MEDIA_RETRY_STATUS_MAP[code];

const MEDIA_RETRY_STATUS_MAP = {
	[WAProto.proto.MediaRetryNotification.ResultType.SUCCESS]: 200,
	[WAProto.proto.MediaRetryNotification.ResultType.DECRYPTION_ERROR]: 412,
	[WAProto.proto.MediaRetryNotification.ResultType.NOT_FOUND]: 404,
	[WAProto.proto.MediaRetryNotification.ResultType.GENERAL_ERROR]: 418
};
