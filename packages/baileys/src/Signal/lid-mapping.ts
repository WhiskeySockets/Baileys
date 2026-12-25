import type { LIDMapping, SignalKeyStoreWithTransaction } from '../Types'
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
 * The rows a list of pairs has read. Finding the new pairs, moving sessions and saving all need them, and this way each
 * is read once. A row that is written in the meantime is read again.
 */
export class MappingRows {
	private readonly rows = new Map<string, string | undefined>()
	private version = 0

	constructor(
		private readonly keys: SignalKeyStoreWithTransaction,
		private readonly isSaving: () => boolean
	) {}

	async get(ids: string[]): Promise<{ [id: string]: string }> {
		const found: { [id: string]: string } = {}
		const missing: string[] = []
		for (const id of ids) {
			const value = this.rows.get(id)
			if (value) found[id] = value
			else if (!this.rows.has(id)) missing.push(id)
		}

		if (!missing.length) return found

		// what is read next to a write can be from before it
		const { version } = this
		const saving = this.isSaving()
		const read = await this.keys.get('lid-mapping', missing)
		if (!saving && version === this.version) {
			for (const id of missing) this.rows.set(id, read[id])
		}

		return Object.assign(found, read)
	}

	forget(ids: Iterable<string>) {
		this.version++
		for (const id of ids) this.rows.delete(id)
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

	private readonly inflightLIDLookups = new Map<string, Promise<LIDMapping[] | null>>()
	private readonly inflightPNLookups = new Map<string, Promise<LIDMapping[] | null>>()

	private readonly openRows = new Set<MappingRows>()
	private saving = 0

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

	private async withRows<T>(work: (rows: MappingRows) => Promise<T>): Promise<T> {
		const rows = new MappingRows(this.keys, () => this.saving > 0)
		this.openRows.add(rows)
		try {
			return await work(rows)
		} finally {
			this.openRows.delete(rows)
		}
	}

	async storeLIDPNMappings(pairs: LIDMapping[], options?: { emit?: boolean; rows?: MappingRows }): Promise<void> {
		if (pairs.length === 0) return

		const validatedPairs: Array<{ pnUser: string; lidUser: string; pnServer: string; lidServer: string }> = []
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
				pnServer: pnDecoded.server === 'hosted' ? 'hosted' : 's.whatsapp.net',
				lidServer: lidDecoded.server === 'hosted.lid' ? 'hosted.lid' : 'lid'
			})
		}

		if (validatedPairs.length === 0) return

		// Last pair wins per PN and per LID, so a conflicting batch cannot
		// leave a forward entry pointing at a LID whose reverse moved on.
		const byPn = new Map<string, { lidUser: string; pnServer: string; lidServer: string }>()
		const byLid = new Map<string, string>()
		for (const { pnUser, lidUser, pnServer, lidServer } of validatedPairs) {
			const otherPn = byLid.get(lidUser)
			if (otherPn && otherPn !== pnUser) byPn.delete(otherPn)
			const otherLid = byPn.get(pnUser)?.lidUser
			if (otherLid && otherLid !== lidUser) byLid.delete(otherLid)
			byPn.set(pnUser, { lidUser, pnServer, lidServer })
			byLid.set(lidUser, pnUser)
		}

		// This runs for almost every inbound message, so pairs the cache already
		// holds in both directions must not cost a key store read.
		const finalPairs = [...byPn]
			.map(([pnUser, { lidUser, pnServer, lidServer }]) => ({ pnUser, lidUser, pnServer, lidServer }))
			.filter(
				({ pnUser, lidUser }) =>
					this.mappingCache.get(`pn:${pnUser}`) !== lidUser ||
					this.mappingCache.get(`lid:${lidUser}`) !== pnUser ||
					this.mappingCache.get(`failed:${pnUser}`) === lidUser
			)
		if (finalPairs.length === 0) return

		// Read both directions for every pair so a remap can delete the stale
		// entry it replaces instead of leaving it resolving forever.
		const readKeys = new Set<string>()
		for (const { pnUser, lidUser } of finalPairs) {
			readKeys.add(pnUser)
			readKeys.add(`${lidUser}_reverse`)
		}

		const read = [...readKeys]
		const stored = await (options?.rows ? options.rows.get(read) : this.keys.get('lid-mapping', read))

		const pairMap: { [_: string]: string } = {}
		const emittedPairs: LIDMapping[] = []
		// Stale key to the value it must still hold for deletion to be safe.
		const deletions = new Map<string, string>()
		const cacheEvictions = new Set<string>()

		for (const { pnUser, lidUser, pnServer, lidServer } of finalPairs) {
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

			// A write that failed can have saved one direction only. After a restart just the rows tell.
			const failed = this.mappingCache.get(`failed:${pnUser}`) === lidUser
			const complete = stored[pnUser] === lidUser && stored[`${lidUser}_reverse`] === pnUser
			if (!failed && complete && staleLidUsers.size === 0 && stalePnUsers.size === 0) {
				this.logger.debug({ pnUser, lidUser }, 'LID mapping already exists, skipping')
				this.mappingCache.set(`pn:${pnUser}`, lidUser)
				this.mappingCache.set(`lid:${lidUser}`, pnUser)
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

		if (Object.keys(pairMap).length === 0) return

		// Only delete a stale entry that still points back at this pair; it
		// may already have been reassigned to someone else.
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

		const forgetWritten = () => {
			for (const rows of this.openRows) rows.forget(Object.keys(batchData))
		}

		this.saving++
		forgetWritten()
		try {
			await this.keys.transaction(async () => {
				await this.keys.set({ 'lid-mapping': batchData })
			}, 'lid-mapping')
		} catch (err) {
			for (const [pnUser, lidUser] of Object.entries(pairMap)) this.mappingCache.set(`failed:${pnUser}`, lidUser)
			throw err
		} finally {
			this.saving--
			forgetWritten()
		}

		// Update cache after successful DB write
		for (const key of cacheEvictions) {
			this.mappingCache.del(key)
		}

		for (const [pnUser, lidUser] of Object.entries(pairMap)) {
			this.mappingCache.set(`pn:${pnUser}`, lidUser)
			this.mappingCache.set(`lid:${lidUser}`, pnUser)
			this.mappingCache.del(`failed:${pnUser}`)
		}

		if (options?.emit !== false && this.onMappingUpdate) {
			for (const mapping of emittedPairs) {
				try {
					this.onMappingUpdate(mapping)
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

	async getLIDsForPNs(
		pns: string[],
		options?: { useUSync?: boolean; rows?: MappingRows }
	): Promise<LIDMapping[] | null> {
		if (pns.length === 0) return null

		const sortedPns = [...new Set(pns)].sort()
		const cacheKey = `${options?.useUSync === false ? 'local:' : 'lookup:'}${sortedPns.join(',')}`

		const inflight = this.inflightLIDLookups.get(cacheKey)
		if (inflight) {
			this.logger.trace(`Coalescing getLIDsForPNs request for ${sortedPns.length} PNs`)
			return inflight
		}

		const promise = this._getLIDsForPNsImpl(pns, options?.useUSync !== false, options?.rows)
		this.inflightLIDLookups.set(cacheKey, promise)

		try {
			return await promise
		} finally {
			this.inflightLIDLookups.delete(cacheKey)
		}
	}

	private async _getLIDsForPNsImpl(pns: string[], useUSync: boolean, rows?: MappingRows): Promise<LIDMapping[] | null> {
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
			const stored = await (rows ? rows.get(pnUsers) : this.keys.get('lid-mapping', pnUsers))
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
	}
}

/**
 * Runs `work` with rows that are read once however many steps need them. A mapping store of an app may not have them.
 */
export const withMappingRows = <T>(store: LIDMappingStore, work: (rows?: MappingRows) => Promise<T>): Promise<T> =>
	store['withRows'] ? store['withRows'](work) : work()
