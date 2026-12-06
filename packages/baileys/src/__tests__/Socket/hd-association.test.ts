import { jest } from '@jest/globals'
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
		registerConnectionEndHandler: jest.fn(),
		sendNode
	})
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { makeMessagesRecvSocket } = await import('../../Socket/messages-recv')

describe('sending an HD child', () => {
	let sock: ReturnType<typeof makeMessagesRecvSocket>
	let fetchUpload: jest.SpiedFunction<typeof fetch>
	let originalBunDescriptor: PropertyDescriptor | undefined

	const makeSocket = (defaultQueryTimeoutMs = DEFAULT_CONNECTION_CONFIG.defaultQueryTimeoutMs) =>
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
		sock = makeSocket()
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
