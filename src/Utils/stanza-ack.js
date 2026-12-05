import { getCallAckType, isCallSignalTag } from './call-signaling.js';

export { buildAckStanza };

function buildAckStanza(node, errorCode, meId) {
	const { tag, attrs = {} } = node || {};
	const isCallStanza = tag === 'call' || isCallSignalTag(tag);
	const stanza = {
		tag: 'ack',
		attrs: {
			id: attrs.id,
			to: attrs.from,
			class: isCallStanza ? 'call' : tag
		}
	};

	if (isCallStanza) {
		const callType = tag === 'call' ? getCallAckType(node) : tag;
		if (callType) stanza.attrs.type = callType;
	}
	if (errorCode) stanza.attrs.error = errorCode.toString();
	if (attrs.participant) stanza.attrs.participant = attrs.participant;
	if (attrs.recipient) stanza.attrs.recipient = attrs.recipient;
	if (attrs.type && !isCallStanza) stanza.attrs.type = attrs.type;
	if (tag === 'message' && meId) stanza.attrs.from = meId;
	return stanza;
}
