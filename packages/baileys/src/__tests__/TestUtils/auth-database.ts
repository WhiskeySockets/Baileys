import { randomBytes } from 'crypto'
import { existsSync, mkdtempSync, rmdirSync, unlinkSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import P from 'pino'
import { openSqliteDatabase } from '../../Utils/auth-store/database'
import { makeAuthStore } from '../../Utils/auth-store/store'
import type { ILogger } from '../../Utils/logger'
import {
	type AuthStore,
	openPostgresAuthStore,
	openSqliteAuthStore,
	type PostgresPool
} from '../../Utils/open-auth-store'
import {
	openSqlite,
	type SqliteAuthStateDriver,
	type SqliteConnection,
	sqliteDriverLoaders
} from '../../Utils/use-sqlite-auth-state'
import account from '../fixtures/whatsmeow-account.json'

export const silent = P({ level: 'silent' })

type Row = Record<string, unknown>
type StatementHook = (sql: string, when: 'before' | 'after') => void | Promise<void>

/** A database with the tables of whatsmeow, empty at first. */
export type TestDatabase = {
	dialect: 'sqlite' | 'postgres'
	/** What the `open` of the Go program in `interop/` takes. */
	go: { dialect: string; address: string }
	/** Path of the file, or URL of the database. */
	address: string
	/** Opens it as an app does. Another call is like another process. */
	openStore(logger?: ILogger): Promise<AuthStore>
	/**
	 * Opens it with a hook around each statement of the driver, also `BEGIN` and `COMMIT`. An error from it fails them.
	 * Only Postgres waits for a promise from it.
	 */
	openWithHook(onStatement: StatementHook, logger?: ILogger): Promise<AuthStore>
	/** Runs a statement next to the store. */
	query<T extends object = Row>(sql: string, params?: unknown[]): Promise<T[]>
	drop(): Promise<void>
}

const openSqliteWithHook = async (
	dbPath: string,
	onStatement: StatementHook,
	logger: ILogger = silent,
	driver?: SqliteAuthStateDriver
) => {
	const db = await openSqlite(dbPath, driver)
	db.exec('PRAGMA foreign_keys = ON')
	const run = <T>(sql: string, work: () => T): T => {
		void onStatement(sql, 'before')
		const result = work()
		void onStatement(sql, 'after')
		return result
	}

	const hooked: SqliteConnection = {
		...db,
		exec: sql => run(sql, () => db.exec(sql)),
		prepare: sql => {
			const statement = db.prepare(sql)
			return {
				get: (...params) => run(sql, () => statement.get(...params)),
				run: (...params) => run(sql, () => statement.run(...params)),
				iterate: (...params) => run(sql, () => statement.iterate(...params))
			}
		}
	}

	const database = openSqliteDatabase(hooked)
	try {
		return await makeAuthStore(database, logger)
	} catch (error) {
		await database.close()
		throw error
	}
}

const openPostgresWithHook = (pool: PostgresPool, onStatement: StatementHook, logger: ILogger = silent) =>
	openPostgresAuthStore({
		pool: {
			connect: async () => {
				const client = await pool.connect()
				return {
					query: async (sql, values) => {
						await onStatement(sql, 'before')
						const result = await client.query(sql, values)
						await onStatement(sql, 'after')
						return result
					},
					release: error => client.release(error),
					on: (event, listener) => client.on?.(event, listener),
					removeListener: (event, listener) => client.removeListener?.(event, listener)
				}
			},
			on: pool.on?.bind(pool),
			removeListener: pool.removeListener?.bind(pool)
		},
		logger
	})

/** What a database answers when it works but doesn't take a value. */
export const refusal = (dialect: TestDatabase['dialect']) =>
	Object.assign(
		new Error('refused'),
		dialect === 'sqlite' ? { code: 'SQLITE_CONSTRAINT_CHECK' } : { code: '23514', severity: 'ERROR' }
	)

/**
 * A pool for tests: once `commitAfterMs` is set, the answer to the next COMMIT is missing. The COMMIT itself runs after
 * that time. With `isSilent`, nobody hears of the loss: there is just no answer any more.
 */
export const makeLosingPool = (pool: PostgresPool) => {
	const losing: { pool: PostgresPool; commitAfterMs?: number; isSilent?: boolean } = {
		pool: {
			connect: async () => {
				const client = await pool.connect()
				let isLost = false
				return {
					query: async (sql, values) => {
						const { commitAfterMs } = losing
						if (!isLost && sql === 'COMMIT' && commitAfterMs !== undefined) {
							losing.commitAfterMs = undefined
							isLost = true
							setTimeout(() => void client.query('COMMIT').then(() => client.release()), commitAfterMs)
						}

						if (isLost && losing.isSilent) return new Promise(() => {})
						if (isLost) throw new Error('Connection terminated unexpectedly')
						return client.query(sql, values)
					},
					release: error => {
						if (!isLost) client.release(error)
					}
				}
			}
		}
	}
	return losing
}

/** Opens a database that another process made, see `openWithHook`. */
export const openWithHook = async (dialect: string, address: string, onStatement: StatementHook) => {
	if (dialect === 'sqlite') return openSqliteWithHook(address, onStatement)
	const { Pool } = (await import('pg')).default
	return openPostgresWithHook(new Pool({ connectionString: address }), onStatement)
}

const makeSqliteDatabase = async (driver?: SqliteAuthStateDriver): Promise<TestDatabase> => {
	const dir = mkdtempSync(join(tmpdir(), 'auth-store-'))
	const dbPath = join(dir, 'store.db')
	return {
		dialect: 'sqlite',
		address: dbPath,
		go: { dialect: 'sqlite3', address: `file:${dbPath}?_foreign_keys=on&_busy_timeout=5000` },
		openStore: (logger = silent) => openSqliteAuthStore({ dbPath, driver, logger }),
		openWithHook: (onStatement, logger) => openSqliteWithHook(dbPath, onStatement, logger, driver),
		query: async <T extends object>(sql: string, params: unknown[] = []) => {
			const db = await openSqlite(dbPath, driver)
			try {
				db.exec('PRAGMA foreign_keys = ON')
				const statement = db.prepare(sql.replace(/\$\d+/g, '?'))
				if (/^\s*(select|pragma)/i.test(sql)) return [...statement.iterate(...params)] as T[]
				statement.run(...params)
				return []
			} finally {
				db.close()
			}
		},
		drop: async () => {
			for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) if (existsSync(file)) unlinkSync(file)
			rmdirSync(dir)
		}
	}
}

/** A database of its own on the server that `TEST_POSTGRES` points to. */
const makePostgresDatabase = async (): Promise<TestDatabase> => {
	const { Pool } = (await import('pg')).default
	const server = process.env.TEST_POSTGRES!
	const name = `baileys_test_${randomBytes(8).toString('hex')}`
	const admin = new Pool({ connectionString: server, max: 1 })
	await admin.query(`CREATE DATABASE ${name}`)
	const url = new URL(server)
	url.pathname = name
	const pool = new Pool({ connectionString: url.href })
	// connections that a test cuts while they are idle
	pool.on('error', () => {})
	// the Go driver would ask for TLS
	if (!url.searchParams.has('sslmode')) url.searchParams.set('sslmode', 'disable')
	return {
		dialect: 'postgres',
		address: url.href,
		go: { dialect: 'postgres', address: url.href },
		openStore: (logger = silent) => openPostgresAuthStore({ pool, logger }),
		openWithHook: (onStatement, logger) => openPostgresWithHook(pool, onStatement, logger),
		query: async (sql, params) => (await pool.query(sql, params)).rows,
		drop: async () => {
			await pool.end()
			// the Go program can still be connected
			await admin.query(`DROP DATABASE ${name} WITH (FORCE)`)
			await admin.end()
		}
	}
}

type NamedDatabase = [name: string, make: () => Promise<TestDatabase>]

const postgres: NamedDatabase[] = process.env.TEST_POSTGRES ? [['Postgres', makePostgresDatabase]] : []

/** SQLite with the driver that apps get by default, and Postgres if there is a server. */
export const DATABASES: NamedDatabase[] = [['SQLite', () => makeSqliteDatabase()], ...postgres]

const isAvailable = (driver: SqliteAuthStateDriver) =>
	sqliteDriverLoaders[driver]().then(
		() => true,
		() => false
	)

/** Every SQLite driver that works on this runtime, and Postgres if there is a server. */
export const ALL_DATABASES: NamedDatabase[] = [...postgres]
for (const driver of ['node:sqlite', 'bun:sqlite', 'better-sqlite3'] as const) {
	// Bun can't load the native module
	if (driver === 'better-sqlite3' && process.versions.bun !== undefined) continue
	if (await isAvailable(driver)) ALL_DATABASES.unshift([driver, () => makeSqliteDatabase(driver)])
}

/** A row as text, the same on both databases. */
const rowText = (row: Row) =>
	JSON.stringify(
		Object.fromEntries(
			Object.entries(row).map(([name, value]) => {
				if (value === null) return [name, null]
				if (value instanceof Uint8Array) return [name, Buffer.from(value).toString('hex')]
				return [name, String(typeof value === 'boolean' ? Number(value) : value)]
			})
		)
	)

/** Everything that is in the database, table by table. */
export const dump = async ({ dialect, query }: TestDatabase): Promise<Record<string, string[]>> => {
	const tables = await query<{ name: string }>(
		dialect === 'sqlite'
			? "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name"
			: "SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename"
	)
	const contents: Record<string, string[]> = {}
	for (const { name } of tables) contents[name] = (await query(`SELECT * FROM ${name}`)).map(rowText).sort()
	return contents
}

/** The account in `fixtures/whatsmeow-account.json`, which whatsmeow made and used. */
export const FIXTURE = {
	jid: '111:5@s.whatsapp.net',
	lid: '9111:5@lid',
	bob: { jid: '222:7@s.whatsapp.net', lid: '9222:7@lid' },
	/** Her LID is not known. */
	carol: { jid: '333:2@s.whatsapp.net' },
	group: '120363000000000001@g.us',
	/** Messages to the account that it hasn't read yet. */
	messages: account.messages
}

type Rows = typeof account.rows
type Decoded<T> = { [K in keyof T]: T[K] extends { base64: string } ? Buffer : T[K] }

/** The rows of a table in the fixture, with bytes as `Buffer`s. */
export const fixtureRows = <T extends keyof Rows>(table: T) =>
	(account.rows[table] as Row[]).map(row =>
		Object.fromEntries(
			Object.entries(row).map(([name, value]) => {
				const { base64 } = (value ?? {}) as { base64?: string }
				return [name, base64 === undefined ? value : Buffer.from(base64, 'base64')]
			})
		)
	) as Decoded<Rows[T][number]>[]

/** What whatsmeow does when it opens a database that Baileys made, up to the last version that all its forks share. */
export const upgradeInWhatsmeow = async ({ query }: TestDatabase) => {
	const ofDevice = 'FOREIGN KEY (our_jid) REFERENCES whatsmeow_device(jid) ON DELETE CASCADE ON UPDATE CASCADE'
	for (const statement of [
		`CREATE TABLE whatsmeow_retry_buffer (our_jid TEXT NOT NULL, chat_jid TEXT NOT NULL, message_id TEXT NOT NULL, format TEXT NOT NULL, plaintext bytea NOT NULL, timestamp BIGINT NOT NULL, PRIMARY KEY (our_jid, chat_jid, message_id), ${ofDevice})`,
		`CREATE TABLE whatsmeow_nct_salt (our_jid TEXT PRIMARY KEY, salt bytea NOT NULL, ${ofDevice})`,
		"ALTER TABLE whatsmeow_device ADD COLUMN companion_meta_nonce TEXT NOT NULL DEFAULT ''",
		'UPDATE whatsmeow_version SET version = 15'
	]) {
		await query(statement)
	}
}

/** Puts the account of the fixture into a database, as if whatsmeow had been the only one to use it. */
export const insertFixture = async (database: TestDatabase) => {
	await (await database.openStore()).close()
	await upgradeInWhatsmeow(database)
	await database.query('UPDATE baileys_sql_version SET made_at = 0')
	for (const table of Object.keys(account.rows) as (keyof Rows)[]) {
		for (const row of fixtureRows(table)) {
			const names = Object.keys(row)
			await database.query(
				`INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map((_, i) => `$${i + 1}`).join(', ')})`,
				Object.values(row)
			)
		}
	}
}
