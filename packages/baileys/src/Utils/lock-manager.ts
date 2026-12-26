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
	 * For diagnostics / tests: true if any work is holding or waiting for the lock on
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

	return {
		withLock: (ref, work) => km.mutex(refKey(ref), work),
		withLocks<T>(refs: readonly LockRef[], work: () => Promise<T> | T, { later = false } = {}): Promise<T> {
			if (refs.length === 0) return Promise.resolve().then(work)

			// De-duplicate and sort to enforce a global acquisition order across
			// all callers — this is what prevents `withLocks([a, b])` from
			// deadlocking against `withLocks([b, a])`.
			const keys = [...new Set(refs.map(refKey))].sort()

			// One lock inside the other takes several promises for each. When nobody holds or waits for any of them,
			// taking all at once has the same result.
			if (!later && keys.length > 1 && keys.every(km.isFree)) {
				return km.withFreeKeys(keys, work)
			}

			// Acquire by recursive nesting — each level holds its own lock for the
			// duration of the inner acquisitions and the final `work()` call. This
			// is the natural shape over `runExclusive`-style mutexes.
			const acquire = (i: number): Promise<T> => {
				const key = keys[i]!
				return km.mutex(key, i === keys.length - 1 ? work : () => acquire(i + 1))
			}

			return acquire(0)
		},
		isLocked: ref => !km.isFree(refKey(ref)),
		isFree: ref => km.isFree(refKey(ref))
	}
}
