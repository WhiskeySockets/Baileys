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

/** A lock counts as stuck when it stays with the same holder for this long, and somebody waits for it with a limit. */
const STUCK_AFTER_MS = 30_000

/** How long a call that has the shared locks waits for its others before it lets the next one go first. */
const TURN_MS = 50

/** Makes a call give up when a lock is stuck. Time in a queue that moves on doesn't count, however long it takes. */
export type WaitLimit = {
	/** The caller has waited for the full time once, so a lock that has been held for that long counts as stuck now. */
	hasWaited: boolean
}

/** A lock was stuck, so the call let go of all its locks. Its work has not started. */
export class LockWaitError extends Error {
	/** The record whose lock was stuck. */
	readonly ref: LockRef

	constructor(key: string) {
		super('a record stayed locked for too long')
		this.name = 'LockWaitError'
		const [namespace, id] = key.split('\0')
		this.ref = { namespace: namespace!, id: id! }
	}
}

/** One call that takes one or more locks. */
type Call = {
	/** The key that it is waiting for, or has given up on and is letting go of the others. */
	waitsFor?: string
	/** It stops waiting by itself when that takes too long, and lets go of what it holds. */
	givesUp?: boolean
	/** When it last got a lock. */
	since: number
}

/** Until when to wait for a key. */
type Deadline = (key: string, waitsSince: number) => number

export type LockManager = {
	/** Run `work` while holding the lock on a single ref. */
	withLock<T>(ref: LockRef, work: () => Promise<T> | T): Promise<T>
	/**
	 * Run `work` while holding locks on every ref in `refs`. Locks are acquired
	 * in a deterministic order (sorted by `namespace\0id`) so two callers asking
	 * for an overlapping set never deadlock against each other. Duplicate refs
	 * are coalesced — passing the same ref twice acquires the lock once.
	 *
	 * @throws LockWaitError when there is a limit and one of the locks is stuck
	 */
	withLocks<T>(refs: readonly LockRef[], work: () => Promise<T> | T, limit?: WaitLimit): Promise<T>
	/**
	 * Run `work` while holding the locks on `refs` and `shared`, for locks that others take in either order. It doesn't
	 * wait for `shared` while it holds `refs`, and only briefly the other way round. Then it lets go of all of them and
	 * starts again.
	 *
	 * @throws LockWaitError when there is a limit and one of the locks is stuck
	 */
	withSharedLocks<T>(
		refs: readonly LockRef[],
		shared: readonly LockRef[],
		work: () => Promise<T> | T,
		limit?: WaitLimit
	): Promise<T>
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

	/** Who holds a key. */
	const holders = new Map<string, Call>()

	// How many hold a key or wait to work with it, from the moment they ask. A key that isn't here is free.
	const wanted = new Map<string, number>()

	/**
	 * When whoever holds a key last got a lock, or whoever they are waiting for in turn. With a slow store and a long
	 * queue this goes on, and in a deadlock it stops.
	 */
	const lastChange = (key: string): number => {
		let latest = -Infinity
		const seen = new Set<string>()
		for (let next: string | undefined = key; next !== undefined && !seen.has(next); ) {
			seen.add(next)
			const holder = holders.get(next)
			// between two holders, or it will let go by itself
			if (!holder || (holder.givesUp && holder.waitsFor !== undefined)) return performance.now()
			latest = Math.max(latest, holder.since)
			next = holder.waitsFor
		}

		return latest
	}

	const whenStuck =
		({ hasWaited }: WaitLimit): Deadline =>
		(key, waitsSince) =>
			Math.max(hasWaited ? -Infinity : waitsSince, lastChange(key)) + STUCK_AFTER_MS

	const withSingleLock = <T>(
		key: string,
		work: () => Promise<T> | T,
		call: Call = { since: 0 },
		deadline?: Deadline
	): Promise<T> => {
		const isFree = !wanted.has(key)
		wanted.set(key, (wanted.get(key) ?? 0) + 1)
		call.waitsFor = key
		call.givesUp = !!deadline
		let gaveUp = false
		let timer: ReturnType<typeof setTimeout> | undefined
		const turn = km.mutex(key, async () => {
			clearTimeout(timer)
			try {
				if (gaveUp) return undefined as T
				call.waitsFor = undefined
				call.since = performance.now()
				holders.set(key, call)
				return await work()
			} finally {
				if (!gaveUp) holders.delete(key)
				const left = wanted.get(key)! - 1
				if (left) wanted.set(key, left)
				else wanted.delete(key)
			}
		})
		if (!deadline || isFree) return turn

		return new Promise<T>((resolve, reject) => {
			turn.then(resolve, reject)
			const waitsSince = performance.now()
			const check = () => {
				const ms = deadline(key, waitsSince) - performance.now()
				if (ms > 0) {
					timer = setTimeout(check, ms)
					return
				}

				gaveUp = true
				reject(new LockWaitError(key))
			}

			check()
		})
	}

	const withLocks = <T>(
		refs: readonly LockRef[],
		work: () => Promise<T> | T,
		call: Call = { since: 0 },
		deadline?: Deadline
	): Promise<T> => {
		if (refs.length === 0) return Promise.resolve().then(work)

		// De-duplicate and sort to enforce a global acquisition order across
		// all callers — this is what prevents `withLocks([a, b])` from
		// deadlocking against `withLocks([b, a])`.
		const keys = [...new Set(refs.map(refKey))].sort()

		// Acquire by recursive nesting — each level holds its own lock for the
		// duration of the inner acquisitions and the final `work()` call. This
		// is the natural shape over `runExclusive`-style mutexes.
		const acquire = (i: number): Promise<T> => {
			const next = i === keys.length - 1 ? work : () => acquire(i + 1)
			return withSingleLock(keys[i]!, next, call, deadline)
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
		withLocks: (refs, work, limit) => withLocks(refs, work, { since: 0 }, limit && whenStuck(limit)),
		async withSharedLocks<T>(
			refs: readonly LockRef[],
			shared: readonly LockRef[],
			work: () => Promise<T> | T,
			limit?: WaitLimit
		): Promise<T> {
			const deadline = limit && whenStuck(limit)
			for (;;) {
				const call: Call = { since: 0 }
				const outcome = await withLocks(
					refs,
					async () => {
						const running = tryWithLocks(shared, work)
						return running && { result: await running }
					},
					call,
					deadline
				)
				if (outcome) return outcome.result

				// Now it queues for `shared` like everyone else, or those who come later would always be faster. Whoever holds
				// one of `refs` may be waiting for `shared`, so once it has that, it doesn't wait long for them.
				let hasShared = false
				let isRunning = false
				try {
					return await withLocks(
						shared,
						() => {
							hasShared = true
							const until = performance.now() + TURN_MS
							const run = () => {
								isRunning = true
								return work()
							}

							return withLocks(refs, run, call, () => until)
						},
						call,
						deadline
					)
				} catch (error) {
					if (!hasShared || isRunning || !(error instanceof LockWaitError)) throw error
				}
			}
		},
		isLocked(ref: LockRef): boolean {
			return holders.has(refKey(ref))
		}
	}
}
