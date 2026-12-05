import * as WABinary from '../WABinary/jid-utils.js';

const resetGroupSenderKeyDistributionMemory = async (keyStore, groupJid, logger, source = 'group membership change') => {
	if (!WABinary.isJidGroup(groupJid) || typeof keyStore?.set !== 'function') return false;
	try {
		await keyStore.set({ 'sender-key-memory': { [groupJid]: {} } });
		return true;
	} catch (error) {
		logger?.warn({ err: error, group: groupJid }, `failed to reset sender-key distribution memory after ${source}`);
		return false;
	}
};

const removeSessionsForDevices = async (signalRepository, devices, logger) => {
	if (typeof signalRepository?.deleteSession !== 'function' || !Array.isArray(devices)) return 0;
	const removedDeviceJids = [...new Set(devices.flatMap(device => [device?.id, device?.lid])
		.filter(jid => {
			if (typeof jid !== 'string' || !jid) return false;
			const decoded = WABinary.jidDecode(jid);
			return !!decoded?.user && Number.isSafeInteger(decoded.device) && decoded.device >= 0;
		}))];
	if (!removedDeviceJids.length) return 0;
	try {
		await signalRepository.deleteSession(removedDeviceJids);
		logger?.info({ removedSessionCount: removedDeviceJids.length }, 'removed Signal sessions for explicitly removed devices');
		return removedDeviceJids.length;
	} catch (error) {
		logger?.warn({ err: error, removedSessionCount: removedDeviceJids.length }, 'failed to remove Signal sessions for removed devices');
		return 0;
	}
};

export { resetGroupSenderKeyDistributionMemory, removeSessionsForDevices };
