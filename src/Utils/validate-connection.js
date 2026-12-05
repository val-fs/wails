import Boom from '@hapi/boom';
import { md5 } from 'whatsapp-rust-bridge';
import * as WAProto from '../../WAProto/index.js';
import * as Defaults from '../Defaults/index.js';
import * as WABinary from '../WABinary/index.js';
import * as crypto from './crypto.js';
import * as generics from './generics.js';
import * as signal from './signal.js';
export { encodeSignedDeviceIdentity, configureSuccessfulPairing, generateRegistrationNode, generateLoginNode };

const MOBILE_PLATFORMS = new Set(['Android', 'iOS']);
const getUserAgent = config => {
	const os = config.browser[0];
	let platform, device, osVersion;
	if (os === 'Android') {
		if (config.accountUseWhatsApp === 'BUSINESS') {

			platform = WAProto.proto.ClientPayload.UserAgent.Platform.MACOS;
			device = 'Desktop';
			osVersion = '0.1';
		} else {
			platform = WAProto.proto.ClientPayload.UserAgent.Platform.ANDROID;
			device = 'Android';
			osVersion = config.browser[2] || '15.0.0';
		}
	} else if (os === 'iOS') {
		platform = WAProto.proto.ClientPayload.UserAgent.Platform.IOS;
		device = 'iPhone';
		osVersion = config.browser[2] || '18.0';
	} else if (config.syncFullHistory && os === 'Mac OS' && config.browser[1] === 'Desktop') {

		platform = WAProto.proto.ClientPayload.UserAgent.Platform.MACOS;
		device = 'Desktop';
		osVersion = '0.1';
	} else {
		platform = WAProto.proto.ClientPayload.UserAgent.Platform.WEB;
		device = 'Desktop';
		osVersion = '0.1';
	}
	return {
		appVersion: {
			primary: config.version[0],
			secondary: config.version[1],
			tertiary: config.version[2]
		},
		platform,

		releaseChannel: WAProto.proto.ClientPayload.UserAgent.ReleaseChannel.RELEASE,
		osVersion,
		device,
		osBuildNumber: '0.1',
		localeLanguageIso6391: 'en',
		mnc: '000',
		mcc: '000',
		localeCountryIso31661Alpha2: config.countryCode
	};
};
const PLATFORM_MAP = {
	'Mac OS': WAProto.proto.ClientPayload.WebInfo.WebSubPlatform.DARWIN,
	Windows: WAProto.proto.ClientPayload.WebInfo.WebSubPlatform.WIN_HYBRID,
	Android: WAProto.proto.ClientPayload.WebInfo.WebSubPlatform.WEB_BROWSER,
	iOS: WAProto.proto.ClientPayload.WebInfo.WebSubPlatform.WEB_BROWSER
};
const getWebInfo = config => {
	let webSubPlatform = WAProto.proto.ClientPayload.WebInfo.WebSubPlatform.WEB_BROWSER;
	if (config.syncFullHistory && PLATFORM_MAP[config.browser[0]] && config.browser[1] === 'Desktop') {
		webSubPlatform = PLATFORM_MAP[config.browser[0]];
	}
	return { webSubPlatform };
};
const getClientPayload = config => {
	const payload = {
		connectType: WAProto.proto.ClientPayload.ConnectType.WIFI_UNKNOWN,
		connectReason: WAProto.proto.ClientPayload.ConnectReason.USER_ACTIVATED,
		userAgent: getUserAgent(config)
	};
	const isBusinessAndroid = config.browser[0] === 'Android' && config.accountUseWhatsApp === 'BUSINESS';
	if (!MOBILE_PLATFORMS.has(config.browser[0]) || isBusinessAndroid) {
		payload.webInfo = getWebInfo(config);
	}
	return payload;
};
const generateLoginNode = (userJid, config, creds) => {
	const { user, device } = WABinary.jidDecode(userJid);

	const effectiveDevice = config.masqueradeAsPrimary ? 0 : device;
	const isBusinessAndroid = config.browser[0] === 'Android' && config.accountUseWhatsApp === 'BUSINESS';
	const passive = isBusinessAndroid && typeof config.businessLoginPassive === 'boolean'
		? config.businessLoginPassive
		: !config.masqueradeAsPrimary;
	const payload = {
		...getClientPayload(config),
		passive,
		pull: !config.masqueradeAsPrimary,
		username: +user,
		device: effectiveDevice,
		lidDbMigrated: false
	};

	if (creds?.interopData?.accountId) {
		payload.interopData = {
			accountId: creds.interopData.accountId,
			token: creds.interopData.token,
			enableReadReceipts: creds.interopData.enableReadReceipts ?? true
		};
	}
	return WAProto.proto.ClientPayload.fromObject(payload);
};

const getPlatformType = (platform, config) => {
	if (config.browser[0] === 'Android') {
		return WAProto.proto.DeviceProps.PlatformType.ANDROID_PHONE;
	}
	const platformType = platform.toUpperCase();
	return WAProto.proto.DeviceProps.PlatformType[platformType] || WAProto.proto.DeviceProps.PlatformType.CHROME;
};
const generateRegistrationNode = ({ registrationId, signedPreKey, signedIdentityKey }, config) => {

	const appVersionBuf = Buffer.from(md5(Buffer.from(config.version.join('.'))));
	const companion = {
		os: config.browser[0],
		platformType: getPlatformType(config.browser[1], config),
		requireFullSync: config.syncFullHistory,
		historySyncConfig: {
			fullSyncDaysLimit: 30,
			fullSyncSizeMbLimit: undefined,
			storageQuotaMb: 10240,
			inlineInitialPayloadInE2EeMsg: true,
			recentSyncDaysLimit: undefined,

			supportCallLogHistory: config.browser[0] === 'Windows',
			supportBotUserAgentChatHistory: true,
			supportCagReactionsAndPolls: true,
			supportBizHostedMsg: true,
			supportRecentSyncChunkMessageCountTuning: true,
			supportHostedGroupMsg: true,
			supportFbidBotChatHistory: true,
			supportAddOnHistorySyncMigration: undefined,
			supportMessageAssociation: true,
			supportGroupHistory: true,
			onDemandReady: undefined,
			supportGuestChat: true,
			completeOnDemandReady: undefined,
			thumbnailSyncDaysLimit: undefined,
			initialSyncMaxMessagesPerChat: undefined,
			supportManusHistory: true,
			supportHatchHistory: true,
			supportedBotChannelFbids: undefined,
			supportInlineContacts: true,
			supportNewsletter: true,
			supportOmittedConversationIndex: true,
			supportUniversalReachChat: true
		},
		version: {
			primary: 10,
			secondary: 15,
			tertiary: 7
		}
	};
	const companionProto = WAProto.proto.DeviceProps.encode(companion).finish();
	const registerPayload = {
		...getClientPayload(config),
		passive: false,
		pull: false,
		devicePairingData: {
			buildHash: appVersionBuf,
			deviceProps: companionProto,
			eRegid: generics.encodeBigEndian(registrationId),
			eKeytype: Defaults.KEY_BUNDLE_TYPE,
			eIdent: signedIdentityKey.public,
			eSkeyId: generics.encodeBigEndian(signedPreKey.keyId, 3),
			eSkeyVal: signedPreKey.keyPair.public,
			eSkeySig: signedPreKey.signature
		}
	};
	return WAProto.proto.ClientPayload.fromObject(registerPayload);
};

const configureSuccessfulPairing = (stanza, { advSecretKey, signedIdentityKey, signalIdentities }) => {
	const msgId = stanza.attrs.id;
	const pairSuccessNode = WABinary.getBinaryNodeChild(stanza, 'pair-success');
	const deviceIdentityNode = WABinary.getBinaryNodeChild(pairSuccessNode, 'device-identity');
	const platformNode = WABinary.getBinaryNodeChild(pairSuccessNode, 'platform');
	const deviceNode = WABinary.getBinaryNodeChild(pairSuccessNode, 'device');
	const businessNode = WABinary.getBinaryNodeChild(pairSuccessNode, 'biz');
	if (!deviceIdentityNode || !deviceNode) {
		throw new Boom.Boom('Missing device-identity or device in pair success node', { data: stanza });
	}
	const bizName = businessNode?.attrs.name;
	const jid = deviceNode.attrs.jid;
	const lid = deviceNode.attrs.lid;
	const { details, hmac, accountType } = WAProto.proto.ADVSignedDeviceIdentityHMAC.decode(deviceIdentityNode.content);
	let hmacPrefix = Buffer.from([]);
	if (accountType !== undefined && accountType === WAProto.proto.ADVEncryptionType.HOSTED) {
		hmacPrefix = Defaults.WA_ADV_HOSTED_ACCOUNT_SIG_PREFIX;
	}
	const advSign = crypto.hmacSign(Buffer.concat([hmacPrefix, details]), Buffer.from(advSecretKey, 'base64'));
	if (Buffer.compare(hmac, advSign) !== 0) {
		throw new Boom.Boom('Invalid account signature');
	}
	const account = WAProto.proto.ADVSignedDeviceIdentity.decode(details);
	const { accountSignatureKey, accountSignature, details: deviceDetails } = account;
	const deviceIdentity = WAProto.proto.ADVDeviceIdentity.decode(deviceDetails);
	const accountSignaturePrefix =
		deviceIdentity.deviceType === WAProto.proto.ADVEncryptionType.HOSTED
			? Defaults.WA_ADV_HOSTED_ACCOUNT_SIG_PREFIX
			: Defaults.WA_ADV_ACCOUNT_SIG_PREFIX;
	const accountMsg = Buffer.concat([accountSignaturePrefix, deviceDetails, signedIdentityKey.public]);
	if (!crypto.Curve.verify(accountSignatureKey, accountMsg, accountSignature)) {
		throw new Boom.Boom('Failed to verify account signature');
	}
	const deviceMsg = Buffer.concat([
		Defaults.WA_ADV_DEVICE_SIG_PREFIX,
		deviceDetails,
		signedIdentityKey.public,
		accountSignatureKey
	]);
	account.deviceSignature = crypto.Curve.sign(signedIdentityKey.private, deviceMsg);
	const identity = signal.createSignalIdentity(lid, accountSignatureKey);
	const accountEnc = (0, encodeSignedDeviceIdentity)(account, false);
	const reply = {
		tag: 'iq',
		attrs: {
			to: WABinary.S_WHATSAPP_NET,
			type: 'result',
			id: msgId
		},
		content: [
			{
				tag: 'pair-device-sign',
				attrs: {},
				content: [
					{
						tag: 'device-identity',
						attrs: { 'key-index': deviceIdentity.keyIndex.toString() },
						content: accountEnc
					}
				]
			}
		]
	};
	const authUpdate = {
		account,
		me: { id: jid, name: bizName, lid },
		signalIdentities: [...(signalIdentities || []), identity],
		platform: platformNode?.attrs.name
	};
	return {
		creds: authUpdate,
		reply
	};
};

const encodeSignedDeviceIdentity = (account, includeSignatureKey) => {
	account = { ...account };

	if (!includeSignatureKey || !account.accountSignatureKey?.length) {
		account.accountSignatureKey = null;
	}
	return WAProto.proto.ADVSignedDeviceIdentity.encode(account).finish();
};
