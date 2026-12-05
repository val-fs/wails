import * as WAProto from '../../WAProto/index.js';
export { decodeE2eRekeyPayload };

const REKEY_TYPE_NAMES = {
	[WAProto.proto.RekeyKeyType.REKEY_KEY_AUDIO]: 'REKEY_KEY_AUDIO',
	[WAProto.proto.RekeyKeyType.REKEY_KEY_VIDEO]: 'REKEY_KEY_VIDEO',
	[WAProto.proto.RekeyKeyType.REKEY_KEY_APPDATA]: 'REKEY_KEY_APPDATA'
};
const decodeE2eRekeyPayload = buffer => {
	if (!Buffer.isBuffer(buffer) && !(buffer instanceof Uint8Array)) {
		throw new TypeError('decodeE2eRekeyPayload: buffer must be Buffer or Uint8Array');
	}
	const decoded = WAProto.proto.E2eRekeyPayload.decode(buffer);
	return {
		keys: (decoded.keys || []).map(entry => ({
			type: REKEY_TYPE_NAMES[entry.type] ?? entry.type,
			key: entry.key ? Buffer.from(entry.key) : Buffer.alloc(0)
		}))
	};
};
