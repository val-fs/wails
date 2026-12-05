const normalizeError = error => {
	if (error instanceof Error) return error;
	if (typeof error === 'string') return new Error(error);
	try {
		return new Error(JSON.stringify(error));
	} catch {
		return new Error(String(error));
	}
};

const canLogError = logger => {
	if (typeof logger?.error !== 'function' || logger.level === 'silent') return false;
	if (typeof logger.isLevelEnabled === 'function') return logger.isLevelEnabled('error');
	return true;
};

const reportError = (error, context, options = {}, details = {}) => {
	const normalizedError = normalizeError(error);
	const { logger, onError, emitToConsole = true } = options;
	let callbackError;

	if (typeof onError === 'function') {
		try {
			onError(normalizedError, context, details);
		} catch (error) {
			callbackError = normalizeError(error);
		}
	}

	if (canLogError(logger)) {
		try {
			logger.error({ err: normalizedError, ...details }, `unexpected error in '${context}'`);
		} catch (error) {
			if (emitToConsole) console.error(`[Wails] Failed to write error log for '${context}'`, normalizeError(error));
		}
	} else if (emitToConsole) {
		console.error(`[Wails] Unexpected error in '${context}'`, normalizedError, details);
	}

	if (callbackError && emitToConsole) {
		console.error(`[Wails] onError callback failed while handling '${context}'`, callbackError);
	}

	return normalizedError;
};

const loggerProxyCache = new WeakMap();

const hasErrorPayload = args => args.some(value =>
	value instanceof Error ||
	(value && typeof value === 'object' && (
		value.err instanceof Error ||
		value.error instanceof Error ||
		value.cause instanceof Error ||
		(value.trace instanceof Error)
	))
);

const createErrorVisibleLogger = (logger, emitToConsole = true) => {
	if (!emitToConsole || !logger || (typeof logger !== 'object' && typeof logger !== 'function')) return logger;
	const cached = loggerProxyCache.get(logger);
	if (cached) return cached;

	const proxy = new Proxy(logger, {
		get(target, property) {
			const value = Reflect.get(target, property, target);
			if (property === 'child' && typeof value === 'function') {
				return (...args) => createErrorVisibleLogger(Reflect.apply(value, target, args), emitToConsole);
			}
			if ((property === 'error' || property === 'fatal' || property === 'warn') && typeof value === 'function') {
				return (...args) => {
					const carriesError = property !== 'warn' || hasErrorPayload(args);
					const enabled = typeof target.isLevelEnabled === 'function'
						? target.isLevelEnabled(property)
						: target.level !== 'silent';
					if (enabled) return Reflect.apply(value, target, args);
					if (!carriesError) return;
					const output = property === 'warn' ? console.warn : console.error;
					output('[Wails]', ...args);
				};
			}
			return typeof value === 'function' ? value.bind(target) : value;
		},
		set(target, property, value) {
			return Reflect.set(target, property, value, target);
		}
	});

	loggerProxyCache.set(logger, proxy);
	return proxy;
};

const createErrorReporter = options => (error, context, details) =>
	reportError(error, context, options, details);

export { createErrorReporter, createErrorVisibleLogger, reportError };
