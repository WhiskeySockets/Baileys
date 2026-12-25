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

/** A phone number whose sessions go to a LID. `devices` are moved even if no list has them. */
export type SessionMoveTarget = { pnUser: string; lidUser: string; devices: number[] }

/** How many LID-PN pairs are read and stored together before yielding to the event loop. */
const LID_STORE_CHUNK = 250
/** How many input pairs are validated before yielding on large history-sync batches. */
const LID_VALIDATE_YIELD_EVERY = 1_000

/**
 * Moves sessions, and calls `savePairs` in the same transaction with the contacts it can move. Only those it gives back
 * are moved. Gives those that could not be moved, with the reason; the others are saved.
 */
export type MoveSessions = (
	targets: SessionMoveTarget[],
	savePairs: (pnUsers: string[]) => Promise<string[]>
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

type UserPair = Pick<SessionMoveTarget, 'pnUser' | 'lidUser'>

/** The pairs that came while a large batch was being saved. They are newer than the rest of the batch. */
class NewerPairs {
	/** All that came for a phone number, and for a LID. The last one counts, until it is taken back. */
	private readonly byPn = new Map<string, UserPair[]>()
	private readonly byLid = new Map<string, UserPair[]>()

	/** Gives a function that takes the pair back, for when it could not be saved. */
	add({ pnUser, lidUser }: UserPair) {
		const pair = { pnUser, lidUser }
		const ofPn = this.byPn.get(pnUser) ?? []
		const ofLid = this.byLid.get(lidUser) ?? []
		this.byPn.set(pnUser, ofPn)
		this.byLid.set(lidUser, ofLid)
		ofPn.push(pair)
		ofLid.push(pair)
		return () => {
			for (const pairs of [ofPn, ofLid]) {
				const index = pairs.indexOf(pair)
				if (index >= 0) pairs.splice(index, 1)
			}
		}
	}

	/** Whether saving this pair would undo a newer one. */
	replace({ pnUser, lidUser }: UserPair) {
		const ofPn = this.byPn.get(pnUser)?.at(-1)
		const ofLid = this.byLid.get(lidUser)?.at(-1)
		return (!!ofPn && ofPn.lidUser !== lidUser) || (!!ofLid && ofLid.pnUser !== pnUser)
	}
}

/** For each phone number whose pair is not saved yet, what takes the pair back from the large batches. */
type UnsavedPairs = Map<string, Array<() => void>>

/** After this many pairs in a row that could not be saved, a large batch stops: it is not about single contacts. */
const MAX_FAILED_PAIRS_IN_A_ROW = 40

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

	/** One for each large batch that is being saved, in the order they came. */
	private readonly largeBatches = new Set<NewerPairs>()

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

	/** A newer pair took the place of this one, so the sessions are not looked for at its LID any more. */
	private forgetReplacedMove(pnUser: string, lidUser: string) {
		const move = this.moves.get(pnUser)
		if (move?.saved && move.lidUser === lidUser) this.forget(move)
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
	 * More than 250 pairs are saved in parts, so other work can run in between. If one part fails, the ones before it stay
	 * saved and the call throws; calling it again saves the rest. Pairs that come in the meantime are newer and win, but
	 * only over the call that is running: when you call it again with an old list, that list is the newest.
	 *
	 * @param pairs - the pairs, in either order
	 * @param options - `emit: false` to not report the new pairs with `lid-mapping.update`
	 */
	async storeLIDPNMappings(pairs: LIDMapping[], options?: { emit?: boolean }): Promise<void> {
		if (pairs.length === 0) return
		const newer = pairs.length > LID_STORE_CHUNK ? new NewerPairs() : undefined
		if (newer) this.largeBatches.add(newer)
		const unsaved: UnsavedPairs = new Map()
		try {
			await this.storePairs(pairs, unsaved, options, newer)
		} finally {
			if (newer) this.largeBatches.delete(newer)
			// an older pair in a large batch must not give way to one that isn't there
			for (const takeBack of [...unsaved.values()].flat()) takeBack()
		}
	}

	private async storePairs(
		pairs: LIDMapping[],
		unsaved: UnsavedPairs,
		options?: { emit?: boolean },
		newer?: NewerPairs
	): Promise<void> {
		type Pair = SessionMoveTarget & { pnServer: string; lidServer: string }
		const validatedPairs: Pair[] = []
		const shouldYieldValidation = pairs.length > LID_VALIDATE_YIELD_EVERY
		for (let i = 0; i < pairs.length; i++) {
			if (shouldYieldValidation && i > 0 && i % LID_VALIDATE_YIELD_EVERY === 0) {
				await new Promise<void>(resolve => setImmediate(resolve))
			}

			const { lid, pn } = pairs[i]!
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
		for (let i = 0; i < validatedPairs.length; i++) {
			if (shouldYieldValidation && i > 0 && i % (LID_VALIDATE_YIELD_EVERY * 2) === 0) {
				await new Promise<void>(resolve => setImmediate(resolve))
			}

			const pair = validatedPairs[i]!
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

		// A large batch that came before this call must not put its older pairs over these, not even over known ones
		for (const batch of this.largeBatches) {
			if (batch === newer) break
			for (const pair of byPn.values()) {
				if (newer?.replace(pair)) continue
				const takeBack = batch.add(pair)
				const others = unsaved.get(pair.pnUser)
				if (others) others.push(takeBack)
				else unsaved.set(pair.pnUser, [takeBack])
			}
		}

		// This runs for almost every inbound message, so pairs the cache already
		// holds in both directions must not cost a key store read.
		const finalPairs: Pair[] = []
		let checked = 0
		for (const pair of byPn.values()) {
			if (shouldYieldValidation && checked > 0 && checked % (LID_VALIDATE_YIELD_EVERY * 2) === 0) {
				await new Promise<void>(resolve => setImmediate(resolve))
			}

			checked++
			const { pnUser, lidUser } = pair
			const known =
				this.mappingCache.get(`pn:${pnUser}`) === lidUser &&
				this.mappingCache.get(`lid:${lidUser}`) === pnUser &&
				!this.hasFailed(pnUser, lidUser)
			if (known) {
				this.forgetSavedMove(pnUser)
				unsaved.delete(pnUser)
			} else finalPairs.push(pair)
		}

		if (finalPairs.length === 0) return

		/** The phone numbers whose pair gave way to a newer one. */
		const replaced = new Set<string>()

		/** Gives the contacts whose pair is not saved, with the reason. */
		const storeChunk = async (chunkPairs: Pair[]) => {
			// Read both directions for every pair so a remap can delete the stale
			// entry it replaces instead of leaving it resolving forever.
			const readKeys = new Set<string>()
			for (const { pnUser, lidUser } of chunkPairs) {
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

				// from here to the write nothing is awaited, so a newer pair can't come in between
				const replacedUsers = new Set<string>()
				for (const [pnUser, lidUser] of Object.entries(pairMap)) {
					if (!newer?.replace({ pnUser, lidUser })) continue
					delete pairMap[pnUser]
					replaced.add(pnUser)
					replacedUsers.add(pnUser).add(lidUser)
					this.forgetReplacedMove(pnUser, lidUser)
				}

				planned.emittedPairs = planned.emittedPairs.filter(({ pn }) => jidDecode(pn)!.user in pairMap)
				const pnUsers = Object.keys(pairMap)
				if (!pnUsers.length) return pnUsers

				this.logger.trace({ pairMap }, `Storing ${pnUsers.length} pn mappings`)

				const batchData: { [key: string]: string | null } = {}
				const writtenReverseKeys = new Set(Object.values(pairMap).map(lidUser => `${lidUser}_reverse`))
				for (const [key, owner] of deletions) {
					// Never delete a key this same batch is about to write.
					if (!(key in pairMap) && !writtenReverseKeys.has(key) && !replacedUsers.has(owner)) {
						batchData[key] = null
					}
				}

				for (const [pnUser, lidUser] of Object.entries(pairMap)) {
					batchData[pnUser] = lidUser
					batchData[`${lidUser}_reverse`] = pnUser
				}

				const moves = pnUsers.map(pnUser => this.moves.get(pnUser))
				/** Moves of other phone numbers to a LID of these pairs. */
				const lost = new Set<SessionMove>()
				const takeBacks = pnUsers.flatMap(pnUser => unsaved.get(pnUser) ?? [])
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
					for (const pnUser of pnUsers) {
						this.mappingCache.del(`failed:${pnUser}`)
						this.forgetSavedMove(pnUser)
					}

					for (const move of lost) if (move.saved) this.forget(move)
				}

				await this.keys.set({ 'lid-mapping': batchData })
				// a transaction of the caller around this one can still fail after the cache was updated
				this.keys.onTransactionEnd?.(saved => {
					if (saved) return planned.forgetMoves()
					this.undone++
					noteFailure(planned)
					for (const takeBack of takeBacks) takeBack()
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
				return pnUsers
			}

			const toMove = new Map<string, Pair>()
			const others: Pair[] = []
			const movesNow = this.moveSessions && !this.keys.isInTransaction()
			for (const pair of chunkPairs) {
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
					return write(planned)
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

			return failed
		}

		// a store may reject without a reason
		let firstFailure: { reason: unknown } | undefined
		// Large history sync batches (thousands of pairs): chunk reads, locks and writes
		// so other connections and timers get a turn in between.
		const inParts = finalPairs.length > LID_STORE_CHUNK && !this.keys.isInTransaction()
		const chunkSize = inParts ? LID_STORE_CHUNK : finalPairs.length
		let failedInARow = 0
		/** Gives whether to go on. Single contacts may fail, but not all of them. */
		const store = async (all: Pair[]) => {
			for (let i = 0; i < all.length; i += chunkSize) {
				if (i > 0) await new Promise<void>(resolve => setImmediate(resolve))
				const chunk = all.slice(i, i + chunkSize).filter(pair => {
					if (!newer?.replace(pair)) return true
					replaced.add(pair.pnUser)
					return false
				})
				if (!chunk.length) continue

				// whoever brings the failed pairs again moves them then
				const failed = await storeChunk(chunk)
				for (const reason of failed.values()) firstFailure ??= { reason }
				for (const { pnUser } of chunk) if (!failed.has(pnUser) && !replaced.has(pnUser)) unsaved.delete(pnUser)
				// a chunk can be left with very few pairs, so one that fails doesn't say enough
				// and what a transaction of the app holds back says nothing about the store
				const failures = [...failed.values()].filter(reason => !(reason instanceof OpenMoveError)).length
				failedInARow = failures < chunk.length ? 0 : failedInARow + chunk.length
				if (failedInARow >= MAX_FAILED_PAIRS_IN_A_ROW) return false
			}

			return true
		}

		for (let left = finalPairs; left.length && (await store(left)); ) {
			// these gave way to a pair that then could not be saved
			left = [...replaced].map(pnUser => byPn.get(pnUser)!).filter(pair => !newer?.replace(pair))
			for (const { pnUser } of left) replaced.delete(pnUser)
		}

		if (firstFailure) throw firstFailure.reason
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
