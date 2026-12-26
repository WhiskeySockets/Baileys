import { jest } from '@jest/globals'
import { AsyncLocalStorage } from 'async_hooks'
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
/** Runs when a handshake finishes, before the keep-alive starts */
let onLogin: (() => void | Promise<void>) | undefined
/** Holds back the decoding of the next data */
let decoding: Promise<void> | undefined

jest.unstable_mockModule('../../Utils/noise-handler', () => ({
	verifyNoiseCertificateChain: () => {},
	makeNoiseHandler: () => ({
		encodeFrame: (data: Uint8Array) => data,
		encrypt: (data: Uint8Array) => data,
		processHandshake: () => new Uint8Array(),
		finishInit: async () => {
			logins++
			await onLogin?.()
		},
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
const { hasPausedSince, watchPauses } = await import('../../Socket/pause-watch')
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
	const start = async (config: Parameters<typeof setup>[0], answers: (ping: number) => boolean, phase = 0) => {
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

		// Use the full first interval for comparisons with the fixed schedule in 7.3.0.
		const random = jest.spyOn(Math, 'random').mockReturnValue(phase)
		ws.emit('open')
		// the login takes real time but none by the clock
		await waitForLogins(clock, loginsBefore + 1)
			.finally(() => random.mockRestore())
			.catch(async err => {
				clock.restore()
				await teardown()
				throw err
			})
		talk()
		await clock.run(0)
		return {
			clock,
			sock,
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
		[config, answers, phase]: Parameters<typeof start>,
		test: (connection: Awaited<ReturnType<typeof start>>) => Promise<void>
	) => {
		const connection = await start(config, answers, phase)
		// the pings after a pause start at a random time within a second
		const random = jest.spyOn(Math, 'random').mockReturnValue(0.5)
		try {
			await test(connection)
		} finally {
			random.mockRestore()
			await connection.end()
		}
	}

	it.each([
		[0, 30_000],
		[0.5, 22_500],
		[0.99999, 15_001]
	])('spreads the first ping across sockets and keeps the interval afterwards (random %s)', (phase, first) =>
		run([{ keepAliveIntervalMs: interval }, ping => ping === 1, phase], async ({ clock, pings, getClosedAt }) => {
			await clock.run(100_000)
			expect(pings.map(ping => ping.sentAt)).toEqual([first, first + interval])
			expect(getClosedAt()).toBe(first + 2 * interval + 1)
		})
	)

	it('notices silence sooner when the first ping goes out early', () =>
		run([{ keepAliveIntervalMs: interval }, () => false, 0.5], async ({ clock, getClosedAt }) => {
			await clock.run(60_000)
			expect(getClosedAt()).toBe(52_501)
		}))

	it.each([5_000, 30_000, 3_600_000])('reads the queued answer after a %i ms pause', paused =>
		run([{ keepAliveIntervalMs: interval }, ping => ping > 1, 0.5], async ({ clock, answer, getClosedAt }) => {
			await clock.run(52_000)
			clock.arrive(400, () => answer(1))
			clock.pause(paused)
			await clock.run(90_000)
			expect(getClosedAt()).toBeUndefined()
		})
	)

	it('spreads overdue pings again after a block shorter than the silence limit', () =>
		run([{ keepAliveIntervalMs: interval }, () => true, 0.5], async ({ clock, pings, getClosedAt }) => {
			clock.pause(30_000)
			await clock.run(31_000)
			expect(pings.map(ping => ping.sentAt)).toEqual([30_500, 60_500])
			expect(getClosedAt()).toBeUndefined()
		}))

	it('keeps a slow server on an idle connection and resumes the configured interval after sleep', () =>
		run([{ keepAliveIntervalMs: interval }, ping => ping > 1, 0.5], async ({ clock, pings, answer, getClosedAt }) => {
			clock.pause(40_000)
			clock.arrive(9_500, () => answer(1))
			await clock.run(40_000)
			expect(pings.map(ping => ping.sentAt)).toEqual([40_500, 79_500])
			expect(getClosedAt()).toBeUndefined()
		}))

	it('accepts a slow reply waiting to be read when the silence check runs', () =>
		run([{ keepAliveIntervalMs: interval }, ping => ping > 1, 0.5], async ({ clock, answer, getClosedAt }) => {
			await clock.run(52_000)
			clock.arrive(200, () => answer(1))
			clock.pause(600)
			await clock.run(90_000)
			expect(getClosedAt()).toBeUndefined()
		}))

	it('probes again if the process sleeps between the silence check and the close', () =>
		run([{ keepAliveIntervalMs: interval }, ping => ping > 1], async ({ clock, getClosedAt, pings }) => {
			await clock.run(60_000)
			clock.pause(30_000)
			await clock.run(5_000)
			expect(pings).toHaveLength(2)
			expect(getClosedAt()).toBeUndefined()
		}))

	it('does not restart a probe after close while the silence check waits for I/O', () =>
		run([{ keepAliveIntervalMs: interval }, () => false], async ({ clock, sock }) => {
			await clock.run(60_000)
			await sock.destroy()
			clock.pause(30_000)
			await clock.run(1_000)
			expect(clock.hasTimerWithin(1_000)).toBe(false)
		}))

	it('counts raw data while the reply is being decoded', () =>
		run([{ keepAliveIntervalMs: interval }, ping => ping > 1, 0.5], async ({ clock, answer, getClosedAt }) => {
			await clock.run(52_000)
			let finish!: () => void
			decoding = new Promise(resolve => (finish = resolve))
			answer(1)
			clock.arrive(2_000, finish)
			await clock.run(90_000)
			expect(getClosedAt()).toBeUndefined()
		}))

	it('keeps the ping deadline when other traffic continues', () =>
		run([{ keepAliveIntervalMs: interval }, () => false, 0.5], async ({ clock, talk, getClosedAt }) => {
			for (let i = 1; i <= 60; i++) clock.arrive(i * 1_000, talk)
			await clock.run(60_000)
			expect(getClosedAt()).toBe(57_500)
		}))

	it('stops pinging when closed during a ping', () =>
		run([{ keepAliveIntervalMs: interval }, () => false, 0.5], async ({ clock, sock, pings, getClosedAt }) => {
			await clock.run(23_000)
			await sock.destroy()
			await clock.run(120_000)
			expect(getClosedAt()).toBe(23_000)
			expect(pings).toHaveLength(1)
			expect(sock.ws.listenerCount(`TAG:${pings[0]?.id}`)).toBe(0)
		}))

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
			await clock.run(59_999)
			expect(getClosedAt()).toBeUndefined()
			talk()
			await clock.run(60_000)
			expect(getClosedAt()).toBe(65_000)
		}))

	it('ends the connection when a ping can not be written', () =>
		run([{ keepAliveIntervalMs: interval }, () => false], async ({ clock, holdWrites, getClosedAt }) => {
			holdWrites(() => {})
			await clock.run(120_000)
			expect(getClosedAt()).toBe(50_000)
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
		[70_000, 'before', 0, 80_500],
		// the server still talks while the ping is unanswered, so it gets the interval on top
		[70_000, 'with', 500, 110_500],
		[70_000, 'after', 2_000, 110_500],
		[62_000, 'before', 0, 72_500]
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

	it.each([33_000, 36_000, 40_000, 48_000])(
		'keeps a slow server on an idle connection after a short pause at %s ms',
		pausedAt =>
			run(
				[{ keepAliveIntervalMs: interval }, () => false],
				async ({ clock, pings, holdWrites, answer, getClosedAt }) => {
					holdWrites(written => {
						written()
						const ping = pings.length
						clock.arrive(20_000, () => answer(ping))
					})
					await clock.run(pausedAt)
					clock.pause(3_000)
					await clock.run(300_000)
					expect(getClosedAt()).toBeUndefined()
				}
			)
	)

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
			expect(getClosedAt()).toBeGreaterThan(92_000)
			expect(getClosedAt()).toBeLessThan(93_100)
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

	it('waits for an answer that has arrived after a pause but is still being decoded', () =>
		run([{ keepAliveIntervalMs: interval }, ping => ping > 2], async ({ clock, pings, answer, getClosedAt }) => {
			await clock.run(30_010)
			clock.pause(39_990)
			await clock.run(600)
			expect(pings).toHaveLength(2)
			let finish!: () => void
			decoding = new Promise(resolve => (finish = resolve))
			answer(2)
			clock.arrive(15_000, finish)
			await clock.run(120_000)
			expect(getClosedAt()).toBeUndefined()
		}))

	it.each([0, 4_900])(
		'reads an answer that arrives in a second pause at the end of the check, after %s ms',
		readAfter =>
			run([{ keepAliveIntervalMs: interval }, ping => ping > 2], async ({ clock, pings, answer, getClosedAt }) => {
				await clock.run(30_010)
				clock.pause(39_990)
				// the ping goes out after 500 ms and the ninth of the ten seconds has just passed
				await clock.run(9_600)
				expect(pings).toHaveLength(2)
				clock.arrive(readAfter, () => answer(2))
				clock.pause(5_000)
				await clock.run(120_000)
				expect(getClosedAt()).toBeUndefined()
			})
	)

	it('ends a dead connection although the process keeps stopping', () =>
		run([{ keepAliveIntervalMs: interval }, () => false], async ({ clock, getClosedAt }) => {
			for (let i = 0; i < 18; i++) {
				clock.pause(10_000)
				await clock.run(1)
			}

			expect(getClosedAt()).toBeDefined()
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

	it('ends a dead connection after a pause even if the logger of the app throws', () => {
		const logger = {
			...DEFAULT_CONNECTION_CONFIG.logger,
			level: 'silent',
			child: () => logger,
			trace: () => {},
			debug: () => {},
			info: () => {},
			warn: () => {},
			error: () => {}
		}
		return run([{ keepAliveIntervalMs: interval, logger }, () => false], async ({ clock, getClosedAt }) => {
			// the event buffer has its own timer until here, and it logs
			await clock.run(30_010)
			clock.pause(39_990)
			logger.debug = () => {
				throw new Error('no space left')
			}

			await clock.run(5_000)
			// closing logs too, which is not what this is about
			logger.debug = () => {}

			await clock.run(120_000)
			expect(getClosedAt()).toBeLessThanOrEqual(80_510)
		})
	})

	/**
	 * The keep-alive as it was in 7.3.0, with timers that count real time. `send` gets what to call when the ping is
	 * answered and when it is written
	 */
	const startOldKeepAlive = (interval: number, send: (answered: () => void, written: () => void) => void) => {
		let lastSeen = Date.now()
		let closedAt: number | undefined
		const close = () => {
			closedAt ??= Date.now()
			clearInterval(timer)
		}

		const timer = setInterval(() => {
			if (Date.now() - lastSeen > interval + 5_000) return close()
			const answerTimer = setTimeout(close, interval + 5_000)
			const writeTimer = setTimeout(close, 20_000)
			send(
				() => clearTimeout(answerTimer),
				() => clearTimeout(writeTimer)
			)
		}, interval)
		return { seen: () => void (lastSeen = Date.now()), isClosed: () => closedAt !== undefined, close }
	}

	it('keeps every connection that 7.3.0 keeps, and ends dead ones in a fixed time', async () => {
		const faults: object[] = []
		let longest = { ratio: 0, seed: 0, interval: 0, awakeMs: 0 }
		for (let seed = 1; seed <= 200; seed++) {
			let state = seed * 7_919
			const random = (max: number) => {
				state = (state * 48_271) % 2_147_483_647
				return (state / 2_147_483_647) * max
			}

			const pick = <T>(...values: T[]) => values[Math.floor(random(values.length))]!
			const keepAliveIntervalMs = pick(30_000, 30_000, 60_000, 1_000 + random(59_000), 100 + random(5_000))
			// a server that takes longer than this is closed by both
			const longestAnswer = random(Math.min(34_000, keepAliveIntervalMs + 4_900))
			const dropped = pick(0, 0, 0, 0.1)
			const chatty = pick(0, 0.02, 0.2)
			const salt = random(1_000)
			/** The same for all pings that are sent in the same second */
			const chance = (at: number, kind: number) => {
				const x = Math.sin((Math.floor(at / 1_000) + salt) * 12.9898 + kind * 78.233) * 43_758.5453
				return x - Math.floor(x)
			}

			const connection = await start({ keepAliveIntervalMs }, () => false)
			const { clock, pings, answer, talk, getClosedAt, holdWrites } = connection
			const spy = jest.spyOn(Math, 'random').mockImplementation(() => random(1))
			let deadAt = Infinity
			const arrive = (ms: number, read: () => void) => {
				const at = clock.elapsed() + ms
				clock.arrive(ms, () => at <= deadAt && read())
			}

			const serve = (answered: () => void, written: () => void) => {
				const at = clock.elapsed()
				arrive(chance(at, 1) * 15_000 * chance(at, 2), written)
				if (chance(at, 3) >= dropped) arrive(chance(at, 4) * longestAnswer, answered)
			}

			holdWrites(written => {
				const ping = pings.length
				serve(() => !getClosedAt() && answer(ping), written)
			})
			const old = startOldKeepAlive(keepAliveIntervalMs, (answered, written) => {
				serve(() => {
					old.seen()
					answered()
				}, written)
			})
			/** Runs for a while with pauses at random times, and returns how long it ran until the connection closed */
			const live = async (awakeMs: number, pauses: number) => {
				const pauseAt = Array.from({ length: pauses }, () => random(awakeMs)).sort((a, b) => a - b)
				let ranMs = 0
				while (ranMs < awakeMs && getClosedAt() === undefined) {
					const ms = Math.min(1_000, awakeMs - ranMs, (pauseAt[0] ?? Infinity) - ranMs)
					await clock.run(ms)
					ranMs += ms
					if (random(1) < chatty) {
						arrive(random(1_000), () => {
							old.seen()
							if (!getClosedAt()) talk()
						})
					}

					if (ranMs >= pauseAt[0]!) {
						pauseAt.shift()
						clock.pause(100 + random(pick(3_000, 20_000, 120_000)))
					}
				}

				return ranMs
			}

			try {
				await live(keepAliveIntervalMs * (2 + random(4)) + 10_000, Math.floor(random(5)))
				const closedAt = getClosedAt()
				if (closedAt !== undefined) {
					// both may close in the same millisecond
					await clock.run(0)
					if (!old.isClosed()) faults.push({ seed, keepAliveIntervalMs, closedAt })
					continue
				}

				deadAt = clock.elapsed()
				const limitMs = keepAliveIntervalMs * 2 + 17_000
				const awakeMs = await live(limitMs + 60_000, Math.floor(random(5)))
				if (awakeMs / limitMs > longest.ratio) {
					longest = { ratio: awakeMs / limitMs, seed, interval: keepAliveIntervalMs, awakeMs }
				}
			} finally {
				old.close()
				spy.mockRestore()
				await connection.end()
			}
		}

		expect(faults).toEqual([])
		// the next ping, its time to be answered, and the check after a pause
		expect(longest.ratio).toBeLessThanOrEqual(1)
	}, 120_000)
})

describe('pauses of the process', () => {
	it('are watched outside of what the first socket was created in, which the timer would keep in memory', () => {
		const request = new AsyncLocalStorage<object>()
		const contexts: (object | undefined)[] = []
		const { setInterval } = globalThis
		const spy = jest.spyOn(globalThis, 'setInterval').mockImplementation(((...args: Parameters<typeof setInterval>) => {
			contexts.push(request.getStore())
			return setInterval(...args)
		}) as typeof setInterval)
		try {
			request.run({}, watchPauses)()
			expect(contexts).toEqual([undefined])
		} finally {
			spy.mockRestore()
		}
	})

	it('are not watched for a connection that closed while the login finished', async () => {
		const { ws, updates, openConnection, teardown } = await setup({ keepAliveIntervalMs: 12_345 })
		const setTimer = jest.spyOn(globalThis, 'setInterval')
		onLogin = () => void ws.close()
		try {
			await openConnection()
			expect(await waitForClose(updates, 1_000)).toBeDefined()
			await sleep(50)
			const delays = setTimer.mock.calls.map(([, ms]) => ms)
			expect(delays).not.toContain(12_345)
			expect(delays).not.toContain(1_000)
		} finally {
			onLogin = undefined
			setTimer.mockRestore()
			await teardown()
		}
	})

	it('are noticed with one timer for all sockets, which ends with the last one', async () => {
		const clock = useClock()
		const setTimer = jest.spyOn(globalThis, 'setInterval')
		try {
			const stops = Array.from({ length: 3 }, () => watchPauses())
			expect(setTimer).toHaveBeenCalledTimes(1)
			await clock.run(10_000)
			const before = Date.now()
			clock.pause(900)
			await clock.run(5_000)
			expect(hasPausedSince(before)).toBe(false)
			clock.pause(5_000)
			// also before the timer has run
			expect(hasPausedSince(before)).toBe(true)
			await clock.run(1)
			expect(hasPausedSince(before)).toBe(true)
			expect(hasPausedSince(Date.now())).toBe(false)
			for (const stop of stops) {
				expect(clock.hasTimerWithin(Infinity)).toBe(true)
				stop()
			}

			expect(clock.hasTimerWithin(Infinity)).toBe(false)
			// the time without sockets is no pause
			clock.pause(60_000)
			const stop = watchPauses()
			expect(hasPausedSince(before + 20_000)).toBe(false)
			stop()
		} finally {
			setTimer.mockRestore()
			clock.restore()
		}
	})

	it('leaves the keep-alive of a new connection alone when the login of the one before finishes late', async () => {
		const { sock, ws, openConnection, teardown } = await setup({
			autoConnect: false,
			reconnect: false,
			keepAliveIntervalMs: 12_345
		})
		const random = jest.spyOn(Math, 'random').mockReturnValue(0)
		const setTimer = jest.spyOn(globalThis, 'setTimeout')
		const countStarts = () => setTimer.mock.calls.filter(([, ms]) => ms === 12_345).length
		let finishFirst!: () => void
		onLogin = () => new Promise(resolve => (finishFirst = resolve))
		try {
			void sock.connect().catch(() => {})
			await openConnection()
			expect(finishFirst).toBeDefined()
			onLogin = undefined
			await sock.disconnect()
			void sock.connect().catch(() => {})
			await sleep(20)
			expect(ws.isOpen).toBe(true)
			finishFirst()
			await sleep(20)
			expect(countStarts()).toBe(0)
			// the new connection starts its own after its own login
			await openConnection()
			expect(countStarts()).toBe(1)
		} finally {
			onLogin = undefined
			random.mockRestore()
			setTimer.mockRestore()
			await teardown()
		}
	})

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
			for (const { deliver } of sockets) {
				deliver({ tag: 'presence', attrs: { from: '15550000002@s.whatsapp.net' } })
				await clock.run(0)
			}

			clock.pause(40_000)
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
