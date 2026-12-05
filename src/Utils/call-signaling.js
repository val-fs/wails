const CALL_SIGNAL_TAGS = Object.freeze([
	'offer',
	'offer_notice',
	'terminate',
	'accept',
	'reject',
	'preaccept',
	'accept_ack',
	'enc-rekey',
	'enc_rekey',
	'peer_state',
	'group_info',
	'group_update',
	'group_call_ended',
	'video_state',
	'video_state_ack',
	'flow_control',
	'transport',
	'relaylatency',
	'mute_v2',
	'waiting_room_request',
	'video',
	'duration',
	'signal',
	'lobby',
	'heartbeat',
	'link_query'
]);

const CALL_SIGNAL_TAG_SET = new Set(CALL_SIGNAL_TAGS);
const PER_DEVICE_REJECT_REASONS = new Set([
	'uncallable',
	'busy',
	'enc',
	'accepted_elsewhere',
	'declined_elsewhere',
	'rejected_elsewhere'
]);

export { CALL_SIGNAL_TAGS };

export const isCallSignalTag = tag => CALL_SIGNAL_TAG_SET.has(tag);

export const getCallSignalNode = node => {
	if (!node || typeof node !== 'object') return null;
	if (node.tag !== 'call') return isCallSignalTag(node.tag) ? node : null;

	const children = Array.isArray(node.content) ? node.content : [];
	const signalChildren = children.filter(child => child && typeof child === 'object' && isCallSignalTag(child.tag));
	return signalChildren.find(child => typeof child.attrs?.['call-id'] === 'string') || signalChildren[0] || null;
};

export const getCallAckType = node => {
	const signalNode = getCallSignalNode(node);
	return signalNode?.tag;
};

export const isPerDeviceReject = (status, reason) =>
	status === 'reject' && PER_DEVICE_REJECT_REASONS.has(String(reason || '').trim().toLowerCase());

export const getCallSignalContext = node => {
	const signalNode = getCallSignalNode(node);
	if (!signalNode) return null;
	const attrs = signalNode.attrs || {};
	const envelopeAttrs = node?.tag === 'call' ? node.attrs || {} : attrs;
	return {
		node: signalNode,
		envelope: node,
		statusTag: signalNode.tag,
		callId: attrs['call-id'] || envelopeAttrs['call-id'],
		callCreator: attrs['call-creator'] || envelopeAttrs['call-creator'],
		from: attrs.from || envelopeAttrs.from,
		to: envelopeAttrs.to || attrs.to,
		reason: attrs.reason || envelopeAttrs.reason
	};
};
