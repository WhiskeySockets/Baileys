import { jest } from '@jest/globals'
import P from 'pino'
import sharp from 'sharp'
import { proto } from '../../../WAProto/index.js'
import type { AnyMessageContent, MediaConnInfo } from '../../Types'
import { unpadRandomMax16 } from '../../Utils/generics'
import { type BinaryNode, getBinaryNodeChild, getBinaryNodeChildBuffer } from '../../WABinary'

const me = '11111:1@s.whatsapp.net'
const peer = '22222:0@s.whatsapp.net'
const group = '33333@g.us'
const standard = Buffer.from('standard media')
const hd = Buffer.from('HD media')
const { AssociationType } = proto.MessageAssociation
const sendNode = jest.fn<(node: BinaryNode) => Promise<void>>()
const query = jest.fn<(node: BinaryNode) => Promise<BinaryNode>>()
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
		refreshMediaConn: async () => mediaConn,
		registerSocketEndHandler,
		registerConnectionEndHandler: jest.fn(),
		query,
		sendNode
	})
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { makeMessagesSocket } = await import('../../Socket/messages-send')
const { normalizeMessageContent } = await import('../../Utils/messages')

const ack = (node: BinaryNode): BinaryNode => ({ tag: 'ack', attrs: { ...node.attrs, class: 'message' } })

describe('sending an HD pair', () => {
	let sock: ReturnType<typeof makeMessagesSocket>
	let fetchUpload: jest.SpiedFunction<typeof fetch>
	let originalBunDescriptor: PropertyDescriptor | undefined

	beforeEach(async () => {
		query.mockImplementation(async node => ack(node))
		originalBunDescriptor = Object.getOwnPropertyDescriptor(process.versions, 'bun')
		Object.defineProperty(process.versions, 'bun', { value: 'test-runtime', configurable: true })
		fetchUpload = jest
			.spyOn(globalThis, 'fetch')
			.mockImplementation(async () => Response.json({ direct_path: '/test-media', handle: 'upload-handle' }))
		sock = makeMessagesSocket({
			...DEFAULT_CONNECTION_CONFIG,
			emitOwnEvents: false,
			logger: P({ level: 'silent' })
		})
		await sock.userDevicesCache.set('11111', [])
	})

	afterEach(() => {
		for (const [cleanup] of registerSocketEndHandler.mock.calls) cleanup()
		jest.resetAllMocks()
		jest.restoreAllMocks()
		if (originalBunDescriptor) {
			Object.defineProperty(process.versions, 'bun', originalBunDescriptor)
		} else {
			delete (process.versions as { bun?: string }).bun
		}
	})

	it.each([
		[peer, 'image', AssociationType.HD_IMAGE_DUAL_UPLOAD],
		[group, 'image', AssociationType.HD_IMAGE_DUAL_UPLOAD],
		[group, 'video', AssociationType.HD_VIDEO_DUAL_UPLOAD],
		[group, 'hevc', AssociationType.HEVC_VIDEO_DUAL_UPLOAD]
	] as const)('sends a standard copy followed by its %s %s child', async (jid, variant, associationType) => {
		const content: AnyMessageContent =
			variant === 'image'
				? { image: standard, caption: 'Photo', hd: { media: hd } }
				: { video: standard, caption: 'Video', hd: { media: hd, codec: variant === 'hevc' ? 'hevc' : undefined } }

		query.mockImplementationOnce(async node => {
			expect(fetchUpload).toHaveBeenCalledTimes(1)
			return ack(node)
		})
		const sent = await sock.sendMessage(jid, content, { messageId: 'parent' })
		expect(sent?.hdMessage?.key.id).toBeTruthy()
		expect(sent?.hdMessage?.key.id).not.toBe('parent')
		expect(query).toHaveBeenCalledTimes(2)
		expect(fetchUpload).toHaveBeenCalledTimes(2)
		expect(sendNode).not.toHaveBeenCalled()

		const mediaType = variant === 'image' ? 'image' : 'video'
		const decode = (node?: BinaryNode) => {
			expect(node?.attrs).toMatchObject({ to: jid, type: 'media' })
			const container = jid === group ? node : getBinaryNodeChild(getBinaryNodeChild(node, 'participants'), 'to')
			expect(getBinaryNodeChild(container, 'enc')?.attrs.mediatype).toBe(mediaType)
			const bytes = getBinaryNodeChildBuffer(container, 'enc')
			return proto.Message.decode(unpadRandomMax16(bytes!))
		}

		const first = query.mock.calls[0]?.[0]
		const second = query.mock.calls[1]?.[0]
		const parent = decode(first)
		const child = decode(second)
		expect(first?.attrs.id).toBe('parent')
		expect(second?.attrs.id).toBe(sent?.hdMessage?.key.id)
		expect(parent.messageContextInfo?.messageAssociation).toBeFalsy()
		expect(child.messageContextInfo?.messageAssociation).toMatchObject({
			associationType,
			parentMessageKey: { remoteJid: jid, fromMe: true, id: 'parent' }
		})
		expect((parent.imageMessage ?? parent.videoMessage)?.caption).toBe(content.caption)
		const inner = normalizeMessageContent(child)
		expect((inner?.imageMessage ?? inner?.videoMessage)?.caption).toBeFalsy()
		if (variant === 'image') {
			expect(child.associatedChildMessage?.message?.imageMessage).toBeTruthy()
			expect(getBinaryNodeChild(second, 'meta')?.attrs.message_association_type).toBe('hd_image_dual_upload')
		} else {
			expect(child.videoMessage?.directPath).toBe('/test-media')
			expect(getBinaryNodeChild(second, 'meta')).toBeUndefined()
		}
	})

	it('keeps the default image send on the single-message path', async () => {
		const sent = await sock.sendMessage(group, { image: standard })
		expect(sent?.message?.imageMessage).toBeTruthy()
		expect(sent?.hdMessage).toBeUndefined()
		expect(fetchUpload).toHaveBeenCalledTimes(1)
		expect(sendNode).toHaveBeenCalledTimes(1)
		expect(query).not.toHaveBeenCalled()
	})

	it('does not send the HD copy when the parent is rejected', async () => {
		query.mockImplementationOnce(async node => ({ ...ack(node), attrs: { ...ack(node).attrs, error: '400' } }))
		await expect(sock.sendMessage(group, { image: standard, hd: { media: hd } })).rejects.toThrow(
			'Server rejected the message'
		)
		expect(query).toHaveBeenCalledTimes(1)
		expect(fetchUpload).toHaveBeenCalledTimes(1)
	})

	it('returns the acknowledged parent if its HD copy is rejected', async () => {
		query.mockImplementationOnce(async node => ack(node))
		query.mockImplementationOnce(async node => ({ ...ack(node), attrs: { ...ack(node).attrs, error: '400' } }))
		const sent = await sock.sendMessage(group, { image: standard, hd: { media: hd } }, { messageId: 'parent' })
		expect(sent?.key.id).toBe('parent')
		expect(sent?.hdMessage).toBeUndefined()
		expect(query).toHaveBeenCalledTimes(2)
	})

	it('downscales the standard image when hd is true', async () => {
		const original = await sharp({
			create: { width: 1000, height: 2000, channels: 3, background: 'blue' }
		})
			.jpeg()
			.toBuffer()
		const sent = await sock.sendMessage(group, { image: original, hd: true })
		expect(sent?.message?.imageMessage).toMatchObject({ width: 800, height: 1600 })
		expect(sent?.hdMessage?.message?.associatedChildMessage?.message?.imageMessage).toMatchObject({
			width: 1000,
			height: 2000
		})
	})
})
