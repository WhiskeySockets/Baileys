import { jest } from '@jest/globals'
import { NoiseSession } from 'baileys-core'
import P from 'pino'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { ConnectionState, ReconnectContext } from '../../Types'
import type { BinaryNode } from '../../WABinary'

/**
 * A WebSocket stand-in with a real open/close life: `connect()` starts a connection
 * (it never completes the Noise handshake), `close()` ends it and emits `close`.
 */
class FakeSocketClient extends AbstractSocketClient {
	state: 'none' | 'connecting' | 'closed' = 'none'
	connects = 0
	opened = false
	get isOpen() {
		return this.opened
	}
	get isClosed() {
		return this.state !== 'connecting'
	}
	get isClosing() {
		return false
	}
	get isConnecting() {
		return this.state === 'connecting'
	}
	connect() {
		if (this.state === 'connecting') return
		this.state = 'connecting'
		this.connects += 1
	}
	async close() {
		if (this.state !== 'connecting') return
		this.state = 'closed'
		this.emit('close')
	}
	send(_data: Uint8Array | string, cb?: (err?: Error) => void) {
		cb?.()
		return true
	}
	/** the server or the network drops the connection */
	drop() {
		this.state = 'closed'
		this.emit('close')
	}
}

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

// a copy, as Bun puts the mock into the imported module itself
const noiseHandler = { ...(await import('../../Utils/noise-handler')) }
/** set by a test to decide how the next frames are decoded */
let latestNoise: ReturnType<typeof noiseHandler.makeNoiseHandler>
let decoding: Promise<void> | undefined
jest.unstable_mockModule('../../Utils/noise-handler', () => ({
	...noiseHandler,
	makeNoiseHandler: (...args: Parameters<typeof noiseHandler.makeNoiseHandler>) => {
		const handler = noiseHandler.makeNoiseHandler(...args)
		const decodeFrame = handler.decodeFrame
		handler.decodeFrame = (...frame) => decoding ?? decodeFrame(...frame)
		latestNoise = handler
		return handler
	}
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { DisconnectReason } = await import('../../Types')
const { defaultReconnectPolicy } = await import('../../Utils')
const { makeSession } = await import('../TestUtils/session')

const tick = (ms = 20) => new Promise(resolve => setTimeout(resolve, ms))

const ME = { id: '1234567890:1@s.whatsapp.net', name: 'Me' }

const setup = async (config: Partial<Parameters<typeof makeWASocket>[0]> = {}, loggedIn = true) => {
	const { state, clear } = await makeSession()
	if (loggedIn) state.creds.me = { ...ME }
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		auth: state,
		markOnlineOnConnect: false,
		defaultQueryTimeoutMs: 200,
		...config
	})
	const ws = sock.ws as unknown as FakeSocketClient
	const updates: Partial<ConnectionState>[] = []
	sock.ev.on('connection.update', update => updates.push(update))
	const connections = () => updates.filter(u => u.connection).map(u => u.connection)
	/** the server accepts the login */
	const loginSucceeds = () => ws.emit('CB:success', { tag: 'success', attrs: {} })
	return {
		sock,
		ws,
		updates,
		connections,
		loginSucceeds,
		teardown: async () => {
			await sock.destroy()
			await clear()
		}
	}
}

describe('socket Noise cleanup', () => {
	it('releases each session across two reconnects and destruction during the next handshake', async () => {
		const { sock, ws, loginSucceeds, teardown } = await setup({ autoConnect: false, reconnect: () => 0 })
		const free = jest.spyOn(NoiseSession.prototype, 'free')
		try {
			const opened = sock.connect()
			loginSucceeds()
			await opened
			for (let count = 1; count <= 2; count++) {
				const previous = latestNoise
				await previous.finishInit()
				ws.drop()
				await tick()
				expect(ws.connects).toBe(count + 1)
				expect(latestNoise).not.toBe(previous)
				expect(() => previous.encodeFrame(Buffer.of(1))).toThrow('Noise session closed')
				expect(() => latestNoise.authenticate(Buffer.of(1))).not.toThrow()
				expect(free).toHaveBeenCalledTimes(count)
				if (count === 1) loginSucceeds()
			}

			ws.opened = true
			ws.emit('open')
			expect(ws.listenerCount('frame')).toBeGreaterThan(0)
			await sock.destroy()
			await tick()
			expect(free).toHaveBeenCalledTimes(3)
		} finally {
			free.mockRestore()
			await teardown()
		}
	})

	it.each(['end', 'destroy'] as const)(
		'keeps the writer for a save and final stanzas when a frame calls %s',
		async close => {
			const { ack, makeServer } = await import('../fixtures/noise-server')
			const { decodeBinaryNode, encodeBinaryNode } = await import('../../WABinary')
			const { encodeWAMessage } = await import('../../Utils/generics')
			const { inboundDecryptions } = await import('../../Utils/inbound-decryption')
			const logger = P({ level: 'silent' })
			logger.child = () => logger as never
			const errors = jest.spyOn(logger, 'error')
			const { sock, ws, teardown } = await setup({ logger, fireInitQueries: false })
			const server = makeServer()
			const inbound: BinaryNode = {
				tag: 'message',
				attrs: { id: 'SAVING', from: '9990002@lid', type: 'text', t: '1700000000' },
				content: [{ tag: 'enc', attrs: { type: 'msg', v: '2' }, content: Buffer.of(1) }]
			}
			const wire: Buffer[] = []
			const seen: string[] = []
			let save!: () => void
			const saved = new Promise<void>(resolve => (save = resolve))
			let started!: () => void
			const saving = new Promise<void>(resolve => (started = resolve))
			try {
				latestNoise.encodeFrame(Buffer.from('hello'))
				await latestNoise.finishInit()
				ws.opened = true
				ws.send = (bytes, cb) => {
					wire.push(Buffer.from(bytes))
					cb?.()
					return true
				}

				sock.ev.flush()
				sock.ev.on('messages.upsert', ({ messages }) => seen.push(...messages.map(msg => msg.key.id!)))
				sock.ev.on('connection.update', update => {
					if (update.connection === 'close') {
						seen.push('close')
						void sock
							.sendPresenceUpdate('paused', '9990002@s.whatsapp.net')
							.catch(err => logger.error({ err }, 'final write failed'))
					}
				})
				sock.signalRepository.decryptMessage = async options => {
					const message = inboundDecryptions.get(options)
					if (!message) throw new Error('missing inbound message')
					message.hasUsedKey = true
					started()
					await saved
					return encodeWAMessage({ conversation: 'saved' })
				}

				ws.emit('message', server.send(encodeBinaryNode(inbound)))
				await saving
				sock.registerConnectionEndHandler(() => sock.sendMessageAck(inbound))
				sock.registerSocketEndHandler(() => sock.sendNode({ tag: 'presence', attrs: { type: 'unavailable' } }))
				// A failed close can leave the transport writable while the end handlers run.
				ws.close = async () => {
					throw new Error('close failed')
				}

				jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] })
				const turn = () => new Promise<void>(resolve => setImmediate(resolve))
				let closing: Promise<void> | undefined
				ws.once('frame', () => {
					closing = sock[close](undefined)
				})
				ws.emit('message', server.send(encodeBinaryNode(ack(1))))
				await turn()
				expect(closing).toBeDefined()
				// Past the ordinary two-second wait, only a message that consumed its key can hold the close.
				jest.advanceTimersByTime(3_000)
				await turn()
				expect(seen).toEqual([])
				save()
				await closing
				expect(seen).toEqual(['SAVING', 'close'])
				expect(errors).not.toHaveBeenCalled()
				const sent = await Promise.all(wire.map(bytes => decodeBinaryNode(server.read(bytes))))
				expect(sent.map(node => node.tag)).toEqual(
					close === 'end' ? ['receipt', 'ack', 'presence', 'chatstate'] : ['receipt', 'ack', 'chatstate', 'presence']
				)
				expect(() => latestNoise.encodeFrame(Buffer.of(1))).toThrow('Noise session closed')
			} finally {
				jest.useRealTimers()
				save()
				errors.mockRestore()
				await teardown()
			}
		}
	)

	it('delivers queued frames when the socket closes in the first frame listener', async () => {
		const { ack, compressed, makeServer } = await import('../fixtures/noise-server')
		const { encodeBinaryNode } = await import('../../WABinary')
		const { sock, ws, loginSucceeds, teardown } = await setup({ autoConnect: false, reconnect: false })
		const free = jest.spyOn(NoiseSession.prototype, 'free')
		try {
			const opened = sock.connect()
			loginSucceeds()
			await opened
			await latestNoise.finishInit()
			const server = makeServer()
			const frame = (id: number) => server.send(encodeBinaryNode(ack(id)))
			const received: BinaryNode[] = []
			ws.on('frame', (node: BinaryNode) => {
				received.push(node)
				if (received.length === 1) ws.drop()
			})
			const closed = new Promise<void>(resolve => {
				sock.ev.on('connection.update', update => {
					if (update.connection === 'close') resolve()
				})
			})
			ws.emit('message', Buffer.concat([frame(1), server.send(compressed(ack(2)))]))
			ws.emit('message', frame(3))
			await closed
			expect(received).toEqual([ack(1), ack(2), ack(3)])
			expect(free).toHaveBeenCalledTimes(1)
		} finally {
			free.mockRestore()
			await teardown()
		}
	})
})

describe('edge routing', () => {
	const endpoint = 'wss://web.whatsapp.com/ws/chat'
	it.each([
		[endpoint, ['-_8H']],
		[`${endpoint}?ED=explicit`, ['explicit']],
		['wss://example.org/ws/chat', []],
		['ws://web.whatsapp.com/ws/chat', []]
	] as const)('handles the stored route for %s without mutating the input', async (href, expected) => {
		const { state, clear } = await makeSession()
		state.creds.routingInfo = Buffer.from([251, 255, 7])
		const url = new URL(href)
		const sock = makeWASocket({ auth: state, autoConnect: false, waWebSocketUrl: url })
		try {
			expect(sock.ws.url.searchParams.getAll('ED')).toEqual(expected)
			expect(url.href).toBe(href)
		} finally {
			await sock.destroy()
			await clear()
		}
	})
})

describe('default lifecycle (autoConnect omitted)', () => {
	it('connects on creation and destroys the socket when the connection ends, as before', async () => {
		const { sock, ws, updates, connections, teardown } = await setup()
		try {
			expect(ws.connects).toBe(1)
			expect(sock.status).toBe('connecting')
			await tick()
			expect(connections()).toEqual(['connecting'])

			ws.drop()
			await tick()

			expect(connections()).toEqual(['connecting', 'close'])
			expect(updates.at(-1)?.lastDisconnect?.initiatedBy).toBeUndefined()
			expect(sock.status).toBe('destroyed')
			expect(ws.connects).toBe(1)
			await expect(sock.connect()).rejects.toThrow('destroyed')
		} finally {
			await teardown()
		}
	})

	it('connect() resolves once the connection opens', async () => {
		const { sock, loginSucceeds, teardown } = await setup()
		try {
			const opened = sock.connect()
			loginSucceeds()
			await expect(opened).resolves.toBeUndefined()
			expect(sock.status).toBe('open')
		} finally {
			await teardown()
		}
	})

	it('ignores the reconnect option', async () => {
		const retry = jest.fn(() => 0)
		const { sock, ws, teardown } = await setup({ reconnect: retry })
		try {
			ws.drop()
			await tick()
			expect(retry).not.toHaveBeenCalled()
			expect(sock.status).toBe('destroyed')
		} finally {
			await teardown()
		}
	})
})

describe('autoConnect: false', () => {
	it('does not connect until connect() is called', async () => {
		const { sock, ws, connections, loginSucceeds, teardown } = await setup({ autoConnect: false })
		try {
			await tick()
			expect(ws.connects).toBe(0)
			expect(sock.status).toBe('idle')
			expect(connections()).toEqual([])

			const opened = sock.connect()
			expect(sock.status).toBe('connecting')
			// a second call while connecting shares the attempt
			const again = sock.connect()
			await tick()
			expect(ws.connects).toBe(1)
			expect(connections()).toEqual(['connecting'])

			loginSucceeds()
			await expect(opened).resolves.toBeUndefined()
			await expect(again).resolves.toBeUndefined()
			expect(sock.status).toBe('open')
			expect(connections()).toEqual(['connecting', 'open'])
		} finally {
			await teardown()
		}
	})

	it('disconnect() keeps the socket, and connect() opens it again with the same listeners', async () => {
		const { sock, ws, updates, connections, loginSucceeds, teardown } = await setup({ autoConnect: false })
		try {
			const opened = sock.connect()
			await tick()
			loginSucceeds()
			await opened

			await sock.disconnect()
			expect(sock.status).toBe('closed')
			expect(updates.at(-1)?.lastDisconnect?.initiatedBy).toBe('local')
			await tick()
			expect(ws.connects).toBe(1)

			const reopened = sock.connect()
			await tick()
			loginSucceeds()
			await reopened
			expect(ws.connects).toBe(2)
			expect(sock.status).toBe('open')
			expect(connections()).toEqual(['connecting', 'open', 'close', 'connecting', 'open'])
		} finally {
			await teardown()
		}
	})

	it('reconnects by itself after the restart WhatsApp requests once pairing succeeds', async () => {
		const { sock, ws, loginSucceeds, teardown } = await setup({ autoConnect: false }, false)
		try {
			const opened = sock.connect()
			await tick()
			ws.emit('CB:stream:error', { tag: 'stream:error', attrs: { code: '515' } })
			await tick()

			expect(ws.connects).toBe(2)
			expect(sock.status).toBe('connecting')
			loginSucceeds()
			await expect(opened).resolves.toBeUndefined()
		} finally {
			await teardown()
		}
	})

	it('asks the reconnect policy after a dropped connection and reconnects with its delay', async () => {
		const seen: ReconnectContext[] = []
		const { sock, ws, loginSucceeds, teardown } = await setup({
			autoConnect: false,
			reconnect: context => {
				seen.push(context)
				return 30
			}
		})
		try {
			const opened = sock.connect()
			loginSucceeds()
			await opened

			ws.drop()
			await tick(5)
			expect(sock.status).toBe('reconnecting')
			expect(seen).toHaveLength(1)
			expect(seen[0]).toMatchObject({
				statusCode: DisconnectReason.connectionClosed,
				initiatedBy: 'transport',
				attempt: 1,
				isLoggedIn: true
			})

			await tick(60)
			expect(ws.connects).toBe(2)
			ws.drop()
			await tick(5)
			expect(seen[1]?.attempt).toBe(2)

			await tick(60)
			loginSucceeds()
			await tick()
			expect(sock.status).toBe('open')
			ws.drop()
			await tick(5)
			// the count starts again after a connection opens
			expect(seen[2]?.attempt).toBe(1)
		} finally {
			await teardown()
		}
	})

	it('keeps the new connection when a frame of the last one turns out to be broken', async () => {
		const { sock, ws, loginSucceeds, teardown } = await setup({ autoConnect: false, reconnect: () => 0 })
		try {
			const opened = sock.connect()
			loginSucceeds()
			await opened

			let fail!: (err: Error) => void
			decoding = new Promise((_, reject) => (fail = reject))
			ws.emit('message', Buffer.alloc(1))
			ws.drop()
			await tick()
			expect(ws.connects).toBe(2)

			fail(new Error('broken frame'))
			await tick()
			expect(ws.connects).toBe(2)
			expect(sock.status).toBe('connecting')

			// a broken frame of the current connection still ends it
			ws.emit('message', Buffer.alloc(1))
			await tick()
			expect(ws.connects).toBe(3)
		} finally {
			decoding = undefined
			await teardown()
		}
	})

	describe('after a connection that was open for 10 seconds', () => {
		afterEach(() => {
			jest.restoreAllMocks()
		})

		/** opens a connection and lets `openForMs` pass */
		const openFor = async (openForMs: number) => {
			jest.spyOn(Math, 'random').mockReturnValue(0)
			const context = await setup({ autoConnect: false })
			const opened = context.sock.connect()
			const openedAt = Math.ceil(performance.now())
			jest.spyOn(performance, 'now').mockReturnValue(openedAt)
			context.loginSucceeds()
			await opened
			// the system clock jumps back meanwhile, which must not matter
			jest.spyOn(Date, 'now').mockReturnValue(Date.now() - 60_000)
			jest.spyOn(performance, 'now').mockReturnValue(openedAt + openForMs)
			return context
		}

		it('reconnects at once when it is lost, but waits if that fails', async () => {
			const { sock, ws, teardown } = await openFor(10_000)
			try {
				ws.drop()
				await tick(50)
				expect(ws.connects).toBe(2)

				// this one never opened
				ws.drop()
				await tick(50)
				expect(ws.connects).toBe(2)
				expect(sock.status).toBe('reconnecting')
			} finally {
				await teardown()
			}
		})

		it.each([
			['the server ended it with an error', 10_000, '503'],
			['it was lost earlier', 9_000, undefined]
		])('waits as before when %s', async (_name, openForMs, code) => {
			const { sock, ws, teardown } = await openFor(openForMs)
			try {
				if (code) ws.emit('CB:stream:error', { tag: 'stream:error', attrs: { code } })
				else ws.drop()
				await tick(50)
				expect(ws.connects).toBe(1)
				expect(sock.status).toBe('reconnecting')
			} finally {
				await teardown()
			}
		})
	})

	it('says why the login was refused before it says that the connection closed', async () => {
		const { sock, ws, updates, teardown } = await setup({ autoConnect: false })
		try {
			const opened = sock.connect()
			const attrs = { reason: '402', code: '101', expire: '3600', location: 'xyz' }
			ws.emit('CB:failure', { tag: 'failure', attrs })
			await tick(50)

			const refused = updates.findIndex(({ loginFailure }) => !!loginFailure)
			const closed = updates.findIndex(({ connection }) => connection === 'close')
			expect(updates[refused]).toEqual({
				loginFailure: { kind: 'temporarily-banned', reason: 402, code: '101', expiresAt: expect.any(Date) }
			})
			expect(closed).toBeGreaterThan(refused)
			// the error of the closed connection is as before
			expect(updates[closed]!.lastDisconnect!.error).toMatchObject({ output: { statusCode: 402 }, data: attrs })
			opened.catch(() => {})
		} finally {
			await teardown()
		}
	})

	it('closes after a refused login, also when a listener throws', async () => {
		const { sock, ws, updates, teardown } = await setup({ autoConnect: false })
		try {
			sock.ev.on('connection.update', ({ loginFailure }) => {
				if (loginFailure) throw new Error('listener failed')
			})
			sock.connect().catch(() => {})
			try {
				ws.emit('CB:failure', { tag: 'failure', attrs: { reason: '401' } })
			} catch {
				// the error of the listener
			}

			await tick(50)
			expect(sock.status).toBe('closed')
			expect(updates.filter(({ connection }) => connection === 'close')).toHaveLength(1)
		} finally {
			await teardown()
		}
	})

	it('stays closed after a fatal disconnect and rejects connect()', async () => {
		const { sock, ws, teardown } = await setup({ autoConnect: false })
		try {
			const opened = sock.connect()
			ws.emit('CB:failure', { tag: 'failure', attrs: { reason: '401' } })
			await expect(opened).rejects.toMatchObject({ output: { statusCode: DisconnectReason.loggedOut } })
			await tick(50)
			expect(ws.connects).toBe(1)
			expect(sock.status).toBe('closed')
		} finally {
			await teardown()
		}
	})

	it('does not reconnect with reconnect: false', async () => {
		const { sock, ws, loginSucceeds, teardown } = await setup({ autoConnect: false, reconnect: false })
		try {
			const opened = sock.connect()
			loginSucceeds()
			await opened
			ws.drop()
			await tick(50)
			expect(ws.connects).toBe(1)
			expect(sock.status).toBe('closed')
		} finally {
			await teardown()
		}
	})

	it('disconnect() cancels a scheduled reconnect', async () => {
		const { sock, ws, loginSucceeds, teardown } = await setup({ autoConnect: false, reconnect: () => 40 })
		try {
			const opened = sock.connect()
			loginSucceeds()
			await opened
			ws.drop()
			await tick(5)
			expect(sock.status).toBe('reconnecting')
			await sock.disconnect()
			await tick(80)
			expect(ws.connects).toBe(1)
			expect(sock.status).toBe('closed')
		} finally {
			await teardown()
		}
	})

	it.each([
		['connect', 'connecting', 2],
		['disconnect', 'closed', 1]
	] as const)('does what the reconnect policy asks for with %s()', async (method, status, connects) => {
		let called: Promise<unknown> | undefined
		const { sock, ws, loginSucceeds, teardown } = await setup({
			autoConnect: false,
			reconnect: () => {
				called ??= sock[method]().catch((error: Error) => error)
				return 20
			}
		})
		try {
			const opened = sock.connect()
			loginSucceeds()
			await opened
			ws.drop()
			while (!called) await tick(1)
			await tick(50)
			expect(sock.status).toBe(status)
			expect(ws.connects).toBe(connects)
			if (method === 'connect') loginSucceeds()
			expect(await called).toBeUndefined()
		} finally {
			await teardown()
		}
	})

	it('destroy() releases the socket for good', async () => {
		const { sock, ws, updates, loginSucceeds, teardown } = await setup({ autoConnect: false })
		try {
			const opened = sock.connect()
			loginSucceeds()
			await opened
			await sock.destroy()
			expect(sock.status).toBe('destroyed')
			// the event emitter is gone: earlier listeners no longer fire
			const seen = updates.length
			sock.ev.emit('connection.update', { isOnline: true })
			expect(updates).toHaveLength(seen)
			await expect(sock.connect()).rejects.toThrow('destroyed')
			expect(ws.connects).toBe(1)
		} finally {
			await teardown()
		}
	})

	it('end() still destroys a socket created with autoConnect: false', async () => {
		const { sock, teardown } = await setup({ autoConnect: false })
		try {
			await sock.end(undefined)
			expect(sock.status).toBe('destroyed')
		} finally {
			await teardown()
		}
	})

	describe('a call from work that a finished connection-end handler left behind', () => {
		/** ends a connection whose first handler leaves work behind, and says how far the close is when its call returns */
		const closeWith = async (
			next: (work: () => Promise<void>) => Promise<void>,
			release: (work: () => Promise<void>) => Promise<void> = async () => {},
			method: 'destroy' | 'end' = 'destroy'
		) => {
			const { sock, ws, connections, loginSucceeds, teardown } = await setup({ autoConnect: false, reconnect: false })
			let work!: Promise<void>
			let isReleased = false
			let whenReturned: { status: string; isReleased: boolean } | undefined
			let returned!: () => void
			const callReturned = new Promise<void>(resolve => (returned = resolve))
			sock.registerSocketEndHandler(async () => {
				await release(() => work)
				isReleased = true
			})
			sock.registerConnectionEndHandler(() => {
				work = tick(5).then(async () => {
					await (method === 'end' ? sock.end(undefined) : sock.destroy())
					whenReturned = { status: sock.status, isReleased }
					returned()
				})
			})
			sock.registerConnectionEndHandler(() => next(() => work))
			const opened = sock.connect()
			loginSucceeds()
			await opened
			ws.drop()
			await callReturned
			while (!isReleased) await tick(1)
			return { sock, connections, whenReturned, teardown }
		}

		it('waits until the socket is released', async () => {
			const { whenReturned, teardown } = await closeWith(() => tick(40).then(() => {}))
			try {
				expect(whenReturned).toEqual({ status: 'destroyed', isReleased: true })
			} finally {
				await teardown()
			}
		})

		describe('with the 10 seconds shortened', () => {
			let timers: jest.SpiedFunction<typeof setTimeout>
			beforeEach(() => {
				const { setTimeout: original } = globalThis
				timers = jest
					.spyOn(globalThis, 'setTimeout')
					.mockImplementation(((call: () => void, ms?: number) => original(call, ms === 10_000 ? 50 : ms)) as never)
			})
			afterEach(() => timers.mockRestore())

			it('returns earlier if the next handler waits for that work, and the close still finishes', async () => {
				const { sock, connections, whenReturned, teardown } = await closeWith(work => work())
				try {
					expect(whenReturned).toEqual({ status: 'closing', isReleased: false })
					expect(sock.status).toBe('destroyed')
					expect(connections().filter(connection => connection === 'close')).toHaveLength(1)
				} finally {
					await teardown()
				}
			})

			it.each(['destroy', 'end'] as const)(
				'returns earlier if a socket-end handler waits for that work, with %s()',
				async method => {
					const { sock, whenReturned, teardown } = await closeWith(
						() => tick(10).then(() => {}),
						work => work(),
						method
					)
					try {
						expect(whenReturned).toMatchObject({ isReleased: false })
						await tick(5)
						expect(sock.status).toBe('destroyed')
					} finally {
						await teardown()
					}
				}
			)

			it('returns earlier if a socket-end handler waits for work that calls after the close is done', async () => {
				const { sock, loginSucceeds, teardown } = await setup({ autoConnect: false })
				let work: Promise<void> | undefined
				let isReleased = false
				sock.registerConnectionEndHandler(() => {
					work ??= tick(20).then(() => sock.destroy())
				})
				sock.registerSocketEndHandler(async () => {
					await work
					isReleased = true
				})
				try {
					const opened = sock.connect()
					loginSucceeds()
					await opened
					await sock.disconnect()
					expect(sock.status).toBe('closed')
					await work
					await tick(5)
					expect(isReleased).toBe(true)
				} finally {
					await teardown()
				}
			})

			it.each(['disconnect', 'destroy', 'end'] as const)(
				'returns earlier if a handler of the next close waits for that work, with %s()',
				async method => {
					const { sock, connections, loginSucceeds, teardown } = await setup({ autoConnect: false })
					let work: Promise<void> | undefined
					sock.registerConnectionEndHandler(() => {
						work ??= tick(30).then(() => (method === 'end' ? sock.end(undefined) : sock[method]()))
					})
					try {
						const opened = sock.connect()
						loginSucceeds()
						await opened
						await sock.disconnect()
						sock.registerConnectionEndHandler(() => work)
						const reopened = sock.connect()
						loginSucceeds()
						await reopened
						await sock.disconnect()
						await work
						expect(connections().filter(connection => connection === 'close')).toHaveLength(2)
						if (method === 'disconnect') expect(sock.status).toBe('closed')
					} finally {
						await teardown()
					}
				}
			)
		})
	})

	it('does not leak listeners or timers across many reconnects', async () => {
		const { sock, ws, loginSucceeds, teardown } = await setup({ autoConnect: false })
		const timers = () => process.getActiveResourcesInfo().filter(r => r === 'Timeout').length
		const listeners = () => ws.eventNames().reduce((n, name) => n + ws.listenerCount(name), 0)
		try {
			let opened = sock.connect()
			loginSucceeds()
			await opened
			await sock.disconnect()
			await tick(50)
			const baseListeners = listeners()
			const baseTimers = timers()

			for (let i = 0; i < 25; i++) {
				opened = sock.connect()
				loginSucceeds()
				await opened
				await sock.disconnect()
			}

			await tick(50)
			expect(ws.connects).toBe(26)
			expect(listeners()).toBe(baseListeners)
			expect(timers()).toBeLessThanOrEqual(baseTimers + 2)
		} finally {
			await teardown()
		}
	})
})

it('says that the waiting messages are all there, also when a listener fails on them', async () => {
	const { sock, ws, updates, teardown } = await setup()
	try {
		await tick()
		const failing = jest.fn(() => {
			throw new Error('listener failed')
		})
		sock.ev.on('chats.update', failing)
		sock.ev.emit('chats.update', [{ id: '1@s.whatsapp.net', unreadCount: 1 }])
		ws.emit('CB:ib,,offline', { tag: 'ib', attrs: {}, content: [{ tag: 'offline', attrs: { count: '1' } }] })
		expect(failing).toHaveBeenCalledTimes(1)
		expect(updates.at(-1)).toEqual({ receivedPendingNotifications: true })
	} finally {
		await teardown()
	}
})

describe('events buffered when the connection ends', () => {
	const buffered = async (config: Parameters<typeof setup>[0], listener?: () => void) => {
		const context = await setup(config)
		const received: string[] = []
		context.sock.ev.on('messages.upsert', ({ messages }) => {
			received.push(...messages.map(({ key }) => key.id!))
			listener?.()
		})
		context.sock.ev.on('connection.update', ({ connection }) => {
			if (connection === 'close') received.push('close')
		})
		// the initial buffer starts on the next tick
		await tick()
		expect(context.sock.ev.isBuffering()).toBe(true)
		context.sock.ev.emit('messages.upsert', {
			messages: [{ key: { remoteJid: '123@s.whatsapp.net', id: 'BUFFERED', fromMe: false } }],
			type: 'notify'
		})
		expect(received).toEqual([])
		return { ...context, received }
	}

	it('are delivered before the close is reported', async () => {
		const { ws, received, teardown } = await buffered({})
		try {
			ws.drop()
			await tick()
			expect(received).toEqual(['BUFFERED', 'close'])
		} finally {
			await teardown()
		}
	})

	it('do not hide the close when a listener throws', async () => {
		const { ws, received, teardown } = await buffered({}, () => {
			throw new Error('listener failed')
		})
		try {
			ws.drop()
			await tick()
			expect(received).toEqual(['BUFFERED', 'close'])
		} finally {
			await teardown()
		}
	})
})

describe('sock.user', () => {
	it('follows creds.me after the socket was created (it used to stay at its first value)', async () => {
		const { sock, teardown } = await setup({ autoConnect: false }, false)
		try {
			expect(sock.user).toBeUndefined()
			sock.ev.emit('creds.update', { me: { ...ME } })
			await tick()
			expect(sock.user?.id).toBe(ME.id)
		} finally {
			await teardown()
		}
	})
})

describe('defaultReconnectPolicy', () => {
	const base = { error: undefined, initiatedBy: 'server' as const, attempt: 1, isLoggedIn: true }

	it('restarts at once only on the first 515 in a row, and backs off on repeated 515s', () => {
		expect(defaultReconnectPolicy({ ...base, statusCode: DisconnectReason.restartRequired, isLoggedIn: false })).toBe(0)
		expect(defaultReconnectPolicy({ ...base, statusCode: DisconnectReason.restartRequired, attempt: 1 })).toBe(0)
		const second = defaultReconnectPolicy({ ...base, statusCode: DisconnectReason.restartRequired, attempt: 2 })
		expect(second).toBeGreaterThanOrEqual(1500)
		expect(second).toBeLessThan(2500)
		expect(
			defaultReconnectPolicy({ ...base, statusCode: DisconnectReason.restartRequired, attempt: 2, isLoggedIn: false })
		).toBe(false)
	})

	it.each([
		DisconnectReason.loggedOut,
		DisconnectReason.forbidden,
		DisconnectReason.connectionReplaced,
		DisconnectReason.multideviceMismatch
	])('stops on %s', statusCode => {
		expect(defaultReconnectPolicy({ ...base, statusCode })).toBe(false)
	})

	it('stops after a local close and before pairing', () => {
		expect(defaultReconnectPolicy({ ...base, statusCode: 428, initiatedBy: 'local' })).toBe(false)
		expect(defaultReconnectPolicy({ ...base, statusCode: 408, isLoggedIn: false })).toBe(false)
	})

	it.each([408, 428])('skips only the first wait when a connection is lost (%s) that was open for 10 s', statusCode => {
		const delay = (attempt: number, openForMs?: number) =>
			defaultReconnectPolicy({ ...base, statusCode, attempt, openForMs }) as number
		expect(delay(1, 10_000)).toBeLessThan(250)
		expect(delay(1, 9_999)).toBeGreaterThanOrEqual(750)
		expect(delay(1)).toBeGreaterThanOrEqual(750)
		expect(delay(2, 10_000)).toBeGreaterThanOrEqual(1500)
	})

	it('waits after any other error, however long the connection was open', () => {
		for (const statusCode of [undefined, 500, 503]) {
			expect(defaultReconnectPolicy({ ...base, statusCode, openForMs: 60_000 })).toBeGreaterThanOrEqual(750)
		}

		expect(defaultReconnectPolicy({ ...base, statusCode: DisconnectReason.loggedOut, openForMs: 60_000 })).toBe(false)
	})

	it('backs off exponentially with proportional jitter up to 30 s', () => {
		const delay = (attempt: number) => defaultReconnectPolicy({ ...base, statusCode: 428, attempt }) as number
		expect(delay(1)).toBeGreaterThanOrEqual(750)
		expect(delay(1)).toBeLessThan(1250)
		expect(delay(3)).toBeGreaterThanOrEqual(3000)
		expect(delay(3)).toBeLessThan(5000)
		expect(delay(20)).toBeGreaterThanOrEqual(22_500)
		expect(delay(20)).toBeLessThan(30_000)
	})

	it('answers the 515 right after first pairing immediately even after several QR codes expired', async () => {
		const { sock, ws, loginSucceeds, teardown } = await setup({ autoConnect: false, qrTimeout: 15 }, false)
		try {
			const qrs: string[] = []
			const threeQrs = new Promise<void>(resolve => {
				sock.ev.on('connection.update', update => {
					if (update.qr) {
						qrs.push(update.qr)
						if (qrs.length === 3) resolve()
					}
				})
			})

			const opened = sock.connect()
			await tick()
			expect(ws.connects).toBe(1)
			ws.opened = true
			await latestNoise.finishInit()

			// Server sends a batch of QR refs; let several expire before the phone scans
			ws.emit('CB:iq,type:set,pair-device', {
				tag: 'iq',
				attrs: { id: 'pair-1', type: 'set', from: 's.whatsapp.net' },
				content: [
					{
						tag: 'pair-device',
						attrs: {},
						content: Array.from({ length: 10 }, (_, idx) => ({
							tag: 'ref',
							attrs: {},
							content: Buffer.from(`qr-ref-${idx + 1}`)
						}))
					}
				]
			} as BinaryNode)

			await threeQrs
			expect(new Set(qrs).size).toBeGreaterThanOrEqual(3)
			expect(ws.connects).toBe(1)

			// Phone scans and WhatsApp closes the pairing connection with 515 to restart
			ws.emit('CB:stream:error', { tag: 'stream:error', attrs: { code: '515' } } as BinaryNode)
			await tick(40)
			expect(ws.connects).toBe(2)

			loginSucceeds()
			await expect(opened).resolves.toBeUndefined()
			expect(sock.status).toBe('open')
		} finally {
			await teardown()
		}
	})

	it('backs off in a real socket on repeated 515s and resets after an open', async () => {
		const { sock, ws, loginSucceeds, teardown } = await setup({ autoConnect: false })
		try {
			const sendStream515 = () =>
				ws.emit('CB:stream:error', { tag: 'stream:error', attrs: { code: '515' } } as BinaryNode)

			void sock.connect()
			expect(ws.connects).toBe(1)

			// First 515 reconnects immediately (attempt 1 -> 0 ms)
			sendStream515()
			await tick(40)
			expect(ws.connects).toBe(2)

			// Second 515 without opening in between backs off (attempt 2 -> [1500, 2500) ms)
			sendStream515()
			await tick(100)
			expect(ws.connects).toBe(2)
			expect(sock.status).toBe('reconnecting')

			// Opening and settling resets the attempt counter, so a later 515 is immediate again
			const opened = sock.connect()
			loginSucceeds()
			await opened
			// Let activeSettled resolve (defaultQueryTimeoutMs is 200 ms, or emit result to active iq)
			await tick(250)
			const before = ws.connects
			sendStream515()
			await tick(40)
			expect(ws.connects).toBe(before + 1)
		} finally {
			await teardown()
		}
	})
})
