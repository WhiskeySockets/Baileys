import type { proto } from 'protococktail'
import {
	buildDirectBotNode,
	getBotPersonaType,
	isBotJid,
	META_AI_BOT_JID,
	META_AI_PERSONA_ID,
	prepareMessageForBot
} from '../../Utils/bot-message'

const MUSE_JID = '1807055946647697@bot'
const SECRET = Uint8Array.from({ length: 32 }, (_, i) => i)

describe('isBotJid', () => {
	it('recognizes @bot JIDs and legacy PN bot numbers', () => {
		expect(isBotJid(META_AI_BOT_JID)).toBe(true)
		expect(isBotJid(MUSE_JID)).toBe(true)
		expect(isBotJid('13135550002@c.us')).toBe(true)
		expect(isBotJid('13135550002@s.whatsapp.net')).toBe(true)
		expect(isBotJid('13165550012@s.whatsapp.net')).toBe(true)
		expect(isBotJid('5511999999999@s.whatsapp.net')).toBe(false)
		expect(isBotJid('111111111111111@lid')).toBe(false)
		expect(isBotJid(undefined)).toBe(false)
	})
})

describe('prepareMessageForBot', () => {
	it('adds a 32-byte messageSecret and default Meta AI persona when absent', () => {
		const msg: proto.IMessage = { conversation: 'hi' }
		prepareMessageForBot(msg, META_AI_BOT_JID)

		expect(msg.messageContextInfo?.messageSecret).toBeInstanceOf(Uint8Array)
		expect(msg.messageContextInfo?.messageSecret?.length).toBe(32)
		expect(msg.messageContextInfo?.botMetadata?.personaId).toBe(META_AI_PERSONA_ID)
	})

	it('uses the Muse persona for the Muse bot JID', () => {
		const msg: proto.IMessage = { conversation: 'hi' }
		prepareMessageForBot(msg, MUSE_JID)

		expect(msg.messageContextInfo?.botMetadata?.personaId).toBe('1807055946647697$1')
	})

	it('fills personaId when botMetadata exists without one and preserves existing fields', () => {
		const msg: proto.IMessage = {
			conversation: 'hi',
			messageContextInfo: {
				messageSecret: SECRET,
				botMetadata: { invokerJid: '15550009999@lid' }
			}
		}
		prepareMessageForBot(msg, META_AI_BOT_JID)

		expect(msg.messageContextInfo?.messageSecret).toBe(SECRET)
		expect(msg.messageContextInfo?.botMetadata?.personaId).toBe(META_AI_PERSONA_ID)
		expect(msg.messageContextInfo?.botMetadata?.invokerJid).toBe('15550009999@lid')
	})

	it('preserves an explicit personaId', () => {
		const msg: proto.IMessage = {
			conversation: 'hi',
			messageContextInfo: {
				messageSecret: SECRET,
				botMetadata: { personaId: 'custom-persona' }
			}
		}
		prepareMessageForBot(msg, META_AI_BOT_JID)

		expect(msg.messageContextInfo?.messageSecret).toBe(SECRET)
		expect(msg.messageContextInfo?.botMetadata?.personaId).toBe('custom-persona')
	})
})

describe('buildDirectBotNode', () => {
	it('sets persona_type and direct_chat engagement for Meta AI and UGC bots', () => {
		expect(buildDirectBotNode(META_AI_BOT_JID)).toEqual({
			tag: 'bot',
			attrs: { persona_type: 'default', agent_engagement_type: 'direct_chat' }
		})
		expect(buildDirectBotNode('999999999999999@bot')).toEqual({
			tag: 'bot',
			attrs: { persona_type: 'ugc', agent_engagement_type: 'direct_chat' }
		})
	})

	it('omits persona_type for Hatch/Muse and sidechat bots', () => {
		expect(getBotPersonaType(MUSE_JID)).toBeUndefined()
		expect(buildDirectBotNode(MUSE_JID)).toEqual({
			tag: 'bot',
			attrs: { agent_engagement_type: 'direct_chat' }
		})
	})
})
