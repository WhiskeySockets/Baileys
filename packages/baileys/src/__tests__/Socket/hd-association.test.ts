import { jest } from '@jest/globals'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { setImmediate } from 'node:timers/promises'
import P from 'pino'
import { proto } from '../../../WAProto/index.js'
import type { AnyMessageContent, MediaConnInfo, WAMessageKey } from '../../Types'
import { unpadRandomMax16 } from '../../Utils/generics'
import { type BinaryNode, getBinaryNodeChild, getBinaryNodeChildBuffer } from '../../WABinary'

const me = '11111:1@s.whatsapp.net'
const peer = '22222:0@s.whatsapp.net'
const group = '33333@g.us'
const standard = Buffer.from('standard media')
const hd = Buffer.from('HD media')
const { AssociationType } = proto.MessageAssociation
const sendNode = jest.fn<(node: BinaryNode) => Promise<void>>()
const registerConnectionEndHandler = jest.fn<(handler: () => void) => void>()
const registerSocketEndHandler = jest.fn<(handler: () => void) => void>()
const mediaConn: MediaConnInfo = {
	auth: 'test-auth',
	ttl: 60,
	hosts: [{ hostname: 'upload.example.test', maxContentLengthBytes: 1024 }],
	fetchDate: new Date()
}

jest.unstable_mockModule('../../Socket/newsletter', () => ({
	makeNewsletterSocket: () => ({
		authState: {
			creds: { me: { id: me } },
			keys: {
				get: async (type: string, ids: string[]) =>
					type === 'tctoken'
						? Object.fromEntries(ids.map(id => [id, { senderTimestamp: Math.floor(Date.now() / 1000) }]))
						: {},
				set: async () => {}
			}
		},
		groupMetadata: async () => ({ addressingMode: 'pn', participants: [] }),
		signalRepository: {
			lidMapping: { getLIDForPN: async () => null },
			validateSession: async () => ({ exists: true }),
			encryptMessage: async ({ data }: { data: Uint8Array }) => ({ type: 'msg', ciphertext: data }),
			encryptGroupMessage: async ({ data }: { data: Uint8Array }) => ({ ciphertext: data })
		},
		serverProps: {},
		ev: new EventEmitter(),
		ws: new EventEmitter(),
		refreshMediaConn: async () => mediaConn,
		registerSocketEndHandler,
		registerConnectionEndHandler,
		sendNode,
		messageSecretStore: { remember: jest.fn(), get: async () => undefined }
	})
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { makeMessagesRecvSocket } = await import('../../Socket/messages-recv')
const { downloadMediaMessage, getContentType, normalizeMessageContent } = await import('../../Utils/messages')

describe('sending associated messages', () => {
	let sock: ReturnType<typeof makeMessagesRecvSocket>
	let fetchUpload: jest.SpiedFunction<typeof fetch>
	let originalBunDescriptor: PropertyDescriptor | undefined

	const makeSocket = (defaultQueryTimeoutMs: number | undefined) =>
		makeMessagesRecvSocket({
			...DEFAULT_CONNECTION_CONFIG,
			defaultQueryTimeoutMs,
			emitOwnEvents: false,
			logger: P({ level: 'silent' })
		})

	const acknowledge = (from: string, id: string, attrs: BinaryNode['attrs'] = {}) => {
		sock.ws.emit('CB:ack,class:message', {
			tag: 'ack',
			attrs: { from, id, class: 'message', ...attrs }
		})
	}

	beforeEach(async () => {
		sendNode.mockResolvedValue(undefined)
		originalBunDescriptor = Object.getOwnPropertyDescriptor(process.versions, 'bun')
		Object.defineProperty(process.versions, 'bun', { value: 'test-runtime', configurable: true })
		fetchUpload = jest
			.spyOn(globalThis, 'fetch')
			.mockImplementation(async () => Response.json({ direct_path: '/test-media', handle: 'upload-handle' }))
		sock = makeSocket(DEFAULT_CONNECTION_CONFIG.defaultQueryTimeoutMs)
		await sock.userDevicesCache.set('11111', [])
	})

	afterEach(() => {
		for (const [cleanup] of registerSocketEndHandler.mock.calls) cleanup()
		jest.resetAllMocks()
		jest.restoreAllMocks()
		jest.useRealTimers()
		if (originalBunDescriptor) {
			Object.defineProperty(process.versions, 'bun', originalBunDescriptor)
		} else {
			delete (process.versions as { bun?: string }).bun
		}
	})

	it.each([
		[peer, 'image', AssociationType.HD_IMAGE_DUAL_UPLOAD],
		[group, 'image', AssociationType.HD_IMAGE_DUAL_UPLOAD],
		[group, 'video', AssociationType.HD_VIDEO_DUAL_UPLOAD]
	] as const)(
		'sends an %s %s child after its standard message is acknowledged',
		async (jid, variant, associationType) => {
			const parent = await sock.sendMessage(jid, variant === 'image' ? { image: standard } : { video: standard }, {
				messageId: 'parent'
			})
			expect(parent?.message?.messageContextInfo?.messageAssociation).toBeFalsy()
			expect(fetchUpload).toHaveBeenCalledTimes(1)
			expect(sendNode).toHaveBeenCalledTimes(1)

			const association = { type: 'HD', parent: parent!.key } as const
			const sending =
				variant === 'image'
					? sock.sendMessage(jid, { image: hd, association })
					: sock.sendMessage(jid, { video: hd, association })
			acknowledge('99999@g.us', 'parent')
			await setImmediate()
			try {
				expect(fetchUpload).toHaveBeenCalledTimes(1)
				expect(sendNode).toHaveBeenCalledTimes(1)
			} finally {
				acknowledge(jid, 'parent')
			}

			const sent = await sending
			expect(sent?.key.id).toBeTruthy()
			expect(fetchUpload).toHaveBeenCalledTimes(2)
			expect(sendNode).toHaveBeenCalledTimes(2)

			const node = sendNode.mock.calls[1]?.[0]
			expect(node?.attrs).toMatchObject({ to: jid, type: 'media', id: sent?.key.id })
			const container = jid === group ? node : getBinaryNodeChild(getBinaryNodeChild(node, 'participants'), 'to')
			expect(getBinaryNodeChild(container, 'enc')?.attrs.mediatype).toBe(variant)
			const bytes = getBinaryNodeChildBuffer(container, 'enc')
			const child = proto.Message.decode(unpadRandomMax16(bytes!))
			expect(child.messageContextInfo?.messageAssociation).toMatchObject({
				associationType,
				parentMessageKey: { remoteJid: jid, fromMe: true, id: 'parent' }
			})
			if (variant === 'image') {
				expect(child.associatedChildMessage?.message?.imageMessage?.directPath).toBe('/test-media')
				expect(getBinaryNodeChild(node, 'meta')?.attrs.message_association_type).toBe('hd_image_dual_upload')
			} else {
				expect(child.videoMessage?.directPath).toBe('/test-media')
				expect(getBinaryNodeChild(node, 'meta')).toBeUndefined()
			}
		}
	)

	it.each([
		['HEVC_VIDEO_DUAL_UPLOAD', AssociationType.HEVC_VIDEO_DUAL_UPLOAD],
		['AV1_VIDEO_DUAL_UPLOAD', 21],
		['STREAMED_HD_VIDEO_DUAL_UPLOAD', 22],
		['ORIGINAL_VIDEO_DUAL_UPLOAD', 23],
		['STREAMED_HEVC_VIDEO_DUAL_UPLOAD', 25]
	] as const)('writes %s on a video without wrapping it', async (type, associationType) => {
		const parent = { remoteJid: group, id: 'parent', fromMe: true }
		await sock.sendMessage(group, { video: hd, association: { type, parent } })

		const node = sendNode.mock.calls[0]?.[0]
		const bytes = getBinaryNodeChildBuffer(node, 'enc')
		const child = proto.Message.decode(unpadRandomMax16(bytes!))
		expect(child.videoMessage?.directPath).toBe('/test-media')
		expect(child.messageContextInfo?.messageAssociation).toMatchObject({ associationType, parentMessageKey: parent })
		expect(child.associatedChildMessage).toBeNull()
		expect(getBinaryNodeChild(node, 'meta')).toBeUndefined()
	})

	it('writes a BOT_PLUGIN association on text after its text parent is acknowledged', async () => {
		const parent = await sock.sendMessage(group, { text: 'parent' }, { messageId: 'parent' })
		expect(parent).toBeDefined()

		const sending = sock.sendMessage(group, {
			text: 'plugin reply',
			association: { type: 'BOT_PLUGIN', parent: parent! }
		})
		await setImmediate()
		try {
			expect(sendNode).toHaveBeenCalledTimes(1)
		} finally {
			acknowledge(group, 'parent')
		}

		await sending
		const node = sendNode.mock.calls[1]?.[0]
		const bytes = getBinaryNodeChildBuffer(node, 'enc')
		const child = proto.Message.decode(unpadRandomMax16(bytes!))
		expect(child.extendedTextMessage?.text).toBe('plugin reply')
		expect(child.messageContextInfo?.messageAssociation).toMatchObject({
			associationType: AssociationType.BOT_PLUGIN,
			parentMessageKey: { remoteJid: group, fromMe: true, id: 'parent' }
		})
		expect(child.associatedChildMessage).toBeNull()
		expect(getBinaryNodeChild(node, 'meta')).toBeUndefined()
	})

	it('sends one poll and one wrapped option image in separate calls', async () => {
		const imageHash = createHash('sha256').update(standard).digest()
		const parent = await sock.sendMessage(group, {
			poll: {
				name: 'Color?',
				values: ['Red'],
				contentType: 'IMAGE',
				optionImageHashes: [imageHash]
			}
		})
		expect(sendNode).toHaveBeenCalledTimes(1)
		const pollBytes = getBinaryNodeChildBuffer(sendNode.mock.calls[0]?.[0], 'enc')
		const poll = proto.Message.decode(unpadRandomMax16(pollBytes!))
		const optionHash = createHash('sha256')
			.update(createHash('sha256').update('Red').digest('hex') + imageHash.toString('base64'))
			.digest('hex')
		expect(poll.pollCreationMessageV3).toMatchObject({
			pollContentType: proto.Message.PollContentType.IMAGE,
			options: [{ optionName: 'Red', optionHash }]
		})

		acknowledge(group, parent!.key.id!)
		let uploaded: ArrayBuffer | undefined
		fetchUpload.mockImplementationOnce(async (_input, init) => {
			uploaded = await new Response(init?.body).arrayBuffer()
			return Response.json({ direct_path: '/test-media', handle: 'upload-handle' })
		})
		const sent = await sock.sendMessage(group, {
			image: standard,
			caption: 'Red',
			association: { type: 'MEDIA_POLL', parent: parent! }
		})
		expect(sendNode).toHaveBeenCalledTimes(2)
		const node = sendNode.mock.calls[1]?.[0]
		expect(node).toMatchObject({ tag: 'message', attrs: { type: 'media', id: sent?.key.id } })
		expect(getBinaryNodeChild(node, 'enc')?.attrs.mediatype).toBe('image')

		const bytes = getBinaryNodeChildBuffer(node, 'enc')
		const child = proto.Message.decode(unpadRandomMax16(bytes!))
		const inner = child.pollCreationOptionImageMessage?.message
		expect(Object.keys(child).sort()).toEqual(['messageContextInfo', 'pollCreationOptionImageMessage'])
		expect(Object.keys(inner!)).toEqual(['imageMessage'])
		expect(child.messageContextInfo).toMatchObject({
			messageSecret: expect.any(Uint8Array),
			messageAssociation: { associationType: AssociationType.MEDIA_POLL, parentMessageKey: parent!.key }
		})
		expect(normalizeMessageContent(child)?.imageMessage).toMatchObject({ directPath: '/test-media', caption: 'Red' })
		expect(getContentType(child)).toBe('pollCreationOptionImageMessage')

		expect(uploaded?.byteLength).toBeGreaterThan(0)
		fetchUpload.mockResolvedValueOnce(new Response(uploaded))
		await expect(downloadMediaMessage({ ...sent!, message: child }, 'buffer', {})).resolves.toEqual(standard)
	})

	it.each([
		[undefined, null],
		['TEXT', proto.Message.PollContentType.TEXT]
	] as const)('preserves the poll content type for %s', async (contentType, wireValue) => {
		await sock.sendMessage(group, { poll: { name: 'Color?', values: ['Red'], contentType } })
		const bytes = getBinaryNodeChildBuffer(sendNode.mock.calls[0]?.[0], 'enc')
		const poll = proto.Message.decode(unpadRandomMax16(bytes!)).pollCreationMessage
		expect(poll?.pollContentType).toBe(wireValue)
	})

	it.each([
		{ contentType: 'IMAGE' as const },
		{ contentType: 'IMAGE' as const, optionImageHashes: [] },
		{ optionImageHashes: [new Uint8Array(32)] }
	])('rejects an image poll without one digest per option: %o', async options => {
		await expect(
			sock.sendMessage(group, { poll: { name: 'Color?', values: ['Red'], ...options } })
		).rejects.toMatchObject({
			output: { statusCode: 400 }
		})
		expect(sendNode).not.toHaveBeenCalled()
	})

	it.each([{ text: 'Red' }, { video: standard }])('rejects a non-image option before sending', async content => {
		await expect(
			sock.sendMessage(group, { ...content, association: { type: 'MEDIA_POLL', parent: { id: 'poll' } } })
		).rejects.toMatchObject({ output: { statusCode: 400 } })
		expect(sendNode).not.toHaveBeenCalled()
		expect(fetchUpload).not.toHaveBeenCalled()
	})

	it('puts the same MEDIA_ALBUM association on the wire for either option', async () => {
		const album = await sock.sendMessage(
			group,
			{ album: { expectedImageCount: 2, expectedVideoCount: 0 } },
			{ messageId: 'album' }
		)
		const parent = album!.key
		await sock.sendMessage(group, { image: standard, albumParentKey: parent })
		await sock.sendMessage(group, { image: standard, association: { type: 'MEDIA_ALBUM', parent } })

		expect(sendNode).toHaveBeenCalledTimes(3)
		const [legacy, explicit] = sendNode.mock.calls.slice(1).map(([node]) => {
			const bytes = getBinaryNodeChildBuffer(node, 'enc')
			const child = proto.Message.decode(unpadRandomMax16(bytes!))
			expect(getBinaryNodeChild(node, 'enc')?.attrs.mediatype).toBe('image')
			expect(child.imageMessage?.directPath).toBe('/test-media')
			return proto.MessageAssociation.encode(child.messageContextInfo!.messageAssociation!).finish()
		})
		expect(explicit).toEqual(legacy)
		expect(proto.MessageAssociation.decode(legacy!)).toMatchObject({
			associationType: AssociationType.MEDIA_ALBUM,
			parentMessageKey: parent
		})
	})

	it('rejects using both albumParentKey and association', async () => {
		const parent = { remoteJid: group, id: 'album', fromMe: true }
		await expect(
			sock.sendMessage(group, { image: standard, albumParentKey: parent, association: { type: 'MEDIA_ALBUM', parent } })
		).rejects.toMatchObject({ output: { statusCode: 400 } })
		expect(sendNode).not.toHaveBeenCalled()
		expect(fetchUpload).not.toHaveBeenCalled()
	})

	it.each([undefined, 0])('keeps waiting for a parent ACK with a query timeout of %s', async timeout => {
		jest.useFakeTimers({ doNotFake: ['nextTick'] })
		sock = makeSocket(timeout)
		const parent = await sock.sendMessage(group, { image: standard }, { messageId: 'parent' })
		const sending = sock.sendMessage(group, { image: hd, association: { type: 'HD', parent: parent!.key } })
		try {
			await jest.advanceTimersByTimeAsync(120_001)
			expect(sendNode).toHaveBeenCalledTimes(1)
			expect(fetchUpload).toHaveBeenCalledTimes(1)
		} finally {
			acknowledge(group, 'parent')
		}

		await sending
		expect(sendNode).toHaveBeenCalledTimes(2)
	})

	it('keeps a child waiting past the parent entry retention until its own deadline', async () => {
		jest.useFakeTimers({ doNotFake: ['nextTick'] })
		sock = makeSocket(100)
		const parent = await sock.sendMessage(group, { image: standard }, { messageId: 'parent' })
		await jest.advanceTimersByTimeAsync(150)
		const sending = sock.sendMessage(group, { image: hd, association: { type: 'HD', parent: parent!.key } })
		await jest.advanceTimersByTimeAsync(60)
		acknowledge(group, 'parent')

		await expect(sending).resolves.toBeDefined()
		expect(sendNode).toHaveBeenCalledTimes(2)
	})

	it('rejects a child waiting without a timeout when the connection closes', async () => {
		sock = makeSocket(undefined)
		const parent = await sock.sendMessage(group, { image: standard }, { messageId: 'parent' })
		const sending = sock.sendMessage(group, { image: hd, association: { type: 'HD', parent: parent!.key } })
		const result = expect(sending).rejects.toMatchObject({ message: 'Connection Closed' })
		for (const [close] of registerConnectionEndHandler.mock.calls) close()

		await result
		expect(sendNode).toHaveBeenCalledTimes(1)
		expect(fetchUpload).toHaveBeenCalledTimes(1)
	})

	it.each([
		['HD', { text: 'text' }, 'image or video'],
		['HD_IMAGE_DUAL_UPLOAD', { video: hd }, 'image'],
		['ORIGINAL_IMAGE_DUAL_UPLOAD', { video: hd }, 'image'],
		['HD_VIDEO_DUAL_UPLOAD', { image: hd }, 'video'],
		['HEVC_VIDEO_DUAL_UPLOAD', { image: hd }, 'video'],
		['AV1_VIDEO_DUAL_UPLOAD', { image: hd }, 'video'],
		['STREAMED_HD_VIDEO_DUAL_UPLOAD', { image: hd }, 'video'],
		['ORIGINAL_VIDEO_DUAL_UPLOAD', { image: hd }, 'video'],
		['STREAMED_HEVC_VIDEO_DUAL_UPLOAD', { image: hd }, 'video']
	] as const)('rejects a mismatched %s association', async (type, content, expectedContent) => {
		const parent = { remoteJid: group, id: 'parent' }
		await expect(sock.sendMessage(group, { ...content, association: { type, parent } })).rejects.toMatchObject({
			message: `Association type ${type} requires ${expectedContent} content`,
			output: { statusCode: 400 }
		})
		expect(fetchUpload).not.toHaveBeenCalled()
		expect(sendNode).not.toHaveBeenCalled()
	})

	it.each(['foreign', 'acknowledged'])('sends immediately for a %s parent key', async origin => {
		const key: WAMessageKey = { remoteJid: group, id: 'parent', fromMe: true }
		let sendCount = 1
		if (origin === 'acknowledged') {
			await sock.sendMessage(group, { image: standard }, { messageId: 'parent' })
			acknowledge(group, 'parent')
			sendCount++
		}

		const sent = await sock.sendMessage(group, { image: hd, association: { type: 'HD', parent: key } })
		expect(sent?.message?.messageContextInfo?.messageAssociation?.parentMessageKey).toEqual(key)
		expect(sendNode).toHaveBeenCalledTimes(sendCount)
	})

	it.each([undefined, '400'])('rejects the HD child if the parent ACK fails with %s', async error => {
		jest.useFakeTimers({ doNotFake: ['nextTick'] })
		sock = makeSocket(100)
		await sock.sendMessage(group, { image: standard }, { messageId: 'parent' })
		const result = expect(
			sock.sendMessage(group, {
				image: hd,
				association: { type: 'HD', parent: { remoteJid: group, id: 'parent', fromMe: true } }
			})
		).rejects.toMatchObject({ output: { statusCode: error ? 400 : 408 } })
		if (error) {
			acknowledge(group, 'parent', { error })
		} else {
			await jest.advanceTimersByTimeAsync(100)
		}

		await result
		expect(sendNode).toHaveBeenCalledTimes(1)
		expect(fetchUpload).toHaveBeenCalledTimes(1)
	})

	const association = { type: 'HD', parent: { remoteJid: group, id: 'parent' } } as const
	it.each<[string, string, AnyMessageContent, boolean]>([
		['view-once', group, { image: hd, association, viewOnce: true }, false],
		['view-once v2', group, { image: hd, association, viewOnceV2: true }, false],
		['view-once v2 extension', group, { video: hd, association, viewOnceV2Extension: true }, false],
		[
			'view-once v2 HEVC',
			group,
			{ video: hd, association: { type: 'HEVC_VIDEO_DUAL_UPLOAD', parent: association.parent }, viewOnceV2: true },
			false
		],
		['video note', group, { video: hd, association, ptv: true }, false],
		['GIF', group, { video: hd, association, gifPlayback: true }, false],
		['edit', '1234567890@newsletter', { image: hd, association, edit: association.parent }, false],
		['status', 'status@broadcast', { image: hd, association }, false],
		['broadcast JID', '12345@broadcast', { image: hd, association }, false],
		['broadcast option', group, { video: hd, association }, true]
	])('rejects an HD child with %s before uploading', async (_name, jid, content, broadcast) => {
		await expect(sock.sendMessage(jid, content, { broadcast })).rejects.toMatchObject({ output: { statusCode: 400 } })
		expect(fetchUpload).not.toHaveBeenCalled()
		expect(sendNode).not.toHaveBeenCalled()
	})
})
