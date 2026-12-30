import type { KeyPair, SignalDataTypeMap } from '../Types'
import { startExpiring, stopExpiring, type SweepBudget, TtlCache } from './ttl-cache'

type SignalRecord = SignalDataTypeMap[keyof SignalDataTypeMap]

const PRE_KEY = 'pre-key.'
const PAGE_SIZE = 64
const PAIR_BYTES = 64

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
 * The cache in front of a key store. A login has hundreds of pre-keys, which as single entries take about ten times
 * the memory of their bytes, so it keeps those together in pages. Only this cache does that: the store
 * still has one record per key.
 */
export class SignalKeyCache {
	private readonly records: TtlCache<SignalRecord>
	private readonly ttlMs: number
	private pages: Map<number, Page> | undefined

	/** @param ttl - how long records stay, in seconds */
	constructor(ttl: number) {
		this.records = new TtlCache({ stdTTL: ttl })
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

		return this.records.get<T>(key)
	}

	set<T>(key: string, value: T) {
		const id = toPreKeyId(key)
		if (id === undefined || !isRawPair(value)) {
			this.del(key)
			this.records.set(key, value)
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

	/**
	 * Writes a batch of `pre-key` entries with one timestamp read, one expiry
	 * registration, and cached page lookups across consecutive numeric IDs.
	 */
	setPreKeys(entries: Record<string, KeyPair | null | undefined>, isOutdated?: (key: string) => boolean): number {
		const expiresAt = performance.now() + this.ttlMs
		let updated = 0
		let anyPaged = false
		let lastIndex = -1
		let lastPage: Page | undefined
		for (const idStr in entries) {
			if (isOutdated?.(PRE_KEY + idStr)) continue
			const value = entries[idStr]
			if (value === null || value === undefined) {
				this.del(PRE_KEY + idStr)
				updated += 1
				continue
			}

			const id = Number(idStr)
			if (!Number.isSafeInteger(id) || id < 0 || String(id) !== idStr || !isRawPair(value)) {
				const key = PRE_KEY + idStr
				this.del(key)
				this.records.set(key, value)
				updated += 1
				continue
			}

			if (this.records.size) this.records.del(PRE_KEY + idStr)
			this.pages ??= new Map()
			const index = Math.floor(id / PAGE_SIZE)
			let page = index === lastIndex ? lastPage : this.pages.get(index)
			if (!page) {
				page = { pairs: new Uint8Array(PAGE_SIZE * PAIR_BYTES), expiresAt: new Float64Array(PAGE_SIZE), count: 0 }
				this.pages.set(index, page)
			}

			lastIndex = index
			lastPage = page

			const slot = id % PAGE_SIZE
			if (!page.expiresAt[slot]) page.count++
			page.pairs.set(value.public, slot * PAIR_BYTES)
			page.pairs.set(value.private, slot * PAIR_BYTES + 32)
			page.expiresAt[slot] = expiresAt
			anyPaged = true
			updated += 1
		}

		if (anyPaged) startExpiring(this)
		return updated
	}

	del(key: string) {
		this.records.del(key)
		const id = toPreKeyId(key)
		if (id !== undefined) this.dropPreKey(Math.floor(id / PAGE_SIZE), id % PAGE_SIZE)
	}

	flushAll() {
		this.records.flushAll()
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
