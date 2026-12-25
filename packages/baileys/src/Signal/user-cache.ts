import { startExpiring, stopExpiring, type SweepBudget, TtlCache } from '../Utils/ttl-cache'

/** Each entry takes three numbers: a user, the one it leads to, and when it expires. 0 there is a free place. */
const FIELDS = 3
const MIN_PLACES = 8

/** Differs per process, so that nobody can choose numbers that all end up in the same place. */
const SEED = Math.floor(Math.random() * 2 ** 32)

/** The number that a user is written as, or -1 if writing that number would not give the same text again. */
const toNumber = (user: string) => {
	const number = Number(user)
	return Number.isSafeInteger(number) && number >= 0 && String(number) === user ? number : -1
}

/**
 * Remembers which user another one leads to, like a phone number to its LID, until nobody has asked for it for a while.
 *
 * It does the same as a `TtlCache<string>` with `updateAgeOnGet`. But a login with large groups knows thousands of
 * these users, and nearly all of them are plain numbers, so it keeps those as numbers in one array. That takes about a
 * quarter of the memory. Any other user goes in a `TtlCache`.
 */
export class UserCache {
	/** A hash table: an entry is at the place its user gives, or else at the next free one after it. */
	private table: Float64Array | undefined
	private count = 0
	/** Nothing in the table expires before this. */
	private earliestExpiry = Infinity
	private others: TtlCache<string> | undefined

	/** @param ttlMs - how long an entry stays after it was last used */
	constructor(private readonly ttlMs: number) {}

	get size() {
		return this.count + (this.others?.size ?? 0)
	}

	get(user: string): string | undefined {
		const { table } = this
		const number = table ? toNumber(user) : -1
		const at = number < 0 ? -1 : this.find(table!, number)
		if (at < 0) return this.others?.get(user)

		const now = performance.now()
		if (table![at + 2]! <= now) {
			this.remove(at)
			this.releaseIfEmpty()
			return
		}

		table![at + 2] = now + this.ttlMs
		return String(table![at + 1])
	}

	set(user: string, other: string) {
		const number = toNumber(user)
		const otherNumber = number < 0 ? -1 : toNumber(other)
		if (otherNumber < 0) {
			this.others ??= new TtlCache({ stdTTL: this.ttlMs / 1000, updateAgeOnGet: true })
			this.others.set(user, other)
			this.delNumber(number)
			return
		}

		this.others?.del(user)
		const expiresAt = performance.now() + this.ttlMs
		let at = this.table ? this.find(this.table, number) : -1
		if (at < 0) {
			const places = this.table ? this.table.length / FIELDS : 0
			// with few free places a search takes long
			if (this.count + 1 > places * 0.8) this.resize(Math.max(MIN_PLACES, places * 2))
			at = this.freePlace(this.table!, number)
			this.table![at] = number
			this.count++
		}

		this.table![at + 1] = otherNumber
		this.table![at + 2] = expiresAt
		if (expiresAt < this.earliestExpiry) this.earliestExpiry = expiresAt
		startExpiring(this)
	}

	del(user: string) {
		this.others?.del(user)
		this.delNumber(toNumber(user))
	}

	close() {
		this.others?.close()
		this.others = undefined
		this.count = 0
		this.releaseIfEmpty()
	}

	/** Called by the timer that all caches share. Gives a generator if it has to pause in between. */
	expire(now: number, budget: SweepBudget): Generator<void> | void {
		if (this.table && this.earliestExpiry <= now) return this.expireInSteps(this.table, now, budget)
	}

	private *expireInSteps(table: Float64Array, now: number, budget: SweepBudget): Generator<void> {
		// used entries only get later, and new ones lower it again themselves
		this.earliestExpiry = Infinity
		let earliest = Infinity
		// Backwards: a removal moves entries from later places to earlier ones, which are still to come.
		for (let at = table.length - FIELDS; at >= 0; at -= FIELDS) {
			while (table[at + 2]! && table[at + 2]! <= now) this.remove(at)
			const expiresAt = table[at + 2]!
			if (expiresAt && expiresAt < earliest) earliest = expiresAt
			if (--budget.remaining <= 0) {
				yield
				// what a new table holds is looked at in the next round
				if (this.table !== table) return this.expectExpiry(0)
			}
		}

		this.expectExpiry(earliest)
		this.releaseIfEmpty()
		if (!this.table) return
		const places = this.table.length / FIELDS
		if (places > MIN_PLACES && this.count < places / 8) this.resize(Math.max(MIN_PLACES, places / 4))
	}

	private expectExpiry(at: number) {
		if (at < this.earliestExpiry) this.earliestExpiry = at
	}

	private delNumber(number: number) {
		const at = this.table && number >= 0 ? this.find(this.table, number) : -1
		if (at < 0) return
		this.remove(at)
		this.releaseIfEmpty()
	}

	/** Where the search for a user starts. */
	private firstPlace(table: Float64Array, number: number) {
		let hash = ((number % 2 ** 32) | 0) ^ Math.imul(Math.floor(number / 2 ** 32), 0x9e3779b1) ^ SEED
		hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b)
		hash = Math.imul(hash ^ (hash >>> 13), 0xc2b2ae35)
		// the number of places is a power of two
		return ((hash ^ (hash >>> 16)) & (table.length / FIELDS - 1)) * FIELDS
	}

	private next(table: Float64Array, at: number) {
		return at + FIELDS === table.length ? 0 : at + FIELDS
	}

	/** Where the entry of a user is, or -1. */
	private find(table: Float64Array, number: number) {
		for (let at = this.firstPlace(table, number); table[at + 2]; at = this.next(table, at)) {
			if (table[at] === number) return at
		}

		return -1
	}

	private freePlace(table: Float64Array, number: number) {
		let at = this.firstPlace(table, number)
		while (table[at + 2]) at = this.next(table, at)
		return at
	}

	/** Removes an entry, and moves the ones after it that would not be found any more. */
	private remove(free: number) {
		const table = this.table!
		this.count--
		for (let at = this.next(table, free); table[at + 2]; at = this.next(table, at)) {
			// A search goes on at the start of the table. What moves from there to the end is one that a round of
			// `expire` can have passed without seeing it, so there has to be another round.
			if (at < free) this.earliestExpiry = 0
			const first = this.firstPlace(table, table[at]!)
			// how far an entry is from the place its search starts at, and from the free one
			const { length } = table
			if ((at - first + length) % length < (at - free + length) % length) continue
			table.copyWithin(free, at, at + FIELDS)
			free = at
		}

		table[free + 2] = 0
	}

	private resize(places: number) {
		const old = this.table
		const table = new Float64Array(places * FIELDS)
		for (let from = 0; old && from < old.length; from += FIELDS) {
			if (old[from + 2]) table.set(old.subarray(from, from + FIELDS), this.freePlace(table, old[from]!))
		}

		this.table = table
	}

	private releaseIfEmpty() {
		if (this.count) return
		this.table = undefined
		this.earliestExpiry = Infinity
		stopExpiring(this)
	}
}
