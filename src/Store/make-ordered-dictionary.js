export { makeOrderedDictionary };

function makeOrderedDictionary(idGetter) {
	const array = [];
	const dict = {};
	const positions = new Map();
	const get = id => dict[id];
	const update = item => {
		const id = idGetter(item);
		const idx = positions.get(id);
		if (idx !== undefined) {
			array[idx] = item;
			dict[id] = item;
		}
		return false;
	};
	const upsert = (item, mode) => {
		const id = idGetter(item);
		if (get(id)) {
			update(item);
		} else {
			if (mode === 'append') {
				positions.set(id, array.length);
				array.push(item);
			} else {
				array.splice(0, 0, item);
				positions.set(id, 0);
				for (let i = 1; i < array.length; i++) {
					positions.set(idGetter(array[i]), i);
				}
			}
			dict[id] = item;
		}
	};
	const upsertMany = (items, mode) => {
		if (mode !== 'prepend') {
			for (const item of items) upsert(item, mode);
			return;
		}
		const pending = new Map();
		for (const item of items) {
			const id = idGetter(item);
			if (get(id)) {
				const idx = positions.get(id);
				if (idx !== undefined) array[idx] = item;
				dict[id] = item;
			} else {
				pending.set(id, item);
			}
		}
		const insertCount = pending.size;
		if (!insertCount) return;
		const oldLength = array.length;
		array.length = oldLength + insertCount;
		for (let i = oldLength - 1; i >= 0; i--) array[i + insertCount] = array[i];
		let index = 0;
		const newItems = [...pending.values()];
		for (let i = newItems.length - 1; i >= 0; i--) {
			const item = newItems[i];
			const id = idGetter(item);
			array[index++] = item;
			dict[id] = item;
		}
		for (let i = 0; i < array.length; i++) positions.set(idGetter(array[i]), i);
	};
	const remove = item => {
		const id = idGetter(item);
		const idx = positions.get(id);
		if (idx !== undefined) {
			array.splice(idx, 1);
			delete dict[id];
			positions.delete(id);
			for (let i = idx; i < array.length; i++) {
				positions.set(idGetter(array[i]), i);
			}
			return true;
		}
		return false;
	};
	return {
		array,
		get,
		upsert,
		upsertMany,
		update,
		remove,
		updateAssign: (id, update) => {
			const item = get(id);
			if (item) {
				const idx = positions.get(id);
				Object.assign(item, update);
				const nextId = idGetter(item);
				delete dict[id];
				positions.delete(id);
				dict[nextId] = item;
				if (idx !== undefined) positions.set(nextId, idx);
				return true;
			}
			return false;
		},
		clear: () => {
			array.splice(0, array.length);
			for (const key of Object.keys(dict)) {
				delete dict[key];
			}
			positions.clear();
		},
		filter: contain => {
			let write = 0;
			for (let read = 0; read < array.length; read++) {
				const item = array[read];
				if (!contain(item)) {
					const id = idGetter(item);
					delete dict[id];
					positions.delete(id);
					continue;
				}
				if (write !== read) array[write] = item;
				positions.set(idGetter(item), write);
				write++;
			}
			array.length = write;
		},
		toJSON: () => array,
		fromJSON: newItems => {
			array.length = 0;
			for (const key of Object.keys(dict)) delete dict[key];
			positions.clear();
			for (const item of newItems) {
				const id = idGetter(item);
				positions.set(id, array.length);
				dict[id] = item;
				array.push(item);
			}
		}
	};
}
