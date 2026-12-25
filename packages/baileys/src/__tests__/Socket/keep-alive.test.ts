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
/** How many handshakes have finished. The keep-alive starts right after */
let logins = 0
/** Holds back the decoding of the next data */
let decoding: Promise<void> | undefined

jest.unstable_mockModule('../../Utils/noise-handler', () => ({
	verifyNoiseCertificateChain: () => {},
	makeNoiseHandler: () => ({
		encodeFrame: (data: Uint8Array) => data,
		encrypt: (data: Uint8Array) => data,
		processHandshake: () => new Uint8Array(),
		finishInit: async () => void logins++,
		decodeFrame: async (_data: Uint8Array, onFrame: (frame: BinaryNode) => void) => {
			const frames = nextFrames
			nextFrames = []
			const wait = decoding
			decoding = undefined
			if (wait) await wait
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
const { awakeClock } = await import('../../Socket/awake-clock')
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

/**
 * Replaces the timers and the date. `pause` moves the time without running timers, as when the process stands still.
 * What `arrive` got is read after the timers that are due, as the event loop does.
 */
const useClock = () => {
	const real = { Date, setTimeout, setInterval, clearTimeout, clearInterval }
	const timers = new Map<object, { at: number; every?: number; run: () => void }>()
	const arrivals = new Set<{ at: number; read: () => void }>()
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
		/** Whether a timer is set that runs within this time */
		hasTimerWithin: (ms: number) => [...timers.values()].some(({ at }) => at - now <= ms),
		arrive: (inMs: number, read: () => void) => void arrivals.add({ at: now + inMs, read }),
		pause: (ms: number) => void (now += ms),
		run: async (ms: number) => {
			const end = now + ms
			await settle()
			for (;;) {
				const nextAt = Math.min(...[...timers.values(), ...arrivals].map(({ at }) => at))
				if (nextAt > end) break
				now = Math.max(now, nextAt)
				for (const [timer, { at, every, run }] of [...timers].sort(([, a], [, b]) => a.at - b.at)) {
					// one that ran before can have cleared it
					if (at > now || !timers.has(timer)) continue
					if (every) timers.set(timer, { at: now + every, every, run })
					else timers.delete(timer)
					run()
				}

				for (const arrival of [...arrivals].sort((a, b) => a.at - b.at)) {
					if (arrival.at > now) continue
					arrivals.delete(arrival)
					arrival.read()
				}

				await settle()
			}

			now = end
		},
		realSleep: (ms: number) => new Promise(resolve => real.setTimeout(resolve, ms)),
		restore: () => void Object.assign(globalThis, real)
	}
}

const waitForLogins = async (clock: ReturnType<typeof useClock>, count: number) => {
	for (let i = 0; logins < count; i++) {
		if (i === 1_000) throw new Error('the login did not finish')
		await clock.realSleep(5)
	}

	await clock.run(0)
}

describe('keep-alive by the clock', () => {
	/** Opens a connection at 0 ms. The pings that `answers` says no to are only collected, as is the write callback */
	const start = async (config: Parameters<typeof setup>[0], answers: (ping: number) => boolean) => {
		const { ws, updates, deliver, teardown, sock } = await setup(config)
		const loginsBefore = logins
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
		// the login takes real time but none by the clock
		await waitForLogins(clock, loginsBefore + 1).catch(async err => {
			clock.restore()
			await teardown()
			throw err
		})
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

	const run = async (
		[config, answers]: Parameters<typeof start>,
		test: (connection: Awaited<ReturnType<typeof start>>) => Promise<void>
	) => {
		const connection = await start(config, answers)
		// the pings after a pause start at a random time within a second
		const random = jest.spyOn(Math, 'random').mockReturnValue(0.5)
		try {
			await test(connection)
		} finally {
			random.mockRestore()
			await connection.end()
		}
	}

	it('ends a silent connection at the second ping when nothing stood still', () =>
		run([{ keepAliveIntervalMs: interval }, () => false], async ({ clock, getClosedAt, getError }) => {
			await clock.run(120_000)
			expect(getClosedAt()).toBe(60_001)
			expect(getError()).toMatchObject({
				message: 'Connection was lost',
				output: { statusCode: DisconnectReason.connectionLost }
			})
		}))

	it('keeps the time of a ping when another frame arrives at the last moment', () =>
		run([{ keepAliveIntervalMs: interval }, () => false], async ({ clock, talk, getClosedAt }) => {
			await clock.run(60_000)
			expect(getClosedAt()).toBeUndefined()
			talk()
			await clock.run(60_000)
			expect(getClosedAt()).toBe(65_001)
		}))

	it('ends the connection when a ping can not be written', () =>
		run([{ keepAliveIntervalMs: interval }, () => false], async ({ clock, holdWrites, getClosedAt }) => {
			holdWrites(() => {})
			await clock.run(120_000)
			expect(getClosedAt()).toBe(50_001)
		}))

	it('pings at small intervals', () =>
		run([{ keepAliveIntervalMs: 100 }, () => true], async ({ clock, pings, getClosedAt }) => {
			await clock.run(10_000)
			expect(pings).toHaveLength(100)
			expect(getClosedAt()).toBeUndefined()
		}))

	it('takes the answer to the ping after a pause when a second pause follows', () =>
		run([{ keepAliveIntervalMs: 100 }, ping => ping !== 1], async ({ clock, pings, answer, getClosedAt }) => {
			clock.pause(5_400)
			await clock.run(550)
			expect(pings).toHaveLength(1)
			clock.pause(5_400)
			clock.arrive(20, () => answer(1))
			await clock.run(30_000)
			expect(getClosedAt()).toBeUndefined()
			expect(pings.length).toBeGreaterThan(100)
		}))

	it.each([
		// read together with the end of the pause, or in the same turn as the ping that follows it 500 ms later
		[70_000, 'before', 0, 80_501],
		[70_000, 'with', 500, 80_501],
		// the server still talks while the ping is unanswered, so it gets the 35 seconds of any ping
		[70_000, 'after', 2_000, 105_501],
		// a server that is within its usual time to answer the first ping keeps that time for the next one
		[62_000, 'before', 0, 97_501]
	])('awake at %s ms, does not take an old answer that is read %s the next ping', (awakeAt, _, readAfter, expected) =>
		run([{ keepAliveIntervalMs: interval }, () => false], async ({ clock, answer, getClosedAt }) => {
			await clock.run(30_010)
			clock.pause(awakeAt - 30_010)
			clock.arrive(readAfter, () => answer(1))
			await clock.run(120_000)
			expect(getClosedAt()).toBeGreaterThanOrEqual(expected)
			expect(getClosedAt()).toBeLessThanOrEqual(expected + 10)
		})
	)

	it('keeps a slow server on an idle connection after a short pause', () =>
		run([{ keepAliveIntervalMs: interval }, () => false], async ({ clock, pings, holdWrites, answer, getClosedAt }) => {
			holdWrites(written => {
				written()
				const ping = pings.length
				clock.arrive(20_000, () => answer(ping))
			})
			await clock.run(33_000)
			clock.pause(3_000)
			await clock.run(300_000)
			expect(getClosedAt()).toBeUndefined()
		}))

	it('keeps a connection whose write callback and answer had to wait for the process', () =>
		run([{ keepAliveIntervalMs: interval }, ping => ping > 1], async ({ clock, holdWrites, answer, getClosedAt }) => {
			let written!: () => void
			holdWrites(callback => (written = callback))
			await clock.run(30_000)
			holdWrites(callback => callback())
			clock.pause(20_100)
			clock.arrive(0, () => written())
			clock.arrive(0, () => answer(1))
			await clock.run(120_000)
			expect(getClosedAt()).toBeUndefined()
		}))

	it.each([1, 2])('gives a slow server its usual time after pauses, number of them: %s', pauses =>
		run([{ keepAliveIntervalMs: interval }, () => false], async ({ clock, pings, holdWrites, answer, getClosedAt }) => {
			holdWrites(written => {
				written()
				const ping = pings.length
				clock.arrive(28_000, () => answer(ping))
			})
			await clock.run(20_000)
			for (let i = 0; i < pauses; i++) {
				clock.pause(8_000)
				await clock.run(4_000)
			}

			await clock.run(300_000)
			expect(getClosedAt()).toBeUndefined()
		})
	)

	it('does not end a dead connection earlier because of short pauses', () =>
		run([{ keepAliveIntervalMs: interval }, () => false], async ({ clock, talk, getClosedAt }) => {
			await clock.run(16_000)
			talk()
			await clock.run(4_000)
			for (let i = 0; i < 2; i++) {
				clock.pause(8_000)
				await clock.run(4_000)
			}

			await clock.run(120_000)
			expect(getClosedAt()).toBeGreaterThan(60_000)
			expect(getClosedAt()).toBeLessThan(80_000)
		}))

	it('gives the server 10 seconds after a pause that is longer than its usual time', () =>
		run([{ keepAliveIntervalMs: interval }, () => false], async ({ clock, pings, holdWrites, answer, getClosedAt }) => {
			holdWrites(written => {
				written()
				const ping = pings.length
				clock.arrive(9_000, () => answer(ping))
			})
			for (let i = 0; i < 3; i++) {
				clock.pause(60_000)
				await clock.run(3_000)
			}

			await clock.run(300_000)
			expect(getClosedAt()).toBeUndefined()
		}))

	it('reads an answer that had to wait for a busy process before it takes the server for silent', () =>
		run([{ keepAliveIntervalMs: interval }, ping => ping > 2], async ({ clock, pings, answer, getClosedAt }) => {
			await clock.run(30_010)
			clock.pause(39_990)
			await clock.run(500)
			expect(pings).toHaveLength(2)
			// it arrives in time, but the process works on other things for 1.5 seconds at a time, which all counts
			clock.arrive(9_100, () => answer(1))
			clock.arrive(9_100, () => answer(2))
			for (let i = 0; i < 8; i++) {
				clock.pause(1_500)
				await clock.run(1)
			}

			await clock.run(120_000)
			expect(getClosedAt()).toBeUndefined()
		}))

	it('ends a dead connection after a pause that is longer than a write may take', () =>
		run([{ keepAliveIntervalMs: 60_000 }, () => false], async ({ clock, holdWrites, getClosedAt }) => {
			holdWrites(() => {})
			await clock.run(60_000)
			clock.pause(22_000)
			await clock.run(120_000)
			expect(getClosedAt()).toBeGreaterThan(102_000)
			expect(getClosedAt()).toBeLessThan(103_100)
		}))

	it('does not take the answer to the ping after a pause for a sign of life after the next pause', () =>
		run([{ keepAliveIntervalMs: interval }, ping => ping === 1], async ({ clock, pings, answer, getClosedAt }) => {
			await clock.run(30_000)
			clock.pause(32_000)
			await clock.run(1_000)
			expect(pings).toHaveLength(2)
			clock.pause(60_000)
			clock.arrive(0, () => answer(2))
			await clock.run(120_000)
			expect(getClosedAt()).toBeGreaterThan(133_000)
			expect(getClosedAt()).toBeLessThan(135_100)
		}))

	it.each([false, true])('checks after a pause before the first ping, frame before it: %s', hasFrame =>
		run([{ keepAliveIntervalMs: interval }, () => false], async ({ clock, pings, talk, getClosedAt }) => {
			await clock.run(10_000)
			clock.pause(22_000)
			if (hasFrame) clock.arrive(-3_000, talk)
			await clock.run(120_000)
			// not at once, as all sockets of a process notice the pause at the same time
			expect(pings[0]!.sentAt).toBe(32_500)
			// as without the pause: at the second ping, or when the first runs out if a frame came
			expect(getClosedAt()).toBe(hasFrame ? 67_501 : 62_501)
		})
	)

	it('waits for an answer that has arrived but is still being decoded', () =>
		run([{ keepAliveIntervalMs: interval }, ping => ping > 1], async ({ clock, answer, getClosedAt }) => {
			await clock.run(30_000)
			let finish!: () => void
			decoding = new Promise(resolve => (finish = resolve))
			answer(1)
			clock.arrive(30_500, finish)
			await clock.run(120_000)
			expect(getClosedAt()).toBeUndefined()
		}))

	it('ends a dead connection although the process keeps stopping', () =>
		run([{ keepAliveIntervalMs: interval }, () => false], async ({ clock, getClosedAt }) => {
			for (let i = 0; i < 18; i++) {
				clock.pause(10_000)
				await clock.run(1)
			}

			expect(getClosedAt()).toBeDefined()
		}))

	it.each([true, false])('has one ping at a time after pauses that keep coming, answered: %s', isAnswered =>
		run([{ keepAliveIntervalMs: 600_000 }, () => false], async ({ clock, pings, answer, getClosedAt, holdWrites }) => {
			let open = 0
			let mostOpen = 0
			holdWrites(written => {
				written()
				const ping = pings.length
				mostOpen = Math.max(mostOpen, ++open)
				if (isAnswered) clock.arrive(4_000, () => void (open--, answer(ping)))
			})
			for (let i = 0; i < 60; i++) {
				await clock.run(20)
				clock.pause(3_000)
			}

			await clock.run(10)
			expect(mostOpen).toBe(1)
			// 60 pauses in 180 s, each answer takes 4
			expect(pings.length).toBeLessThanOrEqual(isAnswered ? 45 : 1)
			expect(getClosedAt()).toBeUndefined()
		})
	)

	it('keeps a connection whose pings are answered but whose write callbacks never come', () =>
		run([{ keepAliveIntervalMs: interval }, () => true], async ({ clock, holdWrites, getClosedAt }) => {
			holdWrites(() => {})
			await clock.run(300_000)
			expect(getClosedAt()).toBeUndefined()
		}))

	it('ends the connection when sending a ping throws', async () => {
		const unhandled = jest.fn()
		process.on('unhandledRejection', unhandled)
		const logger = {
			...DEFAULT_CONNECTION_CONFIG.logger,
			level: 'silent',
			child: () => logger,
			trace: (entry: { msg?: string }) => {
				if (entry.msg === 'xml send') throw new Error('no space left')
			},
			debug: () => {},
			info: () => {},
			warn: () => {},
			error: () => {}
		}
		try {
			await run([{ keepAliveIntervalMs: interval, logger }, () => true], async ({ clock, getClosedAt, getError }) => {
				logger.level = 'trace'
				await clock.run(30_000)
				expect(getClosedAt()).toBe(30_000)
				expect(getError()).toMatchObject({ message: 'Connection was lost' })
				logger.level = 'silent'
			})
			await sleep(20)
			expect(unhandled).not.toHaveBeenCalled()
		} finally {
			process.off('unhandledRejection', unhandled)
		}
	})

	it('keeps answered connections and ends dead ones whatever the pauses', async () => {
		for (let seed = 1; seed <= 40; seed++) {
			let state = seed
			const random = (max: number) => {
				state = (state * 48_271) % 2_147_483_647
				return (state / 2_147_483_647) * max
			}

			const keepAliveIntervalMs = [300, 5_000, 30_000, 60_000][seed % 4]!
			const connection = await start({ keepAliveIntervalMs }, () => false)
			const { clock, pings, answer, talk, getClosedAt, holdWrites } = connection
			const spy = jest.spyOn(Math, 'random').mockImplementation(() => random(1))
			let lostAt = Infinity
			const arrive = (ms: number, read: () => void) => {
				const at = clock.elapsed() + ms
				clock.arrive(ms, () => at < lostAt && !getClosedAt() && read())
			}

			holdWrites(written => {
				const ping = pings.length
				const sentMs = random(200)
				arrive(sentMs, written)
				arrive(sentMs + random(keepAliveIntervalMs < 30_000 ? 4_700 : 9_500), () => answer(ping))
				if (random(1) < 0.3) arrive(random(60_000), talk)
			})
			const live = async (awakeMs: number) => {
				while (awakeMs > 0) {
					const ms = Math.min(awakeMs, random(1) < 0.3 ? random(50) : random(keepAliveIntervalMs * 1.5))
					await clock.run(ms)
					awakeMs -= ms
					clock.pause(random(1) < 0.3 ? random(3_000) : random(90_000))
				}
			}

			try {
				await live(keepAliveIntervalMs * 4)
				await clock.run(10)
				expect({ seed, closedAt: getClosedAt() }).toEqual({ seed, closedAt: undefined })
				lostAt = clock.elapsed()
				// a ping answered just before, the next one, its limit, and the random start after a pause
				await live(keepAliveIntervalMs * 2 + 6_100)
				await clock.run(10)
				expect({ seed, isClosed: getClosedAt() !== undefined }).toEqual({ seed, isClosed: true })
			} finally {
				spy.mockRestore()
				await connection.end()
			}
		}
	}, 60_000)
})

describe('the clock of all sockets', () => {
	const withClock = async (test: (clock: ReturnType<typeof useClock>) => Promise<void>) => {
		const clock = useClock()
		try {
			await test(clock)
			// nothing is left behind once the last task has stopped
			expect(clock.hasTimerWithin(Infinity)).toBe(false)
		} finally {
			clock.restore()
		}
	}

	it('starts at the same time however long no socket was open', () =>
		withClock(async clock => {
			awakeClock.schedule(500, now => now + 500)()
			clock.pause(60_000)
			const before = awakeClock.now()
			let ranAt: number | undefined
			const stop = awakeClock.schedule(100, now => {
				ranAt ??= now
				return now + 100
			})
			await clock.run(100)
			expect(ranAt! - before).toBe(100)
			stop()
		}))

	it('goes on when tasks stop or start others while it runs, or throw', () =>
		withClock(async clock => {
			const runs: string[] = []
			const add = (name: string, dueInMs: number, run = () => {}) => {
				const stop = awakeClock.schedule(dueInMs, now => {
					runs.push(`${name} ${clock.elapsed()}`)
					run()
					return now + 10_000
				})
				return stop
			}

			const stopFirst = add('first', 2_000, () => {
				stopFirst()
				stops.push(add('new', 500))
			})
			const stops = [
				add('throws', 2_000, () => {
					if (clock.elapsed() === 2_000) throw new Error('from a task')
				}),
				add('last', 2_000)
			]
			// the error comes out of a timer of its own
			await expect(clock.run(2_001)).rejects.toThrow('from a task')
			await clock.run(1_000)
			expect(runs).toEqual(['first 2000', 'throws 2000', 'last 2000', 'new 2500', 'throws 3000'])
			for (const stop of stops) stop()
		}))

	it('sets its timer again only for a task that is due before it', () =>
		withClock(async () => {
			const stops = [awakeClock.schedule(30_000, now => now + 30_000)]
			const setTimer = jest.spyOn(globalThis, 'setTimeout')
			for (let i = 0; i < 1_000; i++) stops.push(awakeClock.schedule(30_000, now => now + 30_000))
			expect(setTimer).not.toHaveBeenCalled()
			stops.push(awakeClock.schedule(100, now => now + 30_000))
			expect(setTimer).toHaveBeenCalledTimes(1)
			setTimer.mockRestore()
			for (const stop of stops) stop()
		}))

	it('spreads the pings of many sockets after a pause', async () => {
		const sockets = await Promise.all(Array.from({ length: 20 }, () => setup({ keepAliveIntervalMs: 30_000 })))
		const loginsBefore = logins
		const clock = useClock()
		const sentAt: number[] = []
		try {
			for (const { ws } of sockets) {
				ws.onSentNode = (node, cb) => {
					if (!isPingIq(node)) return false
					sentAt.push(clock.elapsed())
					cb?.()
					return true
				}

				ws.emit('open')
			}

			await waitForLogins(clock, loginsBefore + sockets.length)
			clock.pause(20_000)
			await clock.run(1_100)
			expect(sentAt).toHaveLength(20)
			expect(new Set(sentAt.map(at => Math.floor(at / 100))).size).toBeGreaterThan(4)
		} finally {
			clock.restore()
			await Promise.all(sockets.map(({ teardown }) => teardown()))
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
