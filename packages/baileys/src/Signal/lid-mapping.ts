import type { LIDMapping, SignalKeyStoreWithTransaction } from '../Types'
import { afterTransaction, runOutsideContext, sealedTransaction } from '../Utils/async-context'
import { LiveMap } from '../Utils/live-map'
import type { ILogger } from '../Utils/logger'
import { type MappingTransaction, mappingTransactions, type Member, memberInsert } from '../Utils/member-pairs'
import { TtlCache } from '../Utils/ttl-cache'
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

const hasSavedUser = (saves: Iterable<SavedPairs>, pnUser: string, lidUser: string) => {
	for (const save of saves) {
		if (save.byPn.has(pnUser) || save.byLid.has(lidUser) || changesRow(save, pnUser, lidUser)) return true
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

export class LIDMappingStore {
	private readonly mappingCache = new TtlCache<string>({
		stdTTL: 3 * 24 * 60 * 60, // 3 days
		updateAgeOnGet: true
	})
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
	/** true once any save has failed and left a `failed:` marker in `mappingCache` */
	private hasFailed = false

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

	/** Reads rows, and remembers the pairs in them that no save has changed in the meantime. */
	private async readPairs(ids: string[], reverse: boolean) {
		const savesSince = this.startRead()
		const reports = this.reported ? this.watchReports() : undefined
		try {
			const stored = await this.keys.get('lid-mapping', ids)
			const hasOverlap = savesSince.length > 0
			const hasReports = !!reports && reports.length > 0
			for (const id of ids) {
				const value = stored[id]
				if (!value || typeof value !== 'string') continue
				const pnUser = reverse ? value : id
				const lidUser = reverse ? id.slice(0, -'_reverse'.length) : value
				if (hasOverlap && hasSavedUser(savesSince, pnUser, lidUser)) continue
				if (hasReports && isReplaced(reports, pnUser, lidUser)) continue
				this.cachePair(pnUser, lidUser)
			}

			return stored
		} finally {
			if (reports) this.reported!.delete(reports)
			this.reads.delete(savesSince)
		}
	}

	/** Drops an entry together with the other direction, as half a pair would stay when the contact changes later. */
	private uncacheKey(key: string) {
		const other = this.mappingCache.get(key)
		if (other === undefined) return
		this.mappingCache.del(key)
		if (other) this.mappingCache.del(key.startsWith('pn:') ? `lid:${other}` : `pn:${other}`)
	}

	private uncachePair(pnUser: string, lidUser: string) {
		if (!this.mappingCache.size) return
		this.uncacheKey(`pn:${pnUser}`)
		this.uncacheKey(`lid:${lidUser}`)
	}

	private cachePair(pnUser: string, lidUser: string) {
		const pnKey = `pn:${pnUser}`
		const lidKey = `lid:${lidUser}`
		if (this.mappingCache.size) {
			const oldLid = this.mappingCache.get(pnKey)
			if (oldLid && oldLid !== lidUser) this.mappingCache.del(`lid:${oldLid}`)
			const oldPn = this.mappingCache.get(lidKey)
			if (oldPn && oldPn !== pnUser) this.mappingCache.del(`pn:${oldPn}`)
		}

		this.mappingCache.set(pnKey, lidUser)
		this.mappingCache.set(lidKey, pnUser)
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
		for (const pair of byPn.values()) {
			const { pnUser, lidUser } = pair
			if (this.mappingCache.size) {
				const lid = this.mappingCache.get(`pn:${pnUser}`)
				const pn = this.mappingCache.get(`lid:${lidUser}`)
				const failed = this.hasFailed ? this.mappingCache.get(`failed:${pnUser}`) : undefined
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

			let cacheEvictions: Set<string> | undefined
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
					for (const pair of pending) {
						const { pnUser, lidUser } = pair
						const savedLid = stored[pnUser]
						const savedPn = stored[`${lidUser}_reverse`]
						const cachedLid = hasCache ? this.mappingCache.get(`pn:${pnUser}`) : undefined
						const cachedPn = hasCache ? this.mappingCache.get(`lid:${lidUser}`) : undefined
						const failed = this.hasFailed ? this.mappingCache.get(`failed:${pnUser}`) : undefined

						// A failed write may have left the cache and store pointing to different users.
						if (failed && failed !== lidUser) (deletions ??= new Map()).set(`${failed}_reverse`, pnUser)
						let stale = false
						if (cachedLid && cachedLid !== lidUser) {
							;(deletions ??= new Map()).set(`${cachedLid}_reverse`, pnUser)
							;(cacheEvictions ??= new Set()).add(`lid:${cachedLid}`)
							stale = true
						}

						if (savedLid && savedLid !== lidUser) {
							;(deletions ??= new Map()).set(`${savedLid}_reverse`, pnUser)
							;(cacheEvictions ??= new Set()).add(`lid:${savedLid}`)
							stale = true
						}

						if (cachedPn && cachedPn !== pnUser) {
							;(deletions ??= new Map()).set(cachedPn, lidUser)
							;(cacheEvictions ??= new Set()).add(`pn:${cachedPn}`)
							stale = true
						}

						if (savedPn && savedPn !== pnUser) {
							;(deletions ??= new Map()).set(savedPn, lidUser)
							;(cacheEvictions ??= new Set()).add(`pn:${savedPn}`)
							stale = true
						}

						// A crash can leave only one direction in stores that save record by record, so both must be there.
						const isSaved = savedLid === lidUser && savedPn === pnUser
						if (!stale && isSaved && !failed) {
							const isOutdated = savesSince.length > 0 && hasSavedUser(savesSince, pnUser, lidUser)
							if (!inTransaction && !isOutdated && !(reports?.length && isReplaced(reports, pnUser, lidUser))) {
								this.mappingCache.set(`pn:${pnUser}`, lidUser)
								this.mappingCache.set(`lid:${lidUser}`, pnUser)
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
							if (cacheEvictions) for (const key of cacheEvictions) this.uncacheKey(key)
							this.publishAfter(tx, writes, savesSince, options?.emit)
						} else this.startSave(saved, savesSince)

						await this.keys.set({ 'lid-mapping': batchData })
					}, 'lid-mapping')
				} catch (err) {
					this.hasFailed = true
					// A lookup may drop the cached LID of a contact that lost its row, but the next save must remove the other row.
					const displaced = [...(deletions ?? [])].filter(
						([key]) => !key.endsWith('_reverse') && !this.mappingCache.get(`failed:${key}`)
					)
					for (const [pnUser, lidUser] of displaced) this.mappingCache.set(`failed:${pnUser}`, lidUser)
					for (const { pnUser, lidUser } of writes) this.mappingCache.set(`failed:${pnUser}`, lidUser)
					throw err
				}

				if (stopped) throw stopped.error
			}

			// The other direction may belong to a save of another contact, which `overlapsSaves` doesn't see.
			if (cacheEvictions) for (const key of cacheEvictions) this.uncacheKey(key)

			if (tx) return
		} finally {
			this.saving.delete(saved)
			this.reads.delete(savesSince)
			if (reports) this.reported!.delete(reports)
		}

		this.publish(writes, known, saved.hasSuperseded, options?.emit, reports)
	}

	/** Registered before the write, as the transaction may end while the write returns. */
	private publishAfter(tx: MappingTransaction, writes: Pair[], ownRead: SavedPairs[], emit?: boolean) {
		const staged = (this.stagedPairs ??= new WeakMap())
		let saved = staged.get(tx)
		if (!saved) {
			staged.set(tx, (saved = { byPn: new Map(), byLid: new Map(), staged: tx }))
			;(tx.onEnd ??= []).push((committed, saveFailed) => this.endStaged(tx, saved!, committed, saveFailed))
		}

		// The transaction can read its own rows. Other callers must still see the committed pair.
		for (const pair of writes) {
			this.uncachePair(pair.pnUser, pair.lidUser)
			pair.emit = emit
			const previous = saved.byPn.get(pair.pnUser)
			if (previous && saved.byLid.get(previous.lidUser) === pair.pnUser) saved.byLid.delete(previous.lidUser)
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
			this.uncacheKey(lidUser === undefined ? `pn:${id}` : `lid:${lidUser}`)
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
		this.hasFailed = true
		for (const { pnUser, lidUser } of final) {
			// Nobody knows what was saved.
			this.uncachePair(pnUser, lidUser)
			this.mappingCache.set(`failed:${pnUser}`, lidUser)
		}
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
			if (this.hasFailed) this.mappingCache.del(`failed:${pnUser}`)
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
			this.logger.trace(`Coalescing getLIDsForPNs request for ${sortedPns.length} PNs`)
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

		this.logger.trace(`getLIDForPN: ${pn} → ${deviceSpecificLid} (user mapping with device ${pnDevice})`)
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
			const cached = staged && pnUser in staged ? staged[pnUser] : this.mappingCache.get(`pn:${pnUser}`)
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
			const stored = inTransaction ? await this.keys.get('lid-mapping', pnUsers) : await this.readPairs(pnUsers, false)
			for (const { pn, pnUser, decoded } of pending) {
				const cached = (!inTransaction && this.mappingCache.get(`pn:${pnUser}`)) || stored[pnUser]
				if (cached && typeof cached === 'string') {
					const pair = this.resolveLIDPair(pn, decoded, cached)
					if (!pair) {
						this.logger.warn('Invalid LID-PN entry (pair not resolved)')
						continue
					}

					if (pns.length === 1) return [pair]
					;(successfulPairs ??= {})[pn] = pair
				} else if (useUSync) {
					this.logger.trace(`No LID mapping found for PN user ${pnUser}; batch getting from USync`)
					const device = decoded.device || 0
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
								`getLIDForPN: USYNC success for ${pair.pn} → ${deviceSpecificLid} (user mapping with device ${device})`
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
			this.logger.trace(`Coalescing getPNsForLIDs request for ${sortedLids.length} LIDs`)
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

		this.logger.trace(`Found reverse mapping: ${lid} → ${pnJid}`)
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
				staged && `${lidUser}_reverse` in staged
					? staged[`${lidUser}_reverse`]
					: this.mappingCache.get(`lid:${lidUser}`)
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
			const stored = inTransaction
				? await this.keys.get('lid-mapping', reverseKeys)
				: await this.readPairs(reverseKeys, true)

			for (const { lid, lidUser, decoded } of pending) {
				const pnUser = (!inTransaction && this.mappingCache.get(`lid:${lidUser}`)) || stored[`${lidUser}_reverse`]
				if (pnUser && typeof pnUser === 'string') {
					const pair = this.resolvePNPair(lid, decoded, pnUser)
					if (lids.length === 1) return [pair]
					;(successfulPairs ??= {})[lid] = pair
				} else {
					this.logger.trace(`No reverse mapping found for LID user: ${lidUser}`)
				}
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
	}
}

// Capture the implementations at load time. Applications can replace either method.
const storeMappings = LIDMappingStore.prototype.storeLIDPNMappings
const readMappings = LIDMappingStore.prototype.getLIDsForPNs
export const storesMemberPairs = (store: LIDMappingStore) =>
	store.storeLIDPNMappings === storeMappings && store.getLIDsForPNs === readMappings

/**
 * Drops a pair from the cache of a mapping store, so that the key store is asked for it again.
 *
 * Not a method: apps can make a signal repository of their own, and its mapping store would lack it.
 *
 * @internal
 */
export const forgetLidPair = (store: LIDMappingStore, pnUser: string, lidUser: string): void => {
	store['uncachePair'](pnUser, lidUser)
	store['mappingCache'].del(`failed:${pnUser}`)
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
	const lid = cache.get(`pn:${pnUser}`)
	const pn = cache.get(`lid:${lidUser}`)
	if (lid !== undefined && lid !== lidUser) forgetLidPair(store, pnUser, lid)
	if (pn !== undefined && pn !== pnUser) forgetLidPair(store, pn, lidUser)
}
