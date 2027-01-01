import type { AuthenticationState } from '../Types'
import type { PostgresClient, PostgresPool, SqlDatabase } from './auth-store/database'
import defaultLogger, { type ILogger } from './logger'
import { runWithSqliteBusyRetry, SQLITE_BUSY_WAIT_MS } from './sqlite-errors'
import { assertFilePath, enableWal, openSqlite, type SqliteAuthStateDriver } from './use-sqlite-auth-state'

export type { PostgresClient, PostgresPool }

const makeLogger = () => defaultLogger.child({ class: 'baileys' })

/** An account of a {@link AuthStore} that is open. */
export interface AuthStoreState {
	/** Pass this to `makeWASocket()` as `auth`. After that, only change keys through `sock.authState.keys`. */
	state: AuthenticationState
	/**
	 * Saves the credentials. Call it on every `creds.update`. If Postgres can't be reached, it tries again for a few
	 * seconds.
	 *
	 * @throws an error of the database. Handle it: an event listener that rejects ends the process
	 */
	saveCreds(): Promise<void>
	/**
	 * Closes this state, not the database. Close its socket first with `sock.end()`. From then on it refuses every call.
	 * The promise resolves once every save that has started is done. If a key could not be saved, that error goes only to
	 * whoever asked for it. If the last credentials could not be saved, this tries it once more. It also moves what is
	 * still under a phone number to the LID, where whatsmeow looks for it. Wait for it before whatsmeow opens the account.
	 *
	 * @throws an error of the database if the credentials could not be saved or nothing could be moved. Then don't let
	 * whatsmeow open the account yet, and call this again. If the credentials were incomplete, complete them before.
	 * Until the store is closed, opening the account again saves them too. If the error says to open a new store, they
	 * are lost
	 */
	close(): Promise<void>
}

/** An account in a {@link AuthStore}. */
export interface AuthStoreAccount {
	/** What to pass to `account()`: the name you gave it, or the device's JID if whatsmeow made it. */
	id: string
	/** The device's JID. Missing until the account is paired. */
	jid?: string
}

/** The accounts of a database in the format of whatsmeow, see {@link openSqliteAuthStore} and {@link openPostgresAuthStore}. */
export interface AuthStore {
	/**
	 * Opens an account, or starts a new one that has to be paired.
	 *
	 * Only the last one who opened an account can use it. A state that was opened before, here or in another process,
	 * can't save anything any more. Its socket closes with `DisconnectReason.connectionReplaced` as soon as it tries to.
	 * This doesn't include whatsmeow: never let both libraries use an account at the same time.
	 *
	 * @param id - your name for the account, or the JID of a device that is in the database
	 * @param opts - `readOnly` reads an account without taking it over, for example to copy it. Nothing can be saved then
	 * @returns the state to pass as `auth`, `saveCreds()` to call on `creds.update`, and `close()`
	 * @throws `Error` if the ID is a JID that isn't in the database, or with `readOnly` if there is no such account. Also
	 * if a state that was opened before in this store still has credentials to save, and they can't be saved
	 */
	account(id: string, opts?: { readOnly?: boolean }): Promise<AuthStoreState>
	/**
	 * Copies an account from another auth state of Baileys, such as `useMultiFileAuthState()` or `useSqliteAuthState()`.
	 * Either all of it is saved, or nothing. Stop its socket first, and never connect from both. Keep the old files until
	 * the account works from here.
	 *
	 * If the ID is only waiting for a phone to link it, the copy takes its place and the socket that waits is ended.
	 *
	 * Our own keys for groups are not copied. The next message to each group makes a new one.
	 *
	 * @param id - your name for the account in this store
	 * @param from - the `state` to copy from. Nothing in it is changed. Its key store needs `list()`
	 * @throws `Error` if the account isn't paired, if this store already has the ID or the device, or
	 * if the ID contains an `@` and isn't the JID of the account's own device. After a lost connection to Postgres, the
	 * copy can be saved nevertheless, so look at `listAccounts()` first
	 */
	importAccount(id: string, from: AuthenticationState): Promise<void>
	/**
	 * Lists the accounts, also those that only whatsmeow has used.
	 *
	 * @returns their IDs, and the JIDs of those that are paired
	 */
	listAccounts(): Promise<AuthStoreAccount[]>
	/**
	 * Deletes an account with all its keys, also for whatsmeow. LID mappings stay, because all accounts share them. The
	 * account has to be paired again. This doesn't log it out on the phone.
	 *
	 * @param id - the account to delete
	 * @returns whether there was anything to delete
	 * @throws an error of the database. After a lost connection to Postgres, the account can be deleted nevertheless. Before
	 * you try again, make sure that nobody has used the ID anew
	 */
	deleteAccount(id: string): Promise<boolean>
	/**
	 * Closes all accounts, and the SQLite file. A Postgres pool stays open, as it is yours. To hear which account could not
	 * be closed properly, close each one before.
	 *
	 * @throws the first error of an account. Then you can call this again, or give the account up with `deleteAccount()`.
	 * Until it works, don't let whatsmeow use the accounts. If the error says to open a new store, SQLite could not undo a
	 * failed change. This one is closed then, and what was not saved is lost
	 */
	close(): Promise<void>
}

/** Where the SQLite file of a store is and how it is written, see {@link openSqliteAuthStore}. */
export interface SqliteAuthStoreOptions {
	/** Path of the file, created when missing. `':memory:'` keeps nothing after `close()`, which is handy in tests. */
	dbPath: string
	/** Which SQLite driver to use, chosen as in {@link useSqliteAuthState} by default. */
	driver?: SqliteAuthStateDriver
	/**
	 * What a save waits for. With both, a crash of the process loses nothing, and the database stays intact.
	 *
	 * With `'normal'`, the default, a power cut or a crash of the system can lose the last saves before it. An existing
	 * file that isn't in WAL mode keeps SQLite's own setting. With `'full'`, each save waits until it is on the disk,
	 * which is slower. A newly linked device and an imported account are always saved like that.
	 */
	synchronous?: 'normal' | 'full'
	/** Gets warnings about records that can't be read. By default the one Baileys uses. */
	logger?: ILogger
}

/** Which Postgres database a store uses, see {@link openPostgresAuthStore}. */
export interface PostgresAuthStoreOptions {
	/**
	 * A `Pool` of the `pg` package, connected to the database. You close it, after the store. Give it a `query_timeout`,
	 * `connectionTimeoutMillis` and `keepAlive`. If the network drops a connection silently, the store gives up after 60
	 * seconds without an answer anyway, but after 30 minutes if that happens while it opens, copies, closes or deletes an
	 * account.
	 * `idle_in_transaction_session_timeout` lets the server release an account whose connection has gone silent.
	 */
	pool: PostgresPool
	/** Gets warnings about records that can't be read and lost connections. By default the one Baileys uses. */
	logger?: ILogger
}

const openStore = async (open: () => Promise<SqlDatabase>, logger: ILogger) => {
	const [database, { makeAuthStore }] = await Promise.all([open(), import('./auth-store/store')])
	try {
		return await makeAuthStore(database, logger)
	} catch (error) {
		await database.close()
		throw error
	}
}

/**
 * Keeps many accounts in one SQLite file. Open the file once, and get every account from the returned store. For a file
 * with one account there is also {@link useSqliteAuthState}.
 *
 * The tables are those of whatsmeow, so you can go on with an account in whatsmeow, HyperMeow or another fork with the
 * same tables, without linking it again, and come back. Only one of them may use an account at a time: close it in one
 * before you open it in the other. A file that whatsmeow made works too. Its tables are never changed, and a version that
 * Baileys doesn't know is refused.
 *
 * @param opts - where the file is, which SQLite driver to use, and whether each save waits for the disk
 * @returns the store
 * @throws `Error` if an option can't be used, or if the file is from another store or from a version of whatsmeow that
 * this one doesn't know
 * @see https://baileys.wiki/authentication/sql-auth-store
 * @example
 * ```ts
 * const store = await openSqliteAuthStore({ dbPath: './baileys.db' })
 * const { state, saveCreds } = await store.account('alice')
 * const sock = makeWASocket({ auth: state })
 * sock.ev.on('creds.update', saveCreds)
 * ```
 */
export async function openSqliteAuthStore(opts: SqliteAuthStoreOptions): Promise<AuthStore> {
	const { dbPath, driver, synchronous = 'normal', logger = makeLogger() } = opts
	if (dbPath !== ':memory:') assertFilePath(dbPath)
	if (synchronous !== 'normal' && synchronous !== 'full') {
		throw new Error("`synchronous` must be 'normal' or 'full'")
	}

	return openStore(async () => {
		// loaded here, so that those who use another store don't pay for this one
		const { openSqliteDatabase } = await import('./auth-store/database')
		// Short synchronous busy timeout (10 ms) lets SQLite's own busy handler catch brief write locks from another
		// process without starving, while capping any single event-loop stall and letting JS retry asynchronously up to 5 s.
		const db = await openSqlite(dbPath, driver, 10)
		try {
			// whatsmeow relies on it when it deletes a device, and so does this store
			db.exec('PRAGMA foreign_keys = ON')
			const { count } = await runWithSqliteBusyRetry(
				() => db.prepare('SELECT count(*) AS count FROM sqlite_master').get() as { count: number }
			)
			// how an existing file is written is the choice of whoever made it
			if (count === 0) await enableWal(db)
			await runWithSqliteBusyRetry(() => {
				const { journal_mode: mode } = db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }
				if (synchronous === 'full') {
					db.exec('PRAGMA synchronous = FULL')
					// without it, macOS leaves the data in the cache of the disk, where a power cut loses it
					db.exec('PRAGMA fullfsync = ON')
				} else if (mode === 'wal') {
					// in other modes it could damage the file
					db.exec('PRAGMA synchronous = NORMAL')
				}

				if (mode === 'wal' && dbPath !== ':memory:') {
					// Apple's SQLite, which Bun uses on macOS, cuts the write-ahead log to 32 KB after each checkpoint. The next
					// commits then wait while it grows again. Let it keep the size it reaches between two checkpoints.
					const pragma = (name: string) =>
						Number((db.prepare(`PRAGMA ${name}`).get() as Record<string, number> | undefined)?.[name])
					const limit = pragma('journal_size_limit')
					// The log starts with a header of 32 bytes, and each page in it has one of 24 bytes
					const size = 32 + pragma('wal_autocheckpoint') * (24 + pragma('page_size'))
					if (limit > 0 && limit < size) db.exec(`PRAGMA journal_size_limit = ${size}`)
				}
			})

			return openSqliteDatabase(db, { busyWaitMs: SQLITE_BUSY_WAIT_MS })
		} catch (error) {
			db.close()
			throw error
		}
	}, logger)
}

/**
 * Keeps many accounts in a Postgres database, also for several processes. It works like {@link openSqliteAuthStore}, with
 * the same tables.
 *
 * @param opts - the connections to the database
 * @returns the store
 * @throws `Error` if the database has tables of a version of whatsmeow that this one doesn't know
 * @see https://baileys.wiki/authentication/sql-auth-store
 * @example
 * ```ts
 * const pool = new Pool({
 *   connectionString: process.env.DATABASE_URL,
 *   keepAlive: true,
 *   connectionTimeoutMillis: 60_000,
 *   query_timeout: 60_000,
 *   idle_in_transaction_session_timeout: 60_000
 * })
 * const store = await openPostgresAuthStore({ pool })
 * const { state, saveCreds } = await store.account('alice')
 * ```
 */
export async function openPostgresAuthStore(opts: PostgresAuthStoreOptions): Promise<AuthStore> {
	const { pool, logger = makeLogger() } = opts
	return openStore(async () => (await import('./auth-store/database')).openPostgresDatabase(pool, logger), logger)
}
