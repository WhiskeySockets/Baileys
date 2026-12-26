import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals'
import { PairCache } from '../../Utils/pair-cache'
import { TtlCache } from '../../Utils/ttl-cache'

const DAY = 24 * 60 * 60 * 1000

const makeRandom = (seed: number) => (max: number) => (seed = (seed * 48_271) % 2_147_483_647) % max

describe('PairCache', () => {
	const caches: PairCache[] = []
	const makeCache = (ttl = 3 * 24 * 60 * 60) => {
		const cache = new PairCache(ttl)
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

	it('gives back the same text for every kind of user', () => {
		const cache = makeCache()
		const users = [
			'1',
			'0',
			'007',
			'15551234567',
			'999999999999999',
			'1000000000000000',
			'9007199254740993',
			'123456789012345678901234567890',
			'1e5',
			'-5',
			'1.5',
			' 1',
			'٣',
			'user',
			'constructor',
			'NaN'
		]
		users.forEach((user, k) => {
			const other = users[(k + 1) % users.length]!
			cache.set(`pn:${user}`, other)
			cache.set(`lid:${other}`, user)
			cache.set(`failed:${user}`, other)
		})
		expect(cache.size).toBe(users.length * 3)
		users.forEach((user, k) => {
			const other = users[(k + 1) % users.length]!
			expect(cache.get(`pn:${user}`)).toBe(other)
			expect(cache.get(`lid:${other}`)).toBe(user)
			expect(cache.get(`failed:${user}`)).toBe(other)
		})
	})

	it('keeps the two directions of the same number apart', () => {
		const cache = makeCache()
		cache.set('pn:123', '456')
		expect(cache.get('lid:123')).toBeUndefined()
		cache.set('lid:123', '789')
		cache.del('pn:123')
		expect(cache.get('pn:123')).toBeUndefined()
		expect(cache.get('lid:123')).toBe('789')
	})

	it('answers like a Map with texts, whatever the order of the calls', () => {
		const random = makeRandom(7)
		const cache = makeCache(60)
		const expected = new Map<string, string>()
		for (let k = 0; k < 20_000; k++) {
			const key = `${['pn', 'lid', 'failed'][random(3)]}:${random(400)}`
			const action = random(10)
			if (action < 4) {
				const user = String(random(1_000_000))
				cache.set(key, user)
				expected.set(key, user)
			} else if (action < 5) {
				cache.del(key)
				expected.delete(key)
			} else expect(cache.get(key)).toBe(expected.get(key))

			expect(cache.size).toBe(expected.size)
		}
	})

	it('forgets an entry exactly when a TtlCache does', () => {
		const random = makeRandom(11)
		const cache = makeCache()
		const reference = new TtlCache<string>({ stdTTL: 3 * 24 * 60 * 60, updateAgeOnGet: true })
		for (let k = 0; k < 3_000; k++) {
			const key = `${['pn', 'lid', 'failed'][random(3)]}:${random(60)}`
			if (random(3) === 0) {
				cache.set(key, String(k))
				reference.set(key, String(k))
			} else expect(cache.get(key)).toBe(reference.get(key))

			jest.advanceTimersByTime(random(4 * 60 * 60 * 1000))
			expect(cache.size).toBe(reference.size)
		}

		reference.close()
	})

	it('keeps an entry for three days after its last use, and not longer', () => {
		const cache = makeCache()
		cache.set('pn:1', '10')
		jest.advanceTimersByTime(3 * DAY - 1)
		expect(cache.get('pn:1')).toBe('10')
		jest.advanceTimersByTime(3 * DAY)
		expect(cache.get('pn:1')).toBeUndefined()
		expect(cache.size).toBe(0)
	})

	it('finds all others after a sweep that pauses in between', () => {
		const cache = makeCache(60)
		for (let k = 1; k <= 5_000; k++) cache.set(`pn:${k}`, String(k))
		// before the shared timer sweeps, which would have to pause too
		jest.advanceTimersByTime(20_000)
		for (let k = 1; k <= 5_000; k += 2) cache.get(`pn:${k}`)
		const budget = { remaining: 100 }
		let pauses = 0
		const sweep = cache.expire(performance.now() + 45_000, budget)
		while (!sweep.next().done) {
			budget.remaining = 100
			// changes in a pause
			if (++pauses === 5) cache.set('pn:9999', '7')
		}

		expect(pauses).toBeGreaterThan(40)
		expect(cache.size).toBe(2_501)
		expect(cache.get('pn:4999')).toBe('4999')
		expect(cache.get('pn:9999')).toBe('7')
	})

	it('lets go of the texts of deleted users', () => {
		const cache = makeCache()
		cache.set('pn:1', '10')
		cache.set('pn:2', 'a user that is no number')
		cache.del('pn:2')
		expect((cache as unknown as { users: unknown[] }).users).toEqual([10, 0])
	})

	it('has a timer only while it holds something', () => {
		const cache = makeCache()
		expect(jest.getTimerCount()).toBe(0)
		cache.set('pn:1', '10')
		cache.set('lid:10', '1')
		expect(jest.getTimerCount()).toBe(1)
		cache.del('pn:1')
		expect(jest.getTimerCount()).toBe(1)
		cache.del('lid:10')
		expect(jest.getTimerCount()).toBe(0)

		cache.set('pn:1', '10')
		jest.advanceTimersByTime(7 * DAY)
		expect(cache.size).toBe(0)
		expect(jest.getTimerCount()).toBe(0)
	})
})
