import { jest } from '@jest/globals'
import P from 'pino'
import { proto } from '../../../WAProto/index.js'
import type { AnyMessageContent, WAMessage, WAMessageKey } from '../../Types'
import { generateWAMessage, generateWAMessageContent, getStickerReaction } from '../../Utils/messages'
import { cleanMessage } from '../../Utils/process-message'

const me = '11111@s.whatsapp.net'
const meLid = '99999@lid'
const peer = '22222@s.whatsapp.net'
const group = '33333@g.us'
const { AssociationType } = proto.MessageAssociation
const upload = jest.fn(async () => ({ mediaUrl: 'https://mmg.whatsapp.net/x', directPath: '/x' }))

const react = (jid: string, key: WAMessageKey) =>
	generateWAMessage(
		jid,
		{ stickerReaction: { key, sticker: Buffer.from('webp'), isAnimated: true } } satisfies AnyMessageContent,
		{ userJid: me, upload: upload as never, logger: P({ level: 'silent' }) }
	)

const received = (jid: string, sender: string | undefined, key: WAMessageKey): WAMessage => ({
	key: { remoteJid: jid, id: 'CHILD', fromMe: false, participant: sender },
	message: proto.Message.fromObject({
		stickerMessage: { mimetype: 'image/webp' },
		messageContextInfo: {
			messageAssociation: { associationType: AssociationType.STICKER_ANNOTATION, parentMessageKey: key }
		}
	})
})

describe('sticker reactions', () => {
	it('sends a sticker linked to the message', async () => {
		const { message } = await react(peer, { remoteJid: peer, id: 'PARENT', fromMe: false })
		const sent = proto.Message.decode(proto.Message.encode(message!).finish())
		expect(sent.stickerMessage?.isAnimated).toBe(true)
		expect(sent.reactionMessage).toBeFalsy()
		expect(sent.messageContextInfo?.messageAssociation?.associationType).toBe(AssociationType.STICKER_ANNOTATION)
		expect(sent.messageContextInfo?.messageAssociation?.parentMessageKey).toMatchObject({
			remoteJid: peer,
			id: 'PARENT',
			fromMe: false
		})
	})

	it('fills in the chat and drops the device of the author', async () => {
		const { message } = await react(group, { id: 'PARENT', participant: '22222:4@s.whatsapp.net' })
		expect(getStickerReaction(message)?.key).toMatchObject({ remoteJid: group, participant: peer, fromMe: false })
	})

	it.each(['123@newsletter', 'status@broadcast', '123@broadcast'])('rejects %s', async jid => {
		await expect(react(jid, { id: 'PARENT', participant: peer })).rejects.toThrow('individual chats and groups')
	})

	it('rejects a message from another chat', async () => {
		const parent = { id: 'PARENT', participant: peer }
		await expect(react(peer, { ...parent, remoteJid: group })).rejects.toThrow('must go to the chat')
		await expect(react(group, { ...parent, remoteJid: peer })).rejects.toThrow('must go to the chat')
		await expect(react(group, { ...parent, remoteJid: '999@g.us' })).rejects.toThrow('must go to the chat')
		await expect(react(peer, { id: 'PARENT', remoteJid: '55555@lid' })).resolves.toBeDefined()
	})

	it('rejects a key without an ID, and a group key without its author', async () => {
		await expect(react(peer, {})).rejects.toThrow('needs the key')
		await expect(react(group, { id: 'PARENT' })).rejects.toThrow('needs the participant')
	})

	it('reads the key from our side', () => {
		const toMine = received(peer, undefined, { remoteJid: me, id: 'PARENT', fromMe: false })
		cleanMessage(toMine, me, meLid)
		expect(getStickerReaction(toMine.message)?.key).toMatchObject({ remoteJid: peer, fromMe: true })

		const toOwn = received(group, peer, { remoteJid: group, id: 'PARENT', fromMe: true })
		cleanMessage(toOwn, me, meLid)
		expect(getStickerReaction(toOwn.message)?.key).toMatchObject({ remoteJid: group, participant: peer, fromMe: false })
	})

	it('checks the chat in the key when there is no other', async () => {
		const generate = (key: WAMessageKey) =>
			generateWAMessageContent({ stickerReaction: { key, sticker: Buffer.from('webp') } }, { upload: upload as never })
		await expect(generate({ remoteJid: group, id: 'PARENT' })).rejects.toThrow('needs the participant')
		await expect(generate({ remoteJid: '123@newsletter', id: 'PARENT' })).rejects.toThrow('individual chats and groups')
	})

	it("doesn't take a LID with the digits of our number for us", () => {
		const message = received(group, peer, { remoteJid: group, id: 'PARENT', fromMe: false, participant: '11111@lid' })
		cleanMessage(message, me, meLid)
		expect(getStickerReaction(message.message)?.key).toMatchObject({ participant: '11111@lid', fromMe: false })

		const toMine = received(group, peer, { remoteJid: group, id: 'PARENT', fromMe: false, participant: meLid })
		cleanMessage(toMine, me, meLid)
		expect(getStickerReaction(toMine.message)?.key.fromMe).toBe(true)
	})

	it('reads one from a disappearing chat, and ignores other stickers', () => {
		const { message } = received(peer, undefined, { remoteJid: me, id: 'PARENT' })
		expect(getStickerReaction({ ephemeralMessage: { message } })?.key.id).toBe('PARENT')
		expect(getStickerReaction({ stickerMessage: {} })).toBeUndefined()
		expect(getStickerReaction(undefined)).toBeUndefined()
	})
})
