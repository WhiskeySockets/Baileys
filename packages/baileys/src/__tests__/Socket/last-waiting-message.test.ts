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

/**
 * Three messages wait for a reconnect and are still being handled when the server has sent all. The first one is done
 * before the others. Lists what the app got a few turns of the event loop after the last one, and in the end.
 */
const finishLate = async (accountSyncCounter: number, isHeld = false) => {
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
	const finish: (() => void)[] = []
	let decrypted = 0
	sock.signalRepository.decryptMessage = async () => {
		await new Promise<void>(resolve => finish.push(resolve))
		decrypted++
		return encodeWAMessage({ conversation: 'text' })
	}

	const seen: string[][] = []
	sock.ev.on('messages.upsert', ({ messages }) => seen.push(messages.map(({ key }) => key.id!)))
	const finishNext = async () => {
		const before = decrypted
		await until(() => finish.length > before)
		finish[before]!()
		await until(() => decrypted > before)
	}

	try {
		sock.connect().catch(() => {})
		await until(() => ws.frames >= 2)
		sock.ev.emit('connection.update', { connection: 'open' })
		for (const id of ['first', 'second', 'last']) {
			const attrs = { id, from: '9990002@lid', type: 'text', t: '1700000000', offline: '0' }
			const content = [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: Buffer.from(id) }]
			ws.emit('CB:message', { tag: 'message', attrs, content } satisfies BinaryNode)
		}

		ws.emit('CB:ib,,offline', { tag: 'ib', attrs: {}, content: [{ tag: 'offline', attrs: { count: '3' } }] })
		await new Promise(resolve => setTimeout(resolve, 20))
		if (isHeld) sock.ev.buffer()
		await finishNext()
		await new Promise(resolve => setTimeout(resolve, 20))
		await finishNext()
		await finishNext()
		for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve))
		return [...seen]
	} finally {
		await sock.end(undefined)
		await clear()
	}
}

describe('the last message that waited for a reconnect', () => {
	it('does not wait for more, also when others reached the app just before', async () => {
		const seen = await finishLate(1)
		expect(seen.flat()).toEqual(['first', 'second', 'last'])
		expect(seen.length).toBeLessThanOrEqual(2)
	})

	it('waits as before during the first sync of a new login', async () => {
		expect(await finishLate(0)).toEqual([])
	})

	it('waits as before while something else holds the events back', async () => {
		expect(await finishLate(1, true)).toEqual([])
	})
})
