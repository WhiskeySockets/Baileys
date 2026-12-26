import { startExpiring, stopExpiring, type SweepBudget } from './ttl-cache'

/** A user as a number, or as it is if the number wouldn't give the same text again */
const compactUser = (user: string) => (/^[1-9]\d{0,14}$/.test(user) ? Number(user) : user)

/** The key of a phone number as a positive number, that of a LID as a negative one, and any other key as it is */
const compactKey = (key: string) => {
	const isLid = key.startsWith('lid:')
	if (!isLid && !key.startsWith('pn:')) return key
	const user = compactUser(key.slice(isLid ? 4 : 3))
	if (typeof user === 'string') return key
	return isLid ? -user : user
}

/**
 * Remembers the LID of a phone number (`pn:<user>`) and the phone number of a LID (`lid:<user>`), until nobody has asked
 * for it for a while. An account has two of these entries for every member of its groups, so plain numbers are kept as
 * numbers and there is no object for each entry. Otherwise it is like a `TtlCache<string>` with `updateAgeOnGet`.
 */
export class PairCache {
	/** Where the user and the time of each key are in the two lists */
	private places = new Map<string | number, number>()
	private users: (string | number)[] = []
	private expiresAt: number[] = []
	/** Places of deleted entries, to use again */
	private free: number[] = []
	private readonly ttlMs: number

	/** @param ttl - how long an entry stays after its last use, in seconds; more than 0 */
	constructor(ttl: number) {
		this.ttlMs = ttl * 1000
	}

	get size() {
		return this.places.size
	}

	get(key: string) {
		const compact = compactKey(key)
		const place = this.places.get(compact)
		if (place === undefined) return
		const now = performance.now()
		if (this.expiresAt[place]! <= now) {
			this.drop(compact, place)
			return
		}

		this.expiresAt[place] = now + this.ttlMs
		return String(this.users[place])
	}

	set(key: string, user: string) {
		const compact = compactKey(key)
		let place = this.places.get(compact)
		if (place === undefined) {
			place = this.free.pop() ?? this.users.length
			this.places.set(compact, place)
		}

		this.users[place] = compactUser(user)
		this.expiresAt[place] = performance.now() + this.ttlMs
		startExpiring(this)
	}

	del(key: string) {
		const compact = compactKey(key)
		const place = this.places.get(compact)
		if (place !== undefined) this.drop(compact, place)
	}

	/** Drops what has expired. Called by the timer that all caches share */
	*expire(now: number, budget: SweepBudget): Generator<void> {
		for (const [key, place] of this.places) {
			if (this.expiresAt[place]! <= now) this.drop(key, place)
			if (--budget.remaining <= 0) yield
		}
	}

	close() {
		this.places.clear()
		this.users = []
		this.expiresAt = []
		this.free = []
		stopExpiring(this)
	}

	private drop(key: string | number, place: number) {
		this.places.delete(key)
		// a user that isn't a number would stay as a text
		this.users[place] = 0
		this.free.push(place)
		if (!this.places.size) this.close()
	}
}
