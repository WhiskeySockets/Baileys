import type { LIDMapping, RecordRef, SignalKeyStoreWithTransaction } from '../Types'
import { LockWaitError } from '../Utils/lock-manager'
import type { ILogger } from '../Utils/logger'
import { TtlCache } from '../Utils/ttl-cache'
import {
	isHostedLidUser,
	isHostedPnUser,
	isLidUser,
	isPnUser,
	jidDecode,
	jidNormalizedUser,
	WAJIDDomains
} from '../WABinary'

const isLid = (jid: string) => isLidUser(jid) || isHostedLidUser(jid)
const isPn = (jid: string) => isPnUser(jid) || isHostedPnUser(jid)

/**
 * A phone number whose sessions go to a LID. `devices` are moved even if no list has them. With `paired`, only if the
 * two still belong together once the sessions are locked.
 */
export type SessionMoveTarget = { pnUser: string; lidUser: string; devices: number[]; paired?: boolean }

/**
 * Moves sessions, and calls `savePairs` in the same transaction with the contacts it moves. Gives those it could not
 * move, with the reason; the others are saved.
 */
export type MoveSessions = (
	targets: SessionMoveTarget[],
	savePairs: (pnUsers: string[]) => Promise<void>
) => Promise<ReadonlyMap<string, unknown>>

/** The lock for writing pairs, as a record. The same one as `keys.transaction(work, 'lid-mapping')` takes. */
export const LID_MAPPING_LOCK = { type: '__legacy__', id: 'lid-mapping' } as unknown as RecordRef

type SessionMove = {
	pnUser: string
	lidUser: string
	/** the devices whose sessions were looked for */
	devices: ReadonlySet<string>
	/** settles once the moved sessions can be used; unset after that */
	saving?: Promise<void>
	/** The move is saved. One inside a transaction of the caller can still be undone when it can be used already. */
	saved?: boolean
	/** The saves that give the LID to another phone number. This one no longer counts then, unless they are undone. */
	lostTo: Set<object>
	/** the one before, which still holds if this one fails; unset once this one is saved */
	previous?: SessionMove
}

/**
 * An open transaction of the application moves the sessions of a contact, so nobody else can until it ends. Not
 * exported by the package: apps recognise it by its `name`.
 */
export class OpenMoveError extends Error {
	constructor() {
		super('a transaction that is still open moves the sessions of this contact')
		this.name = 'OpenMoveError'
	}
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
	private readonly moveSessions?: MoveSessions

	/** Sessions that were moved to a LID, per phone number, until the mapping that says so is saved. */
	private readonly moves = new Map<string, SessionMove>()
	/** The same moves, and the ones before them that still count, per LID. */
	private readonly movesTo = new Map<string, Set<SessionMove>>()
	/** The transaction of the application that is still open and moves a phone number, and how often it does. */
	private readonly openMoves = new Map<string, { by?: object; count: number }>()
	/**
	 * How often a LID that others may have been told was taken back: the move or the pair could not be saved, or the
	 * LID went to another phone number.
	 *
	 * @internal
	 */
	undone = 0

	private readonly inflightLIDLookups = new Map<string, Promise<LIDMapping[] | null>>()
	private readonly inflightPNLookups = new Map<string, Promise<LIDMapping[] | null>>()

	constructor(
		keys: SignalKeyStoreWithTransaction,
		logger: ILogger,
		pnToLIDFunc?: (jids: string[]) => Promise<LIDMapping[] | undefined>,
		onMappingUpdate?: (mapping: LIDMapping) => void,
		moveSessions?: MoveSessions
	) {
		this.keys = keys
		this.pnToLIDFunc = pnToLIDFunc
		this.onMappingUpdate = onMappingUpdate
		this.moveSessions = moveSessions
		this.logger = logger
	}

	/**
	 * Says that the sessions of a phone number are now under a LID. Called with the session records locked, before the
	 * move is saved, so whoever gets one of the locks next knows the new address.
	 *
	 * @param devices - the devices the move covers
	 * @param isNested - whether it is part of a transaction of the application, whose save comes later
	 * @internal
	 * @returns `ready` when the sessions can be used, and `end` with whether the move was saved
	 */
	noteSessionMove(
		pnUser: string,
		lidUser: string,
		devices: ReadonlySet<string>,
		isNested = false
	): { ready: () => void; end: (saved: boolean) => void } {
		let settle!: () => void
		const move: SessionMove = {
			pnUser,
			lidUser,
			lostTo: new Set(),
			devices,
			saving: new Promise(resolve => (settle = resolve)),
			previous: this.moves.get(pnUser)
		}
		this.remember(move)
		if (isNested) {
			const count = (this.openMoves.get(pnUser)?.count ?? 0) + 1
			this.openMoves.set(pnUser, { by: this.keys.currentTransaction?.(), count })
		}

		const ready = () => {
			move.saving = undefined
			settle()
		}

		return {
			ready,
			end: saved => {
				move.saved = saved
				const open = isNested && this.openMoves.get(pnUser)
				if (open && !--open.count) this.openMoves.delete(pnUser)
				if (saved) {
					for (let { previous } = move; previous; { previous } = previous) this.dropFromLID(previous)
					move.previous = undefined
				} else {
					this.undone++
					this.dropFromLID(move)
					if (this.moves.get(pnUser) === move) {
						let { previous } = move
						while (previous?.saved === false) previous = previous.previous
						if (previous) this.remember(previous)
						else this.moves.delete(pnUser)
					}
				}

				ready()
			}
		}
	}

	/**
	 * Whether the application has moved the sessions in another transaction that is still open. Its save will put its own
	 * copies of them in the store, over whatever others do with them until then.
	 *
	 * @internal
	 */
	hasOpenMove(pnUser: string): boolean {
		const open = this.openMoves.get(pnUser)
		return !!open && (!open.by || open.by !== this.keys.currentTransaction?.())
	}

	private remember(move: SessionMove) {
		this.moves.set(move.pnUser, move)
		const toLID = this.movesTo.get(move.lidUser) ?? new Set()
		this.movesTo.set(move.lidUser, toLID.add(move))
	}

	private forget(move: SessionMove) {
		if (this.moves.get(move.pnUser) !== move) return
		this.moves.delete(move.pnUser)
		for (let old: SessionMove | undefined = move; old; old = old.previous) this.dropFromLID(old)
	}

	private dropFromLID(move: SessionMove) {
		const toLID = this.movesTo.get(move.lidUser)
		if (toLID?.delete(move) && !toLID.size) this.movesTo.delete(move.lidUser)
	}

	/** Where the sessions of a phone number were moved, unless the LID went to someone else since. */
	private currentMove(pnUser: string) {
		const move = this.moves.get(pnUser)
		return move?.lostTo.size ? undefined : move
	}

	/**
	 * The LID a phone number's sessions are under, as far as it is known without asking the key store.
	 *
	 * @internal
	 */
	peekLIDUser(pnUser: string): string | undefined {
		return this.currentMove(pnUser)?.lidUser ?? this.mappingCache.get(`pn:${pnUser}`)
	}

	/**
	 * The same, after waiting for a move that is being saved. Don't call it with a session record locked.
	 *
	 * @internal
	 */
	async getKnownLIDUser(pnUser: string): Promise<string | undefined> {
		for (let saving; (saving = this.moves.get(pnUser)?.saving); ) await saving
		return this.peekLIDUser(pnUser)
	}

	/**
	 * Whether `storeLIDPNMappings` moves the sessions of new pairs itself. If not, the caller has to do it first.
	 *
	 * @internal
	 */
	get movesSessions(): boolean {
		return !!this.moveSessions
	}

	/** The pair is known, so its move needn't be remembered. One that isn't saved yet still has to be undone if it fails. */
	private forgetSavedMove(pnUser: string) {
		const move = this.moves.get(pnUser)
		if (move?.saved) this.forget(move)
	}

	/** Whether the last write of a pair failed. It can have saved a part of it only, so the pair has to be written again. */
	private hasFailed(pnUser: string, lidUser: string) {
		return this.mappingCache.get(`failed:${pnUser}`) === lidUser
	}

	/** Whether the sessions of a contact still have to move to the LID. */
	private needsMove({ pnUser, lidUser, devices }: SessionMoveTarget) {
		const move = this.currentMove(pnUser)
		return move?.lidUser !== lidUser || !move.saved || !devices.every(device => move.devices.has(String(device)))
	}

	/**
	 * Saves which phone numbers and LIDs belong together. The sessions of a new pair move to the LID in the
	 * same save, as they are only looked for there afterwards. Inside a transaction of the caller only the pair is
	 * saved: others can use the sessions until that ends, and its save would put older copies back. An app that does
	 * this moves the sessions itself, with `migrateSession`.
	 *
	 * @param pairs - the pairs, in either order
	 * @param options - `emit: false` to not report the new pairs with `lid-mapping.update`
	 */
	async storeLIDPNMappings(pairs: LIDMapping[], options?: { emit?: boolean }): Promise<void> {
		if (pairs.length === 0) return

		type Pair = SessionMoveTarget & { pnServer: string; lidServer: string }
		const validatedPairs: Pair[] = []
		for (const { lid, pn } of pairs) {
			const reversed = isPn(lid) && isLid(pn)
			if (!reversed && !(isLid(lid) && isPn(pn))) {
				this.logger.warn(`Invalid LID-PN mapping: ${lid}, ${pn}`)
				continue
			}

			const lidDecoded = jidDecode(reversed ? pn : lid)
			const pnDecoded = jidDecode(reversed ? lid : pn)
			if (!lidDecoded || !pnDecoded) continue

			validatedPairs.push({
				pnUser: pnDecoded.user,
				lidUser: lidDecoded.user,
				devices: [pnDecoded.device ?? 0],
				pnServer: pnDecoded.server === 'hosted' ? 'hosted' : 's.whatsapp.net',
				lidServer: lidDecoded.server === 'hosted.lid' ? 'hosted.lid' : 'lid'
			})
		}

		if (validatedPairs.length === 0) return

		// Last pair wins per PN and per LID, so a conflicting batch cannot
		// leave a forward entry pointing at a LID whose reverse moved on.
		const byPn = new Map<string, Pair>()
		const byLid = new Map<string, string>()
		for (const pair of validatedPairs) {
			const { pnUser, lidUser } = pair
			const otherPn = byLid.get(lidUser)
			if (otherPn && otherPn !== pnUser) byPn.delete(otherPn)
			const other = byPn.get(pnUser)
			if (other && other.lidUser !== lidUser) byLid.delete(other.lidUser)
			else if (other) {
				other.devices.push(...pair.devices)
				pair.devices = other.devices
			}

			byPn.set(pnUser, pair)
			byLid.set(lidUser, pnUser)
		}

		// This runs for almost every inbound message, so pairs the cache already
		// holds in both directions must not cost a key store read.
		const finalPairs = [...byPn.values()].filter(({ pnUser, lidUser }) => {
			const known =
				this.mappingCache.get(`pn:${pnUser}`) === lidUser &&
				this.mappingCache.get(`lid:${lidUser}`) === pnUser &&
				!this.hasFailed(pnUser, lidUser)
			if (known) this.forgetSavedMove(pnUser)
			return !known
		})
		if (finalPairs.length === 0) return

		// Read both directions for every pair so a remap can delete the stale
		// entry it replaces instead of leaving it resolving forever.
		const readKeys = new Set<string>()
		for (const { pnUser, lidUser } of finalPairs) {
			readKeys.add(pnUser)
			readKeys.add(`${lidUser}_reverse`)
		}

		const stored = await this.keys.get('lid-mapping', [...readKeys])

		/** What to write for some of the pairs. */
		const plan = (chosen: Pair[]) => {
			const pairMap: { [_: string]: string } = {}
			const emittedPairs: LIDMapping[] = []
			// Stale key to the value it must still hold for deletion to be safe.
			const deletions = new Map<string, string>()
			const cacheEvictions = new Set<string>()

			for (const { pnUser, lidUser, pnServer, lidServer } of chosen) {
				// Cache and store can disagree after a partial failure, so treat
				// both as candidates for the entry being replaced.
				const staleLidUsers = new Set(
					[this.mappingCache.get(`pn:${pnUser}`), stored[pnUser]].filter(
						(user): user is string => !!user && user !== lidUser
					)
				)
				const stalePnUsers = new Set(
					[this.mappingCache.get(`lid:${lidUser}`), stored[`${lidUser}_reverse`]].filter(
						(user): user is string => !!user && user !== pnUser
					)
				)

				const isStored = stored[pnUser] === lidUser && !this.hasFailed(pnUser, lidUser)
				if (isStored && staleLidUsers.size === 0 && stalePnUsers.size === 0) {
					this.logger.debug({ pnUser, lidUser }, 'LID mapping already exists, skipping')
					this.mappingCache.set(`pn:${pnUser}`, lidUser)
					this.forgetSavedMove(pnUser)
					if (stored[`${lidUser}_reverse`] === pnUser) this.mappingCache.set(`lid:${lidUser}`, pnUser)
					continue
				}

				pairMap[pnUser] = lidUser
				emittedPairs.push({ lid: `${lidUser}@${lidServer}`, pn: `${pnUser}@${pnServer}` })
				for (const staleLidUser of staleLidUsers) {
					deletions.set(`${staleLidUser}_reverse`, pnUser)
					cacheEvictions.add(`lid:${staleLidUser}`)
				}

				for (const stalePnUser of stalePnUsers) {
					deletions.set(stalePnUser, lidUser)
					cacheEvictions.add(`pn:${stalePnUser}`)
				}
			}

			return { pairMap, emittedPairs, deletions, cacheEvictions, forgetMoves: () => {}, updateCache: () => {} }
		}

		const written: Array<ReturnType<typeof plan>> = []
		const noteFailure = ({ pairMap }: ReturnType<typeof plan>) => {
			for (const [pnUser, lidUser] of Object.entries(pairMap)) this.mappingCache.set(`failed:${pnUser}`, lidUser)
		}

		/** Writes planned pairs. Runs in a transaction that has the lock for them. */
		const write = async (planned: ReturnType<typeof plan>) => {
			const { pairMap, deletions, cacheEvictions } = planned
			// What others saved since `stored` was read is in the cache by now
			for (const [pnUser, lidUser] of Object.entries(pairMap)) {
				const staleLidUser = this.mappingCache.get(`pn:${pnUser}`)
				if (staleLidUser && staleLidUser !== lidUser) {
					deletions.set(`${staleLidUser}_reverse`, pnUser)
					cacheEvictions.add(`lid:${staleLidUser}`)
				}

				const stalePnUser = this.mappingCache.get(`lid:${lidUser}`)
				if (stalePnUser && stalePnUser !== pnUser) {
					deletions.set(stalePnUser, lidUser)
					cacheEvictions.add(`pn:${stalePnUser}`)
				}
			}

			// Only delete a stale entry that still points back at this pair; it may already
			// have been reassigned to someone else, also while this waited for the lock.
			if (deletions.size > 0) {
				const verify = await this.keys.get('lid-mapping', [...deletions.keys()])
				for (const [key, expected] of [...deletions]) {
					if (verify[key] !== expected) deletions.delete(key)
				}
			}

			this.logger.trace({ pairMap }, `Storing ${Object.keys(pairMap).length} pn mappings`)

			const batchData: { [key: string]: string | null } = {}
			const writtenReverseKeys = new Set(Object.values(pairMap).map(lidUser => `${lidUser}_reverse`))
			for (const key of deletions.keys()) {
				// Never delete a key this same batch is about to write.
				if (!(key in pairMap) && !writtenReverseKeys.has(key)) {
					batchData[key] = null
				}
			}

			for (const [pnUser, lidUser] of Object.entries(pairMap)) {
				batchData[pnUser] = lidUser
				batchData[`${lidUser}_reverse`] = pnUser
			}

			const moves = Object.keys(pairMap).map(pnUser => this.moves.get(pnUser))
			/** Moves of other phone numbers to a LID of these pairs. */
			const lost = new Set<SessionMove>()
			planned.updateCache = () => {
				for (const key of cacheEvictions) this.mappingCache.del(key)
				// whoever waits for a session with the LID of one of these has to ask again
				if ([...cacheEvictions].some(key => key.startsWith('pn:'))) this.undone++
				for (const [pnUser, lidUser] of Object.entries(pairMap)) {
					for (const move of this.movesTo.get(lidUser) ?? []) {
						if (move.pnUser === pnUser || move.lostTo.has(planned)) continue
						move.lostTo.add(planned)
						lost.add(move)
						this.undone++
					}

					this.mappingCache.set(`pn:${pnUser}`, lidUser)
					this.mappingCache.set(`lid:${lidUser}`, pnUser)
				}
			}

			planned.forgetMoves = () => {
				// the cache comes first: there must be no moment in which neither knows the LID
				planned.updateCache()
				for (const pnUser of Object.keys(pairMap)) this.mappingCache.del(`failed:${pnUser}`)
				for (const move of moves) if (move) this.forget(move)
				for (const move of lost) if (move.saved) this.forget(move)
			}

			await this.keys.set({ 'lid-mapping': batchData })
			// a transaction of the caller around this one can still fail after the cache was updated
			this.keys.onTransactionEnd?.(saved => {
				if (saved) return planned.forgetMoves()
				this.undone++
				noteFailure(planned)
				for (const [pnUser, lidUser] of Object.entries(pairMap)) {
					if (this.mappingCache.get(`pn:${pnUser}`) === lidUser) this.mappingCache.del(`pn:${pnUser}`)
					if (this.mappingCache.get(`lid:${lidUser}`) === pnUser) this.mappingCache.del(`lid:${lidUser}`)
				}

				for (const move of lost) move.lostTo.delete(planned)
				for (const move of moves) {
					// freed by someone who saw the pair in the cache; a pair that is there now is a newer one
					const isNewest = move && !this.moves.has(move.pnUser) && !this.mappingCache.get(`pn:${move.pnUser}`)
					if (isNewest && move.saved) this.remember(move)
				}
			})
		}

		const toMove = new Map<string, Pair>()
		const others: Pair[] = []
		const movesNow = this.moveSessions && !this.keys.isInTransaction()
		for (const pair of finalPairs) {
			const { pnUser, lidUser } = pair
			const isNew = stored[pnUser] !== lidUser || this.hasFailed(pnUser, lidUser)
			if (movesNow && isNew && this.needsMove(pair)) toMove.set(pnUser, pair)
			else others.push(pair)
		}

		const planned = plan(others)
		if (planned.emittedPairs.length) {
			try {
				await this.keys.transaction(() => write(planned), 'lid-mapping')
			} catch (err) {
				noteFailure(planned)
				throw err
			}

			written.push(planned)
		}

		let failed: ReadonlyMap<string, unknown> = new Map()
		if (toMove.size) {
			const plans: typeof written = []
			failed = await this.moveSessions!([...toMove.values()], async pnUsers => {
				const planned = plan(pnUsers.map(pnUser => toMove.get(pnUser)!))
				plans.push(planned)
				await write(planned)
			})
			// those of a save that failed are all in `failed`
			for (const planned of plans) {
				if (Object.keys(planned.pairMap).some(pnUser => failed.has(pnUser))) noteFailure(planned)
				else written.push(planned)
			}
		}

		for (const { forgetMoves, updateCache } of written) {
			if (!this.keys.onTransactionEnd) forgetMoves()
			// a transaction of the caller may not have ended yet, but this pair is what its work should see
			else if (this.keys.isInTransaction()) updateCache()
		}

		if (options?.emit !== false && this.onMappingUpdate) {
			for (const mapping of written.flatMap(({ emittedPairs }) => emittedPairs)) {
				try {
					this.onMappingUpdate(mapping)
				} catch (err) {
					// the pair is saved, so a failing listener must not fail the caller
					this.logger.error({ err }, 'LID mapping listener failed')
				}
			}
		}

		// the rest is saved; whoever brings these pairs again moves them then
		for (const error of failed.values()) throw error
	}

	async getLIDForPN(pn: string, options?: { useUSync?: boolean }): Promise<string | null> {
		return (await this.getLIDsForPNs([pn], options))?.[0]?.lid || null
	}

	async getLIDsForPNs(pns: string[], options?: { useUSync?: boolean }): Promise<LIDMapping[] | null> {
		if (pns.length === 0) return null

		const sortedPns = [...new Set(pns)].sort()
		const cacheKey = `${options?.useUSync === false ? 'local:' : 'lookup:'}${sortedPns.join(',')}`

		const inflight = this.inflightLIDLookups.get(cacheKey)
		if (inflight) {
			this.logger.trace(`Coalescing getLIDsForPNs request for ${sortedPns.length} PNs`)
			return inflight
		}

		const promise = this._getLIDsForPNsImpl(pns, options?.useUSync !== false)
		this.inflightLIDLookups.set(cacheKey, promise)

		try {
			return await promise
		} finally {
			this.inflightLIDLookups.delete(cacheKey)
		}
	}

	private async _getLIDsForPNsImpl(pns: string[], useUSync: boolean): Promise<LIDMapping[] | null> {
		const usyncFetch: { [_: string]: number[] } = {}
		const successfulPairs: { [_: string]: LIDMapping } = {}
		const pending: Array<{ pn: string; pnUser: string; decoded: ReturnType<typeof jidDecode> }> = []

		const addResolvedPair = (pn: string, decoded: ReturnType<typeof jidDecode>, lidUser: string) => {
			const normalizedLidUser = lidUser.toString()
			if (!normalizedLidUser) {
				this.logger.warn(`Invalid or empty LID user for PN ${pn}: lidUser = "${lidUser}"`)
				return false
			}

			// Push the PN device ID to the LID to maintain device separation
			const pnDevice = decoded!.device !== undefined ? decoded!.device : 0
			const deviceSpecificLid = `${normalizedLidUser}${!!pnDevice ? `:${pnDevice}` : ``}@${
				decoded!.server === 'hosted' ? 'hosted.lid' : 'lid'
			}`

			this.logger.trace(`getLIDForPN: ${pn} → ${deviceSpecificLid} (user mapping with device ${pnDevice})`)
			successfulPairs[pn] = { lid: deviceSpecificLid, pn }
			return true
		}

		for (const pn of pns) {
			if (!isPn(pn)) continue

			const decoded = jidDecode(pn)
			if (!decoded) continue

			const pnUser = decoded.user
			const cached = this.mappingCache.get(`pn:${pnUser}`)
			if (cached && typeof cached === 'string') {
				if (!addResolvedPair(pn, decoded, cached)) {
					this.logger.warn(`Invalid entry for ${pn} (pair not resolved)`)
					continue
				}

				continue
			}

			pending.push({ pn, pnUser, decoded })
		}

		if (pending.length) {
			const pnUsers = [...new Set(pending.map(item => item.pnUser))]
			const stored = await this.keys.get('lid-mapping', pnUsers)
			for (const pnUser of pnUsers) {
				const lidUser = stored[pnUser]
				if (lidUser && typeof lidUser === 'string') {
					this.mappingCache.set(`pn:${pnUser}`, lidUser)
					this.mappingCache.set(`lid:${lidUser}`, pnUser)
				}
			}

			for (const { pn, pnUser, decoded } of pending) {
				const cached = this.mappingCache.get(`pn:${pnUser}`)
				if (cached && typeof cached === 'string') {
					if (!addResolvedPair(pn, decoded, cached)) {
						this.logger.warn(`Invalid entry for ${pn} (pair not resolved)`)
						continue
					}
				} else {
					this.logger.trace(`No LID mapping found for PN user ${pnUser}; batch getting from USync`)
					const device = decoded!.device || 0
					let normalizedPn = jidNormalizedUser(pn)
					if (isHostedPnUser(normalizedPn)) {
						normalizedPn = `${pnUser}@s.whatsapp.net`
					}

					if (!usyncFetch[normalizedPn]) {
						usyncFetch[normalizedPn] = [device]
					} else {
						usyncFetch[normalizedPn]?.push(device)
					}
				}
			}
		}

		if (useUSync && Object.keys(usyncFetch).length > 0) {
			const result = await this.pnToLIDFunc?.(Object.keys(usyncFetch)) // this function already adds LIDs to mapping
			if (result && result.length > 0) {
				let isIncomplete = false
				try {
					await this.storeLIDPNMappings(result)
				} catch (error) {
					if (!(error instanceof LockWaitError) && !(error instanceof OpenMoveError)) throw error
					isIncomplete = true
					this.logger.warn({ err: error }, 'a session could not be moved now, so its pair is saved another time')
				}

				for (const pair of result) {
					const pnDecoded = jidDecode(pair.pn)
					const pnUser = pnDecoded?.user
					if (!pnUser) continue
					const lidUser = jidDecode(pair.lid)?.user
					if (!lidUser) continue
					// its session is still at the phone number, and nobody would find it with the LID
					if (isIncomplete && this.peekLIDUser(pnUser) !== lidUser) continue

					for (const device of usyncFetch[pair.pn]!) {
						const deviceSpecificLid = `${lidUser}${!!device ? `:${device}` : ``}@${device === 99 ? 'hosted.lid' : 'lid'}`

						this.logger.trace(
							`getLIDForPN: USYNC success for ${pair.pn} → ${deviceSpecificLid} (user mapping with device ${device})`
						)

						const deviceSpecificPn = `${pnUser}${!!device ? `:${device}` : ``}@${device === 99 ? 'hosted' : 's.whatsapp.net'}`

						successfulPairs[deviceSpecificPn] = { lid: deviceSpecificLid, pn: deviceSpecificPn }
					}
				}
			} else {
				this.logger.warn('USync fetch yielded no results for pending PNs')
			}
		}

		return Object.values(successfulPairs).length > 0 ? Object.values(successfulPairs) : null
	}

	async getPNForLID(lid: string): Promise<string | null> {
		return (await this.getPNsForLIDs([lid]))?.[0]?.pn || null
	}

	async getPNsForLIDs(lids: string[]): Promise<LIDMapping[] | null> {
		if (lids.length === 0) return null

		const sortedLids = [...new Set(lids)].sort()
		const cacheKey = sortedLids.join(',')

		const inflight = this.inflightPNLookups.get(cacheKey)
		if (inflight) {
			this.logger.trace(`Coalescing getPNsForLIDs request for ${sortedLids.length} LIDs`)
			return inflight
		}

		const promise = this._getPNsForLIDsImpl(lids)
		this.inflightPNLookups.set(cacheKey, promise)

		try {
			return await promise
		} finally {
			this.inflightPNLookups.delete(cacheKey)
		}
	}

	private async _getPNsForLIDsImpl(lids: string[]): Promise<LIDMapping[] | null> {
		const successfulPairs: { [_: string]: LIDMapping } = {}
		const pending: Array<{ lid: string; lidUser: string; decoded: ReturnType<typeof jidDecode> }> = []

		const addResolvedPair = (lid: string, decoded: ReturnType<typeof jidDecode>, pnUser: string) => {
			if (!pnUser || typeof pnUser !== 'string') {
				return false
			}

			const lidDevice = decoded!.device !== undefined ? decoded!.device : 0
			const pnJid = `${pnUser}:${lidDevice}@${
				decoded!.domainType === WAJIDDomains.HOSTED_LID ? 'hosted' : 's.whatsapp.net'
			}`

			this.logger.trace(`Found reverse mapping: ${lid} → ${pnJid}`)
			successfulPairs[lid] = { lid, pn: pnJid }
			return true
		}

		for (const lid of lids) {
			if (!isLid(lid)) continue

			const decoded = jidDecode(lid)
			if (!decoded) continue

			const lidUser = decoded.user
			const cached = this.mappingCache.get(`lid:${lidUser}`)
			if (cached && typeof cached === 'string') {
				addResolvedPair(lid, decoded, cached)
				continue
			}

			pending.push({ lid, lidUser, decoded })
		}

		if (pending.length) {
			const reverseKeys = [...new Set(pending.map(item => `${item.lidUser}_reverse`))]
			const stored = await this.keys.get('lid-mapping', reverseKeys)

			for (const { lid, lidUser, decoded } of pending) {
				let pnUser = this.mappingCache.get(`lid:${lidUser}`)
				if (!pnUser || typeof pnUser !== 'string') {
					pnUser = stored[`${lidUser}_reverse`]
					if (pnUser && typeof pnUser === 'string') {
						this.mappingCache.set(`lid:${lidUser}`, pnUser)
						this.mappingCache.set(`pn:${pnUser}`, lidUser)
					}
				}

				if (pnUser && typeof pnUser === 'string') {
					addResolvedPair(lid, decoded, pnUser)
				} else {
					this.logger.trace(`No reverse mapping found for LID user: ${lidUser}`)
				}
			}
		}

		return Object.values(successfulPairs).length ? Object.values(successfulPairs) : null
	}

	/**
	 * Close the cache and release resources
	 */
	close(): void {
		this.mappingCache.close()
		this.moves.clear()
		this.movesTo.clear()
	}
}
