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
		registerSocketEndHandler: jest.fn()
	})
}))

const { PARTICIPANT_ENCRYPTION_BATCH_SIZE, makeMessagesSocket, mapInBatches } = await import(
	'../../Socket/messages-send'
)

const createNoopCache = (): CacheStore => ({
	get: () => undefined,
	set: () => {},
	del: () => {},
	flushAll: () => {},
	close: () => {}
})

describe('mapInBatches', () => {
	it('preserves item order and bounds concurrency to batchSize', async () => {
		let inFlight = 0
		let maxInFlight = 0
		const items = Array.from({ length: 12 }, (_, idx) => idx)

		const result = await mapInBatches(
			items,
			async item => {
				inFlight++
				maxInFlight = Math.max(maxInFlight, inFlight)
				await new Promise<void>(resolve => setImmediate(resolve))
				inFlight--
				return item * 2
			},
			4
		)

		expect(maxInFlight).toBe(4)
		expect(result).toEqual(items.map(item => item * 2))
	})

	it('yields to the event loop between batches when items exceed batchSize', async () => {
		const events: string[] = []
		const items = [1, 2, 3, 4, 5]

		setImmediate(() => {
			events.push('timer')
		})

		await mapInBatches(
			items,
			async item => {
				events.push(`work:${item}`)
				return item
			},
			2
		)

		expect(events.slice(0, 2)).toEqual(['work:1', 'work:2'])
		expect(events).toContain('timer')
		expect(events.indexOf('timer')).toBeLessThan(events.indexOf('work:3'))
	})

	it('normalizes non-finite batchSize values instead of skipping or unboundedly running items', async () => {
		await expect(mapInBatches([1, 2, 3], async item => item * 2, Number.NaN)).resolves.toEqual([2, 4, 6])

		let inFlight = 0
		let maxInFlight = 0
		await mapInBatches(
			[1, 2, 3],
			async item => {
				inFlight++
				maxInFlight = Math.max(maxInFlight, inFlight)
				await new Promise<void>(resolve => setImmediate(resolve))
				inFlight--
				return item
			},
			Number.POSITIVE_INFINITY
		)

		expect(maxInFlight).toBe(1)
	})
})

describe('createParticipantNodes', () => {
	const logger = P({ level: 'silent' })

	beforeEach(() => {
		jest.clearAllMocks()
	})

	it('processes large recipient lists in batches without starving the event loop', async () => {
		const recipientCount = PARTICIPANT_ENCRYPTION_BATCH_SIZE * 2 + 5
		const recipients = Array.from({ length: recipientCount }, (_, i) => `${1000 + i}@s.whatsapp.net`)
		const encryptedOrder: string[] = []
		let yieldedDuringSend = false

		mockEncryptMessage.mockImplementation(async ({ jid }) => {
			encryptedOrder.push(jid)
			return { type: 'msg', ciphertext: Buffer.from(jid) }
		})

		const sock = makeMessagesSocket({
			...DEFAULT_CONNECTION_CONFIG,
			logger,
			userDevicesCache: createNoopCache(),
			enableRecentMessageCache: false
		})

		setImmediate(() => {
			if (encryptedOrder.length > 0 && encryptedOrder.length < recipientCount) {
				yieldedDuringSend = true
			}
		})

		const result = await sock.createParticipantNodes(recipients, { conversation: 'hello' })

		expect(yieldedDuringSend).toBe(true)
		expect(result.nodes).toHaveLength(recipientCount)
		expect(result.nodes.map(n => n.attrs.jid)).toEqual(recipients)
		expect(result.shouldIncludeDeviceIdentity).toBe(false)
	})

	it('completes without an intervening setImmediate when recipients fit in a single batch', async () => {
		const recipients = Array.from({ length: PARTICIPANT_ENCRYPTION_BATCH_SIZE }, (_, i) => `${1000 + i}@s.whatsapp.net`)
		const events: string[] = []

		mockEncryptMessage.mockImplementation(async ({ jid }) => {
			events.push(`encrypt:${jid}`)
			return { type: 'msg', ciphertext: Buffer.from(jid) }
		})

		const sock = makeMessagesSocket({
			...DEFAULT_CONNECTION_CONFIG,
			logger,
			userDevicesCache: createNoopCache(),
			enableRecentMessageCache: false
		})

		const immediateHandle = setImmediate(() => {
			events.push('immediate')
		})

		try {
			const result = await sock.createParticipantNodes(recipients, { conversation: 'hello' })
			events.push('done')

			expect(result.nodes).toHaveLength(PARTICIPANT_ENCRYPTION_BATCH_SIZE)
			expect(events).not.toContain('immediate')
		} finally {
			clearImmediate(immediateHandle)
		}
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
