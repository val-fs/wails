export { waitForBackoff, setProtocolBackoffMs };

const backoffPromises = new Map();

const setProtocolBackoffMs = (protocolName, ms) => {
	backoffPromises.set(protocolName, new Promise(resolve => setTimeout(resolve, ms)));
};

const shouldWaitForBackoff = query => {
	if (query.context === 'interactive') {
		return false;
	}
	const protocolNames = query.protocols.map(p => p.name);
	return !(protocolNames.includes('devices') && (query.context === 'message' || query.context === 'voip'));
};

const waitForBackoff = async query => {
	if (!shouldWaitForBackoff(query)) {
		return;
	}
	await Promise.all(query.protocols.map(p => backoffPromises.get(p.name)));
};
