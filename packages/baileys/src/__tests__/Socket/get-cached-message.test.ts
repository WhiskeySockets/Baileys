import { jest } from '@jest/globals'
import { EventEmitter } from 'node:events'
import P from 'pino'
import { proto } from '../../../WAProto/index.js'
import type { WAMessageKey } from '../../Types'
import type { BinaryNode } from '../../WABinary'

const me = '11111:1@s.whatsapp.net'
const peer = '22222@s.whatsapp.net'
const sendNode = jest.fn<(node: BinaryNode) => Promise<void>>()
const registerConnectionEndHandler = jest.fn<(handler: () => void) => void>()
const registerSocketEndHandler = jest.fn<(handler: () => void) => void>()
const getMessage = jest.fn<(key: WAMessageKey) => Promise<proto.IMessage | undefined>>()

jest.unstable_mockModule('../../Socket/newsletter', () => ({
	makeNewsletterSocket: () => ({
		authState: {
			creds: { me: { id: me } },
			keys: {
				get: async () => ({}),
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
		refreshMediaConn: async () => ({ auth: 'test-auth', ttl: 60, hosts: [], fetchDate: new Date() }),
		registerSocketEndHandler,
		registerConnectionEndHandler,
		sendNode,
		messageSecretStore: { remember: jest.fn(), get: async () => undefined }
	})
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { makeMessagesRecvSocket } = await import('../../Socket/messages-recv')

const makeSocket = (enableRecentMessageCache = true) =>
	makeMessagesRecvSocket({
		...DEFAULT_CONNECTION_CONFIG,
		emitOwnEvents: false,
		enableRecentMessageCache,
		logger: P({ level: 'silent' }),
		getMessage
	})

describe('getCachedMessage', () => {
	beforeEach(() => {
		getMessage.mockReset()
		sendNode.mockReset()
	})

	afterEach(() => {
		for (const [cleanup] of registerSocketEndHandler.mock.calls) cleanup()
		registerSocketEndHandler.mockClear()
	})

	it('returns the retry cache hit without calling getMessage', async () => {
		const sock = makeSocket()
		const message = { conversation: 'cached' }
		sock.messageRetryManager!.addRecentMessage(peer, 'MSG_1', message)
		const markRetrySuccess = jest.spyOn(sock.messageRetryManager!, 'markRetrySuccess')

		await expect(sock.getCachedMessage({ remoteJid: peer, fromMe: true, id: 'MSG_1' })).resolves.toBe(message)

		expect(getMessage).not.toHaveBeenCalled()
		// a lookup is not a successful retry: the cache entry stays for a later retry request
		expect(markRetrySuccess).not.toHaveBeenCalled()
		expect(sock.messageRetryManager!.getRecentMessage(peer, 'MSG_1')?.message).toBe(message)
		await expect(sock.getCachedMessage({ remoteJid: peer, fromMe: true, id: 'MSG_1' })).resolves.toBe(message)
	})

	it('falls back to getMessage on a cache miss without marking the retry successful', async () => {
		const sock = makeSocket()
		const message = { conversation: 'stored' }
		getMessage.mockResolvedValueOnce(message)
		const markRetrySuccess = jest.spyOn(sock.messageRetryManager!, 'markRetrySuccess')
		const key = { remoteJid: peer, fromMe: true, id: 'MSG_2' }

		await expect(sock.getCachedMessage(key)).resolves.toBe(message)

		expect(getMessage).toHaveBeenCalledWith(key)
		expect(markRetrySuccess).not.toHaveBeenCalled()
	})

	it('returns undefined when neither the cache nor getMessage has the message', async () => {
		const sock = makeSocket()
		getMessage.mockResolvedValueOnce(undefined)
		const markRetrySuccess = jest.spyOn(sock.messageRetryManager!, 'markRetrySuccess')

		await expect(sock.getCachedMessage({ remoteJid: peer, fromMe: true, id: 'MSG_3' })).resolves.toBeUndefined()

		expect(getMessage).toHaveBeenCalledTimes(1)
		expect(markRetrySuccess).not.toHaveBeenCalled()
	})

	it('goes straight to getMessage when the recent message cache is disabled', async () => {
		const sock = makeSocket(false)
		expect(sock.messageRetryManager).toBeNull()
		const message = { conversation: 'stored' }
		getMessage.mockResolvedValueOnce(message)
		const key = { remoteJid: peer, fromMe: true, id: 'MSG_4' }

		await expect(sock.getCachedMessage(key)).resolves.toBe(message)
		expect(getMessage).toHaveBeenCalledWith(key)
	})
})
