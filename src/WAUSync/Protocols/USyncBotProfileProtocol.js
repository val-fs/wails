import * as WABinary from '../../WABinary/index.js';
export { USyncBotProfileProtocol };

class USyncBotProfileProtocol {
	constructor() {
		this.name = 'bot';
	}
	getQueryElement() {
		return {
			tag: 'bot',
			attrs: {},
			content: [{ tag: 'profile', attrs: { v: '1' } }]
		};
	}
	getUserElement(user) {
		return {
			tag: 'bot',
			attrs: {},
			content: [{ tag: 'profile', attrs: { persona_id: user.personaId } }]
		};
	}
	parser(node) {
		const botNode = WABinary.getBinaryNodeChild(node, 'bot');
		const profile = WABinary.getBinaryNodeChild(botNode, 'profile');
		const commandsNode = WABinary.getBinaryNodeChild(profile, 'commands');
		const promptsNode = WABinary.getBinaryNodeChild(profile, 'prompts');
		const commands = [];
		const prompts = [];
		for (const command of WABinary.getBinaryNodeChildren(commandsNode, 'command')) {
			commands.push({
				name: WABinary.getBinaryNodeChildString(command, 'name'),
				description: WABinary.getBinaryNodeChildString(command, 'description')
			});
		}
		for (const prompt of WABinary.getBinaryNodeChildren(promptsNode, 'prompt')) {
			prompts.push(
				`${WABinary.getBinaryNodeChildString(prompt, 'emoji')} ${WABinary.getBinaryNodeChildString(prompt, 'text')}`
			);
		}
		return {
			isDefault: !!WABinary.getBinaryNodeChild(profile, 'default'),
			jid: node.attrs.jid,
			name: WABinary.getBinaryNodeChildString(profile, 'name'),
			attributes: WABinary.getBinaryNodeChildString(profile, 'attributes'),
			description: WABinary.getBinaryNodeChildString(profile, 'description'),
			category: WABinary.getBinaryNodeChildString(profile, 'category'),
			personaId: profile.attrs['persona_id'],
			commandsDescription: WABinary.getBinaryNodeChildString(commandsNode, 'description'),
			commands,
			prompts
		};
	}
}
