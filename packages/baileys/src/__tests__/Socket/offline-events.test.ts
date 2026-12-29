import { jest } from '@jest/globals'
import P from 'pino'
import { proto } from '../../../WAProto/index.js'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { WAMessage, WAMessageContent } from '../../Types'
import { type BinaryNode, encodeBinaryNode } from '../../WABinary'

/** a server that accepts the connection and answers nothing after the handshake */
class FakeSocketClient extends AbstractSocketClient {
	open = false
	frames = 0
	sent: Buffer[] = []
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
	send(data: Uint8Array | string, cb?: (err?: Error) => void) {
		this.sent.push(Buffer.from(data))
		cb?.()
		if (++this.frames === 1) {
			queueMicrotask(() => this.emit('frame', proto.HandshakeMessage.encode({ serverHello: {} }).finish()))
		}

		return true
	}
}

/** what the next `message` event of the client holds */
let nextFrames: BinaryNode[] = []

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
		decodeFrame: async (_: Uint8Array, onFrame: (frame: BinaryNode) => void) => nextFrames.splice(0).forEach(onFrame)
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

const setup = async (accountSyncCounter: number, ignoredChat?: string) => {
	const { state, clear } = await makeSession()
	state.creds.me = { id: '15550000001:1@s.whatsapp.net', lid: '9990001:1@lid', name: 'Test' }
	state.creds.accountSyncCounter = accountSyncCounter
	const sock = makeWASocket({
		auth: state,
		logger: P({ level: 'silent' }),
		markOnlineOnConnect: false,
		fireInitQueries: false,
		autoConnect: false,
		reconnect: false,
		shouldIgnoreJid: jid => jid === ignoredChat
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
		state,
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
		receiveLive: (i: number) => {
			const attrs = { id: `ID${i}`, from: `999000${i % 3}2@lid`, type: 'text', t: '1700000000' }
			const content = [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: Buffer.from(attrs.id) }]
			ws.emit('CB:message', { tag: 'message', attrs, content } satisfies BinaryNode)
		},
		teardown: async () => {
			await sock.end(undefined)
			await clear()
		}
	}
}

/** 200 at a time also when the computer is slow: a part also ends after 100 ms */
const stopClock = () => jest.spyOn(performance, 'now').mockReturnValue(performance.now())

afterEach(() => {
	jest.restoreAllMocks()
})

/** how many messages are in the events of a kind, see {@link receiveBacklog} */
const totalOf = (events: string[], kind: string) =>
	events.filter(event => event.endsWith(kind)).reduce((sum, event) => sum + parseInt(event), 0)

/** Receives waiting messages after a reconnect and lists what the app gets */
const receiveBacklog = async (count: number, accountSyncCounter: number) => {
	const { sock, ws, decrypted, receive, teardown } = await setup(accountSyncCounter)
	stopClock()
	const seen: string[] = []
	sock.ev.on('messages.upsert', ({ messages, type }) => seen.push(`${messages.length} ${type}`))
	sock.ev.on('chats.update', chats =>
		seen.push(`${chats.reduce((unread, chat) => unread + (chat.unreadCount || 0), 0)} unread`)
	)
	sock.ev.on('connection.update', update => update.receivedPendingNotifications && seen.push('all received'))

	try {
		let waiting = count
		ws.on('offline-backlog', (size: number) => (waiting = size))
		receive(count)
		await until(() => decrypted.length === count && !waiting)
		if (accountSyncCounter) {
			await until(() => totalOf(seen, 'append') === count && totalOf(seen, 'unread') === count)
		} else {
			// held on purpose, for longer than the 100 ms after which events go out if nothing holds them
			await new Promise(resolve => setTimeout(resolve, 150))
		}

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
		expect(totalOf(early, 'append')).toBe(450)
		expect(totalOf(early, 'unread')).toBe(450)
		// the first ones don't wait for the others, and most of them still come together
		expect(early.length).toBeGreaterThan(2)
		expect(early.length).toBeLessThan(45)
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

	it.each([1, 3, 10, 30])(
		'are not overtaken by live ones, which come after %i turns of the event loop',
		async turns => {
			const { sock, ws, decrypted, receive, receiveLive, teardown } = await setup(1)
			const seen: string[] = []
			sock.ev.on('messages.upsert', ({ messages }) => seen.push(...messages.map(({ key }) => key.id!)))
			try {
				receive(300)
				for (let i = 0; i < turns; i++) await new Promise(resolve => setImmediate(resolve))
				ws.emit('CB:ib,,offline', { tag: 'ib', attrs: {}, content: [{ tag: 'offline', attrs: { count: '300' } }] })
				expect(decrypted.length).toBeLessThan(300)
				for (let i = 300; i < 360; i++) receiveLive(i)
				await until(() => seen.length >= 360)
				for (const chat of [0, 1, 2]) {
					const ids = seen.map(id => Number(id.slice(2))).filter(i => i % 3 === chat)
					expect(ids).toEqual(Array.from({ length: 120 }, (_, i) => i * 3 + chat))
				}
			} finally {
				await teardown()
			}
		}
	)

	it('are not overtaken by a bot reply in their chat or a status in their group', async () => {
		const { sock, ws, decrypted, receive, teardown } = await setup(1)
		const seen: string[] = []
		sock.ev.on('messages.upsert', ({ messages }) => seen.push(...messages.map(({ key }) => key.id!)))
		const emit = (tag: string, id: string, attrs: BinaryNode['attrs'], extra: BinaryNode[] = []) => {
			const enc = { tag: 'enc', attrs: { v: '2', type: 'msg' }, content: Buffer.from(id) }
			const content = [enc, ...extra]
			ws.emit(`CB:${tag}`, {
				tag,
				attrs: { id, type: 'text', t: '1700000000', ...attrs },
				content
			} satisfies BinaryNode)
		}

		const group = { from: '120363000000000001@g.us', participant: '99900012@lid' }
		const target = { tag: 'meta', attrs: { target_chat_jid_lid: '99900012@lid' } }
		try {
			receive(300)
			emit('message', 'OLDER', { ...group, offline: '0' })
			emit('status', 'STATUS', group)
			emit('message', 'BOT', { from: '867051314767696@bot' }, [target, { tag: 'bot', attrs: {} }])
			await until(() => seen.length >= 303)
			expect(decrypted.slice(-3)).toEqual(['OLDER', 'STATUS', 'BOT'])
			expect(seen.slice(-3)).toEqual(['OLDER', 'STATUS', 'BOT'])
		} finally {
			await teardown()
		}
	})

	it.each([
		['the phone', '99900072@lid', 'the computer', { from: '99900072:5@lid' }],
		['the computer', '99900072:5@lid', 'the phone', { from: '99900072@lid' }],
		['the computer', '99900072:5@lid', 'our phone', { from: '9990001@lid', recipient: '99900072@lid' }]
	])('from %s of a contact (%s) are not overtaken by a live one from %s', async (_older, from, _live, attrs) => {
		const { sock, ws, receive, teardown } = await setup(1)
		const seen: string[] = []
		sock.ev.on('messages.upsert', ({ messages }) => seen.push(...messages.map(({ key }) => key.id!)))
		const emit = (id: string, attrs: BinaryNode['attrs']) => {
			const content = [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: Buffer.from(id) }]
			ws.emit('CB:message', { tag: 'message', attrs: { id, type: 'text', t: '1700000000', ...attrs }, content })
		}

		try {
			receive(100)
			emit('OLDER', { from, offline: '0' })
			emit('LIVE', attrs)
			await until(() => seen.length >= 102)
			expect(seen.filter(id => !id.startsWith('ID'))).toEqual(['OLDER', 'LIVE'])
		} finally {
			await teardown()
		}
	})

	it('go to the app when the server is done, and the rest without waiting for the last one', async () => {
		const { sock, ws, decrypted, receive, teardown } = await setup(1)
		const seen: string[] = []
		sock.ev.on('messages.upsert', ({ messages }) => seen.push(...messages.map(({ key }) => key.id!)))
		sock.ev.on('connection.update', update => update.receivedPendingNotifications && seen.push('all received'))
		let letGo = () => {}

		const isOver = new Promise<void>(resolve => (letGo = resolve))
		const { decryptMessage } = sock.signalRepository
		sock.signalRepository.decryptMessage = async args => {
			if (Buffer.from(args.ciphertext).toString() === 'ID449') await isOver
			return decryptMessage(args)
		}

		const all = Array.from({ length: 450 }, (_, i) => `ID${i}`)
		try {
			receive(450)
			await until(() => decrypted.length > 20)
			ws.emit('CB:ib,,offline', { tag: 'ib', attrs: {}, content: [{ tag: 'offline', attrs: { count: '450' } }] })
			expect(seen.length).toBeGreaterThan(0)
			expect(seen.length).toBeLessThan(200)
			await until(() => seen.length >= 449)
			expect(seen).toEqual(all.slice(0, 449))
			letGo()
			await until(() => seen.includes('all received'))
			expect(seen).toEqual([...all, 'all received'])
		} finally {
			letGo()
			await teardown()
		}
	})

	it('are all there before the app hears that it is up to date, and live ones do not put that off', async () => {
		const { sock, ws, decrypted, receive, receiveLive, teardown } = await setup(1)
		const seen: string[] = []
		sock.ev.on('messages.upsert', ({ messages }) => seen.push(...messages.map(({ key }) => key.id!)))
		sock.ev.on('connection.update', update => update.receivedPendingNotifications && seen.push('all received'))
		// the live ones are not done before the test is
		let letGo = () => {}

		const isOver = new Promise<void>(resolve => (letGo = resolve))
		const { decryptMessage } = sock.signalRepository
		sock.signalRepository.decryptMessage = async args => {
			if (Number(Buffer.from(args.ciphertext).toString().slice(2)) >= 300) await isOver
			return decryptMessage(args)
		}

		try {
			receive(300)
			await until(() => decrypted.length > 20)
			ws.emit('CB:ib,,offline', { tag: 'ib', attrs: {}, content: [{ tag: 'offline', attrs: { count: '300' } }] })
			for (let i = 300; i < 310; i++) receiveLive(i)
			expect(decrypted.length).toBeLessThan(300)
			await until(() => seen.includes('all received'))
			expect(seen).toEqual([...Array.from({ length: 300 }, (_, i) => `ID${i}`), 'all received'])
		} finally {
			letGo()
			await teardown()
		}
	})

	it('are all there before the app hears that it is up to date, also while the app state is synced', async () => {
		const { sock, ws, decrypted, receive, teardown } = await setup(1)
		const seen: string[] = []
		sock.ev.on('messages.upsert', ({ messages }) => seen.push(...messages.map(({ key }) => key.id!)))
		sock.ev.on('connection.update', update => update.receivedPendingNotifications && seen.push('all received'))
		try {
			receive(300)
			// the last one starts a sync that the server never answers
			ws.emit('CB:notification', {
				tag: 'notification',
				attrs: { id: 'SYNC', from: 's.whatsapp.net', type: 'server_sync', t: '1700000000', offline: '0' },
				content: [{ tag: 'collection', attrs: { name: 'regular', version: '2' } }]
			} satisfies BinaryNode)
			await until(() => decrypted.length > 20)
			ws.emit('CB:ib,,offline', { tag: 'ib', attrs: {}, content: [{ tag: 'offline', attrs: { count: '301' } }] })
			expect(decrypted.length).toBeLessThan(300)
			await until(() => seen.includes('all received'))
			expect(seen).toEqual([...Array.from({ length: 300 }, (_, i) => `ID${i}`), 'all received'])
		} finally {
			await teardown()
		}
	})

	it('are all there before the app hears that it is up to date, also while a function of the app runs', async () => {
		const { sock, ws, decrypted, receive, teardown } = await setup(1)
		const seen: string[] = []
		sock.ev.on('messages.upsert', ({ messages }) => seen.push(...messages.map(({ key }) => key.id!)))
		sock.ev.on('connection.update', update => update.receivedPendingNotifications && seen.push('all received'))
		try {
			receive(300)
			await until(() => decrypted.length > 20)
			ws.emit('CB:ib,,offline', { tag: 'ib', attrs: {}, content: [{ tag: 'offline', attrs: { count: '300' } }] })
			expect(decrypted.length).toBeLessThan(300)
			void sock.ev.createBufferedFunction(() => new Promise(() => {}))()
			await until(() => seen.includes('all received'))
			expect(seen).toEqual([...Array.from({ length: 300 }, (_, i) => `ID${i}`), 'all received'])
		} finally {
			await teardown()
		}
	})

	it.each([
		['leaves it to the server and writes nothing', 503, ['ID0'], []],
		[
			'handles it after a logout, as the server does not send it again',
			401,
			['ID0', 'LIVE'],
			['15550000002@s.whatsapp.net']
		]
	])('hold up a live one, and the end of the connection %s', async (_name, reason, expected, mappings) => {
		const { sock, ws, receive, teardown } = await setup(1)
		const seen: string[] = []
		const written: string[] = []
		let isClosed = false
		sock.ev.on('messages.upsert', ({ messages }) => seen.push(...messages.map(({ key }) => key.id!)))
		sock.ev.on('connection.update', ({ connection }) => (isClosed ||= connection === 'close'))
		let letGo = () => {}

		const isOver = new Promise<void>(resolve => (letGo = resolve))
		let isHeld = false
		const { decryptMessage, lidMapping } = sock.signalRepository
		sock.signalRepository.decryptMessage = async args => {
			isHeld = true
			await isOver
			return decryptMessage(args)
		}

		sock.signalRepository.migrateSession = async () => ({ migrated: 0, skipped: 0, total: 0 })
		lidMapping.storeLIDPNMappings = async pairs => void written.push(...pairs.map(({ pn }) => pn))
		try {
			receive(1)
			await until(() => isHeld)
			const attrs = { id: 'LIVE', from: '99900002@lid', sender_pn: '15550000002@s.whatsapp.net', type: 'text' }
			const content = [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: Buffer.from('LIVE') }]
			ws.emit('CB:message', { tag: 'message', attrs: { ...attrs, t: '1700000000' }, content } satisfies BinaryNode)
			ws.emit('CB:failure', { tag: 'failure', attrs: { reason: String(reason) } } satisfies BinaryNode)
			await new Promise(resolve => setTimeout(resolve, 20))
			letGo()
			await until(() => isClosed && seen.length >= expected.length && written.length >= mappings.length)
			// nothing more comes after that
			await new Promise(resolve => setTimeout(resolve, 20))
			expect(seen).toEqual(expected)
			expect(written).toEqual(mappings)
		} finally {
			letGo()
			await teardown()
		}
	})

	it('hold up a live one, which reaches the app before it hears of the logout', async () => {
		const { sock, ws, teardown } = await setup(1)
		const seen: string[] = []
		sock.ev.on('messages.upsert', ({ messages }) => seen.push(...messages.map(({ key }) => key.id!)))
		sock.ev.on('connection.update', ({ connection }) => connection === 'close' && seen.push('close'))
		const { decryptMessage, lidMapping } = sock.signalRepository
		sock.signalRepository.decryptMessage = async args => {
			await new Promise(resolve => setTimeout(resolve, 20))
			return decryptMessage(args)
		}

		// the older one doesn't get to its turn
		const store = jest.fn(() => new Promise<void>(() => {}))
		lidMapping.storeLIDPNMappings = store
		sock.signalRepository.migrateSession = async () => ({ migrated: 0, skipped: 0, total: 0 })
		const emit = (id: string, attrs: Record<string, string>) => {
			const content = [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: Buffer.from(id) }]
			const all = { id, from: '99900002@lid', type: 'text', t: '1700000000', ...attrs }
			ws.emit('CB:message', { tag: 'message', attrs: all, content } satisfies BinaryNode)
		}

		try {
			emit('OLDER', { offline: '0', sender_pn: '15550000002@s.whatsapp.net' })
			await until(() => store.mock.calls.length > 0)
			emit('LIVE', {})
			await new Promise(resolve => setImmediate(resolve))
			ws.emit('CB:failure', { tag: 'failure', attrs: { reason: '401' } } satisfies BinaryNode)
			await until(() => seen.length >= 2)
			expect(seen).toEqual(['LIVE', 'close'])
		} finally {
			await teardown()
		}
	})

	it('hold up a live chat history, whose download does not hold up the close after a logout', async () => {
		const { sock, ws, contents, decrypted, teardown } = await setup(1)
		const download = jest.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise(() => {}))
		let isClosed = false
		sock.ev.on('connection.update', ({ connection }) => (isClosed ||= connection === 'close'))
		let letGo = () => {}

		const isOver = new Promise<void>(resolve => (letGo = resolve))
		const { decryptMessage } = sock.signalRepository
		sock.signalRepository.decryptMessage = async args => {
			const content = decryptMessage(args)
			await isOver
			return content
		}

		contents.set('HISTORY', {
			protocolMessage: {
				type: proto.Message.ProtocolMessage.Type.HISTORY_SYNC_NOTIFICATION,
				historySyncNotification: {
					syncType: proto.HistorySync.HistorySyncType.RECENT,
					directPath: '/history',
					mediaKey: Buffer.alloc(32, 1)
				}
			}
		})
		const own = '9990001@lid'
		const emit = (id: string, attrs: Record<string, string>) => {
			const content = [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: Buffer.from(id) }]
			const all = { id, from: own, recipient: own, type: 'text', t: '1700000000', ...attrs }
			ws.emit('CB:message', { tag: 'message', attrs: all, content } satisfies BinaryNode)
		}

		try {
			emit('OLDER', { offline: '0' })
			await until(() => decrypted.length === 1)
			emit('HISTORY', {})
			ws.emit('CB:failure', { tag: 'failure', attrs: { reason: '401' } } satisfies BinaryNode)
			await new Promise(resolve => setTimeout(resolve, 20))
			const startedAt = Date.now()
			letGo()
			await until(() => isClosed)
			expect(download).toHaveBeenCalled()
			expect(Date.now() - startedAt).toBeLessThan(1_000)
		} finally {
			letGo()
			download.mockRestore()
			await teardown()
		}
	})

	it('hold up a live channel post, which reaches the app before the close when the socket is ended', async () => {
		const { sock, ws, teardown } = await setup(1)
		const seen: string[] = []
		sock.ev.on('messages.upsert', ({ messages }) => seen.push(...messages.map(({ key }) => key.id!)))
		sock.ev.on('connection.update', ({ connection }) => connection === 'close' && seen.push('close'))
		let isHeld = false
		sock.signalRepository.migrateSession = async () => ({ migrated: 0, skipped: 0, total: 0 })
		sock.signalRepository.lidMapping.storeLIDPNMappings = () => {
			isHeld = true
			return new Promise(() => {})
		}

		const receivePost = (id: string, attrs: BinaryNode['attrs']) =>
			ws.emit('CB:message', {
				tag: 'message',
				attrs: { id, server_id: '1', from: '120363000000000001@newsletter', type: 'text', t: '1700000000', ...attrs },
				content: [{ tag: 'plaintext', attrs: {}, content: proto.Message.encode({ conversation: id }).finish() }]
			} satisfies BinaryNode)

		try {
			ws.emit('CB:message', {
				tag: 'message',
				attrs: {
					id: 'HANGS',
					from: '99900002@lid',
					sender_pn: '15550000002@s.whatsapp.net',
					t: '1700000000',
					offline: '0'
				},
				content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: Buffer.from('HANGS') }]
			} satisfies BinaryNode)
			await until(() => isHeld)
			receivePost('OLDER', { offline: '0' })
			receivePost('LIVE', {})
			await sock.end(undefined)
			expect(seen).toEqual(['OLDER', 'LIVE', 'close'])
		} finally {
			await teardown()
		}
	})

	describe('channel posts', () => {
		const nextTurn = () => new Promise(resolve => setImmediate(resolve))
		/** one post of each channel that waited and one live one, behind a message whose handler runs until `letGo` */
		const setupPosts = async (channels: string[], hasFakeTimers = false) => {
			const { sock, ws, teardown } = await setup(1)
			if (hasFakeTimers) jest.useFakeTimers({ doNotFake: ['setImmediate', 'queueMicrotask', 'nextTick'] })
			const seen: string[] = []
			sock.ev.on('messages.upsert', ({ messages }) => seen.push(...messages.map(({ key }) => key.id!)))
			sock.ev.on('connection.update', ({ connection }) => connection === 'close' && seen.push('close'))
			let isHeld = false
			let letGo!: () => void
			const isOver = new Promise<void>(resolve => (letGo = resolve))
			sock.signalRepository.migrateSession = async () => ({ migrated: 0, skipped: 0, total: 0 })
			sock.signalRepository.lidMapping.storeLIDPNMappings = () => {
				isHeld = true
				return isOver
			}

			const attrs = { from: '99900002@lid', sender_pn: '15550000002@s.whatsapp.net', t: '1700000000', offline: '0' }
			ws.emit('CB:message', {
				tag: 'message',
				attrs: { ...attrs, id: 'HELD' },
				content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: Buffer.from('HELD') }]
			} satisfies BinaryNode)
			while (!isHeld) await nextTurn()
			const receivePosts = () => {
				for (const isLive of [false, true]) {
					channels.forEach((channel, i) => {
						const id = `${channel} ${isLive ? 'live' : 'older'}`
						ws.emit('CB:message', {
							tag: 'message',
							attrs: {
								id,
								server_id: isLive ? '2' : '1',
								from: `12036300000000000${i}@newsletter`,
								type: 'text',
								t: '1700000000',
								...(isLive ? {} : { offline: '0' })
							},
							content: [{ tag: 'plaintext', attrs: {}, content: proto.Message.encode({ conversation: id }).finish() }]
						} satisfies BinaryNode)
					})
				}
			}

			return { sock, ws, seen, letGo, receivePosts, teardown }
		}

		const isOlderPost = (messages: WAMessage[]) => messages.some(({ key }) => key.id?.endsWith('older'))

		it.each([
			['throws', 'the connection goes on', ['A']],
			['throws', 'the connection goes on', ['A', 'B']],
			['throws', 'the socket is ended', ['A']],
			['throws', 'the socket is ended', ['A', 'B']],
			['flushes', 'the connection goes on', ['A']],
			['flushes', 'the socket is ended', ['A', 'B']]
		])('all arrive once when a listener %s on the older ones and %s, channels: %j', async (does, then, channels) => {
			const { sock, seen, letGo, receivePosts, teardown } = await setupPosts(channels)
			const listener = jest.fn(({ messages }: { messages: WAMessage[] }) => {
				if (!isOlderPost(messages)) return
				sock.ev.off('messages.upsert', listener)
				if (does === 'throws') throw new Error('listener failed')
				sock.ev.flush()
			})
			sock.ev.on('messages.upsert', listener)
			try {
				receivePosts()
				if (then === 'the connection goes on') {
					// the app can hold the events back itself
					sock.ev.buffer()
					letGo()
					await until(() => seen.includes(`${channels.at(-1)} live`))
				}

				await sock.end(undefined)
				const posts = seen.filter(id => id !== 'HELD')
				expect([...posts].sort()).toEqual([
					...channels.flatMap(channel => [`${channel} live`, `${channel} older`]),
					'close'
				])
				expect(posts.at(-1)).toBe('close')
				for (const channel of channels) {
					expect(posts.filter(id => id.startsWith(channel))).toEqual([`${channel} older`, `${channel} live`])
				}
			} finally {
				letGo()
				await teardown()
			}
		})

		it('stay new when a listener of an older one adds another old message', async () => {
			const { sock, seen, letGo, receivePosts, teardown } = await setupPosts(['A'])
			const types: string[] = []
			const added = { key: { remoteJid: '1@s.whatsapp.net', id: 'ADDED' }, message: { conversation: 'text' } }
			let isAdded: Promise<void> | undefined
			sock.ev.on('messages.upsert', ({ messages, type }) => {
				types.push(...messages.map(({ key }) => `${key.id} ${type}`))
				if (isOlderPost(messages)) isAdded = sock.upsertMessage(added, 'append')
			})
			try {
				receivePosts()
				sock.ev.buffer()
				letGo()
				await until(() => seen.includes('A live'))
				await isAdded
				expect(types.filter(type => !type.startsWith('HELD'))).toEqual([
					'A older append',
					'ADDED append',
					'A live notify'
				])
			} finally {
				letGo()
				await teardown()
			}
		})

		it('keep their order when the time to wait runs out while the connection closes', async () => {
			const { sock, ws, seen, letGo, receivePosts, teardown } = await setupPosts(['A'], true)
			try {
				receivePosts()
				jest.advanceTimersByTime(9_999)
				ws.close = async () => {
					ws.open = false
					await new Promise(resolve => setTimeout(resolve, 2))
				}

				const isEnded = sock.end(undefined)
				for (let i = 0; i < 2; i++) {
					await nextTurn()
					jest.advanceTimersByTime(1)
				}

				await isEnded
				expect(seen).toEqual(['A older', 'A live', 'close'])
			} finally {
				jest.useRealTimers()
				letGo()
				await teardown()
			}
		})
	})

	it('reach the app on the next connection of the socket also when a live one of another chat never ends', async () => {
		const { sock, ws, connect, receive, receiveLive, teardown } = await setup(1)
		const seen: string[] = []
		let isClosed = false
		sock.ev.on('messages.upsert', ({ messages }) => seen.push(...messages.map(({ key }) => key.id!)))
		sock.ev.on('connection.update', ({ connection }) => (isClosed ||= connection === 'close'))
		let isHung = false
		const { decryptMessage } = sock.signalRepository
		sock.signalRepository.decryptMessage = async args => {
			if (Buffer.from(args.ciphertext).toString() === 'ID3') {
				isHung = true
				await new Promise(() => {})
			}

			return decryptMessage(args)
		}

		try {
			receive(1)
			// in the chat of ID0
			receiveLive(3)
			await until(() => isHung)
			ws.drop()
			await until(() => isClosed)
			await connect()
			receive(3)
			await until(() => seen.length >= 3)
			expect(seen).toEqual(['ID0', 'ID1', 'ID2'])
		} finally {
			await teardown()
		}
	})

	it('are all there before the app hears that it is up to date, also while a live one of another chat is handled', async () => {
		const { sock, ws, decrypted, receive, teardown } = await setup(1)
		const seen: string[] = []
		sock.ev.on('messages.upsert', ({ messages }) => seen.push(...messages.map(({ key }) => key.id!)))
		sock.ev.on('connection.update', update => update.receivedPendingNotifications && seen.push('all received'))
		const { decryptMessage } = sock.signalRepository
		sock.signalRepository.decryptMessage = args =>
			Buffer.from(args.ciphertext).equals(Buffer.from('LIVE')) ? new Promise(() => {}) : decryptMessage(args)
		try {
			receive(300)
			await until(() => decrypted.length > 20)
			ws.emit('CB:ib,,offline', { tag: 'ib', attrs: {}, content: [{ tag: 'offline', attrs: { count: '300' } }] })
			expect(decrypted.length).toBeLessThan(300)
			ws.emit('CB:message', {
				tag: 'message',
				attrs: { id: 'LIVE', from: '99900092@lid', type: 'text', t: '1700000000' },
				content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: Buffer.from('LIVE') }]
			} satisfies BinaryNode)
			await until(() => seen.includes('all received'))
			expect(seen).toEqual([...Array.from({ length: 300 }, (_, i) => `ID${i}`), 'all received'])
		} finally {
			await teardown()
		}
	})

	it.each([true, false])(
		'do not make a live channel post get lost with the connection, behind one: %s',
		async isBehind => {
			const { sock, ws, connect, receive, teardown } = await setup(1)
			const seen: string[] = []
			let isClosed = false
			sock.ev.on('messages.upsert', ({ messages }) => seen.push(...messages.map(({ key }) => key.id!)))
			sock.ev.on('connection.update', ({ connection }) => (isClosed ||= connection === 'close'))
			let letGo = () => {}

			const isOver = new Promise<void>(resolve => (letGo = resolve))
			let isHeld = false
			const { decryptMessage } = sock.signalRepository
			sock.signalRepository.decryptMessage = async args => {
				isHeld = true
				await isOver
				return decryptMessage(args)
			}

			const receivePost = (id: string, attrs: BinaryNode['attrs']) =>
				ws.emit('CB:message', {
					tag: 'message',
					attrs: { id, server_id: '1', from: '120363000000000001@newsletter', type: 'text', t: '1700000000', ...attrs },
					content: [{ tag: 'plaintext', attrs: {}, content: proto.Message.encode({ conversation: id }).finish() }]
				} satisfies BinaryNode)

			try {
				receive(1)
				await until(() => isHeld)
				if (isBehind) receivePost('OLDER', { offline: '0' })
				receivePost('LIVE', {})
				ws.drop()
				letGo()
				await until(() => isClosed)
				await connect()
				const posts = () => seen.filter(id => !id.startsWith('ID'))
				await until(() => posts().length === (isBehind ? 2 : 1))
				expect(posts()).toEqual(isBehind ? ['OLDER', 'LIVE'] : ['LIVE'])
			} finally {
				letGo()
				await teardown()
			}
		}
	)

	it.each(['drops', 'is ended'])(
		'and live ones behind them are left to the server when the connection %s',
		async how => {
			const { sock, ws, state, decrypted, receive, receiveLive, teardown } = await setup(1)
			const seen: string[] = []
			sock.ev.on('messages.upsert', ({ messages }) => seen.push(...messages.map(({ key }) => key.id!)))
			sock.ev.on('connection.update', ({ connection }) => connection === 'close' && seen.push('close'))
			try {
				receive(300)
				for (let i = 300; i < 310; i++) receiveLive(i)
				await until(() => decrypted.length > 20)
				if (how === 'drops') ws.drop()
				else void sock.end(undefined)
				await until(() => seen.includes('close'))
				const atClose = [...decrypted]
				const sent = ws.sent.length
				const save = jest.spyOn(state.keys, 'set')
				await new Promise(resolve => setTimeout(resolve, 100))
				expect(atClose.length).toBeLessThan(300)
				expect(decrypted).toEqual(atClose)
				expect(seen).toEqual([...atClose, 'close'])
				expect(ws.sent).toHaveLength(sent)
				expect(save).not.toHaveBeenCalled()
			} finally {
				await teardown()
			}
		}
	)

	it('and live ones behind them are left to the server also when the socket has connected again', async () => {
		const { sock, ws, state, connect, decrypted, receiveLive, receive, teardown } = await setup(1)
		const seen: string[] = []
		let isClosed = false
		sock.ev.on('messages.upsert', ({ messages }) => seen.push(...messages.map(({ key }) => key.id!)))
		sock.ev.on('connection.update', ({ connection }) => (isClosed ||= connection === 'close'))
		// The first message can't be read, and its retry receipt takes until the next connection is open. The end of the
		// connection doesn't wait for that, but the messages behind it in the chat do
		let letGo = () => {}

		let isHeld = false
		const isOpenAgain = new Promise<void>(resolve => (letGo = resolve))
		const { decryptMessage } = sock.signalRepository
		sock.signalRepository.decryptMessage = async args => {
			if (Buffer.from(args.ciphertext).toString() !== 'ID0' || decrypted.length) return decryptMessage(args)
			isHeld = true
			throw new Error('Bad MAC')
		}

		const { get } = state.keys
		state.keys.get = async (...args) => {
			if (isHeld) await isOpenAgain
			return get(...args)
		}

		try {
			receive(1)
			receiveLive(3)
			await until(() => isHeld)
			await new Promise(resolve => setTimeout(resolve, 20))
			ws.drop()
			await until(() => isClosed)
			isHeld = false
			await connect()
			letGo()
			// a new one in the same chat, which has its turn after them
			receiveLive(6)
			await until(() => seen.includes('ID6'))
			expect(decrypted).toEqual(['ID6'])
		} finally {
			letGo()
			await teardown()
		}
	})

	it('that were dropped with the last connection do not put off the next batch', async () => {
		const ignored = '120363000000000009@g.us'
		const { ws, decrypted, connect, receive, teardown } = await setup(1, ignored)
		const request = Buffer.from(
			encodeBinaryNode({ tag: 'ib', attrs: {}, content: [{ tag: 'offline_batch', attrs: { count: '200' } }] })
		)
		const receiveFrames = (...frames: BinaryNode[]) => {
			nextFrames = frames
			ws.emit('message', Buffer.alloc(0))
		}

		try {
			receive(450)
			await until(() => decrypted.length > 20)
			expect(decrypted.length).toBeLessThan(200)
			ws.drop()
			await new Promise(resolve => setTimeout(resolve, 20))
			await connect()
			ws.sent = []
			const requests = () => ws.sent.filter(data => data.equals(request)).length
			receiveFrames({ tag: 'ib', attrs: {}, content: [{ tag: 'offline_preview', attrs: { count: '1' } }] })
			await until(() => requests() === 1)
			// a stanza that never gets into the queue, so nothing else tells that the queue is empty
			receiveFrames({ tag: 'message', attrs: { id: 'IGNORED', from: ignored, offline: '0' } })
			await new Promise(resolve => setTimeout(resolve, 200))
			expect(requests()).toBe(2)
		} finally {
			await teardown()
		}
	})
})
