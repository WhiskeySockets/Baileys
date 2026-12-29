import { jest } from '@jest/globals'
import { LRUCache } from 'lru-cache'
import { makeBoundedLRU, OnDemandLRU } from '../../Utils/bounded-lru'

/** Small deterministic generator, so a failing sequence can be replayed from its seed */
const seededRandom = (seed: number) => () => {
	seed = (seed * 1664525 + 1013904223) >>> 0
	return seed / 2 ** 32
}

const perf = { now: () => Date.now() }

describe('makeBoundedLRU', () => {
	beforeEach(() => {
		jest.useFakeTimers()
	})

	afterEach(() => {
		jest.useRealTimers()
	})

	const variants = [
		{ name: 'no TTL', options: {} },
		{ name: 'a TTL', options: { ttl: 50, perf } },
		{ name: 'a TTL with autopurge', options: { ttl: 50, ttlAutopurge: true, perf } },
		{ name: 'a TTL renewed on get', options: { ttl: 50, ttlAutopurge: true, updateAgeOnGet: true, perf } }
	]

	it.each(variants)('evicts and expires the same entries as `max` with $name', ({ options }) => {
		for (const limit of [1, 2, 7, 32]) {
			const random = seededRandom(limit)
			const pick = (n: number) => Math.floor(random() * n)
			const disposed: [unknown[], unknown[]] = [[], []]
			const log =
				(events: unknown[]) =>
				(value: number, key: string, reason: string): void =>
					void events.push([key, value, reason])
			const byMax = new LRUCache<string, number>({ ...options, max: limit, dispose: log(disposed[0]) })
			const bounded = makeBoundedLRU<string, number>(limit, { ...options, dispose: log(disposed[1]) })
			const caches = [byMax, bounded] as const

			for (let step = 0; step < 3_000; step++) {
				const key = `k${pick(limit * 2 + 1)}`
				const action = pick(20)
				let results: unknown[] = []
				if (action < 10) {
					results = caches.map(cache => cache.set(key, step).size)
				} else if (action < 14) {
					results = caches.map(cache => cache.get(key))
				} else if (action < 16) {
					results = caches.map(cache => cache.has(key))
				} else if (action < 18) {
					results = caches.map(cache => cache.delete(key))
				} else if (action < 19 || step % 10) {
					jest.advanceTimersByTime(pick(20))
				} else {
					caches.forEach(cache => cache.clear())
				}

				expect(results[1]).toEqual(results[0])
				expect(bounded.size).toBe(byMax.size)
				expect([...bounded.entries()]).toEqual([...byMax.entries()])
				expect(bounded.getRemainingTTL(key)).toBe(byMax.getRemainingTTL(key))
			}

			expect(disposed[1]).toEqual(disposed[0])
			expect(disposed[0].some(event => (event as unknown[])[2] === 'evict')).toBe(true)
		}
	})

	it('reports its limit as maxSize', () => {
		const cache = makeBoundedLRU<string, number>(3)
		expect(cache.maxSize).toBe(3)
		expect(cache.max).toBe(0)
	})
})

describe('OnDemandLRU', () => {
	const inner = (cache: OnDemandLRU<string, number>) => (cache as unknown as { cache?: unknown }).cache

	it('has no cache before the first entry and after it is cleared', () => {
		const cache = new OnDemandLRU<string, number>(2)
		expect([cache.size, cache.get('a'), cache.peek('a'), cache.has('a'), cache.delete('a'), [...cache.keys()]]).toEqual(
			[0, undefined, undefined, false, false, []]
		)
		cache.clear()
		expect(inner(cache)).toBeUndefined()
		cache.set('a', 1)
		expect(inner(cache)).toBeDefined()
		cache.clear()
		expect([inner(cache), cache.size, cache.get('a')]).toEqual([undefined, 0, undefined])
	})

	it('keeps the limit and the options of the cache it makes', () => {
		jest.useFakeTimers()
		const cache = new OnDemandLRU<string, number>(2, { ttl: 50, perf })
		cache.set('a', 1)
		cache.set('b', 2)
		expect(cache.get('a')).toBe(1)
		cache.set('c', 3)
		expect([cache.size, [...cache.keys()], cache.has('b'), cache.peek('a')]).toEqual([2, ['c', 'a'], false, 1])
		expect([cache.delete('a'), cache.has('a')]).toEqual([true, false])
		jest.advanceTimersByTime(51)
		expect(cache.get('c')).toBeUndefined()
		jest.useRealTimers()
	})
})
