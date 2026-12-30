import { jest } from '@jest/globals'
import P from 'pino'
import { proto } from '../../../WAProto/index.js'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { BinaryNode } from '../../WABinary'

/** a server that accepts the connection and answers nothing after the handshake */
class FakeSocketClient extends AbstractSocketClient {
	open = false
	frames = 0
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
	connect() {
		this.open = true
		this.frames = 0
		queueMicrotask(() => this.emit('open'))
	}
	async close() {
		this.open = false
	}
	send(_: Uint8Array | string, cb?: (err?: Error) => void) {
		cb?.()
		if (++this.frames === 1) {
			queueMicrotask(() => this.emit('frame', proto.HandshakeMessage.encode({ serverHello: {} }).finish()))
		}

		return true
	}
}

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))
jest.unstable_mockModule('../../Utils/noise-handler', () => ({
	verifyNoiseCertificateChain: () => {},
	makeNoiseHandler: () => ({
		encodeFrame: (data: Uint8Array) => data,
		encrypt: (data: Uint8Array) => data,
		processHandshake: () => new Uint8Array(),
		finishInit: async () => {},
		decodeFrame: async () => {}
	})
}))

const { default: makeWASocket } = await import('../../Socket')
const { encodeWAMessage } = await import('../../Utils/generics')
const { makeSession } = await import('../TestUtils/session')

const until = async (isDone: () => boolean) => {
	const giveUpAt = Date.now() + 4_000
	while (!isDone()) {
		if (Date.now() > giveUpAt) throw new Error('waited too long')
		await new Promise(resolve => setTimeout(resolve, 1))
	}
}

const setup = async (accountSyncCounter: number) => {
	const { state, clear } = await makeSession()
	state.creds.me = { id: '15550000001:1@s.whatsapp.net', lid: '9990001:1@lid', name: 'Test' }
	state.creds.accountSyncCounter = accountSyncCounter
	const sock = makeWASocket({
		auth: state,
		logger: P({ level: 'silent' }),
		markOnlineOnConnect: false,
		fireInitQueries: false,
		autoConnect: false,
		reconnect: false
	})
	const ws = sock.ws as unknown as FakeSocketClient
	sock.signalRepository.decryptMessage = async () => encodeWAMessage({ conversation: 'text' })
	const seen: string[][] = []
	sock.ev.on('messages.upsert', ({ messages }) => seen.push(messages.map(({ key }) => key.id!)))
	sock.connect().catch(() => {})
	await until(() => ws.frames >= 2)
	sock.ev.emit('connection.update', { connection: 'open' })
	return {
		sock,
		/** what the app got, one list of messages per event */
		seen,
		receive: (id: string, isLive = false) => {
			const attrs = { id, from: '9990002@lid', type: 'text', t: '1700000000', ...(isLive ? {} : { offline: '0' }) }
			const content = [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: Buffer.from(id) }]
			ws.emit('CB:message', { tag: 'message', attrs, content } satisfies BinaryNode)
		},
		/** the server says that this was all */
		endCatchUp: () => ws.emit('CB:ib,,offline', { tag: 'ib', attrs: {}, content: [{ tag: 'offline', attrs: {} }] }),
		teardown: async () => {
			await sock.end(undefined)
			await clear()
		}
	}
}

const idsOf = (count: number) => Array.from({ length: count }, (_, i) => `ID${i}`)

/**
 * Messages wait for a reconnect and are still being handled when the server has sent all. The first one is done before
 * the others. Lists what the app got a few turns of the event loop after the last one.
 */
const finishLate = async (count: number, accountSyncCounter: number, isHeld = false) => {
	const { sock, seen, receive, endCatchUp, teardown } = await setup(accountSyncCounter)
	const finish: (() => void)[] = []
	let decrypted = 0
	sock.signalRepository.decryptMessage = async () => {
		await new Promise<void>(resolve => finish.push(resolve))
		decrypted++
		return encodeWAMessage({ conversation: 'text' })
	}

	const finishNext = async () => {
		const before = decrypted
		await until(() => finish.length > before)
		finish[before]!()
		await until(() => decrypted > before)
	}

	try {
		for (const id of idsOf(count)) receive(id)
		endCatchUp()
		await new Promise(resolve => setTimeout(resolve, 20))
		if (isHeld) sock.ev.buffer()
		await finishNext()
		await new Promise(resolve => setTimeout(resolve, 20))
		while (decrypted < count) await finishNext()
		for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve))
		return [...seen]
	} finally {
		await teardown()
	}
}

describe('the last message that waited for a reconnect', () => {
	it.each([1, 5, 50])('does not wait for more, also when others of %i reached the app just before', async count => {
		expect((await finishLate(count, 1)).flat()).toEqual(idsOf(count))
	})

	it('waits as before during the first sync of a new login', async () => {
		expect(await finishLate(3, 0)).toEqual([])
	})

	it('releases an earlier hold before reporting the end of catch-up', async () => {
		expect((await finishLate(3, 1, true)).flat()).toEqual(idsOf(3))
	})

	it('is the only one that does not wait when they come one by one, with a live message among them', async () => {
		const { seen, receive, endCatchUp, teardown } = await setup(1)
		try {
			const startedAt = Date.now()
			for (const [i, id] of idsOf(200).entries()) {
				receive(id)
				// ends the buffer that holds everything until the server is done
				if (i === 20) receive('LIVE', true)
				await new Promise(resolve => setTimeout(resolve, 1))
			}

			endCatchUp()
			await until(() => seen.flat().length === 201)
			// one for every 100 ms, and a few more around the live message and the end
			expect(seen.length).toBeLessThanOrEqual(5 + (Date.now() - startedAt) / 100)
			expect(seen.flat().filter(id => id !== 'LIVE')).toEqual(idsOf(200))
		} finally {
			await teardown()
		}
	})
})

it('reports pending notifications once after the last waiting message on a reconnect', async () => {
	const { sock, seen, receive, endCatchUp, teardown } = await setup(1)
	const reports: string[][] = []
	sock.ev.on('connection.update', update => {
		if (update.receivedPendingNotifications) reports.push(seen.flat())
	})
	try {
		receive('A')
		receive('B')
		endCatchUp()
		await until(() => seen.flat().length === 2 && reports.length > 0)
		endCatchUp()
		expect(reports).toEqual([['A', 'B']])
	} finally {
		await teardown()
	}
})

it('keeps a hold the app starts on the pending notification update', async () => {
	const { sock, seen, endCatchUp, teardown } = await setup(1)
	sock.ev.on('connection.update', update => update.receivedPendingNotifications && sock.ev.buffer())
	try {
		endCatchUp()
		sock.ev.emit('messages.upsert', { messages: [{ key: { id: 'HELD' } }], type: 'append' })
		await new Promise(resolve => setTimeout(resolve, 20))
		expect(seen).toEqual([])
		sock.ev.flush()
		expect(seen).toEqual([['HELD']])
	} finally {
		await teardown()
	}
})
