import * as constants from './constants.js';
export { encodeWAM };

const getHeaderBitLength = key => (key < 256 ? 2 : 3);
const WEB_GLOBALS_BY_NAME = new Map();
for (const item of constants.WEB_GLOBALS) {
	if (item?.name && !WEB_GLOBALS_BY_NAME.has(item.name)) WEB_GLOBALS_BY_NAME.set(item.name, item);
}
const WEB_EVENTS_BY_NAME = new Map();
for (const item of constants.WEB_EVENTS) {
	if (item?.name && !WEB_EVENTS_BY_NAME.has(item.name)) WEB_EVENTS_BY_NAME.set(item.name, item);
}
const encodeWAM = binaryInfo => {
	binaryInfo.buffer = [];
	encodeWAMHeader(binaryInfo);
	encodeEvents(binaryInfo);
	let totalSize = 0;
	for (const item of binaryInfo.buffer) totalSize += item.length;
	const buffer = Buffer.allocUnsafe(totalSize);
	let offset = 0;
	for (const buffer_ of binaryInfo.buffer) {
		buffer_.copy(buffer, offset);
		offset += buffer_.length;
	}
	return buffer;
};

function encodeWAMHeader(binaryInfo) {
	const headerBuffer = Buffer.alloc(8);
	headerBuffer.write('WAM', 0, 'utf8');
	headerBuffer.writeUInt8(binaryInfo.protocolVersion, 3);
	headerBuffer.writeUInt8(1, 4);
	headerBuffer.writeUInt16BE(binaryInfo.sequence, 5);
	headerBuffer.writeUInt8(0, 7);
	binaryInfo.buffer.push(headerBuffer);
}
function encodeGlobalAttributes(binaryInfo, globals) {
	for (const [key, _value] of Object.entries(globals)) {
		const global = WEB_GLOBALS_BY_NAME.get(key);
		if (!global) throw new Error(`Unknown WAM global attribute: ${key}`);
		const id = global.id;
		let value = _value;
		if (typeof value === 'boolean') {
			value = value ? 1 : 0;
		}
		binaryInfo.buffer.push(serializeData(id, value, constants.FLAG_GLOBAL));
	}
}
function encodeEvents(binaryInfo) {
	for (const [name, { props, globals }] of binaryInfo.events.map(a => Object.entries(a)[0])) {
		encodeGlobalAttributes(binaryInfo, globals);
		const event = WEB_EVENTS_BY_NAME.get(name);
		if (!event) throw new Error(`Unknown WAM event: ${name}`);
		const props_ = Object.entries(props);
		let extended = false;
		for (const [, value] of props_) {
			extended || (extended = value !== null);
		}
		const eventFlag = extended ? constants.FLAG_EVENT : constants.FLAG_EVENT | constants.FLAG_EXTENDED;
		binaryInfo.buffer.push(serializeData(event.id, -event.weight, eventFlag));
		for (let i = 0; i < props_.length; i++) {
			const [key, _value] = props_[i];
			const id = event.props[key]?.[0];
			extended = i < props_.length - 1;
			let value = _value;
			if (typeof value === 'boolean') {
				value = value ? 1 : 0;
			}
			const fieldFlag = extended ? constants.FLAG_EVENT : constants.FLAG_FIELD | constants.FLAG_EXTENDED;
			binaryInfo.buffer.push(serializeData(id, value, fieldFlag));
		}
	}
}
function serializeData(key, value, flag) {
	const bufferLength = getHeaderBitLength(key);
	let buffer;
	let offset = 0;
	if (value === null) {
		if (flag === constants.FLAG_GLOBAL) {
			buffer = Buffer.alloc(bufferLength);
			offset = serializeHeader(buffer, offset, key, flag);
			return buffer;
		}
	} else if (typeof value === 'number' && Number.isInteger(value)) {

		if (value === 0 || value === 1) {
			buffer = Buffer.alloc(bufferLength);
			offset = serializeHeader(buffer, offset, key, flag | ((value + 1) << 4));
			return buffer;
		} else if (-128 <= value && value < 128) {
			buffer = Buffer.alloc(bufferLength + 1);
			offset = serializeHeader(buffer, offset, key, flag | (3 << 4));
			buffer.writeInt8(value, offset);
			return buffer;
		} else if (-32768 <= value && value < 32768) {
			buffer = Buffer.alloc(bufferLength + 2);
			offset = serializeHeader(buffer, offset, key, flag | (4 << 4));
			buffer.writeInt16LE(value, offset);
			return buffer;
		} else if (-2147483648 <= value && value < 2147483648) {
			buffer = Buffer.alloc(bufferLength + 4);
			offset = serializeHeader(buffer, offset, key, flag | (5 << 4));
			buffer.writeInt32LE(value, offset);
			return buffer;
		} else {
			buffer = Buffer.alloc(bufferLength + 8);
			offset = serializeHeader(buffer, offset, key, flag | (7 << 4));
			buffer.writeDoubleLE(value, offset);
			return buffer;
		}
	} else if (typeof value === 'number') {

		buffer = Buffer.alloc(bufferLength + 8);
		offset = serializeHeader(buffer, offset, key, flag | (7 << 4));
		buffer.writeDoubleLE(value, offset);
		return buffer;
	} else if (typeof value === 'string') {

		const utf8Bytes = Buffer.byteLength(value, 'utf8');
		if (utf8Bytes < 256) {
			buffer = Buffer.alloc(bufferLength + 1 + utf8Bytes);
			offset = serializeHeader(buffer, offset, key, flag | (8 << 4));
			buffer.writeUint8(utf8Bytes, offset++);
		} else if (utf8Bytes < 65536) {
			buffer = Buffer.alloc(bufferLength + 2 + utf8Bytes);
			offset = serializeHeader(buffer, offset, key, flag | (9 << 4));
			buffer.writeUInt16LE(utf8Bytes, offset);
			offset += 2;
		} else {
			buffer = Buffer.alloc(bufferLength + 4 + utf8Bytes);
			offset = serializeHeader(buffer, offset, key, flag | (10 << 4));
			buffer.writeUInt32LE(utf8Bytes, offset);
			offset += 4;
		}
		buffer.write(value, offset, 'utf8');
		return buffer;
	}
	throw new Error(`WAM serializeData: unsupported value type ${typeof value} for key ${key}`);
}
function serializeHeader(buffer, offset, key, flag) {
	if (key < 256) {
		buffer.writeUInt8(flag, offset);
		offset += 1;
		buffer.writeUInt8(key, offset);
		offset += 1;
	} else {
		buffer.writeUInt8(flag | constants.FLAG_BYTE, offset);
		offset += 1;
		buffer.writeUInt16LE(key, offset);
		offset += 2;
	}
	return offset;
}
