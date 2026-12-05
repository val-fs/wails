import * as WABinary from '../WABinary/index.js';
export { normalizeMessageForDisplayJids, normalizeMentionedJidsForSend };

const createLidPnDebug = logger => {
	const enabled = process.env.LID_PN_DEBUG === '1' || process.env.LID_PN_DEBUG === 'true';
	return (phase, payload) => {
		if (!enabled) {
			return;
		}
		logger?.debug({ ...payload, phase }, 'lid->pn normalization trace');
	};
};

const preserveLidJid = jid => {

	return jid;
};

const toDisplayPnJid = jid => {
	if (!jid || typeof jid !== 'string') {
		return jid;
	}
	const decoded = WABinary.jidDecode(jid);
	if (!decoded?.user) {
		return jid;
	}
	if (!WABinary.isPnUser(jid) && !WABinary.isHostedPnUser(jid)) {
		return jid;
	}
	const user = decoded.user.split(':')[0];
	if (!user) {
		return jid;
	}
	const server = decoded.server === 'hosted' ? 'hosted' : 's.whatsapp.net';
	return `${user}@${server}`;
};

const buildLidPnHints = key => {
	const hints = new Map();
	if (!key) {
		return hints;
	}
	const addHint = (lid, pn) => {
		if (!WABinary.isLidUser(lid) && !WABinary.isHostedLidUser(lid)) {
			return;
		}
		if (!WABinary.isPnUser(pn) && !WABinary.isHostedPnUser(pn)) {
			return;
		}
		hints.set(lid, pn);
		const lidDecoded = WABinary.jidDecode(lid);
		const pnDecoded = WABinary.jidDecode(pn);
		if (lidDecoded?.user && pnDecoded?.user) {
			hints.set(`${lidDecoded.user}@lid`, `${pnDecoded.user}@s.whatsapp.net`);
		}
	};
	addHint(key.participant, key.participantAlt);
	addHint(key.remoteJid, key.remoteJidAlt);
	addHint(key.participantAlt, key.participant);
	addHint(key.remoteJidAlt, key.remoteJid);
	return hints;
};

const mergeGroupDataHints = (hints, groupData, debug) => {
	if (!groupData?.participants?.length) {
		return;
	}
	debug?.('groupData-size', { participants: groupData.participants.length });
	for (const participant of groupData.participants) {
		const lidCandidate = participant?.lid;
		const idCandidate = participant?.id;
		const pnCandidate = participant?.phoneNumber;
		const lid =
			(WABinary.isLidUser(lidCandidate) || WABinary.isHostedLidUser(lidCandidate)
				? lidCandidate
				: undefined) ||
			(WABinary.isLidUser(idCandidate) || WABinary.isHostedLidUser(idCandidate) ? idCandidate : undefined);
		const pn =
			(WABinary.isPnUser(pnCandidate) || WABinary.isHostedPnUser(pnCandidate)
				? pnCandidate
				: undefined) ||
			(WABinary.isPnUser(idCandidate) || WABinary.isHostedPnUser(idCandidate) ? idCandidate : undefined);
		if (!lid || !pn) {
			continue;
		}
		if (
			(WABinary.isLidUser(lid) || WABinary.isHostedLidUser(lid)) &&
			(WABinary.isPnUser(pn) || WABinary.isHostedPnUser(pn))
		) {
			const displayPn = toDisplayPnJid(pn);
			hints.set(lid, displayPn);
			const lidDecoded = WABinary.jidDecode(lid);
			if (lidDecoded?.user) {
				hints.set(`${lidDecoded.user}@lid`, displayPn);
			}
			debug?.('group-hint', { lid, pn: displayPn });
		}
	}
};

const normalizeToPnJid = async (jid, hints, signalRepository, debug) => {
	if (!jid || typeof jid !== 'string') {
		return jid;
	}
	if (!WABinary.isLidUser(jid) && !WABinary.isHostedLidUser(jid)) {
		return jid;
	}
	debug?.('input', { lid: jid });
	const hinted = hints.get(jid);
	if (hinted) {
		const normalized = toDisplayPnJid(hinted);
		debug?.('hint-exact', { lid: jid, hinted, normalized });
		return normalized;
	}
	const decoded = WABinary.jidDecode(jid);
	if (decoded?.user) {
		const userHint = hints.get(`${decoded.user}@lid`);
		if (userHint) {
			const normalized = toDisplayPnJid(userHint);
			debug?.('hint-user', { lid: jid, userHint, normalized });
			return normalized;
		}
	}
	const mapped = await signalRepository?.lidMapping?.getPNForLID?.(jid);
	if (mapped) {
		const normalized = toDisplayPnJid(mapped);
		debug?.('mapping', { lid: jid, mapped, normalized });
		return normalized;
	}
	const fallback = preserveLidJid(jid);
	debug?.('fallback', { lid: jid, fallback });
	return fallback;
};

const normalizeMentionedJidsToPn = async (node, hints, signalRepository, debug) => {
	if (!node || typeof node !== 'object') {
		return;
	}
	if (Array.isArray(node)) {
		for (const item of node) {
			await normalizeMentionedJidsToPn(item, hints, signalRepository, debug);
		}
		return;
	}
	if (Array.isArray(node.mentionedJid)) {
		const before = [...node.mentionedJid];
		node.mentionedJid = await Promise.all(
			node.mentionedJid.map(jid => normalizeToPnJid(jid, hints, signalRepository, debug))
		);
		debug?.('mentions', { before, after: node.mentionedJid });
	}
	if (typeof node.participant === 'string') {
		const before = node.participant;
		node.participant = await normalizeToPnJid(node.participant, hints, signalRepository, debug);
		if (before !== node.participant) {
			debug?.('participant-field', { before, after: node.participant });
		}
	}
	if (typeof node.remoteJid === 'string') {
		const before = node.remoteJid;
		node.remoteJid = await normalizeToPnJid(node.remoteJid, hints, signalRepository, debug);
		if (before !== node.remoteJid) {
			debug?.('remoteJid-field', { before, after: node.remoteJid });
		}
	}
	for (const value of Object.values(node)) {
		if (value && typeof value === 'object') {
			await normalizeMentionedJidsToPn(value, hints, signalRepository, debug);
		}
	}
};

const normalizeMentionedJidsForSend = async (mentions, groupData, signalRepository, logger) => {
	if (!Array.isArray(mentions)) {
		return mentions;
	}
	const debug = createLidPnDebug(logger);
	const hints = new Map();
	mergeGroupDataHints(hints, groupData, debug);
	const normalized = await Promise.all(mentions.map(jid => normalizeToPnJid(jid, hints, signalRepository, debug)));
	debug('send-mentions-result', { before: mentions, after: normalized });
	return normalized;
};

const normalizeMessageForDisplayJids = async (messageInfo, signalRepository, logger, groupData) => {
	if (!messageInfo?.key) {
		return messageInfo;
	}
	const debug = createLidPnDebug(logger);
	const hints = buildLidPnHints(messageInfo.key);
	mergeGroupDataHints(hints, groupData, debug);
	const beforeKey = { ...messageInfo.key };
	messageInfo.key.participant = await normalizeToPnJid(messageInfo.key.participant, hints, signalRepository, debug);
	messageInfo.key.participantAlt = await normalizeToPnJid(
		messageInfo.key.participantAlt,
		hints,
		signalRepository,
		debug
	);
	messageInfo.key.remoteJid = await normalizeToPnJid(messageInfo.key.remoteJid, hints, signalRepository, debug);
	messageInfo.key.remoteJidAlt = await normalizeToPnJid(messageInfo.key.remoteJidAlt, hints, signalRepository, debug);
	await normalizeMentionedJidsToPn(messageInfo.message, hints, signalRepository, debug);
	debug('display-key-result', { before: beforeKey, after: messageInfo.key });
	return messageInfo;
};
