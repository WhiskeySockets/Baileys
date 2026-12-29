import {
	type BinaryNode,
	getBinaryNodeChild,
	isHostedLidUser,
	isHostedPnUser,
	isJidMetaAI,
	isLidUser,
	isPnUser,
	jidNormalizedUser
} from '../WABinary'
import { isBotJid } from './bot-message'

/**
 * The chat a message belongs to. A bot's reply in another chat names that chat, and our own devices' copies of what
 * we sent name the recipient.
 *
 * @param stanza - the message stanza
 * @param isFromMe - whether one of our own devices sent it
 * @returns the JID of the chat, or `undefined` if the stanza names no sender
 */
export function getMessageChat(stanza: BinaryNode, isFromMe: boolean) {
	const { from, recipient } = stanza.attrs
	const isMetaAI = isJidMetaAI(from)
	if (isMetaAI || (isBotJid(from) && getBinaryNodeChild(stanza, 'bot'))) {
		// Inline bot reply in a 1:1 chat (WAWebHandleMsgParser)
		const metaAttrs = getBinaryNodeChild(stanza, 'meta')?.attrs
		const targetChatJid = metaAttrs?.target_chat_jid_lid || metaAttrs?.target_chat_jid
		if (targetChatJid) return jidNormalizedUser(targetChatJid)
	}

	// A stanza from someone else can name a bot as recipient (Meta AI trigger
	// messages); our own devices' copies of what we sent a bot belong to the bot's chat.
	const isUser = isPnUser(from) || isLidUser(from) || isHostedLidUser(from) || isHostedPnUser(from)
	return isUser && recipient && (isFromMe || !isJidMetaAI(recipient)) ? recipient : from
}
