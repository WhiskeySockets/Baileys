import { jest } from '@jest/globals'
import { EventEmitter } from 'node:events'
import P from 'pino'
import { proto } from '../../../WAProto/index.js'
import type { AnyMessageContent, MediaConnInfo } from '../../Types'
import { unpadRandomMax16 } from '../../Utils/generics'
import { type BinaryNode, getBinaryNodeChild, getBinaryNodeChildBuffer } from '../../WABinary'

const me = '11111:1@s.whatsapp.net'
const peer = '22222:0@s.whatsapp.net'
const group = '33333@g.us'
const channel = '1234567890@newsletter'
const media = Buffer.from('album media')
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

/** The group encryption mock passes the padded protobuf through as the ciphertext */
const decodeGroupMessage = (node: BinaryNode) => {
	const bytes = getBinaryNodeChildBuffer(node, 'enc')
	return proto.Message.decode(unpadRandomMax16(bytes!))
}

describe('sending keep, quiz and album messages', () => {
	let sock: ReturnType<typeof makeMessagesRecvSocket>
	let fetchUpload: jest.SpiedFunction<typeof fetch>
	let originalBunDescriptor: PropertyDescriptor | undefined

	beforeEach(async () => {
		sendNode.mockResolvedValue(undefined)
		originalBunDescriptor = Object.getOwnPropertyDescriptor(process.versions, 'bun')
		Object.defineProperty(process.versions, 'bun', { value: 'test-runtime', configurable: true })
		fetchUpload = jest
			.spyOn(globalThis, 'fetch')
			.mockImplementation(async () => Response.json({ direct_path: '/test-media', handle: 'upload-handle' }))
		sock = makeMessagesRecvSocket({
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

	it('sends a keep for my own group message with edit 7 and the add_on meta', async () => {
		const sent = await sock.sendMessage(group, {
			keep: { remoteJid: group, fromMe: true, id: 'TARGET' },
			type: proto.KeepType.KEEP_FOR_ALL
		})

		expect(sent?.message?.keepInChatMessage).toMatchObject({
			key: { remoteJid: group, fromMe: true, id: 'TARGET' },
			keepType: proto.KeepType.KEEP_FOR_ALL
		})
		expect(sendNode).toHaveBeenCalledTimes(1)
		const node = sendNode.mock.calls[0]![0]
		expect(node.attrs).toMatchObject({ to: group, edit: '7' })
		expect(getBinaryNodeChild(node, 'meta')?.attrs).toEqual({ content_type: 'add_on' })
		expect(getBinaryNodeChild(node, 'enc')?.attrs['decrypt-fail']).toBe('hide')
		expect(decodeGroupMessage(node).keepInChatMessage).toMatchObject({
			key: { remoteJid: group, fromMe: true, id: 'TARGET' },
			keepType: proto.KeepType.KEEP_FOR_ALL
		})
	})

	it('sends a keep for someone else\'s group message with edit 8', async () => {
		await sock.sendMessage(group, {
			keep: { remoteJid: group, fromMe: false, participant: peer, id: 'TARGET' },
			type: proto.KeepType.UNDO_KEEP_FOR_ALL
		})

		const node = sendNode.mock.calls[0]![0]
		expect(node.attrs).toMatchObject({ to: group, edit: '8' })
		expect(getBinaryNodeChild(node, 'meta')?.attrs).toEqual({ content_type: 'add_on' })
	})

	it('publishes a quiz poll to a channel with the quiz_creation meta', async () => {
		const sent = await sock.sendMessage(channel, {
			poll: { name: 'Capital?', values: ['Paris', 'Rome'], quiz: { correctAnswer: 'Paris' } }
		})

		expect(sent?.message?.pollCreationMessageV5).toMatchObject({
			name: 'Capital?',
			pollType: proto.Message.PollType.QUIZ,
			correctAnswer: { optionName: 'Paris' },
			selectableOptionsCount: 1
		})
		expect(sendNode).toHaveBeenCalledTimes(1)
		const node = sendNode.mock.calls[0]![0]
		expect(node.attrs).toMatchObject({ to: channel, type: 'poll' })
		expect(getBinaryNodeChild(node, 'meta')?.attrs).toEqual({ polltype: 'quiz_creation', contenttype: 'text' })
		const plaintext = getBinaryNodeChildBuffer(node, 'plaintext')
		expect(proto.Message.decode(plaintext!).pollCreationMessageV5).toMatchObject({
			pollType: proto.Message.PollType.QUIZ,
			correctAnswer: { optionName: 'Paris' }
		})
	})

	it('keeps the creation meta for a regular channel poll', async () => {
		await sock.sendMessage(channel, { poll: { name: 'Next update?', values: ['Today', 'Tomorrow'] } })

		const node = sendNode.mock.calls[0]![0]
		expect(getBinaryNodeChild(node, 'meta')?.attrs).toEqual({ polltype: 'creation', contenttype: 'text' })
	})

	it('rejects a quiz poll outside a channel before sending anything', async () => {
		await expect(
			sock.sendMessage(group, {
				poll: { name: 'Capital?', values: ['Paris', 'Rome'], quiz: { correctAnswer: 'Paris' } }
			})
		).rejects.toMatchObject({ output: { statusCode: 400 } })
		expect(sendNode).not.toHaveBeenCalled()
	})

	it('sends an album parent and its children in one call and returns the parent', async () => {
		const parent = await sock.sendMessage(
			group,
			{
				albumMedia: [{ image: media, caption: 'one' }, { video: media }, { image: media, caption: 'three' }]
			},
			{ messageId: 'album-parent' }
		)

		expect(parent?.key.id).toBe('album-parent')
		expect(parent?.message?.albumMessage).toMatchObject({ expectedImageCount: 2, expectedVideoCount: 1 })
		expect(sendNode).toHaveBeenCalledTimes(4)
		expect(fetchUpload).toHaveBeenCalledTimes(3)

		const nodes = sendNode.mock.calls.map(call => call[0])
		expect(nodes.map(node => node.attrs.to)).toEqual([group, group, group, group])
		const parentMessage = decodeGroupMessage(nodes[0]!)
		expect(parentMessage.albumMessage).toMatchObject({ expectedImageCount: 2, expectedVideoCount: 1 })
		expect(parentMessage.messageContextInfo?.messageAssociation).toBeFalsy()

		const children = nodes.slice(1).map(decodeGroupMessage)
		expect(children[0]?.imageMessage?.caption).toBe('one')
		expect(children[1]?.videoMessage).toBeTruthy()
		expect(children[2]?.imageMessage?.caption).toBe('three')
		for (const child of children) {
			expect(child.messageContextInfo?.messageAssociation).toMatchObject({
				associationType: AssociationType.MEDIA_ALBUM,
				parentMessageKey: { remoteJid: group, fromMe: true, id: 'album-parent' }
			})
		}

		const ids = nodes.map(node => node.attrs.id)
		expect(new Set(ids).size).toBe(ids.length)
	})

	it('waits albumDelayMs between album children', async () => {
		const started = Date.now()
		await sock.sendMessage(group, { albumMedia: [{ image: media }, { image: media }], albumDelayMs: 40 })

		expect(Date.now() - started).toBeGreaterThanOrEqual(35)
		expect(sendNode).toHaveBeenCalledTimes(3)
	})

	it.each([
		['fewer than two items', { albumMedia: [{ image: media }] }],
		['an empty album', { albumMedia: [] }],
		['a negative delay', { albumMedia: [{ image: media }, { image: media }], albumDelayMs: -1 }]
	] as [string, AnyMessageContent][])('rejects an album with %s before sending anything', async (_name, content) => {
		await expect(sock.sendMessage(group, content)).rejects.toMatchObject({ output: { statusCode: 400 } })
		expect(sendNode).not.toHaveBeenCalled()
		expect(fetchUpload).not.toHaveBeenCalled()
	})

	it('rejects a non-media album child before the parent is sent', async () => {
		const content = {
			albumMedia: [{ image: media }, { text: 'not media' }]
		} as unknown as AnyMessageContent

		await expect(sock.sendMessage(group, content)).rejects.toMatchObject({ output: { statusCode: 400 } })
		expect(sendNode).not.toHaveBeenCalled()
		expect(fetchUpload).not.toHaveBeenCalled()
	})

	it('stops the album when a child fails, after the parent and earlier children', async () => {
		let uploads = 0
		fetchUpload.mockImplementation(async () => {
			uploads++
			if (uploads === 2) {
				throw new Error('upload failed')
			}

			return Response.json({ direct_path: '/test-media', handle: 'upload-handle' })
		})

		await expect(
			sock.sendMessage(group, { albumMedia: [{ image: media }, { image: media }, { image: media }] })
		).rejects.toThrow()

		// parent and the first child went out, the third child was never attempted
		expect(sendNode).toHaveBeenCalledTimes(2)
		expect(uploads).toBe(2)
	})
})
