import { Boom } from '@hapi/boom'
import { jest } from '@jest/globals'
import EventEmitter from 'events'
import P from 'pino'
import { DEFAULT_CONNECTION_CONFIG } from '../../Defaults'
import type { CacheStore } from '../../Types'

type EncryptArgs = { jid: string; data: Uint8Array }
type EncryptResult = { type: 'pkmsg' | 'msg'; ciphertext: Uint8Array }

const mockEncryptMessage = jest.fn<(args: EncryptArgs) => Promise<EncryptResult>>()

jest.unstable_mockModule('../../Socket/newsletter', () => ({
	makeNewsletterSocket: () => ({
		ev: new EventEmitter(),
		authState: {
			creds: {
				me: { id: '1111111111@s.whatsapp.net', lid: '1111111111@lid', name: 'Me' }
			},
			keys: {}
		},
		messageMutex: { mutex: <T>(fn: () => Promise<T> | T) => Promise.resolve(fn()) },
		signalRepository: {
			encryptMessage: mockEncryptMessage,
			lidMapping: {
				getLIDForPN: jest.fn()
			}
		},
		upsertMessage: jest.fn(),
		query: jest.fn(),
		fetchPrivacySettings: jest.fn(),
		sendNode: jest.fn(),
		groupMetadata: jest.fn(),
		groupToggleEphemeral: jest.fn(),
		registerConnectionEndHandler: jest.fn(),
		ws: Object.assign(new EventEmitter(), { isOpen: true }),
		registerSocketEndHandler: jest.fn()
	})
}))

const { makeMessagesSocket } = await import('../../Socket/messages-send')

const createNoopCache = (): CacheStore => ({
	get: () => undefined,
	set: () => {},
	del: () => {},
	flushAll: () => {},
	close: () => {}
})

describe('createParticipantNodes', () => {
	const logger = P({ level: 'silent' })

	beforeEach(() => {
		jest.clearAllMocks()
	})

	it('gives timers a turn while a large recipient list is encrypted', async () => {
		const recipients = Array.from({ length: 60 }, (_, i) => `${1000 + i}@s.whatsapp.net`)
		let encrypted = 0
		let encryptedAtFirstTurn: number | undefined

		mockEncryptMessage.mockImplementation(async ({ jid }) => {
			// encryption holds the thread, as the real one does
			const until = performance.now() + 1
			while (performance.now() < until);
			encrypted++
			return { type: 'msg', ciphertext: Buffer.from(jid) }
		})

		const sock = makeMessagesSocket({
			...DEFAULT_CONNECTION_CONFIG,
			logger,
			userDevicesCache: createNoopCache(),
			enableRecentMessageCache: false
		})

		setImmediate(() => {
			encryptedAtFirstTurn = encrypted
		})

		const result = await sock.createParticipantNodes(recipients, { conversation: 'hello' })

		expect(encryptedAtFirstTurn).toBeLessThan(recipients.length)
		expect(result.nodes.map(n => n.attrs.jid)).toEqual(recipients)
		expect(result.shouldIncludeDeviceIdentity).toBe(false)
	})

	it('sets shouldIncludeDeviceIdentity when any participant uses pkmsg', async () => {
		mockEncryptMessage
			.mockResolvedValueOnce({ type: 'msg', ciphertext: Buffer.from('a') })
			.mockResolvedValueOnce({ type: 'pkmsg', ciphertext: Buffer.from('b') })

		const sock = makeMessagesSocket({
			...DEFAULT_CONNECTION_CONFIG,
			logger,
			userDevicesCache: createNoopCache(),
			enableRecentMessageCache: false
		})

		const result = await sock.createParticipantNodes(['1001@s.whatsapp.net', '1002@s.whatsapp.net'], {
			conversation: 'hi'
		})

		expect(result.shouldIncludeDeviceIdentity).toBe(true)
		expect(result.nodes).toHaveLength(2)
	})

	it('skips individual encryption failures and throws Boom 500 if all fail', async () => {
		mockEncryptMessage.mockRejectedValue(new Error('encrypt failed'))

		const sock = makeMessagesSocket({
			...DEFAULT_CONNECTION_CONFIG,
			logger,
			userDevicesCache: createNoopCache(),
			enableRecentMessageCache: false
		})

		await expect(sock.createParticipantNodes(['1001@s.whatsapp.net'], { conversation: 'hi' })).rejects.toMatchObject({
			output: { statusCode: 500 }
		})

		mockEncryptMessage
			.mockRejectedValueOnce(new Boom('session error'))
			.mockResolvedValueOnce({ type: 'msg', ciphertext: Buffer.from('ok') })

		const partial = await sock.createParticipantNodes(['1001@s.whatsapp.net', '1002@s.whatsapp.net'], {
			conversation: 'hi'
		})

		expect(partial.nodes).toHaveLength(1)
		expect(partial.nodes[0]?.attrs.jid).toBe('1002@s.whatsapp.net')
	})
})
