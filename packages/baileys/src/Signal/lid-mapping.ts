import type { LIDMapping, SignalKeyStoreWithTransaction } from '../Types'
import { afterTransaction, runOutsideContext, sealedTransaction } from '../Utils/async-context'
import { LiveMap } from '../Utils/live-map'
import type { ILogger } from '../Utils/logger'
import { type MappingTransaction, mappingTransactions, type Member, memberInsert } from '../Utils/member-pairs'
import { startExpiring, stopExpiring, type SweepBudget, TtlCache } from '../Utils/ttl-cache'
import {
	isHostedLidUser,
	isHostedPnUser,
	isLidUser,
	isPnUser,
	jidDecode,
	jidNormalizedUser,
	WADeviceId,
	WAJIDDomains
} from '../WABinary'

const isLid = (jid: string) => isLidUser(jid) || isHostedLidUser(jid)
const isPn = (jid: string) => isPnUser(jid) || isHostedPnUser(jid)

type Pair = {
	source: LIDMapping
	companions?: string[]
	emit?: boolean
	/** another save of the contact ended while this one was being written; 'reported': it sent the event of this pair */
	superseded?: 'reported' | 'unreported'
	pnUser: string
	lidUser: string
	pnServer: string
	lidServer: string
}

/** The pairs that the store doesn't have, with each named device of a contact. */
const newPairs = (pairs: Pair[], stored: Record<string, string>) =>
	pairs
		.filter(({ pnUser, lidUser }) => stored[pnUser] !== lidUser)
		.flatMap(({ source, companions = [] }) => [source, ...companions.map(pn => ({ pn, lid: source.lid }))])

/** The pairs of a save, by phone number and by LID. */
type SavedPairs = {
	byPn: Map<string, Pair>
	byLid: Map<string, string>
	/** the transaction whose end the pairs wait for */
	staged?: MappingTransaction
	/** rows this staged save planned to delete, mapped to their owner so a failed commit records them per contact */
	deletions?: Map<string, string>
	/** at least one pair in this save was superseded by an overlapping save */
	hasSuperseded?: boolean
}

const sharesUser = (a: ReadonlyMap<string, unknown>, b: ReadonlyMap<string, unknown>) => {
	if (a.size < b.size) {
		for (const user of a.keys()) if (b.has(user)) return true
	} else {
		for (const user of b.keys()) if (a.has(user)) return true
	}

	return false
}

/** Whether one of the reported pairs gives one side of this pair to another contact. */
const isReplaced = (reports: Member[] | undefined, pnUser: string, lidUser: string) =>
	!!reports?.some(other => (other.pnUser === pnUser) !== (other.lidUser === lidUser))

/** A transaction also changes rows of contacts that are not in its pairs: it removes the ones that a pair replaces. */
const changesRow = ({ staged }: SavedPairs, pnUser: string | undefined, lidUser: string | undefined) => {
	const rows = staged?.mutations['lid-mapping']
	if (!rows) return false
	return (pnUser !== undefined && pnUser in rows) || (lidUser !== undefined && `${lidUser}_reverse` in rows)
}

const hasSavedUser = (saves: Iterable<SavedPairs>, pnUser: string | undefined, lidUser: string | undefined) => {
	for (const save of saves) {
		if (
			(pnUser !== undefined && save.byPn.has(pnUser)) ||
			(lidUser !== undefined && save.byLid.has(lidUser)) ||
			changesRow(save, pnUser, lidUser)
		) {
			return true
		}
	}

	return false
}

const hasOverlappingSave = (saves: SavedPairs[], byPn: Map<string, Pair>, byLid: Map<string, string>) => {
	for (const other of saves) {
		if (sharesUser(other.byPn, byPn) || sharesUser(other.byLid, byLid)) return true
		if (!other.staged) continue
		for (const pnUser of byPn.keys()) if (changesRow(other, pnUser, undefined)) return true
		for (const lidUser of byLid.keys()) if (changesRow(other, undefined, lidUser)) return true
	}

	return false
}

const overlapsSaves = (
	saves: SavedPairs[],
	only: Pair | undefined,
	byPn: Map<string, Pair>,
	byLid: Map<string, string>
) => {
	if (!saves.length) return false
	return only ? hasSavedUser(saves, only.pnUser, only.lidUser) : hasOverlappingSave(saves, byPn, byLid)
}

/**
 * Maximum number of PN↔LID pairs held in memory per socket. Chosen from measurements at 20k / 50k / 100k contacts
 * to avoid LRU thrashing on accounts with 20k–50k contacts while bounding 100k+ accounts cleanly.
 */
const MAX_CACHED_PAIRS = 50_000
const MAPPING_TTL_SECONDS = 3 * 24 * 60 * 60 // 3 days

type PairNode = {
	pn: string
	lid: string
	pnExp: number
	lidExp: number
	prev: PairNode | undefined
	next: PairNode | undefined
}

/**
 * Bidirectional PN↔LID LRU+TTL cache with one shared node per pair.
 * Both PN and LID lookups refresh recency in O(1), eviction removes both directions together in O(1) without
 * scanning Map tombstones, and each direction keeps its own 3-day expiry timestamp.
 */
class LIDPairCache {
	private byPn: Map<string, PairNode> | undefined
	private byLid: Map<string, PairNode> | undefined
	private head: PairNode | undefined
	private tail: PairNode | undefined
	private count = 0
	private readonly ttlMs: number

	constructor(
		ttlSeconds: number,
		public max: number
	) {
		this.ttlMs = ttlSeconds * 1000
	}

	get size() {
		return this.count
	}

	getLid(pnUser: string): string | undefined {
		const node = this.byPn?.get(pnUser)
		if (!node) return undefined
		const now = performance.now()
		if (node.pnExp > now) {
			node.pnExp = Math.ceil(now + this.ttlMs)
			this.moveToHead(node)
			return node.lid
		}

		if (this.byPn!.get(pnUser) === node) this.byPn!.delete(pnUser)
		node.pnExp = 0
		if (node.lidExp <= now) this.removeNode(node)
		this.releaseIfEmpty()
		return undefined
	}

	getPn(lidUser: string): string | undefined {
		const node = this.byLid?.get(lidUser)
		if (!node) return undefined
		const now = performance.now()
		if (node.lidExp > now) {
			node.lidExp = Math.ceil(now + this.ttlMs)
			this.moveToHead(node)
			return node.pn
		}

		if (this.byLid!.get(lidUser) === node) this.byLid!.delete(lidUser)
		node.lidExp = 0
		if (node.pnExp <= now) this.removeNode(node)
		this.releaseIfEmpty()
		return undefined
	}

	setPair(pnUser: string, lidUser: string) {
		const byPn = (this.byPn ??= new Map())
		const byLid = (this.byLid ??= new Map())
		const exp = Math.ceil(performance.now() + this.ttlMs)

		const pnNode = byPn.get(pnUser)
		const lidNode = byLid.get(lidUser)
		if (pnNode && pnNode === lidNode) {
			pnNode.pnExp = exp
			pnNode.lidExp = exp
			this.moveToHead(pnNode)
			startExpiring(this)
			return
		}

		if (pnNode) this.removeNode(pnNode)
		if (lidNode && lidNode !== pnNode) this.removeNode(lidNode)

		if (this.max > 0 && this.count >= this.max && this.tail) {
			// Reuse the least-recently-used tail node in O(1): removes both directions together without truthiness checks.
			const victim = this.tail
			if (byPn.get(victim.pn) === victim) byPn.delete(victim.pn)
			if (byLid.get(victim.lid) === victim) byLid.delete(victim.lid)
			this.unlink(victim)
			victim.pn = pnUser
			victim.lid = lidUser
			victim.pnExp = exp
			victim.lidExp = exp
			this.prepend(victim)
			byPn.set(pnUser, victim)
			byLid.set(lidUser, victim)
		} else {
			// Every field from the start: V8 would move an object that gets `prev` and `next` later, at twice the memory.
			const node: PairNode = {
				pn: pnUser,
				lid: lidUser,
				pnExp: exp,
				lidExp: exp,
				prev: undefined,
				next: undefined
			}
			byPn.set(pnUser, node)
			byLid.set(lidUser, node)
			this.count++
			this.prepend(node)
		}

		startExpiring(this)
	}

	deleteByPn(pnUser: string) {
		const node = this.byPn?.get(pnUser)
		if (!node) return
		this.removeNode(node)
		this.releaseIfEmpty()
	}

	deleteByLid(lidUser: string) {
		const node = this.byLid?.get(lidUser)
		if (!node) return
		this.removeNode(node)
		this.releaseIfEmpty()
	}

	flushAll() {
		this.byPn?.clear()
		this.byLid?.clear()
		this.byPn = undefined
		this.byLid = undefined
		this.head = undefined
		this.tail = undefined
		this.count = 0
		stopExpiring(this)
	}

	close() {
		this.flushAll()
	}

	expire(now: number, budget: SweepBudget = { remaining: 2_000 }): Generator<void> | void {
		const byPn = this.byPn
		const byLid = this.byLid
		if (!byPn && !byLid) return
		const total = (byPn?.size ?? 0) + (byLid?.size ?? 0)
		if (total <= budget.remaining) {
			byPn?.forEach(node => this.expireNode(node, now))
			byLid?.forEach(node => {
				if (!node.pnExp) this.expireNode(node, now)
			})
			budget.remaining -= total
			this.releaseIfEmpty()
			return
		}

		return this.expireChunked(now, budget)
	}

	private *expireChunked(now: number, budget: SweepBudget): Generator<void> {
		// Walk the lookup Maps rather than the LRU list: reads move nodes in the list without
		// re-inserting into the Maps, so a sweep always terminates even under heavy reading.
		const byPn = this.byPn
		if (byPn) {
			for (const node of byPn.values()) {
				this.expireNode(node, now)
				if (--budget.remaining <= 0) {
					yield
					if (this.byPn !== byPn) return
				}
			}
		}

		const byLid = this.byLid
		if (byLid) {
			for (const node of byLid.values()) {
				if (!node.pnExp) this.expireNode(node, now)
				if (--budget.remaining <= 0) {
					yield
					if (this.byLid !== byLid) return
				}
			}
		}

		this.releaseIfEmpty()
	}

	private expireNode(node: PairNode, now: number) {
		const pnDead = node.pnExp <= now
		const lidDead = node.lidExp <= now
		if (pnDead && lidDead) {
			this.removeNode(node)
			return
		}

		if (pnDead && node.pnExp > 0) {
			// Drop only the expired direction's lookup entry; keep `node.pn` intact so live LID lookups still hit.
			if (this.byPn?.get(node.pn) === node) this.byPn.delete(node.pn)
			node.pnExp = 0
		} else if (lidDead && node.lidExp > 0) {
			if (this.byLid?.get(node.lid) === node) this.byLid.delete(node.lid)
			node.lidExp = 0
		}
	}

	private removeNode(node: PairNode) {
		if (this.byPn?.get(node.pn) === node) this.byPn.delete(node.pn)
		if (this.byLid?.get(node.lid) === node) this.byLid.delete(node.lid)
		node.pnExp = 0
		node.lidExp = 0
		this.unlink(node)
		this.count--
	}

	private prepend(node: PairNode) {
		node.prev = undefined
		node.next = this.head
		if (this.head) this.head.prev = node
		else this.tail = node
		this.head = node
	}

	private unlink(node: PairNode) {
		const { prev, next } = node
		if (prev) prev.next = next
		else this.head = next
		if (next) next.prev = prev
		else this.tail = prev
		node.prev = undefined
		node.next = undefined
	}

	private moveToHead(node: PairNode) {
		if (this.head === node) return
		this.unlink(node)
		this.prepend(node)
	}

	private releaseIfEmpty() {
		if (this.count > 0) return
		this.byPn = undefined
		this.byLid = undefined
		this.head = undefined
		this.tail = undefined
		stopExpiring(this)
	}
}

export class LIDMappingStore {
	private readonly mappingCache = new LIDPairCache(MAPPING_TTL_SECONDS, MAX_CACHED_PAIRS)
	private readonly keys: SignalKeyStoreWithTransaction
	private readonly logger: ILogger

	private pnToLIDFunc?: (jids: string[]) => Promise<LIDMapping[] | undefined>
	private onMappingUpdate?: (mapping: LIDMapping) => void

	private inflightLIDLookups?: LiveMap<string, Promise<LIDMapping[] | null>>
	private inflightPNLookups?: LiveMap<string, Promise<LIDMapping[] | null>>

	/** the saves that may be changing the store right now */
	private readonly saving = new Set<SavedPairs>()
	/** what a transaction saved. The last save of a pair decides about its event */
	private stagedPairs?: WeakMap<MappingTransaction, SavedPairs>
	/** for each read that is still in use: the saves that may have changed the store since it began */
	private readonly reads = new Set<SavedPairs[]>()
	/** for each read or save that still runs: the pairs that the key store said were saved since, maybe by another account */
	private readonly reported?: Set<Member[]>
	/**
	 * PN users whose last store write failed, mapped to every LID whose reverse row may have been left behind
	 * (both new and displaced LIDs across repeated failures). Kept in a separate lazy TtlCache with the same 3-day
	 * TTL as pairs so failed-save markers are never evicted by LRU while needed, yet still expire after 3 days.
	 */
	private failedSaves?: TtlCache<Set<string>>
	/** The rows that the other direction does not confirm, and whether WhatsApp had no LID for the number either */
	private conflicts?: TtlCache<boolean>

	constructor(
		keys: SignalKeyStoreWithTransaction,
		logger: ILogger,
		pnToLIDFunc?: (jids: string[]) => Promise<LIDMapping[] | undefined>,
		onMappingUpdate?: (mapping: LIDMapping) => void
	) {
		this.keys = keys
		this.pnToLIDFunc = pnToLIDFunc
		this.onMappingUpdate = onMappingUpdate
		this.logger = logger
		if (keys.lidLayout) this.reported = new Set()
	}

	/** Call it before reading, and `reads.delete` when what was read isn't needed any more. */
	private startRead() {
		const savesSince = this.saving.size ? [...this.saving] : []
		this.reads.add(savesSince)
		return savesSince
	}

	/** Call it before reading or saving, and `reported.delete` afterwards. Only a store with `lidLayout` reports pairs. */
	private watchReports() {
		const reports: Member[] = []
		this.reported!.add(reports)
		return reports
	}

	/**
	 * Reads rows, each with the row of the other direction. A row counts only if the other one agrees.
	 */
	private async readRows(ids: string[], reverse: boolean) {
		const rows: Record<string, string | null | undefined> = await this.keys.get('lid-mapping', ids)
		// a store with `lidLayout` has both directions in one row
		if (this.reported) return rows
		const others = new Map<string, string>()
		for (const id of ids) {
			const value = rows[id]
			if (value && typeof value === 'string') others.set(id, reverse ? value : `${value}_reverse`)
			else this.conflicts?.del(id)
		}

		if (!others.size) return rows
		const back = await this.keys.get('lid-mapping', [...new Set(others.values())])
		let known = rows
		for (const [id, other] of others) {
			if (back[other] === (reverse ? id.slice(0, -'_reverse'.length) : id)) {
				this.conflicts?.del(id)
				continue
			}

			// a key store can keep what it returned
			if (known === rows) known = { ...rows }
			known[id] = undefined
			this.conflicts ??= new TtlCache<boolean>({ stdTTL: MAPPING_TTL_SECONDS })
			if (this.conflicts.get(id) === undefined) this.conflicts.set(id, false)
		}

		return known
	}

	/** Reads rows, and remembers the pairs in them that no save has changed in the meantime. */
	private async readPairs(ids: string[], reverse: boolean): Promise<Record<string, string | null | undefined>> {
		const savesSince = this.startRead()
		const reports = this.reported ? this.watchReports() : undefined
		let reread: string[] | undefined
		let stored: Record<string, string | null | undefined>
		let out: Record<string, string | null | undefined>
		try {
			stored = await this.readRows(ids, reverse)
			out = stored
			const hasOverlap = savesSince.length > 0
			const hasReports = !!reports && reports.length > 0
			const applyOverlap = (id: string, cached: string | undefined) => {
				if (cached !== undefined) {
					if (out === stored) out = { ...stored }
					out[id] = cached
				} else {
					;(reread ??= []).push(id)
				}
			}

			for (const id of ids) {
				const value = stored[id]
				if (!value || typeof value !== 'string') {
					const reqPn = reverse ? undefined : id
					const reqLid = reverse ? id.slice(0, -'_reverse'.length) : undefined
					if (hasOverlap && hasSavedUser(savesSince, reqPn, reqLid)) {
						applyOverlap(id, reverse ? this.mappingCache.getPn(reqLid!) : this.mappingCache.getLid(reqPn!))
					}

					continue
				}

				const pnUser = reverse ? value : id
				const lidUser = reverse ? id.slice(0, -'_reverse'.length) : value
				if (
					(hasOverlap && hasSavedUser(savesSince, pnUser, lidUser)) ||
					(hasReports && isReplaced(reports, pnUser, lidUser))
				) {
					// A save touched this contact while our read was in flight. Snapshot the newer cached value
					// into a copy so later evictions in this loop can't drop it, or re-read if already evicted.
					applyOverlap(id, reverse ? this.mappingCache.getPn(lidUser) : this.mappingCache.getLid(pnUser))
					continue
				}

				this.cachePair(pnUser, lidUser)
			}
		} finally {
			if (reports) this.reported!.delete(reports)
			this.reads.delete(savesSince)
		}

		if (reread?.length) {
			const fresh = await this.readRows(reread, reverse)
			for (const id of reread) {
				const value = fresh[id]
				if (value && typeof value === 'string') {
					if (out === stored) out = { ...stored }
					out[id] = value
				}
			}
		}

		return out
	}

	private getFailedSaves() {
		return (this.failedSaves ??= new TtlCache<Set<string>>({ stdTTL: MAPPING_TTL_SECONDS }))
	}

	private recordFailedLid(pnUser: string, lidUser: string) {
		const failedCache = this.getFailedSaves()
		const existing = failedCache.get(pnUser)
		if (existing) {
			existing.add(lidUser)
			failedCache.set(pnUser, existing)
		} else {
			failedCache.set(pnUser, new Set([lidUser]))
		}
	}

	private recordFailedBatch(deletions: Map<string, string> | undefined, writes: Pair[]) {
		for (const [key, expected] of deletions ?? []) {
			if (key.endsWith('_reverse')) this.recordFailedLid(expected, key.slice(0, -'_reverse'.length))
			else this.recordFailedLid(key, expected)
		}

		for (const { pnUser, lidUser } of writes) this.recordFailedLid(pnUser, lidUser)
	}

	/** Drops a PN entry together with the other direction, as half a pair would stay when the contact changes later. */
	private uncachePn(pnUser: string) {
		this.mappingCache.deleteByPn(pnUser)
	}

	private uncacheLid(lidUser: string) {
		this.mappingCache.deleteByLid(lidUser)
	}

	private uncachePair(pnUser: string, lidUser: string) {
		if (!this.mappingCache.size) return
		this.mappingCache.deleteByPn(pnUser)
		this.mappingCache.deleteByLid(lidUser)
	}

	private cachePair(pnUser: string, lidUser: string) {
		this.mappingCache.setPair(pnUser, lidUser)
	}

	private startSave(pairs: SavedPairs, ownRead: SavedPairs[]) {
		this.saving.add(pairs)
		for (const savesSince of this.reads) {
			if (savesSince !== ownRead && !savesSince.includes(pairs)) savesSince.push(pairs)
		}
	}

	async storeLIDPNMappings(
		pairs: LIDMapping[],
		options?: {
			emit?: boolean
			moveSessions?: (pairs: LIDMapping[]) => Promise<boolean>
			fresh?: boolean
			/** throws if nobody waits for the pairs any more */
			checkConnection?: () => void
		}
	): Promise<void> {
		if (pairs.length === 0) return
		// The pairs would be used from here on, even if the transaction fails. Then nobody else would find the sessions.
		if (this.reported && this.keys.isInTransaction()) {
			throw new Error('With this auth store, LIDs cannot be saved inside a key store transaction')
		}

		// Resolve conflicts before skipping cache hits. The last pair wins per PN and per LID.
		const byPn = new Map<string, Pair>()
		const byLid = new Map<string, string>()
		for (const source of pairs) {
			const { lid, pn } = source
			const reversed = isPn(lid) && isLid(pn)
			if (!reversed && !(isLid(lid) && isPn(pn))) {
				this.logger.warn(
					{ lidServer: jidDecode(lid)?.server, pnServer: jidDecode(pn)?.server },
					'Invalid LID-PN mapping'
				)
				continue
			}

			const lidDecoded = jidDecode(reversed ? pn : lid)
			const pnDecoded = jidDecode(reversed ? lid : pn)
			if (!lidDecoded || !pnDecoded) continue

			const pnUser = pnDecoded.user
			const lidUser = lidDecoded.user
			const otherPn = byLid.get(lidUser)
			if (otherPn && otherPn !== pnUser) byPn.delete(otherPn)
			const previous = byPn.get(pnUser)
			if (previous && previous.lidUser !== lidUser) byLid.delete(previous.lidUser)
			// A device-specific occurrence can be the only way a get/set store
			// knows about that companion, even if the user appears again.
			let companions = previous?.companions
			if (previous && jidDecode(previous.source.pn)?.device) (companions ??= []).push(previous.source.pn)
			byPn.set(pnUser, {
				companions,
				source: reversed ? { pn: lid, lid: pn } : source,
				pnUser,
				lidUser,
				pnServer: pnDecoded.server === 'hosted' ? 'hosted' : 's.whatsapp.net',
				lidServer: lidDecoded.server === 'hosted.lid' ? 'hosted.lid' : 'lid'
			})
			byLid.set(lidUser, pnUser)
		}

		// New pairs need both directions to find stale entries. Each user occurs at most once.
		const pending: Pair[] = []
		let insert = options?.fresh ? memberInsert(this.keys) : undefined
		// What this transaction saved counts for it, not what others saved in the meantime.
		const staged = this.saving.size ? mappingTransactions.get(this.keys)?.()?.mutations['lid-mapping'] : undefined
		const hasCache = this.mappingCache.size > 0
		const failedSaves = this.failedSaves
		for (const pair of byPn.values()) {
			const { pnUser, lidUser } = pair
			const failed = failedSaves?.size ? failedSaves.get(pnUser) : undefined
			if (hasCache || failed) {
				const lid = hasCache ? this.mappingCache.getLid(pnUser) : undefined
				const pn = hasCache ? this.mappingCache.getPn(lidUser) : undefined
				const isStaged = staged && (pnUser in staged || `${lidUser}_reverse` in staged)
				if (!isStaged && lid === lidUser && pn === pnUser && !failed) continue
				if (lid || pn || failed) insert = undefined
			}

			if (insert && (!/^\d+$/.test(pnUser) || !/^\d+$/.test(lidUser))) insert = undefined
			pending.push(pair)
		}

		if (!pending.length) return
		const only = pending.length === 1 ? pending[0] : undefined
		const saved: SavedPairs = { byPn, byLid }
		const savesSince = this.startRead()
		const reports = this.reported ? this.watchReports() : undefined

		let writes: Pair[] = []
		let known: Set<string> | undefined
		const inTransaction = this.keys.isInTransaction?.()
		// A wrapped store has no hook for the end of its transaction, so its pairs are published at once.
		const tx = inTransaction ? mappingTransactions.get(this.keys)?.() : undefined
		try {
			if (insert && pending.length >= 16) {
				this.startSave(saved, savesSince)
				known = await insert(pending)
				// nothing was saved, so nobody has to read again because of it
				if (!known) this.saving.delete(saved)
			}

			let evictPn: Set<string> | undefined
			let evictLid: Set<string> | undefined
			if (known) {
				writes = pending
			} else {
				const readKeys: string[] = []
				for (const { pnUser, lidUser } of pending) readKeys.push(pnUser, `${lidUser}_reverse`)
				let stored = await this.keys.get('lid-mapping', readKeys)
				options?.checkConnection?.()
				// A save started before rollback must not open a new transaction with the old snapshot.
				if (sealedTransaction(this.keys)) return
				// A session move immediately saves its pair. Re-read in that rare case
				// so remaps and failed saves are resolved against the committed state.
				const toMove = options?.moveSessions ? newPairs(pending, stored) : undefined
				if (toMove?.length && (await options!.moveSessions!(toMove))) {
					return await this.storeLIDPNMappings(pairs, { ...options, moveSessions: undefined })
				}

				if (toMove?.length && sealedTransaction(this.keys)) return

				// Stale key to the value it must still hold for deletion to be safe.
				let deletions: Map<string, string> | undefined
				const compare = () => {
					writes = []
					deletions?.clear()
					const hasCache = this.mappingCache.size > 0
					const failedCache = this.failedSaves
					for (const pair of pending) {
						const { pnUser, lidUser } = pair
						const savedLid = stored[pnUser]
						const savedPn = stored[`${lidUser}_reverse`]
						const cachedLid = hasCache ? this.mappingCache.getLid(pnUser) : undefined
						const cachedPn = hasCache ? this.mappingCache.getPn(lidUser) : undefined
						const failed = failedCache?.size ? failedCache.get(pnUser) : undefined

						// A failed write may have left the cache and store pointing to different users.
						if (failed) {
							for (const failedLid of failed) {
								if (failedLid !== lidUser) (deletions ??= new Map()).set(`${failedLid}_reverse`, pnUser)
							}
						}

						let stale = false
						if (cachedLid && cachedLid !== lidUser) {
							;(deletions ??= new Map()).set(`${cachedLid}_reverse`, pnUser)
							;(evictLid ??= new Set()).add(cachedLid)
							stale = true
						}

						if (savedLid && savedLid !== lidUser) {
							;(deletions ??= new Map()).set(`${savedLid}_reverse`, pnUser)
							;(evictLid ??= new Set()).add(savedLid)
							stale = true
						}

						if (cachedPn && cachedPn !== pnUser) {
							;(deletions ??= new Map()).set(cachedPn, lidUser)
							;(evictPn ??= new Set()).add(cachedPn)
							stale = true
						}

						if (savedPn && savedPn !== pnUser) {
							;(deletions ??= new Map()).set(savedPn, lidUser)
							;(evictPn ??= new Set()).add(savedPn)
							stale = true
						}

						// A crash can leave only one direction in stores that save record by record, so both must be there.
						const isSaved = savedLid === lidUser && savedPn === pnUser
						if (!stale && isSaved && !failed) {
							const isOutdated = savesSince.length > 0 && hasSavedUser(savesSince, pnUser, lidUser)
							if (!inTransaction && !isOutdated && !(reports?.length && isReplaced(reports, pnUser, lidUser))) {
								this.mappingCache.setPair(pnUser, lidUser)
							}

							continue
						}

						writes.push(pair)
					}
				}

				// Pairs that are saved already need no lock, so messages don't wait for each other here.
				if (!overlapsSaves(savesSince, only, byPn, byLid)) {
					compare()
					if (!writes.length) return
				}

				let stopped: { error: unknown } | undefined
				try {
					await this.keys.transaction(async () => {
						// Only one save has this lock. If another one changed these contacts since the read, read them again.
						if (overlapsSaves(savesSince, only, byPn, byLid)) {
							stored = await this.keys.get('lid-mapping', readKeys)
							compare()
							if (!writes.length) return
						}

						const batchData: Record<string, string | null> = {}
						// Only remove a stale entry that still points back.
						if (deletions?.size) {
							const verify = await this.keys.get('lid-mapping', [...deletions.keys()])
							for (const [key, expected] of deletions) {
								if (verify[key] === expected) batchData[key] = null
							}
						}

						// The lock and the reads may have waited past the end of the socket. That is no failed save, so the
						// transaction ends normally.
						if (options?.checkConnection) {
							try {
								options.checkConnection()
							} catch (error) {
								stopped = { error }
								return
							}
						}

						// An assignment in this batch takes precedence over a deletion.
						for (const { pnUser, lidUser } of writes) {
							batchData[pnUser] = lidUser
							batchData[`${lidUser}_reverse`] = pnUser
						}

						this.logger.trace({ count: writes.length }, 'storing pn mappings')
						if (tx) {
							// too late, the transaction no longer takes writes
							if (tx.sealed) return
							if (evictPn) for (const pn of evictPn) this.uncachePn(pn)
							if (evictLid) for (const lid of evictLid) this.uncacheLid(lid)
							this.publishAfter(tx, writes, savesSince, options?.emit, deletions)
						} else this.startSave(saved, savesSince)

						await this.keys.set({ 'lid-mapping': batchData })
					}, 'lid-mapping')
				} catch (err) {
					// Record every LID whose reverse row may have been left behind (both displaced and new)
					// so eviction before retry cannot strand an old reverse row.
					this.recordFailedBatch(deletions, writes)
					throw err
				}

				if (stopped) throw stopped.error
			}

			// The other direction may belong to a save of another contact, which `overlapsSaves` doesn't see.
			if (evictPn) for (const pn of evictPn) this.uncachePn(pn)
			if (evictLid) for (const lid of evictLid) this.uncacheLid(lid)

			if (tx) return
		} finally {
			this.saving.delete(saved)
			this.reads.delete(savesSince)
			if (reports) this.reported!.delete(reports)
		}

		this.publish(writes, known, saved.hasSuperseded, options?.emit, reports)
	}

	/** Registered before the write, as the transaction may end while the write returns. */
	private publishAfter(
		tx: MappingTransaction,
		writes: Pair[],
		ownRead: SavedPairs[],
		emit?: boolean,
		deletions?: Map<string, string>
	) {
		const staged = (this.stagedPairs ??= new WeakMap())
		let saved = staged.get(tx)
		if (!saved) {
			staged.set(tx, (saved = { byPn: new Map(), byLid: new Map(), staged: tx }))
			;(tx.onEnd ??= []).push((committed, saveFailed) => this.endStaged(tx, saved!, committed, saveFailed))
		}

		if (deletions?.size) {
			const merged = (saved.deletions ??= new Map())
			for (const [key, expected] of deletions) merged.set(key, expected)
		}

		// The transaction can read its own rows. Other callers must still see the committed pair.
		for (const pair of writes) {
			this.uncachePair(pair.pnUser, pair.lidUser)
			pair.emit = emit
			const previous = saved.byPn.get(pair.pnUser)
			if (previous && saved.byLid.get(previous.lidUser) === pair.pnUser) {
				saved.byLid.delete(previous.lidUser)
				if (previous.lidUser !== pair.lidUser) {
					;(saved.deletions ??= new Map()).set(`${previous.lidUser}_reverse`, pair.pnUser)
				}
			}

			saved.byPn.set(pair.pnUser, pair)
			saved.byLid.set(pair.lidUser, pair.pnUser)
		}

		this.startSave(saved, ownRead)
	}

	private endStaged(tx: MappingTransaction, saved: SavedPairs, committed: boolean, saveFailed: boolean) {
		this.saving.delete(saved)
		const rows = tx.mutations['lid-mapping']
		if (!rows || (!committed && !saveFailed)) return
		// Somebody else may have saved a pair whose row this transaction removed.
		for (const id in rows) {
			const lidUser = id.endsWith('_reverse') ? id.slice(0, -'_reverse'.length) : undefined
			// Saves that ran side by side in it can leave a row of a pair that it replaced again.
			const user = lidUser === undefined ? saved.byPn.get(id)?.lidUser : saved.byLid.get(lidUser)
			if (rows[id] !== null && rows[id] === user) continue
			if (lidUser === undefined) this.uncachePn(id)
			else this.uncacheLid(lidUser)
			if (this.saving.size) {
				if (lidUser === undefined) this.supersede(id, undefined, false)
				else this.supersede(undefined, lidUser, false)
			}
		}

		// Another save in this transaction may have replaced the pair again.
		const final: Pair[] = []
		for (const pair of saved.byPn.values()) {
			if (rows[pair.pnUser] === pair.lidUser && rows[`${pair.lidUser}_reverse`] === pair.pnUser) final.push(pair)
		}

		if (committed) return this.publish(final, undefined, saved.hasSuperseded)
		for (const { pnUser, lidUser } of final) this.uncachePair(pnUser, lidUser)
		this.recordFailedBatch(saved.deletions, final)
	}

	private markSuperseded(
		other: SavedPairs,
		user: string | undefined,
		pnUser: string | undefined,
		lidUser: string | undefined,
		isReported: boolean
	) {
		if (user === undefined) return
		const pair = other.byPn.get(user)
		if (!pair) return
		other.hasSuperseded = true
		if (pair.pnUser !== pnUser || pair.lidUser !== lidUser) pair.superseded = 'unreported'
		else if (isReported) pair.superseded = 'reported'
		else pair.superseded ??= 'unreported'
	}

	/** A store may finish an older write after acknowledging a newer one. */
	private supersede(pnUser: string | undefined, lidUser: string | undefined, isReported: boolean) {
		for (const other of this.saving) {
			// a transaction that has not started to commit will be the newer one
			if (other.staged && !other.staged.sealed) continue
			this.markSuperseded(other, pnUser, pnUser, lidUser, isReported)
			if (lidUser !== undefined) {
				const otherPn = other.byLid.get(lidUser)
				if (otherPn !== pnUser) this.markSuperseded(other, otherPn, pnUser, lidUser, isReported)
			}
		}
	}

	private publish(saved: Pair[], known?: Set<string>, hasSuperseded?: boolean, emit?: boolean, reports?: Member[]) {
		let writes: Pair[]
		if (hasSuperseded) {
			writes = []
			const unsure: Pair[] = []
			for (const pair of saved) {
				if (!pair.superseded) {
					writes.push(pair)
					continue
				}

				// Both commits overlapped, so only the store knows which one was last.
				this.uncachePair(pair.pnUser, pair.lidUser)
				const shouldEmit = (emit ?? pair.emit) !== false
				if (pair.superseded !== 'reported' && shouldEmit && !known?.has(pair.pnUser)) unsure.push(pair)
			}

			if (unsure.length && this.onMappingUpdate) void runOutsideContext(() => this.reportStored(unsure))
		} else {
			writes = saved
		}

		if (this.saving.size) {
			for (const pair of writes) {
				this.supersede(pair.pnUser, pair.lidUser, (emit ?? pair.emit) !== false && !known?.has(pair.pnUser))
			}
		}

		const hasReports = !!reports && reports.length > 0
		for (const { pnUser, lidUser } of writes) {
			this.failedSaves?.del(pnUser)
			this.conflicts?.del(pnUser)
			this.conflicts?.del(`${lidUser}_reverse`)
			// The pair of another account may have been saved after this one, so the next lookup asks the store.
			if (hasReports && isReplaced(reports, pnUser, lidUser)) this.uncachePair(pnUser, lidUser)
			else this.cachePair(pnUser, lidUser)
		}

		if (this.onMappingUpdate && emit !== false) {
			for (const pair of writes) {
				if (pair.emit !== false && !known?.has(pair.pnUser)) this.report(pair)
			}
		}
	}

	private report({ pnUser, lidUser, pnServer, lidServer }: Pair) {
		try {
			this.onMappingUpdate?.({ lid: `${lidUser}@${lidServer}`, pn: `${pnUser}@${pnServer}` })
		} catch (err) {
			// the pair is saved, so a failing listener must not fail the caller
			this.logger.error({ err }, 'LID mapping listener failed')
		}
	}

	/** Reports the pairs that the store has after all. */
	private async reportStored(pairs: Pair[]) {
		const savesSince = this.startRead()
		const changed: Pair[] = []
		try {
			const ids = pairs.flatMap(({ pnUser, lidUser }) => [pnUser, `${lidUser}_reverse`])
			const stored = await this.keys.get('lid-mapping', ids)
			// A save that ended during the read may have replaced a pair and reported that already.
			const ended = savesSince.filter(save => !this.saving.has(save))
			for (const pair of pairs) {
				if (stored[pair.pnUser] !== pair.lidUser || stored[`${pair.lidUser}_reverse`] !== pair.pnUser) continue
				if (hasSavedUser(ended, pair.pnUser, pair.lidUser)) {
					changed.push(pair)
					continue
				}

				this.supersede(pair.pnUser, pair.lidUser, true)
				this.report(pair)
			}
		} catch (err) {
			this.logger.warn({ err }, 'could not read saved LID mappings to report them')
		} finally {
			this.reads.delete(savesSince)
		}

		if (changed.length) await this.reportStored(changed)
	}

	async getLIDForPN(pn: string, options?: { useUSync?: boolean }): Promise<string | null> {
		return (await this.getLIDsForPNs([pn], options))?.[0]?.lid || null
	}

	async getLIDsForPNs(pns: string[], options?: { useUSync?: boolean }): Promise<LIDMapping[] | null> {
		if (pns.length === 0) return null
		// Sharing the pending answer would expose the transaction's rows even without caching them.
		if (this.keys.isInTransaction?.()) return this._getLIDsForPNsImpl(pns, options?.useUSync !== false, true)

		const sortedPns = pns.length === 1 ? pns : [...new Set(pns)].sort()
		const users = sortedPns.length === 1 ? sortedPns[0] : sortedPns.join(',')
		const cacheKey = `${options?.useUSync === false ? 'local:' : 'lookup:'}${users}`

		const inflightMap = (this.inflightLIDLookups ??= new LiveMap())
		const inflight = inflightMap.get(cacheKey)
		if (inflight) {
			this.logger.trace({ count: sortedPns.length }, 'coalescing getLIDsForPNs request')
			return inflight
		}

		const promise = this._getLIDsForPNsImpl(pns, options?.useUSync !== false)
		inflightMap.set(cacheKey, promise)

		try {
			return await promise
		} finally {
			inflightMap.delete(cacheKey)
		}
	}

	private resolveLIDPair(pn: string, decoded: NonNullable<ReturnType<typeof jidDecode>>, lidUser: string) {
		const normalizedLidUser = lidUser.toString()
		if (!normalizedLidUser) {
			this.logger.warn('Invalid or empty LID user for PN')
			return false
		}

		// Push the PN device ID to the LID to maintain device separation
		const pnDevice = decoded.device !== undefined ? decoded.device : 0
		const deviceSpecificLid = `${normalizedLidUser}${!!pnDevice ? `:${pnDevice}` : ``}@${
			decoded.server === 'hosted' ? 'hosted.lid' : 'lid'
		}`

		this.logger.trace({ device: pnDevice, server: decoded.server }, 'resolved LID for PN')
		return { lid: deviceSpecificLid, pn }
	}

	private async _getLIDsForPNsImpl(
		pns: string[],
		useUSync: boolean,
		inTransaction?: boolean
	): Promise<LIDMapping[] | null> {
		let usyncFetch: { [_: string]: number[] } | undefined
		const staged = inTransaction && this.saving.size && mappingTransactions.get(this.keys)?.()?.mutations['lid-mapping']
		let successfulPairs: { [_: string]: LIDMapping } | undefined
		let pending: Array<{ pn: string; pnUser: string; decoded: NonNullable<ReturnType<typeof jidDecode>> }> | undefined

		for (const pn of pns) {
			if (!isPn(pn)) continue

			const decoded = jidDecode(pn)
			if (!decoded) continue

			const pnUser = decoded.user
			const cached = staged && pnUser in staged ? staged[pnUser] : this.mappingCache.getLid(pnUser)
			if (cached && typeof cached === 'string') {
				const pair = this.resolveLIDPair(pn, decoded, cached)
				if (!pair) {
					this.logger.warn('Invalid LID-PN entry (pair not resolved)')
					continue
				}

				if (pns.length === 1) return [pair]
				;(successfulPairs ??= {})[pn] = pair
				continue
			}

			;(pending ??= []).push({ pn, pnUser, decoded })
		}

		if (pending?.length) {
			const pnUsers = pending.length === 1 ? [pending[0]!.pnUser] : [...new Set(pending.map(item => item.pnUser))]
			// The transaction has its own cache. Its rows can be uncommitted or older than a later save.
			const stored = inTransaction ? await this.readRows(pnUsers, false) : await this.readPairs(pnUsers, false)
			for (const { pn, pnUser, decoded } of pending) {
				const cached = (!inTransaction && this.mappingCache.getLid(pnUser)) || stored[pnUser]
				if (cached && typeof cached === 'string') {
					const pair = this.resolveLIDPair(pn, decoded, cached)
					if (!pair) {
						this.logger.warn('Invalid LID-PN entry (pair not resolved)')
						continue
					}

					if (pns.length === 1) return [pair]
					;(successfulPairs ??= {})[pn] = pair
				} else if (useUSync && !this.conflicts?.get(pnUser)) {
					const device = decoded.device || 0
					this.logger.trace({ device, server: decoded.server }, 'no cached LID mapping for PN; fetching via USync')
					let normalizedPn = jidNormalizedUser(pn)
					if (isHostedPnUser(normalizedPn)) {
						normalizedPn = `${pnUser}@s.whatsapp.net`
					}

					usyncFetch ??= {}
					if (!usyncFetch[normalizedPn]) {
						usyncFetch[normalizedPn] = [device]
					} else {
						usyncFetch[normalizedPn]?.push(device)
					}
				}
			}
		}

		if (useUSync && usyncFetch) {
			const usyncPns = Object.keys(usyncFetch)
			if (usyncPns.length > 0) {
				const result = await this.pnToLIDFunc?.(usyncPns)
				// Only an answer without a LID is not asked for again. A LID counts once it is saved.
				if (result && this.conflicts?.size) {
					const answered = new Set(result.map(({ pn }) => jidDecode(pn)?.user))
					for (const pn of usyncPns) {
						const { user } = jidDecode(pn)!
						if (!answered.has(user) && this.conflicts.get(user) === false) this.conflicts.set(user, true)
					}
				}

				if (result && result.length > 0) {
					// The server response can arrive after the transaction that started the lookup.
					// A store with `lidLayout` takes no LIDs inside one that is still open. The answer is right without that.
					const canSave = !this.keys.lidLayout || !inTransaction || !!sealedTransaction(this.keys)
					if (canSave) await afterTransaction(this.keys, () => this.storeLIDPNMappings(result))()
					for (const pair of result) {
						const pnDecoded = jidDecode(pair.pn)
						const pnUser = pnDecoded?.user
						if (!pnUser) continue
						const lidUser = jidDecode(pair.lid)?.user
						if (!lidUser) continue

						for (const device of usyncFetch[pair.pn]!) {
							const deviceSpecificLid = `${lidUser}${!!device ? `:${device}` : ``}@${device === WADeviceId.COEXISTENCE ? 'hosted.lid' : 'lid'}`

							this.logger.trace(
								{ device, server: device === WADeviceId.COEXISTENCE ? 'hosted' : 's.whatsapp.net' },
								'resolved LID for PN via USync'
							)

							const deviceSpecificPn = `${pnUser}${!!device ? `:${device}` : ``}@${device === WADeviceId.COEXISTENCE ? 'hosted' : 's.whatsapp.net'}`

							;(successfulPairs ??= {})[deviceSpecificPn] = { lid: deviceSpecificLid, pn: deviceSpecificPn }
						}
					}
				} else {
					this.logger.warn('USync fetch yielded no results for pending PNs')
				}
			}
		}

		if (!successfulPairs) return null
		const pairs = Object.values(successfulPairs)
		return pairs.length ? pairs : null
	}

	async getPNForLID(lid: string): Promise<string | null> {
		return (await this.getPNsForLIDs([lid]))?.[0]?.pn || null
	}

	async getPNsForLIDs(lids: string[]): Promise<LIDMapping[] | null> {
		if (lids.length === 0) return null
		if (this.keys.isInTransaction?.()) return this._getPNsForLIDsImpl(lids, true)

		const sortedLids = lids.length === 1 ? lids : [...new Set(lids)].sort()
		const cacheKey = sortedLids.length === 1 ? (sortedLids[0] ?? '') : sortedLids.join(',')

		const inflightMap = (this.inflightPNLookups ??= new LiveMap())
		const inflight = inflightMap.get(cacheKey)
		if (inflight) {
			this.logger.trace({ count: sortedLids.length }, 'coalescing getPNsForLIDs request')
			return inflight
		}

		const promise = this._getPNsForLIDsImpl(lids)
		inflightMap.set(cacheKey, promise)

		try {
			return await promise
		} finally {
			inflightMap.delete(cacheKey)
		}
	}

	private resolvePNPair(lid: string, decoded: NonNullable<ReturnType<typeof jidDecode>>, pnUser: string) {
		const lidDevice = decoded.device !== undefined ? decoded.device : 0
		const pnJid = `${pnUser}:${lidDevice}@${
			decoded.domainType === WAJIDDomains.HOSTED_LID ? 'hosted' : 's.whatsapp.net'
		}`

		this.logger.trace({ device: lidDevice, server: decoded.server }, 'resolved reverse PN mapping for LID')
		return { lid, pn: pnJid }
	}

	private async _getPNsForLIDsImpl(lids: string[], inTransaction?: boolean): Promise<LIDMapping[] | null> {
		const staged = inTransaction && this.saving.size && mappingTransactions.get(this.keys)?.()?.mutations['lid-mapping']
		let successfulPairs: { [_: string]: LIDMapping } | undefined
		let pending: Array<{ lid: string; lidUser: string; decoded: NonNullable<ReturnType<typeof jidDecode>> }> | undefined

		for (const lid of lids) {
			if (!isLid(lid)) continue

			const decoded = jidDecode(lid)
			if (!decoded) continue

			const lidUser = decoded.user
			const cached =
				staged && `${lidUser}_reverse` in staged ? staged[`${lidUser}_reverse`] : this.mappingCache.getPn(lidUser)
			if (cached && typeof cached === 'string') {
				const pair = this.resolvePNPair(lid, decoded, cached)
				if (lids.length === 1) return [pair]
				;(successfulPairs ??= {})[lid] = pair
				continue
			}

			;(pending ??= []).push({ lid, lidUser, decoded })
		}

		if (pending?.length) {
			const reverseKeys =
				pending.length === 1
					? [`${pending[0]!.lidUser}_reverse`]
					: [...new Set(pending.map(item => `${item.lidUser}_reverse`))]
			const stored = inTransaction ? await this.readRows(reverseKeys, true) : await this.readPairs(reverseKeys, true)

			let missingCount = 0
			for (const { lid, lidUser, decoded } of pending) {
				const pnUser = (!inTransaction && this.mappingCache.getPn(lidUser)) || stored[`${lidUser}_reverse`]
				if (pnUser && typeof pnUser === 'string') {
					const pair = this.resolvePNPair(lid, decoded, pnUser)
					if (lids.length === 1) return [pair]
					;(successfulPairs ??= {})[lid] = pair
				} else {
					missingCount++
				}
			}

			if (missingCount) {
				this.logger.trace({ count: missingCount, requested: lids.length }, 'no reverse PN mapping found for LID')
			}
		}

		if (!successfulPairs) return null
		const pairs = Object.values(successfulPairs)
		return pairs.length ? pairs : null
	}

	/**
	 * Close the cache and release resources
	 */
	close(): void {
		this.mappingCache.close()
		this.failedSaves?.close()
		this.failedSaves = undefined
		this.conflicts?.close()
		this.conflicts = undefined
	}
}

// Capture the implementations at load time. Applications can replace either method.
const storeMappings = LIDMappingStore.prototype.storeLIDPNMappings
const readMappings = LIDMappingStore.prototype.getLIDsForPNs
export const storesMemberPairs = (store: LIDMappingStore) =>
	store.storeLIDPNMappings === storeMappings && store.getLIDsForPNs === readMappings

/**
 * Whether the last lookup of a user found a row that the other direction does not confirm.
 *
 * Not a method: apps can make a signal repository of their own, and its mapping store would lack it.
 * @internal
 */
export const hasConflictingRows = (store: LIDMappingStore, jid: string) =>
	store['conflicts']?.get(`${jidDecode(jid)?.user}${isLid(jid) ? '_reverse' : ''}`) !== undefined

/**
 * Drops a pair from the cache of a mapping store, so that the key store is asked for it again.
 *
 * Not a method: apps can make a signal repository of their own, and its mapping store would lack it.
 *
 * @internal
 */
export const forgetLidPair = (store: LIDMappingStore, pnUser: string, lidUser: string): void => {
	store['uncachePair'](pnUser, lidUser)
	store['failedSaves']?.del(pnUser)
}

/**
 * Drops what the cache of a mapping store says against a pair that was saved, maybe by another account.
 *
 * @internal
 */
export const keepOnlyLidPair = (store: LIDMappingStore, pnUser: string, lidUser: string): void => {
	if (store['reported']) {
		for (const reports of store['reported']) reports.push({ pnUser, lidUser })
	}

	const cache = store['mappingCache']
	const lid = cache.getLid(pnUser)
	const pn = cache.getPn(lidUser)
	if (lid !== undefined && lid !== lidUser) forgetLidPair(store, pnUser, lid)
	if (pn !== undefined && pn !== pnUser) forgetLidPair(store, pn, lidUser)
}
