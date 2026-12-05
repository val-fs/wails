import * as fs from 'node:fs/promises';
import * as nodePath from 'node:path';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import * as nodeZlib from 'node:zlib';
import { createBufferedReader } from './auth-store-buffered-reader.js';
import { reportError } from './error-reporter.js';

const FILE_MAGIC = Buffer.from('WAILS01\0');
const FRAME_MAGIC = Buffer.from('TXN1');
const FILE_HEADER_SIZE = FILE_MAGIC.length;
const FRAME_HEADER_SIZE = 12;
const RECORD_HEADER_SIZE = 9;
const MAX_FRAME_SIZE = 64 * 1024 * 1024;
const MAX_BATCH_SIZE = 8 * 1024 * 1024;
const DEFAULT_COMPACT_THRESHOLD = 16 * 1024 * 1024;
const STORE_KEY_TYPES = [
	'sender-key-memory',
	'selective-group-message',
	'app-state-sync-key',
	'app-state-sync-version',
	'device-list',
	'identity-key',
	'lid-mapping',
	'pre-key',
	'sender-key',
	'session',
	'tctoken'
];

const reportStartupPhase = (callback, phase, startedAt, details = {}, options = {}) => {
	if (typeof callback !== 'function') return;
	try {
		callback({ phase, durationMs: Number((performance.now() - startedAt).toFixed(2)), ...details });
	} catch (error) {
		reportError(error, 'AuthStore startup observer', { logger: options.logger, onError: options.onError, emitToConsole: options.emitErrorsToConsole === true }, { phase });
	}
};

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function acquireProcessLock(lockPath) {
	const token = randomUUID();
	const metadata = JSON.stringify({ pid: process.pid, token, createdAt: Date.now() });

	for (let attempt = 0; attempt < 20; attempt++) {
		let handle;
		let created = false;
		try {
			handle = await fs.open(lockPath, 'wx', 0o600);
			created = true;
			await handle.writeFile(metadata);
			await handle.close();
			return async () => {
				try {
					const current = JSON.parse(await fs.readFile(lockPath, 'utf8'));
					if (current.token === token && current.pid === process.pid) {
						await fs.unlink(lockPath);
					}
				} catch (error) {
					if (error?.code !== 'ENOENT') throw error;
				}
			};
		} catch (error) {
			await handle?.close().catch(() => {});
			if (created) await fs.unlink(lockPath).catch(() => {});
			if (error?.code !== 'EEXIST') throw error;

			let current;
			try {
				current = JSON.parse(await fs.readFile(lockPath, 'utf8'));
			} catch (readError) {
				const lockStat = await fs.stat(lockPath).catch(() => null);
				if (lockStat && Date.now() - lockStat.mtimeMs > 30_000) {
					await fs.unlink(lockPath).catch(() => {});
					continue;
				}
				if (readError?.code === 'ENOENT') continue;
				await delay(50);
				continue;
			}

			const pid = Number(current.pid);
			if (!Number.isSafeInteger(pid) || pid <= 0) {
				throw new Error('AuthStore lock file is invalid; inspect the session folder before removing it');
			}
			let processAlive = true;
			try {
				process.kill(pid, 0);
			} catch (processError) {
				processAlive = processError?.code !== 'ESRCH';
			}
			if (processAlive) {
				throw new Error(`AuthStore session is already open by process ${pid}\n${processAlive ?? ''}`);
			}

			const latest = await fs.readFile(lockPath, 'utf8').then(JSON.parse).catch(() => null);
			if (latest?.token === current.token) {
				await fs.unlink(lockPath).catch(() => {});
			}
		}
	}

	throw new Error('AuthStore could not acquire the session lock');
}

let crcTable;

const getCrcTable = () => {
	if (crcTable) return crcTable;
	crcTable = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) {
			c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		}
		crcTable[n] = c >>> 0;
	}
	return crcTable;
};

function crc32(buffer) {
	if (typeof nodeZlib.crc32 === 'function') {
		return nodeZlib.crc32(buffer) >>> 0;
	}
	const table = getCrcTable();
	let crc = 0xffffffff;
	for (let i = 0; i < buffer.length; i++) {
		crc = table[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
	}
	return (crc ^ 0xffffffff) >>> 0;
}

async function readExact(handle, length, position) {
	const buffer = Buffer.allocUnsafe(length);
	let offset = 0;
	while (offset < length) {
		const { bytesRead } = await handle.read(buffer, offset, length - offset, position + offset);
		if (bytesRead === 0) return null;
		offset += bytesRead;
	}
	return buffer;
}

async function writeAll(handle, buffer) {
	let offset = 0;
	while (offset < buffer.length) {
		const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset, null);
		if (bytesWritten === 0) throw new Error('AuthStore could not complete a file write');
		offset += bytesWritten;
	}
}

function encodeFrame(sequence, mutations) {
	let payloadSize = 12;
	const encoded = mutations.map(({ key, value }) => {
		const keyBuffer = Buffer.from(key);
		if (keyBuffer.length === 0 || keyBuffer.length > 4096) {
			throw new Error(`AuthStore key length is invalid: ${keyBuffer.length}`);
		}
		const valueBuffer = value === null ? null : Buffer.from(value);
		payloadSize += RECORD_HEADER_SIZE + keyBuffer.length + (valueBuffer?.length ?? 0);
		return { key, keyBuffer, valueBuffer };
	});

	if (payloadSize > MAX_FRAME_SIZE) {
		throw new Error(`AuthStore transaction exceeds ${MAX_FRAME_SIZE} bytes`);
	}

	const payload = Buffer.allocUnsafe(payloadSize);
	payload.writeBigUInt64LE(BigInt(sequence), 0);
	payload.writeUInt32LE(encoded.length, 8);

	const indexChanges = [];
	let cursor = 12;
	for (const item of encoded) {
		const deleted = item.valueBuffer === null;
		payload[cursor] = deleted ? 0 : 1;
		payload.writeUInt32LE(item.keyBuffer.length, cursor + 1);
		payload.writeUInt32LE(item.valueBuffer?.length ?? 0, cursor + 5);
		cursor += RECORD_HEADER_SIZE;
		item.keyBuffer.copy(payload, cursor);
		cursor += item.keyBuffer.length;

		if (item.valueBuffer) {
			const valueOffset = FRAME_HEADER_SIZE + cursor;
			item.valueBuffer.copy(payload, cursor);
			cursor += item.valueBuffer.length;
			indexChanges.push({ key: item.key, valueOffset, length: item.valueBuffer.length });
		} else {
			indexChanges.push({ key: item.key, deleted: true });
		}
	}

	const header = Buffer.allocUnsafe(FRAME_HEADER_SIZE);
	FRAME_MAGIC.copy(header, 0);
	header.writeUInt32LE(payload.length, 4);
	header.writeUInt32LE(crc32(payload), 8);

	return { buffer: Buffer.concat([header, payload]), indexChanges, sequence };
}

function applyFrame(payload, frameOffset, index) {
	if (payload.length < 12) throw new Error('AuthStore transaction header is truncated');
	const sequence = Number(payload.readBigUInt64LE(0));
	const count = payload.readUInt32LE(8);
	let cursor = 12;

	for (let i = 0; i < count; i++) {
		if (cursor + RECORD_HEADER_SIZE > payload.length) {
			throw new Error('AuthStore record header is truncated');
		}
		const operation = payload[cursor];
		const keyLength = payload.readUInt32LE(cursor + 1);
		const valueLength = payload.readUInt32LE(cursor + 5);
		cursor += RECORD_HEADER_SIZE;

		if (keyLength === 0 || keyLength > 4096 || cursor + keyLength > payload.length) {
			throw new Error('AuthStore record key is invalid');
		}
		const key = payload.toString('utf8', cursor, cursor + keyLength);
		cursor += keyLength;

		if (operation === 0) {
			if (valueLength !== 0) throw new Error('AuthStore tombstone contains a value');
			index.delete(key);
		} else if (operation === 1) {
			if (cursor + valueLength > payload.length) throw new Error('AuthStore value is truncated');
			index.set(key, {
				offset: frameOffset + FRAME_HEADER_SIZE + cursor,
				length: valueLength
			});
			cursor += valueLength;
		} else {
			throw new Error(`AuthStore operation ${operation} is unknown`);
		}
	}

	if (cursor !== payload.length) throw new Error('AuthStore transaction has trailing data');
	return sequence;
}

async function syncDirectory(folder) {
	let handle;
	try {
		handle = await fs.open(folder, 'r');
		await handle.sync();
	} catch (error) {
		if (!['EINVAL', 'ENOTSUP', 'EISDIR', 'EBADF'].includes(error?.code)) reportError(error, 'syncing AuthStore directory');
	} finally {
		await handle?.close().catch(() => {});
	}
}

async function writeFrame(handle, frame) {
	await writeAll(handle, frame.buffer);
}

async function createInitialStore(folder, storePath, tempPath, migrateLegacyFiles) {
	const entries = migrateLegacyFiles
		? await fs.readdir(folder, { withFileTypes: true })
		: [];
	const legacyFiles = entries
		.filter(entry => entry.isFile() && entry.name.endsWith('.json'))
		.map(entry => entry.name);

	await fs.unlink(tempPath).catch(() => {});
	const handle = await fs.open(tempPath, 'w+', 0o600);
	let sequence = 0;
	let batch = [];
	let batchBytes = 12;

	try {
		await writeAll(handle, FILE_MAGIC);

		const flushBatch = async () => {
			if (batch.length === 0) return;
			const frame = encodeFrame(++sequence, batch);
			await writeAll(handle, frame.buffer);
			batch = [];
			batchBytes = 12;
		};

		for (const name of legacyFiles) {
			const filePath = nodePath.join(folder, name);
			const raw = await fs.readFile(filePath);
			JSON.parse(raw.toString('utf8'));
			const nameLength = Buffer.byteLength(name);
			if (batchBytes + nameLength + raw.length + RECORD_HEADER_SIZE > MAX_BATCH_SIZE && batch.length) {
				await flushBatch();
			}
			if (raw.length + nameLength + RECORD_HEADER_SIZE + 12 > MAX_FRAME_SIZE) {
				throw new Error(`Legacy auth file is too large to migrate: ${name}`);
			}
			batch.push({ key: name, value: raw });
			batchBytes += nameLength + raw.length + RECORD_HEADER_SIZE;
		}

		await flushBatch();
		await handle.sync();
	} catch (error) {
		await handle.close().catch(() => {});
		await fs.unlink(tempPath).catch(() => {});
		throw new Error(`AuthStore migration failed: ${error.message}`, { cause: error });
	}

	await handle.close();
	await fs.rename(tempPath, storePath);
	await syncDirectory(folder);
}

async function cleanLegacyFiles(folder, knownFiles) {
	const files = knownFiles ?? (await fs.readdir(folder, { withFileTypes: true }))
		.filter(entry => entry.isFile() && (entry.name.endsWith('.json') || entry.name.endsWith('.json.tmp')))
		.map(entry => entry.name);
	const cleanup = new Set(files);
	for (const name of files) {
		if (name.endsWith('.json')) cleanup.add(`${name}.tmp`);
	}

	const names = [...cleanup];
	for (let offset = 0; offset < names.length; offset += 128) {
		const batch = names.slice(offset, offset + 128);
		await Promise.all(batch.map(name => fs.unlink(nodePath.join(folder, name)).catch(() => {})));
	}
}

async function scanStore(storePath) {
	let handle = await fs.open(storePath, 'r+');
	const stat = await handle.stat();
	const index = new Map();
	let sequence = 0;
	let position = 0;
	let liveBytes = 0;
	let modified = false;

	try {
		if (stat.size < FILE_HEADER_SIZE) {
			if (stat.size !== 0) throw new Error('AuthStore file header is incomplete');
			await writeAll(handle, FILE_MAGIC);
			await handle.sync();
			return { handle, index, sequence, logBytes: FILE_HEADER_SIZE, liveBytes };
		}

		const magic = await readExact(handle, FILE_HEADER_SIZE, 0);
		if (!magic.equals(FILE_MAGIC)) throw new Error('AuthStore file format is not recognized');
		const readBuffered = createBufferedReader(handle, stat.size);
		position = FILE_HEADER_SIZE;

		while (position < stat.size) {
			const remaining = stat.size - position;
			if (remaining < FRAME_HEADER_SIZE) {
				await handle.truncate(position);
				modified = true;
				break;
			}

			const header = await readBuffered(FRAME_HEADER_SIZE, position);
			if (!header.subarray(0, 4).equals(FRAME_MAGIC)) {
				throw new Error(`AuthStore frame marker is corrupt at offset ${position}`);
			}
			const payloadLength = header.readUInt32LE(4);
			const expectedCrc = header.readUInt32LE(8);
			if (payloadLength < 12 || payloadLength > MAX_FRAME_SIZE) {
				throw new Error(`AuthStore frame length is invalid at offset ${position}`);
			}
			if (position + FRAME_HEADER_SIZE + payloadLength > stat.size) {
				await handle.truncate(position);
				modified = true;
				break;
			}

			const payload = await readBuffered(payloadLength, position + FRAME_HEADER_SIZE);
			if (crc32(payload) !== expectedCrc) {
				throw new Error(`AuthStore checksum mismatch at offset ${position}`);
			}
			const nextSequence = applyFrame(payload, position, index);
			if (!Number.isSafeInteger(nextSequence) || nextSequence <= sequence) {
				throw new Error(`AuthStore sequence is invalid at offset ${position}`);
			}
			sequence = nextSequence;
			position += FRAME_HEADER_SIZE + payloadLength;
		}

		for (const [key, entry] of index) liveBytes += Buffer.byteLength(key) + entry.length + RECORD_HEADER_SIZE;
		if (modified) await handle.sync();
		return { handle, index, sequence, logBytes: position, liveBytes };
	} catch (error) {
		await handle.close().catch(() => {});
		throw error;
	}
}

const validateStorePathSegment = (value, label) => {
	if (typeof value !== 'string' || value.length === 0 || value !== value.trim()) {
		throw new TypeError(`AuthStore ${label} must be a non-empty string without surrounding whitespace`);
	}
	if (value === '.' || value === '..' || /[<>:"/\\|?*\x00-\x1f]/.test(value) || /[. ]$/.test(value)) {
		throw new TypeError(`AuthStore ${label} contains characters that are not safe for a portable file path`);
	}
	if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value)) {
		throw new TypeError(`AuthStore ${label} uses a reserved file name`);
	}
	return value;
};

const resolveAuthStorePaths = (folder, options = {}) => {
	const baseDirectory = nodePath.resolve(folder);
	const id = options.id === undefined || options.id === null
		? null
		: validateStorePathSegment(options.id, 'id');
	const filename = validateStorePathSegment(options.filename ?? 'auth', 'filename');
	const directory = id ? nodePath.join(baseDirectory, id) : baseDirectory;
	const storePath = nodePath.join(directory, `${filename}.store`);
	return {
		baseDirectory,
		directory,
		id,
		filename,
		storePath,
		tempPath: `${storePath}.tmp`,
		lockPath: `${storePath}.lock`,
		migrateLegacyFiles: options.migrateLegacyFiles === true || (options.migrateLegacyFiles !== false && filename === 'auth')
	};
};

const openAuthStateStore = async (folder, options = {}) => {
	const startupObserver = options.onStartupPhase;
	const startupStartedAt = performance.now();
	let phaseStartedAt = performance.now();
	const paths = resolveAuthStorePaths(folder, options);
	const { directory, id, storePath, tempPath, lockPath, migrateLegacyFiles } = paths;
	const requestedThreshold = Number(options.compactThresholdBytes ?? DEFAULT_COMPACT_THRESHOLD);
	const compactThresholdBytes = Number.isFinite(requestedThreshold) && requestedThreshold > 0
		? Math.max(1024 * 1024, requestedThreshold)
		: DEFAULT_COMPACT_THRESHOLD;

	await fs.mkdir(directory, { recursive: true });
	reportStartupPhase(startupObserver, 'auth-directory-ready', phaseStartedAt, {}, options);
	phaseStartedAt = performance.now();
	const releaseProcessLock = await acquireProcessLock(lockPath);
	reportStartupPhase(startupObserver, 'auth-lock-acquired', phaseStartedAt, {}, options);
	let scanned;
	let fileHandle;
	try {
		let storeExists = true;
		try {
			await fs.stat(storePath);
		} catch (error) {
			if (error?.code === 'ENOENT') storeExists = false;
			else throw error;
		}
		if (!storeExists) {
			phaseStartedAt = performance.now();
			await createInitialStore(directory, storePath, tempPath, migrateLegacyFiles);
			reportStartupPhase(startupObserver, 'auth-store-created', phaseStartedAt, {}, options);
		} else {
			await fs.unlink(tempPath).catch(() => {});
		}

		phaseStartedAt = performance.now();
		scanned = await scanStore(storePath);
		reportStartupPhase(startupObserver, 'auth-store-scanned', phaseStartedAt, { fileSizeBytes: scanned.logBytes, indexedEntries: scanned.index.size, storeFile: nodePath.basename(storePath), sessionId: id }, options);
		fileHandle = await fs.open(storePath, 'a+', 0o600);
	} catch (error) {
		await scanned?.handle?.close().catch(() => {});
		await releaseProcessLock().catch(() => {});
		throw error;
	}
	let index = scanned.index;
	let sequence = scanned.sequence;
	let logBytes = scanned.logBytes;
	let liveBytes = scanned.liveBytes;
	await scanned.handle.close();

	phaseStartedAt = performance.now();
	if (migrateLegacyFiles) {
		await cleanLegacyFiles(directory);
		reportStartupPhase(startupObserver, 'auth-legacy-cleanup', phaseStartedAt, {}, options);
	}
	reportStartupPhase(startupObserver, 'auth-store-ready', startupStartedAt, { fileSizeBytes: logBytes, indexedEntries: index.size, storeFile: nodePath.basename(storePath), sessionId: id }, options);

	let writeQueue = Promise.resolve();
	let activeReaders = 0;
	let compactionGate = null;
	let resolveReaders = null;
	let closed = false;
	let closing = false;
	let closePromise;

	const withRead = async work => {
		if (closing || closed) throw new Error('AuthStore is closed');
		if (compactionGate) await compactionGate;
		if (closing || closed) throw new Error('AuthStore is closed');
		activeReaders += 1;
		const currentHandle = fileHandle;
		const currentIndex = index;
		try {
			return await work(currentHandle, currentIndex);
		} finally {
			activeReaders -= 1;
			if (activeReaders === 0 && resolveReaders) {
				const resolve = resolveReaders;
				resolveReaders = null;
				resolve();
			}
		}
	};

	const compact = async () => {
		let releaseGate;
		compactionGate = new Promise(resolve => {
			releaseGate = resolve;
		});

		try {
			if (activeReaders > 0) {
				await new Promise(resolve => {
					resolveReaders = resolve;
				});
			}

			const tempHandle = await fs.open(tempPath, 'w+', 0o600);
			let tempPosition = 0;
			let tempSequence = 0;
			let snapshotBatch = [];
			let snapshotBytes = 12;
			const nextIndex = new Map();
			const oldHandle = fileHandle;
			let renamed = false;

			try {
				await writeAll(tempHandle, FILE_MAGIC);
				tempPosition += FILE_HEADER_SIZE;

				const flushSnapshotBatch = async () => {
					if (!snapshotBatch.length) return;
					const frame = encodeFrame(++tempSequence, snapshotBatch);
					await writeFrame(tempHandle, frame);
					for (const change of frame.indexChanges) {
						if (change.deleted) continue;
						nextIndex.set(change.key, {
							offset: tempPosition + change.valueOffset,
							length: change.length
						});
					}
					tempPosition += frame.buffer.length;
					snapshotBatch = [];
					snapshotBytes = 12;
				};

				for (const [key, entry] of index) {
					const value = await readExact(oldHandle, entry.length, entry.offset);
					if (!value) throw new Error(`AuthStore could not read key during compaction: ${key}`);
					const mutationSize = Buffer.byteLength(key) + value.length + RECORD_HEADER_SIZE;
					if (snapshotBytes + mutationSize > MAX_BATCH_SIZE && snapshotBatch.length) {
						await flushSnapshotBatch();
					}
					snapshotBatch.push({ key, value });
					snapshotBytes += mutationSize;
				}

				await flushSnapshotBatch();
				await tempHandle.sync();
				await fs.rename(tempPath, storePath);
				renamed = true;
				fileHandle = tempHandle;
				index = nextIndex;
				sequence = tempSequence;
				logBytes = tempPosition;
				liveBytes = tempPosition - FILE_HEADER_SIZE;
				await syncDirectory(directory);
				await oldHandle.close();
			} catch (error) {
				if (!renamed) {
					await tempHandle.close().catch(() => {});
					await fs.unlink(tempPath).catch(() => {});
				}
				throw error;
			}
		} finally {
			const release = releaseGate;
			compactionGate = null;
			release();
		}
	};

	const writeBatch = async mutations => {
		let nextSequence = sequence;
		let pending = [];
		let pendingSize = 12;
		let frames = [];
		let framesSize = 0;

		const commitFrames = async () => {
			if (!frames.length) return;
			const batch = Buffer.concat(frames.map(frame => frame.buffer), framesSize);
			const startOffset = (await fileHandle.stat()).size;
			try {
				await writeAll(fileHandle, batch);
				await fileHandle.sync();
			} catch (error) {
				await fileHandle.truncate(startOffset).catch(() => {});
				await fileHandle.sync().catch(() => {});
				throw error;
			}

			let frameOffset = startOffset;
			for (const frame of frames) {
				for (const change of frame.indexChanges) {
					const previous = index.get(change.key);
					if (previous) liveBytes -= Buffer.byteLength(change.key) + previous.length + RECORD_HEADER_SIZE;
					if (change.deleted) {
						index.delete(change.key);
					} else {
						index.set(change.key, {
							offset: frameOffset + change.valueOffset,
							length: change.length
						});
						liveBytes += Buffer.byteLength(change.key) + change.length + RECORD_HEADER_SIZE;
					}
				}
				frameOffset += frame.buffer.length;
			}

			sequence = frames[frames.length - 1].sequence;
			logBytes = startOffset + batch.length;
			frames = [];
			framesSize = 0;

			if (logBytes >= compactThresholdBytes && logBytes > Math.max(compactThresholdBytes * 1.5, liveBytes * 1.5)) {
				await compact();
			}
		};

		const flushPending = () => {
			if (!pending.length) return;
			const frame = encodeFrame(++nextSequence, pending);
			frames.push(frame);
			framesSize += frame.buffer.length;
			pending = [];
			pendingSize = 12;
		};

		for (const mutation of mutations) {
			const mutationSize = Buffer.byteLength(mutation.key) + (mutation.value?.length ?? 0) + RECORD_HEADER_SIZE;
			if (mutationSize + 12 > MAX_FRAME_SIZE) {
				throw new Error(`AuthStore value is too large for key ${mutation.key}`);
			}
			if (pendingSize + mutationSize > MAX_BATCH_SIZE && pending.length) flushPending();
			pending.push(mutation);
			pendingSize += mutationSize;
			if (framesSize >= MAX_BATCH_SIZE) await commitFrames();
		}

		flushPending();
		await commitFrames();
	};

	let pendingMutations = [];
	let pendingWaiters = [];
	let pendingBytes = 0;
	let flushScheduled = false;

	const flushPendingWrites = () => {
		flushScheduled = false;
		if (!pendingMutations.length) return;

		const mutations = pendingMutations;
		const waiters = pendingWaiters;
		pendingMutations = [];
		pendingWaiters = [];
		pendingBytes = 0;

		const operation = writeQueue.then(() => {
			if (closed) throw new Error('AuthStore is closed');
			return writeBatch(mutations);
		});
		writeQueue = operation.catch(() => {});
		operation.then(
			() => waiters.forEach(waiter => waiter.resolve()),
			error => waiters.forEach(waiter => waiter.reject(error))
		);
	};

	const append = mutations => new Promise((resolve, reject) => {
		if (closing || closed) {
			reject(new Error('AuthStore is closed'));
			return;
		}
		if (!mutations.length) {
			resolve();
			return;
		}

		let snapshots;
		try {
			snapshots = mutations.map(({ key, value }) => {
				if (typeof key !== 'string') throw new TypeError('AuthStore key must be a string');
				const keyLength = Buffer.byteLength(key);
				if (keyLength === 0 || keyLength > 4096) {
					throw new Error(`AuthStore key length is invalid: ${keyLength}`);
				}
				const snapshot = value === null ? null : Buffer.from(value);
				const mutationSize = keyLength + (snapshot?.length ?? 0) + RECORD_HEADER_SIZE;
				if (mutationSize + 12 > MAX_FRAME_SIZE) {
					throw new Error(`AuthStore value is too large for key ${key}`);
				}
				return { key, value: snapshot, size: mutationSize };
			});
		} catch (error) {
			reject(error);
			return;
		}
		for (const mutation of snapshots) {
			pendingMutations.push({ key: mutation.key, value: mutation.value });
			pendingBytes += mutation.size;
		}
		pendingWaiters.push({ resolve, reject });
		if (!flushScheduled) {
			flushScheduled = true;
			queueMicrotask(flushPendingWrites);
		}
		if (pendingBytes >= MAX_BATCH_SIZE) {
			queueMicrotask(flushPendingWrites);
		}
	});

	let compactPromise = null;
	const compactStore = async () => {
		if (compactPromise) return compactPromise;
		if (closing || closed) throw new Error('AuthStore is closed');
		if (pendingMutations.length) flushPendingWrites();
		const operation = writeQueue.then(() => {
			if (closing || closed) throw new Error('AuthStore is closed');
			return compact();
		});
		compactPromise = operation;
		writeQueue = operation.catch(() => {});
		try {
			return await operation;
		} finally {
			if (compactPromise === operation) compactPromise = null;
		}
	};

	const getCategoryStats = () => {
		const categories = {};
		for (const [key, entry] of index) {
			const category = STORE_KEY_TYPES.find(type => key.startsWith(`${type}-`)) || 'other';
			const stats = categories[category] || (categories[category] = { entries: 0, bytes: 0 });
			stats.entries += 1;
			stats.bytes += Buffer.byteLength(key) + entry.length + RECORD_HEADER_SIZE;
		}
		return categories;
	};

	const compactIfNeeded = async (options = {}) => {
		if (closing || closed) throw new Error('AuthStore is closed');
		if (pendingMutations.length) flushPendingWrites();
		await writeQueue;
		const minimumBytes = Number.isSafeInteger(options.minimumBytes) && options.minimumBytes >= 0
			? options.minimumBytes
			: 4 * 1024 * 1024;
		const minimumWasteBytes = Number.isSafeInteger(options.minimumWasteBytes) && options.minimumWasteBytes >= 0
			? options.minimumWasteBytes
			: 1024 * 1024;
		const minimumWasteRatio = Number.isFinite(options.minimumWasteRatio) && options.minimumWasteRatio >= 1
			? options.minimumWasteRatio
			: 1.15;
		const beforeBytes = logBytes;
		const currentLiveBytes = liveBytes + FILE_HEADER_SIZE;
		const obsoleteBytes = Math.max(0, beforeBytes - currentLiveBytes);
		const wasteRatio = liveBytes > 0 ? (beforeBytes - FILE_HEADER_SIZE) / liveBytes : Infinity;
		const skipReason = beforeBytes < minimumBytes
			? 'below-minimum-size'
			: obsoleteBytes < minimumWasteBytes
				? 'insufficient-obsolete-bytes'
				: wasteRatio < minimumWasteRatio
					? 'insufficient-waste-ratio'
					: null;
		if (skipReason) {
			return {
				compacted: false,
				skipReason,
				thresholds: { minimumBytes, minimumWasteBytes, minimumWasteRatio },
				wasteRatio: Number.isFinite(wasteRatio) ? Number(wasteRatio.toFixed(3)) : null,
				fileSizeBeforeBytes: beforeBytes,
				liveBytes: currentLiveBytes,
				obsoleteBytes,
				entries: index.size,
				keyCategories: getCategoryStats()
			};
		}
		await compactStore();
		return {
			compacted: true,
			skipReason: null,
			thresholds: { minimumBytes, minimumWasteBytes, minimumWasteRatio },
			fileSizeBeforeBytes: beforeBytes,
			fileSizeAfterBytes: logBytes,
			liveBytes: liveBytes + FILE_HEADER_SIZE,
			obsoleteBytes: Math.max(0, beforeBytes - logBytes),
			reclaimedBytes: Math.max(0, beforeBytes - logBytes),
			entries: index.size,
			keyCategories: getCategoryStats()
		};
	};

	const get = async key => withRead(async (handle, currentIndex) => {
		const entry = currentIndex.get(key);
		if (!entry) return null;
		const raw = await readExact(handle, entry.length, entry.offset);
		if (!raw) throw new Error(`AuthStore could not read key: ${key}`);
		return raw;
	});

	const getMany = async keys => withRead(async (handle, currentIndex) => {
		const result = new Map();
		const batchSize = 64;
		for (let offset = 0; offset < keys.length; offset += batchSize) {
			const batch = keys.slice(offset, offset + batchSize);
			const values = await Promise.all(batch.map(async key => {
				const entry = currentIndex.get(key);
				if (!entry) return [key, null];
				const raw = await readExact(handle, entry.length, entry.offset);
				if (!raw) throw new Error(`AuthStore could not read key: ${key}`);
				return [key, raw];
			}));
			for (const [key, value] of values) {
				if (value !== null) result.set(key, value);
			}
		}
		return result;
	});

	const listKeys = async () => withRead(async (_handle, currentIndex) => [...currentIndex.keys()]);

	const setMany = async mutations => append(mutations);
	const set = async (key, raw) => append([{ key, value: Buffer.from(raw) }]);
	const remove = async key => append([{ key, value: null }]);

	return {
		get,
		getMany,
		listKeys,
		set,
		remove,
		setMany,
		get size() {
			return index.size;
		},
		get fileSize() {
			return logBytes;
		},
		get liveSize() {
			return liveBytes + FILE_HEADER_SIZE;
		},
		compact: compactStore,
		compactIfNeeded,
		close: () => {
			if (closePromise) return closePromise;
			closing = true;
			if (pendingMutations.length) flushPendingWrites();
			closePromise = (async () => {
				await writeQueue;
				if (activeReaders > 0) {
					await new Promise(resolve => {
						const previous = resolveReaders;
						resolveReaders = () => {
							previous?.();
							resolve();
						};
					});
				}
				closed = true;
				try {
					await fileHandle.sync();
					await fileHandle.close();
				} finally {
					await releaseProcessLock();
				}
			})();
			return closePromise;
		}
	};
};

export { openAuthStateStore, resolveAuthStorePaths };
