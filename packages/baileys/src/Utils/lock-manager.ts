import { LiveMap } from './live-map'
import { makeMultiKeyMutex } from './make-mutex'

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
	 *
	 * With two records or more that are all free, `work` starts before this returns. With one record, one that is taken,
	 * or `later`, it starts afterwards.
	 */
	withLocks<T>(refs: readonly LockRef[], work: () => Promise<T> | T, options?: { later?: boolean }): Promise<T>
	/**
	 * For diagnostics / tests: true if any work is currently holding a lock on
	 * the given ref. Not for production decision-making — it races with the lock
	 * acquisition path itself.
	 */
	isLocked(ref: LockRef): boolean
	/**
	 * True if nobody holds or waits for the lock. It is only true until the next `await`: what has to happen while the
	 * record is free must happen before that. Without this method, always take the lock.
	 */
	isFree?(ref: LockRef): boolean
}

/**
 * Build a {@link LockManager} on top of the existing {@link makeMultiKeyMutex}
 * primitive, which cleans up after the final waiter leaves. This module is the canonical
 * lock-acquisition surface for the auth/transaction layer — no other module
 * should instantiate per-key mutexes or `PQueue` maps directly.
 */
export const makeLockManager = (): LockManager => {
	const km = makeMultiKeyMutex()

	// Track in-flight keys for `isLocked` (a thin counter, not load-bearing).
	const heldCounts = new LiveMap<string, number>()
	const noteHeld = (key: string) => heldCounts.set(key, (heldCounts.get(key) ?? 0) + 1)
	const noteReleased = (key: string) => {
		const next = (heldCounts.get(key) ?? 1) - 1
		if (next <= 0) heldCounts.delete(key)
		else heldCounts.set(key, next)
	}

	const withSingleLock = <T>(key: string, work: () => Promise<T> | T): Promise<T> => {
		return km.mutex(key, async () => {
			noteHeld(key)
			try {
				return await work()
			} finally {
				noteReleased(key)
			}
		})
	}

	return {
		withLock: (ref, work) => withSingleLock(refKey(ref), work),
		withLocks<T>(refs: readonly LockRef[], work: () => Promise<T> | T, { later = false } = {}): Promise<T> {
			if (refs.length === 0) return Promise.resolve().then(work)
			if (refs.length === 1) return withSingleLock(refKey(refs[0]!), work)

			// One lock inside the other takes several promises for each. When nobody holds or waits for any of them,
			// taking all at once has the same result — and needs neither deduplication nor sorting because all keys
			// are claimed atomically in one synchronous tick.
			if (!later && refs.length > 1) {
				const rawKeys = new Array<string>(refs.length)
				let allFree = true
				let distinct = false
				for (let i = 0; i < refs.length; i++) {
					const key = refKey(refs[i]!)
					rawKeys[i] = key
					if (key !== rawKeys[0]) distinct = true
					if (!km.isFree(key)) {
						allFree = false
						break
					}
				}

				if (allFree) {
					if (!distinct) return withSingleLock(rawKeys[0]!, work)
					return km.withFreeKeys(rawKeys, async () => {
						rawKeys.forEach(noteHeld)
						try {
							return await work()
						} finally {
							rawKeys.forEach(noteReleased)
						}
					})
				}
			}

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
		},
		isLocked(ref: LockRef): boolean {
			return heldCounts.has(refKey(ref))
		},
		isFree: ref => km.isFree(refKey(ref))
	}
}
