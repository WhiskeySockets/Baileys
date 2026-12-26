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
	drop() {
		this.open = false
		this.emit('close')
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

/** Receives waiting messages after a reconnect and lists what the app gets */
const receiveBacklog = async (count: number, accountSyncCounter: number) => {
	const { state, clear } = await makeSession()
	state.creds.me = { id: '15550000001:1@s.whatsapp.net', lid: '9990001:1@lid', name: 'Test' }
	state.creds.accountSyncCounter = accountSyncCounter
	const sock = makeWASocket({
		auth: state,
		logger: P({ level: 'silent' }),
		markOnlineOnConnect: false,
		fireInitQueries: false
	})
	const ws = sock.ws as unknown as FakeSocketClient
	const seen: string[] = []
	let unread = 0
	sock.ev.on('messages.upsert', ({ messages, type }) => seen.push(`${messages.length} ${type}`))
	sock.ev.on('chats.update', chats => chats.forEach(chat => (unread += chat.unreadCount || 0)))
	sock.ev.on('connection.update', update => update.receivedPendingNotifications && seen.push('all received'))
	let decrypted = 0
	sock.signalRepository.decryptMessage = async () => {
		decrypted++
		return encodeWAMessage({ conversation: 'text' })
	}

	try {
		await until(() => ws.frames >= 2)
		sock.ev.emit('connection.update', { connection: 'open' })
		for (let i = 0; i < count; i++) {
			const attrs = { id: `ID${i}`, from: `999000${i % 3}2@lid`, type: 'text', t: '1700000000', offline: '0' }
			const content = [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: Buffer.from('x') }]
			ws.emit('CB:message', { tag: 'message', attrs, content } satisfies BinaryNode)
		}

		await until(() => decrypted === count)
		await new Promise(resolve => setTimeout(resolve, 20))
		const early = [...seen]
		ws.emit('CB:ib,,offline', { tag: 'ib', attrs: {}, content: [{ tag: 'offline', attrs: { count: `${count}` } }] })
		await until(() => seen.includes('all received'))
		return { early, seen, unread }
	} finally {
		await sock.end(undefined)
		await clear()
	}
}

describe('messages that waited for a reconnect', () => {
	it('reach the app after every 200, before the server has sent all of them', async () => {
		expect(await receiveBacklog(450, 1)).toEqual({
			early: ['200 append', '200 append'],
			seen: ['200 append', '200 append', '50 append', 'all received'],
			unread: 450
		})
	})

	it('stay together during the first sync of a new login', async () => {
		expect(await receiveBacklog(450, 0)).toEqual({ early: [], seen: ['450 append', 'all received'], unread: 450 })
	})
})
