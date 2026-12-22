import { hkdfSync, randomBytes } from 'crypto'
import { proto } from 'protococktail'
import {
	type BinaryNode,
	isJidBot,
	isJidMetaAI,
	isPnUser,
	jidDecode,
	jidNormalizedUser,
	META_AI_BOT_JID
} from '../WABinary'
import { getContentType, normalizeMessageContent } from './messages'

export { META_AI_BOT_JID }
export const META_AI_PERSONA_ID = '867051314767696$760019659443059'
const META_AI_BOT_USER = jidDecode(META_AI_BOT_JID)!.user
const BUSINESS_ASSISTANT_BOT_JID = '718584497008509@bot'
const MUSE_JID = '1807055946647697@bot'
const MUSE_PERSONA_ID = '1807055946647697$1'
const MAIBA_AI_HUB_BOT_JID = '1807055946647698@bot'
const SIDECHAT_BOT_JIDS = new Set(['2942131436135992@bot', '867051314767696555@bot'])
const PN_BOT_USER_REGEXP = /^1313555\d{4}$|^131655500\d{2}$/
const BOT_MESSAGE_HKDF_INFO = Buffer.from('Bot Message')
const ZERO_SALT_32 = Buffer.alloc(32)

/**
 * Whether a JID belongs to a native `@bot` or legacy phone-number bot
 * (`WAWebBotUtils` / `Wid.isBot`). Matches `@bot`, `@c.us` and `@s.whatsapp.net`.
 */
export const isBotJid = (jid: string | undefined): boolean => {
	if (!jid) return false
	if (isJidMetaAI(jid) || isJidBot(jid)) return true
	if (isPnUser(jid)) {
		const user = jidDecode(jid)?.user
		return !!user && PN_BOT_USER_REGEXP.test(user)
	}

	return false
}

/**
 * Derives `botMessageSecret` from a 32-byte `messageSecret` using HKDF-SHA256
 * with info `"Bot Message"` (`WAWebBotMessageSecret.genBotMsgSecretFromMsgSecret`).
 */
export const deriveBotMessageSecret = (messageSecret: Uint8Array): Uint8Array => {
	if (messageSecret.length !== 32) {
		throw new Error(`invalid messageSecret size: expected 32, got ${messageSecret.length}`)
	}

	return new Uint8Array(hkdfSync('sha256', messageSecret, ZERO_SALT_32, BOT_MESSAGE_HKDF_INFO, 32))
}

/**
 * Give a message for a native bot what the bot's reply depends on: a 32-byte
 * messageSecret, which the reply is encrypted with, and the bot's default persona
 * when none is set. Mutates the message, so the copy the app stores (and later
 * returns from getMessage) keeps the secret.
 */
export const prepareMessageForBot = (message: proto.IMessage, botJid: string) => {
	const context = (message.messageContextInfo ||= {})
	if (!context.messageSecret?.length) {
		context.messageSecret = randomBytes(32)
	}

	const botMetadata = (context.botMetadata ||= {})
	if (!botMetadata.personaId) {
		botMetadata.personaId = jidNormalizedUser(botJid) === MUSE_JID ? MUSE_PERSONA_ID : META_AI_PERSONA_ID
	}
}

/**
 * Finds the first `@bot` JID mentioned in a message's `contextInfo.mentionedJid`
 * (`WAWebSendTextMsgChatAction.getInvokedBotWid`). Works through futureproof
 * wrappers including `botInvokeMessage`, `ephemeralMessage`, and `documentWithCaptionMessage`.
 */
export const getInvokedBotJid = (message: proto.IMessage | null | undefined): string | undefined => {
	const content = normalizeMessageContent(message)
	if (!content) return undefined

	const contentType = getContentType(content)
	if (!contentType) return undefined

	const inner = content[contentType]
	if (!inner || typeof inner !== 'object' || !('contextInfo' in inner)) {
		return undefined
	}

	const mentionedJid = inner.contextInfo?.mentionedJid
	if (!Array.isArray(mentionedJid)) {
		return undefined
	}

	const botJid = mentionedJid.find(jid => isJidMetaAI(jid))
	return botJid ? jidNormalizedUser(botJid) : undefined
}

const stripNonBotQuotedContext = (contextInfo: proto.IContextInfo | null | undefined) => {
	if (!contextInfo?.quotedMessage) return
	if (contextInfo.participant && isBotJid(contextInfo.participant)) return
	delete contextInfo.quotedMessage
	delete contextInfo.stanzaId
	delete contextInfo.remoteJid
	delete contextInfo.participant
}

const replaceMetaAiMentionText = (text: string): string =>
	text.replace(new RegExp(`@${META_AI_BOT_USER}(?!\\d)`, 'g'), '@Meta AI')

const sanitizeBotCopyLayer = (layer: proto.IMessage, replaceMetaAi: boolean) => {
	// Every content type that can quote must drop the quote, or a chat message the bot was not sent leaks to it
	for (const content of Object.values(layer) as ({ contextInfo?: proto.IContextInfo | null } | null | undefined)[]) {
		if (content && typeof content === 'object') {
			stripNonBotQuotedContext(content.contextInfo)
		}
	}

	if (!replaceMetaAi) {
		return
	}

	if (typeof layer.extendedTextMessage?.text === 'string') {
		layer.extendedTextMessage.text = replaceMetaAiMentionText(layer.extendedTextMessage.text)
	}

	for (const key of ['imageMessage', 'videoMessage', 'documentMessage'] as const) {
		const media = layer[key]
		if (typeof media?.caption === 'string') {
			media.caption = replaceMetaAiMentionText(media.caption)
		}
	}
}

/**
 * Builds the sanitized protobuf copy sent to an invoked `@bot` inside `<bot><to>`
 * (`WAWebE2EProtoGenerator.updateBotInvokeMsgProtoCopyForCapi` and `updateBotProtobuf`,
 * `WAWebBotReplaceMentionWidsWithPushnames`):
 * - clones without mutating the chat's message
 * - strips raw `messageSecret` and attaches derived `botMessageSecret`
 * - removes quoted context from non-bot messages so private chat messages are not leaked
 * - replaces `@<metaAiFbid>` with `@Meta AI` in text/caption
 * - strips `protocolMessage.key.remoteJid` / `participant` if present
 */
export const buildBotInvokeCopy = (message: proto.IMessage, botJid: string): proto.IMessage => {
	const clone = proto.Message.toObject(proto.Message.decode(proto.Message.encode(message).finish())) as proto.IMessage
	const messageSecret = clone.messageContextInfo?.messageSecret

	const context = (clone.messageContextInfo ||= {})
	delete context.messageSecret
	if (messageSecret?.length === 32) {
		context.botMessageSecret = deriveBotMessageSecret(messageSecret)
	}

	const replaceMetaAi = jidNormalizedUser(botJid) === META_AI_BOT_JID
	sanitizeBotCopyLayer(clone, replaceMetaAi)
	const inner = normalizeMessageContent(clone)
	if (inner && inner !== clone) {
		sanitizeBotCopyLayer(inner, replaceMetaAi)
	}

	if (clone.protocolMessage?.key) {
		delete clone.protocolMessage.key.remoteJid
		delete clone.protocolMessage.key.participant
	}

	return clone
}

/**
 * `persona_type` attribute for direct `@bot` sends (WAWebSimpleSignalPNToFBIDMigration.getFbidBotPersonaType).
 * Hatch/Muse and sidechat bots omit `persona_type`.
 */
export const getBotPersonaType = (botJid: string): 'default' | '1p' | 'ugc' | undefined => {
	if (!isJidMetaAI(botJid)) return undefined
	const normalized = jidNormalizedUser(botJid)
	if (normalized === MUSE_JID || SIDECHAT_BOT_JIDS.has(normalized)) {
		return undefined
	}

	if (normalized === META_AI_BOT_JID || normalized === BUSINESS_ASSISTANT_BOT_JID) {
		return 'default'
	}

	if (normalized === MAIBA_AI_HUB_BOT_JID) {
		return '1p'
	}

	return 'ugc'
}

/**
 * `<bot>` stanza child for a direct 1:1 message to a `@bot`
 * (WAWebSendMsgCreateFanoutStanza + WAWebSendMsgBotStanza.genBotStanzaNode).
 */
export const buildDirectBotNode = (botJid: string): BinaryNode => {
	const personaType = getBotPersonaType(botJid)
	return {
		tag: 'bot',
		attrs: {
			...(personaType ? { persona_type: personaType } : {}),
			agent_engagement_type: 'direct_chat'
		}
	}
}

/**
 * `<bot>` stanza child carrying the encrypted payload for an inline `@bot` invocation
 * in a 1:1 chat or group (`WAWebSendMsgBotStanza.genBotFanoutNode`, `WAWebSendGroupSkmsgJob.createBotFanoutNode`).
 */
export const buildInlineBotNode = (botJid: string, encNode: BinaryNode): BinaryNode => ({
	tag: 'bot',
	attrs: {
		agent_engagement_type: 'invoked'
	},
	content: [
		{
			tag: 'to',
			attrs: { jid: jidNormalizedUser(botJid) },
			content: [encNode]
		}
	]
})
