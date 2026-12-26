// Type-only import so we don't pull better-sqlite3 into the bundle
// unconditionally. The runtime `import('better-sqlite3')` below remains lazy.
import type BetterSqlite3Module from 'better-sqlite3'
import { createHash } from 'crypto'
import { statSync } from 'fs'
import { proto } from 'protococktail'
import type { AuthenticationCreds, AuthenticationState, SignalDataSet, SignalDataTypeMap } from '../Types'
import { initAuthCreds } from './auth-utils'
import { BufferJSON, delay } from './generics'
import { fromStoredBytes, toStoredBytes } from './stored-key-codec'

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

/** One size, so that one prepared statement serves lists of any length. */
const IDS_PER_SELECT = 64

/** Below this, reading the rows one by one is as fast. */
const MIN_IDS_FOR_SELECT_MANY = 16

const ID_PLACEHOLDERS = Array(IDS_PER_SELECT).fill('?').join(', ')

/** SQLite cuts text off at a NUL, or replaces broken Unicode, so two IDs could become the same. */
const isStorable = (id: string) => !id.includes('\0') && !/\p{Surrogate}/u.test(id)

/**
 * Reads the stored values, in the order of `ids`. Many are read with one statement, which finds out whose value a row
 * has from the ID SQLite returns. So if that can't be trusted for one of them, all are read one by one.
 */
const readValues = <Value = string>(
	ids: string[],
	selectOne: (id: string) => unknown,
	selectMany: (ids: string[]) => Iterable<unknown>
): [id: string, value: Value][] => {
	const values: [string, Value][] = []
	if (ids.length < MIN_IDS_FOR_SELECT_MANY || !ids.every(isStorable)) {
		for (const id of ids) {
			const row = selectOne(id) as { value: Value } | undefined
			if (row) values.push([id, row.value])
		}

		return values
	}

	const found = new Map<string, Value>()
	for (let i = 0; i < ids.length; i += IDS_PER_SELECT) {
		const some = ids.slice(i, i + IDS_PER_SELECT)
		// The statement always takes the same number of IDs. One that is there twice gives its row once.
		while (some.length < IDS_PER_SELECT) some.push(some[0]!)
		for (const { id, value } of selectMany(some) as Iterable<{ id: string; value: Value }>) found.set(id, value)
	}

	for (const id of ids) {
		const value = found.get(id)
		if (value !== undefined) values.push([id, value])
	}

	return values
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
		const given = opts.database as { inTransaction?: boolean; isTransaction?: boolean } | undefined
		let hasFailed = false
		let failure: unknown
		const assertUsable = () => {
			if (hasFailed) {
				throw withCause(
					'A change could not be saved, and SQLite could not undo it. Close this auth state and open the file again.',
					failure
				)
			}
		}

		// After a change that can't be undone, its transaction is still open. The next one would become a part of it and
		// look saved, and all of them would be lost when the file is closed.
		const change = (run: () => void) => {
			assertUsable()
			// a transaction that the caller opened is the caller's to end
			const isCallers = given && (given.inTransaction ?? given.isTransaction ?? isInTransaction(handle))
			if (isCallers === 'ours') {
				hasFailed = true
				assertUsable()
			}

			try {
				run()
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

		return {
			state: {
				creds,
				keys: {
					get: async (type, ids) => {
						assertUsable()
						const out: Record<string, SignalDataTypeMap[typeof type]> = {}
						for (const id of ids) {
							const row = stmts.keySelect.get(type, id) as { value: string } | undefined
							if (!row) continue
							let value: any = JSON.parse(row.value, BufferJSON.reviver)
							if (type === 'app-state-sync-key' && value) {
								value = proto.Message.AppStateSyncKeyData.fromObject(value)
							}

							out[id] = value as SignalDataTypeMap[typeof type]
						}

						return out
					},
					set: async data => {
						change(() => applySetTx(data))
					},
					clear: async () => {
						change(() => stmts.clearKeys.run())
					},
					list: async function* <T extends keyof SignalDataTypeMap>(
						type: T
					): AsyncIterable<readonly [string, SignalDataTypeMap[T]]> {
						assertUsable()
						for (const row of stmts.keyList.iterate(type) as Iterable<{ id: string; value: string }>) {
							// a change made since the last row may have failed
							assertUsable()
							let value: any = JSON.parse(row.value, BufferJSON.reviver)
							if (type === 'app-state-sync-key' && value) {
								value = proto.Message.AppStateSyncKeyData.fromObject(value)
							}

							yield [row.id, value as SignalDataTypeMap[T]] as const
						}
					},
					listIds: async function* <T extends keyof SignalDataTypeMap>(type: T): AsyncIterable<string> {
						assertUsable()
						for (const row of stmts.keyListIds.iterate(type) as Iterable<{ id: string }>) {
							assertUsable()
							yield row.id
						}
					}
				}
			},
			saveCreds: async () => {
				change(() => persistCreds(creds))
			},
			close: () => {
				// our own connection is closed by then
				if (!hasFailed || !ownsDb) handle.close()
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
//
// SQLite writes whole pages of 4 KB, and nearly all that a save costs is the number of pages. So the keys are sorted in
// a way that puts what one message changes next to each other: by account, then by contact. `WITHOUT ROWID` makes the
// sorted table the only one. Otherwise each new key changes a page of the table and one of its index.
const CREATE_STORE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS baileys_creds (
  account_id TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  source TEXT
);
CREATE TABLE IF NOT EXISTS baileys_account_numbers (
  number INTEGER PRIMARY KEY,
  account_id TEXT NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS baileys_keys (
  account INTEGER NOT NULL,
  area INTEGER NOT NULL,
  id TEXT NOT NULL,
  type TEXT NOT NULL,
  value NOT NULL,
  PRIMARY KEY (account, area, id, type)
) WITHOUT ROWID;
`

/**
 * Where the keys of a type are. The types that belong to a contact share an area, because their IDs start with the
 * contact. Pairs have their own, as a group brings many at once and they are small. Files of users have these numbers
 * and letters, so they can't change, and a type can't be added without moving the rows it has in `OTHER_AREA`. A new
 * kind of row for the types that are here only needs a new letter: rows with an unknown one are left alone until all
 * keys of the account are deleted.
 */
const PLACES = new Map<string, readonly [area: number, type: string]>([
	['session', [0, 's']],
	['identity-key', [0, 'i']],
	['device-list', [0, 'd']],
	['tctoken', [0, 't']],
	['message-secret', [0, 'm']],
	['lid-mapping', [1, 'l']],
	['sender-key', [2, 'k']],
	['sender-key-memory', [2, 'm']],
	['pre-key', [3, 'p']]
])
const OTHER_AREA = 4

const placeOf = (type: string): readonly [area: number, type: string] => PLACES.get(type) ?? [OTHER_AREA, type]

/** Picks a value for each type in {@link PLACES}, in SQL. */
const caseOfType = (pick: (place: readonly [area: number, type: string]) => string, other: string) =>
	`CASE type ${[...PLACES].map(([type, place]) => `WHEN '${type}' THEN ${pick(place)}`).join(' ')} ELSE ${other} END`

/**
 * The tables of the first revisions with `openSqliteAuthStore()`, and how to copy them. No release had them. The keys
 * stay JSON until they are saved again. Bytes were never valid there, and as text they are refused as before.
 */
const OLD_TABLES = new Map([
	[
		'baileys_accounts',
		'INSERT INTO baileys_creds (account_id, value, source) SELECT account_id, value, source FROM baileys_accounts'
	],
	[
		'baileys_account_keys',
		`INSERT OR IGNORE INTO baileys_account_numbers (account_id) SELECT DISTINCT account_id FROM baileys_account_keys;
		INSERT INTO baileys_keys (account, area, id, type, value)
			SELECT number, ${caseOfType(([area]) => `${area}`, `${OTHER_AREA}`)}, id, ${caseOfType(([, type]) => `'${type}'`, 'type')},
				CAST(value AS TEXT)
			FROM baileys_account_keys JOIN baileys_account_numbers USING (account_id) ORDER BY 1, 2, 3, 4`
	]
])

/**
 * A checkpoint copies pages of every account and stops all of them meanwhile.
 * A quarter of SQLite's default keeps each stop short.
 */
const STORE_CHECKPOINT_PAGES = 250

const LIST_PAGE_SIZE = 256

const LOCK_RETRY_MS = 20
const WAL_MAX_WAIT_MS = 5000
const MOVE_MAX_WAIT_MS = 120_000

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

/** `openSqliteAuthStore()` saves bytes for what a message changes, and JSON for everything else. */
const encodeStored = (type: string, value: unknown): string | Uint8Array =>
	toStoredBytes(type, value) ?? JSON.stringify(value, BufferJSON.replacer)

const decodeStored = <T extends keyof SignalDataTypeMap>(type: T, stored: string | Uint8Array): SignalDataTypeMap[T] =>
	typeof stored === 'string' ? decodeValue(type, stored) : (fromStoredBytes(stored) as SignalDataTypeMap[T])

/** Whether something failed because another connection is writing to the file. */
const isLocked = (err: unknown): boolean => /locked|busy/i.test(errorMessage(err))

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
			if (performance.now() >= deadline || !isLocked(err)) throw err
			await delay(LOCK_RETRY_MS)
		}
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
	loadAccount: db.prepare('SELECT value, source FROM baileys_creds WHERE account_id = ?'),
	saveCreds: db.prepare(
		'INSERT INTO baileys_creds (account_id, value) VALUES (?, ?) ON CONFLICT(account_id) DO UPDATE SET value = excluded.value'
	),
	importCreds: db.prepare('INSERT INTO baileys_creds (account_id, value, source) VALUES (?, ?, ?)'),
	deleteCreds: db.prepare('DELETE FROM baileys_creds WHERE account_id = ?'),
	listAccounts: db.prepare('SELECT account_id FROM baileys_creds ORDER BY account_id'),
	get: db.prepare('SELECT value FROM baileys_keys WHERE account = ? AND area = ? AND type = ? AND id = ?'),
	getMany: db.prepare(
		`SELECT id, value FROM baileys_keys WHERE account = ? AND area = ? AND type = ? AND id IN (${ID_PLACEHOLDERS})`
	),
	set: db.prepare(
		'INSERT INTO baileys_keys (account, area, type, id, value) VALUES (?, ?, ?, ?, ?) ON CONFLICT(account, area, id, type) DO UPDATE SET value = excluded.value'
	),
	delete: db.prepare('DELETE FROM baileys_keys WHERE account = ? AND area = ? AND type = ? AND id = ?'),
	hasKeys: db.prepare('SELECT 1 FROM baileys_keys WHERE account = ? LIMIT 1'),
	clear: db.prepare('DELETE FROM baileys_keys WHERE account = ?'),
	list: db.prepare(
		`SELECT id, value FROM baileys_keys WHERE account = ? AND area = ? AND type = ? AND id >= ? ORDER BY id LIMIT ${LIST_PAGE_SIZE}`
	),
	listIds: db.prepare(
		`SELECT id FROM baileys_keys WHERE account = ? AND area = ? AND type = ? AND id >= ? ORDER BY id LIMIT ${LIST_PAGE_SIZE}`
	)
})

/**
 * The number that stands for an account in the key table, if it has one. It is never deleted, not even with the account:
 * another process can still have that open, and must not write into the one that would get the number next.
 */
const findNumber = (db: SqliteConnection, accountId: string): number | undefined =>
	(
		db.prepare('SELECT number FROM baileys_account_numbers WHERE account_id = ?').get(accountId) as
			| { number: number }
			| undefined
	)?.number

/** Like {@link findNumber}, but gives a new account its number. */
const takeNumber = (db: SqliteConnection, accountId: string): number => {
	db.prepare('INSERT INTO baileys_account_numbers (account_id) VALUES (?) ON CONFLICT(account_id) DO NOTHING').run(
		accountId
	)
	return findNumber(db, accountId)!
}

/** Its message has the ID of an account, which can look like the one of a locked file. */
class AccountInBothError extends Error {}

/**
 * An earlier revision finds none of the accounts in the new tables, so it can have started another login under the same
 * ID. The keys of two logins must not be mixed, not even when one of them has no credentials.
 */
const assertNotInBoth = (db: SqliteConnection, oldTable: string): void => {
	const found = db
		.prepare(
			`SELECT account_id FROM (
				SELECT account_id FROM baileys_creds
				UNION ALL SELECT account_id FROM baileys_account_numbers WHERE EXISTS (SELECT 1 FROM baileys_keys WHERE account = number)
			) AS saved WHERE EXISTS (SELECT 1 FROM ${oldTable} WHERE account_id = saved.account_id) LIMIT 1`
		)
		.get() as { account_id: string } | undefined
	if (found) {
		throw new AccountInBothError(
			`the account "${found.account_id}" was also used with this revision, and two logins can't be put together. To ` +
				'keep the one of this revision, delete the account with the earlier one'
		)
	}
}

/**
 * Creates the tables, and moves what an earlier revision saved into them. All of it happens or nothing. A process that
 * still runs such a revision fails from then on, also when it saves credentials: it would go on with a login whose keys
 * change elsewhere. A view in place of each old table keeps it from creating them again.
 */
const prepareStoreSchema = async (db: SqliteConnection, dbPath: string): Promise<void> => {
	const names = ['baileys_keys', ...OLD_TABLES.keys()].map(name => `'${name}'`).join()
	const select = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${names})`)
	/** The old tables that are left, none for a new file, or `undefined` when the file is ready. */
	const findOld = (): string[] | undefined => {
		const found = ([...select.iterate()] as { name: string }[]).map(({ name }) => name)
		const old = found.filter(name => OLD_TABLES.has(name))
		// the new tables are created together, so one of them stands for all
		return old.length === 0 && found.length > 0 ? undefined : old
	}

	const prepare = db.immediateTransaction(() => {
		// another process may have been faster
		const old = findOld()
		if (!old) return
		db.exec(CREATE_STORE_SCHEMA_SQL)
		for (const name of old) assertNotInBoth(db, name)
		for (const name of old) {
			db.exec(OLD_TABLES.get(name)!)
			db.exec(`DROP TABLE ${name}`)
			db.exec(`CREATE VIEW ${name} AS SELECT 'This was moved to the other baileys_ tables' AS note`)
		}
	})
	const deadline = performance.now() + MOVE_MAX_WAIT_MS
	// finding out doesn't have to wait for other processes
	for (let old = findOld(); old; old = findOld()) {
		try {
			prepare(undefined)
		} catch (err) {
			if (old.length === 0) throw err
			// each try waits for `busy_timeout`, which is too short when another process moves the keys of many accounts
			if (err instanceof AccountInBothError || !isLocked(err) || performance.now() >= deadline) {
				throw withCause(
					`${dbPath} was made by an earlier revision of Baileys. It has to be converted once, and that failed: ` +
						`${errorMessage(err)}. Nothing was changed. The file, the -wal and -shm files next to it and their folder ` +
						'have to be writable, and the disk needs free space for three more copies of the file.',
					err
				)
			}

			await delay(LOCK_RETRY_MS)
		}
	}
}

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

/** What to save for the JSON of a record. A damaged one is kept as it is, so that reading it fails as before. */
const toStored = (type: string, json: string): string | Uint8Array => {
	try {
		// `BufferJSON.reviver` takes most of the time. A session that has something for it to change stays JSON anyway.
		const reviver = type === 'session' ? undefined : BufferJSON.reviver
		return toStoredBytes(type, JSON.parse(json, reviver)) ?? json
	} catch {
		return json
	}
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
	 * Its ID stays in the file.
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
	/** See {@link findNumber}. It is only kept once it is saved. */
	number: number | undefined
	states: number
	/** Counts the saved changes. */
	changes: number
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
		await prepareStoreSchema(db, dbPath)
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
	const change = (run: () => void) => {
		try {
			run()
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

	const applySet = db.immediateTransaction(
		([number, writes]: [number, [type: string, id: string, value: string | Uint8Array | null][]]) => {
			for (const [type, id, value] of writes) {
				const [area, code] = placeOf(type)
				if (value === null) {
					statements.delete.run(number, area, code, id)
				} else {
					statements.set.run(number, area, code, id, value)
				}
			}
		}
	)

	const removeAccount = db.immediateTransaction((accountId: string) => {
		statements.deleteCreds.run(accountId)
		const number = findNumber(db, accountId)
		if (number !== undefined) statements.clear.run(number)
	})

	const hasKeys = (accountId: string): boolean => {
		const number = findNumber(db, accountId)
		return number !== undefined && Boolean(statements.hasKeys.get(number))
	}

	const loadCreds = (accountId: string): AuthenticationCreds => {
		const row = statements.loadAccount.get(accountId) as { value: string } | undefined
		return row ? decodeCreds(row.value) : initAuthCreds()
	}

	const changeAccount = (account: OpenAccount, run: () => void) => {
		change(run)
		account.changes++
	}

	/** Without a number nothing was saved yet. Another process can do that at any time, so it is looked for again. */
	const numberOf = (account: OpenAccount, accountId: string) => (account.number ??= findNumber(db, accountId))

	const openState = (accountId: string): Awaited<ReturnType<typeof useSqliteAuthState>> => {
		const account = openAccounts.get(accountId) ?? {
			creds: loadCreds(accountId),
			number: findNumber(db, accountId),
			states: 0,
			changes: 0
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
			// it stays in the map while one of its states is open
			if (openAccounts.get(accountId) !== account)
				throw new Error('This account was deleted from the SQLite auth store')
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

		/** Reads page by page, because better-sqlite3 refuses changes by any account while a query is still open. */
		function* pages<Row extends { id: string }>(statement: SqliteStatement, type: string): Generator<Row> {
			assertOpen()
			const number = numberOf(account, accountId)
			if (number === undefined) return
			const place = placeOf(type)
			let last: string | undefined
			while (true) {
				assertOpen()
				const rows = [...statement.iterate(number, ...place, last ?? '')] as Row[]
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
						const number = numberOf(account, accountId)
						if (number === undefined) return {}
						const place = placeOf(type)
						const found = readValues<string | Uint8Array>(
							// nothing is ever saved under the others
							ids.filter(isStorable),
							id => statements.get.get(number, ...place, id),
							some => statements.getMany.iterate(number, ...place, ...some)
						)
						// unlike an assignment, this also works for the ID `__proto__`
						return Object.fromEntries(found.map(([id, value]) => [id, decodeStored(type, value)]))
					},
					set: async data => {
						// before the transaction, so that a value that can't be encoded never starts one
						const writes = encode(() => {
							const all: [string, string, string | Uint8Array | null][] = []
							for (const [type, records] of Object.entries(data)) {
								for (const [id, value] of Object.entries(records ?? {})) {
									if (!isStorable(id))
										throw new Error(`The ID of a ${type} record has a NUL character or broken Unicode`)
									all.push([type, id, value === null ? null : encodeStored(type, value)])
								}
							}

							return all
						})
						if (writes.length === 0) return
						changeAccount(account, () => {
							// in a transaction of its own, so that an undone change can't leave a number that nobody has
							account.number ??= takeNumber(db, accountId)
							applySet([account.number, writes])
						})
					},
					clear: async () => {
						assertOpen()
						changeAccount(account, () => {
							const number = numberOf(account, accountId)
							if (number !== undefined) statements.clear.run(number)
						})
					},
					list: async function* <T extends keyof SignalDataTypeMap>(
						type: T
					): AsyncIterable<readonly [string, SignalDataTypeMap[T]]> {
						for (const row of pages<{ id: string; value: string | Uint8Array }>(statements.list, type)) {
							yield [row.id, decodeStored(type, row.value)] as const
						}
					},
					listIds: async function* <T extends keyof SignalDataTypeMap>(type: T): AsyncIterable<string> {
						for (const { id } of pages(statements.listIds, type)) yield id
					}
				}
			},
			saveCreds: async () => {
				const value = encode(() => JSON.stringify(creds, BufferJSON.replacer))
				changeAccount(account, () => statements.saveCreds.run(accountId, value))
			},
			close: () => {
				if (isClosed) return
				isClosed = true
				// after a deletion the ID can belong to a new account
				if (--account.states === 0 && openAccounts.get(accountId) === account) openAccounts.delete(accountId)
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
			const exists = Boolean(statements.loadAccount.get(accountId)) || hasKeys(accountId)
			change(() => removeAccount(accountId))
			openAccounts.delete(accountId)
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

				if (existing || hasKeys(accountId)) {
					throw new Error(
						`"${accountId}" is already in this store, and ${source.dbPath} is not what was copied there. If you want the ` +
							'account from the old file, call `deleteAccount()` and import it again. Otherwise keep using the one in the store.'
					)
				}

				statements.importCreds.run(accountId, rows.creds, fingerprint)
				// not kept, as it goes when this transaction is undone
				const number = takeNumber(db, accountId)
				for (const { type, id, value } of rows.keys)
					statements.set.run(number, ...placeOf(type), id, toStored(type, value))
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
