/// <reference lib="es2021.weakref" />
import { jest } from '@jest/globals'
import { randomBytes } from 'crypto'
import { LRUCache } from 'lru-cache'
import { setFlagsFromString } from 'v8'
import { runInNewContext } from 'vm'
import type { KeyPair } from '../../Types'
import { makeCacheableSignalKeyStore } from '../../Utils/auth-utils'
import { SignalKeyCache } from '../../Utils/signal-key-cache'
import { TtlCache } from '../../Utils/ttl-cache'

const makePair = (publicLength = 32): KeyPair => ({ public: randomBytes(publicLength), private: randomBytes(32) })

/** Small deterministic generator, so a failing sequence can be replayed */
const seededRandom = (seed: number) => () => {
	seed = (seed * 1664525 + 1013904223) >>> 0
	return seed / 2 ** 32
}

describe('SignalKeyCache', () => {
	let cache: SignalKeyCache

	beforeEach(() => {
		jest.useFakeTimers()
		// lru-cache takes a time of 0 for no time at all
		jest.advanceTimersByTime(1)
		cache = new SignalKeyCache(5)
	})

	afterEach(() => {
		cache.flushAll()
		jest.useRealTimers()
	})

	it('gives the same records as a cache with one entry per key', () => {
		const random = seededRandom(1)
		const pick = (n: number) => Math.floor(random() * n)
		// expires what is older than its TTL, not what is as old
		const plain = new LRUCache<string, object>({
			ttl: 4_999,
			ttlResolution: 0,
			max: 100,
			perf: { now: () => performance.now() }
		})
		// around the edges of the pages, and keys that don't fit in one
		const keys = [0, 1, 62, 63, 64, 65, 127, 128, 16_777_215].map(id => `pre-key.${id}`)
		keys.push('pre-key.', 'pre-key.01', 'pre-key.-1', 'pre-key.1.5', 'pre-key.x', 'session.1', 'pre-key-other.1')
		for (let step = 0; step < 20_000; step++) {
			const key = keys[pick(keys.length)]!
			const action = pick(10)
			if (action < 4) {
				const value = pick(8) ? makePair() : makePair(33)
				cache.set(key, value)
				plain.set(key, value)
			} else if (action < 6) {
				cache.del(key)
				plain.delete(key)
			} else if (action < 9) {
				jest.advanceTimersByTime(pick(1_000))
			} else if (!pick(100)) {
				cache.flushAll()
				plain.clear()
			}

			for (const each of keys) expect(cache.get(each)).toEqual(plain.get(each))
		}
	})

	it('keeps its own copy of a pre-key', () => {
		const pair = makePair()
		cache.set('pre-key.1', pair)
		const read = cache.get<KeyPair>('pre-key.1')!
		expect(read).toEqual(pair)
		read.private.fill(0)
		expect(cache.get('pre-key.1')).toEqual(pair)
	})

	it('keeps a pre-key that was saved after the cache was emptied during a sweep', () => {
		for (let page = 0; page < 3; page++) cache.set(`pre-key.${page * 64}`, makePair())
		const steps = cache.expire(performance.now() + 6_000, { remaining: 64 })!
		steps.next()
		cache.flushAll()
		const pair = makePair()
		cache.set('pre-key.128', pair)
		while (!steps.next().done);
		expect(cache.get('pre-key.128')).toEqual(pair)
	})

	it('keeps pairs of phone number and LID like any other record, but without an entry for each', () => {
		const reference = new TtlCache<string>({ stdTTL: 5 })
		let seed = 5
		const random = (max: number) => (seed = (seed * 48_271) % 2_147_483_647) % max
		const users = ['0', '007', 'user', '1000000000000000', ...Array.from({ length: 40 }, (_, k) => `${1555000 + k}`)]
		for (let k = 0; k < 5_000; k++) {
			const key = `lid-mapping.${users[random(users.length)]}${random(2) ? '_reverse' : ''}`
			const action = random(10)
			if (action < 3) {
				const user = users[random(users.length)]!
				cache.set(key, user)
				reference.set(key, user)
			} else if (action === 3) {
				cache.del(key)
				reference.del(key)
			} else expect(cache.get(key)).toBe(reference.get(key))

			jest.advanceTimersByTime(random(60))
		}

		cache.set('lid-mapping.1555', '9')
		expect((cache as unknown as { records: TtlCache }).records.size).toBe(0)
		cache.flushAll()
		reference.close()
		expect(cache.get('lid-mapping.1555')).toBeUndefined()
	})

	it('gives back a pair that is no text as it is', () => {
		const odd = { user: 1555 }
		cache.set('lid-mapping.1', '10')
		cache.set('lid-mapping.1', odd)
		expect(cache.get('lid-mapping.1')).toBe(odd)
		cache.set('lid-mapping.1', '')
		expect(cache.get('lid-mapping.1')).toBe('')
		cache.del('lid-mapping.1')
		expect(cache.get('lid-mapping.1')).toBeUndefined()
	})

	it('drops pre-keys nobody reads, and then its timer', () => {
		for (let id = 1; id <= 812; id++) cache.set(`pre-key.${id}`, makePair())
		cache.set('session.1', randomBytes(8))
		expect(jest.getTimerCount()).toBe(1)
		jest.advanceTimersByTime(31_000)
		expect(jest.getTimerCount()).toBe(0)
	})
})

// needs V8's garbage collector
const describeOnNode = process.versions.bun === undefined ? describe : describe.skip

describeOnNode('makeCacheableSignalKeyStore', () => {
	it('lets go of the keys once nobody uses the store any more', async () => {
		setFlagsFromString('--expose-gc')
		const gc = runInNewContext('gc') as () => void
		const readThroughNewStore = async () => {
			const session = randomBytes(1_000)
			const keys = makeCacheableSignalKeyStore({
				get: async () => ({ 'someone.0': session }) as never,
				set: async () => {}
			})
			await keys.get('session', ['someone.0'])
			return new WeakRef(session)
		}

		const sessions = await Promise.all(Array.from({ length: 5 }, readThroughNewStore))
		for (let i = 0; i < 20 && sessions.some(session => session.deref()); i++) {
			await new Promise(resolve => setTimeout(resolve, 10))
			gc()
		}

		expect(sessions.filter(session => session.deref())).toHaveLength(0)
	})
})
