// Type-only import so we don't pull better-sqlite3 into the bundle
// unconditionally. The runtime `import('better-sqlite3')` below remains lazy.
import type BetterSqlite3Module from 'better-sqlite3'
import { createHash } from 'crypto'
import { realpathSync, statSync } from 'fs'
import { basename, dirname, join } from 'path'
import { proto } from 'protococktail'
import type { AuthenticationCreds, AuthenticationState, SignalDataSet, SignalDataTypeMap } from '../Types'
import { initAuthCreds } from './auth-utils'
import { BufferJSON, delay } from './generics'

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
interface SqliteStatement {
	get(...params: unknown[]): unknown
	run(...params: unknown[]): unknown
	iterate(...params: unknown[]): Iterable<unknown>
}

/** One connection API for every driver. */
interface SqliteConnection {
	readonly driver: SqliteAuthStateDriver
	exec(sql: string): void
	prepare(sql: string): SqliteStatement
	/** Runs `fn` inside `BEGIN IMMEDIATE … COMMIT`; any throw rolls the whole call back. */
	immediateTransaction<A>(fn: (arg: A) => void): (arg: A) => void
	/** Whether a transaction is open. */
	inTransaction(): boolean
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
const beginImmediate = (db: NodeSqliteDatabase | BunSqliteDatabase): boolean => {
	if ((db as NodeSqliteDatabase).isTransaction === true) return false
	if ((db as BunSqliteDatabase).inTransaction === true) return false
	try {
		db.exec('BEGIN IMMEDIATE')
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
	driver: 'node:sqlite' | 'bun:sqlite'
): SqliteConnection => ({
	driver,
	exec: sql => {
		db.exec(sql)
	},
	prepare: sql => {
		const stmt = db.prepare(sql)
		return {
			get: (...params) => stmt.get(...params),
			run: (...params) => stmt.run(...params),
			iterate: (...params) => ({ [Symbol.iterator]: () => stmt.iterate(...params) })
		}
	},
	// `DatabaseSync` has no transaction helper, so do what better-sqlite3's
	// `.immediate` does: take the write lock up front and commit or roll
	// back the whole call. Inside a transaction the caller opened, nest
	// through a savepoint like better-sqlite3 does.
	immediateTransaction: fn => arg => {
		if (!beginImmediate(db)) {
			runInSavepoint(db, () => fn(arg))
			return
		}

		try {
			fn(arg)
			db.exec('COMMIT')
		} catch (err) {
			try {
				db.exec('ROLLBACK')
			} catch {
				// SQLite may already have rolled back; the original error wins.
			}

			throw err
		}
	},
	inTransaction: () => {
		const isOpen = (db as BunSqliteDatabase).inTransaction ?? (db as NodeSqliteDatabase).isTransaction
		if (isOpen !== undefined) return isOpen
		// Node before 22.16 doesn't tell. This takes no lock.
		try {
			db.exec('BEGIN')
		} catch (err) {
			return /within a transaction/i.test(errorMessage(err))
		}

		db.exec('ROLLBACK')
		return false
	},
	close: () => {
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
})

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

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err))

const withCause = (message: string, cause: unknown): Error => Object.assign(new Error(message), { cause })

/**
 * Open `dbPath` with the requested driver, or pick one: the built-in on Bun,
 * where better-sqlite3 cannot run; elsewhere better-sqlite3 if it imports,
 * else `node:sqlite`; else throw an error naming the options.
 */
async function openSqlite(dbPath: string, driver: SqliteAuthStateDriver | undefined): Promise<SqliteConnection> {
	const openBuiltinSqlite = (
		Database: NodeSqliteConstructor | BunSqliteConstructor,
		builtinDriver: 'node:sqlite' | 'bun:sqlite'
	) => {
		const db = wrapBuiltinSqlite(new Database(dbPath), builtinDriver)
		// better-sqlite3 waits up to 5s on a locked database by default;
		// the built-in drivers do not wait at all unless told to.
		try {
			db.exec('PRAGMA busy_timeout = 5000')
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

		return wrapBetterSqlite(new Database(dbPath))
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
		return wrapBetterSqlite(new Database(dbPath))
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
CREATE INDEX IF NOT EXISTS signal_keys_type_idx ON signal_keys(type);
`

const hasTable = (db: SqliteConnection, name: string): boolean =>
	Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name))

const decodeValue = <T extends keyof SignalDataTypeMap>(type: T, text: string): SignalDataTypeMap[T] => {
	let value: any = JSON.parse(text, BufferJSON.reviver)
	if (type === 'app-state-sync-key' && value) {
		value = proto.Message.AppStateSyncKeyData.fromObject(value)
	}

	return value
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
	/**
	 * Keeps this account beside others in one file. All accounts of a file share
	 * one connection, and each sees only its own records. `dbPath` must then be
	 * the path of a file, and `database` can't be used. A file is either shared
	 * or belongs to one account, so a file made without `accountId` is refused,
	 * see {@link migrateSqliteAuthStateToShared}.
	 */
	accountId?: string
	/**
	 * Only with `accountId`: what a power cut or a crash of the operating system
	 * can undo. `'normal'`, the default, can lose the latest changes but doesn't
	 * damage the file. `'full'` waits for the disk on every change. As the
	 * accounts share a connection, `'full'` then holds for all of them.
	 */
	synchronous?: 'normal' | 'full'
}

/**
 * Keeps your credentials and keys in one SQLite file. Safe to use from several processes, and each change is saved
 * completely or not at all.
 *
 * Each account has its own file, unless you pass `accountId` to keep many accounts in one.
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
	if (opts.accountId !== undefined) return useSharedFile(opts, opts.accountId)
	if (opts.synchronous !== undefined) throw new Error('`synchronous` only works together with `accountId`')
	// opening the file here, maybe with another driver, could already do harm
	if (!opts.database && SHARED_FILES.size > 0 && findOpenFile(locate(opts.dbPath))) throw sharedFileError(opts.dbPath)

	// Track whether this function created the handle. If we did and any
	// subsequent init step (pragma / exec / prepare / loadCreds) throws, we
	// need to close the native handle ourselves — otherwise the caller never
	// sees a `close()` to call and the file descriptor / WAL lock leaks on
	// the startup failure path.
	let db: SqliteConnection | undefined
	const ownsDb = !opts.database
	try {
		if (opts.database) {
			// Order matters: better-sqlite3 handles also carry `inTransaction`,
			// so they must be claimed before isBunSqliteDatabase sees them.
			db = isBetterSqliteDatabase(opts.database)
				? wrapBetterSqlite(opts.database)
				: wrapBuiltinSqlite(opts.database, isBunSqliteDatabase(opts.database) ? 'bun:sqlite' : 'node:sqlite')
		} else {
			db = await openSqlite(opts.dbPath, opts.driver)
		}

		if (hasTable(db, 'account_creds')) throw sharedFileError(opts.dbPath)

		// WAL mode allows concurrent reads alongside a single writer; matches
		// what SQLite recommends for read-heavy workloads with sporadic writes.
		db.exec('PRAGMA journal_mode = WAL')
		db.exec('PRAGMA synchronous = NORMAL')

		db.exec(CREATE_SCHEMA_SQL)

		const stmts = {
			credsSelect: db.prepare('SELECT value FROM creds WHERE key = ?'),
			credsUpsert: db.prepare(
				'INSERT INTO creds (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
			),
			keySelect: db.prepare('SELECT value FROM signal_keys WHERE type = ? AND id = ?'),
			keyUpsert: db.prepare(
				'INSERT INTO signal_keys (type, id, value) VALUES (?, ?, ?) ON CONFLICT(type, id) DO UPDATE SET value = excluded.value'
			),
			keyDelete: db.prepare('DELETE FROM signal_keys WHERE type = ? AND id = ?'),
			keyListIds: db.prepare('SELECT id FROM signal_keys WHERE type = ?'),
			keyList: db.prepare('SELECT id, value FROM signal_keys WHERE type = ?'),
			clearKeys: db.prepare('DELETE FROM signal_keys')
		}

		const loadCreds = (): AuthenticationCreds => {
			const row = stmts.credsSelect.get(CREDS_ROW_KEY) as { value: string } | undefined
			if (!row) return initAuthCreds()
			return JSON.parse(row.value, BufferJSON.reviver) as AuthenticationCreds
		}

		const persistCreds = (creds: AuthenticationCreds): void => {
			stmts.credsUpsert.run(CREDS_ROW_KEY, JSON.stringify(creds, BufferJSON.replacer))
		}

		const creds = loadCreds()

		// One BEGIN IMMEDIATE transaction per `set` call covers every type +
		// every id at once. The write lock is taken up front, so the whole
		// call either gets the lock or fails fast, without leaving the
		// caller mid-write.
		const applySetTx = db.immediateTransaction((data: SignalDataSet) => {
			for (const category in data) {
				const type = category as keyof SignalDataTypeMap
				const bucket = data[type]
				if (!bucket) continue
				for (const id in bucket) {
					const value = bucket[id]
					if (value === null) {
						stmts.keyDelete.run(type, id)
					} else {
						stmts.keyUpsert.run(type, id, JSON.stringify(value, BufferJSON.replacer))
					}
				}
			}
		})

		// `db` is captured by `close` below; the non-null narrowing inside this
		// successful-init branch is local.
		const handle = db
		return {
			state: {
				creds,
				keys: {
					get: async (type, ids) => {
						const out: Record<string, SignalDataTypeMap[typeof type]> = {}
						for (const id of ids) {
							const row = stmts.keySelect.get(type, id) as { value: string } | undefined
							if (!row) continue
							out[id] = decodeValue(type, row.value)
						}

						return out
					},
					set: async data => {
						applySetTx(data)
					},
					clear: async () => {
						stmts.clearKeys.run()
					},
					list: async function* <T extends keyof SignalDataTypeMap>(
						type: T
					): AsyncIterable<readonly [string, SignalDataTypeMap[T]]> {
						for (const row of stmts.keyList.iterate(type) as Iterable<{ id: string; value: string }>) {
							yield [row.id, decodeValue(type, row.value)] as const
						}
					},
					listIds: async function* <T extends keyof SignalDataTypeMap>(type: T): AsyncIterable<string> {
						for (const row of stmts.keyListIds.iterate(type) as Iterable<{ id: string }>) {
							yield row.id
						}
					}
				}
			},
			saveCreds: async () => {
				persistCreds(creds)
			},
			close: () => {
				handle.close()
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

// ---------------------------------------------------------------------------
// Many accounts in one file
// ---------------------------------------------------------------------------

// `source` is the `fingerprintOf` the file an account was copied from.
const CREATE_SHARED_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS account_creds (
  account_id TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  source TEXT
);
CREATE TABLE IF NOT EXISTS account_signal_keys (
  account_id TEXT NOT NULL,
  type TEXT NOT NULL,
  id TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (account_id, type, id)
);
`

/**
 * A checkpoint of a shared file copies pages of every account and stops all of
 * them meanwhile. A quarter of SQLite's default keeps each stop short.
 */
const SHARED_CHECKPOINT_PAGES = 250

const LIST_PAGE_SIZE = 256

const WAL_RETRY_MS = 20
const WAL_MAX_WAIT_MS = 5000

/** Where a path leads. */
type FileLocation = {
	path: string
	/** Device and file number. Undefined if there is no file, empty if the file system has no numbers. */
	id: string | undefined
	hasHardLinks: boolean
}

/** A file with several accounts, and the one connection they use. */
type SharedFile = {
	readonly path: string
	id: string | undefined
	/** Open states, and calls that need the connection now. The last one closes it. */
	users: number
	connection: Promise<SqliteConnection>
	statements?: Promise<SharedStatements>
	/** Whether an account asked for `synchronous: 'full'`. */
	isFull: boolean
	/** Why the connection had to be given up. */
	failure?: unknown
}

type SharedStatements = ReturnType<typeof prepareSharedStatements>

/** The shared files that are open in this process, by their real path. */
const SHARED_FILES = new Map<string, SharedFile>()

const sharedFileError = (dbPath: string) =>
	new Error(
		`${dbPath} holds several accounts. Pass the \`accountId\` of the one you want, or use another file. ` +
			'`listSqliteAuthStateAccounts()` lists them.'
	)

/** SQLite cuts text off at a NUL, or replaces broken Unicode, so two IDs could become the same. */
const isStorable = (id: string) => !id.includes('\0') && !/\p{Surrogate}/u.test(id)

const assertAccountId = (accountId: string): void => {
	if (typeof accountId !== 'string' || accountId === '' || !isStorable(accountId)) {
		throw new Error('`accountId` must be a non-empty string of valid Unicode without NUL characters')
	}
}

const assertFilePath = (option: string, dbPath: string): void => {
	if (typeof dbPath !== 'string' || dbPath === '' || dbPath === ':memory:' || /^file:/i.test(dbPath)) {
		throw new Error(`\`${option}\` must be the path of a file, not \`':memory:'\` or a \`file:\` URI`)
	}

	// better-sqlite3 removes them, and would open another file than the other drivers
	if (dbPath !== dbPath.trim()) throw new Error(`\`${option}\` must not start or end with a space`)
}

const isMissing = (err: unknown) => (err as { code?: string }).code === 'ENOENT'

/**
 * Finds the real path and the number of a file. Never opens it: on POSIX
 * systems, closing it again would drop the locks SQLite has on it.
 */
const locate = (dbPath: string): FileLocation => {
	let path: string
	try {
		path = realpathSync.native(dbPath)
	} catch (err) {
		if (!isMissing(err)) throw err
		try {
			path = join(realpathSync.native(dirname(dbPath)), basename(dbPath))
		} catch {
			// The folder is missing. Opening the file reports that.
			path = dbPath
		}
	}

	const stats = statSync(path, { bigint: true, throwIfNoEntry: false })
	if (!stats) return { path, id: undefined, hasHardLinks: false }
	return { path, id: stats.ino ? `${stats.dev}:${stats.ino}` : '', hasHardLinks: stats.nlink > 1n }
}

const findOpenFile = ({ path, id, hasHardLinks }: FileLocation): SharedFile | undefined => {
	const file = SHARED_FILES.get(path)
	if (file || !id) return file
	// SQLite names its `-wal` file after the path, so a file must not be open under two names: neither by a hard link,
	// nor after it was moved. The number alone proves nothing, as some file systems give the same one to every file.
	return [...SHARED_FILES.values()].find(other => other.id === id && (hasHardLinks || wasReplaced(other)))
}

/**
 * Whether the path of an open file leads to another file now, or to none.
 * Windows doesn't allow that for an open file, and some network drives there
 * change the numbers.
 */
const wasReplaced = (file: SharedFile) => process.platform !== 'win32' && locate(file.path).id !== file.id

const forgetFile = (file: SharedFile) => {
	if (SHARED_FILES.get(file.path) === file) SHARED_FILES.delete(file.path)
}

const connectShared = async (file: SharedFile, driver: SqliteAuthStateDriver | undefined) => {
	try {
		const db = await openSqlite(file.path, driver)
		try {
			assertNotOneAccount(db, file.path)
			file.id ??= locate(file.path).id
			return db
		} catch (err) {
			db.close()
			throw err
		}
	} catch (err) {
		// the next call has to try again
		forgetFile(file)
		throw err
	}
}

const assertNotOneAccount = (db: SqliteConnection, path: string) => {
	if (hasTable(db, 'signal_keys')) {
		throw new Error(
			`${path} belongs to one account, so it can't be shared. Use another file, and move the account there with ` +
				'`migrateSqliteAuthStateToShared()`.'
		)
	}
}

/**
 * Joins the connection to a shared file, or opens it. Until the first `await`
 * nothing else can run, so calls that come together get the same connection.
 */
const enterSharedFile = async (location: FileLocation, driver: SqliteAuthStateDriver | undefined) => {
	let file = findOpenFile(location)
	if (!file) {
		file = { path: location.path, id: location.id, users: 0, isFull: false } as SharedFile
		SHARED_FILES.set(file.path, file)
		file.connection = connectShared(file, driver)
	}

	file.users++
	const db = await file.connection
	try {
		if (wasReplaced(file)) {
			throw new Error(
				`${file.path} was moved, replaced or deleted while accounts still use it. Close all of them, then open them again.`
			)
		}

		if (driver !== undefined && driver !== db.driver) {
			// two copies of SQLite in one process don't see each other's locks
			throw new Error(`${file.path} is already open with \`${db.driver}\`, so \`${driver}\` can't open it too`)
		}

		return { file, db }
	} catch (err) {
		leaveSharedFile(file, db)
		throw err
	}
}

const leaveSharedFile = (file: SharedFile, db: SqliteConnection) => {
	if (--file.users > 0 || file.failure) return
	forgetFile(file)
	db.close()
}

/**
 * Runs a change. If it fails and can't be undone either, its transaction stays
 * open, and every later change would look saved without being so. Then the
 * connection is given up, and the next call that opens the file gets a new one.
 */
const change = (file: SharedFile, db: SqliteConnection, run: () => void) => {
	try {
		run()
	} catch (err) {
		if (db.inTransaction()) {
			file.failure = err
			forgetFile(file)
			try {
				db.close()
			} catch {
				// the first error wins
			}
		}

		throw err
	}
}

const setSynchronous = (db: SqliteConnection, isFull: boolean) => {
	db.exec(`PRAGMA synchronous = ${isFull ? 'FULL' : 'NORMAL'}`)
	// fsync on macOS leaves the data in the drive's cache; other systems ignore this
	db.exec(`PRAGMA fullfsync = ${isFull ? 1 : 0}`)
}

/**
 * Switches a file to WAL. While another process does the same to a new file,
 * SQLite reports it as locked at once, without waiting for `busy_timeout`.
 */
const enableWal = async (db: SqliteConnection): Promise<void> => {
	const deadline = performance.now() + WAL_MAX_WAIT_MS
	while (true) {
		try {
			db.exec('PRAGMA journal_mode = WAL')
			return
		} catch (err) {
			if (performance.now() >= deadline || !/locked|busy/i.test(errorMessage(err))) throw err
			await delay(WAL_RETRY_MS)
		}
	}
}

const prepareSharedStatements = (db: SqliteConnection) => ({
	loadCreds: db.prepare('SELECT value, source FROM account_creds WHERE account_id = ?'),
	saveCreds: db.prepare(
		'INSERT INTO account_creds (account_id, value) VALUES (?, ?) ON CONFLICT(account_id) DO UPDATE SET value = excluded.value'
	),
	get: db.prepare('SELECT value FROM account_signal_keys WHERE account_id = ? AND type = ? AND id = ?'),
	set: db.prepare(
		'INSERT INTO account_signal_keys (account_id, type, id, value) VALUES (?, ?, ?, ?) ON CONFLICT(account_id, type, id) DO UPDATE SET value = excluded.value'
	),
	delete: db.prepare('DELETE FROM account_signal_keys WHERE account_id = ? AND type = ? AND id = ?'),
	clear: db.prepare('DELETE FROM account_signal_keys WHERE account_id = ?'),
	list: db.prepare(
		`SELECT id, value FROM account_signal_keys WHERE account_id = ? AND type = ? AND id >= ? ORDER BY id LIMIT ${LIST_PAGE_SIZE}`
	),
	listIds: db.prepare(
		`SELECT id FROM account_signal_keys WHERE account_id = ? AND type = ? AND id >= ? ORDER BY id LIMIT ${LIST_PAGE_SIZE}`
	)
})

/** Makes the tables if needed and prepares the statements, once for each connection. */
const setUpSharedFile = (file: SharedFile, db: SqliteConnection): Promise<SharedStatements> => {
	const setUp = async () => {
		await enableWal(db)
		setSynchronous(db, file.isFull)
		db.exec(`PRAGMA wal_autocheckpoint = ${SHARED_CHECKPOINT_PAGES}`)
		if (!hasTable(db, 'account_signal_keys')) {
			const create = db.immediateTransaction(() => {
				// it can have become the file of one account since it was opened
				assertNotOneAccount(db, file.path)
				db.exec(CREATE_SHARED_SCHEMA_SQL)
			})
			change(file, db, () => create(undefined))
		}

		return prepareSharedStatements(db)
	}

	file.statements ??= setUp().catch(err => {
		file.statements = undefined
		throw err
	})
	return file.statements
}

/** `useSqliteAuthState` for one of several accounts in a file. */
const useSharedFile = async (
	{ dbPath, driver, database, synchronous = 'normal' }: SqliteAuthStateOptions,
	accountId: string
): ReturnType<typeof useSqliteAuthState> => {
	assertAccountId(accountId)
	if (database) throw new Error('`accountId` needs a `dbPath` and does not work with `database`')
	assertFilePath('dbPath', dbPath)
	if (synchronous !== 'normal' && synchronous !== 'full') {
		throw new Error(`Unknown \`synchronous\` mode: ${String(synchronous)}. Use 'normal' or 'full'.`)
	}

	const { file, db } = await enterSharedFile(locate(dbPath), driver)
	let statements: SharedStatements
	let creds: AuthenticationCreds
	try {
		statements = await setUpSharedFile(file, db)
		if (synchronous === 'full' && !file.isFull) {
			setSynchronous(db, true)
			file.isFull = true
		}

		const row = statements.loadCreds.get(accountId) as { value: string } | undefined
		creds = row ? (JSON.parse(row.value, BufferJSON.reviver) as AuthenticationCreds) : initAuthCreds()
	} catch (err) {
		leaveSharedFile(file, db)
		throw err
	}

	// The connection can outlive this state. Without this check, a socket that is still finishing work
	// could write into an account that was deleted, or paired again, since.
	let isClosed = false
	const assertOpen = () => {
		if (isClosed) throw new Error('This SQLite auth state is closed')
		if (file.failure) {
			throw withCause(
				`A change to ${file.path} failed and could not be undone. Close its accounts and open them again.`,
				file.failure
			)
		}
	}

	const applySet = db.immediateTransaction((writes: [type: string, id: string, value: string | null][]) => {
		for (const [type, id, value] of writes) {
			if (value === null) {
				statements.delete.run(accountId, type, id)
			} else {
				statements.set.run(accountId, type, id, value)
			}
		}
	})

	/** Reads page by page, because better-sqlite3 refuses changes by any account while a query is still open. */
	function* pages<Row extends { id: string }>(statement: SqliteStatement, type: string): Generator<Row> {
		let last: string | undefined
		while (true) {
			assertOpen()
			const rows = [...statement.iterate(accountId, type, last ?? '')] as Row[]
			for (const row of rows) {
				assertOpen()
				// a page starts with the last record of the one before
				if (row.id !== last) yield row
			}

			if (rows.length < LIST_PAGE_SIZE) return
			last = rows[rows.length - 1]!.id
		}
	}

	return {
		state: {
			creds,
			keys: {
				get: async (type, ids) => {
					assertOpen()
					const out: Record<string, SignalDataTypeMap[typeof type]> = {}
					for (const id of ids) {
						if (!isStorable(id)) continue
						const row = statements.get.get(accountId, type, id) as { value: string } | undefined
						if (row) out[id] = decodeValue(type, row.value)
					}

					return out
				},
				set: async data => {
					assertOpen()
					// Encoded before the transaction, so that no other account waits for it.
					const writes: [string, string, string | null][] = []
					for (const [type, records] of Object.entries(data)) {
						for (const [id, value] of Object.entries(records ?? {})) {
							if (!isStorable(id)) throw new Error(`The ID of a ${type} record has a NUL character or broken Unicode`)
							writes.push([type, id, value === null ? null : JSON.stringify(value, BufferJSON.replacer)])
						}
					}

					if (writes.length > 0) change(file, db, () => applySet(writes))
				},
				clear: async () => {
					assertOpen()
					change(file, db, () => statements.clear.run(accountId))
				},
				list: async function* <T extends keyof SignalDataTypeMap>(
					type: T
				): AsyncIterable<readonly [string, SignalDataTypeMap[T]]> {
					for (const row of pages<{ id: string; value: string }>(statements.list, type)) {
						yield [row.id, decodeValue(type, row.value)] as const
					}
				},
				listIds: async function* <T extends keyof SignalDataTypeMap>(type: T): AsyncIterable<string> {
					for (const { id } of pages(statements.listIds, type)) yield id
				}
			}
		},
		saveCreds: async () => {
			assertOpen()
			const value = JSON.stringify(creds, BufferJSON.replacer)
			change(file, db, () => statements.saveCreds.run(accountId, value))
		},
		close: () => {
			if (isClosed) return
			isClosed = true
			leaveSharedFile(file, db)
		}
	}
}

type SharedFileOptions = {
	/** Path of the shared file. */
	dbPath: string
	/** Which SQLite driver to use, chosen as in {@link useSqliteAuthState} by default. */
	driver?: SqliteAuthStateDriver
}

/** Runs `run` on a shared file, or returns `otherwise` if the file or its tables don't exist. */
const withAccounts = async <R>(
	{ dbPath, driver }: SharedFileOptions,
	otherwise: R,
	run: (file: SharedFile, db: SqliteConnection) => R
): Promise<R> => {
	assertFilePath('dbPath', dbPath)
	const location = locate(dbPath)
	// opening a missing file would create it
	if (location.id === undefined && !findOpenFile(location)) return otherwise
	const { file, db } = await enterSharedFile(location, driver)
	try {
		return hasTable(db, 'account_signal_keys') ? run(file, db) : otherwise
	} finally {
		leaveSharedFile(file, db)
	}
}

/**
 * Lists the accounts with saved credentials in a shared file, see the `accountId` option of
 * {@link useSqliteAuthState}.
 *
 * @param opts - where the file is, and which SQLite driver to use
 * @returns the account IDs, sorted; none if the file does not exist
 */
export async function listSqliteAuthStateAccounts(opts: SharedFileOptions): Promise<string[]> {
	return withAccounts(opts, [], (_, db) => {
		const rows = db.prepare('SELECT account_id FROM account_creds ORDER BY account_id').iterate()
		return [...(rows as Iterable<{ account_id: string }>)].map(row => row.account_id)
	})
}

/**
 * Deletes the credentials and all keys of one account from a shared file. Close the account's state first. The
 * account has to be paired again afterwards.
 *
 * @param opts - where the file is, and the account to delete
 * @returns whether there was anything to delete
 */
export async function deleteSqliteAuthStateAccount(
	opts: SharedFileOptions & {
		/** The account to delete. */
		accountId: string
	}
): Promise<boolean> {
	const { accountId } = opts
	assertAccountId(accountId)
	return withAccounts(opts, false, (file, db) => {
		let found = false
		const remove = db.immediateTransaction(() => {
			for (const table of ['account_creds', 'account_signal_keys']) {
				if (db.prepare(`SELECT 1 FROM ${table} WHERE account_id = ? LIMIT 1`).get(accountId)) found = true
				db.prepare(`DELETE FROM ${table} WHERE account_id = ?`).run(accountId)
			}
		})
		change(file, db, () => remove(undefined))
		return found
	})
}

type AccountRows = { creds: string; keys: { type: string; id: string; value: string }[] }

/** Reads everything from the file of one account, without a change to it. */
const readOneAccount = async (path: string, driver: SqliteAuthStateDriver | undefined): Promise<AccountRows> => {
	const db = await openSqlite(path, driver)
	try {
		if (hasTable(db, 'account_creds')) throw sharedFileError(path)
		// one transaction, so credentials and keys are from the same moment
		db.exec('BEGIN')
		const creds = hasTable(db, 'signal_keys')
			? (db.prepare('SELECT value FROM creds WHERE key = ?').get(CREDS_ROW_KEY) as { value: string } | undefined)
			: undefined
		if (!creds) throw new Error(`${path} has no credentials to migrate`)
		// a driver may cut the ID off there, and then it would be saved under a wrong one
		if (db.prepare('SELECT 1 FROM signal_keys WHERE instr(type, char(0)) OR instr(id, char(0)) LIMIT 1').get()) {
			throw new Error(`${path} has a key with a NUL character in its ID, so it can't be copied`)
		}

		const keys = [...db.prepare('SELECT type, id, value FROM signal_keys ORDER BY type, id').iterate()]
		return { creds: creds.value, keys: keys as AccountRows['keys'] }
	} finally {
		// this also ends the transaction
		db.close()
	}
}

/** Changes with every record of an account. */
const fingerprintOf = ({ creds, keys }: AccountRows): string => {
	const hash = createHash('sha256').update(JSON.stringify(creds))
	for (const { type, id, value } of keys) hash.update(JSON.stringify([type, id, value]))
	return hash.digest('hex')
}

/**
 * Copies an account from its own `useSqliteAuthState()` file into a shared file, all of it or nothing. Close the
 * account first: a change made during or after the copy is only in the old file. Don't open it in the shared file
 * before this is done. The old file is not changed. Keep it until the account works from the shared file, then delete
 * it, and never connect from both.
 *
 * Nothing else in the process runs during the copy, so migrate before you open sockets.
 *
 * Running it again does nothing once the account was copied. If the old file changed since then, it throws, because
 * only you know which of the two was used last. If it was the old file, delete the shared account with
 * {@link deleteSqliteAuthStateAccount} and run this again. Otherwise go on with the shared account.
 *
 * @param opts - where the account is, and where it should go
 * @returns whether the account was copied by this call, and how many keys
 * @throws `Error` if the source has no credentials, or if the account ID is in use already
 */
export async function migrateSqliteAuthStateToShared(opts: {
	/** Path of the account's own file. */
	fromDbPath: string
	/** Path of the shared file, created when missing. */
	toDbPath: string
	/** The account's ID in the shared file. */
	accountId: string
	/** Which SQLite driver to use, chosen as in {@link useSqliteAuthState} by default. */
	driver?: SqliteAuthStateDriver
}): Promise<{ migrated: boolean; keys: number }> {
	const { fromDbPath, toDbPath, accountId, driver } = opts
	assertAccountId(accountId)
	assertFilePath('fromDbPath', fromDbPath)
	assertFilePath('toDbPath', toDbPath)
	const from = locate(fromDbPath)
	const to = locate(toDbPath)
	// opening a missing file would create it
	if (from.id === undefined) throw new Error(`There is no file at ${fromDbPath}`)
	if (from.path === to.path || (from.id && from.id === to.id && from.hasHardLinks)) {
		throw new Error('`fromDbPath` and `toDbPath` must be two files')
	}

	if (findOpenFile(from)) throw sharedFileError(fromDbPath)

	const account = await readOneAccount(from.path, driver)
	const fingerprint = fingerprintOf(account)
	const { file, db } = await enterSharedFile(to, driver)
	try {
		const statements = await setUpSharedFile(file, db)
		const addCreds = db.prepare('INSERT INTO account_creds (account_id, value, source) VALUES (?, ?, ?)')
		const hasKeys = db.prepare('SELECT 1 FROM account_signal_keys WHERE account_id = ? LIMIT 1')
		let migrated = false
		const copy = db.immediateTransaction(() => {
			const existing = statements.loadCreds.get(accountId) as { source: string | null } | undefined
			if (existing?.source === fingerprint) return
			if (existing || hasKeys.get(accountId)) {
				throw new Error(
					`"${accountId}" is already in ${toDbPath}, and ${fromDbPath} is not what was copied there. If you want the ` +
						'account from the old file, delete the shared one with `deleteSqliteAuthStateAccount()` and migrate again. ' +
						'Otherwise keep using the shared account.'
				)
			}

			addCreds.run(accountId, account.creds, fingerprint)
			for (const { type, id, value } of account.keys) statements.set.run(accountId, type, id, value)
			migrated = true
		})
		// the caller may delete the old file next, so the copy has to be on the disk
		setSynchronous(db, true)
		try {
			change(file, db, () => copy(undefined))
		} finally {
			if (!file.failure) setSynchronous(db, file.isFull)
		}

		return { migrated, keys: migrated ? account.keys.length : 0 }
	} finally {
		leaveSharedFile(file, db)
	}
}
