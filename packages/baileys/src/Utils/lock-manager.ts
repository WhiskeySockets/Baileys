import { makeKeyedMutex } from './make-mutex'

/**
 * One unit of locking — a (namespace, id) pair. The `namespace` is usually a
 * {@link SignalDataType} when locking a real record, but the lock manager also
 * accepts internal-use namespaces (e.g. `'__type__'` for per-type batched
 * writes, `'__legacy__'` for backwards compatibility with the string-keyed
 * `transaction(work, key)` API). Internal namespaces are deliberately prefixed
 * to avoid collision with `SignalDataType` values.
 */
export type LockRef = {
	namespace: string
	id: string
}

const refKey = (r: LockRef): string => `${r.namespace}\0${r.id}`

export type LockManager = {
	/** Run `work` while holding the lock on a single ref. */
	withLock<T>(ref: LockRef, work: () => Promise<T> | T): Promise<T>
	/**
	 * Run `work` while holding locks on every ref in `refs`. Locks are acquired
	 * in a deterministic order (sorted by `namespace\0id`) so two callers asking
	 * for an overlapping set never deadlock against each other. Duplicate refs
	 * are coalesced — passing the same ref twice acquires the lock once.
	 */
	withLocks<T>(refs: readonly LockRef[], work: () => Promise<T> | T): Promise<T>
	/**
	 * Run `work` while holding the locks on `refs` and `shared`, for locks that others take in either order. It never
	 * waits for one group while it holds the other: when `shared` is busy it lets go of `refs` and starts again later.
	 */
	withSharedLocks<T>(refs: readonly LockRef[], shared: readonly LockRef[], work: () => Promise<T> | T): Promise<T>
	/**
	 * For diagnostics / tests: true if any work is currently holding a lock on
	 * the given ref. Not for production decision-making — it races with the lock
	 * acquisition path itself.
	 */
	isLocked(ref: LockRef): boolean
}

/**
 * Build a {@link LockManager} on top of the existing {@link makeKeyedMutex}
 * primitive, which cleans up after the final waiter leaves. This module is the canonical
 * lock-acquisition surface for the auth/transaction layer — no other module
 * should instantiate per-key mutexes or `PQueue` maps directly.
 */
export const makeLockManager = (): LockManager => {
	const km = makeKeyedMutex()

	// Track in-flight keys for `isLocked` (a thin counter, not load-bearing).
	const heldCounts = new Map<string, number>()
	const noteHeld = (key: string) => heldCounts.set(key, (heldCounts.get(key) ?? 0) + 1)
	const noteReleased = (key: string) => {
		const next = (heldCounts.get(key) ?? 1) - 1
		if (next <= 0) heldCounts.delete(key)
		else heldCounts.set(key, next)
	}

	// How many hold a key or wait to work with it, from the moment they ask. A key that isn't here is free.
	const wanted = new Map<string, number>()

	const withSingleLock = <T>(key: string, work: () => Promise<T> | T): Promise<T> => {
		wanted.set(key, (wanted.get(key) ?? 0) + 1)
		return km.mutex(key, async () => {
			noteHeld(key)
			try {
				return await work()
			} finally {
				noteReleased(key)
				const left = wanted.get(key)! - 1
				if (left) wanted.set(key, left)
				else wanted.delete(key)
			}
		})
	}

	const withLocks = <T>(refs: readonly LockRef[], work: () => Promise<T> | T): Promise<T> => {
		if (refs.length === 0) return Promise.resolve().then(work)

		// De-duplicate and sort to enforce a global acquisition order across
		// all callers — this is what prevents `withLocks([a, b])` from
		// deadlocking against `withLocks([b, a])`.
		const keys = [...new Set(refs.map(refKey))].sort()

		// Acquire by recursive nesting — each level holds its own lock for the
		// duration of the inner acquisitions and the final `work()` call. This
		// is the natural shape over `runExclusive`-style mutexes.
		const acquire = (i: number): Promise<T> => {
			const key = keys[i]!
			return withSingleLock(key, i === keys.length - 1 ? work : () => acquire(i + 1))
		}

		return acquire(0)
	}

	/** Runs `work` with the locks if all of them are free now. Otherwise gives undefined and takes none. */
	const tryWithLocks = <T>(refs: readonly LockRef[], work: () => Promise<T> | T): Promise<T> | undefined => {
		const keys = [...new Set(refs.map(refKey))]
		if (keys.some(key => wanted.has(key))) return

		// all are requested before anything is awaited, so nobody gets in between
		let release!: () => void
		const done = new Promise<void>(resolve => {
			release = resolve
		})
		const held = keys.map(
			key =>
				new Promise<void>(resolve => {
					void withSingleLock(key, () => {
						resolve()
						return done
					})
				})
		)
		return Promise.all(held).then(work).finally(release)
	}

	return {
		withLock: (ref, work) => withSingleLock(refKey(ref), work),
		withLocks,
		async withSharedLocks<T>(
			refs: readonly LockRef[],
			shared: readonly LockRef[],
			work: () => Promise<T> | T
		): Promise<T> {
			for (;;) {
				const outcome = await withLocks(refs, async () => {
					const running = tryWithLocks(shared, work)
					return running && { result: await running }
				})
				if (outcome) return outcome.result
				// Not counted in `wanted`: two callers that only wait must not look busy to each other, or both could start
				// again for ever. This way someone else gets work done each time.
				for (const ref of shared) await km.mutex(refKey(ref), () => {})
			}
		},
		isLocked(ref: LockRef): boolean {
			return heldCounts.has(refKey(ref))
		}
	}
}
