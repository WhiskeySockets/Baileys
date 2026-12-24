import { jest } from '@jest/globals'
import { proto } from 'protococktail'
import type { WAMessage } from '../../Types'
import type { ILogger } from '../../Utils/logger'
import { generateWAMessageContent, generateWAMessageFromContent } from '../../Utils/messages'

const me = '100000000001:3@s.whatsapp.net'
const contactPn = '100000000002@s.whatsapp.net'
const contactLid = '200000000002@lid'
const group = '120363000000000000@g.us'

const quote = (key: WAMessage['key']): WAMessage => ({
	key: { id: 'QUOTED_ID', ...key },
	message: { imageMessage: { caption: 'photo', contextInfo: { stanzaId: 'OLDER' } } }
})

const reply = (jid: string, quoted: WAMessage) =>
	generateWAMessageFromContent(jid, { extendedTextMessage: { text: 'reply' } }, { userJid: me, quoted }).message
		?.extendedTextMessage?.contextInfo

describe('generateWAMessageFromContent quoted context', () => {
	it('leaves out remoteJid when the quoted key names the same 1:1 chat with a device suffix', () => {
		const contextInfo = reply(contactPn, quote({ remoteJid: '100000000002:0@s.whatsapp.net', fromMe: false }))

		expect(contextInfo?.remoteJid).toBeUndefined()
		expect(contextInfo?.participant).toBe(contactPn)
		expect(contextInfo?.stanzaId).toBe('QUOTED_ID')
		expect(contextInfo?.quotedMessage?.imageMessage?.caption).toBe('photo')
	})

	it('leaves out remoteJid when the quoted LID key is the PN chat it is sent to', () => {
		const contextInfo = reply(contactPn, quote({ remoteJid: contactLid, remoteJidAlt: contactPn, fromMe: false }))

		expect(contextInfo?.remoteJid).toBeUndefined()
		expect(contextInfo?.participant).toBe(contactLid)
	})

	it('leaves out remoteJid when the quoted PN key is the LID chat it is sent to', () => {
		const contextInfo = reply(contactLid, quote({ remoteJid: contactPn, remoteJidAlt: contactLid, fromMe: false }))

		expect(contextInfo?.remoteJid).toBeUndefined()
	})

	it('keeps remoteJid when a group message is quoted in a private reply', () => {
		const contextInfo = reply(contactPn, quote({ remoteJid: group, participant: contactPn, fromMe: false }))

		expect(contextInfo?.remoteJid).toBe(group)
		expect(contextInfo?.participant).toBe(contactPn)
	})

	it('keeps remoteJid when a status is quoted', () => {
		const contextInfo = reply(
			contactPn,
			quote({ remoteJid: 'status@broadcast', participant: contactPn, fromMe: false })
		)

		expect(contextInfo?.remoteJid).toBe('status@broadcast')
	})

	it('keeps remoteJid when a message from another 1:1 chat is quoted', () => {
		const contextInfo = reply(contactPn, quote({ remoteJid: '100000000009@s.whatsapp.net', fromMe: false }))

		expect(contextInfo?.remoteJid).toBe('100000000009@s.whatsapp.net')
	})

	it.each([true, false])(
		'populates quoted context for a channel reply using the channel JID as participant (fromMe=%s)',
		fromMe => {
			const channel = '120363000000000000@newsletter'
			const contextInfo = reply(channel, quote({ remoteJid: channel, fromMe }))

			expect(contextInfo?.remoteJid).toBeUndefined()
			expect(contextInfo?.participant).toBe(channel)
			expect(contextInfo?.stanzaId).toBe('QUOTED_ID')
			expect(contextInfo?.quotedMessage?.imageMessage?.caption).toBe('photo')
			expect(contextInfo?.quotedMessage?.imageMessage?.contextInfo).toBeFalsy()
		}
	)

	it.each(['120363999999999999@newsletter', '123456789@g.us'])(
		'leaves out a quote from another chat (%s) in a channel post',
		remoteJid => {
			const contextInfo = reply('120363000000000000@newsletter', quote({ remoteJid, fromMe: true }))

			expect(contextInfo).toBeFalsy()
		}
	)

	it("leaves the quoted message's own context in place", () => {
		const quoted = quote({ remoteJid: contactPn, fromMe: false })
		const contextInfo = reply(contactPn, quoted)

		expect(contextInfo?.quotedMessage?.imageMessage?.contextInfo).toBeUndefined()
		expect(quoted.message?.imageMessage?.contextInfo?.stanzaId).toBe('OLDER')
	})

	it('sends a plain text reply as extended text so it can carry the quote', () => {
		const message = generateWAMessageFromContent(
			contactPn,
			{ conversation: 'reply' },
			{ userJid: me, quoted: quote({ remoteJid: contactPn, fromMe: false }) }
		).message

		expect(message?.conversation).toBeFalsy()
		expect(message?.extendedTextMessage?.text).toBe('reply')
		expect(message?.extendedTextMessage?.contextInfo?.stanzaId).toBe('QUOTED_ID')
	})

	it('quotes from reply buttons, and the quote survives encoding', async () => {
		const content = await generateWAMessageContent(
			{ replyButtons: { body: 'Choose an option:', buttons: [{ id: 'option_1', text: 'Option 1' }] } },
			{ upload: async () => ({ mediaUrl: '', directPath: '' }) }
		)
		const { message } = generateWAMessageFromContent(contactPn, content, {
			userJid: me,
			quoted: quote({ remoteJid: contactPn, fromMe: false })
		})
		const decoded = proto.Message.decode(proto.Message.encode(message!).finish())

		expect(decoded.interactiveMessage?.contextInfo?.stanzaId).toBe('QUOTED_ID')
		expect(decoded.interactiveMessage?.contextInfo?.quotedMessage?.imageMessage?.caption).toBe('photo')
	})

	it('warns when the quoted message has no content', () => {
		const warn = jest.fn()
		const key = { remoteJid: contactPn, id: 'QUOTED_ID', fromMe: false }
		const { message } = generateWAMessageFromContent(
			contactPn,
			{ extendedTextMessage: { text: 'reply' } },
			{ userJid: me, quoted: { key }, logger: { warn } as unknown as ILogger }
		)

		expect(message?.extendedTextMessage?.contextInfo?.stanzaId).toBeFalsy()
		expect(warn).toHaveBeenCalledWith({ quotedId: 'QUOTED_ID' }, expect.stringContaining('sending without the quote'))
	})

	it('says what is missing when quoted has no key', () => {
		const quoted = { message: { conversation: 'hi' } } as unknown as WAMessage
		expect(() => reply(contactPn, quoted)).toThrow('quoted needs the `key`')
	})
})
