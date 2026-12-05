import { Mutex } from 'async-mutex';
export { makeKeyedMutex, makeMutex };

const makeMutex = () => {
	const mutex = new Mutex();
	return {
		mutex(code) {
			return mutex.runExclusive(code);
		}
	};
};

const makeKeyedMutex = () => {
	const map = new Map();
	return {
		async mutex(key, task) {
			let entry = map.get(key);
			if (!entry) {
				entry = { mutex: new Mutex(), refCount: 0 };
				map.set(key, entry);
			}
			entry.refCount++;
			try {
				return await entry.mutex.runExclusive(task);
			} finally {
				entry.refCount--;

				if (entry.refCount === 0 && map.get(key) === entry) {
					map.delete(key);
				}
			}
		}
	};
};
