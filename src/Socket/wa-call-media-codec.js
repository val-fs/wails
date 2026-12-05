import {
	Application,
	Signal,
	createDecoder,
	createEncoder,
	createRepacketizer,
	loadLibopus
} from 'libmlow-wasm-fork';

export const WA_MLOW_SAMPLE_RATE = 16_000;
export const WA_MLOW_CHANNELS = 1;
export const WA_MLOW_CODEC_FRAME_SAMPLES = 320;
export const WA_MLOW_CODEC_FRAME_MS = 20;
export const WA_MLOW_FRAMES_PER_PACKET = 3;
export const WA_MLOW_PACKET_SAMPLES = WA_MLOW_CODEC_FRAME_SAMPLES * WA_MLOW_FRAMES_PER_PACKET;
export const WA_MLOW_PACKET_DURATION_MS = WA_MLOW_CODEC_FRAME_MS * WA_MLOW_FRAMES_PER_PACKET;
export const WA_MLOW_MAX_DECODE_SAMPLES = 1_920;

const toFloat32 = input => {
	if (input instanceof Float32Array) return input;
	if (input instanceof Int16Array) {
		const output = new Float32Array(input.length);
		for (let index = 0; index < input.length; index++) output[index] = input[index] / 32768;
		return output;
	}
	throw new TypeError('MLow input must be Float32Array or Int16Array');
};

const toInt16 = input => {
	const output = new Int16Array(input.length);
	for (let index = 0; index < input.length; index++) {
		const sample = Math.max(-1, Math.min(1, Number(input[index]) || 0));
		output[index] = Math.round(sample * 32_767);
	}
	return output;
};

export const createWaCallMlowCodec = async ({
	bitrate = 6_000,
	complexity = 5,
	fec = false,
	dtx = true,
	framesPerPacket = WA_MLOW_FRAMES_PER_PACKET
} = {}) => {
	if (!Number.isInteger(framesPerPacket) || framesPerPacket < 1 || framesPerPacket > 18) {
		throw new RangeError('framesPerPacket must be between 1 and 18');
	}
	await loadLibopus();
	const encoder = await createEncoder({
		sampleRate: WA_MLOW_SAMPLE_RATE,
		channels: WA_MLOW_CHANNELS,
		application: Application.Voip,
		frameSize: WA_MLOW_CODEC_FRAME_SAMPLES,
		useSmpl: true,
		dtx,
		fec,
		bitrate,
		complexity,
		signal: Signal.Voice
	});
	const decoder = await createDecoder({
		sampleRate: WA_MLOW_SAMPLE_RATE,
		channels: WA_MLOW_CHANNELS,
		useSmpl: true,
		maxFrameSize: WA_MLOW_MAX_DECODE_SAMPLES
	});
	const repacketizer = framesPerPacket > 1 ? await createRepacketizer() : null;
	let closed = false;
	const assertOpen = () => { if (closed) throw new Error('MLow codec is closed'); };

	const encodeNativeFrame = pcm => {
		const samples = toFloat32(pcm);
		if (samples.length !== WA_MLOW_CODEC_FRAME_SAMPLES) {
			throw new RangeError(`MLow native frame must contain exactly ${WA_MLOW_CODEC_FRAME_SAMPLES} samples (20 ms)`);
		}
		const packet = encoder.encode(toInt16(samples), { frameSize: WA_MLOW_CODEC_FRAME_SAMPLES });
		if (!(packet instanceof Uint8Array) || packet.byteLength === 0) throw new Error('MLow encoder returned an empty frame');
		return Buffer.from(packet);
	};

	const encodeFrames = frames => {
		assertOpen();
		if (!Array.isArray(frames) || frames.length < 1 || frames.length > framesPerPacket) {
			throw new RangeError(`This MLow packetizer accepts 1..${framesPerPacket} native frames`);
		}
		const encodedFrames = frames.map(encodeNativeFrame);
		if (encodedFrames.length === 1) return encodedFrames[0];
		if (!repacketizer) throw new Error('MLow repacketizer was not initialized');
		return Buffer.from(repacketizer.pack(encodedFrames));
	};

	return {
		sampleRate: WA_MLOW_SAMPLE_RATE,
		channels: WA_MLOW_CHANNELS,
		frameSamples: WA_MLOW_CODEC_FRAME_SAMPLES,
		frameDurationMs: WA_MLOW_CODEC_FRAME_MS,
		framesPerPacket,
		packetSamples: WA_MLOW_CODEC_FRAME_SAMPLES * framesPerPacket,
		packetDurationMs: WA_MLOW_CODEC_FRAME_MS * framesPerPacket,
		encodeFrame(pcm) { assertOpen(); return encodeNativeFrame(pcm); },
		encodeFrames,
		encodePacket(pcm) {
			assertOpen();
			const samples = toFloat32(pcm);
			const expected = WA_MLOW_CODEC_FRAME_SAMPLES * framesPerPacket;
			if (samples.length !== expected) throw new RangeError(`MLow packet PCM must contain ${expected} samples`);
			const frames = [];
			for (let offset = 0; offset < samples.length; offset += WA_MLOW_CODEC_FRAME_SAMPLES) {
				frames.push(samples.subarray(offset, offset + WA_MLOW_CODEC_FRAME_SAMPLES));
			}
			return encodeFrames(frames);
		},
		decode(packet) {
			assertOpen();
			if (!(packet instanceof Uint8Array) || packet.byteLength === 0) throw new TypeError('A non-empty MLow packet is required');
			const pcm = decoder.decodeFloat(packet);
			if (!(pcm instanceof Float32Array) || pcm.length === 0 || pcm.length > WA_MLOW_MAX_DECODE_SAMPLES) {
				throw new Error('MLow decoder returned an invalid PCM packet');
			}
			return pcm;
		},
		decodeLoss(samples = WA_MLOW_CODEC_FRAME_SAMPLES) {
			assertOpen();
			if (!Number.isInteger(samples) || samples < 1 || samples > WA_MLOW_MAX_DECODE_SAMPLES) throw new RangeError('Invalid MLow PLC frame size');
			return decoder.decodePacketLossFloat(samples);
		},
		close() {
			if (closed) return;
			closed = true;
			repacketizer?.free();
			encoder.free();
			decoder.free();
		}
	};
};
