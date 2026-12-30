import { randomBytes } from 'crypto'
import { proto } from 'protococktail'
import { aesEncryptGCM } from '../../Utils/crypto'
import {
	decodeScheduledMessageRevealKey,
	decryptConditionalRevealMessage,
	encryptScheduledMessage,
	getUnschedulableReason,
	parseScheduledMessageMeta
} from '../../Utils/scheduled-messages'
import type { BinaryNode } from '../../WABinary'

const encrypt = (message: proto.IMessage, key: Uint8Array) => {
	const encIv = randomBytes(12)
	const encPayload = aesEncryptGCM(proto.Message.encode(message).finish(), key, encIv, new Uint8Array(0))
	return { encIv, encPayload, revealKeyId: 'rkid' }
}

describe('decryptConditionalRevealMessage', () => {
	const key = randomBytes(32)

	it('unwraps associatedChildMessage and keeps the outer messageContextInfo', () => {
		const secret = randomBytes(32)
		const scheduled = encrypt(
			{
				associatedChildMessage: { message: { imageMessage: { caption: 'hd' } } },
				messageContextInfo: { messageSecret: secret }
			},
			key
		)
		const message = decryptConditionalRevealMessage(scheduled, key)
		expect(message.imageMessage?.caption).toBe('hd')
		expect(message.associatedChildMessage).toBeUndefined()
		expect(Buffer.from(message.messageContextInfo!.messageSecret!)).toEqual(secret)
	})

	it('takes the messageSecret of the carrying message only when the revealed one has none', () => {
		const outer = randomBytes(32)
		const own = randomBytes(32)
		const withoutSecret = decryptConditionalRevealMessage(encrypt({ conversation: 'a' }, key), key, outer)
		expect(Buffer.from(withoutSecret.messageContextInfo!.messageSecret!)).toEqual(outer)
		const withSecret = decryptConditionalRevealMessage(
			encrypt({ conversation: 'b', messageContextInfo: { messageSecret: own } }, key),
			key,
			outer
		)
		expect(Buffer.from(withSecret.messageContextInfo!.messageSecret!)).toEqual(own)
	})

	it('rejects a wrong key, a bad key length and a bad IV length', () => {
		const scheduled = encrypt({ conversation: 'x' }, key)
		expect(() => decryptConditionalRevealMessage(scheduled, randomBytes(32))).toThrow()
		expect(() => decryptConditionalRevealMessage(scheduled, randomBytes(16))).toThrow(/key length/)
		expect(() => decryptConditionalRevealMessage({ ...scheduled, encIv: randomBytes(16) }, key)).toThrow(/IV length/)
	})
})

describe('scheduled message stanza meta and reveal keys', () => {
	const meta = (key: BinaryNode['content'], extra: BinaryNode[] = []): BinaryNode => ({
		tag: 'message',
		attrs: {},
		content: [
			...extra,
			{
				tag: 'meta',
				attrs: { type: 'scheduled_message', st: '1900000000' },
				content: [{ tag: 'key', attrs: { rkid: 'rkid' }, content: key }]
			}
		]
	})

	it('reads the timestamp, rkid and a 32-byte key, after other meta nodes', () => {
		const key = randomBytes(32)
		const parsed = parseScheduledMessageMeta(meta(key, [{ tag: 'meta', attrs: { target_id: 'x' } }]))
		expect(parsed).toEqual({ scheduledTimestamp: 1900000000, revealKeyId: 'rkid', revealKey: new Uint8Array(key) })
	})

	it('accepts only a 32-byte key, as WA Web does', () => {
		expect(parseScheduledMessageMeta(meta(Buffer.from(randomBytes(32).toString('hex'))))?.revealKey).toBeUndefined()
		expect(parseScheduledMessageMeta({ tag: 'message', attrs: {} })).toBeUndefined()
	})

	it('decodes URL-safe base64 reveal keys of 32 bytes only', () => {
		const key = randomBytes(32)
		const urlSafe = key.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
		expect(Buffer.from(decodeScheduledMessageRevealKey(urlSafe)!)).toEqual(key)
		expect(decodeScheduledMessageRevealKey(randomBytes(16).toString('base64'))).toBeUndefined()
	})
})

describe('what can be scheduled', () => {
	it.each([
		['text', { conversation: 'hi' }, undefined],
		['extended text', { extendedTextMessage: { text: 'https://example.com' } }, undefined],
		['an image', { imageMessage: { caption: 'c' } }, undefined],
		['a video', { videoMessage: {} }, undefined],
		['empty text', { conversation: '  ' }, 'empty'],
		['view once media', { viewOnceMessage: { message: { imageMessage: {} } } }, 'view once'],
		['a view once image', { imageMessage: { viewOnce: true } }, 'view once'],
		['a document', { documentMessage: {} }, 'only text'],
		['a poll', { pollCreationMessage: { name: 'q' } }, 'only text'],
		['an album', { albumMessage: {} }, 'only text']
	] as [string, proto.IMessage, string | undefined][])('%s', (_label, message, reason) => {
		const result = getUnschedulableReason(message)
		if (reason) expect(result).toContain(reason)
		else expect(result).toBeUndefined()
	})

	it('wraps a message with a fresh key and the inner messageSecret', () => {
		const { wrapped, revealKey, revealKeyId } = encryptScheduledMessage({ conversation: 'later' })
		expect(revealKey).toHaveLength(32)
		expect(wrapped.conditionalRevealMessage?.revealKeyId).toBe(revealKeyId)
		const inner = decryptConditionalRevealMessage(wrapped.conditionalRevealMessage!, revealKey)
		expect(inner.conversation).toBe('later')
		expect(Buffer.from(inner.messageContextInfo!.messageSecret!)).toEqual(
			Buffer.from(wrapped.messageContextInfo!.messageSecret!)
		)
	})
})
