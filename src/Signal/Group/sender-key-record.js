import * as generics from '../../Utils/generics.js';
import * as senderKeyState from './sender-key-state.js';
import * as senderChainKey from './sender-chain-key.js';
export { SenderKeyRecord };

const normalizeSignatureKey = value => {
	const key = Buffer.from(value || []);
	if (key.length === 32) {
		const normalized = Buffer.alloc(33);
		normalized[0] = 0x05;
		key.copy(normalized, 1);
		return normalized;
	}
	return key;
};

class SenderKeyRecord {
	constructor(serialized) {
		this.MAX_STATES = 5;
		this.senderKeyStates = [];
		if (serialized) {
			for (const structure of serialized) {
				this.senderKeyStates.push(new senderKeyState.SenderKeyState(null, null, null, null, null, null, structure));
			}
		}
	}
	isEmpty() {
		return this.senderKeyStates.length === 0;
	}
	getSenderKeyState(keyId) {
		if (keyId === undefined && this.senderKeyStates.length) {
			return this.senderKeyStates[this.senderKeyStates.length - 1];
		}
		let selected;
		for (const state of this.senderKeyStates) {
			if (state.getKeyId() !== keyId) continue;
			if (!selected || state.getSenderChainKey().getIteration() >= selected.getSenderChainKey().getIteration()) {
				selected = state;
			}
		}
		return selected;
	}
	addSenderKeyState(id, iteration, chainKey, signatureKey) {
		const incomingIteration = Number.isInteger(iteration) && iteration >= 0 ? iteration : 0;
		const incomingChainKey = Buffer.from(chainKey || []);
		const incomingSignatureKey = normalizeSignatureKey(signatureKey);
		if (!incomingChainKey.length || !incomingSignatureKey.length) {
			throw new Error('Invalid sender key distribution state');
		}

		const matchingIndexes = [];
		for (let index = 0; index < this.senderKeyStates.length; index++) {
			if (this.senderKeyStates[index].getKeyId() === id) matchingIndexes.push(index);
		}

		if (!matchingIndexes.length) {
			this.senderKeyStates.push(new senderKeyState.SenderKeyState(id, incomingIteration, incomingChainKey, null, signatureKey));
			if (this.senderKeyStates.length > this.MAX_STATES) this.senderKeyStates.shift();
			return;
		}

		let latestState = this.senderKeyStates[matchingIndexes[0]];
		let latestIteration = latestState.getSenderChainKey().getIteration();
		let latestIndex = matchingIndexes[matchingIndexes.length - 1];
		const messageKeys = new Map();

		for (const index of matchingIndexes) {
			const state = this.senderKeyStates[index];
			const structure = state.getStructure();
			const stateSignatureKey = normalizeSignatureKey(state.getSigningKeyPublic());
			if (!stateSignatureKey.equals(incomingSignatureKey)) {
				throw new Error(`Conflicting sender signing key for existing sender key ID ${id}`);
			}
			const stateIteration = state.getSenderChainKey().getIteration();
			if (stateIteration >= latestIteration) {
				latestState = state;
				latestIteration = stateIteration;
				latestIndex = index;
			}
			for (const messageKey of structure.senderMessageKeys || []) {
				const previous = messageKeys.get(messageKey.iteration);
				if (previous && !Buffer.from(previous.seed).equals(Buffer.from(messageKey.seed))) {
					throw new Error(`Conflicting sender message key for iteration ${messageKey.iteration}`);
				}
				messageKeys.set(messageKey.iteration, messageKey);
			}
		}

		if (!normalizeSignatureKey(latestState.getSigningKeyPublic()).equals(incomingSignatureKey)) {
			throw new Error(`Conflicting sender signing key for existing sender key ID ${id}`);
		}

		const latestStructure = latestState.getStructure();
		const latestChainKey = latestStructure.senderChainKey;
		if (incomingIteration === latestIteration && !Buffer.from(latestChainKey.seed).equals(incomingChainKey)) {
			throw new Error(`Conflicting sender chain key for sender key ID ${id} at iteration ${incomingIteration}`);
		}

		if (incomingIteration > latestIteration && incomingIteration - latestIteration <= latestState.MAX_MESSAGE_KEYS) {
			let chain = latestState.getSenderChainKey();
			while (chain.getIteration() < incomingIteration) {
				const skippedKey = chain.getSenderMessageKey();
				const previous = messageKeys.get(skippedKey.getIteration());
				if (previous && !Buffer.from(previous.seed).equals(Buffer.from(skippedKey.getSeed()))) {
					throw new Error(`Conflicting sender message key for iteration ${skippedKey.getIteration()}`);
				}
				messageKeys.set(skippedKey.getIteration(), {
					iteration: skippedKey.getIteration(),
					seed: skippedKey.getSeed()
				});
				chain = chain.getNext();
			}
		}

		const targetIteration = Math.max(latestIteration, incomingIteration);
		const retainedMessageKeys = [...messageKeys.values()]
			.filter(key => key.iteration < targetIteration)
			.sort((a, b) => b.iteration - a.iteration)
			.slice(0, latestState.MAX_MESSAGE_KEYS)
			.sort((a, b) => a.iteration - b.iteration);
		const mergedStructure = {
			...latestStructure,
			senderChainKey: incomingIteration > latestIteration
				? { iteration: incomingIteration, seed: incomingChainKey }
				: latestChainKey,
			senderMessageKeys: retainedMessageKeys
		};
		const mergedState = new senderKeyState.SenderKeyState(null, null, null, null, null, null, mergedStructure);
		const nextStates = [];
		for (let index = 0; index < this.senderKeyStates.length; index++) {
			if (index === latestIndex) nextStates.push(mergedState);
			else if (!matchingIndexes.includes(index)) nextStates.push(this.senderKeyStates[index]);
		}
		this.senderKeyStates = nextStates;
	}

	setSenderKeyState(id, iteration, chainKey, keyPair) {
		this.senderKeyStates.length = 0;
		this.senderKeyStates.push(new senderKeyState.SenderKeyState(id, iteration, chainKey, keyPair));
	}
	serialize() {
		return this.senderKeyStates.map(state => state.getStructure());
	}
	static deserialize(data) {
		const str = Buffer.from(data).toString('utf8');
		const parsed = JSON.parse(str, generics.BufferJSON.reviver);
		return new SenderKeyRecord(parsed);
	}
}
