import { aesDecryptWithIV, aesEncrypWithIV } from '../../Utils/crypto.js';
import * as senderKeyMessage from './sender-key-message.js';
export { GroupCipher };

class GroupCipher {
	constructor(senderKeyStore, senderKeyName) {
		this.senderKeyStore = senderKeyStore;
		this.senderKeyName = senderKeyName;
	}
	async encrypt(paddedPlaintext) {
		const record = await this.senderKeyStore.loadSenderKey(this.senderKeyName);
		if (!record) {
			throw new Error('No SenderKeyRecord found for encryption');
		}
		const senderKeyState = record.getSenderKeyState();
		if (!senderKeyState) {
			throw new Error('No session to encrypt message');
		}
		const iteration = senderKeyState.getSenderChainKey().getIteration();
		const senderKey = this.getSenderKey(senderKeyState, iteration);
		const ciphertext = await this.getCipherText(senderKey.getIv(), senderKey.getCipherKey(), paddedPlaintext);
		const message = new senderKeyMessage.SenderKeyMessage(
			senderKeyState.getKeyId(),
			senderKey.getIteration(),
			ciphertext,
			senderKeyState.getSigningKeyPrivate()
		);
		await this.senderKeyStore.storeSenderKey(this.senderKeyName, record);
		return message.serialize();
	}
	async decrypt(senderKeyMessageBytes) {
		const record = await this.senderKeyStore.loadSenderKey(this.senderKeyName);
		if (!record) {
			throw new Error('No SenderKeyRecord found for decryption');
		}
		const message = new senderKeyMessage.SenderKeyMessage(null, null, null, null, senderKeyMessageBytes);
		const senderKeyState = record.getSenderKeyState(message.getKeyId());
		if (!senderKeyState) {
			throw new Error('No session found to decrypt message');
		}
		message.verifySignature(senderKeyState.getSigningKeyPublic());
		const storedIteration = senderKeyState.getSenderChainKey().getIteration();
		let senderKey;
		try {
			senderKey = this.getSenderKey(senderKeyState, message.getIteration());
		} catch (error) {
			if (error?.message?.startsWith('Received message with old counter:')) {
				error.code = 'ERR_SIGNAL_GROUP_OLD_COUNTER';
				error.senderKeyContext = {
					group: this.senderKeyName.getGroupId(),
					author: this.senderKeyName.getSender().toString(),
					keyId: message.getKeyId(),
					incomingIteration: message.getIteration(),
					storedIteration
				};
			}
			throw error;
		}
		let plaintext;
		try {
			plaintext = await this.getPlainText(
				senderKey.getIv(),
				senderKey.getCipherKey(),
				message.getCipherText()
			);
		} catch (error) {
			error.code = error.code || 'ERR_SIGNAL_GROUP_INVALID_MESSAGE';
			error.senderKeyContext = {
				group: this.senderKeyName.getGroupId(),
				author: this.senderKeyName.getSender().toString(),
				keyId: message.getKeyId(),
				incomingIteration: message.getIteration(),
				storedIteration
			};
			throw error;
		}
		await this.senderKeyStore.storeSenderKey(this.senderKeyName, record);
		return plaintext;
	}
	getSenderKey(senderKeyState, iteration) {
		let senderChainKey = senderKeyState.getSenderChainKey();
		if (senderChainKey.getIteration() > iteration) {
			if (senderKeyState.hasSenderMessageKey(iteration)) {
				const messageKey = senderKeyState.removeSenderMessageKey(iteration);
				if (!messageKey) {
					throw new Error('No sender message key found for iteration');
				}
				return messageKey;
			}
			throw new Error(`Received message with old counter: ${senderChainKey.getIteration()}, ${iteration}`);
		}
		if (iteration - senderChainKey.getIteration() > 2000) {
			throw new Error('Over 2000 messages into the future!');
		}
		while (senderChainKey.getIteration() < iteration) {
			senderKeyState.addSenderMessageKey(senderChainKey.getSenderMessageKey());
			senderChainKey = senderChainKey.getNext();
		}
		senderKeyState.setSenderChainKey(senderChainKey.getNext());
		return senderChainKey.getSenderMessageKey();
	}
	async getPlainText(iv, key, ciphertext) {
		try {
			return Buffer.from(aesDecryptWithIV(ciphertext, key, iv));
		} catch {
			throw new Error('InvalidMessageException');
		}
	}
	async getCipherText(iv, key, plaintext) {
		try {
			return Buffer.from(aesEncrypWithIV(plaintext, key, iv));
		} catch {
			throw new Error('InvalidMessageException');
		}
	}
}
