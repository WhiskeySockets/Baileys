/**
 * One unit of locking — a (namespace, id) pair. The `namespace` is usually a
 * {@link SignalDataType} when locking a real record, but the lock manager also
 * accepts internal-use namespaces (e.g. `'__legacy__'` for backwards
 * compatibility with the string-keyed `transaction(work, key)` API). Internal
 * namespaces are deliberately prefixed to avoid collision with `SignalDataType`
 * values.
 */
export type LockRef = {
	namespace: string
	id: string
}

export const lockKey = (namespace: string, id: string): string => `${namespace}\0${id}`

const refKey = (r: LockRef): string => `${r.namespace}\0${r.id}`

const isThenable = <T>(value: Promise<T> | T): value is Promise<T> =>
	value !== null &&
	(typeof value === 'object' || typeof value === 'function') &&
	typeof (value as PromiseLike<T>).then === 'function'

const dedupeSmall = (keys: readonly string[]): string[] => {
	const out: string[] = []
	for (let i = 0; i < keys.length; i++) {
		const k = keys[i]!
		if (!out.includes(k)) out.push(k)
	}

	return out
}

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
	 * For diagnostics / tests: true if any work is currently holding a lock on
	 * the given ref. Not for production decision-making — it races with the lock
	 * acquisition path itself.
	 */
	isLocked(ref: LockRef): boolean
	/** Run `work` while holding a pre-encoded `namespace\0id` key. */
	withLockKey<T>(key: string, work: () => Promise<T> | T): Promise<T>
	/** Run `work` while holding pre-encoded `namespace\0id` keys. */
	withLockKeys<T>(keys: readonly string[], work: () => Promise<T> | T): Promise<T>
	/** Run `work` while holding pre-encoded, already-deduplicated `namespace\0id` keys. */
	withUniqueLockKeys<T>(keys: readonly string[], work: () => Promise<T> | T): Promise<T>
	/** True if a pre-encoded `namespace\0id` key is currently held. */
	isLockedKey(key: string): boolean
	/** Number of currently active lock keys (for diagnostics and leak tests). */
	activeLockCount(): number
}

type KeyQueue = {
	items: Array<() => void>
	head: number
}

/**
 * Build a {@link LockManager}. Work that finds its locks free starts before the
 * call returns; the rest waits its turn, however long the queue is, because a
 * refused waiter would be a lost message. This module is the canonical
 * lock-acquisition surface for the auth/transaction layer — no other module
 * should instantiate per-key mutexes or `PQueue` maps directly.
 */
export const makeLockManager = (): LockManager => {
	// Active lock keys: `null` = held with 0 waiters, `KeyQueue` = held with queued waiters.
	const keys = new Map<string, KeyQueue | null>()

	const releaseKey = (key: string) => {
		const q = keys.get(key)
		if (q === null || q === undefined) {
			keys.delete(key)
			return
		}

		const next = q.items[q.head++]!
		q.items[q.head - 1] = undefined as unknown as () => void
		if (q.head === q.items.length) {
			keys.set(key, null)
		} else if (q.head >= 64 && q.head * 2 >= q.items.length) {
			q.items = q.items.slice(q.head)
			q.head = 0
		}

		next()
	}

	const releaseKeys = (held: readonly string[]) => {
		for (let i = held.length - 1; i >= 0; i--) {
			releaseKey(held[i]!)
		}
	}

	const finishSingle = async <T>(key: string, promise: Promise<T>): Promise<T> => {
		try {
			return await promise
		} finally {
			releaseKey(key)
		}
	}

	const finishMany = async <T>(held: readonly string[], promise: Promise<T>): Promise<T> => {
		try {
			return await promise
		} finally {
			releaseKeys(held)
		}
	}

	const runSingleContended = async <T>(key: string, turn: Promise<void>, work: () => Promise<T> | T): Promise<T> => {
		try {
			await turn
			return await work()
		} finally {
			releaseKey(key)
		}
	}

	const runMultiContended = async <T>(sortedKeys: readonly string[], work: () => Promise<T> | T): Promise<T> => {
		const acquired: string[] = []
		try {
			for (let i = 0; i < sortedKeys.length; i++) {
				const k = sortedKeys[i]!
				const existing = keys.get(k)
				if (existing === undefined) {
					keys.set(k, null)
				} else {
					await new Promise<void>(resolve => {
						if (existing === null) {
							keys.set(k, { items: [resolve], head: 0 })
						} else {
							existing.items.push(resolve)
						}
					})
				}

				acquired.push(k)
			}

			return await work()
		} finally {
			releaseKeys(acquired)
		}
	}

	const withLockKey = <T>(key: string, work: () => Promise<T> | T): Promise<T> => {
		const existing = keys.get(key)
		if (existing === undefined) {
			keys.set(key, null)
			let result: Promise<T> | T
			try {
				result = work()
			} catch (err) {
				releaseKey(key)
				return Promise.reject(err)
			}

			if (isThenable(result)) {
				return finishSingle(key, result)
			}

			releaseKey(key)
			return Promise.resolve(result)
		}

		const turn = new Promise<void>(resolve => {
			if (existing === null) {
				keys.set(key, { items: [resolve], head: 0 })
			} else {
				existing.items.push(resolve)
			}
		})

		return runSingleContended(key, turn, work)
	}

	const withLockKeys = <T>(rawKeys: readonly string[], work: () => Promise<T> | T): Promise<T> => {
		const len = rawKeys.length
		if (len === 0) {
			let result: Promise<T> | T
			try {
				result = work()
			} catch (err) {
				return Promise.reject(err)
			}

			return isThenable(result) ? result : Promise.resolve(result)
		}

		if (len === 1) {
			return withLockKey(rawKeys[0]!, work)
		}

		// Fast path: if every key is currently uncontended, acquire all atomically
		// in one synchronous pass (no sort, no per-key promise chain).
		let allFree = true
		let uniqueKeys: string[]
		if (len <= 8) {
			uniqueKeys = []
			for (let i = 0; i < len; i++) {
				const k = rawKeys[i]!
				if (keys.has(k)) {
					allFree = false
					break
				}

				if (!uniqueKeys.includes(k)) {
					uniqueKeys.push(k)
				}
			}
		} else {
			const seen = new Set<string>()
			uniqueKeys = []
			for (let i = 0; i < len; i++) {
				const k = rawKeys[i]!
				if (keys.has(k)) {
					allFree = false
					break
				}

				if (!seen.has(k)) {
					seen.add(k)
					uniqueKeys.push(k)
				}
			}
		}

		if (allFree) {
			if (uniqueKeys.length === 1) {
				return withLockKey(uniqueKeys[0]!, work)
			}

			for (let i = 0; i < uniqueKeys.length; i++) {
				keys.set(uniqueKeys[i]!, null)
			}

			let result: Promise<T> | T
			try {
				result = work()
			} catch (err) {
				releaseKeys(uniqueKeys)
				return Promise.reject(err)
			}

			if (isThenable(result)) {
				return finishMany(uniqueKeys, result)
			}

			releaseKeys(uniqueKeys)
			return Promise.resolve(result)
		}

		// Contended path: deduplicate and sort to enforce global lock acquisition
		// order so overlapping callers never deadlock against each other.
		const sorted = (len <= 8 ? dedupeSmall(rawKeys) : [...new Set(rawKeys)]).sort()
		if (sorted.length === 1) {
			return withLockKey(sorted[0]!, work)
		}

		return runMultiContended(sorted, work)
	}

	const withUniqueLockKeys = <T>(uniqueKeys: readonly string[], work: () => Promise<T> | T): Promise<T> => {
		const len = uniqueKeys.length
		if (len === 0) {
			let result: Promise<T> | T
			try {
				result = work()
			} catch (err) {
				return Promise.reject(err)
			}

			return isThenable(result) ? result : Promise.resolve(result)
		}

		if (len === 1) {
			return withLockKey(uniqueKeys[0]!, work)
		}

		let allFree = true
		for (let i = 0; i < len; i++) {
			if (keys.has(uniqueKeys[i]!)) {
				allFree = false
				break
			}
		}

		if (allFree) {
			for (let i = 0; i < len; i++) {
				keys.set(uniqueKeys[i]!, null)
			}

			let result: Promise<T> | T
			try {
				result = work()
			} catch (err) {
				releaseKeys(uniqueKeys)
				return Promise.reject(err)
			}

			if (isThenable(result)) {
				return finishMany(uniqueKeys, result)
			}

			releaseKeys(uniqueKeys)
			return Promise.resolve(result)
		}

		return runMultiContended([...uniqueKeys].sort(), work)
	}

	return {
		withLock: (ref, work) => withLockKey(refKey(ref), work),
		withLocks<T>(refs: readonly LockRef[], work: () => Promise<T> | T): Promise<T> {
			const len = refs.length
			if (len === 0) {
				return withLockKeys([], work)
			}

			if (len === 1) {
				return withLockKey(refKey(refs[0]!), work)
			}

			const encoded = new Array<string>(len)
			for (let i = 0; i < len; i++) {
				encoded[i] = refKey(refs[i]!)
			}

			return withLockKeys(encoded, work)
		},
		isLocked: ref => keys.has(refKey(ref)),
		withLockKey,
		withLockKeys,
		withUniqueLockKeys,
		isLockedKey: key => keys.has(key),
		activeLockCount: () => keys.size
	}
}
