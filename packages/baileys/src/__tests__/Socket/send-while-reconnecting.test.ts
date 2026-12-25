import { jest } from '@jest/globals'
import P from 'pino'
import { proto } from '../../../WAProto/index.js'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { CacheStore, UserFacingSocketConfig } from '../../Types'
import type { BinaryNode } from '../../WABinary'

/** `connect()` opens at once; the server answers the handshake only on `answerHandshake()` */
class FakeSocketClient extends AbstractSocketClient {
	open = false
	frames: Buffer[] = []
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
		this.frames = []
		queueMicrotask(() => this.emit('open'))
	}
	async close() {
		this.open = false
	}
	send(data: Uint8Array | string, cb?: (err?: Error) => void) {
		this.frames.push(Buffer.from(data as Uint8Array))
		cb?.()
		return true
	}
	drop() {
		this.open = false
		this.emit('close')
	}
	answerHandshake() {
		this.emit('frame', proto.HandshakeMessage.encode({ serverHello: {} }).finish())
	}
	sent(text: string) {
		return this.frames.filter(frame => frame.includes(text)).length
	}
}

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

/** runs when a handshake is finished, before `finishInit()` resolves, as frames that arrived early do */
let onFinished: (() => void) | undefined
jest.unstable_mockModule('../../Utils/noise-handler', () => ({
	verifyNoiseCertificateChain: () => {},
	makeNoiseHandler: () => {
		let isFinished = false
		return {
			get isFinished() {
				return isFinished
			},
			encodeFrame: (data: Uint8Array) => data,
			encrypt: (data: Uint8Array) => data,
			processHandshake: () => new Uint8Array(),
			finishInit: async () => {
				isFinished = true
				onFinished?.()
				await sleep(20)
			},
			decodeFrame: async () => {}
		}
	}
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { makeSession } = await import('../TestUtils/session')

const CHAT = '120363000000000002@newsletter'
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

const setup = async (makeConfig: (slow: Promise<void>) => Partial<UserFacingSocketConfig> = () => ({})) => {
	const { state, clear } = await makeSession()
	state.creds.me = { id: '15550000001:1@s.whatsapp.net', lid: '9990001:1@lid', name: 'Test' }
	let finishSlowWork!: () => void
	const slow = new Promise<void>(resolve => (finishSlowWork = resolve))
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		auth: state,
		logger: P({ level: 'silent' }),
		markOnlineOnConnect: false,
		fireInitQueries: false,
		autoConnect: false,
		reconnect: () => 0,
		...makeConfig(slow)
	})
	const upserts: string[] = []
	sock.ev.on('messages.upsert', ({ messages }) => upserts.push(...messages.map(({ key }) => key.id!)))
	const ws = sock.ws as unknown as FakeSocketClient
	sock.connect().catch(() => {})
	await sleep(10)
	ws.answerHandshake()
	await sleep(40)
	return {
		sock,
		ws,
		upserts,
		finishSlowWork,
		/** the connection is lost and the next one is open, but not ready yet */
		reconnect: async () => {
			ws.drop()
			await sleep(30)
			expect(ws.open).toBe(true)
		},
		teardown: async () => {
			onFinished = undefined
			finishSlowWork()
			await sock.destroy()
			await clear()
		}
	}
}

describe('a send while the connection is being replaced', () => {
	it('rejects a message that was still being prepared, and the same message can be sent again', async () => {
		const { sock, ws, upserts, finishSlowWork, reconnect, teardown } = await setup(slow => ({
			patchMessageBeforeSending: async message => {
				await slow
				return message
			}
		}))
		try {
			const outcome = sock.sendMessage(CHAT, { text: 'hello there' }, { messageId: 'ONE' }).catch(error => error)
			await reconnect()
			finishSlowWork()
			expect(await outcome).toMatchObject({ message: 'Connection Closed', output: { statusCode: 428 } })
			expect(ws.sent('hello there')).toBe(0)

			ws.answerHandshake()
			await sleep(40)
			sock.ev.flush()
			await sleep(20)
			expect(upserts).toEqual([])

			await sock.sendMessage(CHAT, { text: 'hello there' }, { messageId: 'ONE' })
			await sleep(20)
			sock.ev.flush()
			await sleep(20)
			expect(ws.sent('hello there')).toBe(1)
			expect(upserts).toEqual(['ONE'])
		} finally {
			await teardown()
		}
	})

	it('drops an ack that was still being prepared', async () => {
		const { ws, finishSlowWork, reconnect, teardown } = await setup(slow => ({
			callOfferCache: {
				get: async () => undefined,
				set: () => slow,
				del: async () => {},
				flushAll: async () => {}
			} as CacheStore
		}))
		try {
			ws.emit('CB:call', {
				tag: 'call',
				attrs: { id: 'STANZA', from: '9990003@lid', t: '1700000000' },
				content: [{ tag: 'offer', attrs: { 'call-id': 'CALL', 'call-creator': '9990003@lid' } }]
			} satisfies BinaryNode)
			await reconnect()
			finishSlowWork()
			await sleep(30)
			expect(ws.sent('STANZA')).toBe(0)
		} finally {
			await teardown()
		}
	})

	it('is possible as soon as the new connection is ready', async () => {
		const { sock, ws, reconnect, teardown } = await setup()
		try {
			await reconnect()
			let sending: Promise<void> | undefined
			onFinished = () => (sending = sock.sendNode({ tag: 'iq', attrs: { id: 'EARLY-REPLY' } }))
			ws.answerHandshake()
			await sleep(40)
			expect(sending).toBeDefined()
			await expect(sending).resolves.toBeUndefined()
			expect(ws.sent('EARLY-REPLY')).toBe(1)
		} finally {
			await teardown()
		}
	})
})
