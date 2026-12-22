import { randomBytes } from 'crypto'
import { proto } from 'protococktail'
import {
	type BinaryNode,
	isJidBot,
	isJidMetaAI,
	isPnUser,
	jidDecode,
	jidNormalizedUser
} from '../WABinary'

export const META_AI_BOT_JID = '867051314767696@bot'
export const META_AI_PERSONA_ID = '867051314767696$760019659443059'
const BUSINESS_ASSISTANT_BOT_JID = '718584497008509@bot'
const MUSE_JID = '1807055946647697@bot'
const MUSE_PERSONA_ID = '1807055946647697$1'
const MAIBA_AI_HUB_BOT_JID = '1807055946647698@bot'
const SIDECHAT_BOT_JIDS = new Set(['2942131436135992@bot', '867051314767696555@bot'])
const PN_BOT_USER_REGEXP = /^1313555\d{4}$|^131655500\d{2}$/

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
