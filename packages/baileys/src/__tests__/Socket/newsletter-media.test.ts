import { jest } from '@jest/globals'
import { createHash } from 'node:crypto'
import { proto } from '../../../WAProto/index.js'
import type { AnyMessageContent, MediaConnInfo } from '../../Types'
import type { BinaryNode } from '../../WABinary'

const channel = '1234567890@newsletter'
const sendNode = jest.fn<(node: BinaryNode) => Promise<void>>()
const registerSocketEndHandler = jest.fn<(handler: () => void) => void>()
const mediaConn: MediaConnInfo = {
	auth: 'test-auth',
	ttl: 60,
	hosts: [{ hostname: 'upload.example.test', maxContentLengthBytes: 1024 }],
	fetchDate: new Date()
}

jest.unstable_mockModule('../../Socket/newsletter', () => ({
	makeNewsletterSocket: () => ({
		authState: { creds: { me: { id: '1234567890@s.whatsapp.net' } } },
		signalRepository: { lidMapping: { getLIDForPN: jest.fn() } },
		refreshMediaConn: async () => mediaConn,
		registerSocketEndHandler,
		sendNode
	})
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { makeMessagesSocket } = await import('../../Socket/messages-send')
const media = Buffer.from('newsletter media')
const hash = createHash('sha256').update(media).digest('base64url')
const directPath = '/media/example'

describe('publishing newsletter messages', () => {
	let sock: ReturnType<typeof makeMessagesSocket>
	let fetchUpload: jest.SpiedFunction<typeof fetch>
	let originalBunDescriptor: PropertyDescriptor | undefined

	beforeEach(() => {
		originalBunDescriptor = Object.getOwnPropertyDescriptor(process.versions, 'bun')
		Object.defineProperty(process.versions, 'bun', { value: 'test-runtime', configurable: true })
		fetchUpload = jest.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
			const body = await new Response(init?.body).arrayBuffer()
			expect(Buffer.from(body)).toEqual(media)
			return Response.json({ direct_path: directPath, handle: 'upload-handle' })
		})
		sock = makeMessagesSocket({ ...DEFAULT_CONNECTION_CONFIG, emitOwnEvents: false })
	})

	afterEach(() => {
		for (const [cleanup] of registerSocketEndHandler.mock.calls) {
			cleanup()
		}

		jest.clearAllMocks()
		jest.restoreAllMocks()
		if (originalBunDescriptor) {
			Object.defineProperty(process.versions, 'bun', originalBunDescriptor)
		} else {
			delete (process.versions as { bun?: string }).bun
		}
	})

	it.each<[string, AnyMessageContent, keyof proto.IMessage]>([
		['image', { image: media }, 'imageMessage'],
		['ptt', { audio: media, ptt: true }, 'audioMessage'],
		['audio', { audio: media }, 'audioMessage'],
		['video', { video: media }, 'videoMessage'],
		['gif', { video: media, gifPlayback: true }, 'videoMessage'],
		['ptv', { video: media, ptv: true }, 'ptvMessage'],
		['document', { document: media, mimetype: 'application/pdf' }, 'documentMessage'],
		['sticker', { sticker: media }, 'stickerMessage']
	])('publishes %s with the handle from its raw upload', async (type, content, key) => {
		const sent = await sock.sendMessage(channel, content, { messageId: 'newsletter-id' })
		expect(sent?.message?.[key]).toMatchObject({ directPath })
		expect(fetchUpload).toHaveBeenCalledTimes(1)
		// WA Web uploads channel documents to the regular document path (WAWebMmsMediaTypes).
		const path = type === 'document' ? '/mms/document' : `/newsletter/newsletter-${type}`
		expect(fetchUpload.mock.calls[0]?.[0]).toBe(
			`https://upload.example.test${path}/${hash}?auth=test-auth&token=${hash}`
		)
		expect(sendNode.mock.calls).toEqual([
			[
				{
					tag: 'message',
					attrs: { to: channel, id: 'newsletter-id', type: 'media', media_id: 'upload-handle' },
					content: [
						{
							tag: 'plaintext',
							attrs: { mediatype: type },
							content: proto.Message.encode(sent?.message ?? {}).finish()
						}
					]
				}
			]
		])
	})

	it.each<[string, AnyMessageContent, BinaryNode | undefined]>([
		['text', { text: 'Channel update' }, undefined],
		[
			'poll',
			{ poll: { name: 'Next update?', values: ['Today', 'Tomorrow'] } },
			{ tag: 'meta', attrs: { polltype: 'creation', contenttype: 'text' } }
		]
	])('publishes %s with the expected metadata', async (type, content, meta) => {
		const sent = await sock.sendMessage(channel, content, { messageId: 'newsletter-id' })
		expect(fetchUpload).not.toHaveBeenCalled()
		expect(sendNode.mock.calls).toEqual([
			[
				{
					tag: 'message',
					attrs: { to: channel, id: 'newsletter-id', type },
					content: [
						...(meta ? [meta] : []),
						{ tag: 'plaintext', attrs: {}, content: proto.Message.encode(sent?.message ?? {}).finish() }
					]
				}
			]
		])
	})

	it('marks a subscriber-only text post', async () => {
		const sent = await sock.sendMessage(
			channel,
			{ text: 'Subscriber update' },
			{ messageId: 'newsletter-id', newsletterSubscriberOnly: true }
		)
		expect(sendNode.mock.calls).toEqual([
			[
				{
					tag: 'message',
					attrs: { to: channel, id: 'newsletter-id', type: 'text' },
					content: [
						{ tag: 'meta', attrs: { is_wamo_sub: 'true' } },
						{ tag: 'plaintext', attrs: {}, content: proto.Message.encode(sent?.message ?? {}).finish() }
					]
				}
			]
		])
	})

	it('marks subscriber-only media in a single meta node', async () => {
		const sent = await sock.sendMessage(
			channel,
			{ image: media },
			{ messageId: 'newsletter-id', newsletterSubscriberOnly: true }
		)
		expect(sendNode).toHaveBeenCalledWith({
			tag: 'message',
			attrs: { to: channel, id: 'newsletter-id', type: 'media', media_id: 'upload-handle' },
			content: [
				{ tag: 'meta', attrs: { is_wamo_sub: 'true' } },
				{ tag: 'plaintext', attrs: { mediatype: 'image' }, content: proto.Message.encode(sent?.message ?? {}).finish() }
			]
		})
	})

	it('merges the image poll and subscriber-only attributes into one meta node', async () => {
		const message: proto.IMessage = {
			pollCreationMessageV3: {
				name: 'Which photo?',
				selectableOptionsCount: 1,
				pollContentType: proto.Message.PollContentType.IMAGE,
				options: [
					{ optionName: 'First', optionHash: 'first' },
					{ optionName: 'Second', optionHash: 'second' }
				]
			}
		}
		await sock.relayMessage(channel, message, { messageId: 'relay-id', newsletterSubscriberOnly: true })
		expect(sendNode.mock.calls).toEqual([
			[
				{
					tag: 'message',
					attrs: { to: channel, id: 'relay-id', type: 'poll' },
					content: [
						{ tag: 'meta', attrs: { polltype: 'creation', contenttype: 'image', is_wamo_sub: 'true' } },
						{ tag: 'plaintext', attrs: {}, content: proto.Message.encode(message).finish() }
					]
				}
			]
		])
	})

	it.each([false, true])('publishes a poll result snapshot with newsletterSubscriberOnly=%s', async subscriberOnly => {
		const message: proto.IMessage = { pollResultSnapshotMessage: { name: 'Poll results' } }
		await sock.relayMessage(channel, message, { messageId: 'relay-id', newsletterSubscriberOnly: subscriberOnly })
		expect(sendNode.mock.calls).toEqual([
			[
				{
					tag: 'message',
					attrs: { to: channel, id: 'relay-id', type: 'poll' },
					content: [
						{
							tag: 'meta',
							attrs: { polltype: 'result_snapshot', ...(subscriberOnly ? { is_wamo_sub: 'true' } : {}) }
						},
						{ tag: 'plaintext', attrs: {}, content: proto.Message.encode(message).finish() }
					]
				}
			]
		])
	})

	it('uses the poll type and content type from the patch hook', async () => {
		const patched: proto.IMessage = {
			pollCreationMessageV3: { name: 'Image poll', pollContentType: proto.Message.PollContentType.IMAGE }
		}
		sock = makeMessagesSocket({
			...DEFAULT_CONNECTION_CONFIG,
			emitOwnEvents: false,
			patchMessageBeforeSending: () => patched
		})

		await sock.relayMessage(
			channel,
			{ conversation: 'Original text' },
			{ messageId: 'relay-id', newsletterSubscriberOnly: true }
		)

		expect(sendNode).toHaveBeenCalledWith({
			tag: 'message',
			attrs: { to: channel, id: 'relay-id', type: 'poll' },
			content: [
				{ tag: 'meta', attrs: { polltype: 'creation', contenttype: 'image', is_wamo_sub: 'true' } },
				{ tag: 'plaintext', attrs: {}, content: proto.Message.encode(patched).finish() }
			]
		})
	})

	it('uses the media type and bytes from the patch hook', async () => {
		const replacement: proto.IMessage = { videoMessage: { directPath: '/media/replacement' } }
		sock = makeMessagesSocket({
			...DEFAULT_CONNECTION_CONFIG,
			emitOwnEvents: false,
			patchMessageBeforeSending: () => replacement
		})

		await sock.sendMessage(channel, { image: media }, { messageId: 'patched-id' })

		expect(sendNode).toHaveBeenCalledWith({
			tag: 'message',
			attrs: { to: channel, id: 'patched-id', type: 'media' },
			content: [
				{
					tag: 'plaintext',
					attrs: { mediatype: 'video' },
					content: proto.Message.encode(replacement).finish()
				}
			]
		})
	})

	it.each([
		['/media/example', 'upload-handle'],
		['/media/replacement', undefined]
	])('checks the upload path before retaining the handle for a patched image at %s', async (path, handle) => {
		sock = makeMessagesSocket({
			...DEFAULT_CONNECTION_CONFIG,
			emitOwnEvents: false,
			patchMessageBeforeSending: message => ({
				imageMessage: { ...message.imageMessage, directPath: path }
			})
		})

		await sock.sendMessage(channel, { image: media })

		expect(sendNode.mock.calls[0]?.[0].attrs.media_id).toBe(handle)
	})

	it('keeps dropping the handle on a retry after the hook replaced the upload in place', async () => {
		const sent = await sock.sendMessage(channel, { image: media })
		expect(sendNode.mock.calls[0]?.[0].attrs.media_id).toBe('upload-handle')

		sock = makeMessagesSocket({
			...DEFAULT_CONNECTION_CONFIG,
			emitOwnEvents: false,
			patchMessageBeforeSending: message => {
				message.imageMessage!.directPath = '/media/replacement'
				return message
			}
		})
		await sock.relayMessage(channel, sent!.message!, {})
		await sock.relayMessage(channel, sent!.message!, {})

		expect(sendNode.mock.calls[1]?.[0].attrs.media_id).toBeUndefined()
		expect(sendNode.mock.calls[2]?.[0].attrs.media_id).toBeUndefined()
	})

	it('drops the handle when the hook adds a URL the upload did not return', async () => {
		sock = makeMessagesSocket({
			...DEFAULT_CONNECTION_CONFIG,
			emitOwnEvents: false,
			patchMessageBeforeSending: message => ({
				imageMessage: { ...message.imageMessage, url: 'https://mmg.example.test/other' }
			})
		})

		await sock.sendMessage(channel, { image: media })

		expect(sendNode.mock.calls[0]?.[0].attrs.media_id).toBeUndefined()
	})

	it('relays media without media_id when there is no upload handle', async () => {
		await sock.relayMessage(channel, { imageMessage: { directPath } }, { messageId: 'relay-id' })
		expect(sendNode.mock.calls[0]?.[0].attrs).toEqual({ to: channel, id: 'relay-id', type: 'media' })
	})

	it('lets relayMessage callers override the upload handle and add stanza attributes', async () => {
		const sent = await sock.sendMessage(channel, { image: media })
		expect(sendNode.mock.calls[0]?.[0].attrs.media_id).toBe('upload-handle')
		await sock.relayMessage(channel, sent?.message ?? {}, {
			additionalAttributes: { media_id: 'relay-override', custom: 'value' }
		})
		expect(sendNode.mock.calls[1]?.[0].attrs).toMatchObject({ media_id: 'relay-override', custom: 'value' })
	})
})
