import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals'
import { UserCache } from '../../Signal/user-cache'
import { TtlCache } from '../../Utils/ttl-cache'

const HOUR = 60 * 60 * 1000

/** Numbers that always come in the same order. */
const makeRandom = (seed: number) => () => {
	seed = (seed + 0x6d2b79f5) | 0
	let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
	t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
	return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32
}

/** Lets a sweep that paused go on to its end. */
const finishSweep = async () => {
	for (let turn = 0; turn < 20; turn++) await new Promise(resolve => setImmediate(resolve))
}

describe('UserCache', () => {
	const caches: { close(): void }[] = []
	let testsEnded = 0
	const track = <T extends { close(): void }>(cache: T) => {
		caches.push(cache)
		return cache
	}

	beforeEach(() => {
		// Bun doesn't fake setImmediate, which starts each further step of a sweep
		jest.useFakeTimers({ doNotFake: ['setImmediate'] })
	})

	afterEach(async () => {
		testsEnded++
		for (const cache of caches.splice(0)) cache.close()
		await finishSweep()
		expect(jest.getTimerCount()).toBe(0)
		jest.useRealTimers()
	})

	it.each([
		'0',
		'4915112345678',
		'100000000000101',
		`${Number.MAX_SAFE_INTEGER}`,
		// not written the way a number would be, or too large for one
		`${Number.MAX_SAFE_INTEGER}0`,
		'9007199254740993',
		'00491511234567',
		'-0',
		'-5',
		'1e5',
		'1.5',
		'0x10',
		' 12',
		'Infinity',
		'NaN',
		'',
		'__proto__',
		'user_1'
	])('gives back exactly the user %j, as a key and as a value', user => {
		const cache = track(new UserCache(HOUR))
		cache.set(user, '1')
		cache.set('2', user)
		expect(cache.get(user)).toBe('1')
		expect(cache.get('2')).toBe(user)
		cache.set('2', '3')
		expect(cache.get('2')).toBe('3')
		cache.set('2', user)
		expect(cache.get('2')).toBe(user)
		cache.del('2')
		expect(cache.get('2')).toBeUndefined()
		cache.del(user)
		expect(cache.get(user)).toBeUndefined()
		expect(cache.size).toBe(0)
	})

	it('does not take two large numbers for the same user', () => {
		const cache = track(new UserCache(HOUR))
		cache.set('9007199254740992', 'a')
		cache.set('9007199254740993', 'b')
		cache.set('0123', 'c')
		cache.set('123', 'd')
		const users = ['9007199254740992', '9007199254740993', '0123', '123']
		expect(users.map(user => cache.get(user))).toEqual(['a', 'b', 'c', 'd'])
	})

	it.each([1, 2, 3, 4, 5, 6])(
		'answers like a TtlCache in any order of calls (%i)',
		async seed => {
			const endedBefore = testsEnded
			const random = makeRandom(seed)
			const cache = track(new UserCache(HOUR))
			const expected = track(new TtlCache<string>({ stdTTL: HOUR / 1000, updateAgeOnGet: true }))
			const range = [12, 200, 3_000][seed % 3]!
			const pick = () => {
				const n = Math.floor(random() * range)
				const kind = random()
				if (kind < 0.8) return `${491500000000 + n}`
				if (kind < 0.9) return `0${n}`
				return kind < 0.95 ? `${2n ** 53n + BigInt(n)}` : `user${n}`
			}

			// `expect` takes most of the time when it is called for each of them
			const compare = (user: string) => {
				const [actual, wanted] = [cache.get(user), expected.get(user)]
				if (actual !== wanted) throw new Error(`${user}: got ${actual}, not ${wanted}`)
			}

			for (let i = 0; i < 20_000; i++) {
				const user = pick()
				const action = random()
				if (action < 0.45) {
					compare(user)
				} else if (action < 0.8) {
					const other = pick()
					cache.set(user, other)
					expected.set(user, other)
				} else if (action < 0.997) {
					cache.del(user)
					expected.del(user)
				} else {
					jest.advanceTimersByTime(random() * HOUR * 0.8)
					// now and then other calls come between the steps of a sweep
					if (random() < 0.7) await new Promise(resolve => setImmediate(resolve))
					// the time limit was reached: don't use the clock of the tests that come next
					if (testsEnded !== endedBefore) return
				}
			}

			for (let n = 0; n < range; n++) {
				compare(`${491500000000 + n}`)
			}
		},
		60_000
	)

	it('starts the time of an entry again when it is asked for, and frees the others by itself', async () => {
		const cache = track(new UserCache(HOUR))
		cache.set('1', '10')
		cache.set('2', '20')
		cache.set('x', 'y')
		jest.advanceTimersByTime(HOUR * 0.7)
		expect(cache.get('1')).toBe('10')
		jest.advanceTimersByTime(HOUR * 0.7)
		await finishSweep()
		expect(cache.size).toBe(1)
		expect(cache.get('1')).toBe('10')
		jest.advanceTimersByTime(HOUR + 90_000)
		expect(cache.size).toBe(0)
		expect(jest.getTimerCount()).toBe(0)
	})

	it('frees what has expired in a large cache, and keeps the rest', async () => {
		const cache = track(new UserCache(HOUR))
		const count = 9_000
		for (let i = 0; i < count; i++) cache.set(`${i}`, `${i + 1}`)
		jest.advanceTimersByTime(HOUR / 2)
		for (let i = 0; i < count; i += 9) expect(cache.get(`${i}`)).toBe(`${i + 1}`)
		// A round goes on in later turns, and a second one frees what moved behind the first.
		for (const ms of [HOUR / 2 + 30_000, 30_000]) {
			jest.advanceTimersByTime(ms)
			await finishSweep()
		}

		expect(cache.size).toBe(count / 9)
		const kept = Array.from({ length: count }, (_, i) => i).filter(i => cache.get(`${i}`) === `${i + 1}`)
		expect(kept).toEqual(Array.from({ length: count / 9 }, (_, i) => i * 9))
		for (const ms of [HOUR + 30_000, 30_000]) {
			jest.advanceTimersByTime(ms)
			await finishSweep()
		}

		expect(cache.size).toBe(0)
	})

	it('can be used while a sweep goes on', async () => {
		const cache = track(new UserCache(HOUR))
		for (let i = 0; i < 5_000; i++) cache.set(`${i}`, '1')
		jest.advanceTimersByTime(HOUR + 30_000)
		// more than half are still there: the sweep pauses after 2,000 places
		expect(cache.size).toBeGreaterThan(2_000)
		for (let i = 0; i < 3_000; i++) {
			cache.del(`${i}`)
			cache.set(`${10_000 + i}`, '2')
			if (i % 500 === 0) await new Promise(resolve => setImmediate(resolve))
		}

		await finishSweep()
		for (let i = 0; i < 3_000; i++) expect(cache.get(`${10_000 + i}`)).toBe('2')
		jest.advanceTimersByTime(60_000)
		await finishSweep()
		expect(cache.size).toBe(3_000)
	})

	it('is empty after it is closed, and can be used again', () => {
		const cache = track(new UserCache(HOUR))
		cache.set('1', '2')
		cache.set('a', 'b')
		cache.close()
		expect([cache.get('1'), cache.get('a'), cache.size]).toEqual([undefined, undefined, 0])
		expect(jest.getTimerCount()).toBe(0)
		cache.set('1', '3')
		expect(cache.get('1')).toBe('3')
	})
})
