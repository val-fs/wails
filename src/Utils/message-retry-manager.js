import { LRUCache } from 'lru-cache';
export { MessageRetryManager, RetryReason };

const RECENT_MESSAGES_SIZE = 512;
const MESSAGE_KEY_SEPARATOR = '\u0000';

const RECREATE_SESSION_TIMEOUT = 60 * 60 * 1000;
const PHONE_REQUEST_DELAY = 3000;

var RetryReason
;(function (RetryReason) {
	RetryReason[(RetryReason['UnknownError'] = 0)] = 'UnknownError';
	RetryReason[(RetryReason['SignalErrorNoSession'] = 1)] = 'SignalErrorNoSession';
	RetryReason[(RetryReason['SignalErrorInvalidKey'] = 2)] = 'SignalErrorInvalidKey';
	RetryReason[(RetryReason['SignalErrorInvalidKeyId'] = 3)] = 'SignalErrorInvalidKeyId';

	RetryReason[(RetryReason['SignalErrorInvalidMessage'] = 4)] = 'SignalErrorInvalidMessage';
	RetryReason[(RetryReason['SignalErrorInvalidSignature'] = 5)] = 'SignalErrorInvalidSignature';
	RetryReason[(RetryReason['SignalErrorFutureMessage'] = 6)] = 'SignalErrorFutureMessage';

	RetryReason[(RetryReason['SignalErrorBadMac'] = 7)] = 'SignalErrorBadMac';
	RetryReason[(RetryReason['SignalErrorInvalidSession'] = 8)] = 'SignalErrorInvalidSession';
	RetryReason[(RetryReason['SignalErrorInvalidMsgKey'] = 9)] = 'SignalErrorInvalidMsgKey';
	RetryReason[(RetryReason['BadBroadcastEphemeralSetting'] = 10)] = 'BadBroadcastEphemeralSetting';
	RetryReason[(RetryReason['UnknownCompanionNoPrekey'] = 11)] = 'UnknownCompanionNoPrekey';
	RetryReason[(RetryReason['AdvFailure'] = 12)] = 'AdvFailure';
	RetryReason[(RetryReason['StatusRevokeDelay'] = 13)] = 'StatusRevokeDelay';
})(RetryReason || (RetryReason = RetryReason = {}));

const MAC_ERROR_CODES = new Set([RetryReason.SignalErrorInvalidMessage, RetryReason.SignalErrorBadMac]);
class MessageRetryManager {
	constructor(logger, maxMsgRetryCount) {
		this.logger = logger;
		this.recentMessagesMap = new LRUCache({
			max: RECENT_MESSAGES_SIZE,
			ttl: 5 * 60 * 1000,
			ttlAutopurge: true,
			dispose: (_value, key) => {
				const separatorIndex = key.lastIndexOf(MESSAGE_KEY_SEPARATOR);
				if (separatorIndex > -1) {
					const messageId = key.slice(separatorIndex + MESSAGE_KEY_SEPARATOR.length);
					const keys = this.messageKeyIndex.get(messageId);
					keys?.delete(key);
					if (keys?.size === 0) this.messageKeyIndex.delete(messageId);
				}
			}
		});
		this.messageKeyIndex = new Map();
		this.sessionRecreateHistory = new LRUCache({
			max: 10000,
			ttl: RECREATE_SESSION_TIMEOUT * 2,
			ttlAutopurge: true
		});
		this.retryCounters = new LRUCache({
			max: 50000,
			ttl: 15 * 60 * 1000,
			ttlAutopurge: true,
			updateAgeOnGet: true
		});
		this.pendingPhoneRequests = new Map();
		this.statistics = {
			totalRetries: 0,
			successfulRetries: 0,
			failedRetries: 0,
			mediaRetries: 0,
			sessionRecreations: 0,
			phoneRequests: 0
		};
		this.maxMsgRetryCount = Number.isInteger(maxMsgRetryCount) && maxMsgRetryCount > 0 ? maxMsgRetryCount : 5;
		this.disposed = false;
	}

	addRecentMessage(to, id, message) {
		if (this.disposed) return;
		const keyStr = this.keyToString({ to, id });

		this.recentMessagesMap.set(keyStr, {
			message,
			timestamp: Date.now()
		});
		let keys = this.messageKeyIndex.get(id);
		if (!keys) {
			keys = new Set();
			this.messageKeyIndex.set(id, keys);
		}
		keys.add(keyStr);
		this.logger.debug(`Added message to retry cache: ${to}/${id}`);
	}

	getRecentMessage(to, id) {
		if (this.disposed) return undefined;
		const keyStr = this.keyToString({ to, id });
		return this.recentMessagesMap.get(keyStr);
	}

	shouldRecreateSession(jid, hasSession, errorCode) {
		if (this.disposed) return { reason: 'retry manager disposed', recreate: false };

		if (!hasSession) {
			this.sessionRecreateHistory.set(jid, Date.now());
			this.statistics.sessionRecreations++;
			return {
				reason: "we don't have a Signal session with them",
				recreate: true
			};
		}

		if (errorCode !== undefined && MAC_ERROR_CODES.has(errorCode)) {
			this.sessionRecreateHistory.set(jid, Date.now());
			this.statistics.sessionRecreations++;
			this.logger.warn(
				{ jid, errorCode: RetryReason[errorCode] },
				'MAC error detected, forcing immediate session recreation'
			);
			return {
				reason: `MAC error (code ${errorCode}: ${RetryReason[errorCode]}), immediate session recreation`,
				recreate: true
			};
		}
		const now = Date.now();
		const prevTime = this.sessionRecreateHistory.get(jid);

		if (!prevTime || now - prevTime > RECREATE_SESSION_TIMEOUT) {
			this.sessionRecreateHistory.set(jid, now);
			this.statistics.sessionRecreations++;
			return {
				reason: 'retry count > 1 and over an hour since last recreation',
				recreate: true
			};
		}
		return { reason: '', recreate: false };
	}

	parseRetryErrorCode(errorAttr) {
		if (errorAttr === undefined || errorAttr === '') {
			return undefined;
		}
		const code = parseInt(errorAttr, 10);
		if (Number.isNaN(code)) {
			return undefined;
		}

		if (code >= RetryReason.UnknownError && code <= RetryReason.StatusRevokeDelay) {
			return code;
		}
		return RetryReason.UnknownError;
	}

	isMacError(errorCode) {
		return errorCode !== undefined && MAC_ERROR_CODES.has(errorCode);
	}

	incrementRetryCount(messageId, to) {
		if (this.disposed) return 0;
		const key = this.retryKey(messageId, to);
		this.retryCounters.set(key, (this.retryCounters.get(key) || 0) + 1);
		this.statistics.totalRetries++;
		return this.retryCounters.get(key);
	}

	getRetryCount(messageId, to) {
		return this.retryCounters.get(this.retryKey(messageId, to)) || 0;
	}

	hasExceededMaxRetries(messageId, to) {
		return this.getRetryCount(messageId, to) >= this.maxMsgRetryCount;
	}

	markRetrySuccess(messageId, to) {
		this.statistics.successfulRetries++;

		this.retryCounters.delete(this.retryKey(messageId, to));
		this.cancelPendingPhoneRequest(messageId, to);
		this.removeRecentMessage(messageId, to);
	}

	markRetryFailed(messageId, to) {
		this.statistics.failedRetries++;
		this.retryCounters.delete(this.retryKey(messageId, to));
		this.cancelPendingPhoneRequest(messageId, to);
		this.removeRecentMessage(messageId, to);
	}

	schedulePhoneRequest(messageId, callback, delay = PHONE_REQUEST_DELAY, to) {
		if (this.disposed) return;
		const key = this.retryKey(messageId, to);
		this.cancelPendingPhoneRequest(messageId, to);
		const timeout = setTimeout(() => {
			this.pendingPhoneRequests.delete(key);
			if (this.disposed) return;
			this.statistics.phoneRequests++;
			Promise.resolve().then(callback).catch(error => {
				this.logger.error({ error, messageId }, 'scheduled phone request failed');
			});
		}, Math.max(0, Number(delay) || 0));
		this.pendingPhoneRequests.set(key, timeout);
		this.logger.debug(`Scheduled phone request for message ${messageId} with ${delay}ms delay`);
	}

	cancelPendingPhoneRequest(messageId, to) {
		const key = this.retryKey(messageId, to);
		const timeout = this.pendingPhoneRequests.get(key);
		if (timeout) {
			clearTimeout(timeout);
			this.pendingPhoneRequests.delete(key);
			this.logger.debug(`Cancelled pending phone request for message ${messageId}`);
		}
	}
	dispose() {
		if (this.disposed) return;
		this.disposed = true;
		for (const timeout of this.pendingPhoneRequests.values()) clearTimeout(timeout);
		this.pendingPhoneRequests.clear();
		this.recentMessagesMap.clear();
		this.messageKeyIndex.clear();
		this.sessionRecreateHistory.clear();
		this.retryCounters.clear();
	}

	keyToString(key) {
		return `${key.to}${MESSAGE_KEY_SEPARATOR}${key.id}`;
	}
	removeRecentMessage(messageId, to) {
		const keys = this.messageKeyIndex.get(messageId);
		if (!keys) return;
		const keyStrings = to === undefined ? [...keys] : [this.keyToString({ to, id: messageId })];
		for (const key of keyStrings) this.recentMessagesMap.delete(key);
	}

	retryKey(messageId, to) {
		return to === undefined ? messageId : this.keyToString({ to, id: messageId });
	}
}
