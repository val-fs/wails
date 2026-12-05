export { makeOfflineNodeProcessor };

function makeOfflineNodeProcessor(nodeProcessorMap, deps, batchSize = 10) {
	let queue = [];
	let head = 0;
	let isProcessing = false;
	const normalizedBatchSize = Math.max(1, Math.trunc(Number(batchSize) || 10));

	const pendingCount = () => queue.length - head;
	const peekNext = () => (head < queue.length ? queue[head] : null);

	const takeNext = () => {
		if (head >= queue.length) return null;
		const item = queue[head];
		queue[head] = undefined;
		head++;
		if (head === queue.length) {
			queue = [];
			head = 0;
		} else if (head >= 1024 && head * 2 >= queue.length) {
			queue = queue.slice(head);
			head = 0;
		}
		return item;
	};

	const reportError = (error, context) => {
		try {
			deps.onUnexpectedError(error, context);
		} catch {}
	};

	const start = () => {
		if (isProcessing || pendingCount() === 0 || !deps.isWsOpen()) return;
		isProcessing = true;
		void drain();
	};

	const drain = async () => {
		let processedInBatch = 0;
		try {
			while (pendingCount() > 0 && deps.isWsOpen()) {
				const item = peekNext();
				if (!item) break;

				const { type, node } = item;
				const nodeProcessor = nodeProcessorMap.get(type);
				if (!nodeProcessor) {
					takeNext();
					reportError(new Error(`unknown offline node type: ${type}`), 'processing offline node');
				} else {
					try {
						await nodeProcessor(node);
					} catch (error) {
						reportError(error, `processing offline ${type}`);
					}
					takeNext();
				}

				processedInBatch++;
				if (processedInBatch >= normalizedBatchSize) {
					processedInBatch = 0;
					try {
						await deps.yieldToEventLoop();
					} catch (error) {
						reportError(error, 'yielding offline node processing');
					}
				}
			}
		} catch (error) {
			reportError(error, 'processing offline nodes');
		} finally {
			isProcessing = false;
			if (pendingCount() > 0 && deps.isWsOpen()) queueMicrotask(start);
		}
	};

	const enqueue = (type, node) => {
		queue.push({ type, node });
		start();
	};

	const resume = () => start();

	return {
		enqueue,
		resume,
		get pendingCount() {
			return pendingCount();
		},
		get isProcessing() {
			return isProcessing;
		}
	};
}
