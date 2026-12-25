/// <reference lib="es2021.weakref" />
import { AsyncLocalStorage } from 'async_hooks'
import type { PossiblyExtendedCacheStore } from '../Types'

type Entry<V> = {
	value: V
	expiresAt: number
	/** in seconds; 0 for an entry that stays */
	ttl: number
}

/** Shared counter for a sweep pass so caches only yield once per batch instead of per entry. */
export type SweepBudget = { remaining: number }

/** Something that drops what has expired when asked. Returns a generator only when it must pause mid-cache. */
type Expiring = {
	expire(now: number, budget?: SweepBudget): Generator<void> | void
}

const SWEEP_INTERVAL_MS = 30_000

/** Entries a sweep looks at before the event loop gets a turn; well under a millisecond of work */
const SWEEP_BATCH_SIZE = 2_000

/**
 * Every cache that holds something that expires, of all sockets. They share one timer, which runs while there are any.
 * The references are weak: nobody closes the cache of a key store, and its keys must not outlive the session.
 */
const expiring = new Set<WeakRef<Expiring>>()
const references = new WeakMap<Expiring, WeakRef<Expiring>>()
let sweepTimer: ReturnType<typeof setInterval> | undefined
let sweeping = false
/** Runs a function outside of any key store transaction, which a timer would otherwise keep in memory. */
const runDetached = AsyncLocalStorage.snapshot()

const forget = (reference: WeakRef<Expiring>) => {
	expiring.delete(reference)
	if (!expiring.size) {
		clearInterval(sweepTimer)
		sweepTimer = undefined
	}
}

function* expireAll() {
	const now = performance.now()
	const budget: SweepBudget = { remaining: SWEEP_BATCH_SIZE }
	for (const reference of expiring) {
		const cache = reference.deref()
		if (!cache) {
			forget(reference)
			continue
		}

		const steps = cache.expire(now, budget)
		if (steps) {
			while (!steps.next().done) {
				yield
				budget.remaining = SWEEP_BATCH_SIZE
			}
		} else if (budget.remaining <= 0) {
			yield
			budget.remaining = SWEEP_BATCH_SIZE
		}
	}
}

const runSweep = (sweep: Generator<void>) => {
	sweeping = !sweep.next().done
	if (sweeping) setImmediate(runSweep, sweep).unref?.()
}

/** Has the shared timer drop what expires in `cache`, until {@link stopExpiring} */
export const startExpiring = (cache: Expiring) => {
	if (references.has(cache)) return

	const reference = new WeakRef(cache)
	references.set(cache, reference)
	expiring.add(reference)
	if (!sweepTimer) {
		runDetached(() => {
			sweepTimer = setInterval(() => {
				if (!sweeping) runSweep(expireAll())
			}, SWEEP_INTERVAL_MS)
			sweepTimer.unref?.()
		})
	}
}

export const stopExpiring = (cache: Expiring) => {
	const reference = references.get(cache)
	if (!reference) return

	references.delete(cache)
	forget(reference)
}

/**
 * A cache whose entries expire, for one socket. It takes the place of a `NodeCache` with `useClones: false`, but takes
 * next to no memory and no timer of its own while it is empty. Like `NodeCache` it has no limit on the number of entries.
 *
 * It uses the monotonic clock, so changing the system time doesn't expire entries early or keep them for longer.
 */
export class TtlCache<V = unknown> implements PossiblyExtendedCacheStore, Expiring {
	private entries: Map<string, Entry<V>> | undefined
	/** Whether something here can expire. A sweep starts with `false` and finds out again. */
	private canExpire = false
	/** The entry of the flag that was set last. Others set in the same moment share it, so it is never changed. */
	private lastFlag: Entry<V> | undefined

	/**
	 * @param options - `stdTTL` in seconds (0 keeps entries until deleted); `updateAgeOnGet` starts the time of an entry
	 * again on reads; `shareFlags` takes less memory for `true` and `false`, which then stay up to a thousandth longer
	 */
	constructor(private readonly options: { stdTTL: number; updateAgeOnGet?: boolean; shareFlags?: boolean }) {}

	get size() {
		return this.entries?.size ?? 0
	}

	get<T = V>(key: string): T | undefined {
		const entry = this.entries?.get(key)
		if (!entry) return
		const now = performance.now()
		if (entry.expiresAt > now) {
			if (this.options.updateAgeOnGet && entry.ttl > 0) {
				entry.expiresAt = now + entry.ttl * 1000
			}

			return entry.value as unknown as T
		}

		this.del(key)
	}

	/** @param ttl - how long this entry stays, in seconds, instead of `stdTTL` */
	set<T = V>(key: string, value: T, ttl = this.options.stdTTL) {
		this.entries ??= new Map()
		const expiresAt = ttl > 0 ? performance.now() + ttl * 1000 : Infinity
		this.entries.set(key, this.toEntry(value as unknown as V, expiresAt, ttl))
		if (ttl > 0) {
			this.canExpire = true
			startExpiring(this)
		}

		return true
	}

	/** With `shareFlags`, flags set one after the other share an entry. One for each would take as much as its key. */
	private toEntry(value: V, expiresAt: number, ttl: number): Entry<V> {
		// `updateAgeOnGet` changes entries, so they can't be shared
		if (!this.options.shareFlags || typeof value !== 'boolean' || this.options.updateAgeOnGet) {
			return { value, expiresAt, ttl }
		}

		// Rounded up to a thousandth of the time it stays, so a flag can stay that much longer but never less. With a very
		// long, very short or fractional time the result can be no number, endless or slightly too low.
		const rounded = Math.ceil(expiresAt / ttl) * ttl
		const sharedExpiry = Number.isFinite(rounded) ? Math.max(rounded, expiresAt) : expiresAt
		const last = this.lastFlag
		if (last?.value === value && last.expiresAt === sharedExpiry && last.ttl === ttl) return last
		return (this.lastFlag = { value, expiresAt: sharedExpiry, ttl })
	}

	del(key: string) {
		const deleted = this.entries?.delete(key) ? 1 : 0
		this.releaseIfEmpty()
		return deleted
	}

	async mget<T = V>(keys: string[]) {
		// no prototype, so that every key can be a property
		const found: Record<string, T | undefined> = Object.create(null)
		for (const key of keys) {
			const value = this.get<T>(key)
			if (value !== undefined) found[key] = value
		}

		return found
	}

	mset<T = V>(entries: { key: string; value: T }[]) {
		for (const { key, value } of entries) this.set(key, value)
		return true
	}

	mdel(keys: string[]) {
		let deleted = 0
		for (const key of keys) deleted += this.del(key)
		return deleted
	}

	flushAll() {
		this.entries?.clear()
		this.releaseIfEmpty()
	}

	close() {
		this.flushAll()
	}

	expire(now: number, budget: SweepBudget = { remaining: SWEEP_BATCH_SIZE }): Generator<void> | void {
		const entries = this.entries
		if (!entries) return
		const count = entries.size
		this.canExpire = false
		if (count <= budget.remaining) {
			entries.forEach(({ expiresAt }, key) => {
				if (expiresAt <= now) entries.delete(key)
				else if (expiresAt !== Infinity) this.canExpire = true
			})
			budget.remaining -= count
			this.stopIfDone()
			return
		}

		return this.expireChunked(now, budget)
	}

	private *expireChunked(now: number, budget: SweepBudget): Generator<void> {
		const entries = this.entries
		if (entries) {
			for (const [key, { expiresAt }] of entries) {
				if (expiresAt <= now) entries.delete(key)
				else if (expiresAt !== Infinity) this.canExpire = true
				if (--budget.remaining <= 0) yield
			}
		}

		this.stopIfDone()
	}

	private stopIfDone() {
		this.releaseIfEmpty()
		if (!this.canExpire) stopExpiring(this)
	}

	private releaseIfEmpty() {
		if (this.entries?.size) return
		this.entries = undefined
		this.lastFlag = undefined
		stopExpiring(this)
	}
}
