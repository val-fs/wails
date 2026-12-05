import * as libsignal from 'libsignal';

import { PreKeyWhisperMessage } from 'libsignal/src/protobufs.js';
import { LRUCache } from 'lru-cache';
import { generateSignalPubKey } from '../Utils/crypto.js';
import * as makeMutex from '../Utils/make-mutex.js';
import { isHostedLidUser, isHostedPnUser, isLidUser, isPnUser, jidDecode, transferDevice, WAJIDDomains } from '../WABinary/index.js';
import { SenderKeyName } from './Group/sender-key-name.js';
import { SenderKeyRecord } from './Group/sender-key-record.js';
import { GroupCipher, GroupSessionBuilder, SenderKeyDistributionMessage } from './Group/index.js';
import { LIDMappingStore } from './lid-mapping.js';

function extractIdentityFromPkmsg(ciphertext) {
    try {
        if (!ciphertext || ciphertext.length < 2) {
            return undefined;
        }

        const version = ciphertext[0];
        if ((version & 0xf) !== 3) {
            return undefined;
        }

        const preKeyProto = PreKeyWhisperMessage.decode(ciphertext.slice(1));
        if (preKeyProto.identityKey?.length === 33) {
            return new Uint8Array(preKeyProto.identityKey);
        }
        return undefined;
    }
    catch {
        return undefined;
    }
}
export function makeLibSignalRepository(auth, logger, pnToLIDFunc) {
    const lidMapping = new LIDMappingStore(auth.keys, logger, pnToLIDFunc);
    const storage = signalStorage(auth, lidMapping);
    const parsedKeys = auth.keys;
    const sessionAddressMutex = makeMutex.makeKeyedMutex();
    const withSessionAddressLocks = async (addresses, work) => {
        const lockKeys = [...new Set(addresses.filter(Boolean))].sort();
        const acquire = index => {
            if (index >= lockKeys.length) return work();
            return sessionAddressMutex.mutex(lockKeys[index], () => acquire(index + 1));
        };
        return acquire(0);
    };
    const getSessionAddressInfo = async jid => {
        const address = jidToSignalProtocolAddress(jid).toString();
        const resolvedAddress = await storage.resolveSessionAddress(address);
        return { address, resolvedAddress };
    };
    const runSessionTransaction = async (jid, work) => {
        const { address, resolvedAddress } = await getSessionAddressInfo(jid);
        return withSessionAddressLocks([address, resolvedAddress], () =>
            parsedKeys.transaction(work, resolvedAddress)
        );
    };
    const migratedSessionCache = new LRUCache({
        max: 16384,
        ttl: 3 * 24 * 60 * 60 * 1000,
        ttlAutopurge: true,
        updateAgeOnGet: true
    });
    const ensureSenderKeyAndCreateSkdm = async (group, meId, forceNew = false) => {
        const senderName = jidToSignalSenderKeyName(group, meId);
        const skdm = await new GroupSessionBuilder(storage).create(senderName, forceNew);
        return { senderName, skdm };
    };
    const repository = {
        decryptGroupMessage({ group, authorJid, msg }) {
            const senderName = jidToSignalSenderKeyName(group, authorJid);
            const cipher = new GroupCipher(storage, senderName);

            return parsedKeys.transaction(async () => {
                return cipher.decrypt(msg);
            }, group);
        },
        async processSenderKeyDistributionMessage({ item, authorJid }) {
            const builder = new GroupSessionBuilder(storage);
            if (!item.groupId) {
                throw new Error('Group ID is required for sender key distribution message');
            }
            const senderName = jidToSignalSenderKeyName(item.groupId, authorJid);
            const senderMsg = new SenderKeyDistributionMessage(null, null, null, null, item.axolotlSenderKeyDistributionMessage);
            return parsedKeys.transaction(async () => {
                await builder.process(senderName, senderMsg);
            }, item.groupId);
        },
        async decryptMessage({ jid, type, ciphertext }) {
            const addr = jidToSignalProtocolAddress(jid);
            const session = new libsignal.SessionCipher(storage, addr);
            const { address, resolvedAddress } = await getSessionAddressInfo(jid);

            async function doDecrypt() {
                let result;
                switch (type) {
                    case 'pkmsg':
                        result = await session.decryptPreKeyWhisperMessage(ciphertext);
                        break;
                    case 'msg':
                        result = await session.decryptWhisperMessage(ciphertext);
                        break;
                }
                return result;
            }

            return withSessionAddressLocks([address, resolvedAddress], () => parsedKeys.transaction(async () => {
                if (type === 'pkmsg') {
                    const identityKey = extractIdentityFromPkmsg(ciphertext);
                    if (identityKey) {
                        const addrStr = addr.toString();
                        const identityChanged = await storage.saveIdentity(addrStr, identityKey);
                        if (identityChanged) {
                            logger.info(
                                { jid, addr: addrStr },
                                'identity key changed or new contact, session will be re-established'
                            );
                        }
                    }
                }

                return doDecrypt();
            }, resolvedAddress));
        },
        async encryptMessage({ jid, data }) {
            const addr = jidToSignalProtocolAddress(jid);
            const cipher = new libsignal.SessionCipher(storage, addr);

            return runSessionTransaction(jid, async () => {
                const { type: sigType, body } = await cipher.encrypt(data);
                const type = sigType === 3 ? 'pkmsg' : 'msg';
                return { type, ciphertext: Buffer.from(body, 'binary') };
            });
        },
        async encryptGroupMessage({ group, meId, data, forceNewSenderKey = false }) {
            return parsedKeys.transaction(async () => {
                const { senderName, skdm } = await ensureSenderKeyAndCreateSkdm(group, meId, forceNewSenderKey);
                const ciphertext = await new GroupCipher(storage, senderName).encrypt(data);
                return { ciphertext, senderKeyDistributionMessage: skdm.serialize() };
            }, group);
        },
        async getSenderKeyDistributionMessage({ group, meId }) {
            return parsedKeys.transaction(async () => {
                const { skdm } = await ensureSenderKeyAndCreateSkdm(group, meId);
                return skdm.serialize();
            }, group);
        },
        async hasSenderKey({ group, meId }) {
            const senderName = jidToSignalSenderKeyName(group, meId).toString();
            const { [senderName]: key } = await auth.keys.get('sender-key', [senderName]);
            return !!key;
        },
        async getSessionInfo(jid) {
            const addr = jidToSignalProtocolAddress(jid).toString();
            const session = (await storage.loadSession(addr));
            if (!session) {
                return null;
            }
            const open = session.getOpenSession?.();
            const baseKey = open?.indexInfo?.baseKey;
            const registrationId = open?.registrationId;
            if (!baseKey || typeof registrationId !== 'number') {
                return null;
            }
            return { baseKey: new Uint8Array(baseKey), registrationId };
        },
        async injectE2ESession({ jid, session }) {
            logger.trace({ jid }, 'injecting E2EE session');
            const address = jidToSignalProtocolAddress(jid);
            const cipher = new libsignal.SessionBuilder(storage, address);
            return runSessionTransaction(jid, async () => {
                await cipher.initOutgoing(session);
            });
        },
        jidToSignalProtocolAddress(jid) {
            return jidToSignalProtocolAddress(jid).toString();
        },
        async getSessionTransactionKey(jid) {
            const address = jidToSignalProtocolAddress(jid);
            return storage.resolveSessionAddress(address.toString());
        },

        lidMapping,
        async validateSession(jid) {
            try {
                const addr = jidToSignalProtocolAddress(jid);
                const session = await storage.loadSession(addr.toString());
                if (!session) {
                    return { exists: false, reason: 'no session' };
                }
                if (!session.haveOpenSession()) {
                    return { exists: false, reason: 'no open session' };
                }
                return { exists: true };
            }
            catch (error) {
                return { exists: false, reason: 'validation error' };
            }
        },
        async deleteSession(jids) {
            if (!Array.isArray(jids) || jids.length === 0) return;

            const sessionAddresses = await Promise.all([...new Set(jids)].map(getSessionAddressInfo));
            const uniqueSessionKeys = [...new Set(sessionAddresses.map(item => item.resolvedAddress))];
            const lockKeys = sessionAddresses.flatMap(({ address, resolvedAddress }) => [address, resolvedAddress]);
            const transactionKey = uniqueSessionKeys.length === 1
                ? uniqueSessionKeys[0]
                : `delete-sessions:${uniqueSessionKeys.slice().sort().join('|')}`;

            await withSessionAddressLocks(lockKeys, () => parsedKeys.transaction(async () => {
                const sessionUpdates = Object.fromEntries(uniqueSessionKeys.map(key => [key, null]));
                await auth.keys.set({ session: sessionUpdates });
            }, transactionKey));
        },
        close() {
            migratedSessionCache.clear();
            lidMapping.close();
        },
        async migrateSession(fromJid, toJid) {
            if (!fromJid || (!isLidUser(toJid) && !isHostedLidUser(toJid)))
                return { migrated: 0, skipped: 0, total: 0 };

            if (!isPnUser(fromJid) && !isHostedPnUser(fromJid)) {
                return { migrated: 0, skipped: 0, total: 1 };
            }
            const { user } = jidDecode(fromJid);
            logger.debug({ fromJid }, 'bulk device migration - loading all user devices');

            const { [user]: storedUserDevices } = await parsedKeys.get('device-list', [user]);
            if (!Array.isArray(storedUserDevices)) {
                return { migrated: 0, skipped: 0, total: 0 };
            }
            const userDevices = [...storedUserDevices];
            const { device: fromDevice } = jidDecode(fromJid);
            const fromDeviceStr = fromDevice?.toString() || '0';
            if (!userDevices.includes(fromDeviceStr)) {
                userDevices.push(fromDeviceStr);
            }

            const uncachedDevices = userDevices.filter(device => {
                const deviceKey = `${user}.${device}`;
                return !migratedSessionCache.has(deviceKey);
            });

            const deviceSessionKeys = uncachedDevices.map(device => `${user}.${device}`);
            const existingSessions = await parsedKeys.get('session', deviceSessionKeys);

            const deviceJids = [];
            for (const [sessionKey, sessionData] of Object.entries(existingSessions)) {
                if (sessionData) {
                    const deviceStr = sessionKey.split('.')[1];
                    if (!deviceStr) continue;
                    const deviceNum = Number.parseInt(deviceStr, 10);
                    let jid = deviceNum === 0 ? `${user}@s.whatsapp.net` : `${user}:${deviceNum}@s.whatsapp.net`;
                    if (deviceNum === 99) jid = `${user}:99@hosted`;
                    deviceJids.push(jid);
                }
            }

            logger.debug({
                fromJid,
                totalDevices: userDevices.length,
                devicesWithSessions: deviceJids.length,
                devices: deviceJids
            }, 'bulk device migration complete - all user devices processed');

            const migrationOps = deviceJids.map(jid => {
                const lidWithDevice = transferDevice(jid, toJid);
                const fromDecoded = jidDecode(jid);
                const toDecoded = jidDecode(lidWithDevice);
                return {
                    fromJid: jid,
                    toJid: lidWithDevice,
                    pnUser: fromDecoded.user,
                    lidUser: toDecoded.user,
                    deviceId: fromDecoded.device || 0,
                    fromAddr: jidToSignalProtocolAddress(jid),
                    toAddr: jidToSignalProtocolAddress(lidWithDevice)
                };
            });

            const lockKeys = [];
            for (const op of migrationOps) {
                const fromAddress = op.fromAddr.toString();
                const toAddress = op.toAddr.toString();
                lockKeys.push(fromAddress, toAddress);
                lockKeys.push(
                    await storage.resolveSessionAddress(fromAddress),
                    await storage.resolveSessionAddress(toAddress)
                );
            }

            return withSessionAddressLocks(lockKeys, async () => {
                const migratedDeviceKeys = [];
                const result = await parsedKeys.transaction(async () => {
                    const pnAddrStrings = [...new Set(migrationOps.map(op => op.fromAddr.toString()))];
                    const pnSessions = await parsedKeys.get('session', pnAddrStrings);
                    const totalOps = migrationOps.length;
                    let migratedCount = 0;
                    const sessionUpdates = {};

                    for (const op of migrationOps) {
                        const pnAddrStr = op.fromAddr.toString();
                        const lidAddrStr = op.toAddr.toString();
                        const pnSession = pnSessions[pnAddrStr];
                        if (!pnSession) continue;

                        const fromSession = libsignal.SessionRecord.deserialize(pnSession);
                        if (fromSession.haveOpenSession()) {
                            sessionUpdates[lidAddrStr] = fromSession.serialize();
                            sessionUpdates[pnAddrStr] = null;
                            migratedDeviceKeys.push(`${op.pnUser}.${op.deviceId}`);
                            migratedCount++;
                        }
                    }

                    if (Object.keys(sessionUpdates).length > 0) {
                        await parsedKeys.set({ session: sessionUpdates });
                        logger.debug({ migratedSessions: migratedCount }, 'bulk session migration complete');
                    }
                    const skippedCount = totalOps - migratedCount;
                    return { migrated: migratedCount, skipped: skippedCount, total: totalOps };
                }, `migrate-${deviceJids.length}-sessions-${jidDecode(toJid)?.user}`);

                for (const deviceKey of migratedDeviceKeys) {
                    migratedSessionCache.set(deviceKey, true);
                }
                return result;
            });
        }
    };
    return repository;
}
const jidToSignalProtocolAddress = jid => {
    const decoded = jidDecode(jid);
    if (!decoded || typeof decoded.user !== 'string' || !decoded.user) {
        throw new TypeError(`Invalid JID for Signal address: ${String(jid)}`);
    }

    let { user, device, domainType, server } = decoded;

    const encodedDeviceMatch = /^(\d+)\.(\d+)$/.exec(user);
    if (encodedDeviceMatch) {
        const encodedDevice = Number(encodedDeviceMatch[2]);
        user = encodedDeviceMatch[1];

        device = device ?? encodedDevice;
    }

    if (user.includes('.')) {
        throw new Error(
            `Invalid dotted Signal user in JID "${jid}" (user="${user}", server="${server}"). ` +
            'The value appears to contain an encoded Signal address; refusing to create a corrupt session key.'
        );
    }

    const signalUser = domainType !== WAJIDDomains.WHATSAPP ? `${user}_${domainType}` : user;
    const finalDevice = device ?? 0;
    if (!Number.isInteger(finalDevice) || finalDevice < 0) {
        throw new Error(`Invalid Signal device ID in JID \"${jid}\": ${finalDevice}`);
    }
    if (finalDevice === 99 && server !== 'hosted' && server !== 'hosted.lid') {
        throw new Error(`Unexpected non-hosted device JID with device 99: ${jid}`);
    }
    return new libsignal.ProtocolAddress(signalUser, finalDevice);
};
const jidToSignalSenderKeyName = (group, user) => {
    return new SenderKeyName(group, jidToSignalProtocolAddress(user));
};
function signalStorage({ creds, keys }, lidMapping) {

    const resolveLIDSignalAddress = async (id) => {
        if (id.includes('.')) {
            const [deviceId, device] = id.split('.');
            const [user, domainType_] = deviceId.split('_');
            const domainType = parseInt(domainType_ || '0');
            if (domainType === WAJIDDomains.LID || domainType === WAJIDDomains.HOSTED_LID)
                return id;
            const pnJid = `${user}${device !== '0' ? `:${device}` : ''}@${domainType === WAJIDDomains.HOSTED ? 'hosted' : 's.whatsapp.net'}`;
            const lidForPN = await lidMapping.getLIDForPN(pnJid);
            if (lidForPN) {
                const lidAddr = jidToSignalProtocolAddress(lidForPN);
                return lidAddr.toString();
            }
        }
        return id;
    };
    return {
        resolveSessionAddress: resolveLIDSignalAddress,
        loadSession: async (id) => {
            const wireJid = await resolveLIDSignalAddress(id);
            const { [wireJid]: sess } = await keys.get('session', [wireJid]);
            if (sess) {
                return libsignal.SessionRecord.deserialize(sess);
            }
            return null;
        },
        storeSession: async (id, session) => {
            const wireJid = await resolveLIDSignalAddress(id);
            await keys.set({ session: { [wireJid]: session.serialize() } });
        },
        isTrustedIdentity: () => {
            return true;
        },
        loadIdentityKey: async (id) => {
            const wireJid = await resolveLIDSignalAddress(id);
            const { [wireJid]: key } = await keys.get('identity-key', [wireJid]);
            return key || undefined;
        },
        saveIdentity: async (id, identityKey) => {
            const wireJid = await resolveLIDSignalAddress(id);
            const { [wireJid]: existingKey } = await keys.get('identity-key', [wireJid]);
            const keysMatch = existingKey?.length === identityKey.length && existingKey.every((byte, i) => byte === identityKey[i]);
            if (existingKey && !keysMatch) {

                await keys.set({
                    session: { [wireJid]: null },
                    'identity-key': { [wireJid]: identityKey }
                });
                return true;
            }
            if (!existingKey) {

                await keys.set({ 'identity-key': { [wireJid]: identityKey } });
                return true;
            }
            return false;
        },
        loadPreKey: async (id) => {
            const keyId = id.toString();
            const { [keyId]: key } = await keys.get('pre-key', [keyId]);
            if (key) {
                return {
                    privKey: Buffer.from(key.private),
                    pubKey: Buffer.from(key.public)
                };
            }
        },
        removePreKey: (id) => keys.set({ 'pre-key': { [id]: null } }),
        loadSignedPreKey: () => {
            const key = creds.signedPreKey;
            return {
                privKey: Buffer.from(key.keyPair.private),
                pubKey: Buffer.from(key.keyPair.public)
            };
        },
        loadSenderKey: async (senderKeyName) => {
            const keyId = senderKeyName.toString();
            const { [keyId]: key } = await keys.get('sender-key', [keyId]);
            if (key) {
                return SenderKeyRecord.deserialize(key);
            }
            return new SenderKeyRecord();
        },
        storeSenderKey: async (senderKeyName, key) => {
            const keyId = senderKeyName.toString();
            const serialized = JSON.stringify(key.serialize());
            await keys.set({ 'sender-key': { [keyId]: Buffer.from(serialized, 'utf-8') } });
        },
        getOurRegistrationId: () => creds.registrationId,
        getOurIdentity: () => {
            const { signedIdentityKey } = creds;
            return {
                privKey: Buffer.from(signedIdentityKey.private),
                pubKey: Buffer.from(generateSignalPubKey(signedIdentityKey.public))
            };
        }
    };
}
