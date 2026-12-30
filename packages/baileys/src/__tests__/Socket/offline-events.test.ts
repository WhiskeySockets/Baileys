import { jest } from '@jest/globals'
import P from 'pino'
import { proto } from '../../../WAProto/index.js'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { WAMessageContent } from '../../Types'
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
	/** what is in a message, if it isn't a text */
	const contents = new Map<string, WAMessageContent>()
	sock.signalRepository.decryptMessage = async ({ ciphertext }) => {
		const id = Buffer.from(ciphertext).toString()
		decrypted.push(id)
		return encodeWAMessage(contents.get(id) ?? { conversation: 'text' })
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
		contents,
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

/** Receives waiting messages after a reconnect and lists what the app gets */
const receiveBacklog = async (count: number, accountSyncCounter: number) => {
	const { sock, ws, decrypted, receive, teardown } = await setup(accountSyncCounter)
	const seen: string[] = []
	sock.ev.on('messages.upsert', ({ messages, type }) => seen.push(`${messages.length} ${type}`))
	sock.ev.on('chats.update', chats =>
		seen.push(`${chats.reduce((unread, chat) => unread + (chat.unreadCount || 0), 0)} unread`)
	)
	sock.ev.on('connection.update', update => update.receivedPendingNotifications && seen.push('all received'))

	try {
		receive(count)
		await until(() => decrypted.length === count)
		// longer than the 100 ms after which events go out if nothing else holds them
		await new Promise(resolve => setTimeout(resolve, 150))
		const early = [...seen]
		ws.emit('CB:ib,,offline', { tag: 'ib', attrs: {}, content: [{ tag: 'offline', attrs: { count: `${count}` } }] })
		await until(() => seen.includes('all received'))
		return { early, seen }
	} finally {
		await teardown()
	}
}

describe('messages that waited for a reconnect', () => {
	it('reach the app while they are handled, before the server has sent all of them', async () => {
		const { early, seen } = await receiveBacklog(450, 1)
		expect(seen).toEqual([...early, 'all received'])
		const total = (kind: string) =>
			early.filter(event => event.endsWith(kind)).reduce((sum, event) => sum + parseInt(event), 0)
		expect(total('append')).toBe(450)
		expect(total('unread')).toBe(450)
		// the first ones don't wait for the others, and most of them still come together
		expect(early.length).toBeGreaterThan(2)
		expect(early.length).toBeLessThan(45)
	})

	it('sends the waiting messages before the update while a live message is still being handled', async () => {
		const { sock, ws, receive, teardown } = await setup(1)
		const seen: string[] = []
		let resume!: () => void
		const gate = new Promise<void>(resolve => (resume = resolve))
		const { decryptMessage } = sock.signalRepository
		sock.signalRepository.decryptMessage = async args => {
			if (Buffer.from(args.ciphertext).toString() === 'LIVE') await gate
			return decryptMessage(args)
		}

		sock.ev.on('messages.upsert', ({ messages }) => seen.push(...messages.map(({ key }) => key.id!)))
		sock.ev.on('connection.update', update => update.receivedPendingNotifications && seen.push('done'))
		try {
			receive(2)
			ws.emit('CB:ib,,offline', { tag: 'ib', attrs: {}, content: [{ tag: 'offline', attrs: { count: '2' } }] })
			ws.emit('CB:message', {
				tag: 'message',
				attrs: { id: 'LIVE', from: '99900092@lid', type: 'text', t: '1700000000' },
				content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: Buffer.from('LIVE') }]
			} satisfies BinaryNode)
			await until(() => seen.includes('done'))
			expect(seen).toEqual(['ID0', 'ID1', 'done'])
		} finally {
			resume()
			await teardown()
		}
	})

	it('stay together during the first sync of a new login', async () => {
		expect(await receiveBacklog(450, 0)).toEqual({ early: [], seen: ['450 unread', '450 append', 'all received'] })
	})

	it('come before their deletion when it waits in a later part', async () => {
		const { sock, decrypted, contents, receive, teardown } = await setup(1)
		const seen: string[] = []
		const { REVOKE } = proto.Message.ProtocolMessage.Type
		// ID5 and ID251 are from the same person
		contents.set('ID251', { protocolMessage: { type: REVOKE, key: { id: 'ID5', fromMe: false } } })
		sock.ev.on('messages.upsert', ({ messages }) => {
			for (const { key, message } of messages) if (key.id === 'ID5') seen.push(`message ${message!.conversation}`)
		})
		sock.ev.on('messages.update', updates => {
			for (const { key, update } of updates) seen.push(`${key.id} ${update.message === null ? 'deleted' : 'changed'}`)
		})
		const { decryptMessage } = sock.signalRepository
		sock.signalRepository.decryptMessage = async args => {
			if (decrypted.length === 251) await until(() => seen.length > 0)
			return decryptMessage(args)
		}

		try {
			receive(400)
			await until(() => seen.length >= 2)
			expect(seen).toEqual(['message text', 'ID5 deleted'])
		} finally {
			await teardown()
		}
	})

	it('go on after a listener threw, without an error for the process', async () => {
		const { sock, receive, teardown } = await setup(1)
		const seen: string[] = []
		const uncaught = jest.fn()
		process.on('uncaughtException', uncaught)
		sock.ev.on('messages.upsert', ({ messages }) => {
			const isFirst = !seen.length
			seen.push(...messages.map(({ key }) => key.id!))
			if (isFirst) throw new Error('listener failed')
		})
		try {
			receive(250)
			await until(() => seen.length >= 250)
			await new Promise(resolve => setTimeout(resolve, 20))
			expect(seen).toEqual(Array.from({ length: 250 }, (_, i) => `ID${i}`))
			expect(uncaught).not.toHaveBeenCalled()
		} finally {
			process.off('uncaughtException', uncaught)
			await teardown()
		}
	})

	it('do not keep the next live one from being handled and answered when a listener throws on them', async () => {
		const { sock, ws, decrypted, receive, teardown } = await setup(1)
		const seen: string[] = []
		sock.ev.on('messages.upsert', ({ messages }) => seen.push(...messages.map(({ key }) => key.id!)))
		const sent = jest.spyOn(ws, 'send')
		try {
			receive(1)
			await until(() => seen.length === 1)
			// its events wait, as others went out just before
			receive(2)
			await until(() => decrypted.length === 2)
			await new Promise(resolve => setImmediate(resolve))
			expect(seen).toEqual(['ID0'])
			const listener = jest.fn(() => {
				sock.ev.off('messages.upsert', listener)
				throw new Error('listener failed')
			})
			sock.ev.on('messages.upsert', listener)
			ws.emit('CB:message', {
				tag: 'message',
				attrs: { id: 'LIVE', from: '99900092@lid', type: 'text', t: '1700000000' },
				content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: Buffer.from('LIVE') }]
			} satisfies BinaryNode)
			// the live one doesn't wait for the time after which those before it go out
			expect(listener).toHaveBeenCalledTimes(1)
			await until(() => seen.includes('LIVE'))
			expect(seen).toEqual(['ID0', 'ID1', 'LIVE'])
			await until(() => sent.mock.calls.some(([data]) => Buffer.from(data).includes('LIVE')))
		} finally {
			await teardown()
		}
	})

	it('do not stop the login when a listener throws on events that came before it was done', async () => {
		const { sock, ws, connect, decrypted, receive, teardown } = await setup(1)
		let isClosed = false
		let isOpen = false
		sock.ev.on('connection.update', ({ connection }) => (isClosed ||= connection === 'close'))
		try {
			ws.drop()
			await until(() => isClosed)
			sock.ev.on('connection.update', ({ connection }) => {
				if (connection === 'connecting') sock.ev.emit('chats.update', [{ id: 'early' }])
				if (connection === 'open') isOpen = true
			})
			const listener = jest.fn(() => {
				throw new Error('listener failed')
			})
			sock.ev.on('chats.update', listener)
			await connect()
			expect(listener).toHaveBeenCalledTimes(1)
			expect(isOpen).toBe(true)
			sock.ev.off('chats.update', listener)
			receive(3)
			await until(() => decrypted.length === 3)
		} finally {
			await teardown()
		}
	})

	it('reach the app also when the server never says that this was all', async () => {
		const { sock, receive, teardown } = await setup(1)
		const seen: string[] = []
		sock.ev.on('messages.upsert', ({ messages }) => seen.push(...messages.map(({ key }) => key.id!)))
		try {
			receive(300)
			await until(() => seen.length >= 300)
			expect(seen).toEqual(Array.from({ length: 300 }, (_, i) => `ID${i}`))
		} finally {
			await teardown()
		}
	})

	it('do not hold back others for long when the handler of one never ends', async () => {
		const { sock, ws, decrypted, receive, teardown } = await setup(1)
		const seen: string[] = []
		sock.ev.on('messages.upsert', ({ messages }) => seen.push(...messages.map(({ key }) => key.id!)))
		const { decryptMessage } = sock.signalRepository
		sock.signalRepository.decryptMessage = args =>
			decrypted.length === 50 && !Buffer.from(args.ciphertext).equals(Buffer.from('LIVE'))
				? new Promise(() => {})
				: decryptMessage(args)
		try {
			receive(100)
			await until(() => seen.length === 50)
			ws.emit('CB:ib,,offline', { tag: 'ib', attrs: {}, content: [{ tag: 'offline', attrs: { count: '100' } }] })
			const attrs = { id: 'LIVE', from: '99900092@lid', type: 'text', t: '1700000000' }
			const content = [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: Buffer.from('LIVE') }]
			ws.emit('CB:message', { tag: 'message', attrs, content } satisfies BinaryNode)
			await until(() => seen.length > 50)
			expect(seen.slice(50)).toEqual(['LIVE'])
		} finally {
			await teardown()
		}
	})

	it('are not held back by a sync of the app state that the server does not answer', async () => {
		const { sock, ws, decrypted, receive, teardown } = await setup(1)
		const seen: string[] = []
		sock.ev.on('messages.upsert', ({ messages }) => seen.push(...messages.map(({ key }) => key.id!)))
		sock.ev.on('connection.update', update => update.receivedPendingNotifications && seen.push('all received'))
		try {
			ws.emit('CB:notification', {
				tag: 'notification',
				attrs: { id: 'SYNC', from: 's.whatsapp.net', type: 'server_sync', t: '1700000000', offline: '0' },
				content: [{ tag: 'collection', attrs: { name: 'regular', version: '2' } }]
			} satisfies BinaryNode)
			receive(100)
			await until(() => seen.length === 100)
			expect(seen).toEqual(decrypted)
			expect(seen).not.toContain('all received')
		} finally {
			await teardown()
		}
	})

	it.each([false, true])('bring their receipts in a few events, with the end of the catch-up: %s', async isDone => {
		const { sock, ws, teardown } = await setup(1)
		let receipts = 0
		let events = 0
		sock.ev.on('messages.update', updates => {
			receipts += updates.length
			events++
		})
		try {
			for (let i = 0; i < 300; i++) {
				const attrs = { id: `ID${i}`, from: '99900012@lid', t: '1700000000', offline: '0' }
				ws.emit('CB:receipt', { tag: 'receipt', attrs } satisfies BinaryNode)
			}

			if (isDone) {
				ws.emit('CB:ib,,offline', { tag: 'ib', attrs: {}, content: [{ tag: 'offline', attrs: { count: '300' } }] })
			}

			await until(() => receipts === 300)
			expect(events).toBeLessThan(30)
		} finally {
			await teardown()
		}
	})

	it.each([1, 2, 3, 5, 10, 22, 30, 45, 60])(
		'reach the app before the close when the connection drops after %i turns of the event loop',
		async turns => {
			const { sock, ws, decrypted, receive, teardown } = await setup(1)
			const seen: string[] = []
			sock.ev.on('messages.upsert', ({ messages }) => seen.push(...messages.map(({ key }) => key.id!)))
			sock.ev.on('connection.update', ({ connection }) => connection === 'close' && seen.push('close'))
			try {
				receive(700)
				for (let i = 0; i < turns; i++) await new Promise(resolve => setImmediate(resolve))
				ws.drop()
				await until(() => seen.includes('close'))
				await new Promise(resolve => setTimeout(resolve, 20))
				// what was decrypted can't come again; the rest was not answered, so the server still has it
				expect(decrypted.length).toBeGreaterThan(0)
				expect(decrypted.length).toBeLessThan(700)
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

	it.each(['fails', 'gets no answer from the transport', 'is in progress while the connection ends'])(
		'delivers a channel post once if its acknowledgement %s',
		async how => {
			const { sock, ws, teardown } = await setup(1)
			const seen: string[] = []
			sock.ev.on('messages.upsert', ({ messages }) => seen.push(...messages.map(({ key }) => key.id!)))
			const { send } = ws
			let asked = 0
			ws.send = () => {
				asked++
				if (how === 'fails') throw new Error('write failed')
				return true
			}

			try {
				ws.emit('CB:message', {
					tag: 'message',
					attrs: { id: 'POST', server_id: '1', from: '120363000000000001@newsletter', type: 'text', t: '1700000000' },
					content: [{ tag: 'plaintext', attrs: {}, content: proto.Message.encode({ conversation: 'post' }).finish() }]
				} satisfies BinaryNode)
				await until(() => asked > 0)
				if (how !== 'fails') await (how.startsWith('is') ? sock.disconnect() : sock.end(undefined))
				await new Promise(resolve => setTimeout(resolve, 150))
				expect(seen).toEqual(['POST'])
			} finally {
				ws.send = send
				await teardown()
			}
		},
		20_000
	)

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

	it('wires single-immediate yields after the first turn on the socket', async () => {
		const { decrypted, receive, teardown } = await setup(1)
		// a batch that takes 10 ms ends early, which would add pauses on a slow machine
		const clock = jest.spyOn(performance, 'now').mockReturnValue(performance.now())
		let immediates = 0
		const realSetImmediate = globalThis.setImmediate
		const spy = jest.spyOn(globalThis, 'setImmediate').mockImplementation(((
			fn: (...args: unknown[]) => void,
			...args: unknown[]
		) => {
			immediates++
			return realSetImmediate(fn, ...args)
		}) as typeof setImmediate)
		try {
			receive(60)
			await until(() => decrypted.length === 60)
			// 60 messages / batchSize 10 = 6 yields: 1 full nextTurn (2 immediates) + 5 single immediates = 7.
			// Without yieldAgain wired in messages-recv.ts this takes 12 immediates.
			expect(immediates).toBeGreaterThanOrEqual(6)
			expect(immediates).toBeLessThanOrEqual(9)
		} finally {
			spy.mockRestore()
			clock.mockRestore()
			await teardown()
		}
	})
})
