import * as nodeCrypto from 'node:crypto';
import { generateKeyPair } from 'whatsapp-rust-bridge';
export { generateSenderKey, generateSenderKeyId, generateSenderSigningKey };

function generateSenderKey() {
	return nodeCrypto.randomBytes(32);
}
function generateSenderKeyId() {
	return nodeCrypto.randomInt(2147483647);
}
function generateSenderSigningKey(key) {
	if (!key) {
		key = generateKeyPair();
	}
	return {
		public: Buffer.from(key.pubKey),
		private: Buffer.from(key.privKey)
	};
}
