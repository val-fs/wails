import * as WABinary from '../../WABinary/index.js';
export { USyncDisappearingModeProtocol };

class USyncDisappearingModeProtocol {
	constructor() {
		this.name = 'disappearing_mode';
	}
	getQueryElement() {
		return {
			tag: 'disappearing_mode',
			attrs: {}
		};
	}
	getUserElement() {
		return null;
	}
	parser(node) {
		if (node.tag === 'disappearing_mode') {
			;WABinary.assertNodeErrorFree(node);
			const duration = +node?.attrs.duration;
			const setAt = new Date(+(node?.attrs.t || 0) * 1000);
			return { duration, setAt };
		}
	}
}
