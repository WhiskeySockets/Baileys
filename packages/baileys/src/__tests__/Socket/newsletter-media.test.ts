import { jest } from '@jest/globals'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { setImmediate } from 'node:timers/promises'
import { proto } from '../../../WAProto/index.js'
import { type AnyMessageContent, type MediaConnInfo, type WAMessageKey, WAMessageStatus } from '../../Types'
import { type BinaryNode, getBinaryNodeChild, getBinaryNodeChildBuffer } from '../../WABinary'

const channel = '1234567890@newsletter'
const query = jest.fn<(node: BinaryNode) => Promise<BinaryNode>>()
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
		authState: { creds: { me: { id: '1234567890@s.whatsapp.net' } }, keys: { get: async () => ({}) } },
		ev: new EventEmitter(),
		ws: new EventEmitter(),
		signalRepository: { lidMapping: { getLIDForPN: jest.fn() } },
		refreshMediaConn: async () => mediaConn,
		registerSocketEndHandler,
		registerConnectionEndHandler: jest.fn(),
		query,
		sendNode
	})
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { makeMessagesSocket } = await import('../../Socket/messages-send')
const { makeMessagesRecvSocket } = await import('../../Socket/messages-recv')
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
		query.mockImplementation(async node => ({ tag: 'ack', attrs: { ...node.attrs, class: 'message' } }))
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

	it('edits a text post using the original client ID when the server ID is absent', async () => {
		const edit = { remoteJid: channel, id: 'original-id', fromMe: true }
		await sock.sendMessage(channel, { text: 'Edited channel update', edit }, { messageId: 'edit-id' })

		expect(fetchUpload).not.toHaveBeenCalled()
		expect(query.mock.calls).toEqual([
			[
				{
					tag: 'message',
					attrs: { to: channel, id: 'original-id', type: 'text', edit: '3' },
					content: [
						{
							tag: 'plaintext',
							attrs: {},
							content: proto.Message.encode({ extendedTextMessage: { text: 'Edited channel update' } }).finish()
						}
					]
				}
			]
		])
	})

	it('edits an image post with media plaintext and no publish handle', async () => {
		const edit = { remoteJid: channel, id: 'original-id', server_id: '123', fromMe: true }
		const sent = await sock.sendMessage(
			channel,
			{ image: media, caption: 'Edited caption', edit },
			{ messageId: 'edit-id' }
		)
		const edited = sent?.message?.protocolMessage?.editedMessage
		expect(edited?.imageMessage).toMatchObject({ caption: 'Edited caption', directPath })
		expect(query.mock.calls).toEqual([
			[
				{
					tag: 'message',
					attrs: { to: channel, id: 'original-id', type: 'media', edit: '3' },
					content: [
						{
							tag: 'plaintext',
							attrs: { mediatype: 'image' },
							content: proto.Message.encode(edited!).finish()
						}
					]
				}
			]
		])
	})

	it('uses URL media plaintext and subscriber-only metadata for an edited link preview', async () => {
		const url = 'https://example.test/update'
		const edit = { remoteJid: channel, id: 'original-id', fromMe: true }
		const sent = await sock.sendMessage(
			channel,
			{ text: url, linkPreview: { 'canonical-url': url, 'matched-text': url, title: 'Edited update' }, edit },
			{ newsletterSubscriberOnly: true }
		)

		expect(query).toHaveBeenCalledWith({
			tag: 'message',
			attrs: { to: channel, id: 'original-id', type: 'media', edit: '3' },
			content: [
				{ tag: 'meta', attrs: { is_wamo_sub: 'true' } },
				{
					tag: 'plaintext',
					attrs: { mediatype: 'url' },
					content: proto.Message.encode(sent!.message!.protocolMessage!.editedMessage!).finish()
				}
			]
		})
	})

	it.each<[string, AnyMessageContent]>([
		['text', { text: 'Channel update' }],
		['media', { image: media }]
	])('deletes a %s post using text type and empty plaintext', async (_type, content) => {
		const original = await sock.sendMessage(channel, content, { messageId: 'original-id' })
		const target = { ...original!.key, server_id: '123' }
		fetchUpload.mockClear()
		await sock.sendMessage(channel, { delete: target }, { messageId: 'delete-id' })

		expect(fetchUpload).not.toHaveBeenCalled()
		expect(query.mock.calls).toEqual([
			[
				{
					tag: 'message',
					attrs: { to: channel, id: 'original-id', type: 'text', edit: '8' },
					content: [{ tag: 'plaintext', attrs: {} }]
				}
			]
		])
	})

	it('preserves subscriber-only metadata on a revoke', async () => {
		const target = { remoteJid: channel, id: 'original-id', server_id: '123', fromMe: true }
		await sock.sendMessage(channel, { delete: target }, { newsletterSubscriberOnly: true })

		expect(query).toHaveBeenCalledWith({
			tag: 'message',
			attrs: { to: channel, id: 'original-id', type: 'text', edit: '8' },
			content: [
				{ tag: 'meta', attrs: { is_wamo_sub: 'true' } },
				{ tag: 'plaintext', attrs: {} }
			]
		})
	})

	it.each<(target: WAMessageKey) => AnyMessageContent>([
		target => ({ image: media, edit: target }),
		target => ({ delete: target })
	])('requires the client ID before uploading or sending a channel mutation', async makeContent => {
		await expect(
			sock.sendMessage(channel, makeContent({ remoteJid: channel, server_id: '123' }))
		).rejects.toMatchObject({
			output: { statusCode: 400 }
		})
		expect(fetchUpload).not.toHaveBeenCalled()
		expect(sendNode).not.toHaveBeenCalled()
	})

	it.each([undefined, ''])('rejects a channel revoke with server_id %p before sending', async serverId => {
		const target = { remoteJid: channel, id: 'original-id', server_id: serverId, fromMe: true }
		await expect(sock.sendMessage(channel, { delete: target })).rejects.toMatchObject({
			message: expect.stringContaining('Wait for the ACK or use the key from messages.update.'),
			output: { statusCode: 400 }
		})
		expect(sendNode).not.toHaveBeenCalled()
		expect(query).not.toHaveBeenCalled()
	})

	it('uses the publish ACK to update the post and delete it with the original sent key', async () => {
		const recvSock = makeMessagesRecvSocket({ ...DEFAULT_CONNECTION_CONFIG, emitOwnEvents: false })
		const onUpdate = jest.fn()
		recvSock.ev.on('messages.update', onUpdate)

		const sent = await recvSock.sendMessage(channel, { text: 'Channel update' }, { messageId: 'post-id' })
		const key = sent!.key
		expect(key.server_id).toBeUndefined()
		await expect(recvSock.sendMessage(channel, { delete: key })).rejects.toMatchObject({
			output: { statusCode: 400 }
		})
		expect(query).not.toHaveBeenCalled()

		recvSock.ws.emit('CB:ack,class:message', {
			tag: 'ack',
			attrs: { from: channel, class: 'message', id: 'post-id', server_id: '123', t: '1700000000' }
		})
		expect(onUpdate).toHaveBeenCalledWith([
			{ key, update: { key: { ...key, server_id: '123' }, status: WAMessageStatus.SERVER_ACK } }
		])
		expect(key.server_id).toBeUndefined()

		await expect(recvSock.sendMessage('9876543210@newsletter', { delete: key })).rejects.toMatchObject({
			output: { statusCode: 400 }
		})
		await expect(recvSock.sendMessage(channel, { delete: key })).resolves.toBeDefined()
		expect(query).toHaveBeenCalledWith({
			tag: 'message',
			attrs: { to: channel, id: 'post-id', type: 'text', edit: '8' },
			content: [{ tag: 'plaintext', attrs: {} }]
		})
	})

	it('includes the server ID in the returned post when the ACK arrives during the send', async () => {
		const recvSock = makeMessagesRecvSocket({ ...DEFAULT_CONNECTION_CONFIG, emitOwnEvents: false })
		sendNode.mockImplementationOnce(async node => {
			recvSock.ws.emit('CB:ack,class:message', {
				tag: 'ack',
				attrs: { from: channel, class: 'message', id: node.attrs.id!, server_id: '123', t: '1700000000' }
			})
		})

		await expect(
			recvSock.sendMessage(channel, { text: 'Channel update' }, { messageId: 'post-id' })
		).resolves.toMatchObject({
			key: { remoteJid: channel, id: 'post-id', fromMe: true, server_id: '123' },
			status: WAMessageStatus.SERVER_ACK
		})
	})

	it.each<[string, string, (target: WAMessageKey) => AnyMessageContent]>([
		['edit', '3', target => ({ text: 'Edited update', edit: target })],
		['revoke', '8', target => ({ delete: target })]
	])('reports a rejected channel %s without failing the original post', async (_operation, edit, makeContent) => {
		const recvSock = makeMessagesRecvSocket({ ...DEFAULT_CONNECTION_CONFIG, emitOwnEvents: false })
		const onUpdate = jest.fn()
		recvSock.ev.on('messages.update', onUpdate)
		const target = { remoteJid: channel, id: 'original-id', server_id: '123', fromMe: true }
		const attrs = { from: channel, class: 'message', id: target.id, error: '403' }
		query.mockImplementationOnce(async node => {
			expect(node.attrs.id).toBe(target.id)
			const ack: BinaryNode = { tag: 'ack', attrs }
			recvSock.ws.emit('CB:ack,class:message', ack)
			return ack
		})

		await expect(recvSock.sendMessage(channel, makeContent(target))).rejects.toMatchObject({
			output: { statusCode: 403 }
		})
		recvSock.ws.emit('CB:ack,class:message', { tag: 'ack', attrs: { ...attrs, edit } })
		expect(onUpdate).not.toHaveBeenCalled()

		recvSock.ws.emit('CB:ack,class:message', { tag: 'ack', attrs })
		expect(onUpdate).toHaveBeenCalledWith([
			{
				key: { remoteJid: channel, fromMe: true, id: target.id },
				update: { status: WAMessageStatus.ERROR, messageStubParameters: ['403'] }
			}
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

	it.each([
		['image', proto.MessageAssociation.AssociationType.HD_IMAGE_DUAL_UPLOAD, 'hd_image_dual_upload'],
		['video', proto.MessageAssociation.AssociationType.HD_VIDEO_DUAL_UPLOAD, 'hd_video_dual_upload'],
		['hevc', proto.MessageAssociation.AssociationType.HEVC_VIDEO_DUAL_UPLOAD, 'hevc_video_dual_upload']
	] as const)(
		'publishes the %s HD pair with association metadata on the child',
		async (variant, associationType, wireType) => {
			const hd = Buffer.from('HD newsletter media')
			fetchUpload.mockImplementationOnce(async (_input, init) => {
				expect(Buffer.from(await new Response(init?.body).arrayBuffer())).toEqual(media)
				return Response.json({ direct_path: '/standard', handle: 'standard-handle' })
			})
			fetchUpload.mockImplementationOnce(async (_input, init) => {
				expect(Buffer.from(await new Response(init?.body).arrayBuffer())).toEqual(hd)
				return Response.json({ direct_path: '/hd', handle: 'hd-handle' })
			})
			const openHD = jest.fn(() => Readable.from(hd))
			const hdMedia = {
				get stream() {
					return openHD()
				}
			}
			const content: AnyMessageContent =
				variant === 'image'
					? { image: media, hd: { media: hdMedia } }
					: { video: media, hd: { media: hdMedia, codec: variant === 'hevc' ? 'hevc' : undefined } }
			const parentSent = new Promise<{ node: BinaryNode; acknowledge: () => void }>(resolve => {
				query.mockImplementationOnce(
					node =>
						new Promise(resolveAck => {
							resolve({
								node,
								acknowledge: () => resolveAck({ tag: 'ack', attrs: { ...node.attrs, class: 'message' } })
							})
						})
				)
			})
			const sending = sock.sendMessage(channel, content, { messageId: 'parent' })
			const { node: parent, acknowledge } = await Promise.race([
				parentSent,
				sending.then(() => {
					throw new Error('send completed without querying the parent')
				})
			])

			try {
				await setImmediate()
				expect(query).toHaveBeenCalledTimes(1)
				expect(openHD).not.toHaveBeenCalled()
			} finally {
				acknowledge()
				await sending
			}

			const sent = await sending
			expect(openHD).toHaveBeenCalledTimes(1)
			expect(query).toHaveBeenCalledTimes(2)
			expect(sendNode).not.toHaveBeenCalled()
			const child = query.mock.calls[1]?.[0]
			expect(parent?.attrs).toMatchObject({ id: 'parent', media_id: 'standard-handle' })
			expect(child?.attrs).toMatchObject({ id: sent?.hdMessage?.key.id, media_id: 'hd-handle' })
			expect(child?.attrs.id).not.toBe(parent?.attrs.id)
			expect(getBinaryNodeChild(parent, 'meta')).toBeUndefined()
			expect(getBinaryNodeChild(child, 'meta')?.attrs).toEqual({ message_association_type: wireType })
			expect(getBinaryNodeChild(child, 'plaintext')?.attrs.mediatype).toBe(variant === 'image' ? 'image' : 'video')
			const childMessage = proto.Message.decode(getBinaryNodeChildBuffer(child, 'plaintext')!)
			expect(childMessage.messageContextInfo?.messageAssociation).toMatchObject({
				associationType,
				parentMessageKey: { remoteJid: channel, fromMe: true, id: 'parent' }
			})
		}
	)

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
