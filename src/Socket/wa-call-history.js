export const resolveCallDisplayJid = async ({ jid, jidNormalizedUser, isLidUser, isHostedLidUser, getPNForLID }) => {
	if (typeof jid !== 'string' || !jid) return jid;
	const normalized = jidNormalizedUser(jid);
	if (!isLidUser(normalized) && !isHostedLidUser(normalized)) return normalized;
	try {
		const pn = await getPNForLID(normalized);
		if (pn) return jidNormalizedUser(pn);
	} catch {}
	return normalized;
};

export const getOutgoingCallChatJid = call => {
	if (call?.isGroup) return call.groupJid;
	return call?.displayJid || call?.peerJid;
};
