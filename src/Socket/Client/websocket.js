import WebSocket from 'ws';
import * as Defaults from '../../Defaults/index.js';
import * as types from './types.js';
export { WebSocketClient };

class WebSocketClient extends types.AbstractSocketClient {
	constructor() {
		super(...arguments);
		this.socket = null;
		this.closePromise = null;
		this.forwardedListeners = null;
		this.on('error', () => {});
	}
	get isOpen() {
		return this.socket?.readyState === WebSocket.OPEN;
	}
	get isClosed() {
		return !this.socket || this.socket.readyState === WebSocket.CLOSED;
	}
	get isClosing() {
		return !this.socket || this.socket.readyState === WebSocket.CLOSING;
	}
	get isConnecting() {
		return this.socket?.readyState === WebSocket.CONNECTING;
	}
	pause() {
		if (!this.socket || !this.isOpen) return false;
		this.socket.pause();
		return true;
	}
	resume() {
		if (!this.socket || !this.isOpen) return false;
		this.socket.resume();
		return true;
	}
	connect() {
		const previousSocket = this.socket;
		if (previousSocket && previousSocket.readyState !== WebSocket.CLOSED) {
			return;
		}
		if (previousSocket) {
			this.detachSocket(previousSocket);
			this.socket = null;
			this.closePromise = null;
		}
		const socket = new WebSocket(this.url, {
			origin: Defaults.DEFAULT_ORIGIN,
			headers: this.config.options?.headers,
			handshakeTimeout: this.config.connectTimeoutMs,
			agent: this.config.agent,
			perMessageDeflate: this.config.perMessageDeflate ?? this.config.options?.perMessageDeflate ?? false
		});
		this.socket = socket;
		const handlers = new Map();
		const events = ['close', 'error', 'upgrade', 'message', 'open', 'ping', 'pong', 'unexpected-response'];
		for (const event of events) {
			const handler = (...args) => {
				if (event === 'close') {
					if (this.socket === socket) this.socket = null;
					try {
						this.emit(event, ...args);
					} finally {
						this.detachSocket(socket);
					}
					return;
				}
				this.emit(event, ...args);
			};
			handlers.set(event, handler);
			socket.on(event, handler);
		}
		socket.setMaxListeners(0);
		this.forwardedListeners = { socket, handlers };
	}
	detachSocket(socket) {
		const current = this.forwardedListeners;
		if (!current || current.socket !== socket) return;
		for (const [event, handler] of current.handlers) {
			socket.off(event, handler);
		}
		this.forwardedListeners = null;
	}
	async close() {
		const socket = this.socket;
		if (!socket) return;
		if (this.closePromise) return this.closePromise;
		if (socket.readyState === WebSocket.CLOSED) {
			this.detachSocket(socket);
			if (this.socket === socket) this.socket = null;
			return;
		}
		const configuredCloseTimeoutMs = Number(this.config.closeTimeoutMs);
		const closeTimeoutMs = Number.isFinite(configuredCloseTimeoutMs) && configuredCloseTimeoutMs > 0
			? Math.min(Math.max(100, configuredCloseTimeoutMs), 30_000)
			: 5000;
		const closePromise = new Promise(resolve => {
			let settled = false;
			let timer;
			const finish = () => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				socket.off('close', finish);
				if (this.socket === socket) this.socket = null;
				this.detachSocket(socket);
				resolve();
			};
			socket.once('close', finish);
			timer = setTimeout(() => {
				try {
					socket.terminate();
				} catch {}
				finish();
			}, closeTimeoutMs);
			if (socket.readyState !== WebSocket.CLOSING) {
				try {
					socket.close();
				} catch {
					try {
						socket.terminate();
					} catch {}
					finish();
				}
			}
		});
		this.closePromise = closePromise;
		try {
			await closePromise;
		} finally {
			if (this.closePromise === closePromise) this.closePromise = null;
		}
	}
	send(data, callback) {
		const socket = this.socket;
		if (!socket || socket.readyState !== WebSocket.OPEN) {
			if (typeof callback === 'function') {
				queueMicrotask(() => callback(new Error('WebSocket is not open')));
			}
			return false;
		}
		try {
			socket.send(data, callback);
			return true;
		} catch (error) {
			if (typeof callback === 'function') {
				queueMicrotask(() => callback(error));
			} else {
				this.emit('error', error);
			}
			return false;
		}
	}
}
