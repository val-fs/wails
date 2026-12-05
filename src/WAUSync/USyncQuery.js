import * as WABinary from '../WABinary/index.js';
import * as usyncbotprofileprotocol from './Protocols/USyncBotProfileProtocol.js';
import * as usynclidprotocol from './Protocols/USyncLIDProtocol.js';
import * as usyncbusinessprotocol from './Protocols/USyncBusinessProtocol.js';
import * as usyncfeatureprotocol from './Protocols/USyncFeatureProtocol.js';
import * as usyncpictureprotocol from './Protocols/USyncPictureProtocol.js';
import * as usynctextstatusprotocol from './Protocols/USyncTextStatusProtocol.js';
import * as usyncsidelistprotocol from './Protocols/USyncSidelistProtocol.js';
import * as Protocols from './Protocols/index.js';
export { USyncQuery };

class USyncQuery {
	constructor() {
		this.protocols = [];
		this.users = [];
		this.context = 'interactive';
		this.mode = 'query';
	}
	withMode(mode) {
		this.mode = mode;
		return this;
	}
	withContext(context) {
		this.context = context;
		return this;
	}
	withUser(user) {
		this.users.push(user);
		return this;
	}
	parseUSyncQueryResult(result) {
		if (!result || result.attrs.type !== 'result') {
			return;
		}
		const protocolMap = Object.fromEntries(
			this.protocols.map(protocol => {
				return [protocol.name, protocol.parser];
			})
		);
		const queryResult = {
			errors: {},
			refresh: {},
			list: [],
			sideList: []
		};
		const usyncNode = WABinary.getBinaryNodeChild(result, 'usync');

		const resultNode = usyncNode ? WABinary.getBinaryNodeChild(usyncNode, 'result') : undefined;
		if (resultNode) {
			for (const protocol of this.protocols) {
				const protocolNode = WABinary.getBinaryNodeChild(resultNode, protocol.name);
				if (!protocolNode) continue;
				const errorNode = WABinary.getBinaryNodeChild(protocolNode, 'error');
				if (errorNode) {
					queryResult.errors[protocol.name] = {
						errorCode: errorNode.attrs.code ? +errorNode.attrs.code : undefined,
						errorText: errorNode.attrs.text,
						errorBackoff: errorNode.attrs.backoff ? +errorNode.attrs.backoff : undefined
					};
				} else if (protocolNode.attrs.refresh !== undefined) {
					queryResult.refresh[protocol.name] = +protocolNode.attrs.refresh;
				}
			}
		}
		const parseUserNodes = nodes => {
			return nodes.reduce((acc, node) => {
				const id = node?.attrs.jid;
				if (id) {

					const userErrorCode = node?.attrs?.error ? parseInt(node.attrs.error, 10) : 0;
					const isBlockedByAttr = userErrorCode === 401 || userErrorCode === 403 || userErrorCode === 405;

					const data = Array.isArray(node?.content)
						? Object.fromEntries(
								node.content
									.map(content => {
										const protocol = content.tag;

										if (protocol === 'privacy') {
											const tokenNode = WABinary.getBinaryNodeChild(content, 'token');
											const modeTsNode = WABinary.getBinaryNodeChild(content, 'mode_ts');

											const tokenVal = tokenNode?.content || content.attrs?.token;
											const modeTsVal =
												modeTsNode?.content?.toString?.() || modeTsNode?.attrs?.value || content.attrs?.mode_ts || null;
											if (tokenVal) {
												return [
													'privacy',
													{
														token:
															Buffer.isBuffer(tokenVal) || tokenVal instanceof Uint8Array
																? Buffer.from(tokenVal)
																: tokenVal,
														modeTs: modeTsVal
													}
												];
											}
											return ['privacy', null];
										}

										const parser = protocolMap[protocol];
										if (parser) {
											try {
												return [protocol, parser(content)];
											} catch (err) {

												const errCode = err?.data ?? err?.output?.payload?.data;
												if (errCode === 401 || errCode === 403 || errCode === 405) {
													return ['isBlockedByContact', true];
												}
												throw err;
											}
										} else {
											return [protocol, null];
										}
									})
									.filter(([, b]) => b !== null)
							)
						: {};

					if (isBlockedByAttr) {
						data.isBlockedByContact = true;
					}

					if ('disappearing_mode' in data) {
						data.disappearingMode = data.disappearing_mode;
						delete data.disappearing_mode;
					}

					acc.push({ ...data, id });
				}
				return acc;
			}, []);
		};
		const listNode = usyncNode ? WABinary.getBinaryNodeChild(usyncNode, 'list') : undefined;
		if (listNode?.content && Array.isArray(listNode.content)) {
			queryResult.list = parseUserNodes(listNode.content);
		}
		const sideListNode = usyncNode ? WABinary.getBinaryNodeChild(usyncNode, 'side_list') : undefined;
		if (sideListNode?.content && Array.isArray(sideListNode.content)) {
			queryResult.sideList = parseUserNodes(sideListNode.content);
		}
		return queryResult;
	}
	withDeviceProtocol() {
		this.protocols.push(new Protocols.USyncDeviceProtocol());
		return this;
	}
	withContactProtocol() {
		this.protocols.push(new Protocols.USyncContactProtocol());
		return this;
	}
	withStatusProtocol() {
		this.protocols.push(new Protocols.USyncStatusProtocol());
		return this;
	}
	withDisappearingModeProtocol() {
		this.protocols.push(new Protocols.USyncDisappearingModeProtocol());
		return this;
	}
	withBotProfileProtocol() {
		this.protocols.push(new usyncbotprofileprotocol.USyncBotProfileProtocol());
		return this;
	}
	withLIDProtocol() {
		this.protocols.push(new usynclidprotocol.USyncLIDProtocol());
		return this;
	}
	withUsernameProtocol() {
		this.protocols.push(new Protocols.USyncUsernameProtocol());
		return this;
	}
	withBusinessProtocol(profileVersion) {
		this.protocols.push(new usyncbusinessprotocol.USyncBusinessProtocol(profileVersion));
		return this;
	}
	withPictureProtocol(type) {
		this.protocols.push(new usyncpictureprotocol.USyncPictureProtocol(type));
		return this;
	}
	withTextStatusProtocol() {
		this.protocols.push(new usynctextstatusprotocol.USyncTextStatusProtocol());
		return this;
	}
	withSidelistProtocol(useLidAddressing) {
		this.protocols.push(new usyncsidelistprotocol.USyncSidelistProtocol(useLidAddressing));
		return this;
	}
	withFeatureProtocol(features) {
		this.protocols.push(new usyncfeatureprotocol.USyncFeatureProtocol(features));
		return this;
	}
}
