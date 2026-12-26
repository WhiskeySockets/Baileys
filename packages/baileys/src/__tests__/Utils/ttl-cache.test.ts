/// <reference lib="es2021.weakref" />
import { jest } from '@jest/globals'
import { AsyncLocalStorage } from 'async_hooks'
import { setFlagsFromString } from 'v8'
import { runInNewContext } from 'vm'
import { TtlCache } from '../../Utils/ttl-cache'

describe('TtlCache', () => {
	const caches: TtlCache<unknown>[] = []
	const makeCache = <V>(stdTTL: number, options?: { shareFlags: boolean }) => {
		const cache = new TtlCache<V>({ stdTTL, ...options })
		caches.push(cache)
		return cache
	}

	beforeEach(() => {
		jest.useFakeTimers()
	})

	afterEach(() => {
		for (const cache of caches.splice(0)) cache.close()
		expect(jest.getTimerCount()).toBe(0)
		jest.useRealTimers()
	})

	it('has no timer while empty, and one for all caches together', () => {
		const all = Array.from({ length: 20 }, () => makeCache<number>(60))
		expect(jest.getTimerCount()).toBe(0)

		all.forEach((cache, i) => cache.set('key', i))
		expect(jest.getTimerCount()).toBe(1)
		expect(all.map(cache => cache.get('key'))).toEqual(all.map((_, i) => i))

		for (const cache of all) cache.del('key')
		expect(jest.getTimerCount()).toBe(0)
	})

	it('expires entries when they are read, and drops the ones nobody reads', () => {
		const cache = makeCache<string>(5)
		cache.set('a', 'one')
		cache.set('b', 'two')
		jest.advanceTimersByTime(4_999)
		expect(cache.get('a')).toBe('one')

		jest.advanceTimersByTime(2)
		expect(cache.get('a')).toBeUndefined()
		expect(cache.size).toBe(1)

		jest.advanceTimersByTime(30_000)
		expect(cache.size).toBe(0)
		expect(jest.getTimerCount()).toBe(0)
	})

	it('never expires a flag early, and at most a thousandth of its time late', () => {
		const cache = makeCache<boolean>(600, { shareFlags: true })
		const setAt: number[] = []
		for (let i = 0; i < 200; i++) {
			cache.set(`${i}`, i % 7 !== 0)
			setAt.push(performance.now())
			jest.advanceTimersByTime(97)
		}

		jest.advanceTimersByTime(600_000 - 200 * 97 - 1)
		const goneAt: (number | undefined)[] = setAt.map(() => undefined)
		for (let step = 0; step < 25_000 && goneAt.includes(undefined); step += 10) {
			for (let i = 0; i < 200; i++) {
				if (goneAt[i] === undefined && cache.get(`${i}`) === undefined) goneAt[i] = performance.now()
			}

			jest.advanceTimersByTime(10)
		}

		for (let i = 0; i < 200; i++) {
			const stayed = goneAt[i]! - setAt[i]!
			expect(stayed).toBeGreaterThanOrEqual(600_000)
			expect(stayed).toBeLessThanOrEqual(600_000 + 600 + 10)
		}
	})

	it('gives flags set one after the other the same end, only with shareFlags', () => {
		jest.advanceTimersByTime(1)
		const goneTogether = (options?: { shareFlags: boolean }) => {
			const cache = makeCache<boolean>(600, options)
			const start = performance.now()
			cache.set('first', true)
			jest.advanceTimersByTime(100)
			cache.set('second', true)
			// the first one is over by itself, the second one is not
			jest.advanceTimersByTime(start + 600_000 - performance.now())
			return [cache.get('first'), cache.get('second')]
		}

		expect(goneTogether()).toEqual([undefined, true])
		expect(goneTogether({ shareFlags: true })).toEqual([true, true])

		const cache = makeCache<boolean>(600, { shareFlags: true })
		for (const key of ['first', 'second']) cache.set(key, true)
		const entries = (cache as unknown as { entries: Map<string, object> }).entries
		expect(entries.get('second')).toBe(entries.get('first'))
	})

	it('changes, renews and deletes one flag without the others set in the same moment', () => {
		const cache = makeCache<boolean>(10, { shareFlags: true })
		for (const key of ['changed', 'renewed', 'deleted', 'kept']) cache.set(key, true)
		cache.set('changed', false)
		cache.del('deleted')
		const read = () => ['changed', 'renewed', 'deleted', 'kept'].map(key => cache.get(key))
		expect(read()).toEqual([false, true, undefined, true])

		jest.advanceTimersByTime(6_000)
		cache.set('renewed', true)
		jest.advanceTimersByTime(6_000)
		expect(read()).toEqual([undefined, true, undefined, undefined])
	})

	it('renews only the flag that is read with updateAgeOnGet', () => {
		const cache = new TtlCache<boolean>({ stdTTL: 10, updateAgeOnGet: true, shareFlags: true })
		caches.push(cache)
		cache.set('read', true)
		cache.set('other', true)
		jest.advanceTimersByTime(6_000)
		expect(cache.get('read')).toBe(true)
		jest.advanceTimersByTime(6_000)
		expect([cache.get('read'), cache.get('other')]).toEqual([true, undefined])
	})

	it('keeps a flag with a time of its own apart from the others', () => {
		const cache = makeCache<boolean>(10, { shareFlags: true })
		cache.set('short', true, 1)
		cache.set('usual', true)
		cache.set('forever', true, 0)
		jest.advanceTimersByTime(2_000)
		expect([cache.get('short'), cache.get('usual'), cache.get('forever')]).toEqual([undefined, true, true])
		jest.advanceTimersByTime(20_000)
		expect([cache.get('usual'), cache.get('forever')]).toEqual([undefined, true])
	})

	it.each([
		['a fraction of a second', 0.7, 19.6],
		['no end', Infinity, 1],
		['next to nothing', Number.MIN_VALUE, 1]
	])('keeps a shared flag for its time and no less, with a time of %s', (_, ttl, now) => {
		const clock = jest.spyOn(performance, 'now').mockReturnValue(now)
		const [shared, exact] = [makeCache<boolean>(ttl, { shareFlags: true }), makeCache<boolean>(ttl)]
		for (const cache of [shared, exact]) cache.set('key', true)
		const end = now + ttl * 1000
		// the last number before the end
		const last = end === Infinity ? Number.MAX_VALUE : end - end * Number.EPSILON
		for (const time of [now, last]) {
			clock.mockReturnValue(time)
			expect([time, shared.get('key')]).toEqual([time, exact.get('key')])
		}

		clock.mockRestore()
	})

	it('expires a flag at its time if flags are not shared', () => {
		const cache = makeCache<boolean>(5)
		jest.advanceTimersByTime(1)
		cache.set('key', true)
		jest.advanceTimersByTime(4_999)
		expect(cache.get('key')).toBe(true)
		jest.advanceTimersByTime(1)
		expect(cache.get('key')).toBeUndefined()
	})

	it('counts the time from the last write, and keeps entries without a TTL', () => {
		const cache = makeCache<number>(5)
		const forever = makeCache<number>(0)
		cache.set('a', 1)
		forever.set('a', 1)
		expect(jest.getTimerCount()).toBe(1)

		jest.advanceTimersByTime(4_000)
		cache.set('a', 2)
		jest.advanceTimersByTime(4_000)
		expect(cache.get('a')).toBe(2)

		jest.advanceTimersByTime(10 * 24 * 60 * 60 * 1000)
		expect(cache.get('a')).toBeUndefined()
		expect(forever.get('a')).toBe(1)
	})

	it('takes the TTL of one entry in seconds, like NodeCache', () => {
		const cache = makeCache<number>(5)
		cache.set('a', 1, 60)
		jest.advanceTimersByTime(59_000)
		expect(cache.get('a')).toBe(1)
		jest.advanceTimersByTime(1_000)
		expect(cache.get('a')).toBeUndefined()
	})

	it('does not follow changes of the system time', () => {
		const cache = makeCache<number>(60)
		cache.set('a', 1)
		jest.setSystemTime(Date.now() + 24 * 60 * 60 * 1000)
		expect(cache.get('a')).toBe(1)

		jest.setSystemTime(Date.now() - 48 * 60 * 60 * 1000)
		jest.advanceTimersByTime(60_000)
		expect(cache.get('a')).toBeUndefined()
	})

	it('drops many entries in steps, so other work can run in between', async () => {
		// Bun doesn't fake it either
		jest.useFakeTimers({ doNotFake: ['setImmediate'] })
		const cache = makeCache<number>(5)
		for (let i = 0; i < 10_000; i++) cache.set(String(i), i)

		jest.advanceTimersToNextTimer()
		const afterOneStep = cache.size
		expect(afterOneStep).toBeGreaterThan(5_000)
		expect(afterOneStep).toBeLessThan(10_000)

		// written between two steps, so it stays
		cache.set('9999', -1)
		for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve))
		expect(cache.size).toBe(1)
		expect(cache.get('9999')).toBe(-1)
	})

	it('does not keep the transaction in memory in which the first entry was written', () => {
		const transaction = new AsyncLocalStorage<object>()
		let context: object | undefined
		const { setInterval } = globalThis
		const spy = jest.spyOn(globalThis, 'setInterval').mockImplementation(((...args: Parameters<typeof setInterval>) => {
			context = transaction.getStore()
			return setInterval(...args)
		}) as typeof setInterval)
		try {
			transaction.run({}, () => makeCache<number>(5).set('a', 1))
			expect(spy).toHaveBeenCalledTimes(1)
			expect(context).toBeUndefined()
		} finally {
			spy.mockRestore()
		}
	})

	it('stops its timer when only entries that stay are left', () => {
		const cache = makeCache<number>(60)
		cache.set('stays', 1, 0)
		expect(jest.getTimerCount()).toBe(0)

		cache.set('short', 2, 1)
		expect(jest.getTimerCount()).toBe(1)
		jest.advanceTimersByTime(60_000)
		expect(jest.getTimerCount()).toBe(0)
		expect(cache.get('stays')).toBe(1)

		cache.set('stays', 3, 1)
		jest.advanceTimersByTime(60_000)
		expect(cache.size).toBe(0)
	})

	it('refreshes expiry on read when updateAgeOnGet is enabled', () => {
		const cache = new TtlCache<number>({ stdTTL: 5, updateAgeOnGet: true })
		caches.push(cache)
		cache.set('a', 1)

		jest.advanceTimersByTime(4_000)
		expect(cache.get('a')).toBe(1)

		jest.advanceTimersByTime(4_000)
		expect(cache.get('a')).toBe(1)

		jest.advanceTimersByTime(5_001)
		expect(cache.get('a')).toBeUndefined()
	})

	it('keeps the TTL of one entry when a read starts its time again', () => {
		const cache = new TtlCache<number>({ stdTTL: 5, updateAgeOnGet: true })
		caches.push(cache)
		cache.set('long', 1, 60)
		cache.set('stays', 2, 0)
		expect(cache.get('long')).toBe(1)
		expect(cache.get('stays')).toBe(2)

		jest.advanceTimersByTime(59_000)
		expect(cache.get('long')).toBe(1)
		jest.advanceTimersByTime(59_000)
		expect(cache.get('long')).toBe(1)
		jest.advanceTimersByTime(61_000)
		expect(cache.get('long')).toBeUndefined()
		expect(cache.get('stays')).toBe(2)
	})

	it('reads several entries whatever their keys are', async () => {
		const cache = makeCache<number>(60)
		cache.set('__proto__', 7)
		cache.set('a', 1)
		expect(Object.entries(await cache.mget(['__proto__', 'a', 'missing']))).toEqual([
			['__proto__', 7],
			['a', 1]
		])
	})

	it('gives back the value that was set, not a copy', () => {
		const cache = makeCache<object>(5)
		const value = {}
		cache.set('a', value)
		expect(cache.get('a')).toBe(value)
	})

	it('reads, writes and deletes several entries', async () => {
		const cache = makeCache<number>(5)
		cache.mset([
			{ key: 'x', value: 1 },
			{ key: 'y', value: 2 },
			{ key: 'z', value: 3 }
		])
		expect(await cache.mget(['x', 'y', 'missing'])).toEqual({ x: 1, y: 2 })
		expect(cache.mdel(['x', 'missing'])).toBe(1)
		expect(cache.del('y')).toBe(1)
		expect(cache.del('y')).toBe(0)
		expect(cache.size).toBe(1)
		cache.flushAll()
		expect(cache.size).toBe(0)
	})

	// needs V8's garbage collector. With a module of its own, as it leaves a timer running on the real clock
	const itOnNode = process.versions.bun === undefined ? it : it.skip

	itOnNode('does not keep a cache alive that its owner has dropped', async () => {
		jest.useRealTimers()
		jest.resetModules()
		const { TtlCache } = await import('../../Utils/ttl-cache')
		setFlagsFromString('--expose-gc')
		const gc = runInNewContext('gc') as () => void
		const values = Array.from({ length: 5 }, () => {
			const value = {}
			new TtlCache<object>({ stdTTL: 300 }).set('key', value)
			return new WeakRef(value)
		})

		for (let i = 0; i < 20 && values.some(value => value.deref()); i++) {
			await new Promise(resolve => setTimeout(resolve, 10))
			gc()
		}

		expect(values.filter(value => value.deref())).toHaveLength(0)
	})
})
