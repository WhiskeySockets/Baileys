import { Boom, isBoom } from '@hapi/boom'
import { AsyncLocalStorage } from 'async_hooks'
import { randomBytes } from 'crypto'
import { DEFAULT_CACHE_TTLS } from '../Defaults'
import type {
	AuthenticationCreds,
	CacheStore,
	RecordRef,
	SignalDataSet,
	SignalDataTypeMap,
	SignalKeyStore,
	SignalKeyStoreWithRecordTransaction,
	TransactionCapabilityOptions,
	TransactionScope
} from '../Types'
import { DisconnectReason } from '../Types'
import { runOutsideContext } from './async-context'
import { Curve, signedKeyPair } from './crypto'
import { describeError } from './describe-error'
import { generateRegistrationId } from './generics'
import { getKeySource, keyCaches, waitForRetry } from './key-owner'
import { LiveMap } from './live-map'
import { type LockRef, makeLockManager } from './lock-manager'
import type { ILogger } from './logger'
import { PreKeyManager } from './pre-key-manager'
import { SignalKeyCache } from './signal-key-cache'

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
	heldLocks: Set<string>
	/** Sealed by `transactWith` after the work() promise resolves; further writes from detached async become no-ops. */
	sealed: boolean
}

const LEGACY_NAMESPACE = '__legacy__'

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
	readonly pendingReads: Map<string, PendingReads>
	/** How many write each record now. A save counts from before it changes the store */
	readonly writing: LiveMap<string, number>
	/**
	 * The records whose value in the cache can be old, or `EVERYTHING`, and the attempt to remove it. Until one succeeds,
	 * only the store is used
	 */
	readonly outdated: Map<string, object | undefined>
}
const EVERYTHING = ''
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
	store = getKeySource(store)
	const builtIn = new SignalKeyCache(DEFAULT_CACHE_TTLS.SIGNAL_STORE)
	const cache: CacheStore = _cache ?? builtIn

	const cacheLocks = makeLockManager()
	const state: CacheState = cacheStates.get(cache) ?? {
		pendingReads: new Map(),
		writing: new LiveMap(),
		outdated: new Map()
	}
	cacheStates.set(cache, state)
	const { pendingReads, writing, outdated } = state

	function getUniqueId(type: string, id: string) {
		return `${type}.${id}`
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
		const waiting: Promise<void>[] = []
		for (const id of ids) {
			const ref = { namespace: type, id }
			const key = getUniqueId(type, id)
			if (!_cache && cacheLocks.isFree?.(ref)) whileFree(id, key)
			else waiting.push(cacheLocks.withLock(ref, () => whileLocked(id, key)))
		}

		if (waiting.length) await Promise.all(waiting)
	}

	/** Gives the error if it fails. It is tried again when the record is used */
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
			await (key === EVERYTHING ? cache.flushAll() : cache.del(key))
			if (outdated.get(key) === attempt) outdated.delete(key)
		} catch (err) {
			if (outdated.get(key) === attempt) outdated.set(key, undefined)
			return { err }
		}
	}

	const isOutdated = (key: string) => {
		if (!outdated.size) return false
		const pending = [EVERYTHING, key].filter(each => outdated.has(each))
		for (const each of pending) void remove(each)
		return pending.length > 0
	}

	const beginWrite = (key: string) => {
		const others = writing.get(key) ?? 0
		// nobody knows which of them the cache gets last
		if (others) outdated.set(key, undefined)
		writing.set(key, others + 1)
	}

	const endWrite = async (key: string) => {
		const others = writing.get(key)! - 1
		if (others) {
			writing.set(key, others)
			return
		}

		writing.delete(key)
		if (outdated.size && outdated.has(key)) await remove(key)
	}

	/** What is being written now can be older than what the store has */
	const distrustWrites = () => {
		for (const key of writing.keys()) outdated.set(key, undefined)
	}

	const cached: SignalKeyStore = {
		async get(type, ids) {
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
				for (const id in data[type as keyof SignalDataTypeMap]) {
					refs.push({ namespace: type, id })
				}
			}

			await cacheLocks.withLocks(refs, async () => {
				const keys = refs.map(({ namespace, id }) => getUniqueId(namespace, id))
				let hasFailed = false
				keys.forEach(beginWrite)
				try {
					try {
						// Durable store FIRST
						await store.set(data)
					} finally {
						// also after an error: the store can have saved some of it
						if (pendingReads.size) keys.forEach(key => pendingReads.delete(key))
					}

					let updated = 0
					for (const type in data) {
						for (const id in data[type as keyof SignalDataTypeMap]) {
							const value = data[type as keyof SignalDataTypeMap]![id]
							const key = getUniqueId(type, id)
							if (isOutdated(key)) continue

							// `null` is the delete sentinel — evict rather than
							// caching `null`. Otherwise the read path (post-
							// tombstone filter) would treat the slot as a cache
							// hit and short-circuit the store lookup, masking
							// any later writes from sibling adapters until TTL.
							if (value === null || value === undefined) {
								await cache.del(key)
							} else {
								await cache.set(key, value)
							}

							updated += 1
						}
					}

					logger?.trace({ keys: updated }, 'updated cache after durable write')
				} catch (error) {
					// Nobody knows what was saved: a connection can be lost after the save. So the
					// records leave the cache, and the next `get` asks the store.
					for (const key of keys) outdated.set(key, undefined)
					hasFailed = true
					throw error
				} finally {
					const removing = Promise.all(keys.map(endWrite))
					// after a save that worked, nobody has to wait for a cache that may not answer
					if (hasFailed) await removing
				}
			})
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
	keyCaches.set(cached, {
		store,
		values: cache,
		forget: recordIds => {
			pendingReads.clear()
			distrustWrites()
			void Promise.all([...(recordIds ?? [EVERYTHING])].map(remove)).then(results => {
				const failed = results.find(Boolean)
				if (failed) logger?.warn(failed, 'could not remove old values from the key cache')
			})
		}
	})
	return cached
}

/** How long a key store call may take before it is logged */
const STORE_CALL_WARN_MS = 30_000

/**
 * Logs a warning once about each store call that hasn't finished after `STORE_CALL_WARN_MS`. It only reports: the
 * call, and whoever waits for its records, keep waiting. All calls share one timer, which stops when none is running
 * or all running ones were reported.
 */
const createStoreWatchdog = (logger: ILogger) => {
	type StoreCall = { op: 'get' | 'set'; types: string[]; startedAt: number }
	const running = new Set<StoreCall>()
	let timer: ReturnType<typeof setInterval> | undefined

	const sweep = () => {
		const now = performance.now()
		for (const call of running) {
			const elapsedMs = Math.round(now - call.startedAt)
			if (elapsedMs < STORE_CALL_WARN_MS) continue

			running.delete(call)
			logger.warn({ op: call.op, types: call.types, elapsedMs }, 'key store call has not finished')
		}

		if (!running.size) {
			clearInterval(timer)
			timer = undefined
		}
	}

	return async <T>(op: StoreCall['op'], types: string[], result: T | Promise<T>): Promise<T> => {
		const call: StoreCall = { op, types, startedAt: performance.now() }
		running.add(call)
		if (!timer) {
			timer = runOutsideContext(() => setInterval(sweep, STORE_CALL_WARN_MS / 6))
			timer.unref?.()
		}

		try {
			return await result
		} finally {
			running.delete(call)
		}
	}
}

/**
 * A single AsyncLocalStorage shared by all stores, holding each store's transaction
 * context keyed by store. On Node versions where AsyncLocalStorage is built on
 * async_hooks, an instance that has run once stays registered for the life of
 * the process, so creating one per socket made every later async operation
 * pay for every socket ever created.
 */
const sharedTxStorage = new AsyncLocalStorage<Map<object, TransactionContext>>()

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
		getStore: () => sharedTxStorage.getStore()?.get(owner),
		run: <T>(ctx: TransactionContext, work: () => Promise<T>) => {
			const contexts = new Map(sharedTxStorage.getStore())
			contexts.set(owner, ctx)
			return sharedTxStorage.run(contexts, work)
		}
	}
	const locks = makeLockManager()
	const watch = createStoreWatchdog(logger)
	const readStore: SignalKeyStore['get'] = async (type, ids) => watch('get', [type], state.get(type, ids))
	const preKeyManager = new PreKeyManager({ get: readStore, set: data => state.set(data) }, logger)

	/**
	 * Check if currently in a transaction
	 */
	function isInTransaction(): boolean {
		return !!txStorage.getStore()
	}

	/**
	 * Commit transaction with retries
	 */
	async function commitWithRetry(mutations: SignalDataSet): Promise<void> {
		if (Object.keys(mutations).length === 0) {
			logger.trace('no mutations in transaction')
			return
		}

		logger.trace('committing transaction')

		for (let attempt = 0; attempt < maxCommitRetries; attempt++) {
			try {
				await watch('set', Object.keys(mutations), state.set(mutations))
				logger.trace({ mutationCount: Object.keys(mutations).length }, 'committed transaction')
				return
			} catch (error) {
				const retriesLeft = maxCommitRetries - attempt - 1
				logger.warn(`failed to commit mutations, retries left=${retriesLeft}`)

				// the socket doesn't own its keys any more
				if (isBoom(error, DisconnectReason.connectionClosed)) throw error
				if (retriesLeft === 0) {
					const keys = Object.fromEntries(
						Object.entries(mutations).map(([type, records]) => [type, Object.keys(records).length])
					)
					logger.error({ err: describeError(error), keys }, 'gave up saving keys')
					throw error
				}

				await waitForRetry(state, delayBetweenTriesMs)
			}
		}
	}

	return {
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
				const fetched = await locks.withLock({ namespace: '__type__', id: type }, () => readStore(type, missing))

				// Update cache
				ctx.cache[type] = ctx.cache[type] || ({} as any)
				Object.assign(ctx.cache[type]!, fetched)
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

				await locks.withLocks(lockRefs, async () => {
					if ('pre-key' in data) {
						await preKeyManager.validateDeletions(data, 'pre-key')
					}

					// `validateDeletions` may have emptied the pre-key bucket
					// (every targeted id was already gone). Skip `state.set` if
					// every bucket is empty — no work to do, and writing
					// `{ 'pre-key': {} }` is a wasteful no-op against the
					// storage adapter.
					let hasAny = false
					for (const t of types) {
						const bucket = data[t]
						if (bucket && Object.keys(bucket).length > 0) {
							hasAny = true
							break
						}
					}

					if (hasAny) {
						await watch('set', Object.keys(data), state.set(data))
					}
				})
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
					await preKeyManager.processOperations(data, key, ctx.cache, ctx.mutations, true)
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
			const existing = txStorage.getStore()

			// Re-entry on a lock the outer scope already holds: bypass to avoid
			// self-deadlock. Different keys, however, must acquire their own lock.
			if (existing?.heldLocks.has(lockKey)) {
				logger.trace({ key }, 'reusing held legacy lock')
				return work()
			}

			return locks.withLock({ namespace: LEGACY_NAMESPACE, id: key }, async () => {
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
					await commitWithRetry(ctx.mutations)
					logger.trace({ dbQueries: ctx.dbQueries }, 'transaction completed')
					return result
				} catch (err) {
					ctx.sealed = true
					logger.error({ err }, 'transaction failed, rolling back')
					throw err
				}
			})
		},

		transactWith: async <T>(scope: TransactionScope, work: () => Promise<T>): Promise<T> => {
			const existing = txStorage.getStore()

			// Determine which records still need a lock — outer scope may already
			// hold some of them, in which case re-acquisition would self-deadlock.
			const needsAcquire = scope.records.filter(r => !existing?.heldLocks.has(lockKeyForRecord(r)))
			const newLockKeys = needsAcquire.map(lockKeyForRecord)
			const lockRefs = needsAcquire.map(r => ({ namespace: r.type, id: r.id }))

			// An outer transaction notes these locks once this one has them. If that happened at once, another one that
			// starts next to it in the same outer transaction would take them for its own.
			const withLocks = <R>(refs: LockRef[], run: () => Promise<R>) => locks.withLocks(refs, run, { later: !!existing })

			return withLocks(lockRefs, async () => {
				if (existing) {
					// Nested transaction — share outer's ctx, mark the newly held
					// locks so deeper nesting sees them as held.
					for (const k of newLockKeys) existing.heldLocks.add(k)
					try {
						return await work()
					} finally {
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
					await commitWithRetry(ctx.mutations)
					logger.trace({ dbQueries: ctx.dbQueries }, 'transactWith completed')
					return result
				} catch (err) {
					ctx.sealed = true
					logger.error({ err }, 'transactWith failed, rolling back')
					throw err
				}
			})
		},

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

/**
 * Makes credentials for a bot that isn't linked to a phone yet.
 *
 * @returns the credentials
 */
export const initAuthCreds = (): AuthenticationCreds => {
	const identityKey = Curve.generateKeyPair()
	return {
		noiseKey: Curve.generateKeyPair(),
		pairingEphemeralKeyPair: Curve.generateKeyPair(),
		signedIdentityKey: identityKey,
		signedPreKey: signedKeyPair(identityKey, 1),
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
