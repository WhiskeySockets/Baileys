import { Boom } from '@hapi/boom'
import { AsyncLocalStorage } from 'async_hooks'
import { randomBytes } from 'crypto'
import { LRUCache } from 'lru-cache'
import { DEFAULT_CACHE_TTLS } from '../Defaults'
import type {
	AuthenticationCreds,
	CacheStore,
	SignalDataSet,
	SignalDataTypeMap,
	SignalKeyStore,
	SignalKeyStoreWithRecordTransaction,
	TransactionCapabilityOptions
} from '../Types'
import { Curve, signedKeyPair } from './crypto'
import { delay, generateRegistrationId } from './generics'
import { lockKey, type LockOwner, makeLockManager } from './lock-manager'
import type { ILogger } from './logger'
import { PreKeyManager } from './pre-key-manager'

/** What one outermost transaction read and changed. The transactions inside it share it. */
type TransactionState = {
	cache: SignalDataSet
	mutations: SignalDataSet
	dbQueries: number
	/** Set once the outermost work has ended; writes from code it left running are ignored from then on. */
	sealed: boolean
	/** Set when the outermost work, or the save after it, failed. */
	failed: boolean
	/** The save at the end, once it has started. */
	saving?: Promise<void>
	/** Told whether the changes were saved. */
	onEnd: Array<(saved: boolean) => void>
	/** Set once the listeners in `onEnd` were told. */
	ended: boolean
	/** How many writes were ignored because they came after the end. */
	ignored: number
	/** Counts the inner transactions, and which one locked a record last. A read that began before that is outdated. */
	turn: number
	lockedInTurn: Map<string, number>
}

/** Locks (`namespace\0id`) of a transaction and of the ones around it. */
type HeldLocks = {
	keys: readonly string[]
	outer?: HeldLocks
	/** `keys` were given up while the outer transaction went on. */
	released?: boolean
}

const isHeld = (held: HeldLocks | undefined, key: string): boolean =>
	!!held && ((!held.released && held.keys.includes(key)) || isHeld(held.outer, key))

const allKeys = ({ keys, outer }: HeldLocks): string[] => [...(outer ? allKeys(outer) : []), ...keys]

/**
 * What code in a transaction finds in AsyncLocalStorage. `held` are the locks of this transaction
 * and the ones around it, which are not taken again. It leaves out locks of transactions that run beside this one:
 * those have to be waited for.
 */
type TransactionContext = {
	state: TransactionState
	held: HeldLocks
	owner: LockOwner
}

const LEGACY_NAMESPACE = '__legacy__'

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
	const lruCache = new LRUCache<string, SignalDataTypeMap[keyof SignalDataTypeMap]>({
		ttl: DEFAULT_CACHE_TTLS.SIGNAL_STORE * 1000,
		ttlAutopurge: true
	})

	const cache: CacheStore = _cache ?? {
		get: <T>(key: string) => lruCache.get(key) as T | undefined,
		set: (key, value) => void lruCache.set(key, value as SignalDataTypeMap[keyof SignalDataTypeMap]),
		del: key => void lruCache.delete(key),
		flushAll: () => lruCache.clear()
	}

	const cacheLocks = makeLockManager()

	function getUniqueId(type: string, id: string) {
		return `${type}.${id}`
	}

	return {
		async get(type, ids) {
			const data: { [_: string]: SignalDataTypeMap[typeof type] } = {}
			const idsToFetch: string[] = []

			// Per-record locking for the read path. The lock scope is just the
			// cache `get` — point reads on distinct records proceed in parallel.
			await Promise.all(
				ids.map(id =>
					cacheLocks.withLock({ namespace: type, id }, async () => {
						const item = (await cache.get<SignalDataTypeMap[typeof type]>(getUniqueId(type, id))) as any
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
					})
				)
			)

			if (idsToFetch.length) {
				logger?.trace({ items: idsToFetch.length }, 'loading from store')
				const fetched = await store.get(type, idsToFetch)
				// Populate cache + result under per-record locks so a concurrent
				// `set` cannot race with this fetched value being written back.
				await Promise.all(
					idsToFetch.map(id =>
						cacheLocks.withLock({ namespace: type, id }, async () => {
							// Re-check the cache after reacquiring the lock. A
							// concurrent `set()` may have committed a newer
							// value while we were outside the lock running
							// `store.get()`. Without this we'd overwrite the
							// fresh write with the older fetched value and
							// return stale data.
							const current = (await cache.get<SignalDataTypeMap[typeof type]>(getUniqueId(type, id))) as any
							if (typeof current !== 'undefined') {
								if (current !== null) data[id] = current
								return
							}

							const item = fetched[id]
							if (item !== null && item !== undefined) {
								data[id] = item
								// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
								await cache.set(getUniqueId(type, id), item as SignalDataTypeMap[keyof SignalDataTypeMap])
							}
						})
					)
				)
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
				// Durable store FIRST. If it throws the cache is
				// untouched, so a subsequent `get` does not return an
				// uncommitted value.
				await store.set(data)

				let updated = 0
				for (const type in data) {
					for (const id in data[type as keyof SignalDataTypeMap]) {
						const value = data[type as keyof SignalDataTypeMap]![id]
						// `null` is the delete sentinel — evict rather than
						// caching `null`. Otherwise the read path (post-
						// tombstone filter) would treat the slot as a cache
						// hit and short-circuit the store lookup, masking
						// any later writes from sibling adapters until TTL.
						if (value === null || value === undefined) {
							await cache.del(getUniqueId(type, id))
						} else {
							await cache.set(getUniqueId(type, id), value)
						}

						updated += 1
					}
				}

				logger?.trace({ keys: updated }, 'updated cache after durable write')
			})
		},
		async clear() {
			await cache.flushAll()
			await store.clear?.()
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
	const preKeyManager = new PreKeyManager(state, logger)

	/**
	 * Check if currently in a transaction. Code that outlives its transaction is not in it any more.
	 */
	function isInTransaction(): boolean {
		const ctx = txStorage.getStore()
		return !!ctx && !ctx.state.sealed
	}

	/** A listener that throws changes nothing about how the transaction ended, nor for the others. */
	const tell = (listener: (saved: boolean) => void, saved: boolean) => {
		try {
			listener(saved)
		} catch (err) {
			logger.error({ err }, 'transaction listener failed')
		}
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
				await state.set(mutations)
				logger.trace({ mutationCount: Object.keys(mutations).length }, 'committed transaction')
				return
			} catch (error) {
				const retriesLeft = maxCommitRetries - attempt - 1
				logger.warn(`failed to commit mutations, retries left=${retriesLeft}`)

				if (retriesLeft === 0) {
					throw error
				}

				await delay(delayBetweenTriesMs)
			}
		}
	}

	const runOutermost = <T>(keys: readonly string[], work: () => Promise<T>): Promise<T> => {
		const owner: LockOwner = {}
		return locks.withLockKeys(
			keys,
			async () => {
				const state: TransactionState = {
					cache: {},
					mutations: {},
					dbQueries: 0,
					sealed: false,
					failed: false,
					onEnd: [],
					ended: false,
					ignored: 0,
					turn: 0,
					lockedInTurn: new Map()
				}
				const end = (saved: boolean) => {
					for (const listener of state.onEnd) tell(listener, saved)
					state.ended = true
				}

				logger.trace({ locks: keys.length }, 'entering transaction')

				try {
					const result = await txStorage.run({ state, held: { keys }, owner }, work)
					state.sealed = true
					state.saving = commitWithRetry(state.mutations)
					await state.saving
					end(true)
					logger.trace({ dbQueries: state.dbQueries }, 'transaction completed')
					return result
				} catch (err) {
					state.sealed = true
					state.failed = true
					end(false)
					logger.error({ err }, 'transaction failed, rolling back')
					throw err
				}
			},
			owner
		)
	}

	/**
	 * Work inside another transaction. Its changes are saved by the outermost one, so a caller from outside that got
	 * these locks right away would still read the old records. They stay held through a save that follows directly.
	 * They are not held longer than one turn of the event loop without a save: the outer work may be waiting for
	 * that very caller.
	 *
	 * Transactions side by side that take the same locks in a different order would wait for each other forever. The
	 * one that would close the circle is rejected instead: letting it in without the lock could lose an update, and
	 * with that use a ratchet counter twice.
	 */
	const runNested = <T>(outer: TransactionContext, keys: readonly string[], work: () => Promise<T>) =>
		new Promise<T>((resolve, reject) => {
			const { state, held } = outer
			const owner: LockOwner = { parent: outer.owner }
			const locked: HeldLocks = { keys, outer: held }
			const run = async () => {
				try {
					// nobody waited for it, and the outer transaction ended before its turn
					if (state.sealed) {
						runAfter(outer, allKeys(locked), work).then(resolve, reject)
						return
					}

					forgetReads(state, keys)
					resolve(await withoutLostWrites(state, () => txStorage.run({ state, held: locked, owner }, work)))
				} catch (err) {
					reject(err)
				}

				await new Promise(next => setImmediate(next))
				// a failed save is reported by the outermost transaction
				await state.saving?.catch(() => {})
				// code it left running must not go on as if it had them
				locked.released = true
			}

			locks.withLockKeys(keys, run, owner).catch(reject)
		})

	const isChanged = ({ mutations }: TransactionState, type: string, id: string) =>
		id in (mutations[type as keyof SignalDataTypeMap] ?? {})

	/**
	 * Has records read again that were just locked. The transaction may have read them before, without their locks or in
	 * a transaction inside it that gave them up, and others may have changed them since.
	 */
	const forgetReads = (state: TransactionState, keys: readonly string[]) => {
		state.turn++
		for (const key of keys) {
			state.lockedInTurn.set(key, state.turn)
			const end = key.indexOf('\0')
			const type = key.slice(0, end) as keyof SignalDataTypeMap
			const id = key.slice(end + 1)
			if (!isChanged(state, type, id)) delete state.cache[type]?.[id]
		}
	}

	const endedError = () =>
		new Boom('The outer transaction ended before this one. Await transactions inside others', { statusCode: 409 })

	/**
	 * Whether code left running by a transaction that has ended can't have one of its own: it must not save what
	 * belongs to a failed one, and work inside it may hold locks that the new one would wait for.
	 */
	const isBroken = ({ state, owner }: TransactionContext) => state.failed || !!owner.parent

	/** Runs work left over from a transaction that has ended in one of its own, unless the save of the old one fails. */
	const runAfter = <T>(outer: TransactionContext, keys: readonly string[], work: () => Promise<T>): Promise<T> => {
		if (isBroken(outer)) return Promise.reject(endedError())
		return runOutermost(keys, async () => {
			await outer.state.saving?.catch(() => {
				throw endedError()
			})
			return work()
		})
	}

	/**
	 * Fails work that nobody waited for when the outer transaction ended before it wrote. An encrypt would otherwise
	 * give a message whose counter was not saved, and the next message would use that counter again.
	 */
	const withoutLostWrites = async <T>(state: TransactionState, work: () => Promise<T>): Promise<T> => {
		const { ignored } = state
		const result = await work()
		if (state.ignored !== ignored) throw endedError()
		return result
	}

	const runTransaction = <T>(keys: readonly string[], work: () => Promise<T>): Promise<T> => {
		const outer = txStorage.getStore()
		if (!outer) return runOutermost(keys, work)

		// code left running by a transaction that has ended is not part of it any more
		if (outer.state.sealed) return runAfter(outer, keys, work)

		const missing = keys.filter(key => !isHeld(outer.held, key))
		return missing.length ? runNested(outer, missing, work) : withoutLostWrites(outer.state, work)
	}

	return {
		get: async (type, ids) => {
			const { state: ctx, held } = txStorage.getStore() ?? {}
			// No transaction, or one that has ended - direct read without exclusive lock for concurrency
			if (!ctx || ctx.sealed) return state.get(type, ids)

			const records: Record<string, SignalDataTypeMap[typeof type] | null> = (ctx.cache[type] ??= {})
			const missing = ids.filter(id => !(id in records))
			/** only for this caller */
			const outdated: typeof records = {}
			if (missing.length > 0) {
				ctx.dbQueries++
				const { turn } = ctx
				logger.trace({ type, count: missing.length }, 'fetching missing keys in transaction')

				// Reads of one type don't wait for each other: a record is locked by its transaction, and a read
				// that hangs must not stop the other records.
				const fetched = await state.get(type, missing)
				for (const id of missing) {
					const key = lockKey(type, id)
					if ((ctx.lockedInTurn.get(key) ?? 0) > turn) {
						outdated[id] = fetched[id] ?? null
						continue
					}

					// this transaction may have written it during the read, or a read that began earlier without the
					// lock may have ended since
					if (id in records && (isChanged(ctx, type, id) || !isHeld(held, key))) continue

					const value = fetched[id]
					if (value !== undefined && value !== null) records[id] = value
					else delete records[id]
				}
			}

			const result: { [id: string]: SignalDataTypeMap[typeof type] } = {}
			for (const id of ids) {
				const value = id in records ? records[id] : outdated[id]
				if (value !== undefined && value !== null) result[id] = value
			}

			return result
		},

		set: async data => {
			const ctx = txStorage.getStore()?.state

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
						await state.set(data)
					}
				})
				return
			}

			// Detached async (setImmediate, process.nextTick,
			// unawaited promises) inherits the AsyncLocalStorage context. After
			// the outer work() resolves the context is sealed. A write from such an
			// orphaned callback is refused, not saved late: it may be based on a
			// record that others have changed since.
			if (ctx.sealed) {
				ctx.ignored++
				logger.warn({ types: Object.keys(data) }, 'refusing a write of code that outlived its transaction')
				throw endedError()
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

		onTransactionEnd: listener => {
			const state = txStorage.getStore()?.state
			// the caller finishes first, as it would in a transaction that still runs
			if (state?.ended) setImmediate(tell, listener, !state.failed)
			else state?.onEnd.push(listener)
		},

		transaction: (work, key) => runTransaction([lockKey(LEGACY_NAMESPACE, key)], work),

		transactWith: (scope, work) =>
			runTransaction(
				scope.records.map(record => lockKey(record.type, record.id)),
				work
			),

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
