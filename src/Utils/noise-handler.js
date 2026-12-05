import Boom from '@hapi/boom';
import * as WAProto from '../../WAProto/index.js';
import * as Defaults from '../Defaults/index.js';
import { NoiseSession } from 'whatsapp-rust-bridge';
import * as crypto from './crypto.js';
export { makeNoiseHandler };

const rustNodeToJs = node => {
	if (!node || typeof node !== 'object') return node;
	const result = { tag: node.tag, attrs: node.attrs || {} };
	const content = node.content;
	if (content === undefined || content === null) {

	} else if (content instanceof Uint8Array) {
		result.content = Buffer.from(content);
	} else if (typeof content === 'string') {
		result.content = content;
	} else if (Array.isArray(content)) {
		result.content = content.map(rustNodeToJs);
	} else {
		result.content = content;
	}
	return result;
};

const makeNoiseHandler = ({
	keyPair: { private: privateKey, public: publicKey },
	NOISE_HEADER,
	logger,
	onUnexpectedError,
	routingInfo
}) => {
	logger = logger.child({ class: 'ns' });

	const session = new NoiseSession(
		publicKey instanceof Uint8Array ? publicKey : new Uint8Array(publicKey),
		NOISE_HEADER instanceof Uint8Array ? NOISE_HEADER : new Uint8Array(NOISE_HEADER),
		routingInfo ? (routingInfo instanceof Uint8Array ? routingInfo : new Uint8Array(routingInfo)) : undefined
	);

	let isWaitingForTransport = false;
	let pendingOnFrame = null;
	let pendingBytes = null;

	const finishInit = async () => {
		isWaitingForTransport = true;
		session.finishInit();
		isWaitingForTransport = false;
		logger.trace('Noise handler transitioned to Transport state (Rust)');
		if (pendingOnFrame && pendingBytes) {
			logger.trace({ length: pendingBytes.length }, 'Flushing buffered frames after transport ready');
			const frames = session.decodeFrame(pendingBytes);
			pendingBytes = null;
			const cb = pendingOnFrame;
			pendingOnFrame = null;
			for (let i = 0; i < frames.length; i++) {
				const item = frames[i];
				let frame;
				if (item instanceof Uint8Array) {
					frame = Buffer.from(item);
				} else {
					try {
						frame = rustNodeToJs(item.toJSON());
					} catch (error) {
						if (onUnexpectedError) onUnexpectedError(error, 'converting buffered Rust Noise frame', { index: i });
						else logger?.error?.({ err: error, index: i }, 'failed to convert buffered Rust Noise frame');
						continue;
					}
				}
				cb(frame);
			}
		}
	};

	return {
		encrypt: plaintext => {
			const u8 = plaintext instanceof Uint8Array ? plaintext : new Uint8Array(plaintext);
			return Buffer.from(session.encrypt(u8));
		},
		decrypt: ciphertext => {
			const u8 = ciphertext instanceof Uint8Array ? ciphertext : new Uint8Array(ciphertext);
			return Buffer.from(session.decrypt(u8));
		},
		authenticate: data => {
			session.authenticate(data instanceof Uint8Array ? data : new Uint8Array(data));
		},
		mixIntoKey: data => {
			session.mixIntoKey(data instanceof Uint8Array ? data : new Uint8Array(data));
		},
		finishInit,
		processHandshake: ({ serverHello }, noiseKey) => {

			const certPayload = session.processHandshakeInit(
				serverHello.ephemeral,
				serverHello.static,
				serverHello.payload,
				privateKey instanceof Uint8Array ? privateKey : new Uint8Array(privateKey)
			);

			const { intermediate: certIntermediate, leaf } = WAProto.proto.CertChain.decode(certPayload);
			if (!leaf?.details || !leaf?.signature) {
				throw new Boom.Boom('invalid noise leaf certificate', { statusCode: 400 });
			}
			if (!certIntermediate?.details || !certIntermediate?.signature) {
				throw new Boom.Boom('invalid noise intermediate certificate', { statusCode: 400 });
			}
			const details = WAProto.proto.CertChain.NoiseCertificate.Details.decode(certIntermediate.details);
			const { issuerSerial } = details;
			const { Curve } = crypto;
			if (!Curve.verify(details.key, leaf.details, leaf.signature)) {
				throw new Boom.Boom('noise certificate signature invalid', { statusCode: 400 });
			}
			if (!Curve.verify(Defaults.WA_CERT_DETAILS.PUBLIC_KEY, certIntermediate.details, certIntermediate.signature)) {
				throw new Boom.Boom('noise intermediate certificate signature invalid', { statusCode: 400 });
			}
			if (issuerSerial !== Defaults.WA_CERT_DETAILS.SERIAL) {
				throw new Boom.Boom('certification match failed', { statusCode: 400 });
			}

			let serverStaticPub;
			try {
				const leafDetails = WAProto.proto.CertChain.NoiseCertificate.Details.decode(leaf.details);
				if (leafDetails.key?.length === 32) serverStaticPub = Buffer.from(leafDetails.key);
			} catch {}

			const keyEnc = session.processHandshakeFinish(
				noiseKey.public instanceof Uint8Array ? noiseKey.public : new Uint8Array(noiseKey.public),
				noiseKey.private instanceof Uint8Array ? noiseKey.private : new Uint8Array(noiseKey.private),
				serverHello.ephemeral
			);
			return { keyEnc: Buffer.from(keyEnc), serverStaticPub };
		},
		encodeFrame: data => {
			const u8 = data instanceof Uint8Array ? data : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
			return Buffer.from(session.encodeFrameRaw(u8));
		},
		decodeFrame: async (newData, onFrame) => {
			if (isWaitingForTransport) {
				pendingBytes = pendingBytes ? Buffer.concat([pendingBytes, Buffer.from(newData)]) : Buffer.from(newData);
				pendingOnFrame = onFrame;
				return;
			}

			const u8 =
				newData instanceof Uint8Array ? newData : new Uint8Array(newData.buffer, newData.byteOffset, newData.byteLength);
			const frames = session.decodeFrame(u8);

			for (let i = 0; i < frames.length; i++) {
				const item = frames[i];
				let frame;
				if (item instanceof Uint8Array) {
					frame = Buffer.from(item);
				} else {
					try {
						frame = rustNodeToJs(item.toJSON());
					} catch (decodeErr) {
						if (onUnexpectedError) onUnexpectedError(decodeErr, 'converting Rust Noise frame', { index: i });
						else logger?.error?.({ err: decodeErr, index: i }, 'failed to convert Rust Noise frame');
						continue;
					}
				}
				if (logger.level === 'trace') {
					logger.trace({ msg: frame?.attrs?.id }, 'recv frame');
				}
				onFrame(frame);
			}
		}
	};
};
