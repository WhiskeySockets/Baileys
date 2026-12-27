import type { AuthenticationState, SignalDataSet, SignalDataTypeMap } from '../Types'
import type { ILogger } from './logger'

/**
 * Result of a {@link migrateAuthState} run.
 *
 * `counts` maps each `SignalDataType` to the number of records copied. The
 * `verified` flag is `true` when post-migration id sets match between source
 * and destination.
 */
export type MigrateAuthStateResult = {
	/** Whether the credentials were copied. */
	creds: {
		/** Whether they were copied. */
		copied: boolean
	}
	/** How many records of each type were copied. */
	counts: Partial<Record<keyof SignalDataTypeMap, number>>
	/** Whether both stores have records with the same IDs. Their values aren't compared. */
	verified: boolean
	/** What went wrong, if anything. */
	warnings: string[]
}

/** What to copy, and where. */
export type MigrateAuthStateOptions = {
	/** The state to copy from. Its key store needs `list()`. */
	from: AuthenticationState
	/** The state to copy to. */
	to: AuthenticationState
	/** Maximum records buffered between a `list` pull and a `set` push. Defaults to 100. */
	batchSize?: number
	/**
	 * Skip existing records when the destination can list their IDs. If
	 * `listIds` is absent or fails for a type, records of that type may be
	 * overwritten. Defaults to true.
	 */
	skipExisting?: boolean
	/** Gets how many records of each type were copied. */
	logger?: ILogger
	/**
	 * When `true`, after copying every type the migrator enumerates the source
	 * AND the destination to verify the id sets match. Adds a full extra pass
	 * over the source. Defaults to true. The result's `verified` flag reflects
	 * the outcome — set this to `false` for very large stores where the verify
	 * pass is too expensive.
	 */
	verify?: boolean
}

/** Every record type that `migrateAuthState` will iterate. */
const ALL_TYPES = [
	'pre-key',
	'session',
	'sender-key',
	'sender-key-memory',
	'app-state-sync-key',
	'app-state-sync-version',
	'lid-mapping',
	'device-list',
	'tctoken',
	'identity-key',
	'message-secret'
] as const satisfies ReadonlyArray<keyof SignalDataTypeMap>

/** Fails to compile when a key type Baileys stores is missing from `ALL_TYPES` */
type UnmigratedTypes = Exclude<keyof SignalDataTypeMap, (typeof ALL_TYPES)[number]>
const allTypesCovered: [UnmigratedTypes] extends [never] ? true : UnmigratedTypes = true
void allTypesCovered

/**
 * Copy Signal records to the destination and credentials in memory only.
 * Await the destination adapter’s `saveCreds()` before reopening the store.
 * Otherwise, you may need to pair the device again.
 *
 * Requirements:
 * - The source store must implement `list(type)` to enumerate records.
 * - The destination's `set(data)` must apply each batch atomically. A crash
 *   between batches can leave the destination partially populated. On retry,
 *   the default `skipExisting: true` skips records the destination enumerates
 *   through `listIds`. If enumeration is unavailable or fails for a type, the
 *   retry can overwrite existing records of that type.
 *
 * Operational notes:
 * - The source is never mutated.
 * - Listing reads bypass the cache layer (see
 *   `makeCacheableSignalKeyStore.list`) so we always observe the durable
 *   content of the source.
 * - When you supply a logger, it reports per-type counts at `info` level.
 *   Verification mismatches appear in the returned `warnings` array.
 *
 * @param options - what to copy, and where
 * @returns how much was copied, and what went wrong
 * @throws `Error` if the source can't list its records, or if the destination has another paired account
 */
export async function migrateAuthState({
	from,
	to,
	batchSize = 100,
	skipExisting = true,
	logger,
	verify = true
}: MigrateAuthStateOptions): Promise<MigrateAuthStateResult> {
	if (!from.keys.list) {
		throw new Error(
			'migrateAuthState: source store does not implement `list(type)`. Upgrade the source adapter or supply the records manually.'
		)
	}

	const [source, destination] = [from, to].map(({ creds }) => creds.signedIdentityKey?.public)
	if (to.creds.me?.id && source && destination && Buffer.compare(source, destination)) {
		throw new Error('migrateAuthState: the destination already has another paired account. Copy to an empty one.')
	}

	const result: MigrateAuthStateResult = {
		creds: { copied: false },
		counts: {},
		verified: false,
		warnings: []
	}

	// 1. Copy creds. `AuthenticationState.creds` is a plain object — `Object.assign`
	//    in-place onto the destination keeps the property writes typed against
	//    `AuthenticationCreds` instead of routing every key through paired
	//    `any` casts. Callers that use the destination's `saveCreds`-style API
	//    are expected to persist.
	Object.assign(to.creds, from.creds)

	result.creds.copied = true
	logger?.info('migrateAuthState: creds copied')

	/**
	 * Build a single-type `SignalDataSet` payload for `to.keys.set`. The
	 * inputs (`type: T`, `batch: { [id]: SignalDataTypeMap[T] | null }`) are
	 * strongly typed; the assignment to `payload[type]` requires one narrow
	 * cast because `SignalDataSet` is a mapped type whose distributive
	 * index TypeScript can't tie back to the caller's `T`. The runtime
	 * shape is unambiguous and the cast is contained to this single
	 * helper instead of the previous \`as any\` at every call site.
	 */
	function buildSetPayload<T extends keyof SignalDataTypeMap>(
		type: T,
		batch: { [id: string]: SignalDataTypeMap[T] | null }
	): SignalDataSet {
		const payload: SignalDataSet = {}
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		;(payload as any)[type] = batch
		return payload
	}

	// 2. Per-type record migration.
	for (const type of ALL_TYPES) {
		let batch: { [id: string]: SignalDataTypeMap[typeof type] | null } = {}
		let batchCount = 0
		let total = 0

		// `flush` is INTENTIONALLY not wrapped in the listing try/catch below:
		// a destination write failure must propagate so the migration rejects
		// and the operator notices, rather than getting silently logged as a
		// "source enumeration" warning.
		const flush = async () => {
			if (batchCount === 0) return
			await to.keys.set(buildSetPayload(type, batch))
			total += batchCount
			batch = {}
			batchCount = 0
		}

		// Optional: pre-fetch destination ids so we skip records already there.
		let existingIds: Set<string> | null = null
		if (skipExisting && to.keys.listIds) {
			existingIds = new Set<string>()
			try {
				for await (const id of to.keys.listIds(type)) existingIds.add(id)
			} catch (e) {
				result.warnings.push(`failed to enumerate existing destination ids for ${type}: ${String(e)}`)
				existingIds = null
			}
		}

		// Drain the source iterator and stage records in `batch`. Source-side
		// errors are recoverable (we record a warning per type, then continue
		// to the next type so a partially-listable source doesn't lose every
		// other type's records). Destination-side errors are NOT — they're
		// surfaced by letting the `flush` outside this try propagate.
		let isFlushing = false
		try {
			for await (const [id, value] of from.keys.list(type)) {
				if (existingIds?.has(id)) continue
				batch[id] = value
				batchCount++
				if (batchCount >= batchSize) {
					isFlushing = true
					await flush()
					isFlushing = false
				}
			}
		} catch (e) {
			if (isFlushing) throw e
			result.warnings.push(`failed to enumerate source records for ${type}: ${String(e)}`)
		}

		// Final flush: outside the listing try/catch so a destination
		// `to.keys.set` failure aborts the migration. The caller's `await`
		// rejects with the underlying store error.
		await flush()

		result.counts[type] = total
		logger?.info({ type, count: total }, 'migrateAuthState: copied type')
	}

	// 3. Verify (best-effort).
	if (verify) {
		const verifyOk = await verifyMigration(from, to, logger, result.warnings)
		result.verified = verifyOk
	}

	logger?.info(
		{ counts: result.counts, verified: result.verified, warnings: result.warnings.length },
		'migrateAuthState: done'
	)
	return result
}

async function verifyMigration(
	from: AuthenticationState,
	to: AuthenticationState,
	logger: ILogger | undefined,
	warnings: string[]
): Promise<boolean> {
	if (!from.keys.listIds && !from.keys.list) return false
	if (!to.keys.listIds && !to.keys.list) return false

	let ok = true
	for (const type of ALL_TYPES) {
		const fromIds = await collectIds(from, type)
		const toIds = await collectIds(to, type)
		// A null from `collectIds` means we couldn't enumerate that side at
		// all — that's a verification gap, not a clean pass. Surface it as
		// a warning and fail the overall verified flag.
		if (fromIds === null || toIds === null) {
			warnings.push(`verification skipped for ${type}: unable to enumerate one side`)
			ok = false
			continue
		}

		for (const id of fromIds) {
			if (!toIds.has(id)) {
				warnings.push(`destination missing ${type}:${id}`)
				ok = false
			}
		}

		// Symmetric check: destination should not have records the source
		// doesn't. An extra id in `to` means either a stale leftover from a
		// prior partial run or an unrelated write to the destination during
		// migration — both are signal worth surfacing.
		// Accounts of a store with a LID layout share the LIDs, so there others can have saved more.
		if (type === 'lid-mapping' && to.keys.lidLayout) continue
		for (const id of toIds) {
			if (!fromIds.has(id)) {
				warnings.push(`destination has unexpected ${type}:${id}`)
				ok = false
			}
		}
	}

	logger?.info({ ok }, 'migrateAuthState: verification complete')
	return ok
}

async function collectIds(state: AuthenticationState, type: keyof SignalDataTypeMap): Promise<Set<string> | null> {
	const out = new Set<string>()
	try {
		if (state.keys.listIds) {
			for await (const id of state.keys.listIds(type)) out.add(id)
		} else if (state.keys.list) {
			for await (const [id] of state.keys.list(type)) out.add(id)
		} else {
			return null
		}

		return out
	} catch {
		return null
	}
}
