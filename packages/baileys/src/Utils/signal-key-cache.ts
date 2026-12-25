import type { KeyPair, SignalDataTypeMap } from '../Types'
import { startExpiring, stopExpiring, type SweepBudget, TtlCache } from './ttl-cache'

type SignalRecord = SignalDataTypeMap[keyof SignalDataTypeMap]

const PRE_KEY = 'pre-key.'
const PAGE_SIZE = 64
const PAIR_BYTES = 64

const SESSION = 'session.'

/** Turning a session into text takes about as long as looking at this many entries of a cache */
const CONVERSION_COST = 20

/**
 * 6.x rows the core wrote or has imported once, so each is converted at most once. A row the store replaced is a
 * different object and is checked again. This is here because the cache can hand out a row as a new object.
 */
export const readableSessions = new WeakSet<object>()

/** A session as text, which takes much less memory than the objects */
class SessionText {
	constructor(
		readonly json: string,
		/** Whether the row was one of {@link readableSessions} */
		readonly readable: boolean
	) {}
}

/** Whether the text of a value has all of it. Levels stop it from following a value that contains itself. */
const isPlainJson = (value: unknown, levels = 10): boolean => {
	if (typeof value === 'string' || typeof value === 'boolean' || value === null) return true
	if (typeof value === 'number') return Number.isFinite(value) && !Object.is(value, -0)
	if (typeof value !== 'object' || !levels || Object.getPrototypeOf(value) !== Object.prototype) return false
	for (const key of Object.keys(value)) {
		if (!isPlainJson((value as Record<string, unknown>)[key], levels - 1)) return false
	}

	return true
}

/** Pre-keys whose IDs follow each other */
type Page = {
	/** The public and the private key of each, 32 bytes each */
	pairs: Uint8Array
	/** When each one expires; 0 for the ones that aren't here */
	expiresAt: Float64Array
	count: number
}

/** The ID of a record that can go in a page: a pre-key with a plain number as ID */
const toPreKeyId = (key: string) => {
	if (!key.startsWith(PRE_KEY)) return
	const id = Number(key.slice(PRE_KEY.length))
	return Number.isSafeInteger(id) && id >= 0 && key === PRE_KEY + id ? id : undefined
}

const isRawPair = (value: unknown): value is KeyPair => {
	const pair = value as Partial<KeyPair> | undefined
	return pair?.public?.length === 32 && pair.private?.length === 32
}

/**
 * Turns the sessions nobody uses into text. The core works faster with a row object it knows, so a session only becomes
 * text when it wasn't used for a whole round of the shared timer, and is an object again from its next use.
 */
class IdleSessions {
	/** Used since the last sweep */
	private used = new Set<string>()
	/** Used in the round before that */
	private previous = new Set<string>()

	constructor(private readonly records: TtlCache<SignalRecord | SessionText>) {}

	noteUse(key: string, session: unknown) {
		// native sessions are bytes, which are small already
		if (session instanceof Uint8Array) return
		this.used.add(key)
		startExpiring(this)
	}

	clear() {
		this.used.clear()
		this.previous.clear()
		stopExpiring(this)
	}

	expire(_now: number, budget: SweepBudget = { remaining: 2_000 }): Generator<void> | void {
		const keys = this.previous
		this.previous = this.used
		this.used = new Set()
		if (keys.size * CONVERSION_COST > budget.remaining) return this.compactChunked(keys, budget)
		for (const key of keys) this.compact(key)
		budget.remaining -= keys.size * CONVERSION_COST
		this.stopIfDone()
	}

	private *compactChunked(keys: Set<string>, budget: SweepBudget): Generator<void> {
		for (const key of keys) {
			this.compact(key)
			budget.remaining -= CONVERSION_COST
			if (budget.remaining <= 0) yield
		}

		this.stopIfDone()
	}

	private compact(key: string) {
		if (this.used.has(key) || this.previous.has(key)) return
		// only now, so the text has what someone changed in the object they were given
		this.records.replace(key, value => {
			if (typeof value !== 'object' || value instanceof SessionText || !isPlainJson(value)) return value
			return new SessionText(JSON.stringify(value), readableSessions.has(value))
		})
	}

	private stopIfDone() {
		if (!this.used.size && !this.previous.size) stopExpiring(this)
	}
}

/**
 * The cache in front of a key store. A login has hundreds of pre-keys, which as single entries take about ten times
 * the memory of their bytes, so it keeps those together in pages. Only this cache does that: the store
 * still has one record per key.
 */
export class SignalKeyCache {
	private readonly records: TtlCache<SignalRecord | SessionText>
	private readonly sessions: IdleSessions
	private readonly ttlMs: number
	private pages: Map<number, Page> | undefined

	/** @param ttl - how long records stay, in seconds */
	constructor(ttl: number) {
		this.records = new TtlCache({ stdTTL: ttl })
		this.sessions = new IdleSessions(this.records)
		this.ttlMs = ttl * 1000
	}

	get<T>(key: string): T | undefined {
		const id = toPreKeyId(key)
		const page = id !== undefined && this.pages?.get(Math.floor(id / PAGE_SIZE))
		if (page && page.expiresAt[id % PAGE_SIZE]! > performance.now()) {
			const start = (id % PAGE_SIZE) * PAIR_BYTES
			const pair: KeyPair = {
				public: Buffer.from(page.pairs.subarray(start, start + 32)),
				private: Buffer.from(page.pairs.subarray(start + 32, start + PAIR_BYTES))
			}
			return pair as T
		}

		const record = this.records.get<T | SessionText>(key)
		if (record === undefined || !key.startsWith(SESSION)) return record as T | undefined
		if (!(record instanceof SessionText)) {
			this.sessions.noteUse(key, record)
			return record
		}

		const session = JSON.parse(record.json)
		if (record.readable) readableSessions.add(session)
		this.records.replace(key, () => session)
		this.sessions.noteUse(key, session)
		return session
	}

	set<T>(key: string, value: T) {
		const id = toPreKeyId(key)
		if (id === undefined || !isRawPair(value)) {
			this.del(key)
			this.records.set(key, value)
			if (key.startsWith(SESSION)) this.sessions.noteUse(key, value)
			return
		}

		this.records.del(key)
		this.pages ??= new Map()
		const index = Math.floor(id / PAGE_SIZE)
		let page = this.pages.get(index)
		if (!page) {
			page = { pairs: new Uint8Array(PAGE_SIZE * PAIR_BYTES), expiresAt: new Float64Array(PAGE_SIZE), count: 0 }
			this.pages.set(index, page)
		}

		const slot = id % PAGE_SIZE
		if (!page.expiresAt[slot]) page.count++
		page.pairs.set(value.public, slot * PAIR_BYTES)
		page.pairs.set(value.private, slot * PAIR_BYTES + 32)
		page.expiresAt[slot] = performance.now() + this.ttlMs
		startExpiring(this)
	}

	del(key: string) {
		this.records.del(key)
		const id = toPreKeyId(key)
		if (id !== undefined) this.dropPreKey(Math.floor(id / PAGE_SIZE), id % PAGE_SIZE)
	}

	flushAll() {
		this.records.flushAll()
		this.sessions.clear()
		this.pages = undefined
		stopExpiring(this)
	}

	expire(now: number, budget: SweepBudget = { remaining: 2_000 }): Generator<void> | void {
		const pages = this.pages
		if (!pages) return
		const slots = pages.size * PAGE_SIZE
		if (slots <= budget.remaining) {
			pages.forEach(({ expiresAt }, index) => {
				for (let slot = 0; slot < PAGE_SIZE; slot++) {
					const exp = expiresAt[slot]!
					if (exp > 0 && exp <= now) this.dropPreKey(index, slot)
				}
			})
			budget.remaining -= slots
			return
		}

		return this.expireChunked(now, budget)
	}

	private *expireChunked(now: number, budget: SweepBudget): Generator<void> {
		const pages = this.pages
		if (!pages) return
		for (const [index, { expiresAt }] of pages) {
			for (let slot = 0; slot < PAGE_SIZE; slot++) {
				const exp = expiresAt[slot]!
				if (exp > 0 && exp <= now) this.dropPreKey(index, slot)
			}

			budget.remaining -= PAGE_SIZE
			if (budget.remaining <= 0) {
				yield
				// emptied in the meantime: what is here now has just been saved
				if (this.pages !== pages) return
			}
		}
	}

	private dropPreKey(index: number, slot: number) {
		const page = this.pages?.get(index)
		if (!page?.expiresAt[slot]) return

		page.expiresAt[slot] = 0
		page.pairs.fill(0, slot * PAIR_BYTES, (slot + 1) * PAIR_BYTES)
		if (--page.count) return

		this.pages!.delete(index)
		if (!this.pages!.size) {
			this.pages = undefined
			stopExpiring(this)
		}
	}
}
