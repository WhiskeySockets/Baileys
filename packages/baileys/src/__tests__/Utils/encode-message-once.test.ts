import { describe, expect, it, jest } from '@jest/globals'
import { proto } from 'protococktail'
import { type EncodedMessages, encodeMessageOnce } from '../../Utils/encode-message-once'
import { toWireContent } from '../../Utils/wire-content'

const JID = '5511888888888@s.whatsapp.net'
const context = (): proto.IMessageContextInfo => ({
	messageSecret: new Uint8Array(32).fill(7),
	deviceListMetadataVersion: 2,
	deviceListMetadata: { senderTimestamp: 1766600000, recipientKeyHash: new Uint8Array([1, 2, 3]) }
})
const wrap = (message: proto.IMessage, destinationJid = JID): proto.IMessage => ({
	deviceSentMessage: { destinationJid, message },
	messageContextInfo: message.messageContextInfo
})
const plain = (message: proto.IMessage) => Buffer.from(proto.Message.encode(toWireContent(message)).finish())
const once = (message: proto.IMessage, encoded: EncodedMessages = new Map()) =>
	Buffer.from(encodeMessageOnce(message, encoded))

const contents: Record<string, proto.IMessage> = {
	empty: {},
	text: { conversation: 'hello' },
	'text with a secret': { conversation: 'hello', messageContextInfo: context() },
	'text with an empty context': { conversation: 'hello', messageContextInfo: {} },
	'text with a null context': { conversation: 'hello', messageContextInfo: null },
	'text beyond one length byte': { conversation: 'é'.repeat(100) },
	'text beyond two length bytes': { conversation: 'x'.repeat(20_000), messageContextInfo: context() },
	'a reply': {
		extendedTextMessage: {
			text: 'yes',
			contextInfo: { stanzaId: 'A1', participant: JID, quotedMessage: { conversation: 'coming?' } }
		},
		messageContextInfo: context()
	},
	'an image': {
		imageMessage: { url: 'https://example.com', mediaKey: new Uint8Array(32), jpegThumbnail: Buffer.alloc(3000, 5) }
	},
	'a document with a caption, which gets a wrapper': {
		documentMessage: { fileName: 'a.pdf', caption: 'report' },
		messageContextInfo: context()
	},
	'a voice note that plays once, which gets another wrapper': {
		viewOnceMessage: { message: { audioMessage: { ptt: true, viewOnce: true } } }
	},
	'a reply to a document with a caption': {
		extendedTextMessage: {
			text: 'yes',
			contextInfo: { stanzaId: 'A1', quotedMessage: { documentMessage: { caption: 'report' } } }
		}
	},
	'an edit': {
		protocolMessage: {
			type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
			key: { remoteJid: JID, fromMe: true, id: 'A1' },
			editedMessage: { documentMessage: { caption: 'new report' } }
		}
	},
	'a class instance': proto.Message.fromObject({ conversation: 'hello', messageContextInfo: context() })
}

const errorOf = (work: () => unknown) => {
	try {
		work()
	} catch (error) {
		return error
	}
}

describe('encodeMessageOnce', () => {
	it.each(Object.entries(contents))('gives the bytes of the plain encoder for %s', (_, message) => {
		expect(once(message)).toEqual(plain(message))
		expect(once(wrap(message))).toEqual(plain(wrap(message)))
		expect(once(proto.Message.fromObject(wrap(message)))).toEqual(plain(wrap(message)))
		expect(once(wrap(wrap(message)))).toEqual(plain(wrap(wrap(message))))
	})

	it('gives the same bytes when either copy comes first', () => {
		const message: proto.IMessage = { conversation: 'hello', messageContextInfo: context() }
		const copy = wrap(message)
		for (const order of [
			[message, copy],
			[copy, message]
		]) {
			const encoded: EncodedMessages = new Map()
			for (const item of order) expect(once(item, encoded)).toEqual(plain(item))
		}
	})

	it('encodes the shared message once', () => {
		const message: proto.IMessage = { conversation: 'hello', messageContextInfo: context() }
		const encoded: EncodedMessages = new Map()
		const encode = jest.spyOn(proto.Message, 'encode')
		try {
			const own = encodeMessageOnce(wrap(message), encoded)
			const other = encodeMessageOnce(message, encoded)
			encodeMessageOnce(message, encoded)
			expect(encode).toHaveBeenCalledTimes(1)
			expect(own).not.toBe(other)
		} finally {
			encode.mockRestore()
		}
	})

	it('gives the bytes of the plain encoder at every depth of wrappers', () => {
		let message: proto.IMessage = { documentMessage: { caption: 'report' } }
		for (let depth = 0; depth < 10; depth++) {
			const encoded: EncodedMessages = new Map()
			expect(once(wrap(message), encoded)).toEqual(plain(wrap(message)))
			expect(once(message, encoded)).toEqual(plain(message))
			message = { ephemeralMessage: { message } }
		}
	})

	it('keeps fields that a patch hook added to the copy', () => {
		const message: proto.IMessage = { conversation: 'hello', messageContextInfo: context() }
		const withHash = wrap(message)
		withHash.deviceSentMessage!.phash = '2:abcdef'
		expect(once(withHash)).toEqual(plain(withHash))

		const withText = { ...wrap(message), conversation: 'extra' }
		expect(once(withText)).toEqual(plain(withText))

		const withHiddenHash = wrap(message)
		Object.defineProperty(withHiddenHash.deviceSentMessage, 'phash', { value: '2:abcdef' })
		expect(once(withHiddenHash)).toEqual(plain(withHiddenHash))
	})

	it('leaves out inherited fields, as the plain encoder does', () => {
		const inherit = (from: object, own: object = {}) => Object.assign(Object.create(from), own)
		const copy = wrap({ conversation: 'hello', messageContextInfo: context() })
		const { deviceSentMessage, messageContextInfo } = copy
		const { destinationJid, message } = deviceSentMessage!
		for (const inherited of [
			inherit(copy),
			inherit({ messageContextInfo }, { deviceSentMessage }),
			{ deviceSentMessage: inherit({ destinationJid }, { message }) },
			{ deviceSentMessage: inherit({ message }, { destinationJid }) }
		]) {
			expect(once(inherited)).toEqual(plain(inherited))
		}
	})

	it('refuses the same nested messages as the plain encoder', () => {
		const nested = (levels: number) => {
			let message: proto.IMessage = { conversation: 'hello' }
			for (let level = 0; level < levels; level++) message = { ephemeralMessage: { message } }
			return message
		}

		// a level adds two to the depth, and so does the copy for our own devices; the limit is 100
		for (const levels of [48, 49, 50, 51]) {
			const message = nested(levels)
			for (const items of [
				[wrap(message), message],
				[message, wrap(message)]
			]) {
				const encoded: EncodedMessages = new Map()
				for (const item of items) {
					const error = errorOf(() => plain(item))
					expect(!!error).toBe(levels + (item === message ? 0 : 1) > 50)
					expect(errorOf(() => once(item, encoded))).toEqual(error)
				}
			}
		}
	})

	it('handles a copy without content or without a chat', () => {
		const noContent: proto.IMessage = { deviceSentMessage: { destinationJid: JID } }
		expect(once(noContent)).toEqual(plain(noContent))
		const noChat: proto.IMessage = { deviceSentMessage: { message: { conversation: 'hello' } } }
		expect(once(noChat)).toEqual(plain(noChat))
		const nullChat: proto.IMessage = { deviceSentMessage: { destinationJid: null, message: { conversation: 'hi' } } }
		expect(once(nullChat)).toEqual(plain(nullChat))
	})

	it('throws what the plain encoder throws for content it cannot encode', () => {
		const broken = { extendedTextMessage: { text: 5 } } as unknown as proto.IMessage

		expect(errorOf(() => once(wrap(broken)))).toEqual(errorOf(() => plain(wrap(broken))))
	})
})
