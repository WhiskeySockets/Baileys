/// <reference lib="es2021.weakref" />
import type { PossiblyExtendedCacheStore } from '../Types'
import { runOutsideContext } from './async-context'

type Entry<V> = {
	key: string
	value: V
	expiresAt: number
	prev?: Entry<V>
	next?: Entry<V>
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
		runOutsideContext(() => {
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
	/** Custom per-entry TTLs (in seconds) only when different from `stdTTL`, keeping `Entry` compact. */
	private customTtls: Map<string, number> | undefined
	/** Intrusive doubly-linked LRU list (most recent at `head`, least recent at `tail`), maintained only when `max > 0`. */
	private head: Entry<V> | undefined
	private tail: Entry<V> | undefined
	/** Whether something here can expire. A sweep starts with `false` and finds out again. */
	private canExpire = false
	private readonly stdTTL: number
	private readonly updateAgeOnGet: boolean
	private readonly max: number

	/**
	 * @param options - `stdTTL` in seconds (0 keeps entries until deleted); `updateAgeOnGet` starts the time of an entry
	 *   again on reads; `max` caps the number of entries with O(1) LRU eviction
	 */
	constructor(options: { stdTTL: number; updateAgeOnGet?: boolean; max?: number }) {
		this.stdTTL = options.stdTTL
		this.updateAgeOnGet = !!options.updateAgeOnGet
		this.max = options.max ?? 0
	}

	get size() {
		return this.entries?.size ?? 0
	}

	/** Returns all currently live (non-expired) keys in the cache. */
	keys(): string[] {
		const entries = this.entries
		if (!entries?.size) return []
		const now = performance.now()
		const live: string[] = []
		for (const [key, entry] of entries) {
			if (entry.expiresAt > now) live.push(key)
			else this.removeEntry(key, entry)
		}

		this.releaseIfEmpty()
		return live
	}

	get<T = V>(key: string): T | undefined {
		const entry = this.entries?.get(key)
		if (!entry) return
		const now = performance.now()
		if (entry.expiresAt > now) {
			if (this.updateAgeOnGet) {
				const ttl = this.customTtls?.get(key) ?? this.stdTTL
				if (ttl > 0) entry.expiresAt = Math.ceil(now + ttl * 1000)
			}

			if (this.max) this.moveToHead(entry)
			return entry.value as unknown as T
		}

		this.del(key)
	}

	/** @param ttl - how long this entry stays, in seconds, instead of `stdTTL` */
	set<T = V>(key: string, value: T, ttl = this.stdTTL) {
		const entries = (this.entries ??= new Map())
		const expiresAt = ttl > 0 ? Math.ceil(performance.now() + ttl * 1000) : Infinity
		const max = this.max
		const existing = entries.get(key)

		if (existing) {
			existing.value = value
			existing.expiresAt = expiresAt
			if (max) this.moveToHead(existing)
		} else if (max && entries.size >= max && this.tail) {
			// Reuse the evicted tail node in O(1): zero tombstone scan and zero allocation.
			const victim = this.tail
			const victimKey = victim.key
			entries.delete(victimKey)
			this.customTtls?.delete(victimKey)
			this.unlink(victim)
			victim.key = key
			victim.value = value as unknown as V
			victim.expiresAt = expiresAt
			this.prepend(victim)
			entries.set(key, victim)
		} else {
			const entry: Entry<V> = { key, value: value as unknown as V, expiresAt }
			entries.set(key, entry)
			if (max) this.prepend(entry)
		}

		if (ttl !== this.stdTTL) {
			;(this.customTtls ??= new Map()).set(key, ttl)
		} else {
			this.customTtls?.delete(key)
		}

		if (ttl > 0) {
			this.canExpire = true
			startExpiring(this)
		}

		return true
	}

	del(key: string) {
		const entry = this.entries?.get(key)
		if (!entry) return 0
		this.removeEntry(key, entry)
		this.releaseIfEmpty()
		return 1
	}

	/** Deletes the entries whose key starts with `prefix`. */
	delPrefix(prefix: string) {
		this.entries?.forEach((entry, key) => {
			if (key.startsWith(prefix)) this.removeEntry(key, entry)
		})
		this.releaseIfEmpty()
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
		this.customTtls?.clear()
		this.head = undefined
		this.tail = undefined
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
			entries.forEach((entry, key) => {
				if (entry.expiresAt <= now) this.removeEntry(key, entry)
				else if (entry.expiresAt !== Infinity) this.canExpire = true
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
			for (const [key, entry] of entries) {
				if (entry.expiresAt <= now) this.removeEntry(key, entry)
				else if (entry.expiresAt !== Infinity) this.canExpire = true
				if (--budget.remaining <= 0) yield
			}
		}

		this.stopIfDone()
	}

	private removeEntry(key: string, entry: Entry<V>) {
		this.entries!.delete(key)
		this.customTtls?.delete(key)
		if (this.max) this.unlink(entry)
	}

	private prepend(entry: Entry<V>) {
		entry.prev = undefined
		entry.next = this.head
		if (this.head) this.head.prev = entry
		else this.tail = entry
		this.head = entry
	}

	private unlink(entry: Entry<V>) {
		const { prev, next } = entry
		if (prev) prev.next = next
		else this.head = next
		if (next) next.prev = prev
		else this.tail = prev
		entry.prev = undefined
		entry.next = undefined
	}

	private moveToHead(entry: Entry<V>) {
		if (this.head === entry) return
		this.unlink(entry)
		this.prepend(entry)
	}

	private stopIfDone() {
		this.releaseIfEmpty()
		if (!this.canExpire) stopExpiring(this)
	}

	private releaseIfEmpty() {
		if (this.entries?.size) return
		this.entries = undefined
		this.customTtls = undefined
		this.head = undefined
		this.tail = undefined
		stopExpiring(this)
	}
}
