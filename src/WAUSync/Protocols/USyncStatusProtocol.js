import * as WABinary from '../../WABinary/index.js';
export { USyncStatusProtocol };

class USyncStatusProtocol {
	constructor() {
		this.name = 'status';
	}
	getQueryElement() {
		return {
			tag: 'status',
			attrs: {}
		};
	}
	getUserElement(user) {
		if (!user?.tcToken) return null;
		return {
			tag: 'tctoken',
			attrs: {},
			content: user.tcToken
		};
	}
	parser(node) {
		if (node.tag === 'status') {
			;WABinary.assertNodeErrorFree(node);
			let status = node?.content?.toString() ?? null;
			const setAt = new Date(+(node?.attrs.t || 0) * 1000);
			if (!status) {
				if (node.attrs?.code && +node.attrs.code === 401) {
					status = '';
				} else {
					status = null;
				}
			} else if (typeof status === 'string' && status.length === 0) {
				status = null;
			}
			return {
				status,
				setAt
			};
		}
	}
}
