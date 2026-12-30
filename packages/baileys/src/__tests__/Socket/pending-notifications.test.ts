import { afterAll, beforeAll, jest } from '@jest/globals'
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

// the limit is 20 seconds
const { setTimeout: wait } = globalThis
beforeAll(() => {
	globalThis.setTimeout = ((run: () => void, ms?: number, ...rest: []) =>
		wait(run, ms === 20_000 ? 200 : ms, ...rest)) as typeof setTimeout
})
afterAll(() => {
	globalThis.setTimeout = wait
})

const hangs = () => new Promise<never>(() => {})
const reportsOf = (sock: Awaited<ReturnType<typeof setup>>['sock']) => {
	const reports: string[] = []
	sock.ev.on('connection.update', ({ receivedPendingNotifications }) => {
		if (receivedPendingNotifications) reports.push('done')
	})
	return reports
}

describe('receivedPendingNotifications always comes', () => {
	it("when the app's call handler never finishes for a call that waited", async () => {
		const { sock, endCatchUp, teardown } = await setup(1)
		const reports = reportsOf(sock)
		sock.setCallStanzaHandler(hangs)
		try {
			;(sock.ws as unknown as FakeSocketClient).emit('CB:call', {
				tag: 'call',
				attrs: { id: 'C', from: '9990002@lid', t: '1700000000', offline: '0' },
				content: [{ tag: 'offer', attrs: { 'call-id': 'X', 'call-creator': '9990002@lid' } }]
			} satisfies BinaryNode)
			endCatchUp()
			await until(() => reports.length > 0)
			expect(reports).toEqual(['done'])
		} finally {
			await teardown()
		}
	})

	it('when the key store never answers for a message that waited', async () => {
		const { sock, receive, endCatchUp, teardown } = await setup(1)
		const reports = reportsOf(sock)
		sock.signalRepository.decryptMessage = hangs
		try {
			receive('A')
			endCatchUp()
			await until(() => reports.length > 0)
			expect(reports).toEqual(['done'])
		} finally {
			await teardown()
		}
	}, 20_000)

	it('on the next connection when a message of the last one never finished', async () => {
		const { sock, receive, endCatchUp, teardown } = await setup(1)
		const { decryptMessage } = sock.signalRepository
		sock.signalRepository.decryptMessage = hangs
		try {
			receive('A')
			await new Promise(resolve => setTimeout(resolve, 20))
			await sock.disconnect()
			sock.signalRepository.decryptMessage = decryptMessage
			const reports = reportsOf(sock)
			sock.connect().catch(() => {})
			await until(() => (sock.ws as unknown as FakeSocketClient).frames >= 2)
			sock.ev.emit('connection.update', { connection: 'open' })
			endCatchUp()
			await until(() => reports.length > 0)
			expect(reports).toEqual(['done'])
		} finally {
			await teardown()
		}
	}, 20_000)

	it.each(['fails', 'has a listener that throws'])(
		'when a message %s',
		async how => {
			const { sock, receive, endCatchUp, teardown } = await setup(1)
			const reports = reportsOf(sock)
			if (how === 'fails') sock.signalRepository.decryptMessage = async () => Promise.reject(new Error('no'))
			else
				sock.ev.on('messages.upsert', () => {
					throw new Error('listener')
				})
			try {
				receive('A')
				endCatchUp()
				await until(() => reports.length > 0)
				expect(reports).toEqual(['done'])
			} finally {
				await teardown()
			}
		},
		20_000
	)

	it('not after the connection closed, and no timer is left', async () => {
		const { sock, receive, endCatchUp, teardown } = await setup(1)
		const reports = reportsOf(sock)
		sock.signalRepository.decryptMessage = hangs
		try {
			receive('A')
			endCatchUp()
			await sock.disconnect()
			await new Promise(resolve => wait(resolve, 300))
			expect(reports).toEqual([])
		} finally {
			await teardown()
		}
	}, 20_000)
})
