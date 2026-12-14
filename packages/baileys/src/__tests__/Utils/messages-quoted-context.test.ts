import type { WAMessage } from '../../Types'
import { generateWAMessageFromContent } from '../../Utils/messages'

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

	it('rejects a channel reply that quotes a message from another chat', () => {
		const channel = '120363000000000000@newsletter'
		let caught: unknown
		try {
			reply(channel, quote({ remoteJid: '120363999999999999@newsletter', fromMe: true }))
		} catch (err) {
			caught = err
		}

		expect(caught).toMatchObject({ isBoom: true, output: { statusCode: 400 } })
	})
})
