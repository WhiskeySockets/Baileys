import { jest } from '@jest/globals'
import { EventEmitter } from 'node:events'
import P from 'pino'
import type { proto } from 'protococktail'
import type {
	AnyMessageContent,
	MiscMessageGenerationOptions,
	NativeFlowButton,
	NativeFlowOptions,
	SocketConfig
} from '../../Types'
import { WAMessageAddressingMode } from '../../Types'
import { makeEventBuffer } from '../../Utils/event-buffer'
import { makeKeyedMutex } from '../../Utils/make-mutex'
import { type BinaryNode, getBinaryNodeChild, getBinaryNodeChildren } from '../../WABinary'

const me = '11111:1@s.whatsapp.net'
const meLid = '99999:1@lid'
const peerChat = '22222@s.whatsapp.net'
const group = '33333@g.us'
const sendNode = jest.fn<(node: BinaryNode) => Promise<void>>()
const registerSocketEndHandler = jest.fn<(handler: () => void) => void>()
const registerConnectionEndHandler = jest.fn<(handler: () => void) => void>()

jest.unstable_mockModule('../../Socket/newsletter', () => ({
	makeNewsletterSocket: () => ({
		authState: {
			creds: { me: { id: me, lid: meLid } },
			keys: {
				get: async (type: string, ids: string[]) =>
					type === 'tctoken'
						? Object.fromEntries(ids.map(id => [id, { senderTimestamp: Math.floor(Date.now() / 1000) }]))
						: {},
				set: async () => {},
				transaction: async (work: () => Promise<unknown>) => work()
			}
		},
		groupMetadata: async () => ({ addressingMode: 'pn', participants: [] }),
		signalRepository: {
			lidMapping: { getLIDForPN: async () => null, getPNForLID: async () => null },
			validateSession: async () => ({ exists: true }),
			getSessionInfo: async () => undefined,
			jidToSignalProtocolAddress: (jid: string) => jid,
			encryptMessage: async ({ data }: { data: Uint8Array }) => ({ type: 'msg', ciphertext: data }),
			encryptGroupMessage: async ({ data }: { data: Uint8Array }) => ({ ciphertext: data })
		},
		serverProps: {},
		ev: makeEventBuffer(P({ level: 'silent' })),
		ws: new EventEmitter(),
		refreshMediaConn: async () => ({ auth: 'a', ttl: 60, hosts: [], fetchDate: new Date() }),
		messageMutex: makeKeyedMutex(),
		receiptMutex: makeKeyedMutex(),
		notificationMutex: makeKeyedMutex(),
		learnUsernames: () => {},
		onUnexpectedError: (err: Error) => {
			throw err
		},
		registerSocketEndHandler,
		registerConnectionEndHandler,
		sendNode,
		messageSecretStore: { remember: jest.fn(), forget: jest.fn(), get: async () => undefined }
	})
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { makeMessagesRecvSocket } = await import('../../Socket/messages-recv')

describe('details of the sent stanza', () => {
	let sock: ReturnType<typeof makeMessagesRecvSocket>

	const makeSock = async (config: Partial<SocketConfig> = {}) => {
		sendNode.mockResolvedValue(undefined)
		sock = makeMessagesRecvSocket({
			...DEFAULT_CONNECTION_CONFIG,
			...config,
			emitOwnEvents: false,
			logger: P({ level: process.env.L ?? 'silent' })
		})
		await sock.userDevicesCache.set('11111@s.whatsapp.net', [])
		await sock.userDevicesCache.set('99999@lid', [])
		await sock.userDevicesCache.set(peerChat, [{ user: '22222', server: 's.whatsapp.net', device: 0 }])
		await sock.userDevicesCache.set('11111@lid', [{ user: '11111', server: 'lid', device: 0 }])
	}

	beforeEach(() => makeSock())

	afterEach(() => {
		for (const [cleanup] of registerConnectionEndHandler.mock.calls) cleanup()
		for (const [cleanup] of registerSocketEndHandler.mock.calls) cleanup()
		jest.resetAllMocks()
	})

	const send = async (jid: string, content: AnyMessageContent, options?: MiscMessageGenerationOptions) => {
		const before = sendNode.mock.calls.length
		const sending = sock.sendMessage(jid, content, options)
		let failed = false
		sending.catch(() => (failed = true))
		for (let i = 0; i < 100 && !failed && sendNode.mock.calls.length === before; i++) {
			await new Promise(resolve => setImmediate(resolve))
		}

		const node = sendNode.mock.calls.at(-1)?.[0]
		if (node) {
			sock.ws.emit('CB:ack,class:message', { tag: 'ack', attrs: { from: jid, id: node.attrs.id!, class: 'message' } })
		}

		const message = await sending
		return { node: node!, message: message! }
	}

	/** A device asks for a message again; resolves with the stanza of the resend */
	const requestAgain = async (jid: string, id: string, participant?: string) => {
		const before = sendNode.mock.calls.length
		sock.ws.emit('CB:receipt', {
			tag: 'receipt',
			attrs: { id, from: jid, type: 'retry', t: '1700000000', ...(participant ? { participant } : {}) },
			content: [
				{ tag: 'retry', attrs: { count: '1', id, t: '1700000000', v: '1' } },
				{ tag: 'registration', attrs: {}, content: Buffer.from([0, 0, 0, 1]) }
			]
		})
		const resend = () => sendNode.mock.calls.slice(before).find(([node]) => node.tag === 'message')?.[0]
		for (let i = 0; i < 500 && !resend(); i++) {
			await new Promise(resolve => setImmediate(resolve))
		}

		return resend()
	}

	describe('reporting token', () => {
		it.each([peerChat, group])('goes with a text to %s', async jid => {
			const { node } = await send(jid, { text: 'hello' })
			expect(getBinaryNodeChild(node, 'reporting')).toBeDefined()
		})

		it.each([peerChat, group])('does not go with a revoke in %s', async jid => {
			const { node } = await send(jid, { delete: { remoteJid: jid, fromMe: true, id: 'SENT' } })
			expect(node.attrs.edit).toBe('7')
			expect(getBinaryNodeChild(node, 'reporting')).toBeUndefined()
		})

		it('goes with an edit', async () => {
			const { node } = await send(peerChat, { text: 'new', edit: { remoteJid: peerChat, fromMe: true, id: 'SENT' } })
			expect(getBinaryNodeChild(node, 'reporting')).toBeDefined()
		})

		it.each(['11111@s.whatsapp.net', '99999@lid'])('does not go to the chat with yourself (%s)', async jid => {
			const { node, message } = await send(jid, { text: 'note' })
			expect(getBinaryNodeChild(node, 'reporting')).toBeUndefined()
			// replies to the note still need its secret
			expect(message.message?.messageContextInfo?.messageSecret).toHaveLength(32)
		})

		it('goes to a LID that shares its digits with your phone number', async () => {
			const { node } = await send('11111@lid', { text: 'hello' })
			expect(getBinaryNodeChild(node, 'reporting')).toBeDefined()
		})
	})
	describe('nativeFlow.bizMode', () => {
		const order = { name: 'review_and_pay', params: { reference_id: 'A1' } }
		const pay = (jid: string, bizMode: NativeFlowOptions['bizMode'], buttons: NativeFlowButton[] = [order]) =>
			send(jid, { interactive: { body: 'Order', nativeFlow: { buttons, bizMode } } })
		const bizOf = (node: BinaryNode | undefined) => getBinaryNodeChildren(node, 'biz')

		const merchant = [{ tag: 'biz', attrs: { native_flow_name: 'order_details' } }]
		const nested = (name: string, attrs: Record<string, string> = {}) => [
			{
				tag: 'biz',
				attrs: {},
				content: [
					{
						tag: 'interactive',
						attrs: { type: 'native_flow', v: '1' },
						content: [{ tag: 'native_flow', attrs: { ...attrs, name } }]
					}
				]
			}
		]

		it.each([peerChat, group])('merchant names the flow in an attribute, also when sent again (%s)', async jid => {
			const { node } = await pay(jid, 'merchant')
			expect(bizOf(node)).toEqual(merchant)

			const again = await requestAgain(jid, node.attrs.id!, jid === group ? peerChat : undefined)
			expect(again?.attrs.id).toBe(node.attrs.id)
			expect(bizOf(again)).toEqual(merchant)
		})

		it.each([
			['order_details', order],
			['payment_info', { name: 'payment_info', params: {} }]
		])('interactive names %s in a nested node', async (name, button) => {
			const { node } = await pay(peerChat, 'interactive', [button])
			expect(bizOf(node)).toEqual(nested(name))
		})

		it.each([undefined, 'compat' as const])('keeps the mixed name with %s', async bizMode => {
			const { node } = await pay(peerChat, bizMode)
			expect(bizOf(node)).toEqual(nested('mixed', { v: '9' }))
		})

		it('takes the name from the first button and keeps the order', async () => {
			const link: NativeFlowButton = { type: 'cta_url', text: 'Open', url: 'https://example.com' }
			const { node, message } = await pay(peerChat, 'merchant', [order, link])
			expect(bizOf(node)).toEqual(merchant)
			expect(message.message?.interactiveMessage?.nativeFlowMessage?.buttons?.map(b => b.name)).toEqual([
				'review_and_pay',
				'cta_url'
			])
			// WhatsApp Web shows no order button after another one
			await expect(pay(peerChat, 'merchant', [link, order])).rejects.toMatchObject({ output: { statusCode: 400 } })
		})

		it.each([
			['an unknown flow', [{ name: 'made_up' }]],
			['a name every object has', [{ name: 'constructor' }]],
			['no button', []]
		])('refuses %s instead of naming it', async (_, buttons) => {
			await expect(pay(peerChat, 'interactive', buttons)).rejects.toMatchObject({ output: { statusCode: 400 } })
			expect(sendNode).not.toHaveBeenCalled()
		})
	})
	describe('wrapped media', () => {
		const relay = async (message: proto.IMessage) => {
			await sock.relayMessage(peerChat, message, { messageId: 'MEDIA' })
			const node = sendNode.mock.calls.at(-1)![0]
			const to = getBinaryNodeChild(getBinaryNodeChild(node, 'participants'), 'to')
			return { node, enc: getBinaryNodeChild(to, 'enc') }
		}

		it('sends a document with a caption as a document', async () => {
			const { node, enc } = await relay({
				documentWithCaptionMessage: { message: { documentMessage: { caption: 'report' } } }
			})
			expect(node.attrs.type).toBe('media')
			expect(enc?.attrs.mediatype).toBe('document')
		})

		it('marks a voice note that plays once', async () => {
			const { node, enc } = await relay({
				viewOnceMessageV2Extension: { message: { audioMessage: { ptt: true, viewOnce: true } } }
			})
			expect(node.attrs.type).toBe('media')
			expect(enc?.attrs.mediatype).toBe('ptt')
			expect(getBinaryNodeChild(node, 'meta')?.attrs).toEqual({ view_once: 'true' })
		})
	})
	describe('quotes and group mentions', () => {
		const ownGroupMessage = {
			key: { remoteJid: group, fromMe: true, id: 'SENT' },
			message: { conversation: 'mine' }
		}
		const quotedParticipant = async () => {
			const { message } = await send(group, { text: 'reply' }, { quoted: ownGroupMessage })
			return message.message?.extendedTextMessage?.contextInfo?.participant
		}

		it('names you by LID when the cache says the group uses LIDs', async () => {
			const cachedGroupMetadata = jest.fn(async () => ({
				id: group,
				subject: 'G',
				owner: undefined,
				participants: [],
				addressingMode: WAMessageAddressingMode.LID
			}))
			await makeSock({ cachedGroupMetadata })
			expect(await quotedParticipant()).toBe('99999@lid')
			expect(ownGroupMessage.key).toEqual({ remoteJid: group, fromMe: true, id: 'SENT' })
		})

		it('names you by phone number when nothing is known about the group', async () => {
			expect(await quotedParticipant()).toBe('11111@s.whatsapp.net')
		})

		it('sends a text that mentions a group as a text', async () => {
			const { node } = await send(peerChat, {
				text: 'see @120363000000000000@g.us',
				groupMentions: [{ groupJid: '120363000000000000@g.us', groupSubject: 'Team' }]
			})
			expect(node.attrs.type).toBe('text')
		})
	})
	describe('caption edits', () => {
		const key = { remoteJid: peerChat, fromMe: true, id: 'SENT' }
		const editCaption = { key, mediaType: 'image' as const, caption: 'new' }

		it.each([peerChat, group])('go out as an edit without a file (%s)', async jid => {
			const { node, message } = await send(jid, { editCaption: { ...editCaption, key: { ...key, remoteJid: jid } } })
			expect(node.attrs.edit).toBe('1')
			expect(node.attrs.id).not.toBe('SENT')
			expect(message.message?.protocolMessage?.editedMessage?.imageMessage?.caption).toBe('new')
		})

		it('are refused in channels', async () => {
			await expect(send('123@newsletter', { editCaption })).rejects.toMatchObject({ output: { statusCode: 400 } })
			expect(sendNode).not.toHaveBeenCalled()
		})
	})
})
