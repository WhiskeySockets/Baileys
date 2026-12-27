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
	const decrypted: string[] = []
	sock.signalRepository.decryptMessage = async ({ ciphertext }) => {
		decrypted.push(Buffer.from(ciphertext).toString())
		return encodeWAMessage({ conversation: 'text' })
	}

	const connect = async () => {
		sock.connect().catch(() => {})
		await until(() => ws.frames >= 2)
		sock.ev.emit('connection.update', { connection: 'open' })
	}

	await connect()
	return {
		sock,
		connect,
		ws,
		decrypted,
		/** the server sends all that were not decrypted yet */
		receive: (count: number) => {
			const isDone = new Set(decrypted)
			for (let i = 0; i < count; i++) {
				if (isDone.has(`ID${i}`)) continue
				const attrs = { id: `ID${i}`, from: `999000${i % 3}2@lid`, type: 'text', t: '1700000000', offline: '0' }
				const content = [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: Buffer.from(attrs.id) }]
				ws.emit('CB:message', { tag: 'message', attrs, content } satisfies BinaryNode)
			}
		},
		teardown: async () => {
			await sock.end(undefined)
			await clear()
		}
	}
}

type Setup = Awaited<ReturnType<typeof setup>>

/** Receives waiting messages after a reconnect and lists what the app gets */
const receiveBacklog = async (count: number, accountSyncCounter: number) => {
	const { sock, ws, decrypted, receive, teardown } = await setup(accountSyncCounter)
	const seen: string[] = []
	let unread = 0
	sock.ev.on('messages.upsert', ({ messages, type }) => seen.push(`${messages.length} ${type}`))
	sock.ev.on('chats.update', chats => chats.forEach(chat => (unread += chat.unreadCount || 0)))
	sock.ev.on('connection.update', update => update.receivedPendingNotifications && seen.push('all received'))

	try {
		receive(count)
		await until(() => decrypted.length === count)
		await new Promise(resolve => setTimeout(resolve, 20))
		const early = [...seen]
		ws.emit('CB:ib,,offline', { tag: 'ib', attrs: {}, content: [{ tag: 'offline', attrs: { count: `${count}` } }] })
		await until(() => seen.includes('all received'))
		return { early, seen, unread }
	} finally {
		await teardown()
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

	it.each([1, 2, 3, 5, 10, 22, 30, 45, 60])(
		'reach the app before the close when the connection drops after %i turns of the event loop',
		async turns => {
			const { sock, ws, decrypted, receive, teardown } = await setup(1)
			const seen: string[] = []
			sock.ev.on('messages.upsert', ({ messages }) => seen.push(...messages.map(({ key }) => key.id!)))
			sock.ev.on('connection.update', ({ connection }) => connection === 'close' && seen.push('close'))
			try {
				receive(450)
				for (let i = 0; i < turns; i++) await new Promise(resolve => setImmediate(resolve))
				ws.drop()
				await until(() => seen.includes('close'))
				await new Promise(resolve => setTimeout(resolve, 20))
				// what was decrypted can't come again; the rest was not answered, so the server still has it
				expect(decrypted.length).toBeGreaterThan(0)
				expect(decrypted.length).toBeLessThan(450)
				expect(seen).toEqual([...decrypted, 'close'])
			} finally {
				await teardown()
			}
		}
	)

	it('all arrive once when the server is done before they are handled', async () => {
		const { sock, ws, decrypted, receive, teardown } = await setup(1)
		const seen: string[] = []
		let unread = 0
		sock.ev.on('messages.upsert', ({ messages }) => seen.push(...messages.map(({ key }) => key.id!)))
		sock.ev.on('chats.update', chats => chats.forEach(chat => (unread += chat.unreadCount || 0)))
		try {
			receive(450)
			await until(() => decrypted.length > 220)
			ws.emit('CB:ib,,offline', { tag: 'ib', attrs: {}, content: [{ tag: 'offline', attrs: { count: '450' } }] })
			expect(decrypted.length).toBeLessThan(450)
			await until(() => seen.length >= 450 && unread >= 450)
			await new Promise(resolve => setTimeout(resolve, 20))
			expect(seen).toEqual(Array.from({ length: 450 }, (_, i) => `ID${i}`))
			expect(unread).toBe(450)
		} finally {
			await teardown()
		}
	})

	it.each([
		['with new stanzas', 100],
		['without a new stanza', 0]
	])('keep a channel post that is not handled yet when the connection drops, %s', async (_name, again) => {
		const { sock, ws, decrypted, connect, receive, teardown } = await setup(1)
		const posts: string[] = []
		sock.ev.on('messages.upsert', ({ messages }) => {
			for (const { key, message } of messages) if (key.id === 'POST') posts.push(message!.conversation!)
		})
		// holds one of the messages until the connection has dropped, so the post behind them is still in the queue then
		let letGo = () => {}

		const hasDropped = new Promise<void>(resolve => (letGo = resolve))
		const { decryptMessage } = sock.signalRepository
		sock.signalRepository.decryptMessage = async args => {
			if (decrypted.length === 20) await hasDropped
			return decryptMessage(args)
		}

		try {
			receive(100)
			const attrs = { id: 'POST', server_id: '1', from: '120363000000000001@newsletter', type: 'text', offline: '0' }
			const content = [
				{ tag: 'plaintext', attrs: {}, content: proto.Message.encode({ conversation: 'post' }).finish() }
			]
			ws.emit('CB:message', { tag: 'message', attrs: { ...attrs, t: '1700000000' }, content } satisfies BinaryNode)
			await until(() => decrypted.length === 20)
			ws.drop()
			letGo()
			await new Promise(resolve => setTimeout(resolve, 20))
			expect(decrypted.length).toBeLessThan(100)
			expect(posts).toEqual([])
			await connect()
			receive(again)
			await until(() => decrypted.length >= again)
			ws.emit('CB:ib,,offline', { tag: 'ib', attrs: {}, content: [{ tag: 'offline', attrs: { count: '100' } }] })
			await until(() => posts.length > 0)
			expect(posts).toEqual(['post'])
		} finally {
			await teardown()
		}
	})

	describe('that are still being handled when the server is done', () => {
		/** Lets the messages finish after the server is done, and lists what the app got a few turns of the event loop later */
		const finishLate = async (count: number, accountSyncCounter: number, prepare?: (setup: Setup) => void) => {
			const test = await setup(accountSyncCounter)
			const { sock, ws, receive, teardown } = test
			const seen: string[][] = []
			sock.ev.on('messages.upsert', ({ messages }) => seen.push(messages.map(({ key }) => key.id!)))
			let letGo = () => {}

			const isDone = new Promise<void>(resolve => (letGo = resolve))
			const { decryptMessage } = sock.signalRepository
			sock.signalRepository.decryptMessage = async args => {
				await isDone
				return decryptMessage(args)
			}

			try {
				receive(count)
				ws.emit('CB:ib,,offline', { tag: 'ib', attrs: {}, content: [{ tag: 'offline', attrs: { count: `${count}` } }] })
				// past the flush that belongs to the end of the catch-up
				await new Promise(resolve => setTimeout(resolve, 20))
				prepare?.(test)
				letGo()
				await until(() => test.decrypted.length === count)
				for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve))
				const early = [...seen]
				await until(() => seen.flat().length === count || sock.ev.isBuffering())
				return { early, seen }
			} finally {
				await teardown()
			}
		}

		it.each([1, 9])('reach the app as soon as all %i are done, in one event', async count => {
			const all = Array.from({ length: count }, (_, i) => `ID${i}`)
			expect(await finishLate(count, 1)).toEqual({ early: [all], seen: [all] })
		})

		it('wait as before during the first sync of a new login', async () => {
			expect((await finishLate(1, 0)).early).toEqual([])
		})

		it('wait as before while something else holds the events back', async () => {
			expect((await finishLate(1, 1, ({ sock }) => sock.ev.buffer())).early).toEqual([])
		})
	})

	it('are handled once when the same socket connects again in the middle of them', async () => {
		const { sock, ws, decrypted, connect, receive, teardown } = await setup(1)
		const seen: string[] = []
		let isClosed = false
		sock.ev.on('messages.upsert', ({ messages }) => seen.push(...messages.map(({ key }) => key.id!)))
		sock.ev.on('connection.update', ({ connection }) => (isClosed ||= connection === 'close'))
		try {
			receive(450)
			await until(() => decrypted.length > 20)
			ws.drop()
			await until(() => isClosed)
			expect(decrypted.length).toBeLessThan(450)
			await connect()
			receive(450)
			await until(() => decrypted.length >= 450)
			ws.emit('CB:ib,,offline', { tag: 'ib', attrs: {}, content: [{ tag: 'offline', attrs: { count: '450' } }] })
			await until(() => seen.length >= 450)
			await new Promise(resolve => setTimeout(resolve, 20))
			const all = Array.from({ length: 450 }, (_, i) => `ID${i}`)
			expect(decrypted).toEqual(all)
			expect(seen).toEqual(all)
		} finally {
			await teardown()
		}
	})
})
