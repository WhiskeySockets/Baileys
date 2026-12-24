import { Boom } from '@hapi/boom'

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

const refKey = (r: LockRef): string => lockKey(r.namespace, r.id)

/** Who holds or waits for locks. Work that runs inside other work names it as its parent. */
export type LockOwner = {
	parent?: LockOwner
}

/** Work asked for a lock that is only released after that same work has ended, so it would have waited forever. */
export class LockDeadlockError extends Boom {
	constructor(key: string) {
		super('Transactions wait for each other: they take the same locks in a different order', {
			statusCode: 409,
			data: { lock: key.replace('\0', ':') }
		})
	}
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
	/**
	 * Run `work` while holding pre-encoded `namespace\0id` keys. Rejects with a {@link LockDeadlockError}, before `work`
	 * starts, when waiting for them would never end.
	 */
	withLockKeys<T>(keys: readonly string[], work: () => Promise<T> | T, owner?: LockOwner): Promise<T>
	/** Number of currently active lock keys (for diagnostics and leak tests). */
	activeLockCount(): number
}

type KeyQueue = {
	owner: LockOwner
	items: Array<{ owner: LockOwner; start: () => void }>
	head: number
}

/** For work that takes all its locks at once and never waits while it holds them. */
const ANY_OWNER: LockOwner = {}

const isInside = (owner: LockOwner | undefined, outer: LockOwner) => {
	while (owner && owner !== outer) owner = owner.parent
	return !!owner
}

/**
 * Build a {@link LockManager}. Work that finds its locks free starts before the
 * call returns; the rest waits its turn, however long the queue is, because a
 * refused waiter would be a lost message. This module is the canonical
 * lock-acquisition surface for the auth/transaction layer — no other module
 * should instantiate per-key mutexes or `PQueue` maps directly.
 */
export const makeLockManager = (): LockManager => {
	// Active lock keys: the owner alone = held with 0 waiters, `KeyQueue` = held with queued waiters.
	const keys = new Map<string, KeyQueue | LockOwner>()
	/** What each waiting owner waits for. */
	const waits = new Map<LockOwner, string>()
	let nestedWaits = 0

	const isQueue = (held: KeyQueue | LockOwner): held is KeyQueue => 'items' in held

	const releaseKey = (key: string) => {
		const q = keys.get(key)
		if (!q || !isQueue(q)) {
			keys.delete(key)
			return
		}

		const next = q.items[q.head++]!
		q.items[q.head - 1] = undefined as unknown as KeyQueue['items'][number]
		q.owner = next.owner
		if (q.head === q.items.length) {
			keys.set(key, next.owner)
		} else if (q.head >= 64 && q.head * 2 >= q.items.length) {
			q.items = q.items.slice(q.head)
			q.head = 0
		}

		next.start()
	}

	/**
	 * Whether the holder of `key` can only end after `owner` has: it, or work inside it, waits for a lock that `owner` or
	 * work around it holds, directly or through others that wait. Every such circle is closed by the last one that
	 * starts to wait, so it is enough to look then.
	 */
	const neverFree = (key: string, owner: LockOwner) => {
		// Work that isn't inside other work takes its locks in one order, so a circle needs one that is.
		if (!owner.parent && !nestedWaits) return false

		const seen = new Set([key])
		for (const wanted of seen) {
			const held = keys.get(wanted)
			if (!held) continue

			const holder = isQueue(held) ? held.owner : held
			if (isInside(owner, holder)) return true
			for (const [waiting, waitsFor] of waits) {
				if (isInside(waiting, holder)) seen.add(waitsFor)
			}
		}

		return false
	}

	/** Starts `work` before it returns; `held` must be locked already. */
	const runHeld = async <T>(held: readonly string[], work: () => Promise<T> | T): Promise<T> => {
		try {
			return await work()
		} finally {
			for (const key of held) releaseKey(key)
		}
	}

	const runWhenFree = async <T>(
		sortedKeys: readonly string[],
		work: () => Promise<T> | T,
		owner: LockOwner
	): Promise<T> => {
		for (const [i, key] of sortedKeys.entries()) {
			const held = keys.get(key)
			if (!held) {
				keys.set(key, owner)
				continue
			}

			if (neverFree(key, owner)) {
				for (const taken of sortedKeys.slice(0, i)) releaseKey(taken)
				throw new LockDeadlockError(key)
			}

			waits.set(owner, key)
			if (owner.parent) nestedWaits++
			// the lock is handed over without being freed, so nobody can get in between
			await new Promise<void>(resolve => {
				const start = () => {
					waits.delete(owner)
					if (owner.parent) nestedWaits--
					resolve()
				}

				if (isQueue(held)) {
					held.items.push({ owner, start })
				} else {
					keys.set(key, { owner: held, items: [{ owner, start }], head: 0 })
				}
			})
		}

		return runHeld(sortedKeys, work)
	}

	const withLockKeys = <T>(wanted: readonly string[], work: () => Promise<T> | T, owner?: LockOwner): Promise<T> => {
		const unique = wanted.length > 1 ? [...new Set(wanted)] : wanted
		if (unique.some(key => keys.has(key))) {
			// Every caller that waits takes its locks in the same order, which is what prevents
			// `withLocks([a, b])` from deadlocking against `withLocks([b, a])`.
			return runWhenFree([...unique].sort(), work, owner ?? {})
		}

		// All free: taking them together needs no order, as nothing is held while waiting.
		for (const key of unique) keys.set(key, owner ?? ANY_OWNER)
		return runHeld(unique, work)
	}

	return {
		withLock: (ref, work) => withLockKeys([refKey(ref)], work),
		withLocks: (refs, work) => withLockKeys(refs.map(refKey), work),
		isLocked: ref => keys.has(refKey(ref)),
		withLockKeys,
		activeLockCount: () => keys.size
	}
}
