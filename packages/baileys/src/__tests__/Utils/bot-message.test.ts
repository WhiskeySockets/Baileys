import type { proto } from 'protococktail'
import {
	buildBotInvokeCopy,
	buildDirectBotNode,
	buildInlineBotNode,
	deriveBotMessageSecret,
	getBotPersonaType,
	getInvokedBotJid,
	isBotJid,
	META_AI_BOT_JID,
	META_AI_PERSONA_ID,
	prepareMessageForBot
} from '../../Utils/bot-message'
import { hkdf } from '../../Utils/crypto'
import { normalizeMessageContent } from '../../Utils/messages'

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

describe('deriveBotMessageSecret', () => {
	it('derives a 32-byte HKDF-SHA256 secret with info "Bot Message"', () => {
		const derived = deriveBotMessageSecret(SECRET)
		expect(derived.length).toBe(32)
		expect(Buffer.from(derived)).toEqual(hkdf(SECRET, 32, { info: 'Bot Message' }))
	})

	it('rejects secrets that are not 32 bytes', () => {
		expect(() => deriveBotMessageSecret(new Uint8Array(16))).toThrow(/expected 32/)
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

describe('getInvokedBotJid', () => {
	it('finds a @bot mention in extendedTextMessage, media captions and botInvokeMessage wrappers', () => {
		expect(
			getInvokedBotJid({
				extendedTextMessage: {
					text: '@867051314767696 hi',
					contextInfo: { mentionedJid: ['111111111@lid', `${META_AI_BOT_JID}`] }
				}
			})
		).toBe(META_AI_BOT_JID)

		expect(
			getInvokedBotJid({
				imageMessage: {
					caption: '@867051314767696 describe this',
					contextInfo: { mentionedJid: [META_AI_BOT_JID] }
				}
			})
		).toBe(META_AI_BOT_JID)

		expect(
			getInvokedBotJid({
				botInvokeMessage: {
					message: {
						extendedTextMessage: {
							text: '@Meta AI hi',
							contextInfo: { mentionedJid: [META_AI_BOT_JID] }
						}
					}
				}
			})
		).toBe(META_AI_BOT_JID)
	})

	it('returns undefined when no @bot is mentioned', () => {
		expect(getInvokedBotJid({ conversation: 'hello' })).toBeUndefined()
		expect(
			getInvokedBotJid({
				extendedTextMessage: {
					text: '@alice hi',
					contextInfo: { mentionedJid: ['5511888888888@s.whatsapp.net'] }
				}
			})
		).toBeUndefined()
	})
})

describe('normalizeMessageContent with botInvokeMessage', () => {
	it('unwraps botInvokeMessage to its inner message', () => {
		const inner = { extendedTextMessage: { text: '@Meta AI hello' } }
		expect(normalizeMessageContent({ botInvokeMessage: { message: inner } })).toEqual(inner)
	})
})

describe('buildBotInvokeCopy', () => {
	it('swaps messageSecret for botMessageSecret, strips non-bot quotes and replaces @Meta AI mention token without mutating source', () => {
		const source: proto.IMessage = {
			extendedTextMessage: {
				text: '@867051314767696 explain this',
				contextInfo: {
					mentionedJid: [META_AI_BOT_JID],
					stanzaId: 'PRIVATE_MSG_1',
					participant: '5511888888888@s.whatsapp.net',
					remoteJid: '5511888888888@s.whatsapp.net',
					quotedMessage: { conversation: 'private context' }
				}
			},
			messageContextInfo: {
				messageSecret: SECRET,
				botMetadata: { personaId: META_AI_PERSONA_ID }
			}
		}

		const copy = buildBotInvokeCopy(source, META_AI_BOT_JID)

		// source is untouched
		expect(source.messageContextInfo?.messageSecret).toBe(SECRET)
		expect(source.messageContextInfo?.botMessageSecret).toBeUndefined()
		expect(source.extendedTextMessage?.text).toBe('@867051314767696 explain this')
		expect(source.extendedTextMessage?.contextInfo?.quotedMessage?.conversation).toBe('private context')

		// bot copy has derived botMessageSecret, no raw messageSecret, sanitized quote, and @Meta AI label
		expect(copy.messageContextInfo?.messageSecret).toBeUndefined()
		expect(Buffer.from(copy.messageContextInfo!.botMessageSecret!)).toEqual(Buffer.from(deriveBotMessageSecret(SECRET)))
		expect(copy.messageContextInfo?.botMetadata?.personaId).toBe(META_AI_PERSONA_ID)
		expect(copy.extendedTextMessage?.text).toBe('@Meta AI explain this')
		expect(copy.extendedTextMessage?.contextInfo?.quotedMessage).toBeUndefined()
		expect(copy.extendedTextMessage?.contextInfo?.stanzaId).toBeUndefined()
		expect(copy.extendedTextMessage?.contextInfo?.participant).toBeUndefined()
		expect(copy.extendedTextMessage?.contextInfo?.remoteJid).toBeUndefined()
	})

	it.each(['locationMessage', 'audioMessage', 'pollCreationMessageV3'] as const)(
		'strips a non-bot quote from %s',
		type => {
			const source: proto.IMessage = {
				[type]: {
					contextInfo: {
						mentionedJid: [META_AI_BOT_JID],
						participant: '15551234567@s.whatsapp.net',
						stanzaId: 'QUOTED',
						quotedMessage: { conversation: 'private context' }
					}
				}
			}

			const contextInfo = buildBotInvokeCopy(source, META_AI_BOT_JID)[type]?.contextInfo
			expect(contextInfo?.mentionedJid).toEqual([META_AI_BOT_JID])
			expect(contextInfo?.quotedMessage).toBeUndefined()
			expect(contextInfo?.participant).toBeUndefined()
		}
	)

	it('keeps quoted context when quoting a previous bot reply and sanitizes inside botInvokeMessage', () => {
		const source: proto.IMessage = {
			botInvokeMessage: {
				message: {
					extendedTextMessage: {
						text: '@867051314767696 follow up',
						contextInfo: {
							mentionedJid: [META_AI_BOT_JID],
							stanzaId: 'BOT_REPLY_1',
							participant: META_AI_BOT_JID,
							quotedMessage: { conversation: 'previous bot answer' }
						}
					}
				}
			},
			messageContextInfo: {
				messageSecret: SECRET,
				botMetadata: { personaId: META_AI_PERSONA_ID }
			}
		}

		const copy = buildBotInvokeCopy(source, META_AI_BOT_JID)
		const inner = copy.botInvokeMessage?.message?.extendedTextMessage

		expect(copy.messageContextInfo?.messageSecret).toBeUndefined()
		expect(copy.messageContextInfo?.botMessageSecret?.length).toBe(32)
		expect(inner?.text).toBe('@Meta AI follow up')
		expect(inner?.contextInfo?.quotedMessage?.conversation).toBe('previous bot answer')
		expect(inner?.contextInfo?.stanzaId).toBe('BOT_REPLY_1')
	})
})

describe('buildDirectBotNode and buildInlineBotNode', () => {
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

	it('builds an invoked <bot><to><enc/></to></bot> node for inline mentions', () => {
		const enc = { tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([1, 2]) }
		expect(buildInlineBotNode(`${META_AI_BOT_JID}`, enc)).toEqual({
			tag: 'bot',
			attrs: { agent_engagement_type: 'invoked' },
			content: [{ tag: 'to', attrs: { jid: META_AI_BOT_JID }, content: [enc] }]
		})
	})
})
