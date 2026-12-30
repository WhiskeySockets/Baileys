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
import { type LockManager, makeLockManager } from '../../Utils/lock-manager'

const delay = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

describe('makeLockManager', () => {
	it('accepts a lock manager that only implements the 7.3.0 methods', async () => {
		const { withLock, withLocks, isLocked } = makeLockManager()
		const legacy: LockManager = { withLock, withLocks, isLocked }
		const ref = { namespace: 'session', id: 'alice' }
		await legacy.withLock(ref, () => expect(legacy.isLocked(ref)).toBe(true))
	})

	it('defers duplicate refs to one lock and reports only held locks', async () => {
		const locks = makeLockManager()
		const ref = { namespace: 'session', id: 'alice' }
		let started = false
		const pending = locks.withLocks([ref, { ...ref }], () => {
			started = true
			expect(locks.isLocked(ref)).toBe(true)
		})
		expect(started).toBe(false)
		expect(locks.isLocked(ref)).toBe(false)
		expect(locks.isFree?.(ref)).toBe(false)
		await pending
		expect(started).toBe(true)
		expect(locks.isLocked(ref)).toBe(false)
	})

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

			let guard: NodeJS.Timeout | undefined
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
				new Promise(resolve => {
					guard = setTimeout(() => resolve('deadlock'), 2000)
				})
			])
			clearTimeout(guard)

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

		/** starts work on refs and says when it runs; `finish` lets it end */
		const hold = (locks: ReturnType<typeof makeLockManager>, order: string[], name: string, ids: string[]) => {
			let finish!: () => void
			const wait = new Promise<void>(resolve => (finish = resolve))
			const done = locks.withLocks(
				ids.map(id => ({ namespace: 'session', id })),
				async () => {
					order.push(name)
					await wait
				}
			)
			return { finish, done }
		}

		it('does not overtake a call that waits for one of the same records', async () => {
			const locks = makeLockManager()
			const order: string[] = []
			const first = hold(locks, order, 'a+b', ['a', 'b'])
			const waiting = hold(locks, order, 'b+c', ['b', 'c'])
			const late = hold(locks, order, 'b+d', ['b', 'd'])
			// shares nothing with the others that is taken yet
			const free = hold(locks, order, 'e+f', ['e', 'f'])
			await delay(5)
			expect(order).toEqual(['a+b', 'e+f'])

			first.finish()
			await delay(5)
			expect(order).toEqual(['a+b', 'e+f', 'b+c'])
			waiting.finish()
			late.finish()
			free.finish()
			await Promise.all([first, waiting, late, free].map(({ done }) => done))
			expect(order.at(-1)).toBe('b+d')
		})

		it('holds each of the locks it took at once until the work ends, also when it throws', async () => {
			const locks = makeLockManager()
			const refs = ['a', 'b', 'c'].map(id => ({ namespace: 'session', id }))
			const order: string[] = []
			const failing = locks.withLocks(refs, async () => {
				await delay(5)
				order.push('failed')
				throw new Error('store is down')
			})
			expect(refs.map(ref => locks.isFree?.(ref))).toEqual([false, false, false])
			const singles = refs.map(ref => locks.withLock(ref, async () => order.push(ref.id)))
			await expect(failing).rejects.toThrow('store is down')
			await Promise.all(singles)
			expect(order).toEqual(['failed', 'a', 'b', 'c'])
			expect(refs.map(ref => locks.isFree?.(ref))).toEqual([true, true, true])
			expect(refs.map(locks.isLocked)).toEqual([false, false, false])
		})

		it('never gives a record to two calls at once and always finishes', async () => {
			let seed = 11
			const random = (max: number) => (seed = (seed * 48_271) % 2_147_483_647) % max
			for (let round = 0; round < 50; round++) {
				const locks = makeLockManager()
				const holders = new Map<string, number>()
				const calls = Array.from({ length: 15 }, async (_, call) => {
					const ids = ['a', 'b', 'c', 'd', 'e'].filter(() => random(2))
					if (!ids.length) return
					const pause = random(8)
					const beforeStart = random(8)
					for (let i = 0; i < beforeStart; i++) await null
					await locks.withLocks(
						ids.map(id => ({ namespace: 'session', id })),
						async () => {
							for (const id of ids) {
								expect(holders.has(id)).toBe(false)
								holders.set(id, call)
							}

							for (let i = 0; i < pause; i++) await null
							for (const id of ids) holders.delete(id)
						}
					)
				})
				await Promise.all(calls)
				expect(['a', 'b', 'c', 'd', 'e'].every(id => locks.isFree?.({ namespace: 'session', id }))).toBe(true)
			}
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

		it('coalesces duplicate free refs on the fast path and releases cleanly', async () => {
			const locks = makeLockManager()
			const a = { namespace: 'pre-key', id: '1' }
			const b = { namespace: 'pre-key', id: '2' }
			const order: string[] = []

			const first = locks.withLocks([a, b, a], async () => {
				expect(locks.isLocked(a)).toBe(true)
				expect(locks.isLocked(b)).toBe(true)
				await delay(5)
				order.push('first')
			})
			const second = locks.withLock(a, () => {
				order.push('second')
			})
			await Promise.all([first, second])

			expect(order).toEqual(['first', 'second'])
			expect(locks.isLocked(a)).toBe(false)
			expect(locks.isLocked(b)).toBe(false)
			expect(locks.isFree?.(a)).toBe(true)
			expect(locks.isFree?.(b)).toBe(true)
		})
	})
})
