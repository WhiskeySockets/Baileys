import type { LIDMapping, SignalKeyStoreWithTransaction } from '../Types'
import { LiveMap } from '../Utils/live-map'
import type { ILogger } from '../Utils/logger'
import { memberInsert } from '../Utils/member-pairs'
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
import { PairBacklog } from './pair-backlog'

const isLid = (jid: string) => isLidUser(jid) || isHostedLidUser(jid)
const isPn = (jid: string) => isPnUser(jid) || isHostedPnUser(jid)

export class LIDMappingStore {
	private readonly mappingCache = new TtlCache<string>({
		stdTTL: 3 * 24 * 60 * 60, // 3 days
		updateAgeOnGet: true
	})
	private readonly keys: SignalKeyStoreWithTransaction
	private readonly logger: ILogger

	private backlog: PairBacklog | undefined
	private isClosed = false
	private pnToLIDFunc?: (jids: string[]) => Promise<LIDMapping[] | undefined>
	private onMappingUpdate?: (mapping: LIDMapping) => void

	private readonly inflightLIDLookups = new LiveMap<string, Promise<LIDMapping[] | null>>()
	private readonly inflightPNLookups = new LiveMap<string, Promise<LIDMapping[] | null>>()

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
	}

	async storeLIDPNMappings(
		pairs: LIDMapping[],
		options?: { emit?: boolean; moveSessions?: (pairs: LIDMapping[]) => Promise<boolean>; fresh?: boolean }
	): Promise<void> {
		if (this.isSaving) await this.settle!(pairs.flatMap(({ lid, pn }) => [lid, pn]))
		if (pairs.length === 0) return

		// Resolve conflicts before skipping cache hits. The last pair wins per PN and per LID.
		type Pair = {
			source: LIDMapping
			companions?: string[]
			pnUser: string
			lidUser: string
			pnServer: string
			lidServer: string
		}
		const byPn = new Map<string, Pair>()
		const byLid = new Map<string, string>()
		for (const source of pairs) {
			const { lid, pn } = source
			const reversed = isPn(lid) && isLid(pn)
			if (!reversed && !(isLid(lid) && isPn(pn))) {
				this.logger.warn(`Invalid LID-PN mapping: ${lid}, ${pn}`)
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
		for (const pair of byPn.values()) {
			const { pnUser, lidUser } = pair
			if (this.mappingCache.size) {
				const lid = this.mappingCache.get(`pn:${pnUser}`)
				const pn = this.mappingCache.get(`lid:${lidUser}`)
				const failed = this.mappingCache.get(`failed:${pnUser}`)
				if (lid === lidUser && pn === pnUser && failed !== lidUser) continue
				if (lid || pn || failed) insert = undefined
			}

			if (insert && (!/^\d+$/.test(pnUser) || !/^\d+$/.test(lidUser))) insert = undefined
			pending.push(pair)
		}

		if (!pending.length) return
		const cacheEvictions = new Set<string>()
		let writes: Pair[] = []
		const known = insert && pending.length >= 16 ? await insert(pending) : undefined
		if (known) {
			writes = pending
		} else {
			const readKeys: string[] = []
			for (const { pnUser, lidUser } of pending) readKeys.push(pnUser, `${lidUser}_reverse`)
			const stored = await this.keys.get('lid-mapping', readKeys)
			if (options?.moveSessions) {
				const changed: LIDMapping[] = []
				for (const { pnUser, lidUser, source, companions } of pending) {
					if (stored[pnUser] === lidUser) continue
					changed.push(source)
					companions?.forEach(pn => changed.push({ pn, lid: source.lid }))
				}

				// A session move immediately saves its pair. Re-read in that rare case
				// so remaps and failed saves are resolved against the committed state.
				if (changed.length && (await options.moveSessions(changed))) {
					return this.storeLIDPNMappings(pairs, { ...options, moveSessions: undefined })
				}
			}

			const batchData: Record<string, string | null> = {}
			// Stale key to the value it must still hold for deletion to be safe.
			const deletions = new Map<string, string>()

			for (const pair of pending) {
				const { pnUser, lidUser } = pair
				const savedLid = stored[pnUser]
				const savedPn = stored[`${lidUser}_reverse`]
				const cachedLid = this.mappingCache.get(`pn:${pnUser}`)
				const cachedPn = this.mappingCache.get(`lid:${lidUser}`)

				// A failed write may have left the cache and store pointing to different users.
				let stale = false
				for (const old of [cachedLid, savedLid]) {
					if (old && old !== lidUser) {
						deletions.set(`${old}_reverse`, pnUser)
						cacheEvictions.add(`lid:${old}`)
						stale = true
					}
				}

				for (const old of [cachedPn, savedPn]) {
					if (old && old !== pnUser) {
						deletions.set(old, lidUser)
						cacheEvictions.add(`pn:${old}`)
						stale = true
					}
				}

				// A crash can leave only one direction in stores that save record by record, so both must be there.
				const isSaved = savedLid === lidUser && savedPn === pnUser
				if (!stale && isSaved && this.mappingCache.get(`failed:${pnUser}`) !== lidUser) {
					this.mappingCache.set(`pn:${pnUser}`, lidUser)
					this.mappingCache.set(`lid:${lidUser}`, pnUser)
					continue
				}

				writes.push(pair)
			}

			if (!writes.length) return

			// Only remove a stale entry that still points back.
			if (deletions.size > 0) {
				const verify = await this.keys.get('lid-mapping', [...deletions.keys()])
				for (const [key, expected] of deletions) {
					if (verify[key] === expected) batchData[key] = null
				}
			}

			// An assignment in this batch takes precedence over a deletion.
			for (const { pnUser, lidUser } of writes) {
				batchData[pnUser] = lidUser
				batchData[`${lidUser}_reverse`] = pnUser
			}

			this.logger.trace({ count: writes.length }, 'storing pn mappings')
			try {
				await this.keys.transaction(async () => {
					await this.keys.set({ 'lid-mapping': batchData })
				}, 'lid-mapping')
			} catch (err) {
				for (const { pnUser, lidUser } of writes) this.mappingCache.set(`failed:${pnUser}`, lidUser)
				throw err
			}
		}

		// Update cache after successful DB write
		for (const key of cacheEvictions) {
			this.mappingCache.del(key)
		}

		for (const { pnUser, lidUser } of writes) {
			this.mappingCache.set(`pn:${pnUser}`, lidUser)
			this.mappingCache.set(`lid:${lidUser}`, pnUser)
			this.mappingCache.del(`failed:${pnUser}`)
		}

		if (options?.emit !== false && this.onMappingUpdate) {
			for (const { pnUser, lidUser, pnServer, lidServer } of writes) {
				if (known?.has(pnUser)) continue
				try {
					this.onMappingUpdate({ lid: `${lidUser}@${lidServer}`, pn: `${pnUser}@${pnServer}` })
				} catch (err) {
					// the pair is saved, so a failing listener must not fail the caller
					this.logger.error({ err }, 'LID mapping listener failed')
				}
			}
		}
	}

	async getLIDForPN(pn: string, options?: { useUSync?: boolean }): Promise<string | null> {
		return (await this.getLIDsForPNs([pn], options))?.[0]?.lid || null
	}

	async getLIDsForPNs(pns: string[], options?: { useUSync?: boolean }): Promise<LIDMapping[] | null> {
		if (pns.length === 0) return null
		if (this.isSaving) await this.settle!(pns)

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
				} else if (useUSync) {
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
				await this.storeLIDPNMappings(result)
				for (const pair of result) {
					const pnDecoded = jidDecode(pair.pn)
					const pnUser = pnDecoded?.user
					if (!pnUser) continue
					const lidUser = jidDecode(pair.lid)?.user
					if (!lidUser) continue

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
		if (this.isSaving) await this.settle!(lids)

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
	 * Saves pairs with `save`, in parts if they are many: now, or `inTurn` after more urgent work of all sockets. Returns
	 * when they are saved. Until then, every method that is asked for one of them waits for it. Optional like `settle`, as
	 * an app's own store may not have them.
	 */
	savePairs?(pairs: LIDMapping[], save: (pairs: LIDMapping[]) => Promise<void>, inTurn: boolean): Promise<void> {
		// saving needs locks that a transaction can hold
		if (this.keys.isInTransaction()) return save(pairs)
		this.backlog ??= new PairBacklog(save)
		if (this.isClosed) this.backlog.close()
		// an app that has replaced a method here still gets all pairs
		if (this.mappingCache.size && storesMemberPairs(this)) pairs = this.backlog.withoutSaved(pairs, this.isSaved)
		if (!pairs.length) return Promise.resolve()
		return inTurn ? this.backlog.add(pairs) : this.backlog.saveNow(pairs)
	}

	private readonly isSaved = ({ pn, lid }: LIDMapping) => {
		const pnUser = jidDecode(pn)?.user
		const lidUser = this.mappingCache.get(`pn:${pnUser}`)
		return (
			!!lidUser &&
			lidUser === jidDecode(lid)?.user &&
			this.mappingCache.get(`lid:${lidUser}`) === pnUser &&
			this.mappingCache.get(`failed:${pnUser}`) !== lidUser
		)
	}

	private get isSaving() {
		return !!this.backlog && !this.backlog.isEmpty
	}

	/** Waits until none of these users has a pair that still has to be saved. */
	async settle?(jids: string[]): Promise<void> {
		if (!this.keys.isInTransaction()) await this.backlog?.settle(jids)
	}

	/**
	 * Close the cache and release resources
	 */
	close(): void {
		this.isClosed = true
		this.backlog?.close()
		this.mappingCache.close()
	}
}

// Capture the implementations at load time. Applications can replace either method.
const storeMappings = LIDMappingStore.prototype.storeLIDPNMappings
const readMappings = LIDMappingStore.prototype.getLIDsForPNs
export const storesMemberPairs = (store: LIDMappingStore) =>
	store.storeLIDPNMappings === storeMappings && store.getLIDsForPNs === readMappings
