import { Boom } from '@hapi/boom'
import * as baileysCore from 'baileys-core'
import { randomBytes, randomUUID } from 'crypto'
import { DEFAULT_CACHE_TTLS } from '../Defaults'
import {
	type AuthenticationCreds,
	type CacheStore,
	DisconnectReason,
	type RecordRef,
	type SignalDataSet,
	type SignalDataTypeMap,
	type SignalKeyStore,
	type SignalKeyStoreWithRecordTransaction,
	type TransactionCapabilityOptions,
	type TransactionScope
} from '../Types'
import { runOutsideContext, sharedTxStorage, transactionContexts, transactionOwners } from './async-context'
import { Curve, generateSignalPubKey, signedKeyPair } from './crypto'
import { describeError } from './describe-error'
import { delay, generateRegistrationId } from './generics'
import { canJoinSaves, save } from './joined-saves'
import { LiveMap } from './live-map'
import { type LockRef, makeLockManager } from './lock-manager'
import type { ILogger } from './logger'
import {
	type MappingTransaction,
	mappingTransactions,
	memberInsert,
	sessionMoves,
	withMemberInsert,
	withSessionWatch
} from './member-pairs'
import { getAllocationHooks, type PreKeyAllocationHooks, PreKeyManager } from './pre-key-manager'
import { SignalKeyCache } from './signal-key-cache'
import { hasNativeX25519KeyPair } from './x25519-native'

/**
 * Transaction context stored in AsyncLocalStorage.
 *
 * `heldLocks` tracks every `${namespace} ${id}` lock acquired in the outer
 * scope, including the synthetic `__legacy__` namespace used by the
 * deprecated `transaction(work, key)` API. Inner calls (both legacy and
 * `transactWith`) consult this set to skip re-acquisition of a lock already
 * held by the same async context — preserving re-entry safety,
 * while a lock key that isn't held yet is still acquired.
 */
interface TransactionContext {
	cache: SignalDataSet
	mutations: SignalDataSet
	dbQueries: number
	/** A new job in the same async context must see the result of this save. */
	saving?: Promise<void>
	heldLocks: Set<string>
	/** Sealed by `transactWith` after the work() promise resolves; further writes from detached async become no-ops. */
	sealed: boolean
	onEnd?: MappingTransaction['onEnd']
}

const finishTransaction = (ctx: TransactionContext, committed: boolean) => {
	const callbacks = ctx.onEnd
	ctx.onEnd = undefined
	for (const finish of callbacks ?? []) finish(committed, !committed && !!ctx.saving)
}

const LEGACY_NAMESPACE = '__legacy__'
// The built-in cache reads and publishes a mapping batch synchronously. A single
// lock protects both directions, including writes mixed with other key types.
const MAPPING_LOCK = { namespace: 'lid-mapping', id: '' }

/**
 * Build the canonical heldLocks key. Uses the same `\0` (NUL) separator
 * as `LockManager`'s internal `refKey` so the encoding is unambiguous: a
 * namespace or id containing a space would otherwise collide
 * (e.g. `{namespace:'session', id:'a b'}` and `{namespace:'session a', id:'b'}`
 * both produce `'session a b'`), letting the inner-scope re-entry check in
 * `transactWith` bypass acquisition for a record that isn't really held.
 * NUL cannot appear in a valid `SignalDataType` or in any of the synthetic
 * `__legacy__` / `__type__` namespaces, so the encoding is one-to-one.
 */
const lockKeyForRef = (namespace: string, id: string): string => `${namespace}\0${id}`
const lockKeyForRecord = (r: RecordRef): string => lockKeyForRef(r.type, r.id)

/** The reads of one record that run now and began after it was last saved, removed or cached */
type PendingReads = { count: number }
type CacheState = {
	/**
	 * The reads of each record that may cache what they find. For an older one that isn't here any more, the cache can have
	 * dropped the newer value by now.
	 */
	readonly pendingReads: LiveMap<string, PendingReads>
	/** How many write each record now. A save counts from before it changes the store */
	readonly writing: LiveMap<string, number>
	/**
	 * The records whose value in the cache can be old, and the attempt to remove it. Until one succeeds, only the store is
	 * used
	 */
	readonly outdated: Map<string, object | undefined>
}
/** An app can use its cache again for its next socket, while the key store of the old one still reads or writes */
const cacheStates = new WeakMap<CacheStore, CacheState>()

/**
 * Puts a cache in front of a key store, so keys aren't read from disk or a database every time. Changes are
 * written to the store first, then to the cache.
 *
 * @param store - the key store
 * @param logger - gets cache hits
 * @param _cache - the cache to use; by default one in memory that forgets keys after a while
 * @returns the key store to pass as `auth.keys`
 */
export function makeCacheableSignalKeyStore(
	store: SignalKeyStore,
	logger?: ILogger,
	_cache?: CacheStore
): SignalKeyStore {
	return cacheKeys(store, logger, _cache)
}

/**
 * What can change in a store with the layout of whatsmeow without a save under the same name, so that a copy would get
 * outdated: records that have two names, and the LIDs, which other accounts save too.
 */
const isSharedKeyType = (type: string) => type === 'lid-mapping' || type === 'message-secret' || type === 'tctoken'

/** @param prefix - comes before the names of all records in the cache */
function cacheKeys(store: SignalKeyStore, logger?: ILogger, _cache?: CacheStore, prefix = ''): SignalKeyStore {
	const builtIn = new SignalKeyCache(DEFAULT_CACHE_TTLS.SIGNAL_STORE)
	const cache: CacheStore = _cache ?? builtIn
	const hasLidLayout = !!store.lidLayout

	// Reads from the built-in cache need no lock manager until the first write.
	let cacheLocks: ReturnType<typeof makeLockManager> | undefined
	const locks = () => (cacheLocks ??= makeLockManager())
	const state: CacheState = cacheStates.get(cache) ?? {
		pendingReads: new LiveMap(),
		writing: new LiveMap(),
		outdated: new Map()
	}
	cacheStates.set(cache, state)
	const { pendingReads, writing, outdated } = state
	/** the pairs of each save that is running or waits for its turn, while the built-in cache is used */
	const pairSaves: NonNullable<SignalDataSet['lid-mapping']>[] = []

	function getUniqueId(type: string, id: string) {
		return prefix ? `${prefix}${type}.${id}` : `${type}.${id}`
	}

	/**
	 * Runs one of the two for each record. A `set` holds the lock of a record from before it writes to the store until the
	 * cache has the new value. The built-in cache answers at once, so nothing gets in between while a record is free, and
	 * it needs no lock of its own. A cache that was passed in can take its time, so there every record is locked.
	 */
	const forEachRecord = async (
		type: string,
		ids: string[],
		whileFree: (id: string, key: string) => void,
		whileLocked: (id: string, key: string) => Promise<void>
	) => {
		if (!_cache && type === 'lid-mapping') {
			const read = () => {
				for (const id of ids) whileFree(id, getUniqueId(type, id))
			}

			// The pairs share one lock, and a save has it for as long as the store takes. So only a read of a pair that is
			// being saved waits for it, not the messages of everybody else.
			if (ids.some(id => pairSaves.some(pairs => id in pairs))) await locks().withLock(MAPPING_LOCK, read)
			else read()
			return
		}

		const waiting: Promise<void>[] = []
		for (const id of ids) {
			const ref = { namespace: type, id }
			const key = getUniqueId(type, id)
			if (!_cache && (!cacheLocks || cacheLocks.isFree?.(ref))) whileFree(id, key)
			else waiting.push(locks().withLock(ref, () => whileLocked(id, key)))
		}

		if (waiting.length) await Promise.all(waiting)
	}

	/** It is tried again when the record is used */
	const remove = async (key: string) => {
		// whoever still writes it could put an old value back, so the last of them removes it
		if (writing.has(key)) {
			outdated.set(key, undefined)
			return
		}

		if (outdated.get(key)) return
		const attempt = {}
		outdated.set(key, attempt)
		try {
			await cache.del(key)
			if (outdated.get(key) === attempt) outdated.delete(key)
		} catch {
			if (outdated.get(key) === attempt) outdated.set(key, undefined)
		}
	}

	const isOutdated = (key: string) => {
		if (!outdated.size || !outdated.has(key)) return false
		void remove(key)
		return true
	}

	const beginWrite = (key: string) => {
		const others = writing.get(key) ?? 0
		// nobody knows which of them the cache gets last
		if (others) outdated.set(key, undefined)
		writing.set(key, others + 1)
	}

	const endWrite = (key: string) => {
		const others = writing.get(key)! - 1
		if (others) {
			writing.set(key, others)
			return
		}

		writing.delete(key)
		if (outdated.size && outdated.has(key)) void remove(key)
	}

	/** What is being written now can be older than what the store has */
	const distrustWrites = () => {
		for (const key of writing.keys()) outdated.set(key, undefined)
	}

	/**
	 * Gives the built-in cache what the store has saved. It answers at once, so many keys need no pause between them.
	 * `null` deletes: a cached `null` would hide what other processes write to the store later.
	 */
	const updateBuiltIn = (data: SignalDataSet) => {
		let updated = 0
		for (const type in data) {
			if (hasLidLayout && isSharedKeyType(type)) continue
			const records: { [id: string]: unknown } = data[type as keyof SignalDataTypeMap]!
			if (type === 'pre-key' && records) {
				updated += builtIn.setPreKeys(
					records as Record<string, SignalDataTypeMap['pre-key'] | null | undefined>,
					outdated.size ? isOutdated : undefined
				)
				continue
			}

			for (const id in records) {
				const key = getUniqueId(type, id)
				if (isOutdated(key)) continue
				const value = records[id]
				if (value === null || value === undefined) builtIn.del(key)
				else builtIn.set(key, value)
				updated++
			}
		}

		return updated
	}

	/** Does the same for a cache that was passed in, and waits for each key. */
	const updateCache = async (data: SignalDataSet) => {
		let updated = 0
		for (const type in data) {
			if (hasLidLayout && isSharedKeyType(type)) continue
			const records: { [id: string]: unknown } = data[type as keyof SignalDataTypeMap]!
			for (const id in records) {
				const key = getUniqueId(type, id)
				if (isOutdated(key)) continue
				const value = records[id]
				if (value === null || value === undefined) await cache.del(key)
				else await cache.set(key, value)
				updated++
			}
		}

		return updated
	}

	const cached: SignalKeyStore = {
		async get(type, ids) {
			if (hasLidLayout && isSharedKeyType(type)) return store.get(type, ids)
			const data: { [_: string]: SignalDataTypeMap[typeof type] } = {}
			const idsToFetch: string[] = []

			const take = (id: string, item: any) => {
				// `null` is the SignalDataSet delete sentinel. A cached
				// `null` (from a previous `set({ type: { id: null } })`)
				// must be treated as a miss for the read API, which
				// returns "absent" by omitting the id — not "present
				// with value null". Without this filter `get` would
				// surface tombstones to libsignal.
				if (typeof item !== 'undefined' && item !== null) {
					data[id] = item
				} else {
					idsToFetch.push(id)
				}
			}

			await forEachRecord(
				type,
				ids,
				(id, key) => take(id, builtIn.get(key)),
				async (id, key) => take(id, isOutdated(key) ? undefined : await cache.get(key))
			)

			if (idsToFetch.length) {
				logger?.trace({ items: idsToFetch.length }, 'loading from store')
				const joined = new Map<string, PendingReads>()
				for (const id of idsToFetch) {
					const key = getUniqueId(type, id)
					if (joined.has(key)) continue
					let reads = pendingReads.get(key)
					if (!reads) pendingReads.set(key, (reads = { count: 0 }))
					reads.count++
					joined.set(key, reads)
				}

				const mayCache = (key: string) => pendingReads.get(key) === joined.get(key)
				let isFound = false
				try {
					const fetched = await store.get(type, idsToFetch)
					/** Gives the value the cache is missing. */
					const settle = (id: string, key: string, current: any) => {
						// A concurrent `set()` may have committed a newer
						// value while `store.get()` was running. Without
						// this we'd overwrite the fresh write with the older
						// fetched value and return stale data.
						if (typeof current !== 'undefined') {
							if (current !== null) data[id] = current
							return
						}

						const item = fetched[id]
						if (item === null || item === undefined) return
						data[id] = item
						return mayCache(key) ? item : undefined
					}

					await forEachRecord(
						type,
						idsToFetch,
						(id, key) => {
							const item = settle(id, key, builtIn.get(key))
							if (item !== undefined) builtIn.set(key, item)
						},
						async (id, key) => {
							const item = settle(id, key, isOutdated(key) ? undefined : await cache.get(key))
							if (item === undefined || writing.has(key) || isOutdated(key)) return
							beginWrite(key)
							try {
								await cache.set(key, item)
							} finally {
								void endWrite(key)
							}
						}
					)
					isFound = true
				} finally {
					for (const [key, reads] of joined) {
						reads.count--
						// a read that failed says nothing about what the others find
						if ((isFound || !reads.count) && mayCache(key)) pendingReads.delete(key)
					}
				}
			}

			return data
		},
		async set(data) {
			// Collect every (type, id) touched by this write so we can hold the
			// full set of per-record locks across the durable write AND the
			// cache update. Using `withLocks` (sorted, dedup'd) prevents
			// deadlock against concurrent overlapping `set` calls.
			const refs: { namespace: string; id: string }[] = []
			for (const type in data) {
				if (!_cache && type === 'lid-mapping') {
					refs.push(MAPPING_LOCK)
					continue
				}

				for (const id in data[type as keyof SignalDataTypeMap]) {
					refs.push({ namespace: type, id })
				}
			}

			const save = async () => {
				const keys: string[] = []
				for (const type in data) {
					if (hasLidLayout && isSharedKeyType(type)) continue
					for (const id in data[type as keyof SignalDataTypeMap]) keys.push(getUniqueId(type, id))
				}

				keys.forEach(beginWrite)
				try {
					try {
						// Durable store FIRST
						await store.set(data)
					} finally {
						// also after an error: the store can have saved some of it
						if (pendingReads.size) keys.forEach(key => pendingReads.delete(key))
					}

					const updated = _cache ? await updateCache(data) : updateBuiltIn(data)
					logger?.trace({ keys: updated }, 'updated cache after durable write')
				} catch (error) {
					// Nobody knows what was saved: a connection can be lost after the save. So the
					// records leave the cache, and the next `get` asks the store.
					for (const key of keys) outdated.set(key, undefined)
					throw error
				} finally {
					// nobody waits for a removal, as the cache may never answer. Until it has, reads ask the store
					for (const key of keys) void endWrite(key)
				}
			}

			const pairs = _cache ? undefined : data['lid-mapping']
			if (!pairs) return locks().withLocks(refs, save)

			pairSaves.push(pairs)
			try {
				await locks().withLocks(refs, save)
			} finally {
				pairSaves.splice(pairSaves.indexOf(pairs), 1)
			}
		},
		async clear() {
			// when this fails, nothing is deleted
			await cache.flushAll()
			// not before, or a save would drop its records although nothing is cleared
			distrustWrites()
			try {
				await store.clear?.()
			} finally {
				// again, so a read during the call doesn't leave an old value here
				pendingReads.clear()
				distrustWrites()
				await cache.flushAll()
			}
		},
		...(store.lidLayout ? { lidLayout: store.lidLayout } : {}),
		...(store.claim
			? {
					claim: (onReplaced: (error: Error) => void) => {
						const claimed = store.claim!(onReplaced)
						if (!_cache) return cacheKeys(claimed, logger)
						// Someone else can have changed the records since this cache was filled, and the socket before this one can
						// still be writing to it. So this one uses names of its own. The others stay, as to empty the cache now could
						// also remove what this one saves meanwhile, and what other accounts have in it.
						return cacheKeys(claimed, logger, _cache, `${randomUUID()}.`)
					}
				}
			: {}),
		// Enumeration cannot be satisfied from the sparse in-memory cache — pass through.
		// A long-running enumeration must not block point reads/writes for the
		// duration of a full-store walk.
		...(store.list
			? {
					list: <T extends keyof SignalDataTypeMap>(type: T) => store.list!(type)
				}
			: {}),
		...(store.listIds
			? {
					listIds: <T extends keyof SignalDataTypeMap>(type: T) => store.listIds!(type)
				}
			: {})
	}
	// a cache that was passed in can be slow or fail for one record, which must not hold up or repeat the save of others
	if (_cache) return cached
	if (!memberInsert(store)) return canJoinSaves(cached, store)
	return canJoinSaves(
		withMemberInsert(cached, members =>
			locks().withLock(MAPPING_LOCK, async () => {
				const insert = memberInsert(store)
				if (!insert) return
				// A confirmed fresh pair goes straight into the caller's mapping cache.
				// Older reads that still run may not cache what they find, rather than keeping a second copy here.
				let hasChanged = true
				try {
					const known = await insert(members)
					hasChanged = !!known
					return known
				} finally {
					// also after an error: the store can have saved some of it
					if (hasChanged) {
						for (const { pnUser, lidUser } of members) {
							for (const id of [pnUser, `${lidUser}_reverse`]) {
								const key = getUniqueId('lid-mapping', id)
								pendingReads.delete(key)
								builtIn.del(key)
							}
						}
					}
				}
			})
		),
		store
	)
}

/** How long a key store call may take before it is logged */
const STORE_CALL_WARN_MS = 30_000

type StoreCall = { op: 'get' | 'set'; types: string[]; startedAt: number }

/**
 * Every store call in flight across all sockets. Sharing one timer means a short-lived socket
 * does not leave a 5-second `setInterval` alive after it closes.
 * The logger is the value here, not a field of the call: V8 allocates about 440 bytes more for each call with it.
 */
const runningStoreCalls = new Map<StoreCall, ILogger>()
let storeWatchdogTimer: ReturnType<typeof setInterval> | undefined
let storeWatchdogSetInterval: typeof setInterval | undefined

const sweepStoreCalls = () => {
	const now = performance.now()
	for (const [call, logger] of runningStoreCalls) {
		const elapsedMs = Math.round(now - call.startedAt)
		if (elapsedMs < STORE_CALL_WARN_MS) continue

		runningStoreCalls.delete(call)
		logger.warn({ op: call.op, types: call.types, elapsedMs }, 'key store call has not finished')
	}

	if (!runningStoreCalls.size) {
		clearInterval(storeWatchdogTimer)
		storeWatchdogTimer = undefined
		storeWatchdogSetInterval = undefined
	}
}

/**
 * Logs a warning once about each store call that hasn't finished after `STORE_CALL_WARN_MS`. It only reports: the
 * call, and whoever waits for its records, keep waiting. All stores share one timer, which stops when none is running
 * or all running ones were reported.
 */
const watchStoreCall = async <T>(
	logger: ILogger,
	op: StoreCall['op'],
	types: string[],
	result: T | Promise<T>
): Promise<T> => {
	const call: StoreCall = { op, types, startedAt: performance.now() }
	runningStoreCalls.set(call, logger)
	if (!storeWatchdogTimer || storeWatchdogSetInterval !== setInterval) {
		if (storeWatchdogTimer) clearInterval(storeWatchdogTimer)
		storeWatchdogSetInterval = setInterval
		storeWatchdogTimer = runOutsideContext(() => setInterval(sweepStoreCalls, STORE_CALL_WARN_MS / 6))
		storeWatchdogTimer.unref?.()
	}

	try {
		return await result
	} finally {
		runningStoreCalls.delete(call)
	}
}

const hasRecords = (data: SignalDataSet) =>
	Object.values(data).some(bucket => !!bucket && Object.keys(bucket).length > 0)

/**
 * Adds transactions to a key store. Changes made inside one are saved with a single `set()` at the end, and another
 * transaction of the same kind on the same records waits. Whether a failed save can leave some of the changes behind
 * depends on the store. The socket does this for you.
 *
 * @param state - the key store
 * @param logger - gets warnings
 * @param options - how often to try to save, and how long to wait in between
 * @returns the key store with `transaction()` and `transactWith()`
 */
export const addTransactionCapability = (
	state: SignalKeyStore,
	logger: ILogger,
	{ maxCommitRetries, delayBetweenTriesMs }: TransactionCapabilityOptions
): SignalKeyStoreWithRecordTransaction => {
	// key into the shared transaction storage; contexts of other stores stay invisible here
	const owner = {}
	const txStorage = {
		getStore: () => sharedTxStorage.getStore()?.get(owner) as TransactionContext | undefined,
		run: <T>(ctx: TransactionContext, work: () => Promise<T>) => {
			const contexts = new Map(sharedTxStorage.getStore())
			contexts.set(owner, ctx)
			return sharedTxStorage.run(contexts, work)
		}
	}
	let transactionLocks: ReturnType<typeof makeLockManager> | undefined
	const locks = () => (transactionLocks ??= makeLockManager())
	// 0 means without a retry. Without a single try the changes would be lost, and nobody would hear of it.
	const commitAttempts = maxCommitRetries >= 1 ? Math.ceil(maxCommitRetries) : 1
	const readStore: SignalKeyStore['get'] = async (type, ids) =>
		watchStoreCall(logger, 'get', [type], state.get(type, ids))
	const preKeyManager = new PreKeyManager({ get: readStore, set: data => state.set(data) }, logger)
	/**
	 * The locks of each `transactWith` and plain `set` that waits or runs right now. Every message adds and removes some, so
	 * this is an array and not a Set, and the empty one stays: neither has to make a new table each time.
	 */
	const inUse: LockRef[][] = [[]]
	/** for each session watch: the users whose sessions may have changed since it began */
	const watches = new Set<Set<string>>()
	const addUsers = (users: Set<string>, refs: LockRef[]) => {
		// a move to a LID leaves nothing under the phone number
		if (refs.some(({ namespace }) => namespace === 'device-list')) return
		for (const { namespace, id } of refs) if (namespace === 'session') users.add(id.split(/[._]/, 1)[0]!)
	}

	const noteUse = (refs: LockRef[]) => {
		inUse.push(refs)
		if (watches.size) for (const users of watches) addUsers(users, refs)
	}

	/** Call it once for all that `noteUse` was called with. */
	const noteEnd = (refs: LockRef[]) => {
		const last = inUse.pop()!
		if (last !== refs) inUse[inUse.indexOf(refs)] = last
	}

	/**
	 * Check if currently in a transaction
	 */
	function isInTransaction(): boolean {
		return !!txStorage.getStore()
	}

	const hasClaim = !!state.claim

	/**
	 * Commit transaction with retries. By the time of a retry, the socket of an `allocation` may have been replaced by
	 * one that saved other pre-keys at the same IDs. Those are on the server, so they must not be replaced.
	 */
	function commitWithRetry(
		mutations: SignalDataSet,
		commit: (attempt: number) => ReturnType<SignalKeyStore['set']>,
		allocation?: PreKeyAllocationHooks
	): Promise<void> | undefined {
		const types = Object.keys(mutations)
		if (types.length === 0) {
			logger.trace('no mutations in transaction')
			return
		}

		logger.trace('committing transaction')
		// Not awaited here, as this runs for every message and one async function around the save is enough.
		return retryCommit(types, attempt => watchStoreCall(logger, 'set', types, commit(attempt)), allocation, mutations)
	}

	/** Whether saves keep failing, also from one to the next. */
	let isFailing = false
	const noteSaved = () => {
		if (!isFailing) return
		isFailing = false
		logger.info('keys are saved again')
	}

	async function retryCommit<T>(
		types: string[],
		commit: (attempt: number) => Promise<T>,
		allocation?: PreKeyAllocationHooks,
		mutations?: SignalDataSet
	): Promise<T | undefined> {
		for (let attempt = 0; attempt < commitAttempts; attempt++) {
			let isTaken = false
			try {
				allocation?.assertNeeded()
				if (allocation && attempt > 0 && mutations) {
					isTaken = await preKeyManager.isTaken(mutations)
					// it can end during the read
					allocation.assertNeeded()
					if (isTaken) {
						allocation.onTaken?.()
						throw new Boom('another socket saved other pre-keys at these IDs', { statusCode: 409 })
					}
				}

				const saved = await commit(attempt)
				// an insert of members that gives nothing back has saved nothing, and neither has a save without records
				if (isFailing && (mutations ? hasRecords(mutations) : saved)) noteSaved()

				logger.trace({ mutationCount: types.length }, 'committed transaction')
				return saved
			} catch (error) {
				// neither gets better with another try
				allocation?.assertNeeded()
				if (isTaken) throw error
				// The store belongs to another socket or process now, so trying again can only fail.
				if (hasClaim && (error as Boom)?.output?.statusCode === DisconnectReason.connectionReplaced) throw error
				const retriesLeft = commitAttempts - attempt - 1
				// a short failure is over at the next try, and nobody has to act on it
				const level = isFailing || attempt > 0 ? 'error' : 'warn'
				logger[level](
					{ err: describeError(error), types },
					`could not save keys, ${retriesLeft ? 'messages wait until it works' : 'giving up'}, retries left=${retriesLeft}`
				)
				isFailing = level === 'error' || retriesLeft === 0

				if (retriesLeft === 0) {
					throw error
				}

				await delay(delayBetweenTriesMs)
			}
		}
	}

	const keys: SignalKeyStoreWithRecordTransaction = {
		get: async (type, ids) => {
			const ctx = txStorage.getStore()

			if (!ctx) {
				// No transaction - direct read without exclusive lock for concurrency
				return readStore(type, ids)
			}

			// In transaction - check cache first
			const cached = ctx.cache[type] || {}
			const missing = ids.filter(id => !(id in cached))

			if (missing.length > 0) {
				ctx.dbQueries++
				logger.trace({ type, count: missing.length }, 'fetching missing keys in transaction')

				// Per-type read serialization, same semantic as before but routed
				// through the canonical LockManager instead of a private PQueue.
				const fetched = await locks().withLock({ namespace: '__type__', id: type }, () => readStore(type, missing))

				const cache: Record<string, unknown> = (ctx.cache[type] ??= {})
				const written = ctx.mutations[type]
				if (!written) Object.assign(cache, fetched)
				// A write or deletion in this transaction wins over an outstanding read.
				else for (const id in fetched) if (!(id in written)) cache[id] = fetched[id]
				// Reads of the same type run in order, so a later miss supersedes an earlier hit.
				for (const id of missing) {
					if (cache[id] && !(written && id in written) && !(fetched && id in fetched)) cache[id] = undefined
				}
			}

			// Return requested ids from cache
			const result: { [key: string]: any } = {}
			for (const id of ids) {
				const value = ctx.cache[type]?.[id]
				if (value !== undefined && value !== null) {
					result[id] = value
				}
			}

			return result
		},

		set: async data => {
			const ctx = txStorage.getStore()

			if (!ctx) {
				// No transaction — hold per-record locks across pre-key
				// validation AND the durable write, then issue ONE
				// `state.set(data)` covering every type. This closes:
				//   - validation and write see the same store snapshot;
				//   - cross-type atomicity. A caller passing
				//         `{ session, 'identity-key' }` cannot have one type
				//         commit while the other fails — readers never observe
				//         torn cross-type state at this layer.
				//
				// The locks use `{ namespace: type, id }` — the SAME shape
				// `transactWith` uses — so a non-transactional
				// `keys.set({ session: { jid: ... } })` correctly serializes
				// against an in-flight `transactWith({ records: [{ type:
				// 'session', id: jid }] }, ...)` on the same record.
				const types = Object.keys(data) as Array<keyof SignalDataTypeMap>
				const lockRefs: { namespace: string; id: string }[] = []
				for (const type of types) {
					const bucket = data[type]
					if (!bucket) continue
					for (const id of Object.keys(bucket)) {
						lockRefs.push({ namespace: type, id })
					}
				}

				// without the device lists, by which a watch knows a move
				const sessionRefs = lockRefs.filter(({ namespace }) => namespace === 'session')
				noteUse(sessionRefs)
				const saving = locks().withLocks(lockRefs, async () => {
					if ('pre-key' in data) {
						await preKeyManager.validateDeletions(data, 'pre-key')
					}

					// `validateDeletions` may have emptied the pre-key bucket
					// (every targeted id was already gone). Skip `state.set` if
					// every bucket is empty — no work to do, and writing
					// `{ 'pre-key': {} }` is a wasteful no-op against the
					// storage adapter.
					if (hasRecords(data)) {
						await watchStoreCall(logger, 'set', Object.keys(data), state.set(data))
						noteSaved()
					}
				})
				try {
					await saving
				} finally {
					noteEnd(sessionRefs)
				}

				return
			}

			// Detached async (setImmediate, process.nextTick,
			// unawaited promises) inherits the AsyncLocalStorage context. After
			// the outer work() resolves the context is sealed; writes from such
			// orphaned callbacks become no-ops rather than silently mutating
			// already-committed state.
			if (ctx.sealed) {
				logger.warn({ types: Object.keys(data) }, 'transaction context is sealed; ignoring detached write (M5 guard)')
				return
			}

			// In transaction - update cache and mutations
			logger.trace({ types: Object.keys(data) }, 'caching in transaction')

			for (const key_ in data) {
				const key = key_ as keyof SignalDataTypeMap

				// Ensure structures exist
				ctx.cache[key] = ctx.cache[key] || ({} as any)
				ctx.mutations[key] = ctx.mutations[key] || ({} as any)

				// Special handling for pre-keys
				if (key === 'pre-key') {
					await preKeyManager.processOperations(data, key, ctx.cache, ctx.mutations, true, ctx)
					if (ctx.sealed) return
				} else {
					// Normal key types
					Object.assign(ctx.cache[key]!, data[key])
					Object.assign(ctx.mutations[key]!, data[key])
				}
			}
		},

		isInTransaction,

		transaction: async (work, key) => {
			const lockKey = lockKeyForRef(LEGACY_NAMESPACE, key)
			const current = txStorage.getStore()
			const existing = current?.sealed ? undefined : current
			if (current?.saving) await current.saving.catch(() => {})

			// Re-entry on a lock the outer scope already holds: bypass to avoid
			// self-deadlock. Different keys, however, must acquire their own lock.
			if (existing?.heldLocks.has(lockKey)) {
				logger.trace({ key }, 'reusing held legacy lock')
				return work()
			}

			return locks().withLock({ namespace: LEGACY_NAMESPACE, id: key }, async () => {
				if (existing) {
					// Nested under an outer transaction we're now properly locked
					// against. Share the outer's mutation accumulator so all
					// writes commit together at the outermost level.
					existing.heldLocks.add(lockKey)
					try {
						return await work()
					} finally {
						existing.heldLocks.delete(lockKey)
					}
				}

				const ctx: TransactionContext = {
					cache: {},
					mutations: {},
					dbQueries: 0,
					heldLocks: new Set([lockKey]),
					sealed: false
				}

				logger.trace('entering transaction')

				try {
					const result = await txStorage.run(ctx, work)
					ctx.sealed = true
					// Saved at once, not joined: without locks on its records, a later plain `set()` of one could get ahead.
					ctx.saving = commitWithRetry(
						ctx.mutations,
						() => state.set(ctx.mutations),
						getAllocationHooks(work, ctx.mutations)
					)
					await ctx.saving
					if (ctx.onEnd) finishTransaction(ctx, true)
					logger.trace({ dbQueries: ctx.dbQueries }, 'transaction completed')
					return result
				} catch (err) {
					ctx.sealed = true
					if (ctx.onEnd) finishTransaction(ctx, false)

					logger.error({ err: describeError(err) }, 'transaction failed, rolling back')
					throw err
				} finally {
					ctx.saving = undefined
				}
			})
		},

		transactWith: async <T>(scope: TransactionScope, work: () => Promise<T>): Promise<T> => {
			const current = txStorage.getStore()
			const existing = current?.sealed ? undefined : current
			if (current?.saving) await current.saving.catch(() => {})

			// Determine which records still need a lock — outer scope may already
			// hold some of them, in which case re-acquisition would self-deadlock.
			const needsAcquire = scope.records.filter(r => !existing?.heldLocks.has(lockKeyForRecord(r)))
			const newLockKeys = needsAcquire.map(lockKeyForRecord)
			const lockRefs = needsAcquire.map(r => ({ namespace: r.type, id: r.id }))

			// An outer transaction notes these locks once this one has them. If that happened at once, another one that
			// starts next to it in the same outer transaction would take them for its own.
			const withLocks = <R>(refs: LockRef[], run: () => Promise<R>) =>
				locks().withLocks(refs, run, { later: !!existing })

			const notedRefs = sessionMoves.has(scope.records) ? [] : lockRefs
			noteUse(notedRefs)
			return withLocks(lockRefs, async () => {
				if (existing) {
					// Nested transaction — share outer's ctx, mark the newly held
					// locks so deeper nesting sees them as held.
					for (const k of newLockKeys) existing.heldLocks.add(k)
					try {
						return await work()
					} finally {
						noteEnd(notedRefs)
						for (const k of newLockKeys) existing.heldLocks.delete(k)
					}
				}

				const ctx: TransactionContext = {
					cache: {},
					mutations: {},
					dbQueries: 0,
					heldLocks: new Set(newLockKeys),
					sealed: false
				}

				logger.trace({ records: scope.records.length }, 'entering transactWith')

				try {
					const result = await txStorage.run(ctx, work)
					ctx.sealed = true
					ctx.saving = commitWithRetry(ctx.mutations, attempt => save(state, ctx.mutations, attempt > 0))
					await ctx.saving
					if (ctx.onEnd) finishTransaction(ctx, true)
					logger.trace({ dbQueries: ctx.dbQueries }, 'transactWith completed')
					return result
				} catch (err) {
					ctx.sealed = true
					if (ctx.onEnd) finishTransaction(ctx, false)

					logger.error({ err: describeError(err) }, 'transactWith failed, rolling back')
					throw err
				} finally {
					ctx.saving = undefined
					noteEnd(notedRefs)
				}
			})
		},

		...(state.lidLayout ? { lidLayout: state.lidLayout } : {}),
		// The auth state of a socket can be used for the next one. That one adds transactions itself.
		...(state.claim ? { claim: (onReplaced: (error: Error) => void) => state.claim!(onReplaced) } : {}),
		// Enumeration pass-throughs. Transactions over `list`
		// would require a holistic snapshot the cache layer can't provide — these
		// reads bypass the per-key tx cache by design. The built-in adapters
		// implement these; user stores without `list` simply omit
		// these methods (they're optional on the interface).
		...(state.list
			? {
					list: <T extends keyof SignalDataTypeMap>(type: T) => state.list!(type)
				}
			: {}),
		...(state.listIds
			? {
					listIds: <T extends keyof SignalDataTypeMap>(type: T) => state.listIds!(type)
				}
			: {})
	}
	transactionOwners.set(keys, owner)
	mappingTransactions.set(keys, txStorage.getStore)
	transactionContexts.set(keys, () => {
		const ctx = txStorage.getStore()
		if (!ctx?.sealed) return
		return {
			saving: ctx.saving,
			outside: work => {
				const others = new Map(sharedTxStorage.getStore())
				others.delete(owner)
				return sharedTxStorage.run(others, work)
			}
		}
	})
	withSessionWatch(keys, async work => {
		const users = new Set<string>()
		for (const refs of inUse) addUsers(users, refs)
		watches.add(users)
		try {
			await work()
		} finally {
			watches.delete(users)
		}

		return users
	})
	if (!memberInsert(state)) return keys
	return withMemberInsert(keys, async members => {
		if (isInTransaction()) return
		return locks().withLock({ namespace: LEGACY_NAMESPACE, id: 'lid-mapping' }, async () => {
			const insert = memberInsert(state)
			if (insert) return retryCommit(['lid-mapping'], () => insert(members))
		})
	})
}

/**
 * Gives your own JID.
 *
 * @param creds - your credentials
 * @returns the JID
 * @throws `Boom` 401 if no phone is linked yet
 */
export const assertMeId = (creds: AuthenticationCreds): string => {
	const id = creds.me?.id
	if (!id) {
		throw new Boom('Cannot proceed: socket is not authenticated yet (creds.me.id is missing)', { statusCode: 401 })
	}

	return id
}

const generateKeyPairBatch = (
	baileysCore as typeof baileysCore & { _generatePreKeyBatch?: (count: number) => Uint8Array }
)._generatePreKeyBatch

/**
 * Makes credentials for a bot that isn't linked to a phone yet.
 *
 * @returns the credentials
 */
export const initAuthCreds = (): AuthenticationCreds => {
	let identityKey: { private: Uint8Array; public: Uint8Array }
	let noiseKey: { private: Uint8Array; public: Uint8Array }
	let pairingEphemeralKeyPair: { private: Uint8Array; public: Uint8Array }
	let signedPreKey: ReturnType<typeof signedKeyPair>

	// Use native X25519 keygen when available for the four credential keys,
	// otherwise generate them in one WASM batch call.
	if (typeof generateKeyPairBatch === 'function' && !hasNativeX25519KeyPair) {
		const bytes = generateKeyPairBatch(4)
		try {
			const take = (index: number) => {
				const start = index * 64
				return {
					private: Buffer.alloc(32).fill(bytes.subarray(start, start + 32)),
					public: Buffer.alloc(32).fill(bytes.subarray(start + 32, start + 64))
				}
			}

			identityKey = take(0)
			noiseKey = take(1)
			pairingEphemeralKeyPair = take(2)
			const preKey = take(3)
			signedPreKey = {
				keyPair: preKey,
				signature: Curve.sign(identityKey.private, generateSignalPubKey(preKey.public)),
				keyId: 1
			}
		} finally {
			bytes.fill(0)
		}
	} else {
		identityKey = Curve.generateKeyPair()
		noiseKey = Curve.generateKeyPair()
		pairingEphemeralKeyPair = Curve.generateKeyPair()
		signedPreKey = signedKeyPair(identityKey, 1)
	}

	return {
		noiseKey,
		pairingEphemeralKeyPair,
		signedIdentityKey: identityKey,
		signedPreKey,
		registrationId: generateRegistrationId(),
		advSecretKey: randomBytes(32).toString('base64'),
		processedHistoryMessages: [],
		nextPreKeyId: 1,
		firstUnuploadedPreKeyId: 1,
		accountSyncCounter: 0,
		accountSettings: {
			unarchiveChats: false
		},
		registered: false,
		pairingCode: undefined,
		lastPropHash: undefined,
		routingInfo: undefined,
		additionalData: undefined
	}
}
