import { proto } from 'protococktail'
import type { AnyMessageContent, WAMessage } from '../../Types'
import { generateWAMessage, generateWAMessageContent } from '../../Utils/messages'

const upload = async () => ({ mediaUrl: 'https://mmg.whatsapp.net/x', directPath: '/x' })
const options = { upload, userJid: '100000000001@s.whatsapp.net' }
const contact = '100000000002@s.whatsapp.net'

const pdf = Buffer.from('%PDF-1.4')
const audio = Buffer.from('not real audio')
const image = Buffer.from('not a real image')

const build = (content: AnyMessageContent) => generateWAMessageContent(content, options as never)

describe('wrappers of outgoing media', () => {
	it('returns a document with a caption without a wrapper', async () => {
		const content = await build({
			document: pdf,
			mimetype: 'application/pdf',
			fileName: 'a.pdf',
			caption: 'the report @100000000002',
			mentions: [contact]
		})

		expect(content.documentWithCaptionMessage).toBeFalsy()
		expect(content.documentMessage).toMatchObject({
			fileName: 'a.pdf',
			caption: 'the report @100000000002',
			contextInfo: { mentionedJid: [contact] }
		})
		expect(content.messageContextInfo?.messageSecret).toHaveLength(32)
	})

	it.each([undefined, ''])('leaves a document without a caption alone (%p)', async caption => {
		const content = await build({ document: pdf, mimetype: 'application/pdf', caption })
		expect(content.documentWithCaptionMessage).toBeFalsy()
		expect(content.documentMessage?.mimetype).toBe('application/pdf')
	})

	it('returns a forwarded document with a caption without a wrapper', async () => {
		const forward: WAMessage = {
			key: { remoteJid: contact, fromMe: false, id: 'DOC' },
			message: { documentWithCaptionMessage: { message: { documentMessage: { caption: 'report' } } } }
		}
		const content = await build({ forward })
		expect(content.documentMessage).toMatchObject({
			caption: 'report',
			contextInfo: { isForwarded: true, forwardingScore: 1 }
		})
	})

	it('writes a quote and the timer into the document', async () => {
		const quoted: WAMessage = { key: { remoteJid: contact, fromMe: false, id: 'Q' }, message: { conversation: 'hi' } }
		const message = await generateWAMessage(
			contact,
			{ document: pdf, mimetype: 'application/pdf', caption: 'report' },
			{ ...options, quoted, ephemeralExpiration: 86400 } as never
		)
		const content = message.message?.ephemeralMessage?.message ?? message.message
		expect(content?.documentMessage?.contextInfo).toMatchObject({
			stanzaId: 'Q',
			expiration: 86400
		})
	})

	it('returns a voice note that plays once in viewOnceMessage', async () => {
		const content = await build({ audio, mimetype: 'audio/ogg; codecs=opus', ptt: true, seconds: 1, viewOnce: true })
		expect(content.viewOnceMessageV2Extension).toBeFalsy()
		expect(content.viewOnceMessage?.message?.audioMessage).toMatchObject({ ptt: true, viewOnce: true })
		expect(content.messageContextInfo?.messageSecret).toHaveLength(32)
	})

	it('keeps viewOnceMessage for other media', async () => {
		const photo = await build({ image, jpegThumbnail: 'AAAA', viewOnce: true })
		expect(photo.viewOnceMessage?.message?.imageMessage?.viewOnce).toBe(true)
		const sound = await build({ audio, mimetype: 'audio/mp4', seconds: 1, viewOnce: true })
		expect(sound.viewOnceMessage?.message?.audioMessage?.viewOnce).toBe(true)
	})
	it('wraps a text that mentions a group', async () => {
		const groupMentions = [{ groupJid: '120363000000000000@g.us', groupSubject: 'Team' }]
		const content = await build({ text: 'see @120363000000000000@g.us', groupMentions, mentions: [contact] })
		const inner = content.groupMentionedMessage?.message
		expect(inner?.extendedTextMessage?.contextInfo).toEqual({ mentionedJid: [contact], groupMentions })
		expect(content.messageContextInfo?.messageSecret).toHaveLength(32)
		expect(inner?.messageContextInfo).toBeFalsy()
	})

	it('does not wrap for an empty list of groups', async () => {
		const content = await build({ text: 'hi', groupMentions: [] })
		expect(content.groupMentionedMessage).toBeFalsy()
		expect(content.extendedTextMessage?.text).toBe('hi')
	})

	it('puts a document that mentions a group in one wrapper', async () => {
		const groupMentions = [{ groupJid: '120363000000000000@g.us', groupSubject: 'Team' }]
		const content = await build({ document: pdf, mimetype: 'application/pdf', caption: 'c', groupMentions })
		expect(content.groupMentionedMessage?.message?.documentMessage?.contextInfo).toEqual({ groupMentions })
	})

	it.each(['REVOKE', 'EPHEMERAL_SETTING'] as const)('keeps a secret on a %s', async type => {
		const content = await build(
			type === 'REVOKE'
				? { delete: { remoteJid: contact, fromMe: true, id: 'SENT' } }
				: { disappearingMessagesInChat: true }
		)
		expect(content.protocolMessage?.type ?? content.ephemeralMessage?.message?.protocolMessage?.type).toBe(
			proto.Message.ProtocolMessage.Type[type]
		)
		expect(content.messageContextInfo?.messageSecret).toHaveLength(32)
	})

	it('mentions people in a photo that opens once', async () => {
		const content = await build({ image, jpegThumbnail: 'AAAA', caption: '@1', viewOnce: true, mentions: [contact] })
		expect(content.viewOnceMessage?.message?.imageMessage?.contextInfo?.mentionedJid).toEqual([contact])
	})

	it('puts mentions and contextInfo of an edit in the new content', async () => {
		const edit = { remoteJid: contact, fromMe: true, id: 'SENT' }
		const content = await build({ text: '@1', edit, mentions: [contact], contextInfo: { isForwarded: false } })
		expect(content.protocolMessage).toMatchObject({
			key: edit,
			editedMessage: {
				extendedTextMessage: { text: '@1', contextInfo: { mentionedJid: [contact], isForwarded: false } }
			}
		})
	})
})
