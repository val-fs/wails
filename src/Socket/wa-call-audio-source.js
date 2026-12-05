import { spawn } from 'node:child_process';

const SAMPLE_RATE = 16000;
const FRAME_SAMPLES = 960;
const BYTES_PER_SAMPLE = 2;
const FRAME_BYTES = FRAME_SAMPLES * BYTES_PER_SAMPLE;
const FRAME_DURATION_MS = 60;

export const createFfmpegPcmSource = ({
	inputPath,
	onFrame,
	ffmpegPath = 'ffmpeg',
	prefillFrames = 2,
	maxBufferedFrames = 8
} = {}) => {
	if (typeof inputPath !== 'string' || !inputPath) throw new TypeError('An audio input path is required');
	if (typeof onFrame !== 'function') throw new TypeError('An onFrame callback is required');
	if (!Number.isInteger(prefillFrames) || prefillFrames < 1) throw new RangeError('prefillFrames must be a positive integer');
	if (!Number.isInteger(maxBufferedFrames) || maxBufferedFrames < prefillFrames) throw new RangeError('maxBufferedFrames must be an integer greater than or equal to prefillFrames');

	let child;
	let state = 'idle';
	let stopRequested = false;
	let processClosed = false;
	let completion;
	let resolveCompletion;
	let rejectCompletion;
	let frameError;
	let pending = Buffer.alloc(0);
	let frameQueue = [];
	let frameCount = 0;
	let silenceFrames = 0;
	let timer;
	let killTimer;

	const getStats = () => ({
		frames: frameCount,
		silenceFrames,
		sampleRate: SAMPLE_RATE,
		channels: 1,
		frameSamples: FRAME_SAMPLES,
		frameDurationMs: FRAME_DURATION_MS
	});

	const clearTimer = () => {
		if (timer) clearTimeout(timer);
		timer = undefined;
	};

	const clearKillTimer = () => {
		if (killTimer) clearTimeout(killTimer);
		killTimer = undefined;
	};
	const terminateChild = () => {
		try { child?.kill('SIGTERM'); } catch {}
		if (!child || killTimer) return;
		killTimer = setTimeout(() => {
			if (child.exitCode === null && child.signalCode === null) {
				try { child.kill('SIGKILL'); } catch {}
			}
		}, 2000);
		killTimer.unref?.();
	};

	const finish = () => {
		if (state === 'ended' || state === 'stopped' || state === 'failed') return;
		clearTimer();
		clearKillTimer();
		state = stopRequested ? 'stopped' : 'ended';
		resolveCompletion?.(getStats());
	};

	const fail = error => {
		if (state === 'failed' || state === 'ended' || state === 'stopped') return;
		clearTimer();
		clearKillTimer();
		state = 'failed';
		frameError = error;
		try { child?.kill('SIGKILL'); } catch {}
		rejectCompletion?.(error);
	};

	const emitFrame = bytes => {
		const frame = new Int16Array(FRAME_SAMPLES);
		for (let i = 0; i < FRAME_SAMPLES; i += 1) frame[i] = bytes.readInt16LE(i * BYTES_PER_SAMPLE);
		const result = onFrame(frame);
		if (result && typeof result.then === 'function') throw new TypeError('The onFrame callback must be synchronous');
		frameCount += 1;
	};

	const schedulePump = () => {
		if (timer || state === 'failed' || state === 'ended' || state === 'stopped') return;
		timer = setTimeout(pump, FRAME_DURATION_MS);
	};

	const pump = () => {
		timer = undefined;
		if (stopRequested) {
			frameQueue = [];
			if (processClosed) finish();
			return;
		}

		if (frameQueue.length) {
			const bytes = frameQueue.shift();
			try {
				emitFrame(bytes);
			} catch (error) {
				fail(error);
				return;
			}
			if (child?.stdout?.isPaused() && frameQueue.length < Math.ceil(maxBufferedFrames / 2)) child.stdout.resume();
		} else if (processClosed) {
			finish();
			return;
		} else {
			try {
				silenceFrames += 1;
				emitFrame(Buffer.alloc(FRAME_BYTES));
			} catch (error) {
				fail(error);
				return;
			}
		}

		if (processClosed && frameQueue.length === 0) finish();
		else schedulePump();
	};

	const startPumpIfReady = () => {
		if (timer || state === 'failed') return;
		if (stopRequested && processClosed) {
			frameQueue = [];
			finish();
			return;
		}
		if (stopRequested) return;
		if (frameQueue.length >= prefillFrames || (processClosed && frameQueue.length)) {
			pump();
		} else if (processClosed && frameQueue.length === 0) {
			finish();
		}
	};

	const start = () => {
		if (state !== 'idle') throw new Error(`Audio source cannot start from state ${state}`);
		state = 'starting';
		completion = new Promise((resolve, reject) => {
			resolveCompletion = resolve;
			rejectCompletion = reject;
		});

		try {
			child = spawn(ffmpegPath, [
				'-nostdin',
				'-hide_banner',
				'-loglevel',
				'error',
				'-re',
				'-i',
				inputPath,
				'-map',
				'0:a:0',
				'-vn',
				'-f',
				's16le',
				'-acodec',
				'pcm_s16le',
				'-ar',
				String(SAMPLE_RATE),
				'-ac',
				'1',
				'pipe:1'
			], { stdio: ['ignore', 'pipe', 'pipe'] });
		} catch (error) {
			fail(error);
			return completion;
		}

		state = 'running';
		let stderr = '';

		child.stderr.on('data', chunk => {
			stderr += chunk.toString();
			if (stderr.length > 8192) stderr = stderr.slice(-4096);
		});

		child.stdout.on('data', chunk => {
			if (frameError || stopRequested) return;
			try {
				pending = pending.length ? Buffer.concat([pending, chunk]) : Buffer.from(chunk);
				let offset = 0;
				while (pending.length - offset >= FRAME_BYTES) {
					frameQueue.push(Buffer.from(pending.subarray(offset, offset + FRAME_BYTES)));
					offset += FRAME_BYTES;
					if (frameQueue.length >= maxBufferedFrames) child.stdout.pause();
				}
				pending = pending.subarray(offset);
				startPumpIfReady();
			} catch (error) {
				fail(error);
			}
		});

		child.once('error', fail);
		child.once('close', (code, signal) => {
			clearKillTimer();
			if (state === 'failed') return;
			if (frameError) return fail(frameError);
			if (!stopRequested && code !== 0) {
				return fail(new Error(`FFmpeg exited with code ${code ?? 'null'}${signal ? ` (${signal})` : ''}${stderr.trim() ? `: ${stderr.trim()}` : ''}`));
			}
			processClosed = true;
			if (stopRequested) {
				frameQueue = [];
				pending = Buffer.alloc(0);
				finish();
				return;
			}
			if (pending.length) {
				const finalFrame = Buffer.alloc(FRAME_BYTES);
				pending.copy(finalFrame);
				frameQueue.push(finalFrame);
				pending = Buffer.alloc(0);
			}
			startPumpIfReady();
		});

		return completion;
	};

	const stop = () => {
		if (state === 'running' || state === 'starting') {
			stopRequested = true;
			state = 'stopping';
			clearTimer();
			terminateChild();
			if (!child) finish();
		}
		return completion || Promise.resolve(getStats());
	};

	return {
		start,
		stop,
		get state() { return state; },
		get framesSent() { return frameCount; },
		get bufferedFrames() { return frameQueue.length; }
	};
};
