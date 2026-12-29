import { Boom } from '@hapi/boom'
import { jest } from '@jest/globals'
import { EventEmitter } from 'events'
import Long from 'long'
import { DEFAULT_CONNECTION_CONFIG } from '../../Defaults'
import { type BaileysEventEmitter, type CoreEventMap, DisconnectReason } from '../../Types'
import {
	bindWaitForConnectionUpdate,
	bindWaitForEvent,
	BufferJSON,
	delay,
	delayCancellable,
	fetchLatestBaileysVersion,
	fetchLatestWaWebVersion,
	generateRegistrationId,
	promiseTimeout,
	runDetached,
	toNumber
} from '../../Utils/generics'

const baileysVersion = DEFAULT_CONNECTION_CONFIG.version

describe('fetchLatestBaileysVersion', () => {
	afterEach(() => {
		jest.restoreAllMocks()
	})

	it('honours the caller signal and falls back to the bundled version on abort', async () => {
		const controller = new AbortController()
		const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(
			(_url, init) =>
				new Promise((_resolve, reject) => {
					const signal = init?.signal
					if (!signal) {
						return
					}

					if (signal.aborted) {
						reject(signal.reason)
						return
					}

					signal.addEventListener('abort', () => reject(signal.reason), { once: true })
				})
		)

		const pending = fetchLatestBaileysVersion({ signal: controller.signal })
		expect(fetchSpy.mock.calls[0]?.[1]?.signal).toBe(controller.signal)

		const reason = new Error('caller cancelled')
		controller.abort(reason)

		await expect(pending).resolves.toEqual({
			version: baileysVersion,
			isLatest: false,
			error: reason
		})
	})

	it('attaches a default timeout signal and falls back to the bundled version when a response stalls', async () => {
		const timeoutController = new AbortController()
		const timeoutSpy = jest.spyOn(AbortSignal, 'timeout').mockReturnValue(timeoutController.signal)
		const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(
			(_url, init) =>
				new Promise((_resolve, reject) => {
					init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
				})
		)

		const pending = fetchLatestBaileysVersion()
		expect(timeoutSpy).toHaveBeenCalledTimes(1)
		expect(timeoutSpy.mock.calls[0]?.[0]).toBeGreaterThan(0)
		expect(fetchSpy.mock.calls[0]?.[1]?.signal).toBe(timeoutController.signal)

		const timeoutError = new DOMException('The operation was aborted due to timeout', 'TimeoutError')
		timeoutController.abort(timeoutError)

		await expect(pending).resolves.toEqual({
			version: baileysVersion,
			isLatest: false,
			error: timeoutError
		})
	})
})

describe('fetchLatestWaWebVersion', () => {
	const customHeaders: Record<string, HeadersInit> = {
		record: { 'User-Agent': 'custom-agent' },
		tuples: [['User-Agent', 'custom-agent']],
		Headers: new Headers({ 'User-Agent': 'custom-agent' })
	}

	afterEach(() => {
		jest.restoreAllMocks()
	})

	it.each(Object.entries(customHeaders))('merges custom headers supplied as %s', async (_, headers) => {
		const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{"client_revision":12345}'))

		await expect(fetchLatestWaWebVersion({ headers })).resolves.toEqual({
			version: [2, 3000, 12345],
			isLatest: true
		})

		const requestHeaders = new Headers(fetchSpy.mock.calls[0]?.[1]?.headers)
		expect(requestHeaders.get('user-agent')).toBe('custom-agent')
		expect(requestHeaders.get('sec-fetch-site')).toBe('none')
	})

	it('honours the caller signal and falls back to the bundled version on abort', async () => {
		const controller = new AbortController()
		const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(
			(_url, init) =>
				new Promise((_resolve, reject) => {
					init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
				})
		)

		const pending = fetchLatestWaWebVersion({ signal: controller.signal })
		expect(fetchSpy.mock.calls[0]?.[1]?.signal).toBe(controller.signal)

		const reason = new Error('caller cancelled')
		controller.abort(reason)

		await expect(pending).resolves.toEqual({
			version: baileysVersion,
			isLatest: false,
			error: reason
		})
	})

	it('attaches a default timeout signal and falls back to the bundled version when a response stalls', async () => {
		const timeoutController = new AbortController()
		const timeoutSpy = jest.spyOn(AbortSignal, 'timeout').mockReturnValue(timeoutController.signal)
		const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(
			(_url, init) =>
				new Promise((_resolve, reject) => {
					init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
				})
		)

		const pending = fetchLatestWaWebVersion()
		expect(timeoutSpy).toHaveBeenCalledTimes(1)
		expect(timeoutSpy.mock.calls[0]?.[0]).toBeGreaterThan(0)
		expect(fetchSpy.mock.calls[0]?.[1]?.signal).toBe(timeoutController.signal)

		const timeoutError = new DOMException('The operation was aborted due to timeout', 'TimeoutError')
		timeoutController.abort(timeoutError)

		await expect(pending).resolves.toEqual({
			version: baileysVersion,
			isLatest: false,
			error: timeoutError
		})
	})
})

describe('BufferJSON', () => {
	const originalObject = {
		id: 1,
		key: Buffer.from([1, 2, 3, 4, 5]),
		nested: {
			data: Buffer.from([6, 7, 8])
		}
	}

	const legacyJsonString = '{"id":1,"key":{"0":1,"1":2,"2":3,"3":4,"4":5},"nested":{"data":{"0":6,"1":7,"2":8}}}'

	it('should correctly perform a round trip (stringify with replacer, parse with reviver)', () => {
		const serialized = JSON.stringify(originalObject, BufferJSON.replacer)

		expect(serialized).toContain('"type":"Buffer"')
		expect(serialized).not.toContain('"data":[1,2,3,4,5]')

		const revived = JSON.parse(serialized, BufferJSON.reviver)

		expect(Buffer.isBuffer(revived.key)).toBe(true)
		expect(Buffer.isBuffer(revived.nested.data)).toBe(true)
		expect(revived.key).toEqual(originalObject.key)
		expect(revived).toEqual(originalObject)
	})

	it('should correctly revive a legacy JSON string with object-like buffers', () => {
		const revived = JSON.parse(legacyJsonString, BufferJSON.reviver)

		expect(Buffer.isBuffer(revived.key)).toBe(true)
		expect(Buffer.isBuffer(revived.nested.data)).toBe(true)
		expect(revived.key).toEqual(originalObject.key)
		expect(revived.nested.data).toEqual(originalObject.nested.data)
		expect(revived.id).toEqual(originalObject.id)
	})

	it('should not corrupt legitimate objects that are not buffers', () => {
		const legitimateProtoObject = {
			'0': 'some-value',
			'1': 'another-value'
		}
		const jsonString = JSON.stringify(legitimateProtoObject)
		const revived = JSON.parse(jsonString, BufferJSON.reviver)

		expect(Buffer.isBuffer(revived)).toBe(false)
		expect(revived).toEqual(legitimateProtoObject)
	})

	it('should not convert other objects or null values', () => {
		const otherObject = {
			a: 1,
			b: 2,
			c: null,
			d: { '0': 1, foo: 'bar' }
		}
		const jsonString = JSON.stringify(otherObject)
		const revived = JSON.parse(jsonString, BufferJSON.reviver)

		expect(Buffer.isBuffer(revived.a)).toBe(false)
		expect(revived.c).toBeNull()
		expect(Buffer.isBuffer(revived.d)).toBe(false)
		expect(revived).toEqual(otherObject)
	})

	it('should correctly handle an empty object', () => {
		const revived = JSON.parse('{}', BufferJSON.reviver)
		expect(revived).toEqual({})
	})

	it('should not convert objects with digit-prefixed keys such as JIDs into buffers', () => {
		const jidMap = {
			'573001234567@s.whatsapp.net': 1,
			'120363012345678901@g.us': 42
		}
		const revived = JSON.parse(JSON.stringify(jidMap), BufferJSON.reviver)

		expect(Buffer.isBuffer(revived)).toBe(false)
		expect(revived).toEqual(jidMap)
	})

	it('should not convert objects with non-contiguous keys or out-of-range numeric values into buffers', () => {
		const nonContiguous = { '1': 10, '2': 20 }
		const sparse = { '0': 1, '2': 3 }
		const outOfRange = { '0': 256, '1': 1 }
		const negative = { '0': -1 }
		const fractional = { '0': 1.5 }

		for (const obj of [nonContiguous, sparse, outOfRange, negative, fractional]) {
			const revived = JSON.parse(JSON.stringify(obj), BufferJSON.reviver)
			expect(Buffer.isBuffer(revived)).toBe(false)
			expect(revived).toEqual(obj)
		}
	})
})

describe('runDetached', () => {
	const delay = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

	it('schedules work on a microtask so the caller tick is not blocked', async () => {
		// Pre-fix `runDetached` called `work()` inline, so even an `async`
		// work function ran its synchronous prologue in the caller's tick.
		// Post-fix it goes through `Promise.resolve().then(work)`, which
		// defers ALL of `work` (including the sync prologue) to a
		// microtask. The marker below records observation order: the
		// caller's "after runDetached" line must observe its own
		// synchronous statement BEFORE work's prologue runs.
		const order: string[] = []
		const logger = { error: () => {} }

		runDetached(async () => {
			order.push('work-prologue')
			await delay(0)
			order.push('work-after-await')
		}, logger)

		// Synchronous: runs immediately after `runDetached` returns. Must
		// land in `order` BEFORE the work's prologue (which is now
		// microtask-scheduled).
		order.push('caller-sync')

		await delay(20)

		expect(order[0]).toBe('caller-sync')
		expect(order).toContain('work-prologue')
		expect(order).toContain('work-after-await')
	})

	it('logs the actual rejection even when context carries a colliding `err` key', async () => {
		// Stage 9 round 2 fix: the logger payload spreads `context` BEFORE
		// `err` so a caller-supplied `context.err` (e.g. a previous failure
		// they're carrying through) can't shadow the actual exception that
		// just fired. Pre-fix the order was `{ err, ...context }` which
		// would let `context.err` overwrite the real one in the log.
		const errorCalls: Array<{ obj: unknown; msg?: string }> = []
		const logger = { error: (obj: unknown, msg?: string) => errorCalls.push({ obj, msg }) }

		runDetached(
			async () => {
				throw new Error('actual-detached-failure')
			},
			logger,
			{ op: 'unit-test', err: 'caller-supplied-misleading-value' }
		)

		// Detached rejection lands on a microtask later.
		await delay(10)

		expect(errorCalls).toHaveLength(1)
		const payload = errorCalls[0]!.obj as { op: string; err: unknown }
		expect(payload.op).toBe('unit-test')
		// The REAL Error must win — not the caller's misleading string.
		expect((payload.err as Error).message).toBe('actual-detached-failure')
	})
})

describe('generateRegistrationId', () => {
	const SAMPLES = 2000

	it('returns integers within 1..16380, like WA Web', () => {
		for (let i = 0; i < SAMPLES; i++) {
			const id = generateRegistrationId()
			expect(Number.isInteger(id)).toBe(true)
			expect(id).toBeGreaterThanOrEqual(1)
			expect(id).toBeLessThanOrEqual(16380)
		}
	})

	it('uses the full 14-bit range rather than a single byte', () => {
		const ids = Array.from({ length: SAMPLES }, () => generateRegistrationId())
		// A single byte could never exceed 255; the odds of 2000 14-bit samples all being <= 255 are ~(1/64)^2000
		expect(Math.max(...ids)).toBeGreaterThan(255)
		// Roughly 98% of uniform 14-bit values exceed 255
		expect(ids.filter(id => id > 255).length).toBeGreaterThan(SAMPLES * 0.9)
		// Upper bits (8..13) should be exercised
		expect(ids.some(id => (id & 0x2000) !== 0)).toBe(true)
	})
})

describe('delayCancellable and promiseTimeout', () => {
	const countStackFormats = async (fn: () => Promise<void>) => {
		const prev = Error.prepareStackTrace
		let formats = 0
		Error.prepareStackTrace = (err, sites) => {
			formats++
			return prev ? prev(err, sites) : `${err.name}: ${err.message}\n${sites.map(s => `    at ${s}`).join('\n')}`
		}

		try {
			await fn()
			return formats
		} finally {
			Error.prepareStackTrace = prev
		}
	}

	it('does not format a stack trace when promiseTimeout settles normally', async () => {
		const formats = await countStackFormats(async () => {
			const res = await promiseTimeout<number>(1000, resolve => resolve(42))
			expect(res).toBe(42)
		})
		expect(formats).toBe(0)
	})

	it('does not format a stack trace when promiseTimeout settles asynchronously', async () => {
		const formats = await countStackFormats(async () => {
			const res = await promiseTimeout<number>(1000, resolve => setImmediate(() => resolve(7)))
			expect(res).toBe(7)
		})
		expect(formats).toBe(0)
	})

	it('does not format a stack trace when promiseTimeout rejects with a caller error', async () => {
		const sentinel = { code: 'caller-err' }
		const formats = await countStackFormats(async () => {
			await expect(promiseTimeout(1000, (_resolve, reject) => reject(sentinel))).rejects.toBe(sentinel)
		})
		expect(formats).toBe(0)
	})

	it('rejects with a Boom preserving message, statusCode, and caller stack on timeout', async () => {
		async function invokeTimedOutHelper() {
			return promiseTimeout(10, () => {})
		}

		let caught: unknown
		try {
			await invokeTimedOutHelper()
		} catch (err) {
			caught = err
		}

		expect(caught).toBeInstanceOf(Boom)
		const boom = caught as Boom<{ stack?: string }>
		expect(boom.message).toBe('Timed Out')
		expect(boom.output.statusCode).toBe(DisconnectReason.timedOut)
		// a plain property, which `console.log` shows and the app may change
		expect(Object.getOwnPropertyDescriptor(boom.data, 'stack')).toMatchObject({
			value: expect.any(String),
			writable: true
		})
		expect(boom.data?.stack).toContain('generics.test')
		expect(typeof boom.stack).toBe('string')
	})

	it('rejects synchronously thrown executor errors without waiting for the timer', async () => {
		const boomErr = new Error('sync boom')
		await expect(
			promiseTimeout(60_000, () => {
				throw boomErr
			})
		).rejects.toBe(boomErr)
	})

	it('resolves when ms is undefined or 0', async () => {
		await expect(promiseTimeout<string>(undefined, resolve => resolve('ok'))).resolves.toBe('ok')
		await expect(promiseTimeout<string>(0, resolve => resolve('zero'))).resolves.toBe('zero')
	})

	it('does not format a stack trace when delayCancellable resolves normally', async () => {
		const formats = await countStackFormats(async () => {
			const { delay: d, cancel } = delayCancellable(5)
			await d
			// Calling cancel after settlement should be a no-op
			cancel()
		})
		expect(formats).toBe(0)
	})

	it('counts the time the executor takes', async () => {
		jest.useFakeTimers()
		try {
			const result = promiseTimeout<void>(20, resolve => {
				jest.advanceTimersByTime(40)
				setTimeout(resolve, 5)
			})
			await expect(result).rejects.toMatchObject({ output: { statusCode: DisconnectReason.timedOut } })
		} finally {
			jest.useRealTimers()
		}
	})

	it('rejects with a Boom preserving message, statusCode, and caller stack on cancel', async () => {
		function createCancelHelper() {
			return delayCancellable(1000)
		}

		const { delay: d, cancel } = createCancelHelper()
		cancel()

		let caught: unknown
		try {
			await d
		} catch (err) {
			caught = err
		}

		expect(caught).toBeInstanceOf(Boom)
		const boom = caught as Boom<{ stack?: string }>
		expect(boom.message).toBe('Cancelled')
		expect(boom.output.statusCode).toBe(500)
		// a plain property, which `console.log` shows and the app may change
		expect(Object.getOwnPropertyDescriptor(boom.data, 'stack')).toMatchObject({
			value: expect.any(String),
			writable: true
		})
		// the file, as Bun leaves out the names of some functions
		expect(boom.data?.stack).toContain('generics.test')
		expect(typeof boom.stack).toBe('string')
	})

	it('resolves delay without formatting a stack trace', async () => {
		const formats = await countStackFormats(async () => {
			await delay(5)
		})
		expect(formats).toBe(0)
	})
})

describe('toNumber', () => {
	it('returns plain numbers and defaults nullish values to 0', () => {
		expect(toNumber(undefined)).toBe(0)
		expect(toNumber(null)).toBe(0)
		expect(toNumber(0)).toBe(0)
		expect(toNumber(42)).toBe(42)
		expect(toNumber(-42)).toBe(-42)
		expect(toNumber(1700000000000)).toBe(1700000000000)
	})

	it('converts Long instances via toNumber()', () => {
		expect(toNumber(Long.fromNumber(0, true))).toBe(0)
		expect(toNumber(Long.fromNumber(1700000000000, true))).toBe(1700000000000)
		expect(toNumber(Long.fromNumber(3000000000, true))).toBe(3000000000)
		expect(toNumber(Long.fromNumber(-1700000000000, false))).toBe(-1700000000000)
	})

	it('preserves full 64-bit values for JSON-deserialized Long objects', () => {
		const cases: Array<[number, boolean]> = [
			[0, true],
			[0, false],
			[1700000000, true],
			[1700000000000, true],
			[1700000000000, false],
			[3000000000, true],
			[3000000000, false],
			[0xffffffff, true],
			[0x100000000, true],
			[-1, false],
			[-2147483648, false],
			[-1700000000000, false],
			[Number.MAX_SAFE_INTEGER, true],
			[Number.MAX_SAFE_INTEGER, false],
			[Number.MIN_SAFE_INTEGER, false]
		]

		for (const [value, unsigned] of cases) {
			const plainLong = JSON.parse(JSON.stringify(Long.fromNumber(value, unsigned))) as Long
			expect(toNumber(plainLong)).toBe(value)
		}
	})

	it('handles partial Long-like objects with only low set', () => {
		expect(toNumber({ low: 123 } as Long)).toBe(123)
		expect(toNumber({ low: -5 } as Long)).toBe(-5)
		expect(toNumber({ low: -1, unsigned: true } as Long)).toBe(0xffffffff)
	})
})

describe('bindWaitForEvent', () => {
	const createEmitter = () => {
		const emitter = new EventEmitter()
		return {
			emitter,
			ev: emitter as unknown as Pick<BaileysEventEmitter<CoreEventMap>, 'on' | 'off'>
		}
	}

	it('resolves when check returns true and removes listeners', async () => {
		const { emitter, ev } = createEmitter()
		const waitForCreds = bindWaitForEvent(ev, 'creds.update')

		const pending = waitForCreds(async update => !!update.registered, 1000)
		expect(emitter.listenerCount('creds.update')).toBe(1)
		expect(emitter.listenerCount('connection.update')).toBe(1)

		emitter.emit('creds.update', { registered: false })
		emitter.emit('creds.update', { registered: true })

		await expect(pending).resolves.toBeUndefined()
		expect(emitter.listenerCount('creds.update')).toBe(0)
		expect(emitter.listenerCount('connection.update')).toBe(0)
	})

	it('rejects and removes listeners when check rejects', async () => {
		const { emitter, ev } = createEmitter()
		const waitForCreds = bindWaitForEvent(ev, 'creds.update')
		const boom = new Error('async predicate failed')

		const unhandled: unknown[] = []
		const onUnhandled = (reason: unknown) => unhandled.push(reason)
		process.on('unhandledRejection', onUnhandled)
		try {
			const pending = waitForCreds(async () => {
				throw boom
			}, 200)

			emitter.emit('creds.update', { registered: true })

			await expect(pending).rejects.toBe(boom)
			await new Promise(resolve => setImmediate(resolve))
			expect(unhandled).toEqual([])
			expect(emitter.listenerCount('creds.update')).toBe(0)
			expect(emitter.listenerCount('connection.update')).toBe(0)
		} finally {
			process.off('unhandledRejection', onUnhandled)
		}
	})

	it('rejects immediately without hanging when no timeoutMs is provided', async () => {
		const { emitter, ev } = createEmitter()
		const waitForCreds = bindWaitForEvent(ev, 'creds.update')
		const boom = new Error('predicate failed without timeout')

		const pending = waitForCreds(async () => {
			throw boom
		})

		emitter.emit('creds.update', { registered: true })

		await expect(pending).rejects.toBe(boom)
		expect(emitter.listenerCount('creds.update')).toBe(0)
		expect(emitter.listenerCount('connection.update')).toBe(0)
	})

	it('rejects and removes listeners when check throws synchronously', async () => {
		const { emitter, ev } = createEmitter()
		const waitForCreds = bindWaitForEvent(ev, 'creds.update')
		const boom = new Error('sync predicate failed')

		const unhandled: unknown[] = []
		const onUnhandled = (reason: unknown) => unhandled.push(reason)
		process.on('unhandledRejection', onUnhandled)
		try {
			const pending = waitForCreds(() => {
				throw boom
			}, 200)

			emitter.emit('creds.update', { registered: true })

			await expect(pending).rejects.toBe(boom)
			await new Promise(resolve => setImmediate(resolve))
			expect(unhandled).toEqual([])
			expect(emitter.listenerCount('creds.update')).toBe(0)
			expect(emitter.listenerCount('connection.update')).toBe(0)
		} finally {
			process.off('unhandledRejection', onUnhandled)
		}
	})

	it('does not emit unhandledRejection when connection closes and check rejects on the same update', async () => {
		const { emitter, ev } = createEmitter()
		const waitForConnection = bindWaitForConnectionUpdate(ev)
		const closeError = new Error('socket closed')

		const unhandled: unknown[] = []
		const onUnhandled = (reason: unknown) => unhandled.push(reason)
		process.on('unhandledRejection', onUnhandled)
		try {
			const pending = waitForConnection(async () => {
				throw new Error('predicate failed on close')
			}, 200)

			emitter.emit('connection.update', {
				connection: 'close',
				lastDisconnect: { error: closeError, date: new Date() }
			})

			await expect(pending).rejects.toBe(closeError)
			await new Promise(resolve => setImmediate(resolve))
			expect(unhandled).toEqual([])
			expect(emitter.listenerCount('connection.update')).toBe(0)
		} finally {
			process.off('unhandledRejection', onUnhandled)
		}
	})
})
