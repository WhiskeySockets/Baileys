import { jest } from '@jest/globals'
import { createHash } from 'node:crypto'
import { promises as dns } from 'node:dns'
import { EventEmitter } from 'node:events'
import { setImmediate } from 'node:timers/promises'
import { proto } from '../../../WAProto/index.js'
import {
	type AnyMessageContent,
	type MediaConnInfo,
	type WAMessage,
	type WAMessageKey,
	WAMessageStatus
} from '../../Types'
import { aesEncryptGCM, hkdf } from '../../Utils/crypto'
import { makeKeyedMutex } from '../../Utils/make-mutex'
import { type BinaryNode, getBinaryNodeChild, getBinaryNodeChildBuffer } from '../../WABinary'
import { uploadThroughFetch } from '../TestUtils/runtime'

const channel = '1234567890@newsletter'
const sendNode = jest.fn<(node: BinaryNode) => Promise<void>>()
const upsertMessage = jest.fn<(message: WAMessage, type: 'append') => Promise<void>>()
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
		messageMutex: makeKeyedMutex(),
		upsertMessage,
		ws: new EventEmitter(),
		signalRepository: { lidMapping: { getLIDForPN: jest.fn() } },
		refreshMediaConn: async () => mediaConn,
		getMediaHost: () => 'mmg.whatsapp.net',
		registerSocketEndHandler,
		registerConnectionEndHandler: jest.fn(),
		sendNode,
		messageSecretStore: { remember: jest.fn(), get: async () => undefined }
	})
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { makeMessagesRecvSocket } = await import('../../Socket/messages-recv')
const media = Buffer.from('newsletter media')
const hash = createHash('sha256').update(media).digest('base64url')
const directPath = '/media/example'

describe('publishing newsletter messages', () => {
	let sock: ReturnType<typeof makeMessagesRecvSocket>
	let fetchUpload: jest.SpiedFunction<typeof fetch>
	uploadThroughFetch()

	const acknowledge = (node: BinaryNode, attrs: BinaryNode['attrs'] = {}) => {
		sock.ws.emit('CB:ack,class:message', {
			tag: 'ack',
			attrs: { from: node.attrs.to!, id: node.attrs.id!, class: 'message', ...attrs }
		})
	}

	beforeEach(() => {
		fetchUpload = jest.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
			const body = await new Response(init?.body).arrayBuffer()
			expect(Buffer.from(body)).toEqual(media)
			return Response.json({ url: 'https://example.com/media', direct_path: directPath, handle: 'upload-handle' })
		})
		sendNode.mockImplementation(async node => acknowledge(node))
		sock = makeMessagesRecvSocket({ ...DEFAULT_CONNECTION_CONFIG, emitOwnEvents: false })
	})

	afterEach(() => {
		for (const [cleanup] of registerSocketEndHandler.mock.calls) {
			cleanup()
		}

		jest.clearAllMocks()
		jest.restoreAllMocks()
		jest.useRealTimers()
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
		// WA Web asks for a server thumbnail on channel images and videos only (WAWebMediaGatingUtils).
		const serverThumb = type === 'image' || type === 'video' ? '&server_thumb_gen=1' : ''
		expect(fetchUpload.mock.calls[0]?.[0]).toBe(
			`https://upload.example.test${path}/${hash}?auth=test-auth&token=${hash}${serverThumb}`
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

	it.each<[string, AnyMessageContent, 'imageMessage' | 'videoMessage']>([
		['image', { image: media }, 'imageMessage'],
		['video', { video: media }, 'videoMessage']
	])('publishes %s with the server-generated thumbnail', async (_type, content, key) => {
		const thumbnailSha256 = createHash('sha256').update('thumb').digest()
		fetchUpload.mockImplementation(async () =>
			Response.json({
				url: 'https://example.com/media',
				direct_path: directPath,
				handle: 'upload-handle',
				thumbnail_info: {
					thumbnail_direct_path: '/thumb/example',
					thumbnail_sha256: thumbnailSha256.toString('base64')
				}
			})
		)

		const sent = await sock.sendMessage(channel, content, { messageId: 'newsletter-id' })

		expect(sent?.message?.[key]?.thumbnailDirectPath).toBe('/thumb/example')
		expect(Buffer.from(sent?.message?.[key]?.thumbnailSha256 ?? [])).toEqual(thumbnailSha256)
	})

	it.each<[string, AnyMessageContent, BinaryNode | undefined]>([
		['text', { text: 'Channel update' }, undefined],
		[
			'poll',
			{ poll: { name: 'Next update?', values: ['Today', 'Tomorrow'] } },
			{ tag: 'meta', attrs: { polltype: 'creation', contenttype: 'text' } }
		],
		[
			'poll',
			{ poll: { name: 'Capital of France?', values: ['Lyon', 'Paris'], correctAnswer: 'Paris' } },
			{ tag: 'meta', attrs: { polltype: 'quiz_creation', contenttype: 'text' } }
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
		expect(sendNode.mock.calls).toEqual([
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
		expect(sendNode.mock.calls).toEqual([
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

		expect(sendNode).toHaveBeenCalledWith({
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
		sendNode.mockClear()
		await sock.sendMessage(channel, { delete: target }, { messageId: 'delete-id' })

		expect(fetchUpload).not.toHaveBeenCalled()
		expect(sendNode.mock.calls).toEqual([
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

		expect(sendNode).toHaveBeenCalledWith({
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

	it.each<[string, (target: WAMessageKey) => AnyMessageContent]>([
		['edit', target => ({ image: media, edit: target })],
		['revoke', target => ({ delete: target })]
	])(
		'rejects a channel %s with a key from another channel and accepts a key without a channel',
		async (_op, makeContent) => {
			const target = { id: 'original-id', server_id: '123' }
			await expect(
				sock.sendMessage(channel, makeContent({ ...target, remoteJid: '9876543210@newsletter' }))
			).rejects.toMatchObject({ output: { statusCode: 400 } })
			expect(fetchUpload).not.toHaveBeenCalled()
			expect(sendNode).not.toHaveBeenCalled()

			await expect(sock.sendMessage(channel, makeContent(target))).resolves.toBeDefined()
		}
	)

	it.each([undefined, ''])('rejects a channel revoke with server_id %p before sending', async serverId => {
		const target = { remoteJid: channel, id: 'original-id', server_id: serverId, fromMe: true }
		await expect(sock.sendMessage(channel, { delete: target })).rejects.toMatchObject({
			message: expect.stringContaining('Wait for the ACK or use the key from messages.update.'),
			output: { statusCode: 400 }
		})
		expect(sendNode).not.toHaveBeenCalled()
	})

	it('uses the publish ACK to update the post and delete it with the original sent key', async () => {
		const onUpdate = jest.fn()
		sock.ev.on('messages.update', onUpdate)

		sendNode.mockImplementationOnce(async () => {})
		const sent = await sock.sendMessage(channel, { text: 'Channel update' }, { messageId: 'post-id' })
		sendNode.mockClear()
		const key = sent!.key
		expect(key.server_id).toBeUndefined()
		await expect(sock.sendMessage(channel, { delete: key })).rejects.toMatchObject({
			output: { statusCode: 400 }
		})
		expect(sendNode).not.toHaveBeenCalled()

		sock.ws.emit('CB:ack,class:message', {
			tag: 'ack',
			attrs: { from: channel, class: 'message', id: 'post-id', server_id: '123', t: '1700000000' }
		})
		expect(onUpdate).toHaveBeenCalledWith([
			{ key, update: { key: { ...key, server_id: '123' }, status: WAMessageStatus.SERVER_ACK } }
		])
		expect(key.server_id).toBeUndefined()

		await expect(sock.sendMessage('9876543210@newsletter', { delete: key })).rejects.toMatchObject({
			output: { statusCode: 400 }
		})
		await expect(sock.sendMessage(channel, { delete: key })).resolves.toBeDefined()
		expect(sendNode).toHaveBeenCalledWith({
			tag: 'message',
			attrs: { to: channel, id: 'post-id', type: 'text', edit: '8' },
			content: [{ tag: 'plaintext', attrs: {} }]
		})
	})

	it('includes the server ID in the returned post when the ACK arrives during the send', async () => {
		sendNode.mockImplementationOnce(async node => {
			sock.ws.emit('CB:ack,class:message', {
				tag: 'ack',
				attrs: { from: channel, class: 'message', id: node.attrs.id!, server_id: '123', t: '1700000000' }
			})
		})

		await expect(
			sock.sendMessage(channel, { text: 'Channel update' }, { messageId: 'post-id' })
		).resolves.toMatchObject({
			key: { remoteJid: channel, id: 'post-id', fromMe: true, server_id: '123' },
			status: WAMessageStatus.SERVER_ACK
		})
	})

	it('does not return an earlier publish ACK when reusing a client message ID', async () => {
		const options = { messageId: 'post-id' }
		sendNode.mockImplementationOnce(async node => acknowledge(node, { server_id: '123' }))
		const first = await sock.sendMessage(channel, { text: 'First post' }, options)
		expect(first?.key.server_id).toBe('123')

		sendNode.mockImplementationOnce(async () => {})
		const second = await sock.sendMessage(channel, { text: 'Second post' }, options)
		expect(second?.key.server_id).toBeUndefined()
		expect(second?.status).toBe(WAMessageStatus.PENDING)
		await expect(sock.sendMessage(channel, { delete: second!.key })).rejects.toMatchObject({
			output: { statusCode: 400 }
		})
	})

	it.each<[string, string, (target: WAMessageKey) => AnyMessageContent]>([
		['edit', '3', target => ({ text: 'Edited update', edit: target })],
		['revoke', '8', target => ({ delete: target })]
	])('reports a rejected channel %s without failing the original post', async (_operation, edit, makeContent) => {
		const onUpdate = jest.fn()
		sock.ev.on('messages.update', onUpdate)
		const target = { remoteJid: channel, id: 'original-id', server_id: '123', fromMe: true }
		const attrs = { from: channel, class: 'message', id: target.id, error: '403' }
		sendNode.mockImplementationOnce(async node => {
			expect(node.attrs.id).toBe(target.id)
			acknowledge(node, { error: '403' })
		})

		await expect(sock.sendMessage(channel, makeContent(target))).rejects.toMatchObject({
			output: { statusCode: 403 }
		})
		sock.ws.emit('CB:ack,class:message', { tag: 'ack', attrs: { ...attrs, edit } })
		expect(onUpdate).not.toHaveBeenCalled()

		sock.ws.emit('CB:ack,class:message', { tag: 'ack', attrs })
		expect(onUpdate).toHaveBeenCalledWith([
			{
				key: { remoteJid: channel, fromMe: true, id: target.id },
				update: { status: WAMessageStatus.ERROR, messageStubParameters: ['403'] }
			}
		])
	})

	it('matches mutation ACKs by channel and client ID', async () => {
		const otherChannel = '9876543210@newsletter'
		const id = 'shared-id'
		sendNode.mockImplementation(async () => {})
		const first = sock.sendMessage(channel, { text: 'First edit', edit: { remoteJid: channel, id } })
		const second = sock.sendMessage(otherChannel, { text: 'Second edit', edit: { remoteJid: otherChannel, id } })
		const firstResult = expect(first).rejects.toMatchObject({ output: { statusCode: 403 } })
		const secondResult = expect(second).resolves.toBeDefined()
		await setImmediate()
		expect(sendNode.mock.calls.map(([node]) => node.attrs)).toEqual([
			expect.objectContaining({ to: channel, id, edit: '3' }),
			expect.objectContaining({ to: otherChannel, id, edit: '3' })
		])

		acknowledge(sendNode.mock.calls[1]![0])
		acknowledge(sendNode.mock.calls[0]![0], { error: '403' })
		await Promise.all([firstResult, secondResult])
	})

	it('waits for the original publish ACK before sending an edit', async () => {
		const onUpdate = jest.fn()
		sock.ev.on('messages.update', onUpdate)
		sendNode.mockImplementation(async () => {})
		const sent = await sock.sendMessage(channel, { text: 'Channel update' }, { messageId: 'post-id' })
		const edit = sock.sendMessage(channel, { text: 'Edited update', edit: sent!.key })
		const result = expect(edit).rejects.toMatchObject({ output: { statusCode: 403 } })
		await setImmediate()
		expect(sendNode).toHaveBeenCalledTimes(1)

		acknowledge(sendNode.mock.calls[0]![0], { server_id: '123' })
		await setImmediate()
		expect(onUpdate).toHaveBeenCalledWith([
			{ key: sent!.key, update: { key: { ...sent!.key, server_id: '123' }, status: WAMessageStatus.SERVER_ACK } }
		])
		expect(sendNode.mock.calls[1]?.[0].attrs).toMatchObject({ id: 'post-id', edit: '3' })

		acknowledge(sendNode.mock.calls[1]![0], { error: '403' })
		await result
		expect(onUpdate).toHaveBeenCalledTimes(1)
	})

	it('times out an edit without sending it while the publish ACK is outstanding', async () => {
		jest.useFakeTimers()
		const timeoutMs = 1000
		sock = makeMessagesRecvSocket({
			...DEFAULT_CONNECTION_CONFIG,
			defaultQueryTimeoutMs: timeoutMs,
			emitOwnEvents: false
		})
		sendNode.mockImplementationOnce(async () => {})
		const sent = await sock.sendMessage(channel, { text: 'Channel update' }, { messageId: 'post-id' })
		const result = expect(sock.sendMessage(channel, { text: 'Edited update', edit: sent!.key })).rejects.toMatchObject({
			output: { statusCode: 408 }
		})
		await setImmediate()
		await jest.advanceTimersByTimeAsync(timeoutMs)
		await result
		expect(sendNode).toHaveBeenCalledTimes(1)

		acknowledge(sendNode.mock.calls[0]![0], { server_id: '123' })
		await expect(sock.sendMessage(channel, { text: 'Edited update', edit: sent!.key })).resolves.toBeDefined()
		expect(sendNode).toHaveBeenCalledTimes(2)
	})

	it.each(['late ACK', 'expiry'])('holds a timed-out mutation until %s', async release => {
		jest.useFakeTimers()
		const timeoutMs = 1000
		sock = makeMessagesRecvSocket({
			...DEFAULT_CONNECTION_CONFIG,
			defaultQueryTimeoutMs: timeoutMs,
			emitOwnEvents: false
		})
		const onUpdate = jest.fn()
		sock.ev.on('messages.update', onUpdate)
		const edit = { remoteJid: channel, id: 'post-id' }
		sendNode.mockImplementationOnce(async () => {})
		const first = sock.sendMessage(channel, { text: 'First edit', edit })
		const result = expect(first).rejects.toMatchObject({ output: { statusCode: 408 } })
		await setImmediate()
		await jest.advanceTimersByTimeAsync(timeoutMs)
		await result

		await expect(sock.sendMessage(channel, { text: 'Second edit', edit })).rejects.toMatchObject({
			output: { statusCode: 409 }
		})
		expect(sendNode).toHaveBeenCalledTimes(1)
		if (release === 'late ACK') {
			acknowledge(sendNode.mock.calls[0]![0], { error: '403' })
		} else {
			await jest.advanceTimersByTimeAsync(timeoutMs)
		}

		expect(onUpdate).not.toHaveBeenCalled()
		await expect(sock.sendMessage(channel, { text: 'Second edit', edit })).resolves.toBeDefined()
		expect(sendNode).toHaveBeenCalledTimes(2)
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

	it('marks a subscriber-only location', async () => {
		await sock.sendMessage(
			channel,
			{ location: { degreesLatitude: 1, degreesLongitude: 2 } },
			{ messageId: 'newsletter-id', newsletterSubscriberOnly: true }
		)
		expect(sendNode).toHaveBeenCalledWith(
			expect.objectContaining({
				attrs: { to: channel, id: 'newsletter-id', type: 'media' },
				content: expect.arrayContaining([{ tag: 'meta', attrs: { is_wamo_sub: 'true' } }])
			})
		)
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
		['video', proto.MessageAssociation.AssociationType.HD_VIDEO_DUAL_UPLOAD, 'hd_video_dual_upload']
	] as const)('publishes a channel %s HD child after the parent ACK', async (variant, associationType, wireType) => {
		jest.useFakeTimers({ doNotFake: ['nextTick'] })
		sock = makeMessagesRecvSocket({
			...DEFAULT_CONNECTION_CONFIG,
			defaultQueryTimeoutMs: undefined,
			emitOwnEvents: false
		})
		const hd = Buffer.from('HD newsletter media')
		fetchUpload.mockImplementationOnce(async (_input, init) => {
			expect(Buffer.from(await new Response(init?.body).arrayBuffer())).toEqual(media)
			return Response.json({ url: 'https://example.com/standard', direct_path: '/standard', handle: 'standard-handle' })
		})
		fetchUpload.mockImplementationOnce(async (_input, init) => {
			expect(Buffer.from(await new Response(init?.body).arrayBuffer())).toEqual(hd)
			return Response.json({ url: 'https://example.com/hd', direct_path: '/hd', handle: 'hd-handle' })
		})
		sendNode.mockResolvedValueOnce(undefined)
		sendNode.mockImplementationOnce(async node => acknowledge(node, { server_id: '124' }))
		const sent = await sock.sendMessage(channel, variant === 'image' ? { image: media } : { video: media }, {
			messageId: 'parent'
		})
		const parent = sendNode.mock.calls[0]?.[0]
		expect(parent?.attrs).toMatchObject({ id: 'parent', media_id: 'standard-handle' })
		expect(getBinaryNodeChild(parent, 'meta')).toBeUndefined()

		// The existing channel retention window must not expire a potential parent in no-timeout mode.
		await jest.advanceTimersByTimeAsync(121_000)
		const association = { type: 'HD', parent: sent!.key } as const
		const sending =
			variant === 'image'
				? sock.sendMessage(channel, { image: hd, association })
				: sock.sendMessage(channel, { video: hd, association })
		await jest.advanceTimersByTimeAsync(121_000)
		try {
			expect(sendNode).toHaveBeenCalledTimes(1)
			expect(fetchUpload).toHaveBeenCalledTimes(1)
		} finally {
			acknowledge(parent!, { server_id: '123' })
		}

		const child = await sending
		expect(child?.key.server_id).toBe('124')
		expect(sendNode).toHaveBeenCalledTimes(2)
		const node = sendNode.mock.calls[1]?.[0]
		expect(node?.attrs).toMatchObject({ id: child?.key.id, media_id: 'hd-handle' })
		expect(getBinaryNodeChild(node, 'meta')?.attrs).toEqual({ message_association_type: wireType })
		expect(getBinaryNodeChild(node, 'plaintext')?.attrs.mediatype).toBe(variant)
		const message = proto.Message.decode(getBinaryNodeChildBuffer(node, 'plaintext')!)
		expect(message.associatedChildMessage).toBeFalsy()
		expect(message.messageContextInfo?.messageAssociation).toMatchObject({
			associationType,
			parentMessageKey: { remoteJid: channel, fromMe: true, id: 'parent' }
		})
	})

	it('publishes an image poll and an associated option image', async () => {
		const poll = await sock.sendMessage(channel, {
			poll: { name: 'Color?', values: ['Red'], contentType: 'IMAGE', optionImageHashes: [new Uint8Array(32)] }
		})
		const [parent] = sendNode.mock.calls[0]!
		expect(parent.attrs.type).toBe('poll')
		expect(getBinaryNodeChild(parent, 'meta')?.attrs).toEqual({ polltype: 'creation', contenttype: 'image' })
		expect(
			proto.Message.decode(getBinaryNodeChildBuffer(parent, 'plaintext')!).pollCreationMessageV3?.pollContentType
		).toBe(proto.Message.PollContentType.IMAGE)

		await sock.sendMessage(channel, {
			image: media,
			caption: 'Red',
			association: { type: 'MEDIA_POLL', parent: poll! }
		})
		expect(sendNode).toHaveBeenCalledTimes(2)
		const [child] = sendNode.mock.calls[1]!
		expect(child.attrs).toMatchObject({ type: 'media', media_id: 'upload-handle' })
		expect(getBinaryNodeChild(child, 'meta')?.attrs).toEqual({ message_association_type: 'media_poll' })
		expect(getBinaryNodeChild(child, 'plaintext')?.attrs).toEqual({ mediatype: 'image' })
		const { pollCreationOptionImageMessage, messageContextInfo } = proto.Message.decode(
			getBinaryNodeChildBuffer(child, 'plaintext')!
		)
		expect(pollCreationOptionImageMessage?.message?.imageMessage?.caption).toBe('Red')
		expect(messageContextInfo?.messageAssociation).toMatchObject({
			associationType: proto.MessageAssociation.AssociationType.MEDIA_POLL,
			parentMessageKey: { remoteJid: channel, id: poll?.key.id, fromMe: true }
		})
	})

	it('uses the poll type and content type from the patch hook', async () => {
		const patched: proto.IMessage = {
			pollCreationMessageV3: { name: 'Image poll', pollContentType: proto.Message.PollContentType.IMAGE }
		}
		sock = makeMessagesRecvSocket({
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
		sock = makeMessagesRecvSocket({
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
		sock = makeMessagesRecvSocket({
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

		sock = makeMessagesRecvSocket({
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
		sock = makeMessagesRecvSocket({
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

	it('sends a channel reaction stanza via sendMessage instead of plaintext', async () => {
		const target = { remoteJid: channel, id: 'post-id', server_id: '123', fromMe: false }
		const sent = await sock.sendMessage(channel, { react: { key: target, text: '👍' } }, { messageId: 'react-id' })

		expect(sendNode.mock.calls).toEqual([
			[
				{
					tag: 'message',
					attrs: { to: channel, id: 'react-id', type: 'reaction', server_id: '123' },
					content: [{ tag: 'reaction', attrs: { code: '👍' } }]
				}
			]
		])
		expect(sent?.status).toBe(WAMessageStatus.SERVER_ACK)
		expect(sent?.key.server_id).toBeUndefined()
	})

	it('revokes a channel reaction via sendMessage with edit="7" and empty reaction node', async () => {
		const target = { remoteJid: channel, id: 'post-id', server_id: '123', fromMe: false }
		await sock.sendMessage(channel, { react: { key: target, text: '' } }, { messageId: 'unreact-id' })

		expect(sendNode.mock.calls).toEqual([
			[
				{
					tag: 'message',
					attrs: { to: channel, id: 'unreact-id', type: 'reaction', server_id: '123', edit: '7' },
					content: [{ tag: 'reaction', attrs: {} }]
				}
			]
		])
	})

	it('resolves the cached server_id from a publish ACK when reacting via sendMessage', async () => {
		sendNode.mockImplementationOnce(async node => acknowledge(node, { server_id: '456' }))
		const sent = await sock.sendMessage(channel, { text: 'Channel post' }, { messageId: 'post-id' })
		sendNode.mockClear()

		await sock.sendMessage(
			channel,
			{ react: { key: { remoteJid: channel, id: sent!.key.id, fromMe: true }, text: '🔥' } },
			{ messageId: 'react-id' }
		)

		expect(sendNode).toHaveBeenCalledWith({
			tag: 'message',
			attrs: { to: channel, id: 'react-id', type: 'reaction', server_id: '456' },
			content: [{ tag: 'reaction', attrs: { code: '🔥' } }]
		})
	})

	it('uses the server ID of the post the patch hook reacts to', async () => {
		sock = makeMessagesRecvSocket({
			...DEFAULT_CONNECTION_CONFIG,
			emitOwnEvents: false,
			patchMessageBeforeSending: message =>
				message.reactionMessage
					? {
							...message,
							reactionMessage: {
								...message.reactionMessage,
								key: { remoteJid: channel, id: 'post-b', fromMe: true }
							}
						}
					: message
		})
		sendNode.mockImplementationOnce(async node => acknowledge(node, { server_id: '123' }))
		await sock.sendMessage(channel, { text: 'Post A' }, { messageId: 'post-a' })
		sendNode.mockImplementationOnce(async node => acknowledge(node, { server_id: '456' }))
		await sock.sendMessage(channel, { text: 'Post B' }, { messageId: 'post-b' })
		sendNode.mockClear()

		await sock.sendMessage(
			channel,
			{ react: { key: { remoteJid: channel, id: 'post-a', fromMe: true }, text: '🔥' } },
			{ messageId: 'react-id' }
		)

		expect(sendNode).toHaveBeenCalledWith({
			tag: 'message',
			attrs: { to: channel, id: 'react-id', type: 'reaction', server_id: '456' },
			content: [{ tag: 'reaction', attrs: { code: '🔥' } }]
		})
	})

	it('rejects a channel reaction without a server_id or from another channel before sending', async () => {
		const missingServerId: WAMessageKey = { remoteJid: channel, id: 'post-id' }
		await expect(sock.sendMessage(channel, { react: { key: missingServerId, text: '👍' } })).rejects.toMatchObject({
			output: { statusCode: 400 }
		})

		const otherChannelKey: WAMessageKey = { remoteJid: '9876543210@newsletter', id: 'post-id', server_id: '123' }
		await expect(sock.sendMessage(channel, { react: { key: otherChannelKey, text: '👍' } })).rejects.toMatchObject({
			output: { statusCode: 400 }
		})

		expect(sendNode).not.toHaveBeenCalled()
	})

	it('rejects sendMessage when the server returns an error ACK for a channel reaction', async () => {
		const onUpdate = jest.fn()
		sock.ev.on('messages.update', onUpdate)
		sendNode.mockImplementationOnce(async node => acknowledge(node, { error: '479' }))
		const target: WAMessageKey = { remoteJid: channel, id: 'post-id', server_id: '123' }

		await expect(
			sock.sendMessage(channel, { react: { key: target, text: '👍' } }, { messageId: 'react-id' })
		).rejects.toMatchObject({ output: { statusCode: 479 } })

		expect(onUpdate).not.toHaveBeenCalled()
	})

	it('publishes a channel text reply with quoted contextInfo', async () => {
		const quoted: WAMessage = {
			key: { remoteJid: channel, id: 'original-id', fromMe: true },
			message: { extendedTextMessage: { text: 'Original channel post' } }
		}
		await sock.sendMessage(channel, { text: 'Follow-up reply' }, { messageId: 'reply-id', quoted })

		expect(sendNode).toHaveBeenCalledTimes(1)
		const [stanza] = sendNode.mock.calls[0]!
		expect(stanza.attrs).toEqual({ to: channel, id: 'reply-id', type: 'text' })
		const decoded = proto.Message.decode(getBinaryNodeChildBuffer(stanza, 'plaintext')!)
		expect(decoded.extendedTextMessage?.text).toBe('Follow-up reply')
		expect(decoded.extendedTextMessage?.contextInfo).toMatchObject({
			stanzaId: 'original-id',
			participant: channel,
			quotedMessage: { extendedTextMessage: { text: 'Original channel post' } }
		})
		expect(decoded.extendedTextMessage?.contextInfo?.remoteJid).toBeFalsy()
	})

	it('publishes a new channel link preview post with type="media" and mediatype="url"', async () => {
		const url = 'https://example.test/post'
		const sent = await sock.sendMessage(
			channel,
			{ text: url, linkPreview: { 'canonical-url': url, 'matched-text': url, title: 'Channel link' } },
			{ messageId: 'url-id' }
		)

		expect(sendNode).toHaveBeenCalledWith({
			tag: 'message',
			attrs: { to: channel, id: 'url-id', type: 'media' },
			content: [
				{
					tag: 'plaintext',
					attrs: { mediatype: 'url' },
					content: proto.Message.encode(sent!.message!).finish()
				}
			]
		})
	})

	it('inherits the caller media upload timeout for a link-preview thumbnail', async () => {
		sock = makeMessagesRecvSocket({
			...DEFAULT_CONNECTION_CONFIG,
			emitOwnEvents: false,
			generateHighQualityLinkPreview: true,
			options: { dispatcher: {} }
		})
		const page = 'https://example.com/article'
		const image = 'https://example.com/image.png'
		const png = Buffer.from(
			'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
			'base64'
		)
		jest.spyOn(dns, 'lookup').mockResolvedValue([{ address: '93.184.215.14', family: 4 }] as never)
		const fetched: string[] = []
		fetchUpload.mockImplementation(async (input, init) => {
			const url = String(input)
			fetched.push(url)
			if (url === page) {
				return new Response(
					`<html><head><title>Article</title><meta property="og:title" content="Article">` +
						`<meta property="og:image" content="${image}"></head><body></body></html>`,
					{ headers: { 'content-type': 'text/html' } }
				)
			}

			if (url === image) {
				return new Response(png, { headers: { 'content-type': 'image/png' } })
			}

			// the thumbnail upload stalls until its deadline aborts it
			return new Promise((_resolve, reject) => {
				init?.signal?.addEventListener('abort', () => reject(new Error('Upload timeout')))
			})
		})

		const started = Date.now()
		const sent = await sock.sendMessage(channel, { text: page }, { messageId: 'preview-id', mediaUploadTimeoutMs: 50 })

		expect(Date.now() - started).toBeLessThan(1500)
		expect(fetched).toEqual([page, image, expect.stringContaining('upload.example.test')])
		expect(sent?.message?.extendedTextMessage?.title).toBe('Article')
		expect(sent?.message?.extendedTextMessage?.thumbnailDirectPath).toBeFalsy()
	})

	it('refuses a malformed directPath from a media re-upload', async () => {
		const mediaKey = Buffer.alloc(32, 7)
		const message: WAMessage = {
			key: { remoteJid: channel, id: 'pack-id', fromMe: true },
			message: { stickerPackMessage: { mediaKey, directPath: '/old-pack' } }
		}
		const iv = Buffer.alloc(12, 3)
		const notification = proto.MediaRetryNotification.encode({
			stanzaId: 'pack-id',
			directPath: '//evil.example/media',
			result: proto.MediaRetryNotification.ResultType.SUCCESS
		}).finish()
		const ciphertext = aesEncryptGCM(
			notification,
			hkdf(mediaKey, 32, { info: 'WhatsApp Media Retry Notification' }),
			iv,
			Buffer.from('pack-id')
		)
		const updates: unknown[] = []
		sock.ev.on('messages.update', update => updates.push(update))
		sendNode.mockImplementation(async () => {
			await setImmediate()
			sock.ev.emit('messages.media-update', [{ key: message.key, media: { ciphertext, iv } }] as never)
		})

		await expect(sock.updateMediaMessage(message)).rejects.toMatchObject({ output: { statusCode: 502 } })
		expect(message.message?.stickerPackMessage?.directPath).toBe('/old-pack')
		expect(updates).toHaveLength(0)
	})
	it.each([
		[
			'a sticker pack',
			{ stickerPackMessage: { mediaKey: Buffer.alloc(32, 7), directPath: '/old-pack' } },
			(message: WAMessage) => message.message?.stickerPackMessage?.directPath
		],
		[
			'a regular media message',
			{ imageMessage: { mediaKey: Buffer.alloc(32, 7), directPath: '/old-media', url: 'https://old.example/media' } },
			(message: WAMessage) => message.message?.imageMessage?.directPath
		]
	])('applies a valid directPath from a media re-upload of %s', async (_name, content, readDirectPath) => {
		const mediaKey = Buffer.alloc(32, 7)
		const message: WAMessage = {
			key: { remoteJid: channel, id: 'pack-id', fromMe: true },
			message: content
		}
		const iv = Buffer.alloc(12, 3)
		const notification = proto.MediaRetryNotification.encode({
			stanzaId: 'pack-id',
			directPath: '/new-media',
			result: proto.MediaRetryNotification.ResultType.SUCCESS
		}).finish()
		const ciphertext = aesEncryptGCM(
			notification,
			hkdf(mediaKey, 32, { info: 'WhatsApp Media Retry Notification' }),
			iv,
			Buffer.from('pack-id')
		)
		const updates: unknown[] = []
		sock.ev.on('messages.update', update => updates.push(update))
		sendNode.mockImplementation(async () => {
			await setImmediate()
			sock.ev.emit('messages.media-update', [{ key: message.key, media: { ciphertext, iv } }] as never)
		})

		const updated = await sock.updateMediaMessage(message)

		expect(readDirectPath(updated)).toBe('/new-media')
		expect(updates).toHaveLength(1)
	})
})
