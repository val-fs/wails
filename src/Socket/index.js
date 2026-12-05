import * as Defaults from '../Defaults/index.js';
import * as communities from './communities.js';
import { makeInteropSocket } from './interop.js';
import { makePrivacySocket } from './privacy.js';
import { makeRegistrationSocket } from './registration.js';
import { makeManagedAccountSocket } from './managed-account.js';
import { makeGraphQLSocket } from './graphql.js';

const makeWASocket = config => {
	const userExplicitSyncFlag = typeof config?.syncFullHistory === 'boolean';
	const initialFullSyncDone = !!config?.auth?.creds?.initialFullSyncDone;
	const effectiveSyncFullHistory = userExplicitSyncFlag ? config.syncFullHistory : !initialFullSyncDone;
	const newConfig = {
		...Defaults.DEFAULT_CONNECTION_CONFIG,
		...config,
		syncFullHistory: effectiveSyncFullHistory
	};
	const baseSock = communities.makeCommunitiesSocket(newConfig);
	const interopSock = makeInteropSocket(baseSock);
	const privacySock = makePrivacySocket(interopSock);
	const registrationSock = makeRegistrationSocket(privacySock);
	const managedSock = makeManagedAccountSocket(registrationSock);
	return makeGraphQLSocket(managedSock);
};
export default makeWASocket;
