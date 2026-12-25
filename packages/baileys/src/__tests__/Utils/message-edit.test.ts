import { proto } from 'protococktail'
import type { AnyMessageContent, CaptionEditOptions, WAMessage, WAMessageUpdate } from '../../Types'
import { applyMessageEdit } from '../../Utils/message-edit'
import { generateWAMessageContent } from '../../Utils/messages'

const contact = '100000000002@s.whatsapp.net'
const group = '120363000000000000@g.us'
const key = { remoteJid: contact, fromMe: false, id: 'SENT' }
const secret = new Uint8Array(32).fill(7)

const stored = (message: proto.IMessage, overrides: Partial<WAMessage> = {}): WAMessage => ({
	key,
	message: { ...message, messageContextInfo: { messageSecret: secret } },
	messageTimestamp: 1_700_000_000,
	...overrides
})

const edit = (message: proto.IMessage, editTimestampMs = 1_700_000_060_500, updateKey = key): WAMessageUpdate => ({
	key: updateKey,
	update: {
		message: { editedMessage: { message } },
		messageTimestamp: Math.floor(editTimestampMs / 1000),
		editTimestampMs
	}
})

describe('applyMessageEdit', () => {
	const photo = {
		directPath: '/photo',
		mediaKey: new Uint8Array([1, 2, 3]),
		caption: 'old',
		contextInfo: { stanzaId: 'QUOTE', mentionedJid: ['1@s.whatsapp.net'], expiration: 86400 }
	}

	it('changes the caption and keeps the file, the quote, the secret and the time', () => {
		const original = stored({ imageMessage: photo })
		const before = structuredClone(original)
		const edited = applyMessageEdit(
			original,
			edit({ imageMessage: { caption: 'new @2', contextInfo: { mentionedJid: ['2@s.whatsapp.net'] } } })
		)

		expect(edited.message?.imageMessage).toMatchObject({
			directPath: '/photo',
			mediaKey: new Uint8Array([1, 2, 3]),
			caption: 'new @2',
			contextInfo: { stanzaId: 'QUOTE', mentionedJid: ['2@s.whatsapp.net'], expiration: 86400 }
		})
		expect(edited.message?.messageContextInfo?.messageSecret).toBe(secret)
		expect(edited.messageTimestamp).toBe(1_700_000_000)
		expect(edited.editTimestampMs).toBe(1_700_000_060_500)
		expect(original).toEqual(before)
	})

	it('changes the caption inside the wrappers of a file', () => {
		const original = stored({
			ephemeralMessage: {
				message: {
					documentWithCaptionMessage: {
						message: { documentMessage: { directPath: '/file', fileName: 'a.pdf', caption: 'old' } }
					}
				}
			}
		})
		const edited = applyMessageEdit(
			original,
			edit({ documentWithCaptionMessage: { message: { documentMessage: { caption: 'new' } } } })
		)
		expect(edited.message?.ephemeralMessage?.message?.documentWithCaptionMessage?.message?.documentMessage).toEqual({
			directPath: '/file',
			fileName: 'a.pdf',
			caption: 'new'
		})
	})

	it('changes a text and keeps its quote', () => {
		expect(applyMessageEdit(stored({ conversation: 'old' }), edit({ conversation: 'new' })).message?.conversation).toBe(
			'new'
		)

		const reply = stored({ extendedTextMessage: { text: 'old', contextInfo: { stanzaId: 'QUOTE' } } })
		const edited = applyMessageEdit(reply, edit({ conversation: 'new' }))
		expect(edited.message?.conversation).toBeUndefined()
		expect(edited.message?.extendedTextMessage).toMatchObject({ text: 'new', contextInfo: { stanzaId: 'QUOTE' } })

		const plain = applyMessageEdit(stored({ conversation: 'old' }), edit({ extendedTextMessage: { text: 'new' } }))
		expect(plain.message?.conversation).toBeUndefined()
		expect(plain.message?.extendedTextMessage?.text).toBe('new')
	})

	it('ends up with the last edit in any order, and takes the later of two with the same time', () => {
		const original = stored({ conversation: 'old' })
		const first = edit({ conversation: 'first' }, 1_700_000_010_100)
		const second = edit({ conversation: 'second' }, 1_700_000_010_200)
		const textAfter = (...edits: WAMessageUpdate[]) => edits.reduce(applyMessageEdit, original).message?.conversation

		expect(textAfter(first, second)).toBe('second')
		expect(textAfter(second, first)).toBe('second')
		expect(textAfter(first, edit({ conversation: 'tie' }, 1_700_000_010_100))).toBe('tie')
	})

	it('applies an edit that only has seconds', () => {
		const original = applyMessageEdit(
			stored({ conversation: 'old' }),
			edit({ conversation: 'first' }, 1_700_000_010_100)
		)
		const late = edit({ conversation: 'second' }, 1_700_000_010_900)
		delete late.update.editTimestampMs
		expect(applyMessageEdit(original, late).message?.conversation).toBe('second')
	})

	it('changes the name of a poll, also when the edit uses another version', () => {
		const original = stored({ pollCreationMessageV3: { name: 'old', options: [{ optionName: 'A' }] } })
		const edited = applyMessageEdit(original, edit({ pollCreationMessage: { name: 'new' } }))
		expect(edited.message?.pollCreationMessageV3).toEqual({ name: 'new', options: [{ optionName: 'A' }] })
	})

	describe('events', () => {
		const event = stored({ eventMessage: { name: 'old', description: 'd', startTime: 10, extraGuestsAllowed: true } })
		const cancel = edit({ eventMessage: { name: 'old', startTime: 10, isCanceled: true } }, 1_700_000_010_000)
		const change = edit({ eventMessage: { name: 'new', startTime: 20 } }, 1_700_000_020_000)

		it('takes the new details and keeps the rest', () => {
			const { eventMessage } = applyMessageEdit(event, change).message!
			expect(eventMessage).toMatchObject({ name: 'new', startTime: 20, extraGuestsAllowed: true })
			expect(eventMessage?.description).toBeUndefined()
		})

		it('keeps a cancelled event cancelled, whatever comes first', () => {
			const orders = [
				[cancel, change],
				[change, cancel]
			]
			for (const edits of orders) {
				expect(edits.reduce(applyMessageEdit, event).message?.eventMessage?.isCanceled).toBe(true)
			}
		})
	})

	it.each<[string, WAMessage, WAMessageUpdate]>([
		['an empty caption', stored({ imageMessage: photo }), edit({ imageMessage: { caption: '' } })],
		['another kind of media', stored({ imageMessage: photo }), edit({ videoMessage: { caption: 'x' } })],
		['another message', stored({ conversation: 'a' }), edit({ conversation: 'b' }, undefined, { ...key, id: 'OTHER' })],
		[
			'the other side of the chat',
			stored({ conversation: 'a' }),
			edit({ conversation: 'b' }, undefined, { ...key, fromMe: true })
		],
		['a message without content', { key }, edit({ conversation: 'b' })],
		['an update that is not an edit', stored({ conversation: 'a' }), { key, update: { status: 3 } }],
		[
			'a forwarded message',
			stored({ extendedTextMessage: { text: 'a', contextInfo: { isForwarded: true } } }),
			edit({ conversation: 'b' })
		]
	])('returns the same message for %s', (_, original, update) => {
		expect(applyMessageEdit(original, update)).toBe(original)
	})

	it('ignores an edit by another member of the group', () => {
		const byMember = (participant: string, participantAlt?: string) => ({
			remoteJid: group,
			fromMe: false,
			id: 'SENT',
			participant,
			participantAlt
		})
		const original = stored({ conversation: 'a' }, { key: byMember('1@lid') })
		const change = (updateKey: WAMessage['key']) =>
			applyMessageEdit(original, { ...edit({ conversation: 'b' }), key: updateKey }).message?.conversation

		expect(change(byMember('2@lid'))).toBe('a')
		expect(change(byMember('2@lid', '3@s.whatsapp.net'))).toBe('a')
		expect(change(byMember('1:5@lid'))).toBe('b')
		expect(change(byMember('3@s.whatsapp.net', '1@lid'))).toBe('b')
	})
})

describe('editCaption content', () => {
	const build = (editCaption: CaptionEditOptions, more: object = {}) =>
		generateWAMessageContent({ editCaption, ...more } as AnyMessageContent, {
			upload: async () => {
				throw new Error('nothing to upload')
			}
		})
	const own = { ...key, fromMe: true }

	it.each<[CaptionEditOptions['mediaType'], proto.IMessage]>([
		['image', { imageMessage: { caption: 'new' } }],
		['video', { videoMessage: { caption: 'new' } }],
		['document', { documentWithCaptionMessage: { message: { documentMessage: { caption: 'new' } } } }]
	])('sends only the caption of a %s', async (mediaType, editedMessage) => {
		const { protocolMessage } = await build({ key: own, mediaType, caption: 'new' })
		expect(protocolMessage).toMatchObject({ key: own, type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT })
		expect(protocolMessage?.timestampMs).toBeTruthy()
		expect(protocolMessage?.editedMessage).toEqual(editedMessage)
	})

	it('mentions people and groups without a wrapper around the caption', async () => {
		const groupMentions = [{ groupJid: group, groupSubject: 'Team' }]
		const { protocolMessage } = await build(
			{ key: own, mediaType: 'image', caption: 'new @1' },
			{ mentions: [contact], groupMentions }
		)
		expect(protocolMessage?.editedMessage).toEqual({
			imageMessage: { caption: 'new @1', contextInfo: { mentionedJid: [contact], groupMentions } }
		})
	})

	it.each<[string, Partial<CaptionEditOptions>]>([
		['an empty caption', { caption: ' ' }],
		['no key', { key: undefined }],
		['another kind of message', { mediaType: 'audio' as 'image' }]
	])('refuses %s', async (_, wrong) => {
		await expect(
			build({ key: own, mediaType: 'image', caption: 'new', ...wrong } as CaptionEditOptions)
		).rejects.toMatchObject({ output: { statusCode: 400 } })
	})
})
