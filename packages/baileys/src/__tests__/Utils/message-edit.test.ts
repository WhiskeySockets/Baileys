import { proto } from 'protococktail'
import type { AnyMessageContent, CaptionEditOptions, WAMessage, WAMessageKey, WAMessageUpdate } from '../../Types'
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

	it('takes the later arrival when seconds do not tell which edit is newer', () => {
		const original = stored({ conversation: 'old' })
		const precise = (text: string, ms: number) => edit({ conversation: text }, 1_700_000_010_000 + ms)
		const inSeconds = (text: string, ms: number) => {
			const change = precise(text, ms)
			delete change.update.editTimestampMs
			return change
		}

		const textAfter = (...edits: WAMessageUpdate[]) => edits.reduce(applyMessageEdit, original).message?.conversation

		expect(textAfter(inSeconds('first', 0), precise('second', 100))).toBe('second')
		expect(textAfter(precise('first', 100), inSeconds('second', 0))).toBe('second')
		expect(textAfter(inSeconds('first', 0), inSeconds('second', 0))).toBe('second')
		expect(textAfter(inSeconds('new', 1000), precise('old', 999))).toBe('new')
		expect(textAfter(precise('new', 1000), inSeconds('old', 0))).toBe('new')
		expect(textAfter(precise('new', 200), precise('old', 199))).toBe('new')
		expect(textAfter(precise('first', 200), inSeconds('second', 0), precise('old', 199))).toBe('second')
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

	it.each<[string, proto.IMessage, proto.IMessage]>([
		['a text into a photo', { conversation: 'a' }, { imageMessage: { caption: 'b' } }],
		['a text into a poll', { conversation: 'a' }, { pollCreationMessage: { name: 'b' } }],
		['a sticker', { stickerMessage: { directPath: '/a' } }, { stickerMessage: { directPath: '/b' } }],
		['a voice note', { audioMessage: { directPath: '/a' } }, { audioMessage: { directPath: '/b' } }],
		['a contact', { contactMessage: { displayName: 'a' } }, { contactMessage: { displayName: 'b' } }]
	])('does not edit %s', (_, before, after) => {
		const original = stored(before)
		expect(applyMessageEdit(original, edit(after))).toBe(original)
	})

	describe('spoilers', () => {
		const hidden = stored({
			spoilerMessage: { message: { extendedTextMessage: { text: 'a', contextInfo: { isSpoiler: true } } } }
		})

		it('stay when the edit is a spoiler too', () => {
			const edited = applyMessageEdit(
				hidden,
				edit({ extendedTextMessage: { text: 'b', contextInfo: { isSpoiler: true } } })
			)
			expect(edited.message?.spoilerMessage?.message?.extendedTextMessage).toMatchObject({
				text: 'b',
				contextInfo: { isSpoiler: true }
			})
		})

		it('go away when the edit is none', () => {
			const { message } = applyMessageEdit(hidden, edit({ conversation: 'b' }))
			expect(message?.spoilerMessage).toBeUndefined()
			expect(message?.extendedTextMessage?.text).toBe('b')
			expect(message?.extendedTextMessage?.contextInfo?.isSpoiler).toBeUndefined()
			expect(message?.messageContextInfo?.messageSecret).toBe(secret)
		})

		it('start with an edit', () => {
			const change = edit({ spoilerMessage: { message: { conversation: 'b' } } })
			const { message } = applyMessageEdit(stored({ conversation: 'a' }), change)
			expect(message?.extendedTextMessage).toMatchObject({ text: 'b', contextInfo: { isSpoiler: true } })
		})
	})

	describe('who may edit', () => {
		const pn = '3@s.whatsapp.net'
		const inGroup: WAMessageKey = { remoteJid: group, fromMe: false, id: 'SENT', participant: '1@lid' }
		const own: WAMessageKey = { remoteJid: group, fromMe: true, id: 'SENT' }
		const channel: WAMessageKey = { remoteJid: '123@newsletter', fromMe: false, id: 'SENT' }
		const textAfter = (original: WAMessageKey, updateKey: WAMessageKey, overrides: Partial<WAMessage> = {}) =>
			applyMessageEdit(stored({ conversation: 'a' }, { key: original, ...overrides }), {
				...edit({ conversation: 'b' }),
				key: updateKey
			}).message?.conversation

		it.each<[string, WAMessageKey, WAMessageKey]>([
			['another device of the author', inGroup, { ...inGroup, participant: '1:5@lid' }],
			['the author by both names', inGroup, { ...inGroup, participant: pn, participantAlt: '1@lid' }],
			['you in a group', own, { ...own, participant: '9@lid' }],
			['the contact under a known alias', key, { ...key, remoteJid: '7@lid', remoteJidAlt: contact }],
			['a channel', channel, { ...channel, fromMe: true }]
		])('applies an edit by %s', (_, original, updateKey) => {
			expect(textAfter(original, updateKey)).toBe('b')
		})

		it('finds the author in the message when the key has none', () => {
			expect(textAfter({ ...inGroup, participant: undefined }, inGroup, { participant: '1@lid' })).toBe('b')
		})

		it.each<[string, WAMessageKey, WAMessageKey]>([
			['another member', inGroup, { ...inGroup, participant: '2@lid' }],
			['another member by both names', inGroup, { ...inGroup, participant: '2@lid', participantAlt: pn }],
			['a phone number that may be someone else', inGroup, { ...inGroup, participant: pn }],
			['nobody', inGroup, { ...inGroup, participant: undefined }],
			['the author in another group', inGroup, { ...inGroup, remoteJid: '120363000000000001@g.us' }],
			['you in another group', own, { ...own, remoteJid: '120363000000000001@g.us' }],
			['someone else on your message', own, inGroup],
			['another contact', key, { ...key, remoteJid: '8@s.whatsapp.net' }],
			['a contact whose LID is not known', key, { ...key, remoteJid: '7@lid' }],
			['another channel', channel, { ...channel, remoteJid: '456@newsletter' }]
		])('ignores an edit by %s', (_, original, updateKey) => {
			expect(textAfter(original, updateKey)).toBe('a')
		})

		it.each(['', undefined])('ignores an edit of a message without an ID (%p)', id => {
			expect(textAfter({ ...key, id }, { ...key, id })).toBe('a')
		})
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
		['document', { documentMessage: { caption: 'new' } }]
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
		['the message of someone else', { key }],
		['another kind of message', { mediaType: 'audio' as 'image' }]
	])('refuses %s', async (_, wrong) => {
		await expect(
			build({ key: own, mediaType: 'image', caption: 'new', ...wrong } as CaptionEditOptions)
		).rejects.toMatchObject({ output: { statusCode: 400 } })
	})
})
