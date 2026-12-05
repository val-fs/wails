import * as WABinary from '../../WABinary/index.js';
export { USyncUsernameProtocol };

class USyncUsernameProtocol {
	constructor() {
		this.name = 'username';
	}
	getQueryElement() {
		return {
			tag: 'username',
			attrs: {}
		};
	}
	getUserElement(user) {
		void user;
		return null;
	}
	parser(node) {
		if (node.tag === 'username') {
			;WABinary.assertNodeErrorFree(node);
			const username = node.content != null ? node.content.toString() : null;
			return username && username.length > 0 ? username : null;
		}
		return null;
	}
}
