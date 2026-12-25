// Type-only import so we don't pull better-sqlite3 into the bundle
// unconditionally. The runtime `import('better-sqlite3')` below remains lazy.
import type BetterSqlite3Module from 'better-sqlite3'
import { createHash } from 'crypto'
import { existsSync, realpathSync, statSync } from 'fs'
import { resolve } from 'path'
import { proto } from 'protococktail'
import type { AuthenticationCreds, AuthenticationState, SignalDataTypeMap } from '../Types'
import { runOutsideContext } from './async-context'
import { initAuthCreds } from './auth-utils'
import { BufferJSON, delay } from './generics'
import { makeMutex } from './make-mutex'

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
	all?(...params: unknown[]): unknown[]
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
	all(...params: unknown[]): unknown[]
	run(...params: unknown[]): unknown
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
	/** Set when a failed call could not be rolled back, so its transaction is still open. */
	stuck?: { cause: unknown }
	close(): void
}

const isBetterSqliteDatabase = (db: SqliteDatabaseHandle): db is BetterSqliteDatabase =>
	typeof (db as BetterSqliteDatabase).pragma === 'function' &&
	typeof (db as BetterSqliteDatabase).transaction === 'function'

// Bun handles carry `inTransaction`; `node:sqlite` handles do not.
const isBunSqliteDatabase = (db: SqliteDatabaseHandle): db is BunSqliteDatabase =>
	typeof (db as BunSqliteDatabase).inTransaction === 'boolean'

const wrapBetterSqlite = (db: BetterSqliteDatabase): SqliteConnection => {
	const connection: SqliteConnection = {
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
			return arg => {
				const isNested = db.inTransaction
				try {
					tx.immediate(arg)
				} catch (cause) {
					if (!isNested && db.inTransaction) connection.stuck = { cause }
					throw cause
				}
			}
		},
		inTransaction: () => db.inTransaction,
		close: () => {
			db.close()
		}
	}
	return connection
}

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
): SqliteConnection => {
	const connection: SqliteConnection = {
		driver,
		exec: sql => {
			db.exec(sql)
		},
		prepare: sql => {
			const stmt = db.prepare(sql)
			return {
				get: (...params) => stmt.get(...params),
				run: (...params) => stmt.run(...params),
				// a handle typed by an application may lack `all`
				all: (...params) => (stmt.all ? stmt.all(...params) : [...{ [Symbol.iterator]: () => stmt.iterate(...params) }])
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
				} catch (cause) {
					// SQLite may already have rolled back
					if (connection.inTransaction()) connection.stuck = { cause }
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

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err))

const withCause = (message: string, cause: unknown): Error => Object.assign(new Error(message), { cause })

/**
 * Short synchronous SQLite busy timeout so a locked file never stalls the event
 * loop for seconds; retries happen asynchronously up to {@link BUSY_MAX_WAIT_MS}.
 */
const SYNC_BUSY_TIMEOUT_MS = 5
/** Total wall time we keep retrying asynchronously on SQLITE_BUSY (matches SQLite's previous 5s wait). */
const BUSY_MAX_WAIT_MS = 5_000
const BUSY_INITIAL_DELAY_MS = 5
const BUSY_MAX_DELAY_MS = 25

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
		return num !== SQLITE_BUSY_SNAPSHOT_CODE && [SQLITE_BUSY_CODE, SQLITE_LOCKED_CODE].includes(num & 0xff)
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
	let waitMs = BUSY_INITIAL_DELAY_MS
	while (true) {
		const remaining = deadline - performance.now()
		if (remaining <= 0) throw lastErr
		await delay(Math.min(waitMs, remaining))
		assertStillOpen?.()
		try {
			return fn()
		} catch (err) {
			if (!isSqliteBusyError(err)) throw err
			lastErr = err
			waitMs = Math.min(waitMs + 5, BUSY_MAX_DELAY_MS)
		}
	}
}

/**
 * Runs `fn` synchronously on the uncontended fast path; if SQLite reports
 * `SQLITE_BUSY` and `maxWaitMs > 0`, yields to the event loop and retries up to `maxWaitMs`.
 */
const runWithBusyRetry = <T>(fn: () => T, maxWaitMs: number, assertStillOpen?: () => void): T | Promise<T> => {
	try {
		return fn()
	} catch (err) {
		if (maxWaitMs <= 0 || !isSqliteBusyError(err)) throw err
		return retryBusyAsync(fn, err, maxWaitMs, assertStillOpen)
	}
}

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
		// Keep SQLite's synchronous busy wait tiny so a locked database yields
		// to the event loop instead of freezing it; async retries cover the rest.
		try {
			setBusyTimeout(db, SYNC_BUSY_TIMEOUT_MS)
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

		return wrapBetterSqlite(new Database(dbPath, { timeout: SYNC_BUSY_TIMEOUT_MS }))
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
		return wrapBetterSqlite(new Database(dbPath, { timeout: SYNC_BUSY_TIMEOUT_MS }))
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

// Per-account schema. `PRIMARY KEY (type, id)` already indexes `type` as its
// leading column, so the extra index older versions add only makes writes slower.
// Not WITHOUT ROWID: rows of 1 KB and more make its B-tree deep, which doubled
// the time to read one session.
const CREATE_SINGLE_SCHEMA_SQL = `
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

// Multi-account shared schema. Kept in separate tables so existing single-account
// databases never collide or require destructive in-place ALTERs, and every
// query scopes strictly by `account_id`.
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
  value BLOB NOT NULL,
  PRIMARY KEY (account_id, type, id)
);
`

// ---------------------------------------------------------------------------
// Compact binary row codec, written to shared databases only
// ---------------------------------------------------------------------------
// Per-account files hold BufferJSON TEXT rows, which every version reads; they
// are decoded with `fastBufferReviver`. Shared rows use BLOB with a 1-byte tag
// whenever a fast binary or plain-JSON representation applies, avoiding
// BufferJSON's per-property JS callbacks and base64 expansion on hot records.

const TAG_BYTES = 0x01
const TAG_KEY_PAIR = 0x02
const TAG_MESSAGE_SECRET = 0x03
const TAG_TCTOKEN = 0x04
const TAG_PLAIN_JSON = 0x05

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
	const protoObj = Object.getPrototypeOf(value)
	return protoObj === Object.prototype || protoObj === null
}

const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)

/**
 * Semantically equivalent to `BufferJSON.reviver`, but avoids allocating
 * `Object.keys(value)` on every non-indexed object in the JSON tree.
 */
const fastBufferReviver = (_: string, value: unknown): unknown => {
	if (typeof value !== 'object' || value === null) return value

	const rec = value as Record<string, unknown>
	if (rec.type === 'Buffer' && typeof rec.data === 'string') {
		return Buffer.from(rec.data, 'base64')
	}

	if (!Array.isArray(value) && typeof rec['0'] === 'number') {
		const keys = Object.keys(rec)
		if (
			keys.length > 0 &&
			keys.every((k, i) => {
				if (k !== String(i)) return false
				const v = rec[k]
				return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 255
			})
		) {
			return Buffer.from(keys.map(k => rec[k] as number))
		}
	}

	return value
}

/**
 * Returns true if `value` contains any `Uint8Array`/typed array, BufferJSON
 * sentinel (`{ type: 'Buffer' }`), numeric-keyed byte map, non-plain class
 * instance (e.g. protobuf `Long`), or exceeds max recursion depth (guards
 * against circular references so `JSON.stringify` throws cleanly).
 */
const needsBufferJson = (value: unknown, depth = 0): boolean => {
	if (depth > 16) return true
	if (value === null || typeof value !== 'object') return false
	if (ArrayBuffer.isView(value)) return true
	if (Array.isArray(value)) {
		for (let i = 0; i < value.length; i++) {
			if (needsBufferJson(value[i], depth + 1)) return true
		}

		return false
	}

	if (!isPlainObject(value)) return true
	if (value.type === 'Buffer' || typeof value['0'] === 'number') return true
	for (const k in value) {
		if (needsBufferJson(value[k], depth + 1)) return true
	}

	return false
}

const encodeRawBytes = (bytes: Uint8Array): Buffer => {
	const out = Buffer.allocUnsafe(1 + bytes.byteLength)
	out[0] = TAG_BYTES
	out.set(bytes, 1)
	return out
}

const encodeKeyPair = (pub: Uint8Array, priv: Uint8Array): Buffer => {
	const out = Buffer.allocUnsafe(5 + pub.byteLength + priv.byteLength)
	out[0] = TAG_KEY_PAIR
	out.writeUInt32LE(pub.byteLength, 1)
	out.set(pub, 5)
	out.set(priv, 5 + pub.byteLength)
	return out
}

const encodeMessageSecret = (secret: Uint8Array, timestampS?: number, expiresAtS?: number): Buffer => {
	const hasTs = timestampS !== undefined
	const hasExp = expiresAtS !== undefined
	const flags = (hasTs ? 1 : 0) | (hasExp ? 2 : 0)
	const headerLen = 2 + (hasTs ? 8 : 0) + (hasExp ? 8 : 0)
	const out = Buffer.allocUnsafe(headerLen + secret.byteLength)
	out[0] = TAG_MESSAGE_SECRET
	out[1] = flags
	let off = 2
	if (hasTs) {
		out.writeDoubleLE(timestampS, off)
		off += 8
	}

	if (hasExp) {
		out.writeDoubleLE(expiresAtS, off)
		off += 8
	}

	out.set(secret, off)
	return out
}

const encodeTcToken = (token: Uint8Array, timestamp?: string, senderTimestamp?: number): Buffer => {
	const hasSenderTs = senderTimestamp !== undefined
	const hasTs = timestamp !== undefined
	const flags = (hasSenderTs ? 1 : 0) | (hasTs ? 2 : 0)
	const tsLen = hasTs ? Buffer.byteLength(timestamp, 'utf8') : 0
	const out = Buffer.allocUnsafe(6 + token.byteLength + (hasSenderTs ? 8 : 0) + tsLen)
	out[0] = TAG_TCTOKEN
	out[1] = flags
	out.writeUInt32LE(token.byteLength, 2)
	let off = 6
	out.set(token, off)
	off += token.byteLength
	if (hasSenderTs) {
		out.writeDoubleLE(senderTimestamp, off)
		off += 8
	}

	if (hasTs) {
		out.write(timestamp, off, tsLen, 'utf8')
	}

	return out
}

const encodeTaggedUtf8 = (tag: number, str: string): Buffer => {
	const len = Buffer.byteLength(str, 'utf8')
	const out = Buffer.allocUnsafe(1 + len)
	out[0] = tag
	out.write(str, 1, len, 'utf8')
	return out
}

type EncodedRowValue = Buffer | string

const tryEncodePreKey = (value: Record<string, unknown>): Buffer | undefined => {
	const pub = value.public
	const priv = value.private
	if (!(pub instanceof Uint8Array) || !(priv instanceof Uint8Array)) return undefined
	let keyCount = 0
	for (const k in value) {
		if (k !== 'public' && k !== 'private') return undefined
		keyCount++
	}

	return keyCount === 2 ? encodeKeyPair(pub, priv) : undefined
}

const tryEncodeMessageSecret = (value: Record<string, unknown>): Buffer | undefined => {
	const secret = value.secret
	if (!(secret instanceof Uint8Array)) return undefined
	let ts: number | undefined
	let exp: number | undefined
	for (const k in value) {
		const v = value[k]
		if (k === 'secret' || v === undefined) continue
		if (k === 'timestampS' && isFiniteNumber(v)) {
			ts = v
			continue
		}

		if (k === 'expiresAtS' && isFiniteNumber(v)) {
			exp = v
			continue
		}

		return undefined
	}

	return encodeMessageSecret(secret, ts, exp)
}

const tryEncodeTcToken = (value: Record<string, unknown>): Buffer | undefined => {
	const token = value.token
	if (!(token instanceof Uint8Array)) return undefined
	let ts: string | undefined
	let senderTs: number | undefined
	for (const k in value) {
		const v = value[k]
		if (k === 'token' || v === undefined) continue
		if (k === 'timestamp' && typeof v === 'string' && /^\d+$/.test(v)) {
			ts = v
			continue
		}

		if (k === 'senderTimestamp' && isFiniteNumber(v)) {
			senderTs = v
			continue
		}

		return undefined
	}

	return encodeTcToken(token, ts, senderTs)
}

/**
 * Encodes a Signal key store record for SQLite storage.
 * Hot binary types (`session`, `identity-key`, `sender-key`, `pre-key`,
 * `message-secret`, `tctoken`) and values without buffers (`lid-mapping`,
 * legacy 6.x sessions, `device-list`, `sender-key-memory`) avoid
 * `BufferJSON` callbacks and base64 overhead. Anything else falls back to
 * standard `BufferJSON` TEXT so arbitrary fields and protobuf types round-trip
 * losslessly.
 */
const encodeKeyValue = (type: keyof SignalDataTypeMap, value: unknown): EncodedRowValue => {
	if (value instanceof Uint8Array) {
		return encodeRawBytes(value)
	}

	if (isPlainObject(value)) {
		const encoded =
			type === 'pre-key'
				? tryEncodePreKey(value)
				: type === 'message-secret'
					? tryEncodeMessageSecret(value)
					: type === 'tctoken'
						? tryEncodeTcToken(value)
						: undefined
		if (encoded) return encoded
	}

	if (!needsBufferJson(value)) {
		return encodeTaggedUtf8(TAG_PLAIN_JSON, JSON.stringify(value))
	}

	return JSON.stringify(value, BufferJSON.replacer)
}

const decodeKeyValue = <T extends keyof SignalDataTypeMap>(type: T, raw: unknown): SignalDataTypeMap[T] => {
	let value: unknown
	if (typeof raw === 'string') {
		value = JSON.parse(raw, fastBufferReviver)
	} else if (raw instanceof Uint8Array) {
		const len = raw.byteLength
		const tag = raw[0]
		switch (tag) {
			case TAG_BYTES:
				// SQLite drivers allocate a fresh buffer per row, so a Buffer view
				// over the payload slice avoids an extra allocation + memcpy.
				value = Buffer.from(raw.buffer, raw.byteOffset + 1, len - 1)
				break
			case TAG_KEY_PAIR: {
				if (len < 5) throw new Error('Corrupt SQLite key-pair record')
				const pubLen = (raw[1]! | (raw[2]! << 8) | (raw[3]! << 16) | (raw[4]! << 24)) >>> 0
				if (5 + pubLen > len) throw new Error('Corrupt SQLite key-pair length')
				value = {
					public: Buffer.from(raw.buffer, raw.byteOffset + 5, pubLen),
					private: Buffer.from(raw.buffer, raw.byteOffset + 5 + pubLen, len - 5 - pubLen)
				}
				break
			}

			case TAG_MESSAGE_SECRET: {
				if (len < 2) throw new Error('Corrupt SQLite message-secret record')
				const flags = raw[1]!
				const needed = 2 + (flags & 1 ? 8 : 0) + (flags & 2 ? 8 : 0)
				if (len < needed) throw new Error('Corrupt SQLite message-secret header')
				const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw.buffer, raw.byteOffset, len)
				let off = 2
				const out: { secret: Buffer; timestampS?: number; expiresAtS?: number } = {
					secret: Buffer.alloc(0)
				}
				if (flags & 1) {
					out.timestampS = buf.readDoubleLE(off)
					off += 8
				}

				if (flags & 2) {
					out.expiresAtS = buf.readDoubleLE(off)
					off += 8
				}

				out.secret = Buffer.from(raw.buffer, raw.byteOffset + off, len - off)
				value = out
				break
			}

			case TAG_TCTOKEN: {
				if (len < 6) throw new Error('Corrupt SQLite tctoken record')
				const flags = raw[1]!
				const tokenLen = (raw[2]! | (raw[3]! << 8) | (raw[4]! << 16) | (raw[5]! << 24)) >>> 0
				let off = 6
				if (off + tokenLen + (flags & 1 ? 8 : 0) > len) {
					throw new Error('Corrupt SQLite tctoken length')
				}

				const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw.buffer, raw.byteOffset, len)
				const out: { token: Buffer; timestamp?: string; senderTimestamp?: number } = {
					token: Buffer.from(raw.buffer, raw.byteOffset + off, tokenLen)
				}
				off += tokenLen
				if (flags & 1) {
					out.senderTimestamp = buf.readDoubleLE(off)
					off += 8
				}

				if (flags & 2) {
					out.timestamp = buf.toString('utf8', off)
				}

				value = out
				break
			}

			case TAG_PLAIN_JSON:
				value = JSON.parse(Buffer.from(raw.buffer, raw.byteOffset + 1, len - 1).toString('utf8'))
				break
			default:
				throw new Error(`Unknown SQLite auth value tag: ${String(tag)}`)
		}
	} else {
		throw new Error(`Unexpected SQLite auth value type: ${typeof raw}`)
	}

	if (type === 'app-state-sync-key' && value) {
		value = proto.Message.AppStateSyncKeyData.fromObject(value as { [k: string]: unknown })
	}

	return value as SignalDataTypeMap[T]
}

// ---------------------------------------------------------------------------
// Connection settings and prepared statements
// ---------------------------------------------------------------------------

type Synchronous = 'normal' | 'full'

/**
 * Switches a file to WAL. While another process does the same to a new file,
 * SQLite reports it as locked at once, without waiting for `busy_timeout`.
 */
const enableWal = async (db: SqliteConnection, busyWaitMs = BUSY_MAX_WAIT_MS): Promise<void> => {
	await runWithBusyRetry(() => db.exec('PRAGMA journal_mode = WAL'), busyWaitMs)
}

const applyDurability = async (db: SqliteConnection, synchronous: Synchronous, busyWaitMs: number): Promise<void> => {
	// WAL mode allows concurrent reads alongside a single writer; matches
	// what SQLite recommends for read-heavy workloads with sporadic writes.
	await runWithBusyRetry(() => db.exec('PRAGMA journal_mode = WAL'), busyWaitMs)
	await runWithBusyRetry(
		() => db.exec(`PRAGMA synchronous = ${synchronous === 'full' ? 'FULL' : 'NORMAL'}`),
		busyWaitMs
	)
	// fsync on macOS leaves the data in the drive's cache; other systems ignore this
	if (synchronous === 'full') await runWithBusyRetry(() => db.exec('PRAGMA fullfsync = 1'), busyWaitMs)
}

/**
 * A checkpoint of a shared database copies pages of every account and stops all
 * of them while it runs. A quarter of SQLite's default of 1000 pages keeps each
 * stop short. A per-account file keeps the default.
 */
const SHARED_CHECKPOINT_PAGES = 250

const LIST_PAGE_SIZE = 256
const READ_BATCH_SIZE = 64
/** Below this many IDs, single reads are as fast as a batch. */
const MIN_READ_BATCH = 8

type KeyWrite = { type: string; id: string; value: EncodedRowValue | null }

/**
 * Prepares the statements of one connection. In a shared database each of them
 * takes the account ID as its first parameter.
 */
const prepareStatements = (db: SqliteConnection, shared: boolean) => {
	const table = shared ? 'account_signal_keys' : 'signal_keys'
	const [credsTable, credsKey] = shared ? ['account_creds', 'account_id'] : ['creds', 'key']
	const keyColumns = shared ? 'account_id, type, id' : 'type, id'
	const ofType = shared ? 'account_id = ? AND type = ?' : 'type = ?'
	// node:sqlite cuts text off at a NUL character. To go on after such an ID, listing keeps the position as bytes.
	const idColumns = 'id, CAST(id AS BLOB) AS position'
	const isAfter = 'id > CAST(? AS TEXT)'
	const page = `ORDER BY id LIMIT ${LIST_PAGE_SIZE}`

	const upsert = db.prepare(
		`INSERT INTO ${table} (${keyColumns}, value) VALUES (${shared ? '?, ' : ''}?, ?, ?) ` +
			`ON CONFLICT(${keyColumns}) DO UPDATE SET value = excluded.value`
	)
	const remove = db.prepare(`DELETE FROM ${table} WHERE ${ofType} AND id = ?`)

	return {
		loadCreds: db.prepare(`SELECT value FROM ${credsTable} WHERE ${credsKey} = ?`),
		saveCreds: db.prepare(
			`INSERT INTO ${credsTable} (${credsKey}, value) VALUES (?, ?) ` +
				`ON CONFLICT(${credsKey}) DO UPDATE SET value = excluded.value`
		),
		get: db.prepare(`SELECT value FROM ${table} WHERE ${ofType} AND id = ?`),
		getBatch: db.prepare(
			`SELECT id, value FROM ${table} WHERE ${ofType} AND id IN (${Array(READ_BATCH_SIZE).fill('?').join(',')})`
		),
		list: db.prepare(`SELECT value, ${idColumns} FROM ${table} WHERE ${ofType} ${page}`),
		listAfter: db.prepare(`SELECT value, ${idColumns} FROM ${table} WHERE ${ofType} AND ${isAfter} ${page}`),
		listIds: db.prepare(`SELECT ${idColumns} FROM ${table} WHERE ${ofType} ${page}`),
		listIdsAfter: db.prepare(`SELECT ${idColumns} FROM ${table} WHERE ${ofType} AND ${isAfter} ${page}`),
		clear: db.prepare(`DELETE FROM ${table}${shared ? ' WHERE account_id = ?' : ''}`),
		/** Applies one `keys.set` call: all of it or none of it. */
		write: db.immediateTransaction(({ owner, writes }: { owner: string[]; writes: KeyWrite[] }) => {
			for (const { type, id, value } of writes) {
				if (value === null) {
					remove.run(...owner, type, id)
				} else {
					upsert.run(...owner, type, id, value)
				}
			}
		})
	}
}

/** The keys a write sets, or all keys of the account when it deletes them. */
type KeyChange = KeyWrite[] | 'clear'

interface ConnectionRuntime {
	/** Which file it is, the same for every connection to it. A database in memory is only equal to itself. */
	readonly file: string | object
	readonly db: SqliteConnection
	readonly stmts: ReturnType<typeof prepareStatements>
	/**
	 * How long to retry in the background while the file is locked. 0 for a handle of the application: its writes run at
	 * once with its own timeout, as they may belong to a transaction that is open on it.
	 */
	readonly busyWaitMs: number
}

/** A write that found the file locked, or came after one that did. */
interface WaitingWrite {
	/** The account state it belongs to, which has to save it before it closes. */
	owner: object
	account: string | undefined
	runtime: ConnectionRuntime
	run: () => void
	/** What it does to the keys, as those who read them wait for it; undefined if it leaves them alone. */
	change: KeyChange | undefined
	/** When it fails if the file is still locked. */
	deadline: number
	resolve: () => void
	reject: (error: unknown) => void
	/** What the caller got. */
	saved: Promise<void>
}

/** How long writes that waited for the lock may run before the event loop gets a turn. */
const WRITE_SLICE_MS = 5

/**
 * The writes that wait for each file, in the order they were made. All connections that this module has to a file
 * share one list, or an old value could be saved over a newer one. A file has a list for as long as `saveWaiting` runs.
 */
const WAITING_WRITES = new Map<ConnectionRuntime['file'], WaitingWrite[]>()

/**
 * Saves the first `count` waiting writes before it returns, and blocks until `deadline` for the lock. If a connection
 * can't write until then, its writes fail, or only those of `owner` if there is one, and the others go on waiting.
 */
const saveWaitingNow = (waiting: WaitingWrite[], count: number, deadline: number, owner?: object) => {
	const later = waiting.slice(count)
	const kept: WaitingWrite[] = []
	const locked = new Map<ConnectionRuntime, unknown>()
	/** The accounts with writes that go on waiting, so a newer one can't be saved before them. */
	const blocked = new Map<string | undefined, unknown>()
	for (const write of waiting.slice(0, count)) {
		const { runtime, account } = write
		const setTimeoutTo = (ms: number) => runtime.db.stuck ?? setBusyTimeout(runtime.db, ms)
		if (!locked.has(runtime) && !blocked.has(account)) {
			try {
				setTimeoutTo(Math.max(0, Math.ceil(deadline - performance.now())))
				write.run()
				write.resolve()
				continue
			} catch (cause) {
				if (!isSqliteBusyError(cause)) {
					write.reject(cause)
					continue
				}

				locked.set(runtime, cause)
			} finally {
				setTimeoutTo(SYNC_BUSY_TIMEOUT_MS)
			}
		}

		const cause = locked.get(runtime) ?? blocked.get(account)
		if (!owner || write.owner === owner) {
			write.reject(cause)
		} else {
			kept.push(write)
			blocked.set(account, cause)
		}
	}

	waiting.length = 0
	for (const write of kept.concat(later)) waiting.push(write)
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

/**
 * The file is locked for a whole connection, so its writes whose time is up needn't try. Those of other connections do,
 * as the reason can be this connection alone.
 */
const rejectOverdue = (waiting: WaitingWrite[], runtime: ConnectionRuntime, now: number, cause: unknown) => {
	let kept = 0
	for (const write of waiting) {
		if (write.runtime === runtime && write.deadline <= now) write.reject(cause)
		else waiting[kept++] = write
	}

	waiting.length = kept
}

const saveWaiting = async (file: ConnectionRuntime['file'], waiting: WaitingWrite[]) => {
	let waitMs = BUSY_INITIAL_DELAY_MS
	if (!WAITING_WRITES.size) process.on('exit', saveAllBeforeExit)
	WAITING_WRITES.set(file, waiting)
	await delay(waitMs)
	let sliceStart = performance.now()
	while (waiting.length) {
		const { runtime, run, deadline, resolve, reject } = waiting[0]!
		try {
			run()
			waiting.shift()
			resolve()
		} catch (cause) {
			if (isSqliteBusyError(cause)) {
				const now = performance.now()
				if (deadline > now) {
					await delay(Math.min(waitMs, deadline - now))
					waitMs = Math.min(waitMs + 5, BUSY_MAX_DELAY_MS)
					sliceStart = performance.now()
					continue
				}

				rejectOverdue(waiting, runtime, now, cause)
			} else {
				waiting.shift()
				reject(cause)
			}
		}

		waitMs = BUSY_INITIAL_DELAY_MS
		if (performance.now() - sliceStart < WRITE_SLICE_MS) continue
		await new Promise(resolve => setImmediate(resolve))
		sliceStart = performance.now()
	}

	WAITING_WRITES.delete(file)
	if (!WAITING_WRITES.size) process.off('exit', saveAllBeforeExit)
}

/**
 * Runs a write before it returns. If the file is locked, or earlier writes still wait for it, the write waits its
 * turn without blocking the event loop, for up to {@link BUSY_MAX_WAIT_MS}. On a handle of the application it never
 * waits, and fails if the handle's own timeout is over.
 */
const runWrite = (
	write: Pick<WaitingWrite, 'owner' | 'account' | 'runtime' | 'run' | 'change'>
): void | Promise<void> => {
	const { file, busyWaitMs } = write.runtime
	const waiting = WAITING_WRITES.get(file) ?? []
	if (!waiting.length || !busyWaitMs) {
		try {
			write.run()
			return
		} catch (err) {
			if (!busyWaitMs || !isSqliteBusyError(err)) throw err
		}
	}

	let resolve!: () => void
	let reject!: (error: unknown) => void
	const saved = new Promise<void>((res, rej) => {
		resolve = res
		reject = rej
	})
	waiting.push({ ...write, deadline: performance.now() + BUSY_MAX_WAIT_MS, resolve, reject, saved })
	// a loop that has just saved the last one, but has not ended yet, sees this one
	if (!WAITING_WRITES.has(file)) void runOutsideContext(saveWaiting, file, waiting)
	return saved
}

/**
 * Settles once the writes that wait for a file now are saved or failed, or only those that `concerns` picks. Whoever
 * made a write hears about its failure. Undefined if there are none, so that nobody waits without a reason.
 */
const waitForWrites = (
	file: ConnectionRuntime['file'],
	concerns: (write: WaitingWrite) => boolean = () => true
): Promise<unknown> | undefined => {
	const writes = WAITING_WRITES.get(file)?.filter(concerns)
	return writes?.length ? Promise.allSettled(writes.map(({ saved }) => saved)) : undefined
}

/** Saves what `owner` has waiting, and what came before it, before it returns. */
const saveWaitingOf = ({ file }: ConnectionRuntime, owner: object) => {
	const waiting = WAITING_WRITES.get(file) ?? []
	const count = waiting.map(write => write.owner).lastIndexOf(owner) + 1
	saveWaitingNow(waiting, count, performance.now() + BUSY_MAX_WAIT_MS, owner)
}

const setUpConnection = async (
	db: SqliteConnection,
	shared: boolean,
	synchronous: Synchronous,
	busyWaitMs: number
): Promise<ConnectionRuntime> => {
	await applyDurability(db, synchronous, busyWaitMs)
	await runWithBusyRetry(() => db.exec(shared ? CREATE_SHARED_SCHEMA_SQL : CREATE_SINGLE_SCHEMA_SQL), busyWaitMs)
	// preparing reads the schema, which fails while another process recovers or closes the file
	const stmts = await runWithBusyRetry(() => prepareStatements(db, shared), busyWaitMs)
	return { file: fileIdOf(db) ?? {}, db, stmts, busyWaitMs }
}

// ---------------------------------------------------------------------------
// One connection per shared database, counted by the accounts using it
// ---------------------------------------------------------------------------

interface SharedConnection {
	db: SqliteConnection
	runtime: Promise<ConnectionRuntime>
	users: number
}

/** Open shared databases of this process, so all accounts in a file use one connection. */
const SHARED_CONNECTIONS = new Map<string, SharedConnection>()
/** Statements already prepared on handles that applications opened for several accounts. */
const HANDLE_RUNTIMES = new WeakMap<SqliteDatabaseHandle, Promise<ConnectionRuntime>>()

/** Handles of the application that a state asked to use with `synchronous: 'full'`. */
const FULL_HANDLES = new WeakSet<SqliteDatabaseHandle>()

const assertAccountId = (accountId: string): void => {
	if (typeof accountId !== 'string' || accountId.length === 0) {
		throw new Error('`accountId` must be a non-empty string')
	}

	// SQLite would save different IDs as the same one
	if (accountId.includes('\0') || /\p{Surrogate}/u.test(accountId)) {
		throw new Error('`accountId` must be valid Unicode without NUL characters')
	}
}

/** The path SQLite opened, empty for a database in memory. */
const openedFile = (db: SqliteConnection): string =>
	(db.prepare('PRAGMA database_list').get() as { file?: string | null }).file ?? ''

/** Identifies a file, whatever path or link leads to it. Undefined if there is none. */
const idOfFile = (path: string): string | undefined => {
	try {
		const { dev, ino } = statSync(path, { bigint: true })
		// some network drives have no file numbers
		return ino ? `${dev}:${ino}` : realpathSync(path)
	} catch {
		return undefined
	}
}

/** Identifies the file of a connection. Undefined for a database in memory, as that belongs to its connection alone. */
const fileIdOf = (db: SqliteConnection): string | undefined => {
	const file = openedFile(db)
	return file ? (idOfFile(file) ?? file) : undefined
}

/** The files a path can mean: `node:sqlite` and `bun:sqlite` also take URIs, which `better-sqlite3` sees as a name. */
const filesOf = (dbPath: string): string[] => {
	const uri = /^file:(?:\/\/(?:localhost)?(?=\/))?([^?#]*)/.exec(dbPath)
	if (!uri || /[?&]mode=memory(?:&|#|$)/.test(dbPath)) return [dbPath]
	try {
		const path = decodeURIComponent(uri[1]!)
		return [dbPath, process.platform === 'win32' ? path.replace(/^\/(?=[a-z]:)/i, '') : path]
	} catch {
		return [dbPath]
	}
}

/** The database at a path or URI, as a path that every driver understands. Undefined if there is none. */
const findDatabase = (dbPath: string): string | undefined => {
	const file = filesOf(dbPath).find(path => existsSync(path))
	return file !== undefined && dbPath.startsWith('file:') ? resolve(file) : file
}

// ---------------------------------------------------------------------------
// Which SQLite library uses which file
// ---------------------------------------------------------------------------
// Each driver brings its own copy of SQLite. Two of them in one process don't see each other's locks on a file
// (https://www.sqlite.org/howtocorrupt.html#multiple_copies_of_sqlite_linked_into_the_same_application), so a change
// that one has saved can be gone after the other one writes.

/** The connections to a file that this module knows about. */
interface FileUser {
	driver: SqliteAuthStateDriver
	isOpen: () => boolean
}

const FILE_USERS = new Map<string, Set<FileUser>>()
/** Handles of the application that are in the list above. */
const LISTED_HANDLES = new WeakSet<SqliteDatabaseHandle>()

const addFileUser = (fileId: string, user: FileUser) => {
	const users = FILE_USERS.get(fileId) ?? new Set()
	FILE_USERS.set(fileId, users.add(user))
	return () => {
		if (users.delete(user) && !users.size && FILE_USERS.get(fileId) === users) FILE_USERS.delete(fileId)
	}
}

/** The drivers that have a file open. */
const driversOf = (fileId: string | undefined): SqliteAuthStateDriver[] => {
	const users = fileId === undefined ? undefined : FILE_USERS.get(fileId)
	if (!users) return []
	// the application closes its own handles without telling anyone
	for (const user of [...users]) if (!user.isOpen()) users.delete(user)
	if (!users.size) FILE_USERS.delete(fileId!)
	return [...new Set([...users].map(({ driver }) => driver))]
}

const MIXED_LIBRARIES =
	'Two SQLite libraries have the same database open in this process. They do not see the locks of each other, so ' +
	'saved changes can be lost. Open the file with one driver only'

const warnAboutMixedLibraries = (fileId: string, file: string) => {
	const drivers = driversOf(fileId)
	if (drivers.length < 2) return
	process.emitWarning(`${MIXED_LIBRARIES} (${drivers.join(' and ')}: ${file}).`, {
		code: 'BAILEYS_MIXED_SQLITE_LIBRARIES'
	})
}

/** Remembers which library a handle of the application uses for its file. */
const listHandle = (handle: SqliteDatabaseHandle, db: SqliteConnection) => {
	const fileId = LISTED_HANDLES.has(handle) ? undefined : fileIdOf(db)
	if (fileId === undefined) return
	LISTED_HANDLES.add(handle)
	const ref = new WeakRef(handle)
	addFileUser(fileId, {
		driver: db.driver,
		isOpen: () => {
			try {
				return !!ref.deref()?.prepare('SELECT 1')
			} catch {
				return false
			}
		}
	})
	warnAboutMixedLibraries(fileId, openedFile(db))
}

/**
 * Opens a database, with the library that already uses it in this process if there is one. A connection of ours whose
 * transaction can't be rolled back is closed, which rolls it back and lets others write.
 *
 * @param isStrict - fail if two libraries would use the file, instead of warning
 */
const openFile = async (
	dbPath: string,
	driver: SqliteAuthStateDriver | undefined,
	isStrict: boolean
): Promise<SqliteConnection> => {
	let db: SqliteConnection | undefined
	for (const file of filesOf(dbPath)) {
		const inUse = driversOf(idOfFile(file))
		if (!inUse.length) continue
		if (isStrict && inUse.length > 1) throw new Error(`${MIXED_LIBRARIES} (${inUse.join(' and ')}: ${file}).`)
		if (driver && inUse.includes(driver)) break
		const path = file !== dbPath && inUse[0] === 'better-sqlite3' ? resolve(file) : dbPath
		try {
			db = await openSqlite(path, inUse[0])
		} catch (err) {
			// an application can have a driver that can't be loaded from here
			if (isStrict) throw err
		}

		break
	}

	const connection = db ?? (await openSqlite(dbPath, driver))
	let fileId: string | undefined
	try {
		fileId = fileIdOf(connection)
	} catch (err) {
		connection.close()
		throw err
	}

	const forget =
		fileId === undefined ? () => {} : addFileUser(fileId, { driver: connection.driver, isOpen: () => true })
	if (fileId !== undefined) warnAboutMixedLibraries(fileId, openedFile(connection))
	const { close: closeRaw, immediateTransaction } = connection
	let isClosed = false
	const closeOnce = () => {
		if (isClosed) return
		closeRaw()
		isClosed = true
		forget()
	}

	return Object.assign(connection, {
		close: closeOnce,
		immediateTransaction: <A>(fn: (arg: A) => void) => {
			const run = immediateTransaction(fn)
			return (arg: A) => {
				try {
					run(arg)
				} catch (err) {
					if (connection.stuck) {
						try {
							closeOnce()
						} catch {
							// the error of the write wins, and nothing uses this connection any more
						}
					}

					throw err
				}
			}
		}
	})
}

/** Accounts open their file one after the other, so many that start together don't use up the open files. */
const OPENING = makeMutex()

/**
 * Refuses a connection that still has the transaction of a failed call open: whatever is written to it now would be
 * undone with that transaction, although it seems to be saved.
 */
const assertNotStuck = (db: SqliteConnection, isOurs: boolean) => {
	if (!db.stuck) return
	if (isOurs) {
		throw withCause('A failed write could not be undone, so its SQLite connection was closed', db.stuck.cause)
	}

	if (db.inTransaction()) {
		throw withCause(
			'A failed write could not be undone, and its transaction is still open on your handle. Roll it back first',
			db.stuck.cause
		)
	}

	db.stuck = undefined
}

const wrapUserHandle = (handle: SqliteDatabaseHandle): SqliteConnection =>
	// Order matters: better-sqlite3 handles also carry `inTransaction`,
	// so they must be claimed before isBunSqliteDatabase sees them.
	isBetterSqliteDatabase(handle)
		? wrapBetterSqlite(handle)
		: wrapBuiltinSqlite(handle, isBunSqliteDatabase(handle) ? 'bun:sqlite' : 'node:sqlite')

type OpenedConnection = { runtime: ConnectionRuntime; release: () => void }

/** Sets up a database that was just opened; closes it again when that fails, since the caller gets no `close()`. */
const setUpOpened = async (
	db: SqliteConnection,
	shared: boolean,
	synchronous: Synchronous
): Promise<ConnectionRuntime> => {
	try {
		await enableWal(db, BUSY_MAX_WAIT_MS)
		if (shared) {
			await runWithBusyRetry(() => db.exec(`PRAGMA wal_autocheckpoint = ${SHARED_CHECKPOINT_PAGES}`), BUSY_MAX_WAIT_MS)
		}

		return await setUpConnection(db, shared, synchronous, BUSY_MAX_WAIT_MS)
	} catch (err) {
		try {
			db.close()
		} catch {
			// best-effort — original error wins.
		}

		throw err
	}
}

const acquireSharedConnection = async (
	dbPath: string,
	driver: SqliteAuthStateDriver | undefined,
	synchronous: Synchronous
): Promise<OpenedConnection> => {
	// Only SQLite knows which file a path or URI leads to, and a new file has to be made first. So each account opens
	// the file, and closes it again when there is a connection to it.
	const { key, joined } = await OPENING.mutex(async () => {
		const db = await openFile(dbPath, driver, false)
		const fileId = fileIdOf(db)
		// `synchronous` belongs to the connection, so accounts that differ in it get one each
		const key = [db.driver, synchronous, fileId].join('\0')
		let connection = fileId === undefined ? undefined : SHARED_CONNECTIONS.get(key)
		if (connection && !connection.db.stuck) {
			db.close()
		} else {
			connection = { db, runtime: setUpOpened(db, true, synchronous), users: 0 }
			// a database in memory belongs to this account alone
			if (fileId !== undefined) SHARED_CONNECTIONS.set(key, connection)
		}

		connection.users += 1
		return { key, joined: connection }
	})
	const leave = () => {
		joined.users -= 1
		if (joined.users > 0) return false
		if (SHARED_CONNECTIONS.get(key) === joined) SHARED_CONNECTIONS.delete(key)
		return true
	}

	try {
		const runtime = await joined.runtime
		return {
			runtime,
			release: () => {
				if (leave()) runtime.db.close()
			}
		}
	} catch (err) {
		// the next call has to try to open the file again
		if (SHARED_CONNECTIONS.get(key) === joined) SHARED_CONNECTIONS.delete(key)
		leave()
		throw err
	}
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
	 *
	 * Two drivers must not have the same file open in one process, or saved
	 * changes can be lost. So if the file is open here already, by this module or
	 * by a handle passed as `database`, that driver is used instead. If your app
	 * opens the file elsewhere too, use the same driver there.
	 */
	driver?: SqliteAuthStateDriver
	/**
	 * A pre-opened handle to use instead of opening `dbPath`: a
	 * `better-sqlite3` `Database`, a `node:sqlite` `DatabaseSync`, or a
	 * `bun:sqlite` `Database`. The driver is detected from the handle.
	 * `close()` still closes it, unless you pass `accountId`: then other
	 * accounts may be using it, and closing it is up to you.
	 */
	database?: SqliteDatabaseHandle
	/**
	 * Stores this account beside others in one database file. All accounts of a
	 * file share one connection, and each sees only its own records. Without
	 * it, the file belongs to one account. Any text without NUL characters and
	 * broken Unicode works. Don't open the same account twice in one process.
	 */
	accountId?: string
	/**
	 * What a power cut or an operating system crash can undo. `'normal'`, the
	 * default, can lose the latest changes but never damages the file. `'full'`
	 * waits for the disk on every change and loses nothing that was saved. A
	 * crash of the process alone loses nothing in either mode.
	 */
	synchronous?: 'normal' | 'full'
}

/**
 * Keeps your credentials and keys in one SQLite file. Safe to use from several processes, and each change is saved
 * completely or not at all.
 *
 * Give each account its own file, or pass `accountId` to keep many accounts in one. To move an account into a shared
 * file, see {@link migrateSqliteAuthStateToShared}. To move an existing `useMultiFileAuthState()` folder here, or an
 * account back to its own file, see {@link migrateAuthState}.
 *
 * `keys.list()` and `keys.listIds()` read page by page. Records that change meanwhile can appear with their old or
 * their new value, so stop using an account before you copy it.
 *
 * @param opts - where the file is, and which SQLite driver to use
 * @returns the state to pass as `auth`, `saveCreds()` to call on `creds.update`, and `close()` to close the file
 */
export async function useSqliteAuthState(opts: SqliteAuthStateOptions): Promise<{
	state: AuthenticationState
	saveCreds: () => Promise<void>
	close: () => void
}> {
	const { dbPath, driver, database, accountId, synchronous = 'normal' } = opts
	const shared = accountId !== undefined
	if (shared) assertAccountId(accountId)
	if (synchronous !== 'normal' && synchronous !== 'full') {
		throw new Error(`Unknown \`synchronous\` mode: ${String(synchronous)}. Use 'normal' or 'full'.`)
	}

	let runtime: ConnectionRuntime
	let release: () => void
	// one connection has one mode: the safest that any of its states asked for
	if (database && synchronous === 'full') FULL_HANDLES.add(database)
	const durability = database && FULL_HANDLES.has(database) ? 'full' : synchronous
	if (database && shared) {
		const existing = HANDLE_RUNTIMES.get(database)
		const opening = existing ?? setUpConnection(wrapUserHandle(database), true, durability, 0)
		if (!existing) {
			HANDLE_RUNTIMES.set(database, opening)
			// the next account tries again
			opening.catch(() => HANDLE_RUNTIMES.delete(database))
		}

		runtime = await opening
		listHandle(database, runtime.db)
		if (existing && synchronous === 'full') await applyDurability(runtime.db, synchronous, 0)
		release = () => {}
	} else if (database) {
		runtime = await setUpConnection(wrapUserHandle(database), false, durability, 0)
		listHandle(database, runtime.db)
		release = () => runtime.db.close()
	} else if (shared) {
		;({ runtime, release } = await acquireSharedConnection(dbPath, driver, synchronous))
	} else {
		runtime = await setUpOpened(await OPENING.mutex(() => openFile(dbPath, driver, false)), false, synchronous)
		release = () => runtime.db.close()
	}

	const { stmts, busyWaitMs } = runtime
	/** The leading parameter of every statement of a shared database. */
	const owner = shared ? [accountId] : []
	const credsKey = accountId ?? CREDS_ROW_KEY

	let creds: AuthenticationCreds
	try {
		// An app that reconnects often opens its file again without `close()`, right after a `saveCreds()` it did not
		// wait for. Read too early, the old credentials would come back, and later be saved over the new ones.
		// They may wait for a transaction that the application has open on this handle.
		if (!WAITING_WRITES.has(runtime.file) || !runtime.db.inTransaction()) await waitForWrites(runtime.file)
		const row = (await runWithBusyRetry(() => stmts.loadCreds.get(credsKey), busyWaitMs)) as
			| { value: string }
			| undefined
		creds = row ? (JSON.parse(row.value, fastBufferReviver) as AuthenticationCreds) : initAuthCreds()
	} catch (err) {
		// a handle the caller opened stays theirs until they get a close()
		if (!database) release()
		throw err
	}

	let isLoginSaved = !!creds.account
	let closed = false
	// The shared connection outlives this account's close(). Without this check a
	// socket that is still finishing work could write into an account that was
	// deleted, or paired again, since. A file of its own is closed with the
	// account, and there the driver gives its own error, as it always did.
	const assertOpen = () => {
		if (shared) assertNotClosed()
		assertNotStuck(runtime.db, !database)
	}

	const assertNotClosed = () => {
		if (closed) throw new Error('This SQLite auth state is closed')
	}

	// Released versions parse every row of a per-account file as JSON and throw
	// on binary, so those files keep the format they can read: after a rollback
	// the account must still work. No released version opens the shared tables.
	const encodeRow = shared
		? encodeKeyValue
		: (_: keyof SignalDataTypeMap, value: unknown) => JSON.stringify(value, BufferJSON.replacer)

	/** The writes to these records, or to all of a type, that came before a read and still wait for the file. */
	const earlierWrites = (type: string, ids?: string[]) => {
		// nothing waits on a handle of the application, and what does may wait for a transaction that is open on it
		if (!busyWaitMs || !WAITING_WRITES.has(runtime.file)) return undefined
		const wanted = ids && new Set(ids)
		return waitForWrites(runtime.file, ({ account, change }) => {
			if (!change || account !== accountId) return false
			return change === 'clear' || change.some(write => write.type === type && (wanted?.has(write.id) ?? true))
		})
	}

	/** Reads the records in one go, so that no write of this process comes in between. */
	const readRecords = <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
		const out: Record<string, SignalDataTypeMap[T]> = {}
		// node:sqlite returns such an ID without its end, so it is read alone
		const isWhole = (id: string) => !id.includes('\0')
		const whole = ids.every(isWhole) ? ids : ids.filter(isWhole)
		let done = 0
		while (whole.length - done >= MIN_READ_BATCH) {
			const batch = whole.slice(done, done + READ_BATCH_SIZE)
			done += batch.length
			// repeat an ID to fill the statement's fixed number of parameters
			while (batch.length < READ_BATCH_SIZE) batch.push(batch[0]!)
			const rows = stmts.getBatch.all(...owner, type, ...batch)
			for (const row of rows as { id: string; value: unknown }[]) out[row.id] = decodeKeyValue(type, row.value)
		}

		const single = whole.slice(done)
		if (whole !== ids) single.push(...ids.filter(id => !isWhole(id)))
		for (const id of single) {
			const row = stmts.get.get(...owner, type, id) as { value: unknown } | undefined
			if (row) out[id] = decodeKeyValue(type, row.value)
		}

		return out
	}

	/**
	 * Reads the records of a type page by page. An open cursor would make
	 * better-sqlite3 refuse every other statement on the connection.
	 */
	async function* pages<Row extends { id: string }>(first: SqliteStatement, next: SqliteStatement, type: string) {
		let last: Uint8Array | undefined
		assertOpen()
		await earlierWrites(type)
		while (true) {
			assertOpen()
			const rows = (await runWithBusyRetry(
				() => (last ? next.all(...owner, type, last) : first.all(...owner, type)),
				busyWaitMs,
				assertOpen
			)) as (Row & { position: Uint8Array })[]
			for (const row of rows) {
				// these were read before, so the driver has no error for them
				assertNotClosed()
				yield row
			}

			if (rows.length < LIST_PAGE_SIZE) return
			last = rows[rows.length - 1]!.position
		}
	}

	const write = (run: () => void, change?: KeyChange) =>
		runWrite({
			owner: assertOpen,
			account: accountId,
			runtime,
			run: () => {
				// another write can have failed while this one waited
				assertNotStuck(runtime.db, !database)
				run()
			},
			change
		})

	return {
		state: {
			creds,
			keys: {
				get: async (type, ids) => {
					assertOpen()
					const earlier = earlierWrites(type, ids)
					if (earlier) {
						await earlier
						assertOpen()
					}

					return runWithBusyRetry(() => readRecords(type, ids), busyWaitMs, assertOpen)
				},
				set: async data => {
					assertOpen()
					// Encode before the transaction, so the write lock is held only
					// for the statements and a value that cannot be encoded changes nothing.
					const writes: KeyWrite[] = []
					for (const category in data) {
						const type = category as keyof SignalDataTypeMap
						const bucket = data[type]
						if (!bucket) continue
						for (const id in bucket) {
							const value = bucket[id]
							writes.push({ type, id, value: value === null ? null : encodeRow(type, value) })
						}
					}

					if (writes.length > 0) await write(() => stmts.write({ owner, writes }), writes)
				},
				clear: async () => {
					assertOpen()
					await write(() => void stmts.clear.run(...owner), 'clear')
				},
				list: async function* <T extends keyof SignalDataTypeMap>(
					type: T
				): AsyncIterable<readonly [string, SignalDataTypeMap[T]]> {
					for await (const row of pages<{ id: string; value: unknown }>(stmts.list, stmts.listAfter, type)) {
						yield [row.id, decodeKeyValue(type, row.value)] as const
					}
				},
				listIds: async function* <T extends keyof SignalDataTypeMap>(type: T): AsyncIterable<string> {
					for await (const { id } of pages(stmts.listIds, stmts.listIdsAfter, type)) yield id
				}
			}
		},
		saveCreds: async () => {
			assertOpen()
			const serialized = JSON.stringify(creds, BufferJSON.replacer)
			// `creds` can change before this is saved
			const hasLogin = !!creds.account
			const saved = write(() => void stmts.saveCreds.run(credsKey, serialized))
			// Nobody waits for this before the phone is told that it linked the device. A login that is lost then has to
			// be paired again, so a new one is in the file when this returns, even if that blocks for a while.
			if (saved && hasLogin && !isLoginSaved) saveWaitingOf(runtime, assertOpen)
			await saved
			isLoginSaved = hasLogin
		},
		close: () => {
			if (closed) return
			closed = true
			// `set()` was called before `close()`, so its keys have to be in the file when this returns
			try {
				saveWaitingOf(runtime, assertOpen)
			} finally {
				release()
			}
		}
	}
}

const hasTable = (db: SqliteConnection, name: string): boolean =>
	Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name))

const withDatabase = async <R>(
	dbPath: string,
	driver: SqliteAuthStateDriver | undefined,
	run: (db: SqliteConnection) => R | Promise<R>
): Promise<R> => {
	const db = await OPENING.mutex(() => openFile(dbPath, driver, true))
	try {
		await waitForWrites(fileIdOf(db) ?? db)
		return await run(db)
	} finally {
		db.close()
	}
}

/**
 * Lists the accounts with saved credentials in a shared database, see the `accountId` option of
 * {@link useSqliteAuthState}.
 *
 * @param opts - where the file is, and which SQLite driver to use
 * @returns the account IDs, sorted; none if the file does not exist
 */
export async function listSqliteAuthStateAccounts(opts: {
	/** Path of the shared database. */
	dbPath: string
	/** Which SQLite driver to use, chosen as in {@link useSqliteAuthState} by default. */
	driver?: SqliteAuthStateDriver
}): Promise<string[]> {
	const file = findDatabase(opts.dbPath)
	if (file === undefined) return []
	return withDatabase(file, opts.driver, async db => {
		if (!(await runWithBusyRetry(() => hasTable(db, 'account_creds'), BUSY_MAX_WAIT_MS))) return []
		const rows = await runWithBusyRetry(
			() => db.prepare('SELECT account_id FROM account_creds ORDER BY account_id').all(),
			BUSY_MAX_WAIT_MS
		)
		return (rows as { account_id: string }[]).map(row => row.account_id)
	})
}

/**
 * Deletes the credentials and all keys of one account from a shared database. Close the account's state first. The
 * account has to be paired again afterwards.
 *
 * @param opts - where the file is, and the account to delete
 * @returns whether there was anything to delete
 */
export async function deleteSqliteAuthStateAccount(opts: {
	/** Path of the shared database. */
	dbPath: string
	/** The account to delete. */
	accountId: string
	/** Which SQLite driver to use, chosen as in {@link useSqliteAuthState} by default. */
	driver?: SqliteAuthStateDriver
}): Promise<boolean> {
	assertAccountId(opts.accountId)
	const file = findDatabase(opts.dbPath)
	if (file === undefined) return false
	return withDatabase(file, opts.driver, async db => {
		if (!(await runWithBusyRetry(() => hasTable(db, 'account_creds'), BUSY_MAX_WAIT_MS))) return false
		let found = false
		const statements = await runWithBusyRetry(
			() =>
				['account_creds', 'account_signal_keys'].map(table => ({
					find: db.prepare(`SELECT 1 FROM ${table} WHERE account_id = ? LIMIT 1`),
					remove: db.prepare(`DELETE FROM ${table} WHERE account_id = ?`)
				})),
			BUSY_MAX_WAIT_MS
		)
		const deleteAccount = db.immediateTransaction((accountId: string) => {
			found = false
			for (const { find, remove } of statements) {
				if (find.get(accountId)) found = true
				remove.run(accountId)
			}
		})
		await runWithBusyRetry(() => deleteAccount(opts.accountId), BUSY_MAX_WAIT_MS)
		return found
	})
}

/** Tells whether two saved credentials belong to the same pairing. */
const isSameLogin = (a: string, b: string): boolean => {
	const identityOf = (creds: string) =>
		JSON.stringify((JSON.parse(creds) as { signedIdentityKey?: unknown }).signedIdentityKey)
	const identity = identityOf(a)
	return identity !== undefined && identity === identityOf(b)
}

type AccountRows = { creds: string; keys: { type: string; id: string; value: EncodedRowValue }[] }

/** Changes with every record of an account. Expects the keys in the same order each time. */
const fingerprintOf = ({ creds, keys }: AccountRows): string => {
	const hash = createHash('sha256')
	const add = (part: EncodedRowValue) => {
		hash.update(`${typeof part === 'string' ? Buffer.byteLength(part) : part.length}:`)
		hash.update(part)
	}

	add(creds)
	for (const { type, id, value } of keys) {
		add(type)
		add(id)
		add(value)
	}

	return hash.digest('hex')
}

/**
 * Copies an account from its own `useSqliteAuthState()` file into a shared database, all of it or nothing. Close the
 * account first: a change made during or after the copy is only in the old file. Don't open it in the shared database
 * before this is done, or its first save replaces the login that was copied. The old file is not changed. Keep it
 * until the account works from the shared database, then delete it, and never connect from both. `toDbPath` may be the
 * same file: then keep it, because the shared account is in it too.
 *
 * Nothing else in the process runs during the copy, so migrate before you open sockets.
 *
 * Running it again does nothing once the account was copied. If the old file changed since then, it throws, because
 * only you know which of the two was used last. If it was the old file, delete the shared account with
 * {@link deleteSqliteAuthStateAccount} and run this again. Otherwise go on with the shared account.
 *
 * @param opts - where the account is, and where it should go
 * @returns whether the account was copied by this call, and how many keys
 * @throws `Error` if the source has no credentials, if another login uses the account ID, or if the source is not
 * what was copied before
 */
export async function migrateSqliteAuthStateToShared(opts: {
	/** Path of the account's own database. */
	fromDbPath: string
	/** Path of the shared database, created when missing. */
	toDbPath: string
	/** The account's ID in the shared database. */
	accountId: string
	/** Which SQLite driver to use, chosen as in {@link useSqliteAuthState} by default. */
	driver?: SqliteAuthStateDriver
}): Promise<{ migrated: boolean; keys: number }> {
	const { fromDbPath, toDbPath, accountId, driver } = opts
	assertAccountId(accountId)
	// opening a missing file would create an empty database there
	const file = findDatabase(fromDbPath)
	if (file === undefined) throw new Error(`There is no database at ${fromDbPath}`)

	const source = await withDatabase(file, driver, async db =>
		runWithBusyRetry(() => {
			// one transaction, so credentials and keys are from the same moment
			db.exec('BEGIN')
			try {
				const creds = hasTable(db, 'creds')
					? (db.prepare('SELECT value FROM creds WHERE key = ?').get(CREDS_ROW_KEY) as { value: string } | undefined)
					: undefined
				if (!creds) throw new Error(`The database at ${fromDbPath} has no credentials to migrate`)
				const hasNul = (column: string) => `instr(${column}, char(0)) > 0`
				if (db.prepare(`SELECT 1 FROM signal_keys WHERE ${hasNul('type')} OR ${hasNul('id')} LIMIT 1`).get()) {
					throw new Error(
						`The database at ${fromDbPath} has a key with a NUL character in its ID, so it can't be copied`
					)
				}

				const keys = db.prepare('SELECT type, id, value FROM signal_keys ORDER BY type, id').all()
				return { creds: creds.value, keys: keys as AccountRows['keys'] }
			} finally {
				try {
					db.exec('COMMIT')
				} catch {
					// if BEGIN itself failed with SQLITE_BUSY, no transaction is open
				}
			}
		}, BUSY_MAX_WAIT_MS)
	)

	return withDatabase(toDbPath, driver, async db => {
		// a URI can name a database in memory too, so ask SQLite instead of looking at the path
		if (!openedFile(db)) {
			throw new Error('`toDbPath` must be a file: the copy would be gone after this call')
		}

		await enableWal(db, BUSY_MAX_WAIT_MS)
		// The caller may delete the source next, so the copy has to be on the disk.
		await applyDurability(db, 'full', BUSY_MAX_WAIT_MS)
		await runWithBusyRetry(() => db.exec(CREATE_SHARED_SCHEMA_SQL), BUSY_MAX_WAIT_MS)

		const { findCreds, findKey, addCreds, addKey } = await runWithBusyRetry(
			() => ({
				findCreds: db.prepare('SELECT value, source FROM account_creds WHERE account_id = ?'),
				findKey: db.prepare('SELECT 1 FROM account_signal_keys WHERE account_id = ? LIMIT 1'),
				addCreds: db.prepare('INSERT INTO account_creds (account_id, value, source) VALUES (?, ?, ?)'),
				// Rows are copied as they are: the reader knows both formats, and nothing can get lost in a conversion.
				addKey: db.prepare('INSERT INTO account_signal_keys (account_id, type, id, value) VALUES (?, ?, ?, ?)')
			}),
			BUSY_MAX_WAIT_MS
		)

		const fingerprint = fingerprintOf(source)
		let migrated = false
		const copyAccount = db.immediateTransaction((account: AccountRows) => {
			migrated = false
			const existing = findCreds.get(accountId) as { value: string; source: string | null } | undefined
			if (existing && isSameLogin(existing.value, account.creds)) {
				if (existing.source === fingerprint) return
				throw new Error(
					`"${accountId}" is already in ${toDbPath}, but ${fromDbPath} is not what was copied there. If the account ` +
						'was last used from its own file, delete the shared account with deleteSqliteAuthStateAccount() and ' +
						'migrate again. Otherwise keep using the shared account, which is up to date.'
				)
			}

			if (existing || findKey.get(accountId)) {
				throw new Error(`"${accountId}" is already in use by another login in ${toDbPath}`)
			}

			addCreds.run(accountId, account.creds, fingerprint)
			for (const { type, id, value } of account.keys) addKey.run(accountId, type, id, value)
			migrated = true
		})
		await runWithBusyRetry(() => copyAccount(source), BUSY_MAX_WAIT_MS)
		return { migrated, keys: migrated ? source.keys.length : 0 }
	})
}
