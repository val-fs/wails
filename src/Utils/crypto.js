import * as Defaults from '../Defaults/index.js';
import {
	calculateAgreement,
	calculateSignature,
	generateKeyPair,
	getEnabledFeatures,
	hkdf,
	md5,
	verifySignature
} from 'whatsapp-rust-bridge';
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
export { signedKeyPair, Curve, generateSignalPubKey, getEnabledFeatures, hkdf, md5, aesEncryptGCM, aesDecryptGCM, aesEncryptCTR, aesDecryptCTR, aesDecrypt, aesDecryptWithIV, aesEncrypt, aesEncrypWithIV, hmacSign, sha256, derivePairingCodeKey };

const { subtle } = globalThis.crypto;

const generateSignalPubKey = pubKey =>
	pubKey.length === 33 ? pubKey : Buffer.concat([Defaults.KEY_BUNDLE_TYPE, pubKey]);

const Curve = {
	generateKeyPair: () => {
		const pair = generateKeyPair();
		return {
			private: Buffer.from(pair.privKey),
			public: Buffer.from(pair.pubKey).subarray(1)
		};
	},
	sharedKey: (privateKey, publicKey) => Buffer.from(calculateAgreement(generateSignalPubKey(publicKey), privateKey)),
	sign: (privateKey, buf) => calculateSignature(privateKey, buf),
	verify: (pubKey, message, signature) => {
		try {
			return verifySignature(generateSignalPubKey(pubKey), message, signature);
		} catch {
			return false;
		}
	}
};

const signedKeyPair = (identityKeyPair, keyId) => {
	const preKey = Curve.generateKeyPair();
	const pubKey = generateSignalPubKey(preKey.public);
	const signature = Curve.sign(identityKeyPair.private, pubKey);
	return { keyPair: preKey, signature, keyId };
};

function aesEncryptGCM(plaintext, key, iv, additionalData) {
	const cipher = createCipheriv('aes-256-gcm', key, iv);
	if (additionalData) cipher.setAAD(additionalData);
	return Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
}

function aesDecryptGCM(ciphertext, key, iv, additionalData) {
	const tagLength = 16;
	const body = ciphertext.subarray(0, -tagLength);
	const authTag = ciphertext.subarray(-tagLength);
	const decipher = createDecipheriv('aes-256-gcm', key, iv);
	if (additionalData) decipher.setAAD(additionalData);
	decipher.setAuthTag(authTag);
	return Buffer.concat([decipher.update(body), decipher.final()]);
}

function aesEncryptCTR(plaintext, key, iv) {
	const cipher = createCipheriv('aes-256-ctr', key, iv);
	return Buffer.concat([cipher.update(plaintext), cipher.final()]);
}

function aesDecryptCTR(ciphertext, key, iv) {
	const decipher = createDecipheriv('aes-256-ctr', key, iv);
	return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

function aesDecrypt(buffer, key) {
	return aesDecryptWithIV(buffer.subarray(16), key, buffer.subarray(0, 16));
}

function aesDecryptWithIV(buffer, key, IV) {
	const decipher = createDecipheriv('aes-256-cbc', key, IV);
	return Buffer.concat([decipher.update(buffer), decipher.final()]);
}

function aesEncrypt(buffer, key) {

	const iv = randomBytes(16);
	const cipher = createCipheriv('aes-256-cbc', key, iv);
	return Buffer.concat([iv, cipher.update(buffer), cipher.final()]);
}

function aesEncrypWithIV(buffer, key, IV) {
	const cipher = createCipheriv('aes-256-cbc', key, IV);
	return Buffer.concat([cipher.update(buffer), cipher.final()]);
}

function hmacSign(buffer, key, variant = 'sha256') {
	if (variant !== 'sha256') {

		return createHmac(variant, key).update(buffer).digest();
	}
	return createHmac('sha256', key).update(buffer).digest();
}

function sha256(buffer) {
	return createHash('sha256').update(buffer).digest();
}

async function derivePairingCodeKey(pairingCode, salt) {
	const encoder = new TextEncoder();
	const pairingCodeBuffer = encoder.encode(pairingCode);
	const saltBuffer = new Uint8Array(salt instanceof Uint8Array ? salt : new Uint8Array(salt));
	const keyMaterial = await subtle.importKey('raw', pairingCodeBuffer, { name: 'PBKDF2' }, false, ['deriveBits']);
	const derivedBits = await subtle.deriveBits(
		{ name: 'PBKDF2', salt: saltBuffer, iterations: 2 << 16, hash: 'SHA-256' },
		keyMaterial,
		256
	);
	return Buffer.from(derivedBits);
}
