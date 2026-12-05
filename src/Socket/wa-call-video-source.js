import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';

const START_CODE = Buffer.from([0, 0, 0, 1]);
const isStartCode = (buffer, index) => buffer[index] === 0 && buffer[index + 1] === 0 && (
	buffer[index + 2] === 1 || (buffer[index + 2] === 0 && buffer[index + 3] === 1)
);

const findStartCodes = buffer => {
	const starts = [];
	for (let index = 0; index + 3 < buffer.length;) {
		if (!isStartCode(buffer, index)) { index++; continue; }
		const prefixLength = buffer[index + 2] === 1 ? 3 : 4;
		starts.push({ offset: index, payload: index + prefixLength });
		index += prefixLength;
	}
	return starts;
};

export const createWaCallH264FileSource = ({
	filePath,
	ffmpegPath = 'ffmpeg',
	width = 640,
	height = 480,
	fps = 15,
	bitrate = '600k',
	signal,
	onFrame,
	onEnd,
	onError,
	maxBufferedBytes = 8 * 1024 * 1024
} = {}) => {
	if (typeof filePath !== 'string' || !filePath.trim()) throw new TypeError('A video file path is required');
	if (typeof onFrame !== 'function') throw new TypeError('onFrame callback is required');
	if (!Number.isInteger(width) || width < 160 || width > 1920 || !Number.isInteger(height) || height < 120 || height > 1080) throw new RangeError('Video dimensions are outside supported bounds');
	if (!Number.isInteger(fps) || fps < 5 || fps > 30) throw new RangeError('Video FPS must be between 5 and 30');
	if (!Number.isInteger(maxBufferedBytes) || maxBufferedBytes < 64 * 1024) throw new RangeError('maxBufferedBytes must be at least 64 KiB');

	const filter = `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,format=yuv420p`;
	const args = [
		'-nostdin', '-hide_banner', '-loglevel', 'error', '-re', '-i', filePath,
		'-map', '0:v:0', '-an', '-vf', filter, '-r', String(fps),
		'-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency',
		'-profile:v', 'baseline', '-level:v', '3.1', '-pix_fmt', 'yuv420p',
		'-bf', '0', '-g', String(fps * 2), '-keyint_min', String(fps * 2),
		'-x264-params', 'repeat-headers=1:scenecut=0:aud=1:bframes=0',
		'-b:v', bitrate, '-f', 'h264', 'pipe:1'
	];
	const child = spawn(ffmpegPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
	const exitPromise = new Promise((resolve, reject) => {
		child.once('error', reject);
		child.once('close', (code, exitSignal) => resolve({ code, exitSignal }));
	});

	let state = 'running';
	let pending = Buffer.alloc(0);
	let accessUnit = [];
	let accessUnitBytes = 0;
	let killTimer;
	let frameCount = 0;
	let stderr = '';
	let stopRequested = false;
	const startedAt = performance.now();
	const clearKillTimer = () => {
		if (killTimer) clearTimeout(killTimer);
		killTimer = undefined;
	};
	const terminateChild = () => {
		try { child.kill('SIGTERM'); } catch {}
		if (killTimer) return;
		killTimer = setTimeout(() => {
			if (child.exitCode === null && child.signalCode === null) {
				try { child.kill('SIGKILL'); } catch {}
			}
		}, 2000);
		killTimer.unref?.();
	};
	child.once('close', clearKillTimer);
	const processNal = async nal => {
		if (!nal.length) return;
		const type = nal[0] & 0x1f;
		if (type === 9 && accessUnit.length) {
			const hasVcl = accessUnit.some(item => (item[0] & 0x1f) >= 1 && (item[0] & 0x1f) <= 5);
			if (hasVcl || frameCount > 0) await finishAccessUnit();
		}
		const nextLength = accessUnitBytes + nal.length + START_CODE.length;
		if (nextLength > maxBufferedBytes) throw new RangeError(`H.264 access unit exceeded ${maxBufferedBytes} bytes`);
		accessUnit.push(Buffer.from(nal));
		accessUnitBytes += nal.length;
	};
	const finishAccessUnit = async () => {
		if (!accessUnit.length || stopRequested) return;
		const data = Buffer.allocUnsafe(accessUnitBytes + accessUnit.length * START_CODE.length);
		let offset = 0;
		for (const nal of accessUnit) {
			START_CODE.copy(data, offset);
			offset += START_CODE.length;
			nal.copy(data, offset);
			offset += nal.length;
		}
		accessUnit = [];
		accessUnitBytes = 0;
		const timestampUs = Math.round((frameCount * 1_000_000) / fps);
		await onFrame(data, timestampUs, frameCount);
		frameCount++;
	};
	const consumeCompleteNalus = async () => {
		const starts = findStartCodes(pending);
		if (starts.length < 2) return;
		for (let index = 0; index < starts.length - 1; index++) {
			await processNal(pending.subarray(starts[index].payload, starts[index + 1].offset));
		}
		pending = Buffer.from(pending.subarray(starts[starts.length - 1].offset));
	};
	const done = (async () => {
		try {
			child.stderr.setEncoding('utf8');
			child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-8192); });
			for await (const chunk of child.stdout) {
				if (stopRequested) break;
				pending = pending.length ? Buffer.concat([pending, chunk]) : Buffer.from(chunk);
				if (pending.length > maxBufferedBytes) throw new RangeError(`H.264 parser buffer exceeded ${maxBufferedBytes} bytes`);
				await consumeCompleteNalus();
			}
			const exit = await exitPromise;
			if (stopRequested) {
				state = 'stopped';
				return { frames: frameCount, stopped: true };
			}
			if (exit.code !== 0) throw new Error(`FFmpeg H.264 source exited (${exit.code ?? exit.exitSignal}): ${stderr.trim() || 'no diagnostic output'}`);
			if (pending.length) {
				const starts = findStartCodes(pending);
				if (starts.length) await processNal(pending.subarray(starts[0].payload));
			}
			await finishAccessUnit();
			state = 'ended';
			const stats = { frames: frameCount, durationMs: performance.now() - startedAt, width, height, fps };
			try { onEnd?.(stats); } catch {  }
			return stats;
		} catch (error) {
			state = 'failed';
			terminateChild();
			try { onError?.(error); } catch {  }
			throw error;
		} finally {
			signal?.removeEventListener('abort', abort);
		}
	})();

	const stop = () => {
		if (state !== 'running') return done;
		stopRequested = true;
		state = 'stopping';
		terminateChild();
		return done;
	};
	const abort = () => { void stop(); };
	signal?.addEventListener('abort', abort, { once: true });
	if (signal?.aborted) abort();

	return { done, stop, get state() { return state; }, getStats: () => ({ frames: frameCount, state, width, height, fps }) };
};
