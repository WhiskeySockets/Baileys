import { jest } from '@jest/globals'
import { EventEmitter } from 'node:events'
import P from 'pino'
import type { AnyMessageContent, MiscMessageGenerationOptions } from '../../Types'
import { type BinaryNode, getBinaryNodeChild } from '../../WABinary'

const me = '11111:1@s.whatsapp.net'
const meLid = '99999:1@lid'
const peerChat = '22222@s.whatsapp.net'
const group = '33333@g.us'
const sendNode = jest.fn<(node: BinaryNode) => Promise<void>>()
const registerSocketEndHandler = jest.fn<(handler: () => void) => void>()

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
			encryptMessage: async ({ data }: { data: Uint8Array }) => ({ type: 'msg', ciphertext: data }),
			encryptGroupMessage: async ({ data }: { data: Uint8Array }) => ({ ciphertext: data })
		},
		serverProps: {},
		ev: new EventEmitter(),
		ws: new EventEmitter(),
		refreshMediaConn: async () => ({ auth: 'a', ttl: 60, hosts: [], fetchDate: new Date() }),
		registerSocketEndHandler,
		registerConnectionEndHandler: jest.fn(),
		sendNode,
		messageSecretStore: { remember: jest.fn(), forget: jest.fn(), get: async () => undefined }
	})
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { makeMessagesRecvSocket } = await import('../../Socket/messages-recv')

describe('details of the sent stanza', () => {
	let sock: ReturnType<typeof makeMessagesRecvSocket>

	beforeEach(async () => {
		sendNode.mockResolvedValue(undefined)
		sock = makeMessagesRecvSocket({
			...DEFAULT_CONNECTION_CONFIG,
			emitOwnEvents: false,
			logger: P({ level: 'silent' })
		})
		await sock.userDevicesCache.set('11111@s.whatsapp.net', [])
		await sock.userDevicesCache.set('99999@lid', [])
		await sock.userDevicesCache.set(peerChat, [{ user: '22222', server: 's.whatsapp.net', device: 0 }])
		await sock.userDevicesCache.set('11111@lid', [{ user: '11111', server: 'lid', device: 0 }])
	})

	afterEach(() => {
		for (const [cleanup] of registerSocketEndHandler.mock.calls) cleanup()
		jest.resetAllMocks()
	})

	const send = async (jid: string, content: AnyMessageContent, options?: MiscMessageGenerationOptions) => {
		const before = sendNode.mock.calls.length
		const sending = sock.sendMessage(jid, content, options)
		for (let i = 0; i < 100 && sendNode.mock.calls.length === before; i++) {
			await new Promise(resolve => setImmediate(resolve))
		}

		const node = sendNode.mock.calls.at(-1)?.[0]
		if (node) {
			sock.ws.emit('CB:ack,class:message', { tag: 'ack', attrs: { from: jid, id: node.attrs.id!, class: 'message' } })
		}

		const message = await sending
		return { node: node!, message: message! }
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
})
