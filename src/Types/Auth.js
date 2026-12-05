let SignalDataTypeMap, SignalDataSet, Awaitable;
export { SignalDataTypeMap, SignalDataSet, Awaitable, createKeyPair, createSignedKeyPair };

function createKeyPair(publicKey, privateKey) {
	return {
		public: publicKey,
		private: privateKey
	};
}

function createSignedKeyPair(keyPair, signature, keyId, timestampS) {
	return {
		keyPair,
		signature,
		keyId,
		timestampS
	};
}

SignalDataTypeMap = {
	'pre-key': 'KeyPair',
	session: 'Uint8Array',
	'sender-key': 'Uint8Array',
	'sender-key-memory': 'object',
	'app-state-sync-key': 'proto.Message.IAppStateSyncKeyData',
	'app-state-sync-version': 'LTHashState',
	'lid-mapping': 'string',
	'device-list': 'Array',
	tctoken: 'object',
	'bot-message-secrets': 'string'
};
