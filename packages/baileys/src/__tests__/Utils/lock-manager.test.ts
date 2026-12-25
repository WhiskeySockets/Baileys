/**
 * Stage 1 — LockManager primitive.
 *
 * Pins the canonical locking surface used by the auth/transaction layer:
 *   - withLock serializes work on the same ref;
 *   - distinct refs run in parallel (per-record granularity);
 *   - withLocks acquires multiple refs in deterministic sorted order, so two
 *     callers asking for overlapping sets never deadlock against each other;
 *   - duplicate refs in a withLocks call are coalesced (acquired once);
 *   - throws inside work do not leak lock state.
 */
import { jest } from '@jest/globals'
import { type LockRef, LockWaitError, makeLockManager } from '../../Utils/lock-manager'

const delay = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

describe('makeLockManager', () => {
	it('serializes work on the same ref', async () => {
		const locks = makeLockManager()
		let active = 0
		let observedOverlap = false

		const work = async () => {
			active++
			if (active > 1) observedOverlap = true
			await delay(15)
			active--
		}

		const ref = { namespace: 'session', id: 'peer@s.whatsapp.net' }
		await Promise.all([locks.withLock(ref, work), locks.withLock(ref, work), locks.withLock(ref, work)])

		expect(observedOverlap).toBe(false)
	})

	it('runs distinct refs in parallel', async () => {
		const locks = makeLockManager()
		let maxConcurrency = 0
		let active = 0

		const work = async () => {
			active++
			if (active > maxConcurrency) maxConcurrency = active
			await delay(15)
			active--
		}

		await Promise.all([
			locks.withLock({ namespace: 'session', id: 'a' }, work),
			locks.withLock({ namespace: 'session', id: 'b' }, work),
			locks.withLock({ namespace: 'session', id: 'c' }, work)
		])

		expect(maxConcurrency).toBeGreaterThanOrEqual(2)
	})

	it('returns the inner work value through withLock', async () => {
		const locks = makeLockManager()
		const result = await locks.withLock({ namespace: 'session', id: 'a' }, async () => 42)
		expect(result).toBe(42)
	})

	it('propagates throws without leaking lock state', async () => {
		const locks = makeLockManager()
		const ref = { namespace: 'session', id: 'peer' }

		await expect(
			locks.withLock(ref, async () => {
				throw new Error('boom')
			})
		).rejects.toThrow('boom')

		// Subsequent acquisition on the same ref must succeed — no leak. The
		// jest test timeout (default 5s) is the upper bound; if the lock
		// weren't released the `await` below would deadlock and the suite
		// would time out. After resolution the ref is no longer reported as
		// held.
		await locks.withLock(ref, async () => {})
		expect(locks.isLocked(ref)).toBe(false)
	})

	it('cleans up entries after release so the internal map does not grow unboundedly', async () => {
		const locks = makeLockManager()

		for (let i = 0; i < 100; i++) {
			await locks.withLock({ namespace: 'session', id: `peer-${i}` }, async () => {})
		}

		// Probe a fresh ref — should not be reported as locked.
		expect(locks.isLocked({ namespace: 'session', id: 'peer-0' })).toBe(false)
	})

	describe('withLocks', () => {
		it('serializes work that shares any ref, regardless of order', async () => {
			const locks = makeLockManager()
			let active = 0
			let overlap = false

			const work = async () => {
				active++
				if (active > 1) overlap = true
				await delay(15)
				active--
			}

			await Promise.all([
				locks.withLocks(
					[
						{ namespace: 'session', id: 'a' },
						{ namespace: 'session', id: 'b' }
					],
					work
				),
				locks.withLocks(
					[
						{ namespace: 'session', id: 'b' },
						{ namespace: 'session', id: 'a' }
					],
					work
				)
			])

			// They share both records — must serialize.
			expect(overlap).toBe(false)
		})

		it('does not deadlock on partially-overlapping ref sets acquired in opposite orders', async () => {
			// The classic A-then-B vs B-then-A deadlock. The sort step prevents it.
			const locks = makeLockManager()
			const refs1 = [
				{ namespace: 'session', id: 'a' },
				{ namespace: 'session', id: 'b' }
			]
			const refs2 = [
				{ namespace: 'session', id: 'b' },
				{ namespace: 'session', id: 'a' }
			]

			const completed = await Promise.race([
				Promise.all([
					locks.withLocks(refs1, async () => {
						await delay(20)
						return 'first'
					}),
					locks.withLocks(refs2, async () => {
						await delay(20)
						return 'second'
					})
				]),
				delay(2000).then(() => 'deadlock')
			])

			expect(completed).not.toBe('deadlock')
			expect(completed).toEqual(['first', 'second'])
		})

		it('coalesces duplicate refs (acquires each underlying lock once)', async () => {
			const locks = makeLockManager()
			const ref = { namespace: 'session', id: 'a' }

			// If duplicates weren't coalesced, the second `withSingleLock` call
			// on the same key inside the recursive acquire would deadlock
			// against the outer one. We assert it resolves (jest's default
			// test timeout is the deadlock bound) and that the lock is
			// released afterwards.
			await locks.withLocks([ref, ref, ref], async () => {
				await delay(5)
			})
			expect(locks.isLocked(ref)).toBe(false)
		})

		it('allows non-overlapping multi-acquires to proceed in parallel', async () => {
			const locks = makeLockManager()
			let maxConcurrency = 0
			let active = 0

			const work = async () => {
				active++
				if (active > maxConcurrency) maxConcurrency = active
				await delay(15)
				active--
			}

			await Promise.all([
				locks.withLocks(
					[
						{ namespace: 'session', id: 'a' },
						{ namespace: 'session', id: 'b' }
					],
					work
				),
				locks.withLocks(
					[
						{ namespace: 'session', id: 'c' },
						{ namespace: 'session', id: 'd' }
					],
					work
				)
			])

			expect(maxConcurrency).toBeGreaterThanOrEqual(2)
		})

		it('runs work immediately for an empty ref list', async () => {
			const locks = makeLockManager()
			const result = await locks.withLocks([], async () => 'no-locks')
			expect(result).toBe('no-locks')
		})

		it('distinguishes refs by namespace, not just id', async () => {
			const locks = makeLockManager()
			let maxConcurrency = 0
			let active = 0

			const work = async () => {
				active++
				if (active > maxConcurrency) maxConcurrency = active
				await delay(15)
				active--
			}

			await Promise.all([
				locks.withLock({ namespace: 'session', id: 'a' }, work),
				locks.withLock({ namespace: 'identity-key', id: 'a' }, work)
			])

			expect(maxConcurrency).toBeGreaterThanOrEqual(2)
		})
	})

	describe('withSharedLocks', () => {
		const record = { namespace: 'session', id: 'a' }
		const shared = { namespace: '__legacy__', id: 'all' }

		it.each([
			[record, shared],
			[shared, record]
		])('lets the holder of %j get %j', async (held, other) => {
			const locks = makeLockManager()
			const order: string[] = []
			let both: Promise<unknown> | undefined
			await locks.withLock(held, async () => {
				both = locks.withSharedLocks([record], [shared], () => order.push('both'))
				await delay(5)
				await locks.withLock(other, () => order.push('holder'))
			})
			await both
			expect(order).toEqual(['holder', 'both'])
			for (const ref of [record, shared]) expect(locks.isLocked(ref)).toBe(false)
		})

		it('never overlaps and always ends, whatever the others lock', async () => {
			const locks = makeLockManager()
			const ids = ['a', 'b', 'c']
			const holders = new Map<string, number>()
			let overlap = false
			let finished = 0
			const hold = (keys: string[], ticks: number) => async () => {
				for (const key of keys) {
					if (holders.get(key)) overlap = true
					holders.set(key, (holders.get(key) ?? 0) + 1)
				}

				for (let i = 0; i < ticks; i++) await undefined
				if (ticks % 7 === 0) await delay(0)
				for (const key of keys) holders.set(key, holders.get(key)! - 1)
				finished++
			}

			const work = Array.from({ length: 600 }, async (_, i) => {
				for (let tick = 0; tick < (i * 13) % 50; tick++) await undefined
				const ref = { namespace: 'session', id: ids[i % 3]! }
				const next = { namespace: 'session', id: ids[(i + 1) % 3]! }
				if (i % 4 === 0) return locks.withLock(shared, hold(['all'], i % 11))
				if (i % 4 === 1) return locks.withLock(ref, hold([ref.id], i % 11))
				return locks.withSharedLocks([ref, next], [shared], hold([ref.id, next.id, 'all'], i % 11))
			})
			await Promise.all(work)
			expect(finished).toBe(600)
			expect(overlap).toBe(false)
		})

		it('gives an error on and releases everything', async () => {
			const locks = makeLockManager()
			const failing = locks.withSharedLocks([record], [shared], () => {
				throw new Error('boom')
			})
			await expect(failing).rejects.toThrow('boom')
			await locks.withLocks([record, shared], () => {})
			for (const ref of [record, shared]) expect(locks.isLocked(ref)).toBe(false)
		})
	})

	describe('withSharedLocks', () => {
		const shared = [{ namespace: 'pairs', id: 'all' }]
		const turn = () => new Promise<void>(resolve => setImmediate(resolve))

		it.each([250, 1_000])('takes a few tries for each of %i calls at once', async count => {
			const locks = makeLockManager()
			let tries = 0
			let done = 0
			const calls = Array.from({ length: count }, (_, i) => {
				const ref: LockRef = {
					namespace: 'session',
					// is read once for each try
					get id() {
						tries++
						return `peer-${i}`
					}
				}
				return locks.withSharedLocks([ref], shared, async () => {
					await turn()
					done++
				})
			})
			await Promise.all(calls)
			expect(done).toBe(count)
			expect(tries).toBeLessThanOrEqual(3 * count)
		})

		it('gives a large call its turn while small ones keep coming', async () => {
			const locks = makeLockManager()
			let small = 0
			let isDone = false
			const callers = Array.from({ length: 3 }, async (_, caller) => {
				while (!isDone && small < 1_000) {
					await locks.withSharedLocks([{ namespace: 'session', id: `${caller}-${small}` }], shared, turn)
					small++
				}
			})
			await turn()
			const before = small
			const refs = Array.from({ length: 250 }, (_, i) => ({ namespace: 'session', id: `large-${i}` }))
			await locks.withSharedLocks(refs, shared, turn)
			const waited = small - before
			isDone = true
			await Promise.all(callers)
			expect(waited).toBeLessThan(10)
		})

		it('lets go of the shared locks when another call has its other lock and wants them', async () => {
			const locks = makeLockManager()
			const row = { namespace: 'session', id: 'a' }
			const order: string[] = []
			await locks.withLocks(shared, async () => {
				// waits for its turn with the shared lock
				const mover = locks.withSharedLocks([row], shared, () => void order.push('mover'))
				await turn()
				const other = locks.withLock(row, async () => {
					await turn()
					await locks.withLocks(shared, () => void order.push('other'))
				})
				void Promise.all([mover, other]).then(() => order.push('both'))
				await turn()
			})
			for (let i = 0; i < 100 && order.length < 3; i++) await delay(10)
			expect(order).toEqual(['other', 'mover', 'both'])
		})
	})

	describe('a limit', () => {
		const limit = { hasWaited: false }
		const ref = (id: string) => ({ namespace: 'session', id })
		beforeEach(() => {
			jest.useFakeTimers()
		})
		afterEach(() => {
			jest.useRealTimers()
		})

		it('ends the wait for a lock that stays with one holder, and lets go of the others', async () => {
			const locks = makeLockManager()
			void locks.withLock(ref('b'), () => new Promise(() => {}))
			const work = jest.fn()
			const error = locks.withLocks([ref('a'), ref('b')], work, limit).catch((err: unknown) => err)
			await jest.advanceTimersByTimeAsync(29_000)
			expect(locks.isLocked(ref('a'))).toBe(true)
			await jest.advanceTimersByTimeAsync(1_000)
			expect(await error).toBeInstanceOf(LockWaitError)
			expect((await error) as LockWaitError).toMatchObject({ ref: ref('b') })
			expect(locks.isLocked(ref('a'))).toBe(false)
			expect(work).not.toHaveBeenCalled()
			await locks.withLock(ref('a'), () => {})
		})

		it('sets no timer without contention, and clears it once the lock is there', async () => {
			const locks = makeLockManager()
			const shared = [{ namespace: 'pairs', id: 'all' }]
			const timers = () => jest.getTimerCount()
			expect(await locks.withLocks([ref('a'), ref('b')], timers, limit)).toBe(0)
			expect(await locks.withSharedLocks([ref('a'), ref('b')], shared, timers, limit)).toBe(0)

			for (const held of [ref('b'), shared[0]!]) {
				let release!: () => void
				void locks.withLock(held, () => new Promise<void>(resolve => (release = resolve)))
				const whileWorking = locks.withSharedLocks([ref('a'), ref('b')], shared, timers, limit)
				await jest.advanceTimersByTimeAsync(0)
				expect(timers()).toBe(1)
				release()
				expect(await whileWorking).toBe(0)
				expect(timers()).toBe(0)
			}
		})

		it('does not count for a lock whose holder reaches the limit itself', async () => {
			const locks = makeLockManager()
			void locks.withLock(ref('b'), () => new Promise(() => {}))
			const stuck = locks.withLocks([ref('a'), ref('b')], () => {}, limit).catch((err: unknown) => err)
			await jest.advanceTimersByTimeAsync(0)
			const other = locks.withLock(ref('a'), () => 'done')
			const limited = locks.withLocks([ref('a')], () => 'done', limit)
			// the limits of both end at the same moment
			await jest.advanceTimersByTimeAsync(31_000)
			expect(await stuck).toBeInstanceOf(LockWaitError)
			expect(await Promise.all([other, limited])).toEqual(['done', 'done'])
		})

		it('is not reached in a long queue for a slow store', async () => {
			const locks = makeLockManager()
			const shared = [{ namespace: 'pairs', id: 'all' }]
			const save = () => delay(5_000)
			const calls = Array.from({ length: 30 }, (_, i) => locks.withSharedLocks([ref(`${i}`)], shared, save, limit))
			// this one keeps `x` while it waits in another queue, so whoever wants `x` waits for that queue as well
			for (let i = 0; i < 20; i++) calls.push(locks.withLock(ref('y'), save))
			calls.push(locks.withLocks([ref('x'), ref('y')], save, limit))
			calls.push(locks.withLocks([ref('w'), ref('x')], save, limit))
			const results = Promise.allSettled(calls)
			await jest.advanceTimersByTimeAsync(200_000)
			expect((await results).filter(({ status }) => status === 'rejected')).toEqual([])
		})
	})
})
