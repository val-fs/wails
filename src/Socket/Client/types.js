import * as nodeEvents from 'node:events';
export { AbstractSocketClient };

class AbstractSocketClient extends nodeEvents.EventEmitter {
	constructor(url, config) {
		super();
		this.url = url;
		this.config = config;
		this.setMaxListeners(0);
	}
}
