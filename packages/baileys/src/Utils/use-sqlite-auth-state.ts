// Type-only import so we don't pull better-sqlite3 into the bundle
// unconditionally. The runtime `import('better-sqlite3')` below remains lazy.
import type BetterSqlite3Module from 'better-sqlite3'
import { createHash } from 'crypto'
import { statSync } from 'fs'
import { proto } from 'protococktail'
import type {
	AuthenticationCreds,
	AuthenticationState,
	SignalDataSet,
	SignalDataTypeMap,
	SignalKeyStore
} from '../Types'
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

/**
 * A copy of a change that has only one record. Whatever happens to `data` while it is saved, the copy stays one record.
 * Loops like the code that saves the records, so both count inherited ones. Reads the record only when it is known to
 * be the only one, so no record is read twice.
 */
const onlyRecord = (data: SignalDataSet): SignalDataSet | undefined => {
	let read: (() => SignalDataSet) | undefined
	for (const type in data) {
		const bucket = data[type as keyof SignalDataTypeMap]
		for (const id in bucket) {
			if (read) return undefined
			read = () => ({ [type]: { [id]: bucket[id] } })
		}
	}

	return read?.()
}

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

/**
 * Keeps at most 1,000 KB of the file in memory. Drivers allow up to 16 MB, which adds up when every account has a file
 * of its own. A big change can still take as much memory as before. Otherwise SQLite would write its pages several times.
 */
const limitPageCache = (db: SqliteConnection) => {
	const { cache_spill: spill } = db.prepare('PRAGMA cache_spill').get() as { cache_spill: number }
	db.exec('PRAGMA cache_size = -1000')
	// a smaller cache would lower it too
	db.exec(`PRAGMA cache_spill = ${spill}`)
}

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
function* readPages<Row extends { id: string }>(
	page: SqliteStatement,
	next: SqliteStatement,
	params: string[],
	assertUsable: () => void
): Generator<Row> {
	let start: string | Uint8Array | undefined = ''
	while (start !== undefined) {
		assertUsable()
		const rows: Row[] = []
		let nextStart: Uint8Array | undefined
		for (const row of page.iterate(...params, start)) {
			// asked before the page is read to its end, so another process can't change the records in between
			if (rows.push(row as Row) === LIST_PAGE_SIZE) {
				nextStart = (next.get(...params, start) as { start: Uint8Array }).start
			}
		}

		start = nextStart
		for (const row of rows) {
			// a change made since the last row may have failed
			assertUsable()
			yield row
		}
	}
}

/** One size, so that one prepared statement serves lists of any length. */
const IDS_PER_SELECT = 64

/** Below this, reading the rows one by one is as fast. */
const MIN_IDS_FOR_SELECT_MANY = 16

/** With fewer, `useSqliteAuthState` reads row by row. On Node, one statement for 16 IDs takes longer than that. */
const MIN_IDS_FOR_READ_VALUES = 24

const ID_PLACEHOLDERS = Array(IDS_PER_SELECT).fill('?').join(', ')

/** SQLite cuts text off at a NUL, or replaces broken Unicode, so two IDs could become the same. */
const isStorable = (id: string) => !id.includes('\0') && !/\p{Surrogate}/u.test(id)

/**
 * Reads the stored values, in the order of `ids`. Many are read with one statement, which finds out whose value a row
 * has from the ID SQLite returns. So if that can't be trusted for one of them, all are read one by one.
 */
const readValues = (
	ids: string[],
	selectOne: (id: string) => unknown,
	selectMany: (ids: string[]) => Iterable<unknown>
): [id: string, value: string][] => {
	const values: [string, string][] = []
	if (ids.length < MIN_IDS_FOR_SELECT_MANY || !ids.every(id => typeof id === 'string' && isStorable(id))) {
		for (const id of ids) {
			const row = selectOne(id) as { value: string } | undefined
			if (row) values.push([id, row.value])
		}

		return values
	}

	const found = new Map<string, string>()
	for (let i = 0; i < ids.length; i += IDS_PER_SELECT) {
		const some = ids.slice(i, i + IDS_PER_SELECT)
		// The statement always takes the same number of IDs. One that is there twice gives its row once.
		while (some.length < IDS_PER_SELECT) some.push(some[0]!)
		for (const { id, value } of selectMany(some) as Iterable<{ id: string; value: string }>) found.set(id, value)
	}

	for (const id of ids) {
		const value = found.get(id)
		if (value !== undefined) values.push([id, value])
	}

	return values
}

/** At most 257 parameters, below even SQLite's old default limit of 999. */
const PAIRS_PER_INSERT = 128

/** Below this, writing the rows one by one is as fast. */
const MIN_PAIRS_FOR_INSERT_MANY = 16

const putMappings = (db: SqliteConnection, single: SqliteStatement, rows: string[], accountId?: string) => {
	const shared = accountId !== undefined
	if (rows.length < MIN_PAIRS_FOR_INSERT_MANY * 2) {
		for (let i = 0; i < rows.length; i += 2) {
			if (shared) single.run(accountId, 'lid-mapping', rows[i], rows[i + 1])
			else single.run('lid-mapping', rows[i], rows[i + 1])
		}
	} else {
		const account = shared ? 'account_id, ' : ''
		const size = Math.min(PAIRS_PER_INSERT, rows.length / 2)
		const upsert = db.prepare(`WITH pairs(id, value) AS (VALUES ${Array(size).fill('(?, ?)').join(',')})
			INSERT INTO ${shared ? 'baileys_account_keys' : 'signal_keys'} (${account}type, id, value)
			SELECT ${shared ? '?, ' : ''}'lid-mapping', id, value FROM pairs WHERE id IS NOT NULL
			ON CONFLICT(${account}type, id) DO UPDATE SET value = excluded.value`)
		for (let i = 0; i < rows.length; i += size * 2) {
			const args: (string | null)[] = rows.slice(i, i + size * 2)
			while (args.length < size * 2) args.push(null)
			if (shared) args.push(accountId)
			upsert.run(...args)
		}
	}
}

// JSON carries strings, including leading zeroes and IDs wider than a JS number.
// Existing pairs must agree both ways. Range checks on the session index cover
// companions, legacy and status rows even when no device list exists.
const insertMembers = (db: SqliteConnection, members: readonly Member[], accountId?: string) => {
	const shared = accountId !== undefined
	const table = shared ? 'baileys_account_keys' : 'signal_keys'
	const account = shared ? 'account_id = ? AND ' : ''
	const byPn: Record<string, string> = Object.create(null)
	for (const { pnUser, lidUser } of members) byPn[pnUser] = lidUser
	const json = JSON.stringify(byPn)
	const params = shared ? [json, accountId, accountId, accountId, accountId] : [json]
	let known: Set<string> | undefined
	db.immediateTransaction(() => {
		let check: SqliteStatement
		try {
			check = db.prepare(`SELECT m.key AS pn, f.value = json_quote(m.value) AND r.value = json_quote(m.key) AS matched
				FROM json_each(?) m
				LEFT JOIN ${table} f ON ${shared ? 'f.account_id = ? AND ' : ''}f.type = 'lid-mapping' AND f.id = m.key
				LEFT JOIN ${table} r ON ${shared ? 'r.account_id = ? AND ' : ''}r.type = 'lid-mapping' AND r.id = m.value || '_reverse'
				WHERE f.id IS NOT NULL OR r.id IS NOT NULL OR
				EXISTS(SELECT 1 FROM ${table} WHERE ${account}type = 'session' AND id >= m.key || '.' AND id < m.key || '/') OR
				EXISTS(SELECT 1 FROM ${table} WHERE ${account}type = 'session' AND id >= m.key || '_128.' AND id < m.key || '_128/')`)
		} catch (err) {
			// Some builds of SQLite omit JSON support.
			if (/no such (table|function): json_(each|quote)/i.test(errorMessage(err))) return
			throw err
		}

		const unchanged = new Set<string>()
		for (const row of check.iterate(...params) as Iterable<{ pn: string; matched: number | null }>) {
			// A session to move, a remap or a partial save needs normal conflict handling.
			if (!row.matched) return
			unchanged.add(row.pn)
			delete byPn[row.pn]
		}

		known = unchanged
		if (unchanged.size === members.length) return
		const fresh = unchanged.size ? JSON.stringify(byPn) : json
		const prefix = shared ? '?, ' : ''
		db.prepare(
			`WITH members AS (SELECT key AS pn, value AS lid FROM json_each(?))
			INSERT INTO ${table} (${shared ? 'account_id, ' : ''}type, id, value)
			SELECT ${prefix}'lid-mapping', pn, json_quote(lid) FROM members
			UNION ALL SELECT ${prefix}'lid-mapping', lid || '_reverse', json_quote(pn) FROM members`
		).run(...(shared ? [fresh, accountId, accountId] : [fresh]))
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

		// WAL mode allows concurrent reads alongside a single writer; matches
		// what SQLite recommends for read-heavy workloads with sporadic writes.
		await enableWal(db)
		db.exec('PRAGMA synchronous = NORMAL')
		if (ownsDb) limitPageCache(db)

		db.exec(CREATE_SCHEMA_SQL)
		dropTypeIndex(db)

		const connection = db
		let selectMany: SqliteStatement | undefined
		/** when the first long list is read, normally right after the login, and kept until the store is closed */
		const prepareSelectMany = () =>
			(selectMany ??= connection.prepare(
				`SELECT id, value FROM signal_keys WHERE type = ? AND id IN (${ID_PLACEHOLDERS})`
			))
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
			keyListIds: db.prepare(listPage('id', 'signal_keys', 'type = ?')),
			keyList: db.prepare(listPage('id, value', 'signal_keys', 'type = ?')),
			keyListNext: db.prepare(listNext('signal_keys', 'type = ?')),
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

		const applySet = (data: SignalDataSet) => {
			for (const category in data) {
				const type = category as keyof SignalDataTypeMap
				const bucket = data[type]
				if (!bucket) continue
				let rows: string[] | undefined
				for (const id in bucket) {
					const value = bucket[id]
					if (value === null) {
						stmts.keyDelete.run(type, id)
					} else if (type === 'lid-mapping' && typeof value === 'string') {
						rows ??= []
						rows.push(id, JSON.stringify(value))
					} else {
						stmts.keyUpsert.run(type, id, JSON.stringify(value, BufferJSON.replacer))
					}
				}

				if (rows?.length) putMappings(handle, stmts.keyUpsert, rows)
			}
		}

		// One BEGIN IMMEDIATE transaction per `set` call covers every type +
		// every id at once. The write lock is taken up front, so the whole
		// call either gets the lock or fails fast, without leaving the
		// caller mid-write.
		const applySetTx = db.immediateTransaction(applySet)
		// On the app's connection a single statement is only committed once a statement of the app that still runs has ended.
		const needsTransaction = !ownsDb || hasTriggers(db) || keepsPageCache(db)

		// `db` is captured by `close` below; the non-null narrowing inside this
		// successful-init branch is local.
		const handle = db
		const given = opts.database as { inTransaction?: boolean; isTransaction?: boolean } | undefined
		let hasFailed = false
		let isClosed = false
		let failure: unknown
		const assertUsable = () => {
			if (hasFailed) {
				throw withCause(
					'A change could not be saved, and SQLite could not undo it. Close this auth state and open the file again.',
					failure
				)
			}
		}

		/** A listing may still have records of its page, for which the driver has no error. */
		const assertListable = () => {
			assertUsable()
			if (isClosed) throw new Error('This SQLite auth state is closed')
		}

		const pages = <Row extends { id: string }>(statement: SqliteStatement, type: string) =>
			readPages<Row>(statement, stmts.keyListNext, [type], assertListable)

		// After a change that can't be undone, its transaction is still open. The next one would become a part of it and
		// look saved, and all of them would be lost when the file is closed.
		const change = <T>(run: () => T) => {
			assertUsable()
			// a transaction that the caller opened is the caller's to end
			const isCallers = given && (given.inTransaction ?? given.isTransaction ?? isInTransaction(handle))
			if (isCallers === 'ours') {
				hasFailed = true
				assertUsable()
			}

			try {
				return run()
			} catch (err) {
				if (!isCallers && isInTransaction(handle)) {
					hasFailed = true
					failure = err
					try {
						if (ownsDb) handle.close()
					} catch {
						// the first error wins
					}
				}

				throw err
			}
		}

		const register = (keys: SignalKeyStore) =>
			withMemberInsert(canJoinSaves(keys), async members => change(() => insertMembers(handle, members)))

		return {
			state: {
				creds,
				keys: register({
					get: async (type, ids) => {
						assertUsable()
						const out: Record<string, SignalDataTypeMap[typeof type]> = {}
						const add = (id: string, stored: string) => {
							let value: any = JSON.parse(stored, BufferJSON.reviver)
							if (type === 'app-state-sync-key' && value) {
								value = proto.Message.AppStateSyncKeyData.fromObject(value)
							}

							out[id] = value as SignalDataTypeMap[typeof type]
						}

						const selectOne = (id: string) => stmts.keySelect.get(type, id) as { value: string } | undefined
						// a set or an iterator from untyped code has no length, and is read one by one too
						if (ids.length >= MIN_IDS_FOR_READ_VALUES) {
							const found = readValues(ids, selectOne, some => prepareSelectMany().iterate(type, ...some))
							for (const [id, stored] of found) add(id, stored)
						} else {
							for (const id of ids) {
								const row = selectOne(id)
								if (row) add(id, row.value)
							}
						}

						return out
					},
					set: async data => {
						change(() => {
							// one statement is a transaction of its own, with the same lock and the same wait for it
							const only = needsTransaction ? undefined : onlyRecord(data)
							if (only) applySet(only)
							else applySetTx(data)
						})
					},
					clear: async () => {
						change(() => stmts.clearKeys.run())
					},
					list: async function* <T extends keyof SignalDataTypeMap>(
						type: T
					): AsyncIterable<readonly [string, SignalDataTypeMap[T]]> {
						for (const row of pages<{ id: string; value: string }>(stmts.keyList, type)) {
							let value: any = JSON.parse(row.value, BufferJSON.reviver)
							if (type === 'app-state-sync-key' && value) {
								value = proto.Message.AppStateSyncKeyData.fromObject(value)
							}

							yield [row.id, value as SignalDataTypeMap[T]] as const
						}
					},
					listIds: async function* <T extends keyof SignalDataTypeMap>(type: T): AsyncIterable<string> {
						for (const { id } of pages(stmts.keyListIds, type)) yield id
					}
				})
			},
			saveCreds: async () => {
				change(() => persistCreds(creds))
			},
			close: () => {
				// our own connection is closed by then
				if (!hasFailed || !ownsDb) handle.close()
				isClosed = true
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

// The names differ from the tables of `useSqliteAuthState()`, so both can use one file.
// `source` is the `fingerprintOf` the account that was imported.
const CREATE_STORE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS baileys_accounts (
  account_id TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  source TEXT
);
CREATE TABLE IF NOT EXISTS baileys_account_keys (
  account_id TEXT NOT NULL,
  type TEXT NOT NULL,
  id TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (account_id, type, id)
);
`

/**
 * A checkpoint copies pages of every account and stops all of them meanwhile.
 * A quarter of SQLite's default keeps each stop short.
 */
const STORE_CHECKPOINT_PAGES = 250

const WAL_RETRY_MS = 20
const WAL_MAX_WAIT_MS = 5000

const assertAccountId = (accountId: string): void => {
	if (typeof accountId !== 'string' || accountId === '' || !isStorable(accountId)) {
		throw new Error('The account ID must be a non-empty string of valid Unicode without NUL characters')
	}
}

const decodeValue = <T extends keyof SignalDataTypeMap>(type: T, text: string): SignalDataTypeMap[T] => {
	let value: any = JSON.parse(text, BufferJSON.reviver)
	if (type === 'app-state-sync-key' && value) {
		value = proto.Message.AppStateSyncKeyData.fromObject(value)
	}

	return value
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

/**
 * Files of earlier versions also have an index on the type. SQLite writes to it for every new key, and the primary key finds
 * the keys of a type as well. Removing it changes a few pages, however large the file is. An earlier version that opens
 * the file makes it again.
 */
const dropTypeIndex = (db: SqliteConnection): void => {
	if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'signal_keys_type_idx'").get()) return
	const { timeout } = db.prepare('PRAGMA busy_timeout').get() as { timeout: number }
	try {
		// the wait for another process would block this one, and the next start can do it too
		db.exec('PRAGMA busy_timeout = 0')
		db.exec('DROP INDEX IF EXISTS signal_keys_type_idx')
	} catch {
		// Locked, read-only or no space left: with the index, everything works as before.
	} finally {
		db.exec(`PRAGMA busy_timeout = ${timeout}`)
	}
}

/**
 * Whether a transaction is open. After a failed change, later ones would then look saved without being so. Gives `ours`
 * if it is the one opened here to find out, because SQLite could not undo it.
 */
const isInTransaction = (db: SqliteConnection): boolean | 'ours' => {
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

const prepareStoreStatements = (db: SqliteConnection) => ({
	loadAccount: db.prepare('SELECT value, source FROM baileys_accounts WHERE account_id = ?'),
	saveCreds: db.prepare(
		'INSERT INTO baileys_accounts (account_id, value) VALUES (?, ?) ON CONFLICT(account_id) DO UPDATE SET value = excluded.value'
	),
	importCreds: db.prepare('INSERT INTO baileys_accounts (account_id, value, source) VALUES (?, ?, ?)'),
	deleteCreds: db.prepare('DELETE FROM baileys_accounts WHERE account_id = ?'),
	listAccounts: db.prepare('SELECT account_id FROM baileys_accounts ORDER BY account_id'),
	get: db.prepare('SELECT value FROM baileys_account_keys WHERE account_id = ? AND type = ? AND id = ?'),
	getMany: db.prepare(
		`SELECT id, value FROM baileys_account_keys WHERE account_id = ? AND type = ? AND id IN (${ID_PLACEHOLDERS})`
	),
	set: db.prepare(
		'INSERT INTO baileys_account_keys (account_id, type, id, value) VALUES (?, ?, ?, ?) ON CONFLICT(account_id, type, id) DO UPDATE SET value = excluded.value'
	),
	delete: db.prepare('DELETE FROM baileys_account_keys WHERE account_id = ? AND type = ? AND id = ?'),
	hasKeys: db.prepare('SELECT 1 FROM baileys_account_keys WHERE account_id = ? LIMIT 1'),
	clear: db.prepare('DELETE FROM baileys_account_keys WHERE account_id = ?'),
	list: db.prepare(listPage('id, value', 'baileys_account_keys', 'account_id = ? AND type = ?')),
	listIds: db.prepare(listPage('id', 'baileys_account_keys', 'account_id = ? AND type = ?')),
	listNext: db.prepare(listNext('baileys_account_keys', 'account_id = ? AND type = ?'))
})

type AccountRows = { creds: string; keys: { type: string; id: string; value: string }[] }

/** The drivers disagree about any other path: one opens a file, another a temporary database that is lost on close. */
const assertFilePath = (dbPath: string): void => {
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

const assertImportable = (dbPath: string): void => {
	assertFilePath(dbPath)
	// opening a missing file would create it
	const stats = statSync(dbPath, { throwIfNoEntry: false })
	if (!stats) throw new Error(`There is no file at ${dbPath}`)
	// SQLite names its `-wal` file after the path, so by another name the latest changes could be missing
	if (stats.nlink > 1) {
		throw new Error(
			`${dbPath} has more than one name (hard links), and only the original one leads to the latest changes. Open it once ` +
				'by its original path with `useSqliteAuthState()`, call `close()`, delete the other names and import it. ' +
				"Don't copy the file instead: a copy can miss changes."
		)
	}
}

const decodeCreds = (text: string): AuthenticationCreds => {
	const creds = JSON.parse(text, BufferJSON.reviver)
	if (typeof creds !== 'object' || creds === null) throw new Error('The credentials are damaged')
	return creds
}

const assertReadable = (dbPath: string, type: string, decode: () => unknown): void => {
	try {
		decode()
	} catch {
		// without the cause, as the message of `JSON.parse()` can quote the record
		throw new Error(`${dbPath} has a damaged record (${type}), so it can't be imported`)
	}
}

/** Reads everything from a `useSqliteAuthState()` file. */
const readOneAccount = async (dbPath: string, driver: SqliteAuthStateDriver): Promise<AccountRows> => {
	assertImportable(dbPath)
	const db = await openSqlite(dbPath, driver)
	try {
		// one transaction, so credentials and keys are from the same moment
		db.exec('BEGIN')
		const tables = db
			.prepare("SELECT count(*) AS count FROM sqlite_master WHERE type = 'table' AND name IN ('creds', 'signal_keys')")
			.get() as { count: number }
		const creds =
			tables.count === 2
				? (db.prepare('SELECT value FROM creds WHERE key = ?').get(CREDS_ROW_KEY) as { value: string } | undefined)
				: undefined
		if (!creds) throw new Error(`${dbPath} has no credentials to import`)
		// a driver may cut the ID off there, and then it would be saved under a wrong one
		if (db.prepare('SELECT 1 FROM signal_keys WHERE instr(type, char(0)) OR instr(id, char(0)) LIMIT 1').get()) {
			throw new Error(`${dbPath} has a key with a NUL character in its ID, so it can't be imported`)
		}

		const keys = [
			...db.prepare('SELECT type, id, value FROM signal_keys ORDER BY type, id').iterate()
		] as AccountRows['keys']
		assertReadable(dbPath, 'credentials', () => decodeCreds(creds.value))
		for (const { type, value } of keys) {
			assertReadable(dbPath, type, () => decodeValue(type as keyof SignalDataTypeMap, value))
		}

		return { creds: creds.value, keys }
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

/** The accounts of one SQLite file, see {@link openSqliteAuthStore}. */
export interface SqliteAuthStore {
	/**
	 * Opens an account, or starts a new one that has to be paired.
	 *
	 * Opening it again while it is open, for example to reconnect, gives a state with the same `creds` object. Each
	 * state has its own `close()`, so a late `close()` for the old socket doesn't affect the new one. Stop the old
	 * socket first, as it would go on changing the same credentials.
	 *
	 * @param accountId - your name for the account
	 * @returns the same as {@link useSqliteAuthState}. `close()` closes only this state, not the file. After it, the
	 * state refuses every call.
	 */
	account(accountId: string): ReturnType<typeof useSqliteAuthState>
	/**
	 * Lists the accounts with saved credentials.
	 *
	 * @returns their IDs, sorted
	 */
	listAccounts(): Promise<string[]>
	/**
	 * Deletes the credentials and all keys of an account. States of it that this store has open refuse every call from
	 * then on. Another store or process that has the account open doesn't notice. The account has to be paired again.
	 *
	 * @param accountId - the account to delete
	 * @returns whether there was anything to delete
	 */
	deleteAccount(accountId: string): Promise<boolean>
	/**
	 * Copies an account from its own `useSqliteAuthState()` file into this store, all of it or nothing. Disconnect and
	 * close the account first: a change made during or after the copy is only in the old file. Keep the old file until
	 * the account works from the store, then delete it, and never connect from both. If the account is in the store's own
	 * file, keep that file.
	 *
	 * Nothing else in the process runs during the copy, so import before you open sockets.
	 *
	 * Running it again does nothing once the account was copied. If the old file changed since then, it throws, because
	 * only you know which of the two was used last. If it was the old file, call `deleteAccount()` and import again.
	 * Otherwise go on with the account in the store.
	 *
	 * @param opts - the account's own file, and its ID in the store
	 * @returns whether the account was copied by this call, and how many keys
	 * @throws `Error` if the file has no credentials or a record that can't be decoded, or if the ID is in use already
	 */
	importAccount(opts: {
		/** Path of the account's own file. */
		dbPath: string
		/** The account's ID in the store. */
		accountId: string
	}): Promise<{ migrated: boolean; keys: number }>
	/** Closes the file. All states of its accounts refuse every call from then on. */
	close(): void
}

/** An account that is open, with the `creds` all its states share. */
type OpenAccount = {
	creds: AuthenticationCreds
	states: number
	/** Counts the saved changes. */
	changes: number
	isDeleted: boolean
}

/**
 * Keeps many accounts in one SQLite file, with one connection. Open the file once, and get every account from the
 * returned store. For a file with one account use {@link useSqliteAuthState}.
 *
 * Everything that opens the file has to use the same SQLite driver. Don't move, replace or delete the file while it is
 * open.
 *
 * @param opts - where the file is, and which SQLite driver to use
 * @returns the store
 * @example
 * ```ts
 * const store = await openSqliteAuthStore({ dbPath: './sessions.db' })
 * const { state, saveCreds } = await store.account('alice')
 * const sock = makeWASocket({ auth: state })
 * sock.ev.on('creds.update', saveCreds)
 * ```
 */
export async function openSqliteAuthStore(opts: {
	/** Path of the file, created when missing. `':memory:'` keeps nothing after `close()`, which is handy in tests. */
	dbPath: string
	/** Which SQLite driver to use, chosen as in {@link useSqliteAuthState} by default. */
	driver?: SqliteAuthStateDriver
}): Promise<SqliteAuthStore> {
	const { dbPath, driver } = opts
	if (dbPath !== ':memory:') assertFilePath(dbPath)
	const db = await openSqlite(dbPath, driver)
	try {
		await enableWal(db)
		db.exec('PRAGMA synchronous = NORMAL')
		db.exec(`PRAGMA wal_autocheckpoint = ${STORE_CHECKPOINT_PAGES}`)
		db.exec(CREATE_STORE_SCHEMA_SQL)
		return makeSqliteAuthStore(db, dbPath)
	} catch (err) {
		db.close()
		throw err
	}
}

const makeSqliteAuthStore = (db: SqliteConnection, dbPath: string): SqliteAuthStore => {
	const statements = prepareStoreStatements(db)
	const openAccounts = new Map<string, OpenAccount>()
	let isStoreClosed = false
	let failure: Error | undefined

	const assertStoreOpen = () => {
		if (failure) throw failure
		if (isStoreClosed) throw new Error('This SQLite auth store is closed')
	}

	/** Runs a change. If it fails and can't be undone either, the connection is given up, which undoes it. */
	const change = <T>(run: () => T) => {
		try {
			return run()
		} catch (err) {
			if (isInTransaction(db)) {
				failure = withCause(
					`A change to ${dbPath} failed and could not be undone, so this SQLite auth store can't be used any more. ` +
						'Open a new one with `openSqliteAuthStore()` and get your accounts from it.',
					err
				)
				try {
					db.close()
				} catch {
					// the first error wins
				}
			}

			throw err
		}
	}

	const applySet = ([accountId, writes]: [string, [type: string, id: string, value: string | null][]]) => {
		let rows: string[] | undefined
		for (const [type, id, value] of writes) {
			if (type === 'lid-mapping' && value !== null) {
				rows ??= []
				rows.push(id, value)
				continue
			}

			if (value === null) {
				statements.delete.run(accountId, type, id)
			} else {
				statements.set.run(accountId, type, id, value)
			}
		}

		if (rows?.length) putMappings(db, statements.set, rows, accountId)
	}

	const applySetTx = db.immediateTransaction(applySet)
	const needsTransaction = hasTriggers(db) || keepsPageCache(db)

	const removeAccount = db.immediateTransaction((accountId: string) => {
		statements.deleteCreds.run(accountId)
		statements.clear.run(accountId)
	})

	const loadCreds = (accountId: string): AuthenticationCreds => {
		const row = statements.loadAccount.get(accountId) as { value: string } | undefined
		return row ? decodeCreds(row.value) : initAuthCreds()
	}

	const openState = (accountId: string): Awaited<ReturnType<typeof useSqliteAuthState>> => {
		const account = openAccounts.get(accountId) ?? {
			creds: loadCreds(accountId),
			states: 0,
			changes: 0,
			isDeleted: false
		}
		openAccounts.set(accountId, account)
		account.states++
		const { creds } = account

		// The connection outlives this state. Without this check, a socket that is still finishing work
		// could write into an account that was deleted, or paired again, since.
		let isClosed = false
		const assertOpen = () => {
			assertStoreOpen()
			if (isClosed) throw new Error('This SQLite auth state is closed')
			if (account.isDeleted) throw new Error('This account was deleted from the SQLite auth store')
		}

		/**
		 * Encoding can run code of the app, such as a getter or `toJSON()`. If that closed this state, or saved a change
		 * of the account, what was encoded before is outdated and must not be saved over it.
		 */
		const encode = <R>(run: () => R): R => {
			assertOpen()
			const { changes } = account
			const encoded = run()
			assertOpen()
			if (account.changes !== changes) {
				throw new Error('Not saved, because the account was changed while this change was being encoded')
			}

			return encoded
		}

		const changeAccount = (run: () => void) => {
			change(run)
			account.changes++
		}

		const pages = <Row extends { id: string }>(statement: SqliteStatement, type: string) =>
			readPages<Row>(statement, statements.listNext, [accountId, type], assertOpen)

		const register = (keys: SignalKeyStore) =>
			withMemberInsert(canJoinSaves(keys), async members => {
				assertOpen()
				const known = change(() => insertMembers(db, members, accountId))
				if (known && known.size < members.length) account.changes++
				return known
			})

		return {
			state: {
				creds,
				keys: register({
					get: async (type, ids) => {
						assertOpen()
						const found = readValues(
							// nothing is ever saved under the others
							ids.filter(isStorable),
							id => statements.get.get(accountId, type, id),
							some => statements.getMany.iterate(accountId, type, ...some)
						)
						// unlike an assignment, this also works for the ID `__proto__`
						return Object.fromEntries(found.map(([id, value]) => [id, decodeValue(type, value)]))
					},
					set: async data => {
						// before the transaction, so that a value that can't be encoded never starts one
						const writes = encode(() => {
							const all: [string, string, string | null][] = []
							for (const [type, records] of Object.entries(data)) {
								for (const [id, value] of Object.entries(records ?? {})) {
									if (!isStorable(id))
										throw new Error(`The ID of a ${type} record has a NUL character or broken Unicode`)
									const text =
										type === 'lid-mapping' && typeof value === 'string'
											? JSON.stringify(value)
											: value === null
												? null
												: JSON.stringify(value, BufferJSON.replacer)
									all.push([type, id, text])
								}
							}

							return all
						})
						// one statement is a transaction of its own, with the same lock and the same wait for it
						if (writes.length > 0) {
							changeAccount(() => (needsTransaction || writes.length > 1 ? applySetTx : applySet)([accountId, writes]))
						}
					},
					clear: async () => {
						assertOpen()
						changeAccount(() => statements.clear.run(accountId))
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
				})
			},
			saveCreds: async () => {
				const value = encode(() => JSON.stringify(creds, BufferJSON.replacer))
				changeAccount(() => statements.saveCreds.run(accountId, value))
			},
			close: () => {
				if (isClosed) return
				isClosed = true
				// after a deletion the ID can belong to a new account
				if (--account.states === 0 && !account.isDeleted) openAccounts.delete(accountId)
			}
		}
	}

	return {
		account: async accountId => {
			assertAccountId(accountId)
			assertStoreOpen()
			return openState(accountId)
		},
		listAccounts: async () => {
			assertStoreOpen()
			return [...(statements.listAccounts.iterate() as Iterable<{ account_id: string }>)].map(row => row.account_id)
		},
		deleteAccount: async accountId => {
			assertAccountId(accountId)
			assertStoreOpen()
			const exists = Boolean(statements.loadAccount.get(accountId) ?? statements.hasKeys.get(accountId))
			change(() => removeAccount(accountId))
			const account = openAccounts.get(accountId)
			if (account) {
				account.isDeleted = true
				openAccounts.delete(accountId)
			}

			return exists
		},
		importAccount: async source => {
			const { accountId } = source
			assertAccountId(accountId)
			assertStoreOpen()
			const rows = await readOneAccount(source.dbPath, db.driver)
			assertStoreOpen()
			const fingerprint = fingerprintOf(rows)
			let migrated = false
			const copy = db.immediateTransaction(() => {
				const existing = statements.loadAccount.get(accountId) as { source: string | null } | undefined
				if (existing?.source === fingerprint) return
				if (openAccounts.has(accountId)) {
					throw new Error(`"${accountId}" is open in this store. Import an account before you open it.`)
				}

				if (existing || statements.hasKeys.get(accountId)) {
					throw new Error(
						`"${accountId}" is already in this store, and ${source.dbPath} is not what was copied there. If you want the ` +
							'account from the old file, call `deleteAccount()` and import it again. Otherwise keep using the one in the store.'
					)
				}

				statements.importCreds.run(accountId, rows.creds, fingerprint)
				for (const { type, id, value } of rows.keys) statements.set.run(accountId, type, id, value)
				migrated = true
			})
			// The caller may delete the old file next, so the copy has to be on the disk.
			// fsync on macOS leaves it in the drive's cache; other systems ignore `fullfsync`.
			db.exec('PRAGMA synchronous = FULL')
			db.exec('PRAGMA fullfsync = 1')
			try {
				change(() => copy(undefined))
			} finally {
				if (!failure) {
					db.exec('PRAGMA fullfsync = 0')
					db.exec('PRAGMA synchronous = NORMAL')
				}
			}

			return { migrated, keys: migrated ? rows.keys.length : 0 }
		},
		close: () => {
			if (isStoreClosed) return
			isStoreClosed = true
			if (!failure) db.close()
		}
	}
}
