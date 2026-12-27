import type { AuthenticationState } from '../Types'
import type { PostgresClient, PostgresPool } from './auth-store/database'
import defaultLogger, { type ILogger } from './logger'
import { assertFilePath, enableWal, openSqlite, type SqliteAuthStateDriver } from './use-sqlite-auth-state'

export type { PostgresClient, PostgresPool }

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
	 * Closes this state, not the database. Close its socket first with `sock.end()`. From then on it refuses every call. The promise resolves once every save that
	 * has started is done, even if one failed: its error goes to whoever asked for it. Before that, it moves what is
	 * still under a phone number to the LID, where whatsmeow looks for it. Wait for it before whatsmeow opens the account.
	 *
	 * @throws an error of the database if nothing could be moved. You can call it again, unless the store is closed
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

/** The accounts of a database in the format of whatsmeow, see {@link openAuthStore}. */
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
	 * @throws `Error` if the ID is a JID that isn't in the database, or with `readOnly` if there is no such account
	 */
	account(id: string, opts?: { readOnly?: boolean }): Promise<AuthStoreState>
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
	 */
	deleteAccount(id: string): Promise<boolean>
	/**
	 * Closes all accounts, and the SQLite file. A Postgres pool stays open, as it is yours. To hear which account could not
	 * be closed properly, close each one before.
	 *
	 * @throws the first error of an account. Then open the store and its accounts again, and close them, before whatsmeow
	 * uses them
	 */
	close(): Promise<void>
}

/** Where a {@link AuthStore} keeps its data: in a SQLite file or in a Postgres database. */
export type AuthStoreOptions = {
	/** Gets warnings about records that can't be read. By default the one Baileys uses. */
	logger?: ILogger
} & (
	| {
			/** Path of the SQLite file, created when missing. `':memory:'` keeps nothing after `close()`. */
			dbPath: string
			/** Which SQLite driver to use, chosen as in {@link useSqliteAuthState} by default. */
			driver?: SqliteAuthStateDriver
	  }
	| {
			/** A `Pool` of the `pg` package, connected to the database. You close it, after the store. */
			postgres: PostgresPool
	  }
)

/**
 * Keeps accounts in a SQLite or Postgres database with the tables of whatsmeow's `store/sqlstore`. whatsmeow, and forks
 * with the same tables, can open an account that Baileys used, and Baileys can open theirs, without linking it again.
 *
 * Creates the tables in an empty database. It never changes the tables of an existing one, and refuses versions it
 * doesn't know.
 *
 * Only one library may use an account at a time. Close it in one before you open it in the other.
 *
 * @param opts - the database
 * @returns the store
 * @throws `Error` if the database has tables of a version that this version of Baileys doesn't know
 * @see https://baileys.wiki/authentication/auth-database
 * @example
 * ```ts
 * const store = await openAuthStore({ dbPath: './whatsmeow.db' })
 * const { state, saveCreds } = await store.account('alice')
 * const sock = makeWASocket({ auth: state })
 * sock.ev.on('creds.update', saveCreds)
 * ```
 */
export async function openAuthStore(opts: AuthStoreOptions): Promise<AuthStore> {
	// loaded here, so that those who use another store don't pay for this one
	const [{ openPostgresDatabase, openSqliteDatabase }, { makeAuthStore }] = await Promise.all([
		import('./auth-store/database'),
		import('./auth-store/store')
	])
	const logger = opts.logger ?? defaultLogger.child({ class: 'baileys' })
	if ('postgres' in opts) {
		const database = openPostgresDatabase(opts.postgres, logger)
		try {
			return await makeAuthStore(database, logger)
		} catch (error) {
			await database.close()
			throw error
		}
	}

	const { dbPath, driver } = opts
	if (dbPath !== ':memory:') assertFilePath(dbPath)
	const db = await openSqlite(dbPath, driver)
	try {
		// whatsmeow relies on it when it deletes a device, and so does this store
		db.exec('PRAGMA foreign_keys = ON')
		const { count } = db.prepare('SELECT count(*) AS count FROM sqlite_master').get() as { count: number }
		// how an existing file is written is the choice of whoever made it
		if (count === 0) await enableWal(db)
		const { journal_mode: mode } = db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }
		if (mode === 'wal') db.exec('PRAGMA synchronous = NORMAL')
		return await makeAuthStore(openSqliteDatabase(db), logger)
	} catch (error) {
		db.close()
		throw error
	}
}
