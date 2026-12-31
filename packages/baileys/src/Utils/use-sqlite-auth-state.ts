// Type-only import so we don't pull better-sqlite3 into the bundle
// unconditionally. The runtime `import('better-sqlite3')` below remains lazy.
import type BetterSqlite3Module from 'better-sqlite3'
import { realpathSync, statSync } from 'fs'
import { proto } from 'protococktail'
import type {
	AuthenticationCreds,
	AuthenticationState,
	SignalDataSet,
	SignalDataTypeMap,
	SignalKeyStore
} from '../Types'
import { runOutsideContext } from './async-context'
import { initAuthCreds } from './auth-utils'
import { BufferJSON, delay } from './generics'
import { canJoinSaves } from './joined-saves'
import { type Member, withMemberInsert } from './member-pairs'

/** A live `better-sqlite3` database handle (the instance type, not the constructor). */
type BetterSqliteDatabase = BetterSqlite3Module.Database
/** The constructor exposed by `better-sqlite3`'s `export =` default. */
type BetterSqliteConstructor = typeof BetterSqlite3Module

/** The SQLite drivers `useSqliteAuthState` can run on. */
export type SqliteAuthStateDriver = 'better-sqlite3' | 'node:sqlite' | 'bun:sqlite'

/**
 * The parts of a `node:sqlite` `DatabaseSync` handle this adapter uses.
 * Declared here because the package's `@types/node` baseline (Node 20)
 * has no `node:sqlite` types; a real `DatabaseSync` fits this shape.
 */
export interface NodeSqliteDatabase {
	/** Whether a transaction is open; present from Node 22.16. */
	readonly isTransaction?: boolean
	/** Runs SQL without returning rows. */
	exec(sql: string): void
	/** Prepares a statement. */
	prepare(sql: string): NodeSqliteStatement
	/** Closes the database. */
	close(): void
}

interface NodeSqliteStatement {
	get(...params: unknown[]): unknown
	run(...params: unknown[]): unknown
	all?(...params: unknown[]): unknown[]
	iterate(...params: unknown[]): Iterator<unknown>
}

type NodeSqliteConstructor = new (path: string) => NodeSqliteDatabase

/**
 * The parts of a `bun:sqlite` `Database` handle this adapter uses. Declared
 * here so the package needs no Bun types; a real Bun `Database` fits this
 * shape. Bun reports an open transaction as `inTransaction` where
 * `node:sqlite` uses `isTransaction`.
 */
export interface BunSqliteDatabase {
	/** Whether a transaction is open. */
	readonly inTransaction: boolean
	/** Runs SQL without returning rows. */
	exec(sql: string): void
	/** Prepares a statement. */
	prepare(sql: string): NodeSqliteStatement
	/**
	 * Bun names this parameter `throwOnError` ("throw if in use"). Passing
	 * `true` also finalizes retained prepared statements and releases the
	 * file in current Bun, but that release is observed behaviour, not what
	 * Bun's docs promise — do not "simplify" callers back to a plain
	 * `close()`, which leaves retained statements and the native
	 * connection alive.
	 */
	close(throwOnError?: boolean): void
}

type BunSqliteConstructor = new (path: string) => BunSqliteDatabase

/** A pre-opened handle from any supported driver. */
type SqliteDatabaseHandle = BetterSqliteDatabase | NodeSqliteDatabase | BunSqliteDatabase

/** One statement API for every driver. */
export interface SqliteStatement {
	get(...params: unknown[]): unknown
	run(...params: unknown[]): unknown
	all?(...params: unknown[]): unknown[]
	iterate(...params: unknown[]): Iterable<unknown>
}

/** One connection API for every driver. */
export interface SqliteConnection {
	readonly driver: SqliteAuthStateDriver
	exec(sql: string): void
	prepare(sql: string): SqliteStatement
	/** Runs `fn` inside `BEGIN IMMEDIATE … COMMIT`; any throw rolls the whole call back. */
	immediateTransaction<A>(fn: (arg: A) => void): (arg: A) => void
	/** Whether a transaction is currently open on this handle. */
	inTransaction?(): boolean
	close(): void
}

const isBetterSqliteDatabase = (db: SqliteDatabaseHandle): db is BetterSqliteDatabase =>
	typeof (db as BetterSqliteDatabase).pragma === 'function' &&
	typeof (db as BetterSqliteDatabase).transaction === 'function'

// Bun handles carry `inTransaction`; `node:sqlite` handles do not.
const isBunSqliteDatabase = (db: SqliteDatabaseHandle): db is BunSqliteDatabase =>
	typeof (db as BunSqliteDatabase).inTransaction === 'boolean'

const wrapBetterSqlite = (db: BetterSqliteDatabase): SqliteConnection => ({
	driver: 'better-sqlite3',
	exec: sql => {
		db.exec(sql)
	},
	prepare: sql => db.prepare(sql),
	// better-sqlite3's `transaction()` defaults to DEFERRED: the write lock
	// is only taken on the first writing statement, which under concurrency
	// can produce `SQLITE_BUSY` when two callers race to upgrade. The
	// `.immediate` flavour takes the write lock up front.
	immediateTransaction: fn => {
		const tx = db.transaction(fn)
		return arg => tx.immediate(arg)
	},
	inTransaction: () => db.inTransaction,
	close: () => {
		db.close()
	}
})

/**
 * Starts a `BEGIN IMMEDIATE` transaction. Returns false when a transaction is
 * already open on the handle. `isTransaction` exists from Node 22.16; older
 * versions are detected by SQLite's nested-transaction error.
 */
const beginImmediate = (db: NodeSqliteDatabase | BunSqliteDatabase, exec: (sql: string) => void): boolean => {
	if ((db as NodeSqliteDatabase).isTransaction === true) return false
	if ((db as BunSqliteDatabase).inTransaction === true) return false
	try {
		exec('BEGIN IMMEDIATE')
		return true
	} catch (err) {
		if (
			(db as NodeSqliteDatabase).isTransaction === undefined &&
			/within a transaction/i.test((err as Error)?.message ?? '')
		) {
			return false
		}

		throw err
	}
}

const SAVEPOINT = 'baileys_auth_state'

/** Runs `fn` in a savepoint of the caller's transaction; a throw undoes only this call. */
const runInSavepoint = (db: NodeSqliteDatabase | BunSqliteDatabase, fn: () => void) => {
	db.exec(`SAVEPOINT ${SAVEPOINT}`)
	try {
		fn()
		db.exec(`RELEASE ${SAVEPOINT}`)
	} catch (err) {
		try {
			db.exec(`ROLLBACK TO ${SAVEPOINT}`)
			db.exec(`RELEASE ${SAVEPOINT}`)
		} catch {
			// the caller's transaction may already be gone; the original error wins.
		}

		throw err
	}
}

const wrapBuiltinSqlite = (
	db: NodeSqliteDatabase | BunSqliteDatabase,
	driver: 'node:sqlite' | 'bun:sqlite',
	ownHandle = false
): SqliteConnection => {
	let beginStmt: NodeSqliteStatement | undefined
	let beginImmediateStmt: NodeSqliteStatement | undefined
	let commitStmt: NodeSqliteStatement | undefined
	let rollbackStmt: NodeSqliteStatement | undefined

	// Only bypass db.exec for unmodified handles opened directly by Baileys from the
	// built-in driver class; caller-supplied handles or subclasses overriding exec()
	// must keep observing BEGIN/COMMIT/ROLLBACK through db.exec().
	const proto = Object.getPrototypeOf(db) as object | null
	const hasDirectExec =
		ownHandle &&
		!Object.prototype.hasOwnProperty.call(db, 'exec') &&
		proto !== null &&
		Object.getPrototypeOf(proto) === Object.prototype

	const exec = (sql: string) => {
		if (hasDirectExec) {
			if (sql === 'BEGIN IMMEDIATE') {
				;(beginImmediateStmt ??= db.prepare('BEGIN IMMEDIATE')).run()
				return
			}

			if (sql === 'COMMIT') {
				;(commitStmt ??= db.prepare('COMMIT')).run()
				return
			}

			if (sql === 'ROLLBACK') {
				;(rollbackStmt ??= db.prepare('ROLLBACK')).run()
				return
			}

			if (sql === 'BEGIN') {
				;(beginStmt ??= db.prepare('BEGIN')).run()
				return
			}
		}

		db.exec(sql)
	}

	const connection: SqliteConnection = {
		driver,
		exec,
		prepare: sql => {
			const stmt = db.prepare(sql)
			return {
				get: (...params) => stmt.get(...params),
				run: (...params) => stmt.run(...params),
				...(stmt.all ? { all: (...params: unknown[]) => stmt.all!(...params) } : {}),
				iterate: (...params) => ({ [Symbol.iterator]: () => stmt.iterate(...params) })
			}
		},
		// `DatabaseSync` has no transaction helper, so do what better-sqlite3's
		// `.immediate` does: take the write lock up front and commit or roll
		// back the whole call. Inside a transaction the caller opened, nest
		// through a savepoint like better-sqlite3 does.
		immediateTransaction: fn => arg => {
			if (!beginImmediate(db, exec)) {
				runInSavepoint(db, () => fn(arg))
				return
			}

			try {
				fn(arg)
				exec('COMMIT')
			} catch (err) {
				try {
					exec('ROLLBACK')
				} catch {
					// SQLite may already have rolled back; the original error wins.
				}

				throw err
			}
		},
		inTransaction: () =>
			(db as NodeSqliteDatabase).isTransaction ??
			(db as BunSqliteDatabase).inTransaction ??
			Boolean(isInTransaction(connection)),
		close: () => {
			beginStmt = undefined
			beginImmediateStmt = undefined
			commitStmt = undefined
			rollbackStmt = undefined
			// Bun's plain close leaves retained prepared statements (and their
			// native connection) alive. `close(true)` — Bun's `throwOnError`
			// flag — finalizes them in current Bun, though Bun's docs only
			// promise "throw if in use"; see BunSqliteDatabase.close. Node has
			// no such flag and does not need one.
			if (driver === 'bun:sqlite') {
				;(db as BunSqliteDatabase).close(true)
			} else {
				db.close()
			}
		}
	}
	return connection
}

/**
 * Module loaders, kept in one object so the fallback order can be tested
 * without uninstalling packages. Only meant for those tests. Without the
 * `internal` tag, as builds strip what has it and 7.3.0 already exports this.
 */
export const sqliteDriverLoaders = {
	'better-sqlite3': async (): Promise<BetterSqliteConstructor> => {
		// the inline catch tells bundlers that this optional package may be missing at build time
		const mod = (await import('better-sqlite3').catch(err => {
			throw err
		})) as { default?: BetterSqliteConstructor }
		return mod.default ?? (mod as unknown as BetterSqliteConstructor)
	},
	'node:sqlite': async (): Promise<NodeSqliteConstructor> => {
		// A variable specifier keeps TypeScript (whose Node 20 types lack
		// `node:sqlite`) and bundlers from resolving it at build time.
		const specifier = 'node:sqlite'
		const mod = (await import(specifier)) as {
			DatabaseSync?: NodeSqliteConstructor
			default?: { DatabaseSync?: NodeSqliteConstructor }
		}
		const DatabaseSync = mod.DatabaseSync ?? mod.default?.DatabaseSync
		if (typeof DatabaseSync !== 'function') {
			throw new Error('`node:sqlite` does not export `DatabaseSync`')
		}

		return DatabaseSync
	},
	'bun:sqlite': async (): Promise<BunSqliteConstructor> => {
		// Same variable-specifier trick as `node:sqlite`: only Bun resolves
		// this specifier, and bundlers must not try at build time.
		const specifier = 'bun:sqlite'
		const mod = (await import(specifier)) as {
			Database?: BunSqliteConstructor
			default?: { Database?: BunSqliteConstructor }
		}
		const Database = mod.Database ?? mod.default?.Database
		if (typeof Database !== 'function') {
			throw new Error('`bun:sqlite` does not export `Database`')
		}

		return Database
	}
}

const BETTER_SQLITE_HINT = 'install `better-sqlite3` (`npm install better-sqlite3`)'
const NODE_SQLITE_HINT = "use Node's built-in `node:sqlite` (Node 22.13+ or 23.4+, no flag needed)"

/**
 * On macOS, Bun uses the SQLite of the system. After a save in a transaction, the system can take back the memory of
 * its page cache. After a single statement that saved something, it often can't.
 */
const keepsPageCache = (db: SqliteConnection) => db.driver === 'bun:sqlite' && process.platform === 'darwin'

/** A trigger that the app added can make a statement fail and still keep its row. Only a transaction undoes that. */
const hasTriggers = (db: SqliteConnection) =>
	Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'trigger' LIMIT 1").get())

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err))

const withCause = (message: string, cause: unknown): Error => Object.assign(new Error(message), { cause })

/** Short synchronous busy timeout so a locked file never stalls the event loop; async retries run up to 5 s. */
const SYNC_BUSY_TIMEOUT_MS = 5
const BUSY_MAX_WAIT_MS = 5_000
const BUSY_RETRY_DELAY_MS = 5
const WRITE_SLICE_MS = 5

const SQLITE_BUSY_CODE = 5
const SQLITE_LOCKED_CODE = 6
// SQLITE_BUSY_SNAPSHOT (517) inside an external transaction cannot succeed on retry without rolling back.
const SQLITE_BUSY_SNAPSHOT_CODE = 517

const isSqliteBusyError = (err: unknown): boolean => {
	if (!err || typeof err !== 'object') return false
	const { code, errcode, errno, message } = err as Record<'code' | 'errcode' | 'errno' | 'message', unknown>
	// the text can come from a trigger or name a table, so it only counts without a code
	if (typeof code === 'string' && code.startsWith('SQLITE_')) {
		return code !== 'SQLITE_BUSY_SNAPSHOT' && /^SQLITE_(?:BUSY|LOCKED)(?:_|$)/.test(code)
	}

	const num = typeof errcode === 'number' ? errcode : errno
	if (typeof num === 'number') {
		return (
			num !== SQLITE_BUSY_SNAPSHOT_CODE && ((num & 0xff) === SQLITE_BUSY_CODE || (num & 0xff) === SQLITE_LOCKED_CODE)
		)
	}

	return typeof message === 'string' && /database(?: table)? is locked|SQLITE_BUSY/i.test(message)
}

const setBusyTimeout = (db: SqliteConnection, ms: number) => db.exec(`PRAGMA busy_timeout = ${ms}`)

const retryBusyAsync = async <T>(
	fn: () => T,
	firstErr: unknown,
	maxWaitMs: number,
	assertStillOpen?: () => void
): Promise<T> => {
	const deadline = performance.now() + maxWaitMs
	let lastErr = firstErr
	while (true) {
		const remaining = deadline - performance.now()
		if (remaining <= 0) throw lastErr
		await delay(Math.min(BUSY_RETRY_DELAY_MS, remaining))
		assertStillOpen?.()
		try {
			return fn()
		} catch (err) {
			if (!isSqliteBusyError(err)) throw err
			lastErr = err
		}
	}
}

/** Runs `fn` synchronously on the uncontended path; retries asynchronously on `SQLITE_BUSY` when `maxWaitMs > 0`. */
const runWithBusyRetry = <T>(fn: () => T, maxWaitMs: number, assertStillOpen?: () => void): T | Promise<T> => {
	try {
		return fn()
	} catch (err) {
		if (maxWaitMs <= 0 || !isSqliteBusyError(err)) throw err
		return retryBusyAsync(fn, err, maxWaitMs, assertStillOpen)
	}
}

/** Identifies the file of a connection. Undefined for a database in memory, as that belongs to its connection alone. */
const fileIdOf = (db: SqliteConnection): string | undefined => {
	const file = (db.prepare('PRAGMA database_list').get() as { file?: string | null } | undefined)?.file ?? ''
	if (!file) return undefined
	try {
		const { dev, ino } = statSync(file, { bigint: true })
		return ino ? `${dev}:${ino}` : realpathSync(file)
	} catch {
		return file
	}
}

/** Encoded writes for one key category as flat `[id, value, ...]` pairs. */
type KeyBatch = { type: keyof SignalDataTypeMap; entries: (string | null | undefined)[]; allStrings?: boolean }
/** The keys a write sets, or all keys when it deletes them. */
type KeyChange = KeyBatch[] | 'clear' | 'lid-mapping'

/** Serializes every entry before opening a transaction so getters and `toJSON()` run once outside any transaction. */
const encodeWrites = (data: SignalDataSet): KeyBatch[] => {
	const batches: KeyBatch[] = []
	for (const category in data) {
		const type = category as keyof SignalDataTypeMap
		const bucket = data[type]
		if (!bucket) continue
		const entries: (string | null | undefined)[] = []
		if (type === 'lid-mapping') {
			let allStrings = true
			for (const id in bucket) {
				const raw = bucket[id]
				const encoded =
					raw === null ? null : typeof raw === 'string' ? JSON.stringify(raw) : JSON.stringify(raw, BufferJSON.replacer)
				if (typeof encoded !== 'string') allStrings = false
				entries.push(id, encoded)
			}

			if (entries.length) batches.push({ type, entries, allStrings })
		} else {
			for (const id in bucket) {
				const raw = bucket[id]
				entries.push(id, raw === null ? null : JSON.stringify(raw, BufferJSON.replacer))
			}

			if (entries.length) batches.push({ type, entries })
		}
	}

	return batches
}

interface WriteRuntime {
	/** Which file it is, the same for every connection to it. A database in memory is only equal to itself. */
	readonly file: string | object
	readonly db: SqliteConnection
	readonly assertOpen: () => void
	/** True while the underlying SQLite handle is open and not stuck in a failed rollback. */
	readonly canSetTimeout: () => boolean
}

/** A write or waiting read queued for a locked file. */
interface WaitingItem {
	runtime: WriteRuntime
	run: () => void
	/** Keys a write changes; undefined for creds writes and queued reads. */
	change?: KeyChange
	isRead?: boolean
	deadline: number
	resolve: () => void
	reject: (error: unknown) => void
	saved: Promise<void>
}

/** Per-file FIFO queue shared across all connections in this process while a file is locked. */
const WAITING_WRITES = new Map<WriteRuntime['file'], WaitingItem[]>()

/**
 * Flushes the first `count` queued items synchronously before `deadline`. If a connection stays locked,
 * its items (or only `onlyRuntime`'s) reject and later connections stay queued.
 */
const saveWaitingNow = (waiting: WaitingItem[], count: number, deadline: number, onlyRuntime?: WriteRuntime) => {
	const later = waiting.slice(count)
	const kept: WaitingItem[] = []
	const locked = new Map<WriteRuntime, unknown>()
	let blocked: unknown
	let hasBlocked = false
	for (const item of waiting.slice(0, count)) {
		const { runtime, isRead } = item
		const setTimeoutTo = (ms: number) => {
			if (!runtime.canSetTimeout()) return
			try {
				setBusyTimeout(runtime.db, ms)
			} catch {
				// closed or unusable handle; item.run() reports its own error
			}
		}

		// Another connection's lock stops writes, but usually not reads.
		if (!hasBlocked && (isRead || !locked.has(runtime))) {
			try {
				setTimeoutTo(Math.max(0, Math.ceil(deadline - performance.now())))
				item.run()
				item.resolve()
				continue
			} catch (cause) {
				if (!isSqliteBusyError(cause)) {
					item.reject(cause)
					continue
				}

				locked.set(runtime, cause)
			} finally {
				setTimeoutTo(SYNC_BUSY_TIMEOUT_MS)
			}
		}

		if (isRead && hasBlocked) {
			// a write of another connection comes first and stays queued, so this read does too, unless its state is closed
			try {
				runtime.assertOpen()
				kept.push(item)
			} catch (error) {
				item.reject(error)
			}

			continue
		}

		const cause = locked.get(runtime) ?? blocked
		if (!onlyRuntime || runtime === onlyRuntime) {
			item.reject(cause)
		} else {
			kept.push(item)
			blocked = cause
			hasBlocked = true
		}
	}

	waiting.length = 0
	for (const item of kept) waiting.push(item)
	for (const item of later) waiting.push(item)
}

/** When the process exits, waiting writes are saved first: `set()` was called before the exit. */
const saveAllBeforeExit = () => {
	const deadline = performance.now() + BUSY_MAX_WAIT_MS
	for (const waiting of WAITING_WRITES.values()) {
		try {
			saveWaitingNow(waiting, waiting.length, deadline)
		} catch {
			// the other databases still have to be saved
		}
	}
}

const rejectOverdue = (waiting: WaitingItem[], runtime: WriteRuntime, now: number, cause: unknown) => {
	let kept = 0
	for (const item of waiting) {
		if (!item.isRead && item.runtime === runtime && item.deadline <= now) item.reject(cause)
		else waiting[kept++] = item
	}

	waiting.length = kept
}

const saveWaiting = async (file: WriteRuntime['file'], waiting: WaitingItem[]) => {
	if (!WAITING_WRITES.size) process.on('exit', saveAllBeforeExit)
	WAITING_WRITES.set(file, waiting)
	await delay(BUSY_RETRY_DELAY_MS)
	let sliceStart = performance.now()
	while (waiting.length) {
		const { runtime, run, isRead, deadline, resolve, reject } = waiting[0]!
		try {
			run()
			waiting.shift()
			resolve()
		} catch (cause) {
			if (isSqliteBusyError(cause)) {
				const now = performance.now()
				if (deadline > now) {
					await delay(Math.min(BUSY_RETRY_DELAY_MS, deadline - now))
					sliceStart = performance.now()
					continue
				}

				if (isRead) {
					waiting.shift()
					reject(cause)
				} else {
					rejectOverdue(waiting, runtime, now, cause)
				}
			} else {
				waiting.shift()
				reject(cause)
			}
		}

		if (performance.now() - sliceStart < WRITE_SLICE_MS) continue
		await new Promise(resolve => setImmediate(resolve))
		sliceStart = performance.now()
	}

	WAITING_WRITES.delete(file)
	if (!WAITING_WRITES.size) process.off('exit', saveAllBeforeExit)
}

const enqueueWrite = (runtime: WriteRuntime, run: () => void, change?: KeyChange, isRead = false): Promise<void> => {
	runtime.assertOpen()
	const { file } = runtime
	const waiting = WAITING_WRITES.get(file) ?? []
	let resolve!: () => void
	let reject!: (error: unknown) => void
	const saved = new Promise<void>((res, rej) => {
		resolve = res
		reject = rej
	})
	waiting.push({ runtime, run, change, isRead, deadline: performance.now() + BUSY_MAX_WAIT_MS, resolve, reject, saved })
	if (!WAITING_WRITES.has(file)) void runOutsideContext(saveWaiting, file, waiting)
	return saved
}

const matchesChange = (change: KeyChange | undefined, type: string, wanted?: Set<string>) => {
	if (change === 'clear' || (change === 'lid-mapping' && type === 'lid-mapping')) return true
	if (!Array.isArray(change)) return false
	for (const batch of change) {
		if (batch.type !== type) continue
		if (!wanted) return true
		for (let i = 0; i < batch.entries.length; i += 2) {
			if (wanted.has(batch.entries[i]!)) return true
		}
	}

	return false
}

const waitForWrites = (file: WriteRuntime['file']): Promise<unknown> | undefined => {
	const writes = WAITING_WRITES.size ? WAITING_WRITES.get(file) : undefined
	return writes?.length ? Promise.allSettled(writes.map(({ saved }) => saved)) : undefined
}

/** Saves what `runtime` has waiting, and what came before it, before it returns. */
const saveWaitingOf = (runtime: WriteRuntime) => {
	const waiting = WAITING_WRITES.size ? WAITING_WRITES.get(runtime.file) : undefined
	if (!waiting) return
	for (let i = waiting.length - 1; i >= 0; i--) {
		if (waiting[i]!.runtime === runtime) {
			saveWaitingNow(waiting, i + 1, performance.now() + BUSY_MAX_WAIT_MS, runtime)
			return
		}
	}
}

/**
 * Open `dbPath` with the requested driver, or pick one: the built-in on Bun,
 * where better-sqlite3 cannot run; elsewhere better-sqlite3 if it imports,
 * else `node:sqlite`; else throw an error naming the options.
 */
export async function openSqlite(
	dbPath: string,
	driver: SqliteAuthStateDriver | undefined,
	busyTimeoutMs = BUSY_MAX_WAIT_MS
): Promise<SqliteConnection> {
	const openBuiltinSqlite = (
		Database: NodeSqliteConstructor | BunSqliteConstructor,
		builtinDriver: 'node:sqlite' | 'bun:sqlite'
	) => {
		const db = wrapBuiltinSqlite(new Database(dbPath), builtinDriver, true)
		// better-sqlite3 waits up to `busyTimeoutMs` on a locked database;
		// the built-in drivers do not wait at all unless told to.
		try {
			setBusyTimeout(db, busyTimeoutMs)
		} catch (err) {
			db.close()
			throw err
		}

		return db
	}

	if (driver === 'better-sqlite3') {
		let Database: BetterSqliteConstructor
		try {
			Database = await sqliteDriverLoaders['better-sqlite3']()
		} catch (err) {
			throw withCause(
				`\`better-sqlite3\` could not be loaded for \`useSqliteAuthState\`. Either ${BETTER_SQLITE_HINT}, or ${NODE_SQLITE_HINT} by passing \`driver: 'node:sqlite'\`.`,
				err
			)
		}

		return wrapBetterSqlite(new Database(dbPath, { timeout: busyTimeoutMs }))
	}

	if (driver === 'node:sqlite') {
		let DatabaseSync: NodeSqliteConstructor
		try {
			DatabaseSync = await sqliteDriverLoaders['node:sqlite']()
		} catch (err) {
			throw withCause(
				`\`node:sqlite\` is not available in this Node.js runtime (${process.version}). Either ${NODE_SQLITE_HINT}, or ${BETTER_SQLITE_HINT} and pass \`driver: 'better-sqlite3'\`.`,
				err
			)
		}

		return openBuiltinSqlite(DatabaseSync, 'node:sqlite')
	}

	if (driver === 'bun:sqlite') {
		let Database: BunSqliteConstructor
		try {
			Database = await sqliteDriverLoaders['bun:sqlite']()
		} catch (err) {
			throw withCause(
				`\`bun:sqlite\` is not available in this runtime; it only exists on Bun. Either run on Bun, or ${BETTER_SQLITE_HINT} and pass \`driver: 'better-sqlite3'\`, or ${NODE_SQLITE_HINT} by passing \`driver: 'node:sqlite'\`.`,
				err
			)
		}

		return openBuiltinSqlite(Database, 'bun:sqlite')
	}

	if (driver !== undefined) {
		throw new Error(
			`Unknown \`useSqliteAuthState\` driver: ${String(driver)}. Use 'better-sqlite3', 'node:sqlite' or 'bun:sqlite'.`
		)
	}

	// Bun refuses to load better-sqlite3's native addon, and some versions crash on it.
	if (process.versions.bun) {
		let bunSqliteError: unknown
		try {
			const Database = await sqliteDriverLoaders['bun:sqlite']()
			return openBuiltinSqlite(Database, 'bun:sqlite')
		} catch (err) {
			bunSqliteError = err
		}

		try {
			const DatabaseSync = await sqliteDriverLoaders['node:sqlite']()
			return openBuiltinSqlite(DatabaseSync, 'node:sqlite')
		} catch (nodeSqliteError) {
			throw withCause(
				"`useSqliteAuthState` could not open Bun's built-in SQLite. " +
					`(bun:sqlite: ${errorMessage(bunSqliteError)}; node:sqlite: ${errorMessage(nodeSqliteError)})`,
				[bunSqliteError, nodeSqliteError]
			)
		}
	}

	// Constructing the handle is inside the try because better-sqlite3 only
	// loads its native addon there; a missing or mismatched build (as on
	// Termux) fails at that point, not at import.
	let betterSqliteError: unknown
	try {
		const Database = await sqliteDriverLoaders['better-sqlite3']()
		return wrapBetterSqlite(new Database(dbPath, { timeout: busyTimeoutMs }))
	} catch (err) {
		betterSqliteError = err
	}

	let DatabaseSync: NodeSqliteConstructor
	try {
		DatabaseSync = await sqliteDriverLoaders['node:sqlite']()
	} catch (nodeSqliteError) {
		throw withCause(
			`\`useSqliteAuthState\` needs a SQLite driver. Either ${BETTER_SQLITE_HINT}, or ${NODE_SQLITE_HINT}. ` +
				`(better-sqlite3: ${errorMessage(betterSqliteError)}; node:sqlite: ${errorMessage(nodeSqliteError)})`,
			[betterSqliteError, nodeSqliteError]
		)
	}

	return openBuiltinSqlite(DatabaseSync, 'node:sqlite')
}

const CREDS_ROW_KEY = '__creds__'

const CREATE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS creds (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS signal_keys (
  type TEXT NOT NULL,
  id TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (type, id)
);
`

const LIST_PAGE_SIZE = 256

/** One page of a listing, from an ID on. */
const listPage = (columns: string, table: string, where: string) =>
	`SELECT ${columns} FROM ${table} WHERE ${where} AND id >= CAST(? AS TEXT) ORDER BY id LIMIT ${LIST_PAGE_SIZE}`

/**
 * The lowest ID that can come after a full page. It is read as bytes, because some drivers cut a text at a NUL character
 * or replace broken Unicode. The next page could then be the same one again and again.
 */
const listNext = (table: string, where: string) =>
	`SELECT CAST(id || char(0) AS BLOB) AS start FROM ${table}
		WHERE ${where} AND id >= CAST(? AS TEXT) ORDER BY id LIMIT 1 OFFSET ${LIST_PAGE_SIZE - 1}`

/** Reads page by page, because better-sqlite3 refuses every change on a connection that has a query open. */
async function* readPages<Row extends { id: string }, Out>(
	page: SqliteStatement,
	next: SqliteStatement,
	params: string[],
	assertUsable: () => void,
	runRead: <T>(read: () => T) => T | Promise<T>,
	mapRow: (row: Row) => Out
): AsyncGenerator<Out> {
	let start: string | Uint8Array | undefined = ''
	while (start !== undefined) {
		assertUsable()
		const currentStart = start
		const { rows, nextStart } = await runRead(() => {
			const batch: Row[] = []
			let after: Uint8Array | undefined
			for (const row of page.iterate(...params, currentStart)) {
				// asked before the page is read to its end, so another process can't change the records in between
				if (batch.push(row as Row) === LIST_PAGE_SIZE) {
					after = (next.get(...params, currentStart) as { start: Uint8Array }).start
				}
			}

			return { rows: batch, nextStart: after }
		})

		start = nextStart
		for (const row of rows) {
			// a change made since the last row may have failed
			assertUsable()
			yield mapRow(row)
		}
	}
}

/** SQLite cuts text off at a NUL, or replaces broken Unicode, so two IDs could become the same. */
export const isStorable = (id: string) => !id.includes('\0') && !/\p{Surrogate}/u.test(id)

/** Below this, reading rows one by one is as fast as serializing the ID list for json_each. */
const MIN_IDS_FOR_BATCH_GET = 4

const canBatchIds = (ids: unknown): ids is string[] => {
	if (!Array.isArray(ids) || ids.length < MIN_IDS_FOR_BATCH_GET) return false
	for (let i = 0; i < ids.length; i++) {
		const id = ids[i]
		if (typeof id !== 'string' || !isStorable(id)) return false
	}

	return true
}

/** At most 257 parameters, below even SQLite's old default limit of 999. */
const PAIRS_PER_INSERT = 128

/** Below this, writing the rows one by one is as fast. */
const MIN_PAIRS_FOR_INSERT_MANY = 16

const putMappings = (db: SqliteConnection, single: SqliteStatement, rows: readonly string[]) => {
	if (rows.length < MIN_PAIRS_FOR_INSERT_MANY * 2) {
		for (let i = 0; i < rows.length; i += 2) single.run('lid-mapping', rows[i], rows[i + 1])
		return
	}

	const size = Math.min(PAIRS_PER_INSERT, rows.length / 2)
	const upsert = db.prepare(`WITH pairs(id, value) AS (VALUES ${Array(size).fill('(?, ?)').join(',')})
		INSERT INTO signal_keys (type, id, value)
		SELECT 'lid-mapping', id, value FROM pairs WHERE id IS NOT NULL
		ON CONFLICT(type, id) DO UPDATE SET value = excluded.value`)
	const width = size * 2
	if (rows.length === width) {
		upsert.run(...rows)
		return
	}

	const args: (string | null)[] = rows.slice(0, width)
	while (args.length < width) args.push(null)
	upsert.run(...args)
	for (let i = width; i < rows.length; i += width) {
		const take = Math.min(width, rows.length - i)
		for (let j = 0; j < take; j++) args[j] = rows[i + j]!
		for (let j = take; j < width; j++) args[j] = null
		upsert.run(...args)
	}
}

// JSON carries strings, including leading zeroes and IDs wider than a JS number.
// Existing pairs must agree both ways. Range checks on the session index cover
// companions, legacy and status rows even when no device list exists.
const insertMembers = (db: SqliteConnection, members: readonly Member[]) => {
	const byPn: Record<string, string> = Object.create(null)
	for (const { pnUser, lidUser } of members) byPn[pnUser] = lidUser
	const json = JSON.stringify(byPn)
	let known: Set<string> | undefined
	db.immediateTransaction(() => {
		let check: SqliteStatement
		try {
			check = db.prepare(`SELECT m.key AS pn, f.value = json_quote(m.value) AND r.value = json_quote(m.key) AS matched
				FROM json_each(?) m
				LEFT JOIN signal_keys f ON f.type = 'lid-mapping' AND f.id = m.key
				LEFT JOIN signal_keys r ON r.type = 'lid-mapping' AND r.id = m.value || '_reverse'
				WHERE f.id IS NOT NULL OR r.id IS NOT NULL OR
				EXISTS(SELECT 1 FROM signal_keys WHERE type = 'session' AND id >= m.key || '.' AND id < m.key || '/') OR
				EXISTS(SELECT 1 FROM signal_keys WHERE type = 'session' AND id >= m.key || '_128.' AND id < m.key || '_128/')`)
		} catch (err) {
			// Some builds of SQLite omit JSON support.
			if (/no such (table|function): json_(each|quote)/i.test(errorMessage(err))) return
			throw err
		}

		const unchanged = new Set<string>()
		for (const row of check.iterate(json) as Iterable<{ pn: string; matched: number | null }>) {
			// A session to move, a remap or a partial save needs normal conflict handling.
			if (!row.matched) return
			unchanged.add(row.pn)
			delete byPn[row.pn]
		}

		known = unchanged
		if (unchanged.size === members.length) return
		db.prepare(
			`WITH members AS (SELECT key AS pn, value AS lid FROM json_each(?))
			INSERT INTO signal_keys (type, id, value)
			SELECT 'lid-mapping', pn, json_quote(lid) FROM members
			UNION ALL SELECT 'lid-mapping', lid || '_reverse', json_quote(pn) FROM members`
		).run(unchanged.size ? JSON.stringify(byPn) : json)
	})(undefined)
	return known
}

type SqliteAuthStateOptions = {
	/**
	 * Filesystem path to the SQLite database file. The file will be created if
	 * it does not exist. Use `':memory:'` for an in-process ephemeral store
	 * (useful in tests).
	 */
	dbPath: string
	/**
	 * Which SQLite driver opens `dbPath`. When omitted, Bun uses its built-in
	 * `bun:sqlite`; elsewhere `better-sqlite3` is used if it can be imported,
	 * otherwise `node:sqlite`. Every driver reads and writes the same file
	 * format and schema.
	 */
	driver?: SqliteAuthStateDriver
	/**
	 * A pre-opened handle to use instead of opening `dbPath`: a
	 * `better-sqlite3` `Database`, a `node:sqlite` `DatabaseSync`, or a
	 * `bun:sqlite` `Database`. The driver is detected from the handle, and
	 * `close()` still closes it.
	 */
	database?: SqliteDatabaseHandle
}

/**
 * Keeps your credentials and keys in one SQLite file. Safe to use from several processes, and each change is saved
 * completely or not at all.
 *
 * To move an existing `useMultiFileAuthState()` folder here, see {@link migrateAuthState}.
 *
 * @param opts - where the file is, and which SQLite driver to use
 * @returns the state to pass as `auth`, `saveCreds()` to call on `creds.update`, and `close()` to close the file
 */
export async function useSqliteAuthState(opts: SqliteAuthStateOptions): Promise<{
	state: AuthenticationState
	saveCreds: () => Promise<void>
	close: () => void
}> {
	// Track whether this function created the handle. If we did and any
	// subsequent init step (pragma / exec / prepare / loadCreds) throws, we
	// need to close the native handle ourselves — otherwise the caller never
	// sees a `close()` to call and the file descriptor / WAL lock leaks on
	// the startup failure path.
	let db: SqliteConnection | undefined
	const ownsDb = !opts.database
	const busyWaitMs = ownsDb ? BUSY_MAX_WAIT_MS : 0
	try {
		if (opts.database) {
			// Order matters: better-sqlite3 handles also carry `inTransaction`,
			// so they must be claimed before isBunSqliteDatabase sees them.
			db = isBetterSqliteDatabase(opts.database)
				? wrapBetterSqlite(opts.database)
				: wrapBuiltinSqlite(opts.database, isBunSqliteDatabase(opts.database) ? 'bun:sqlite' : 'node:sqlite')
		} else {
			db = await openSqlite(opts.dbPath, opts.driver, SYNC_BUSY_TIMEOUT_MS)
		}

		// WAL mode allows concurrent reads alongside a single writer; matches
		// what SQLite recommends for read-heavy workloads with sporadic writes.
		// A caller handle may already be inside a transaction, where SQLite forbids changing journal or safety modes.
		if (ownsDb || !db.inTransaction?.()) {
			try {
				await enableWal(db, busyWaitMs)
				await runWithBusyRetry(() => db!.exec('PRAGMA synchronous = NORMAL'), busyWaitMs)
			} catch (err) {
				if (ownsDb || !/within a transaction|inside a transaction/i.test(errorMessage(err))) throw err
			}
		}

		await runWithBusyRetry(() => db!.exec(CREATE_SCHEMA_SQL), busyWaitMs)

		// preparing reads the schema, which fails while another process recovers or closes the file
		const stmts = await runWithBusyRetry(
			() => ({
				credsSelect: db!.prepare('SELECT value FROM creds WHERE key = ?'),
				credsUpsert: db!.prepare(
					'INSERT INTO creds (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
				),
				keySelect: db!.prepare('SELECT value FROM signal_keys WHERE type = ? AND id = ?'),
				keyUpsert: db!.prepare(
					'INSERT INTO signal_keys (type, id, value) VALUES (?, ?, ?) ON CONFLICT(type, id) DO UPDATE SET value = excluded.value'
				),
				keyDelete: db!.prepare('DELETE FROM signal_keys WHERE type = ? AND id = ?'),
				keyListIds: db!.prepare(listPage('id', 'signal_keys', 'type = ?')),
				keyList: db!.prepare(listPage('id, value', 'signal_keys', 'type = ?')),
				keyListNext: db!.prepare(listNext('signal_keys', 'type = ?')),
				clearKeys: db!.prepare('DELETE FROM signal_keys')
			}),
			busyWaitMs
		)

		const loadCreds = (): AuthenticationCreds => {
			const row = stmts.credsSelect.get(CREDS_ROW_KEY) as { value: string } | undefined
			if (!row) return initAuthCreds()
			return JSON.parse(row.value, BufferJSON.reviver) as AuthenticationCreds
		}

		// On the app's connection a single statement is only committed once a statement of the app that still runs has ended.
		const needsTransaction =
			!ownsDb || (await runWithBusyRetry(() => hasTriggers(db!), busyWaitMs)) || keepsPageCache(db)
		const file: WriteRuntime['file'] = (await runWithBusyRetry(() => fileIdOf(db!), busyWaitMs)) ?? {}

		// An app that reconnects often opens its file again without `close()`, right after a `saveCreds()` it did not
		// wait for. Read too early, the old credentials would come back, and later be saved over the new ones.
		// They may wait for a transaction that the application has open on this handle.
		if (WAITING_WRITES.has(file) && !(db.inTransaction?.() ?? false)) await waitForWrites(file)
		const creds = await runWithBusyRetry(() => loadCreds(), busyWaitMs)

		const applyEncoded = (batches: KeyBatch[]) => {
			let rows: readonly string[] | undefined
			let copiedRows: string[] | undefined
			const isSingle = batches.length === 1 && batches[0]!.entries.length === 2
			for (const { type, entries, allStrings } of batches) {
				if (type === 'lid-mapping' && !isSingle) {
					if (allStrings && !rows && !copiedRows) {
						rows = entries as string[]
						continue
					}

					if (rows && !copiedRows) copiedRows = [...rows]
					for (let i = 0; i < entries.length; i += 2) {
						const id = entries[i]!
						const value = entries[i + 1]
						if (value === null) stmts.keyDelete.run(type, id)
						else if (typeof value === 'string') (copiedRows ??= []).push(id, value)
						else stmts.keyUpsert.run(type, id, value)
					}
				} else {
					for (let i = 0; i < entries.length; i += 2) {
						const value = entries[i + 1]
						if (value === null) stmts.keyDelete.run(type, entries[i]!)
						else stmts.keyUpsert.run(type, entries[i]!, value)
					}
				}
			}

			const finalRows = copiedRows ?? rows
			if (finalRows?.length) putMappings(handle, stmts.keyUpsert, finalRows)
		}

		const applyEncodedTx = db.immediateTransaction(applyEncoded)
		const applyCreds = (serialized: string) => void stmts.credsUpsert.run(CREDS_ROW_KEY, serialized)

		const handle = db
		const given = opts.database as { inTransaction?: boolean; isTransaction?: boolean } | undefined
		let hasFailed = false
		let isClosed = false
		let isHandleClosed = false
		let isLoginSaved = !!creds.account
		let failure: unknown
		const assertUsable = () => {
			if (hasFailed) {
				throw withCause(
					'A change could not be saved, and SQLite could not undo it. Close this auth state and open the file again.',
					failure
				)
			}
		}

		const assertOpen = () => {
			assertUsable()
			if (isClosed) throw new Error('This SQLite auth state is closed')
		}

		const writeRuntime: WriteRuntime = {
			file,
			db: handle,
			assertOpen,
			canSetTimeout: () => !hasFailed && !isHandleClosed
		}

		const readOrdered = <T>(type: string, read: () => T, ids?: string[]): T | Promise<T> => {
			assertUsable()
			if (busyWaitMs && WAITING_WRITES.size) {
				const waiting = WAITING_WRITES.get(file)
				if (waiting) {
					const wanted = ids && new Set(ids)
					if (waiting.some(({ change }) => matchesChange(change, type, wanted))) {
						let out!: T
						return enqueueWrite(
							writeRuntime,
							() => {
								assertOpen()
								out = read()
							},
							undefined,
							true
						).then(() => out)
					}
				}
			}

			try {
				return read()
			} catch (err) {
				if (!busyWaitMs || !isSqliteBusyError(err)) throw err
				return retryBusyAsync(read, err, busyWaitMs, assertUsable)
			}
		}

		let keySelectMany: SqliteStatement | undefined
		let canBatchSelect = true

		const getKeySelectMany = (): SqliteStatement | undefined => {
			if (keySelectMany || !canBatchSelect) return keySelectMany
			try {
				keySelectMany = handle.prepare(
					'SELECT id, value FROM signal_keys WHERE type = ? AND id IN (SELECT value FROM json_each(?))'
				)
			} catch (err) {
				if (/no such (table|function): json_each/i.test(errorMessage(err))) {
					canBatchSelect = false
				} else {
					throw err
				}
			}

			return keySelectMany
		}

		const decodeRecord = <T extends keyof SignalDataTypeMap>(type: T, raw: string): SignalDataTypeMap[T] => {
			const value: unknown = JSON.parse(raw, BufferJSON.reviver)
			if (type === 'app-state-sync-key' && value) {
				return proto.Message.AppStateSyncKeyData.fromObject(value) as unknown as SignalDataTypeMap[T]
			}

			return value as SignalDataTypeMap[T]
		}

		const readRecords = <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
			const out: Record<string, SignalDataTypeMap[T]> = {}
			if (canBatchSelect && canBatchIds(ids)) {
				const batchStmt = getKeySelectMany()
				if (batchStmt) {
					const payload = JSON.stringify(ids)
					const rows = (batchStmt.all ? batchStmt.all(type, payload) : batchStmt.iterate(type, payload)) as Iterable<{
						id: string
						value: string
					}>
					for (const row of rows) {
						out[row.id] = decodeRecord(type, row.value)
					}

					return out
				}
			}

			for (const id of ids) {
				const row = stmts.keySelect.get(type, id) as { value: string } | undefined
				if (!row) continue
				out[id] = decodeRecord(type, row.value)
			}

			return out
		}

		// After a change that can't be undone, its transaction is still open. The next one would become a part of it and
		// look saved, and all of them would be lost when the file is closed.
		const change = <T, A = undefined>(run: (arg: A) => T, arg?: A) => {
			assertUsable()
			const isCallers = given && (given.inTransaction ?? given.isTransaction ?? isInTransaction(handle))
			if (isCallers === 'ours') {
				hasFailed = true
				assertUsable()
			}

			try {
				return run(arg as A)
			} catch (err) {
				if (!isCallers && isInTransaction(handle)) {
					hasFailed = true
					failure = err
					try {
						if (ownsDb) {
							isHandleClosed = true
							handle.close()
						}
					} catch {
						// the first error wins
					}
				}

				throw err
			}
		}

		const canRunNow = () => !busyWaitMs || !WAITING_WRITES.size || !WAITING_WRITES.has(file)

		const writeOrQueue = async (run: () => void, changeKind?: KeyChange) => {
			assertUsable()
			if (canRunNow()) {
				try {
					change(run)
					return
				} catch (err) {
					if (!busyWaitMs || hasFailed || !isSqliteBusyError(err)) throw err
				}
			}

			await enqueueWrite(writeRuntime, () => change(run), changeKind)
		}

		const retryReadRecords = <T extends keyof SignalDataTypeMap>(type: T, ids: string[], err: unknown) =>
			retryBusyAsync(() => readRecords(type, ids), err, busyWaitMs, assertUsable)
		const readUncontended = <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
			assertUsable()
			try {
				return readRecords(type, ids)
			} catch (err) {
				if (!busyWaitMs || !isSqliteBusyError(err)) throw err
				return retryReadRecords(type, ids, err)
			}
		}

		const readRecordsOrdered = <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) =>
			readOrdered(type, () => readRecords(type, ids), ids)
		const enqueueBatches = (apply: (batches: KeyBatch[]) => void, batches: KeyBatch[]) =>
			enqueueWrite(writeRuntime, () => change(apply, batches), batches)

		const register = (keys: SignalKeyStore) =>
			canJoinSaves(
				withMemberInsert(keys, async members => {
					let result: Set<string> | undefined
					await writeOrQueue(() => {
						result = insertMembers(handle, members)
					}, 'lid-mapping')
					return result
				})
			)

		return {
			state: {
				creds,
				keys: register({
					get: async (type, ids) =>
						busyWaitMs && WAITING_WRITES.size ? readRecordsOrdered(type, ids) : readUncontended(type, ids),
					set: async data => {
						assertUsable()
						const batches = encodeWrites(data)
						if (!batches.length) return
						const apply =
							batches.length === 1 && batches[0]!.entries.length === 2 && !needsTransaction
								? applyEncoded
								: applyEncodedTx
						if (canRunNow()) {
							try {
								change(apply, batches)
								return
							} catch (err) {
								if (!busyWaitMs || hasFailed || !isSqliteBusyError(err)) throw err
							}
						}

						await enqueueBatches(apply, batches)
					},
					clear: () => writeOrQueue(() => void stmts.clearKeys.run(), 'clear'),
					list: <T extends keyof SignalDataTypeMap>(type: T): AsyncIterable<readonly [string, SignalDataTypeMap[T]]> =>
						readPages<{ id: string; value: string }, readonly [string, SignalDataTypeMap[T]]>(
							stmts.keyList,
							stmts.keyListNext,
							[type],
							assertOpen,
							read => readOrdered(type, read),
							row => {
								let value: any = JSON.parse(row.value, BufferJSON.reviver)
								if (type === 'app-state-sync-key' && value) {
									value = proto.Message.AppStateSyncKeyData.fromObject(value)
								}

								return [row.id, value as SignalDataTypeMap[T]] as const
							}
						),
					listIds: <T extends keyof SignalDataTypeMap>(type: T): AsyncIterable<string> =>
						readPages<{ id: string }, string>(
							stmts.keyListIds,
							stmts.keyListNext,
							[type],
							assertOpen,
							read => readOrdered(type, read),
							row => row.id
						)
				})
			},
			saveCreds: async () => {
				assertUsable()
				const hasLogin = !!creds.account
				const serialized = JSON.stringify(creds, BufferJSON.replacer)
				if (canRunNow()) {
					try {
						change(applyCreds, serialized)
						isLoginSaved = hasLogin
						return
					} catch (err) {
						if (!busyWaitMs || hasFailed || !isSqliteBusyError(err)) throw err
					}
				}

				// A newly linked login must be on disk before saveCreds returns, even if another process holds the lock.
				const saved = enqueueWrite(writeRuntime, () => change(applyCreds, serialized))
				if (hasLogin && !isLoginSaved) saveWaitingOf(writeRuntime)
				await saved
				isLoginSaved = hasLogin
			},
			close: () => {
				if (isClosed) return
				isClosed = true
				try {
					if (busyWaitMs) saveWaitingOf(writeRuntime)
				} finally {
					isHandleClosed = true
					if (!hasFailed || !ownsDb) handle.close()
				}
			}
		}
	} catch (err) {
		// Init failed AFTER we opened the handle (or while opening it). If we
		// own the handle, close it so the file descriptor / WAL lock doesn't
		// leak — the caller never received a `close()` to call. If the caller
		// passed an existing `opts.database`, leave it alone; lifecycle is
		// theirs.
		if (ownsDb && db) {
			try {
				db.close()
			} catch {
				// best-effort — original error wins.
			}
		}

		throw err
	}
}

/**
 * Switches a file to WAL. While another process does the same to a new file,
 * SQLite reports it as locked at once, without waiting for `busy_timeout`.
 */
export const enableWal = async (db: SqliteConnection, busyWaitMs = BUSY_MAX_WAIT_MS): Promise<void> => {
	await runWithBusyRetry(() => db.exec('PRAGMA journal_mode = WAL'), busyWaitMs)
}

/**
 * Whether a transaction is open. After a failed change, later ones would then look saved without being so. Gives `ours`
 * if it is the one opened here to find out, because SQLite could not undo it.
 */
export const isInTransaction = (db: SqliteConnection): boolean | 'ours' => {
	try {
		db.exec('BEGIN')
	} catch (err) {
		// better-sqlite3 also refuses this while a list is being read
		return /within a transaction/i.test(errorMessage(err))
	}

	try {
		db.exec('ROLLBACK')
		return false
	} catch {
		return 'ours'
	}
}

/** The drivers disagree about any other path: one opens a file, another a temporary database that is lost on close. */
export const assertFilePath = (dbPath: string): void => {
	if (
		typeof dbPath !== 'string' ||
		dbPath === '' ||
		dbPath !== dbPath.trim() ||
		/^(:memory:$|file:)/i.test(dbPath) ||
		!isStorable(dbPath)
	) {
		throw new Error(
			'`dbPath` must be the path of a file: not empty, without spaces at its start or end, no `file:` URI, and ' +
				'valid Unicode without NUL characters'
		)
	}
}
