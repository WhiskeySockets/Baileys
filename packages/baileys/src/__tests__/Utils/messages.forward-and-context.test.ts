import { proto } from 'protococktail'
import type { WAMessage } from '../../Types'
import {
	generateForwardMessageContent,
	generateWAMessageContent,
	generateWAMessageFromContent,
	prepareDisappearingMessageSettingContent
} from '../../Utils/messages'

const me = '100000000001:3@s.whatsapp.net'
const contact = '100000000002@s.whatsapp.net'

describe('generateForwardMessageContent', () => {
	it('forwards a group media message carrying senderKeyDistributionMessage and strips sender keys and messageContextInfo', () => {
		const original: WAMessage = {
			key: { remoteJid: '120363000000000000@g.us', fromMe: false, id: 'ORIG_1' },
			message: {
				senderKeyDistributionMessage: {
					groupId: '120363000000000000@g.us',
					axolotlSenderKeyDistributionMessage: new Uint8Array([1, 2, 3])
				},
				imageMessage: {
					url: 'https://mmg.whatsapp.net/img.enc',
					mimetype: 'image/jpeg',
					caption: 'photo',
					contextInfo: { stanzaId: 'OLD_QUOTE', forwardingScore: 2 }
				},
				messageContextInfo: {
					messageSecret: new Uint8Array(32).fill(7)
				}
			}
		}

		const forwarded = generateForwardMessageContent(original)

		expect(forwarded.senderKeyDistributionMessage).toBeFalsy()
		expect(forwarded.messageContextInfo).toBeFalsy()
		expect(forwarded.imageMessage?.caption).toBe('photo')
		expect(forwarded.imageMessage?.contextInfo).toMatchObject({
			isForwarded: true,
			forwardingScore: 3
		})
	})

	it.each<[string, 'spoilerMessage' | 'lottieStickerMessage' | 'audioStickerPackMessage', proto.IMessage]>([
		['a spoiler', 'spoilerMessage', { imageMessage: { mimetype: 'image/jpeg' } }],
		['an animated sticker', 'lottieStickerMessage', { stickerMessage: { isLottie: true } }],
		['a sound sticker pack', 'audioStickerPackMessage', { stickerPackMessage: { name: 'Pack' } }]
	])('keeps the wrapper of %s and marks the content inside as forwarded', (_, wrapper, inner) => {
		const forwarded = generateForwardMessageContent({
			key: { remoteJid: contact, fromMe: false, id: 'ORIG_2' },
			message: { ephemeralMessage: { message: { [wrapper]: { message: inner } } } }
		})

		expect(forwarded.ephemeralMessage).toBeFalsy()
		const kind = Object.keys(inner)[0] as 'imageMessage'
		expect(forwarded[wrapper]?.message?.[kind]?.contextInfo).toMatchObject({ isForwarded: true, forwardingScore: 1 })
	})

	it('forwards view once media without its wrapper, as before', () => {
		const forwarded = generateForwardMessageContent({
			key: { remoteJid: contact, fromMe: false, id: 'ORIG_3' },
			message: { viewOnceMessage: { message: { imageMessage: { mimetype: 'image/jpeg' } } } }
		})

		expect(forwarded.viewOnceMessage).toBeFalsy()
		expect(forwarded.imageMessage?.contextInfo?.isForwarded).toBe(true)
	})

	it('throws a 400 Boom when the message has only metadata and no content', () => {
		const metadataOnly: WAMessage = {
			key: { remoteJid: contact, fromMe: false, id: 'EMPTY_1' },
			message: {
				messageContextInfo: { messageSecret: new Uint8Array(32) }
			}
		}

		expect(() => generateForwardMessageContent(metadataOnly)).toThrow('no content in message')
	})
})

describe('generateWAMessageContent mentions and contextInfo target lookup', () => {
	it('attaches mentions and mentionAll to a poll message instead of messageContextInfo', async () => {
		const content = await generateWAMessageContent(
			{
				poll: { name: 'Lunch?', values: ['Pizza', 'Sushi'], selectableCount: 1 },
				mentions: [contact],
				mentionAll: true
			},
			{} as never
		)

		expect(content.pollCreationMessageV3?.contextInfo?.mentionedJid).toEqual([contact])
		expect(content.pollCreationMessageV3?.contextInfo?.nonJidMentions).toBe(1)
		expect((content.messageContextInfo as Record<string, unknown>)?.contextInfo).toBeUndefined()
	})

	it('attaches contextInfo to a poll message instead of messageContextInfo', async () => {
		const content = await generateWAMessageContent(
			{
				poll: { name: 'Lunch?', values: ['Pizza', 'Sushi'], selectableCount: 2 },
				contextInfo: { expiration: 86400 }
			},
			{} as never
		)

		expect(content.pollCreationMessage?.contextInfo?.expiration).toBe(86400)
		expect((content.messageContextInfo as Record<string, unknown>)?.contextInfo).toBeUndefined()
	})
})

describe('generateWAMessageFromContent quoting and disappearing messages', () => {
	it('does not crash when the quoted message has no inner content', () => {
		const msg = generateWAMessageFromContent(
			contact,
			{ extendedTextMessage: { text: 'reply' } },
			{
				userJid: me,
				quoted: { key: { remoteJid: contact, fromMe: false, id: 'Q1' }, message: {} }
			}
		)

		expect(msg.message?.extendedTextMessage?.text).toBe('reply')
		expect(msg.message?.extendedTextMessage?.contextInfo).toBeFalsy()
	})

	it('promotes conversation to extendedTextMessage when ephemeralExpiration is set', () => {
		const msg = generateWAMessageFromContent(
			contact,
			{ conversation: 'disappearing hi' },
			{ userJid: me, ephemeralExpiration: 86400 }
		)

		expect(msg.message?.conversation).toBeFalsy()
		expect(msg.message?.extendedTextMessage?.text).toBe('disappearing hi')
		expect(msg.message?.extendedTextMessage?.contextInfo?.expiration).toBe(86400)
	})

	it('treats string "0" ephemeralExpiration as disabled', () => {
		const msg = generateWAMessageFromContent(
			contact,
			{ extendedTextMessage: { text: 'stay' } },
			{ userJid: me, ephemeralExpiration: '0' }
		)

		expect(msg.message?.extendedTextMessage?.contextInfo).toBeFalsy()
	})

	it.each([0, 86400])('carries the timer provenance for %i seconds on the wire', ephemeralExpiration => {
		const disappearingMode = {
			initiator: proto.DisappearingMode.Initiator.CHANGED_IN_CHAT,
			trigger: proto.DisappearingMode.Trigger.CHAT_SETTING,
			initiatedByMe: false
		}
		const options = { userJid: me, ephemeralExpiration, ephemeralSettingTimestamp: 1700000000, disappearingMode }
		const msg = generateWAMessageFromContent(contact, { conversation: 'hello' }, options)
		const decoded = proto.Message.decode(proto.Message.encode(msg.message!).finish())
		const context = decoded.extendedTextMessage?.contextInfo
		expect(Number(context?.ephemeralSettingTimestamp)).toBe(1700000000)
		expect(context?.disappearingMode).toMatchObject(disappearingMode)
		expect(Object.prototype.hasOwnProperty.call(context, 'expiration')).toBe(ephemeralExpiration > 0)
		expect(context?.expiration).toBe(ephemeralExpiration || null)
		const channel = generateWAMessageFromContent('123@newsletter', { conversation: 'hello' }, options)
		expect(channel.message?.conversation).toBe('hello')
	})

	it('sets disappearingMode metadata in prepareDisappearingMessageSettingContent', () => {
		const msg = prepareDisappearingMessageSettingContent(86400)
		const protocol = msg.ephemeralMessage?.message?.protocolMessage

		expect(protocol?.type).toBe(proto.Message.ProtocolMessage.Type.EPHEMERAL_SETTING)
		expect(protocol?.ephemeralExpiration).toBe(86400)
		expect(protocol?.disappearingMode).toMatchObject({
			initiator: proto.DisappearingMode.Initiator.CHANGED_IN_CHAT,
			trigger: proto.DisappearingMode.Trigger.CHAT_SETTING,
			initiatedByMe: true
		})
	})
})
