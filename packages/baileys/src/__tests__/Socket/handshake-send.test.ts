import { jest } from '@jest/globals'
import P from 'pino'
import { proto } from '../../../WAProto/index.js'
import { AbstractSocketClient } from '../../Socket/Client/types'

/** a server that answers the first frame only when the test says so */
class FakeSocketClient extends AbstractSocketClient {
	open = false
	sent = 0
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
		this.sent = 0
		queueMicrotask(() => this.emit('open'))
	}
	async close() {
		this.open = false
	}
	send(_: Uint8Array | string, cb?: (err?: Error) => void) {
		this.sent++
		cb?.()
		return true
	}
	answerHello() {
		this.emit('frame', proto.HandshakeMessage.encode({ serverHello: {} }).finish())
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
const { makeSession } = await import('../TestUtils/session')

const until = async (isDone: () => boolean) => {
	const giveUpAt = Date.now() + 4_000
	while (!isDone()) {
		if (Date.now() > giveUpAt) throw new Error('waited too long')
		await new Promise(resolve => setTimeout(resolve, 1))
	}
}

describe('the handshake', () => {
	it('is not disturbed by what the app sends, on the first connection and on the next one', async () => {
		const { state, clear } = await makeSession()
		state.creds.me = { id: '15550000001:1@s.whatsapp.net', name: 'Test' }
		const sock = makeWASocket({
			auth: state,
			logger: P({ level: 'silent' }),
			fireInitQueries: false,
			autoConnect: false,
			reconnect: false
		})
		const ws = sock.ws as unknown as FakeSocketClient
		const ping = { tag: 'iq', attrs: { id: 'A' } }
		try {
			for (let connection = 1; connection <= 2; connection++) {
				sock.connect().catch(() => {})
				await until(() => ws.sent === 1)
				await expect(sock.sendNode(ping)).rejects.toThrow('Connection Closed')
				expect(ws.sent).toBe(1)

				ws.answerHello()
				await until(() => ws.sent === 2)
				await new Promise(resolve => setTimeout(resolve, 5))
				await sock.sendNode(ping)
				expect(ws.sent).toBe(3)
				await sock.disconnect()
			}
		} finally {
			await sock.end(undefined)
			await clear()
		}
	})
})
