import { jest } from '@jest/globals'
import { proto } from 'protococktail'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { ConnectionState } from '../../Types'
import { type BinaryNode, decodeBinaryNode } from '../../WABinary'

class FakeSocketClient extends AbstractSocketClient {
	open = false
	closed = false
	onSentNode?: (node: BinaryNode, cb?: (err?: Error) => void) => boolean
	get isOpen() {
		return this.open
	}
	get isClosed() {
		return this.closed
	}
	get isClosing() {
		return false
	}
	get isConnecting() {
		return !this.open && !this.closed
	}
	connect() {
		this.open = true
		this.closed = false
	}
	async close() {
		if (this.closed) return
		this.open = false
		this.closed = true
		this.emit('close')
	}
	send(data: Uint8Array | string, cb?: (err?: Error) => void) {
		if (typeof data === 'string') {
			cb?.()
			return true
		}

		// During Noise handshake, raw protobuf bytes are sent before binary nodes.
		// Handshake clientHello triggers the fake serverHello frame so validateConnection finishes.
		void decodeBinaryNode(Buffer.from(data))
			.then(node => {
				if (this.onSentNode?.(node, cb)) {
					return
				}

				cb?.()
			})
			.catch(() => {
				cb?.()
				if (this.open) {
					queueMicrotask(() => {
						this.emit('frame', proto.HandshakeMessage.encode({ serverHello: {} }).finish())
					})
				}
			})
		return true
	}
}

let nextFrames: BinaryNode[] = []

jest.unstable_mockModule('../../Utils/noise-handler', () => ({
	verifyNoiseCertificateChain: () => {},
	makeNoiseHandler: () => ({
		encodeFrame: (data: Uint8Array) => data,
		encrypt: (data: Uint8Array) => data,
		processHandshake: () => new Uint8Array(),
		finishInit: async () => {},
		decodeFrame: async (_data: Uint8Array, onFrame: (frame: BinaryNode) => void) => {
			const frames = nextFrames
			nextFrames = []
			for (const frame of frames) {
				onFrame(frame)
			}
		}
	})
}))

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { makeSocket } = await import('../../Socket/socket')
const { DisconnectReason } = await import('../../Types')
const { makeSession } = await import('../TestUtils/session')

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

const waitForClose = async (updates: Partial<ConnectionState>[], timeoutMs: number) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline && !updates.some(u => u.connection === 'close')) {
		await sleep(20)
	}

	return updates.find(u => u.connection === 'close')
}

const setup = async (config: Partial<Parameters<typeof makeSocket>[0]> = {}) => {
	const { state, clear } = await makeSession()
	state.creds.me = { id: '15550000001:1@s.whatsapp.net', name: 'Test User' }
	const sock = makeSocket({
		...DEFAULT_CONNECTION_CONFIG,
		auth: state,
		keepAliveIntervalMs: 60,
		defaultQueryTimeoutMs: 120,
		...config
	})
	const ws = sock.ws as unknown as FakeSocketClient
	const updates: Partial<ConnectionState>[] = []
	sock.ev.on('connection.update', update => updates.push(update))

	const deliver = (frame: BinaryNode) => {
		nextFrames = [frame]
		ws.emit('message', Buffer.alloc(0))
	}

	const openConnection = async () => {
		ws.emit('open')
		await sleep(20)
	}

	return {
		sock,
		ws,
		updates,
		deliver,
		openConnection,
		teardown: async () => {
			await sock.destroy()
			await clear()
		}
	}
}

const isPingIq = (node: BinaryNode) => node.tag === 'iq' && node.attrs.type === 'get' && node.attrs.xmlns === 'w:p'

describe('keep-alive ping handling', () => {
	it('closes the connection when sending a keep-alive ping fails with a write error', async () => {
		const { ws, updates, openConnection, teardown } = await setup({
			keepAliveIntervalMs: 60,
			defaultQueryTimeoutMs: 5000
		})
		ws.onSentNode = (node, cb) => {
			if (isPingIq(node)) {
				cb?.(new Error('write ECONNRESET'))
				return true
			}

			return false
		}

		try {
			await openConnection()
			const closeUpdate = await waitForClose(updates, 5000)
			expect(closeUpdate).toBeDefined()
			expect((closeUpdate?.lastDisconnect?.error as { output?: { statusCode?: number } })?.output?.statusCode).toBe(
				DisconnectReason.connectionLost
			)
		} finally {
			await teardown()
		}
	})

	it('closes the connection when pings go unanswered while other frames still arrive', async () => {
		const { ws, updates, deliver, openConnection, teardown } = await setup({
			keepAliveIntervalMs: 60,
			defaultQueryTimeoutMs: undefined
		})
		let refresher: ReturnType<typeof setInterval> | undefined
		let delivered = 0
		ws.onSentNode = node => {
			// pings start after the handshake, a frame before that would end the connection
			if (isPingIq(node)) {
				refresher ??= setInterval(() => {
					if (ws.isOpen) {
						delivered++
						deliver({ tag: 'presence', attrs: { from: '15550000002@s.whatsapp.net', type: 'available' } })
					}
				}, 25)
			}

			return false
		}

		try {
			await openConnection()
			// the ping timeout is the interval plus 5 seconds
			const closeUpdate = await waitForClose(updates, 12_000)
			expect(delivered).toBeGreaterThan(0)
			expect(closeUpdate).toBeDefined()
			expect((closeUpdate?.lastDisconnect?.error as { output?: { statusCode?: number } })?.output?.statusCode).toBe(
				DisconnectReason.connectionLost
			)
		} finally {
			clearInterval(refresher)
			await teardown()
		}
	}, 20_000)

	it.each(['result', 'error'])('keeps a quiet connection open while pings get a %s reply', async type => {
		let pingsAnswered = 0
		const { ws, updates, deliver, openConnection, teardown } = await setup({
			keepAliveIntervalMs: 50,
			defaultQueryTimeoutMs: 100
		})
		ws.onSentNode = (node, cb) => {
			if (isPingIq(node)) {
				cb?.()
				pingsAnswered += 1
				queueMicrotask(() => {
					deliver({
						tag: 'iq',
						attrs: { from: 's.whatsapp.net', type, id: node.attrs.id!, t: '1700000000' },
						content:
							type === 'error' ? [{ tag: 'error', attrs: { code: '503', text: 'service-unavailable' } }] : undefined
					})
				})
				return true
			}

			return false
		}

		try {
			await openConnection()
			await sleep(240)

			expect(pingsAnswered).toBeGreaterThanOrEqual(1)
			expect(updates.find(u => u.connection === 'close')).toBeUndefined()
		} finally {
			await teardown()
		}
	})

	it('ignores a stale ping failure from a previous connection after reconnect', async () => {
		let generation = 0
		let releaseFirstPingError: (() => void) | undefined
		let onFirstPing!: () => void
		const firstPingSent = new Promise<void>(resolve => {
			onFirstPing = resolve
		})
		const { sock, ws, updates, deliver, openConnection, teardown } = await setup({
			autoConnect: false,
			reconnect: false,
			keepAliveIntervalMs: 120,
			defaultQueryTimeoutMs: 5000
		})
		ws.onSentNode = (node, cb) => {
			if (!isPingIq(node)) return false
			if (generation === 1) {
				// answer the ping but hold its write callback, so disconnecting can't settle this ping
				// and only the late write failure can reach the keep-alive handler
				releaseFirstPingError = () => cb?.(new Error('stale write failure'))
				queueMicrotask(() => {
					deliver({
						tag: 'iq',
						attrs: { from: 's.whatsapp.net', type: 'result', id: node.attrs.id!, t: '1700000000' }
					})
					onFirstPing()
				})
				return true
			}

			cb?.()
			queueMicrotask(() => {
				deliver({
					tag: 'iq',
					attrs: { from: 's.whatsapp.net', type: 'result', id: node.attrs.id!, t: '1700000000' }
				})
			})
			return true
		}

		try {
			generation = 1
			void sock.connect().catch(() => {})
			await openConnection()
			await firstPingSent
			expect(releaseFirstPingError).toBeDefined()
			// let the answered ping's response listener finish before disconnecting
			await sleep(0)

			await sock.disconnect()
			const closesAfterDisconnect = updates.filter(u => u.connection === 'close').length
			expect(closesAfterDisconnect).toBe(1)

			generation = 2
			void sock.connect().catch(() => {})
			await openConnection()

			// Now fail the old connection's send callback; the new connection must stay open.
			releaseFirstPingError!()
			await sleep(260)

			expect(updates.filter(u => u.connection === 'close')).toHaveLength(closesAfterDisconnect)
			expect(ws.isOpen).toBe(true)
		} finally {
			await teardown()
		}
	})
})

/** Replaces the timers and the date. `pause` moves the time without running timers, as when the process stands still */
const useClock = () => {
	const real = { Date, setTimeout, setInterval, clearTimeout, clearInterval }
	const timers = new Map<object, { at: number; every?: number; run: () => void }>()
	let now = Date.now()
	const start = now
	class ClockDate extends Date {
		constructor(value?: number | string | Date) {
			super(value ?? now)
		}

		static override now() {
			return now
		}
	}

	const add = (run: () => void, ms: number, isRepeating: boolean) => {
		const every = Math.max(1, ms || 0)
		const timer = { unref: () => timer, ref: () => timer, hasRef: () => true }
		timers.set(timer, { at: now + every, every: isRepeating ? every : undefined, run })
		return timer
	}

	// a timer from before the clock is a real one
	const clear = (timer: NodeJS.Timeout | undefined) => {
		if (timer && !timers.delete(timer)) real.clearTimeout(timer)
	}

	Object.assign(globalThis, {
		Date: ClockDate,
		setTimeout: (run: (...args: unknown[]) => void, ms: number, ...args: unknown[]) =>
			add(() => run(...args), ms, false),
		setInterval: (run: (...args: unknown[]) => void, ms: number, ...args: unknown[]) =>
			add(() => run(...args), ms, true),
		clearTimeout: clear,
		clearInterval: clear
	})

	const settle = async () => {
		for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve))
	}

	return {
		/** Milliseconds since the clock was made */
		elapsed: () => now - start,
		hasInterval: (ms: number) => [...timers.values()].some(({ every }) => every === ms),
		pause: (ms: number) => void (now += ms),
		run: async (ms: number) => {
			const end = now + ms
			await settle()
			for (;;) {
				const [next] = [...timers].filter(([, { at }]) => at <= end).sort(([, a], [, b]) => a.at - b.at)
				if (!next) break
				const [timer, { at, every, run }] = next
				now = Math.max(now, at)
				if (every) timers.set(timer, { at: now + every, every, run })
				else timers.delete(timer)
				run()
				await settle()
			}

			now = end
		},
		restore: () => void Object.assign(globalThis, real)
	}
}

describe('keep-alive by the clock', () => {
	/** Opens a connection at 0 ms. The pings that `answers` says no to are only collected, as is the write callback */
	const start = async (config: Parameters<typeof setup>[0], answers: (ping: number) => boolean) => {
		const { ws, updates, deliver, teardown, sock } = await setup(config)
		const clock = useClock()
		const pings: { id: string; sentAt: number }[] = []
		let closedAt: number | undefined
		sock.ev.on('connection.update', ({ connection }) => {
			if (connection === 'close') closedAt = clock.elapsed()
		})
		const answer = (ping: number) =>
			deliver({ tag: 'iq', attrs: { from: 's.whatsapp.net', type: 'result', id: pings[ping - 1]!.id } })
		const talk = () => deliver({ tag: 'presence', attrs: { from: '15550000002@s.whatsapp.net' } })
		let onPing: ((written: () => void) => void) | undefined
		ws.onSentNode = (node, cb) => {
			if (!isPingIq(node)) return false
			pings.push({ id: node.attrs.id!, sentAt: clock.elapsed() })
			if (onPing) onPing(() => cb?.())
			else cb?.()
			if (answers(pings.length)) answer(pings.length)
			return true
		}

		ws.emit('open')
		// the login has steps that take no time by the clock
		for (let i = 0; i < 100 && !clock.hasInterval(config!.keepAliveIntervalMs!); i++) await clock.run(0)
		talk()
		await clock.run(0)
		return {
			clock,
			pings,
			answer,
			talk,
			getClosedAt: () => closedAt,
			getError: () => updates.find(u => u.connection === 'close')?.lastDisconnect?.error,
			holdWrites: (listener: (written: () => void) => void) => (onPing = listener),
			end: async () => {
				clock.restore()
				await teardown()
			}
		}
	}

	const interval = 30_000

	it('ends a silent connection at the second ping when nothing stood still', async () => {
		const { clock, getClosedAt, getError, end } = await start({ keepAliveIntervalMs: interval }, () => false)
		try {
			await clock.run(120_000)
			expect(getClosedAt()).toBe(60_001)
			expect(getError()).toMatchObject({
				message: 'Connection was lost',
				output: { statusCode: DisconnectReason.connectionLost }
			})
		} finally {
			await end()
		}
	})

	it('keeps the time of a ping when another frame arrives at the last moment', async () => {
		const { clock, talk, getClosedAt, end } = await start({ keepAliveIntervalMs: interval }, () => false)
		try {
			await clock.run(60_000)
			expect(getClosedAt()).toBeUndefined()
			talk()
			await clock.run(60_000)
			expect(getClosedAt()).toBe(65_001)
		} finally {
			await end()
		}
	})

	it('takes the answer to the ping of the check after a second pause', async () => {
		const { clock, pings, answer, getClosedAt, end } = await start({ keepAliveIntervalMs: 100 }, ping => ping !== 1)
		try {
			clock.pause(5_400)
			await clock.run(1_000)
			expect(pings).toHaveLength(1)
			clock.pause(5_400)
			await clock.run(20)
			answer(1)
			await clock.run(30_000)
			expect(getClosedAt()).toBeUndefined()
			expect(pings.length).toBeGreaterThan(100)
		} finally {
			await end()
		}
	})

	it.each([
		// the check starts within a second and gives a silent server 5
		['before', 10, 62_000 + 6_001],
		// the server still talks while the ping is unanswered, so it gets the 35 seconds of any ping
		['after', 1_500, 62_000 + 36_001]
	])('does not take an old answer that is read %s the ping of the check', async (_, readAfter, latest) => {
		const { clock, answer, getClosedAt, end } = await start({ keepAliveIntervalMs: interval }, () => false)
		try {
			await clock.run(30_010)
			clock.pause(31_990)
			await clock.run(readAfter)
			answer(1)
			await clock.run(120_000)
			expect(getClosedAt()).toBeGreaterThan(62_000 + 5_000)
			expect(getClosedAt()).toBeLessThanOrEqual(latest)
		} finally {
			await end()
		}
	})

	it('does not take a write for stuck whose callback had to wait for the process', async () => {
		const { clock, holdWrites, getClosedAt, end } = await start({ keepAliveIntervalMs: interval }, () => true)
		try {
			let written: (() => void) | undefined
			holdWrites(callback => (written = callback))
			await clock.run(30_000)
			expect(written).toBeDefined()
			holdWrites(callback => callback())
			clock.pause(25_000)
			await clock.run(10)
			written!()
			await clock.run(120_000)
			expect(getClosedAt()).toBeUndefined()
		} finally {
			await end()
		}
	})

	it('ends the connection when a ping can not be written', async () => {
		const { clock, holdWrites, getClosedAt, end } = await start(
			{ keepAliveIntervalMs: interval, connectTimeoutMs: 20_000 },
			() => false
		)
		try {
			holdWrites(() => {})
			await clock.run(120_000)
			expect(getClosedAt()).toBe(50_000)
		} finally {
			await end()
		}
	})
})

describe('server-initiated urn:xmpp:ping', () => {
	it('replies with an iq result matching the server ping id and sender', async () => {
		const sent: BinaryNode[] = []
		const { ws, deliver, openConnection, teardown } = await setup({
			keepAliveIntervalMs: 60_000,
			defaultQueryTimeoutMs: 5000
		})
		ws.onSentNode = (node, cb) => {
			sent.push(node)
			cb?.()
			return true
		}

		try {
			await openConnection()
			deliver({
				tag: 'iq',
				attrs: {
					from: 's.whatsapp.net',
					id: 'server-ping-42',
					type: 'get',
					xmlns: 'urn:xmpp:ping',
					t: '1700000000'
				}
			})
			await sleep(20)

			const reply = sent.find(n => n.tag === 'iq' && n.attrs.type === 'result' && n.attrs.id === 'server-ping-42')
			expect(reply).toEqual({
				tag: 'iq',
				attrs: {
					to: 's.whatsapp.net',
					type: 'result',
					id: 'server-ping-42'
				}
			})
		} finally {
			await teardown()
		}
	})

	it('replies with a generated id when the server ping omits id and ignores non-get stanzas', async () => {
		const sent: BinaryNode[] = []
		const { ws, deliver, openConnection, teardown } = await setup({
			keepAliveIntervalMs: 60_000,
			defaultQueryTimeoutMs: 5000
		})
		ws.onSentNode = (node, cb) => {
			sent.push(node)
			cb?.()
			return true
		}

		try {
			await openConnection()
			deliver({
				tag: 'iq',
				attrs: {
					from: 's.whatsapp.net',
					type: 'result',
					xmlns: 'urn:xmpp:ping',
					id: 'ignored-result'
				}
			})
			deliver({
				tag: 'iq',
				attrs: {
					from: 's.whatsapp.net',
					type: 'get',
					xmlns: 'urn:xmpp:ping',
					t: '1700000001'
				}
			})
			await sleep(20)

			const replies = sent.filter(n => n.tag === 'iq' && n.attrs.type === 'result')
			expect(replies).toHaveLength(1)
			expect(replies[0]!.attrs.to).toBe('s.whatsapp.net')
			expect(replies[0]!.attrs.id).toBeTruthy()
		} finally {
			await teardown()
		}
	})
})
