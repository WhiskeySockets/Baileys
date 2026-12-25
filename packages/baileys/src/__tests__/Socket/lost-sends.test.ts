import { jest } from '@jest/globals'
import P from 'pino'
import { AbstractSocketClient } from '../../Socket/Client/types'
import { type WAMessage, WAMessageStatus } from '../../Types'

/** In-memory socket client whose connection can get lost without any write failing */
class FakeSocketClient extends AbstractSocketClient {
	open = true
	lost = false
	onSend: (() => void) | undefined
	sendError: Error | undefined
	get isOpen() {
		return this.open
	}
	get isClosed() {
		return !this.open
	}
	get isClosing() {
		return false
	}
	get isConnecting() {
		return false
	}
	override get hasFailed() {
		return this.lost
	}
	connect() {
		this.open = true
	}
	async close() {
		this.open = false
	}
	send(_data: Uint8Array | string, cb?: (err?: Error) => void) {
		this.onSend?.()
		cb?.(this.sendError)
		return true
	}
}

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { initAuthCreds } = await import('../../Utils/auth-utils')

const CONTACT = '5550001111@s.whatsapp.net'
const CONTACT_LID = '100000000000001@lid'
const GROUP = '120363000000000001@g.us'
const LOST = { status: WAMessageStatus.ERROR, messageStubParameters: ['428'] }

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

const setup = async ({ listen = true, reusable = false } = {}) => {
	const creds = initAuthCreds()
	creds.me = { id: '5511999999999:4@s.whatsapp.net', name: 'Me' }
	// a token issued this bucket, so the send does not start a privacy token query nobody answers
	const store = new Map<string, unknown>([
		[`tctoken:${CONTACT_LID}`, { token: Buffer.alloc(0), senderTimestamp: Math.floor(Date.now() / 1000) }]
	])
	const devices = new Map<string, unknown>([
		[CONTACT, [{ user: '5550001111', server: 's.whatsapp.net', device: 0 }]],
		['5511999999999@s.whatsapp.net', []]
	])
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		logger: P({ level: 'silent' }),
		markOnlineOnConnect: false,
		fireInitQueries: false,
		...(reusable ? { autoConnect: false, reconnect: false } : {}),
		auth: {
			creds,
			keys: {
				get: async (type: string, ids: string[]) =>
					Object.fromEntries(ids.filter(id => store.has(`${type}:${id}`)).map(id => [id, store.get(`${type}:${id}`)])),
				set: async (data: Record<string, Record<string, unknown>>) => {
					for (const [type, entries] of Object.entries(data)) {
						for (const [id, value] of Object.entries(entries)) store.set(`${type}:${id}`, value)
					}
				}
			} as never
		},
		cachedGroupMetadata: async id => ({
			id,
			owner: undefined,
			subject: 'Group',
			participants: [{ id: CONTACT, admin: null }]
		}),
		userDevicesCache: {
			get: <T>(key: string) => devices.get(key) as T | undefined,
			set: async (key: string, value: unknown) => void devices.set(key, value),
			del: async (key: string) => void devices.delete(key),
			flushAll: async () => devices.clear()
		},
		// a session exists for every device; encryption itself is not under test
		makeSignalRepository: (auth, logger, pnFromLIDUSync) => ({
			...DEFAULT_CONNECTION_CONFIG.makeSignalRepository(auth, logger, pnFromLIDUSync),
			validateSession: async () => ({ exists: true }),
			encryptMessage: async () => ({ type: 'msg' as const, ciphertext: new Uint8Array([1, 2, 3]) }),
			encryptGroupMessage: async () => ({
				senderKeyDistributionMessage: new Uint8Array([1]),
				ciphertext: new Uint8Array([1, 2, 3])
			})
		})
	})
	const ws = sock.ws as unknown as FakeSocketClient
	await sock.signalRepository.lidMapping.storeLIDPNMappings([{ lid: CONTACT_LID, pn: CONTACT }])
	if (reusable) sock.connect().catch(() => {})

	/** what the app sees, in order */
	const seen: unknown[] = []
	if (listen) {
		sock.ev.on('messages.upsert', ({ messages }) => seen.push(...messages.map(({ key }) => `sent ${key.id}`)))
		sock.ev.on('messages.update', updates => seen.push(...updates.map(({ key, update }) => [key.id, update])))
		sock.ev.on('connection.update', ({ connection }) => {
			if (connection === 'close') seen.push('close')
		})
	}

	return {
		sock,
		ws,
		seen,
		send: async (jid: string, id: string, { catchingUp = false } = {}) => {
			const message = await sock.sendMessage(jid, { text: 'hi' }, { messageId: id })
			await sleep(20)
			// a new connection holds its events back until the messages that arrived offline are done
			if (!catchingUp) sock.ev.flush()
			return message
		},
		ack: (id: string, attrs = {}) =>
			ws.emit('CB:ack,class:message', { tag: 'ack', attrs: { class: 'message', id, from: CONTACT, ...attrs } }),
		receipt: async (id: string, attrs = {}) => {
			ws.emit('CB:receipt', { tag: 'receipt', attrs: { id, from: CONTACT, t: '1700000000', ...attrs } })
			await sleep(20)
		},
		cut: async () => {
			ws.open = false
			ws.emit('close')
			await sleep(50)
		}
	}
}

describe('a message written to a connection that was already lost', () => {
	it.each([
		['the server ends the connection', false],
		['the app ends the socket', true]
	])('is reported once, after the message and before the close, when %s', async (_name, byApp) => {
		const { sock, ws, seen, send, cut } = await setup()
		ws.lost = true
		const message = await send(CONTACT, 'LOST')
		expect(message?.key.id).toBe('LOST')
		expect(message?.status).toBe(WAMessageStatus.PENDING)
		expect(seen).toEqual(['sent LOST'])

		if (byApp) await sock.end(undefined)
		else await cut()
		expect(seen).toEqual(['sent LOST', ['LOST', LOST], 'close'])
		await sock.end(undefined)
	})

	it('carries the error itself when its event was still held back', async () => {
		const { sock, ws, seen, send, cut } = await setup()
		const upserts: WAMessage[] = []
		sock.ev.on('messages.upsert', ({ messages }) => upserts.push(...messages))
		ws.lost = true
		await send(CONTACT, 'HELD', { catchingUp: true })
		expect(seen).toEqual([])

		await cut()
		expect(seen).toEqual(['sent HELD', 'close'])
		expect(upserts).toEqual([expect.objectContaining(LOST)])
		await sock.end(undefined)
	})

	it('is not reported when the ack comes before the connection ends', async () => {
		const { sock, ws, seen, send, ack, cut } = await setup()
		ws.lost = true
		await expect(send(CONTACT, 'ACKED')).resolves.toBeDefined()
		ack('ACKED')
		await cut()
		expect(seen).toEqual(['sent ACKED', 'close'])
		await sock.end(undefined)
	})

	it('is not reported when the ack comes before the write is done', async () => {
		const { sock, ws, seen, send, ack, cut } = await setup()
		ws.lost = true
		ws.onSend = () => ack('ACKED')
		await expect(send(CONTACT, 'ACKED')).resolves.toBeDefined()
		await cut()
		expect(seen).toEqual(['sent ACKED', 'close'])
		await sock.end(undefined)
	})

	it.each<[string, string, object | undefined, WAMessage['status']]>([
		['a late ack', CONTACT, undefined, WAMessageStatus.SERVER_ACK],
		['a late ack in a group', GROUP, undefined, WAMessageStatus.SERVER_ACK],
		['a late receipt', CONTACT, {}, WAMessageStatus.DELIVERY_ACK],
		['a late receipt in a group', GROUP, { from: GROUP, participant: CONTACT }, WAMessageStatus.DELIVERY_ACK]
	])('is corrected once by %s on the same socket', async (_name, jid, receiptAttrs, status) => {
		const { sock, ws, seen, send, ack, receipt, cut } = await setup({ reusable: true })
		try {
			ws.lost = true
			await expect(send(jid, 'LATE')).resolves.toBeDefined()
			await cut()
			expect(seen).toEqual(['sent LATE', ['LATE', LOST], 'close'])

			seen.length = 0
			if (receiptAttrs) await receipt('LATE', receiptAttrs)
			else ack('LATE', { from: jid })
			expect(seen).toEqual([['LATE', { status }]])

			ack('LATE', { from: jid })
			expect(seen).toHaveLength(1)
		} finally {
			await sock.end(undefined)
		}
	})

	it('needs no listener', async () => {
		const { sock, ws, send, cut } = await setup({ listen: false })
		ws.lost = true
		await expect(send(CONTACT, 'UNHEARD')).resolves.toBeDefined()
		await cut()
		await expect(sock.end(undefined)).resolves.toBeUndefined()
	})
})

describe('any other message', () => {
	it('gets no event from its ack, a group receipt or the end of the connection', async () => {
		const { sock, seen, send, ack, receipt, cut } = await setup({ reusable: true })
		try {
			await send(CONTACT, 'DIRECT')
			await send(GROUP, 'GROUP')
			ack('DIRECT')
			await receipt('GROUP', { from: GROUP, participant: CONTACT })
			await cut()
			ack('GROUP', { from: GROUP })
			expect(seen).toEqual(['sent DIRECT', 'sent GROUP', 'close'])
		} finally {
			await sock.end(undefined)
		}
	})

	it('still rejects with the same error when its write fails', async () => {
		const { sock, ws, seen, cut } = await setup()
		const error = new Error('write EPIPE')
		ws.lost = true
		ws.sendError = error
		await expect(sock.sendMessage(CONTACT, { text: 'hi' }, { messageId: 'FAILED' })).rejects.toBe(error)
		await cut()
		expect(seen).toEqual(['close'])
		await sock.end(undefined)
	})
})
