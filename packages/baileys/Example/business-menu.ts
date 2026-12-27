import {
	getInteractiveOptions,
	isHostedLidUser,
	isHostedPnUser,
	isLidUser,
	isPnUser,
	jidNormalizedUser,
	normalizeMessageContent,
	proto,
	type AnyMessageContent,
	type InteractiveOption,
	type WAMessage,
	type WASocket
} from '../src'

function selection(option: InteractiveOption): AnyMessageContent {
	const { id, label } = option
	switch (option.type) {
		case 'list':
			return {
				listReply: {
					title: label,
					listType: proto.Message.ListResponseMessage.ListType.SINGLE_SELECT,
					singleSelectReply: { selectedRowId: id }
				}
			}
		case 'buttons':
		case 'quick_reply':
			return {
				type: option.type === 'buttons' ? 'plain' : 'template',
				buttonReply: { id, displayText: label, index: option.index }
			}
		case 'single_select':
			return { nativeFlowResponse: { name: 'single_select', params: { id }, body: label } }
	}
}

/** Call after the customer picks an ID from getInteractiveOptions(menu). */
export function selectMenuOption(sock: Pick<WASocket, 'sendMessage'>, menu: WAMessage, selectedId: string) {
	const jid = menu.key.remoteJid
	const matches = getInteractiveOptions(menu).filter(choice => choice.id === selectedId)
	const [option] = matches
	if (!jid || !menu.key.id || menu.key.fromMe || !option || matches.length !== 1) {
		throw new Error('Expected a unique option ID from an incoming menu')
	}

	return sock.sendMessage(jid, selection(option), { quoted: menu })
}

function directChatIds({ key }: WAMessage) {
	const primary = jidNormalizedUser(key.remoteJid ?? undefined)
	const alternate = jidNormalizedUser(key.remoteJidAlt)
	const isDirect = (jid: string) =>
		!jid.startsWith('@') && (isPnUser(jid) || isLidUser(jid) || isHostedPnUser(jid) || isHostedLidUser(jid))

	if (!isDirect(primary)) return []
	return isDirect(alternate) ? [primary, alternate] : [primary]
}

/** Only verify direct chats. In a group, any participant could quote the selection. */
export function confirmsSelection(sent: WAMessage, incoming: WAMessage, expectedText: string) {
	const chat = directChatIds(sent)
	const reply = normalizeMessageContent(incoming.message)?.extendedTextMessage
	return (
		!incoming.key.fromMe &&
		directChatIds(incoming).some(jid => chat.includes(jid)) &&
		!!sent.key.id &&
		reply?.contextInfo?.stanzaId === sent.key.id &&
		reply.text === expectedText
	)
}
