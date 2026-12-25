import { jest } from '@jest/globals'
import P from 'pino'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { ConnectionState } from '../../Types'
import { type BinaryNode, decodeBinaryNode } from '../../WABinary'

class FakeSocketClient extends AbstractSocketClient {
	sent: BinaryNode[] = []
	open = true
	get isOpen() {
		return this.open
	}
	get isClosed() {
		return !this.open
	}
	closing = false
	get isClosing() {
		return this.closing
	}
	get isConnecting() {
		return false
	}
	failed = false
	override get hasFailed() {
		return this.failed
	}
	connect() {
		this.open = true
	}
	async close() {
		this.open = false
	}
	send(data: Uint8Array | string, cb?: (err?: Error) => void) {
		cb?.()
		void decodeBinaryNode(Buffer.from(data as Uint8Array))
			.then(node => this.sent.push(node))
			.catch(() => {})
		return true
	}
}

let nextFrames: BinaryNode[] = []

jest.unstable_mockModule('../../Utils/noise-handler', () => ({
	verifyNoiseCertificateChain: () => {},
	makeNoiseHandler: () => ({
		encodeFrame: (data: Uint8Array) => data,
		decodeFrame: async (_data: Uint8Array, onFrame: (frame: BinaryNode) => void) => {
			const frames = nextFrames
			nextFrames = []
			for (const frame of frames) onFrame(frame)
		}
	})
}))

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { encodeWAMessage } = await import('../../Utils/generics')
const { makeSession } = await import('../TestUtils/session')

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

const setup = async () => {
	const { state, clear } = await makeSession()
	state.creds.me = { id: '15550000001:1@s.whatsapp.net', lid: '9990001:1@lid', name: 'Test' }
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		auth: state,
		logger: P({ level: 'silent' }),
		markOnlineOnConnect: false,
		fireInitQueries: false
	})
	const ws = sock.ws as unknown as FakeSocketClient
	const updates: Partial<ConnectionState>[] = []
	sock.ev.on('connection.update', update => updates.push(update))
	return {
		sock,
		ws,
		closed: async () => {
			for (let i = 0; i < 200 && !updates.some(u => u.connection === 'close'); i++) await sleep(5)
		},
		deliver: (...frames: BinaryNode[]) => {
			nextFrames = frames
			ws.emit('message', Buffer.alloc(1))
		},
		teardown: async () => {
			await sock.end(undefined)
			await clear()
		}
	}
}

const textMessage = (id: string): BinaryNode => ({
	tag: 'message',
	attrs: { id, from: '9990002@lid', type: 'text', t: '1700000000' },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: Buffer.from(id) }]
})

describe('messages that arrive when the connection ends', () => {
	it('hands over a message whose decryption was running when the connection ended', async () => {
		const { ws, sock, deliver, closed, teardown } = await setup()
		try {
			const received: string[] = []
			sock.ev.on('messages.upsert', ({ messages }) => received.push(...messages.map(({ key }) => key.id!)))
			let finish!: () => void
			const saved = new Promise<void>(resolve => (finish = resolve))
			sock.signalRepository.decryptMessage = async () => {
				await saved
				return encodeWAMessage({ conversation: 'hi' }) as Uint8Array
			}

			await sleep(20)
			deliver(textMessage('STARTED'))
			await sleep(20)
			ws.open = false
			ws.failed = true
			ws.emit('close')
			await closed()
			await sleep(20)
			finish()
			await sleep(50)

			expect(received).toEqual(['STARTED'])
			expect(sock.ev.emit('messages.upsert', { messages: [], type: 'notify' })).toBe(false)
		} finally {
			await teardown()
		}
	})

	it('leaves messages undecrypted that arrive while this side closes the connection', async () => {
		const { ws, sock, deliver, teardown } = await setup()
		try {
			const decryptMessage = jest.fn(async () => encodeWAMessage({ conversation: 'hi' }) as Uint8Array)
			sock.signalRepository.decryptMessage = decryptMessage
			await sleep(20)
			ws.closing = true
			deliver(textMessage('WHILE-CLOSING'))
			await sleep(50)

			expect(decryptMessage).not.toHaveBeenCalled()
		} finally {
			await teardown()
		}
	})

	it('leaves messages undecrypted that are only unpacked after this side ended the connection', async () => {
		const { ws, sock, teardown } = await setup()
		try {
			const decryptMessage = jest.fn(async () => encodeWAMessage({ conversation: 'hi' }) as Uint8Array)
			sock.signalRepository.decryptMessage = decryptMessage
			await sleep(20)
			await sock.end(undefined)
			ws.closing = true
			ws.emit('CB:message', textMessage('AFTER-END'))
			await sleep(50)

			expect(decryptMessage).not.toHaveBeenCalled()
		} finally {
			await teardown()
		}
	})

	it('leaves messages undecrypted that arrive together with the end of the connection', async () => {
		const { ws, sock, deliver, closed, teardown } = await setup()
		try {
			const decrypted: string[] = []
			sock.signalRepository.decryptMessage = async ({ ciphertext }) => {
				decrypted.push(Buffer.from(ciphertext).toString())
				return encodeWAMessage({ conversation: 'hi' }) as Uint8Array
			}

			await sleep(20)
			// the WebSocket already is closed when the frames that were still waiting are handled
			ws.open = false
			ws.failed = true
			deliver(textMessage('WITH-CLOSE'))
			ws.emit('close')
			await closed()
			await sleep(50)

			expect(decrypted).toEqual([])
		} finally {
			await teardown()
		}
	})
})
