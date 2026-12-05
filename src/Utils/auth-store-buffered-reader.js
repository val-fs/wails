const DEFAULT_BUFFER_SIZE = 1024 * 1024;

const readExact = async (handle, length, position) => {
	const buffer = Buffer.allocUnsafe(length);
	let offset = 0;
	while (offset < length) {
		const { bytesRead } = await handle.read(buffer, offset, length - offset, position + offset);
		if (bytesRead === 0) return null;
		offset += bytesRead;
	}
	return buffer;
};

const createBufferedReader = (handle, fileSize, bufferSize = DEFAULT_BUFFER_SIZE) => {
	const buffer = Buffer.allocUnsafe(Math.max(64 * 1024, bufferSize));
	let bufferStart = 0;
	let bufferLength = 0;
	let nextReadPosition = 0;

	const refill = async position => {
		const offset = position - bufferStart;
		if (offset < 0 || offset > bufferLength) {
			bufferStart = position;
			bufferLength = 0;
			nextReadPosition = position;
		} else {
			const remaining = bufferLength - offset;
			if (remaining > 0 && offset > 0) buffer.copy(buffer, 0, offset, bufferLength);
			bufferStart = position;
			bufferLength = remaining;
			nextReadPosition = bufferStart + bufferLength;
		}

		while (bufferLength < buffer.length && nextReadPosition < fileSize) {
			const bytesToRead = Math.min(buffer.length - bufferLength, fileSize - nextReadPosition);
			const { bytesRead } = await handle.read(
				buffer,
				bufferLength,
				bytesToRead,
				nextReadPosition
			);
			if (bytesRead === 0) break;
			bufferLength += bytesRead;
			nextReadPosition += bytesRead;
		}
	};

	const read = (length, position) => {
		if (!Number.isSafeInteger(length) || length < 0) {
			throw new RangeError(`Buffered read length is invalid: ${length}`);
		}
		if (!Number.isSafeInteger(position) || position < 0) {
			throw new RangeError(`Buffered read position is invalid: ${position}`);
		}
		if (length === 0) return Buffer.alloc(0);
		if (position + length > fileSize) return null;

		let offset = position - bufferStart;
		if (offset >= 0 && offset + length <= bufferLength) {
			return buffer.subarray(offset, offset + length);
		}

		if (length > buffer.length) {
			const result = readExact(handle, length, position);
			return result.then(value => {
				bufferStart = position + length;
				bufferLength = 0;
				nextReadPosition = bufferStart;
				return value;
			});
		}

		return refill(position).then(() => {
			if (length > bufferLength) return null;
			return buffer.subarray(0, length);
		});
	};

	return read;
};

export { createBufferedReader };
