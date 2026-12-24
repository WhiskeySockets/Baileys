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
import { makeLockManager } from '../../Utils/lock-manager'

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

		it('locks and releases 10,000 distinct keys with zero retained entries', async () => {
			const locks = makeLockManager()

			for (let i = 0; i < 10_000; i++) {
				await locks.withLocks(
					[
						{ namespace: 'session', id: `peer-${i}` },
						{ namespace: 'identity-key', id: `peer-${i}` }
					],
					() => i
				)
			}

			expect(locks.activeLockCount()).toBe(0)
			expect(locks.isLocked({ namespace: 'session', id: 'peer-0' })).toBe(false)
			expect(locks.isLocked({ namespace: 'session', id: 'peer-9999' })).toBe(false)
		})

		it('runs every waiter of a busy record in order, and frees the record after the last', async () => {
			const locks = makeLockManager()
			const ref = { namespace: 'session', id: 'busy' }
			const other = { namespace: 'session', id: 'other' }
			let open!: () => void
			const first = locks.withLock(ref, () => new Promise<void>(resolve => (open = resolve)))
			const done: number[] = []
			const waiters = Array.from({ length: 5_000 }, (_, i) =>
				i % 2 ? locks.withLock(ref, () => void done.push(i)) : locks.withLocks([other, ref], () => void done.push(i))
			)
			open()
			await Promise.all([first, ...waiters])
			expect(done).toHaveLength(5_000)
			expect(done.filter(i => i % 2)).toEqual(done.filter(i => i % 2).sort((a, b) => a - b))
			expect(locks.activeLockCount()).toBe(0)
		})

		it('rejects the work that closes a circle of waiting work, through others too', async () => {
			const locks = makeLockManager()
			const tick = () => new Promise(resolve => setImmediate(resolve))
			const hold = (first: string, second: string, done: () => void) => {
				const owner = {}
				return locks.withLockKeys(
					[first],
					async () => {
						await tick()
						await locks.withLockKeys([second], done, { parent: owner })
					},
					owner
				)
			}

			const done: string[] = []
			const results = await Promise.allSettled([
				hold('a', 'b', () => void done.push('a')),
				hold('b', 'c', () => void done.push('b')),
				hold('c', 'a', () => void done.push('c'))
			])
			expect(results.map(({ status }) => status)).toEqual(['fulfilled', 'fulfilled', 'rejected'])
			expect(results[2]).toMatchObject({ reason: { output: { statusCode: 409 } } })
			expect(done).toEqual(['b', 'a'])
			expect(locks.activeLockCount()).toBe(0)
		})

		it('does not mistake a long queue for a circle', async () => {
			const locks = makeLockManager()
			const owner = {}
			let count = 0
			await locks.withLockKeys(
				['outer'],
				() =>
					Promise.all(
						Array.from({ length: 200 }, (_, i) =>
							locks.withLockKeys(i % 2 ? ['a', 'b'] : ['b', 'a'], () => void count++, { parent: owner })
						)
					),
				owner
			)
			expect(count).toBe(200)
			expect(locks.activeLockCount()).toBe(0)
		})
	})
})
