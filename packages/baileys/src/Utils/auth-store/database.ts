import { delay } from '../generics'
import type { ILogger } from '../logger'
import {
	hasSqliteCode,
	isSqliteBusy,
	isSqliteBusySnapshot,
	SQLITE_BUSY_INITIAL_DELAY_MS,
	SQLITE_BUSY_MAX_DELAY_MS
} from '../sqlite-errors'
import { isInTransaction, type SqliteConnection, type SqliteStatement } from '../use-sqlite-auth-state'

export type SqlValue = string | number | boolean | Uint8Array | null
/** Numbers of 64 bits come back as text from Postgres, so read them with `Number()`. */
export type SqlRow = Record<string, unknown>

/** Runs statements inside one transaction. They have `?` where a value goes, never the value itself. */
export interface Sql {
	readonly dialect: 'sqlite' | 'postgres'
	all(text: string, params?: SqlValue[]): Promise<SqlRow[]>
	run(text: string, params?: SqlValue[]): Promise<void>
	/** Runs a write statement and returns the number of affected rows when the driver reports it without RETURNING. */
	runChanges?(text: string, params?: SqlValue[]): Promise<number>
	/** Inserts rows, with `onConflict` as the end of the statement. No two rows may have the same key. */
	insert(table: string, columns: readonly string[], rows: SqlValue[][], onConflict: string): Promise<void>
	/** A condition for a column whose value is in a list, and the one parameter it takes. */
	among(column: string, values: readonly SqlValue[]): { condition: string; param: SqlValue }
}

export interface TransactionOptions {
	/**
	 * Whether what is saved must also survive a power cut, although that takes longer. Postgres does that anyway, unless
	 * its `synchronous_commit` is off.
	 */
	isDurable?: boolean
	/** Whether a statement may take minutes, or wait for one of another process that does. */
	isLong?: boolean
}

export interface SqlDatabase {
	readonly dialect: Sql['dialect']
	/**
	 * Each statement is a transaction of its own. They may see changes that others commit in between. As `work` runs again
	 * after a deadlock, only one statement may change something.
	 */
	autocommit<T>(work: (sql: Sql) => Promise<T>): Promise<T>
	/** Reads everything as it was at one moment. This also works in a database that can only be read. */
	snapshot<T>(work: (sql: Sql) => Promise<T>, options?: Pick<TransactionOptions, 'isLong'>): Promise<T>
	/** Saves everything `work` does, or nothing if it throws. After a deadlock, `work` runs again. */
	transaction<T>(work: (sql: Sql) => Promise<T>, options?: TransactionOptions): Promise<T>
	/** Whether the same work can succeed a moment after this error. Never, if it's missing. */
	isTemporary?(error: unknown): boolean
	/** Whether a change may have been saved although it gave this error. Never, if it's missing. */
	isUnclear?(error: unknown): boolean
	/** Whether the database works, and only refused the values it got. Then the same statement can succeed with others. */
	isRefusal(error: unknown): boolean
	/** Why nothing works any more until the database is opened anew. Every call throws it, too. */
	lost?(): Error | undefined
	close(): Promise<void>
}

/** The parts of a `pg` connection that the store uses. */
export interface PostgresClient {
	/** Runs one statement. */
	query(text: string, values?: unknown[]): Promise<{ rows: SqlRow[] }>
	/** Gives the connection back to the pool, or closes it when there is an error. */
	release(error?: Error): void
	/** Listens for a lost connection. Without a listener, `pg` lets it end the process. */
	on?(event: 'error', listener: (error: Error) => void): unknown
	/** Stops listening. */
	removeListener?(event: 'error', listener: (error: Error) => void): unknown
}

/** The parts of a `pg` `Pool` that the store uses. */
export interface PostgresPool {
	/** Takes a connection out of the pool. */
	connect(): Promise<PostgresClient>
	/** Listens for the loss of a connection that nobody uses. Without a listener, `pg` lets it end the process. */
	on?(event: 'error', listener: (error: Error) => void): unknown
	/** Listens for a connection that `connect` is about to give out. */
	on?(event: 'acquire', listener: (client: PostgresClient) => void): unknown
	/** Stops listening. */
	removeListener?(event: 'error', listener: (error: Error) => void): unknown
	/** Stops listening. */
	removeListener?(event: 'acquire', listener: (client: PostgresClient) => void): unknown
}

const insertInto = (table: string, columns: readonly string[]) => `INSERT INTO ${table} (${columns.join(', ')}) VALUES `

const placeholders = (columns: readonly string[]) => `(${columns.map(() => '?').join(', ')})`

/**
 * Runs one piece of work at a time, on all SQLite databases of the process. The accounts of a store share a connection,
 * so nothing else may run while a transaction is open on it. A second store on the same file would wait for the first
 * one's transaction by blocking the thread, and the transaction could never end. Because this queue is shared across
 * all SQLite files in the process, an async busy wait on one locked file also holds up saves and reads on other files.
 */
let lastWork: Promise<unknown> = Promise.resolve()
const inOrder = <T>(work: () => Promise<T>): Promise<T> => {
	const result = lastWork.then(work)
	lastWork = result.catch(() => {})
	return result
}

/** The primary codes for values: too big, against a constraint, of a wrong type, or too many. */
const SQLITE_REFUSALS = { SQLITE_TOOBIG: 18, SQLITE_CONSTRAINT: 19, SQLITE_MISMATCH: 20, SQLITE_RANGE: 25 }

const isSqliteRefusal = (error: unknown) => {
	// `better-sqlite3` and `bun:sqlite` throw a TypeError for unbindable values; `node:sqlite` sets ERR_INVALID_ARG_TYPE
	if (error instanceof TypeError || (error as { name?: unknown } | null)?.name === 'TypeError') return true
	if ((error as { code?: unknown } | null)?.code === 'ERR_INVALID_ARG_TYPE') return true
	return hasSqliteCode(error, SQLITE_REFUSALS)
}

/** Options for {@link openSqliteDatabase}. */
export interface SqliteDatabaseOptions {
	/** How long to retry `SQLITE_BUSY` asynchronously without blocking the event loop. Defaults to `0` (disabled). */
	busyWaitMs?: number
}

export const openSqliteDatabase = (db: SqliteConnection, opts?: SqliteDatabaseOptions): SqlDatabase => {
	const busyWaitMs = opts?.busyWaitMs ?? 0
	let busyDeadline = 0
	let busyPause = SQLITE_BUSY_INITIAL_DELAY_MS
	const statements = new Map<string, SqliteStatement>()
	const prepare = (text: string) => {
		let statement = statements.get(text)
		if (!statement) statements.set(text, (statement = db.prepare(text)))
		return statement
	}

	const waitBusy = async (error: unknown): Promise<boolean> => {
		if (busyWaitMs <= 0 || !isSqliteBusy(error)) return false
		const now = performance.now()
		if (!busyDeadline) busyDeadline = now + busyWaitMs
		const remaining = busyDeadline - now
		if (remaining <= 0) return false
		await delay(Math.ceil(Math.min(busyPause, remaining)))
		busyPause = Math.min(SQLITE_BUSY_MAX_DELAY_MS, busyPause * 2)
		return true
	}

	// SQLite has no booleans, and the drivers refuse them
	const bind = (params: SqlValue[]) => {
		for (let i = 0; i < params.length; i++) {
			if (typeof params[i] === 'boolean') {
				const out = new Array<SqlValue>(params.length)
				for (let j = 0; j < params.length; j++) {
					const value = params[j]!
					out[j] = typeof value === 'boolean' ? Number(value) : value
				}

				return out
			}
		}

		return params
	}

	const sql: Sql = {
		dialect: 'sqlite',
		all: async (text, params = []) => {
			const bound = bind(params)
			// node:sqlite's cached StatementSync.all() can keep an earlier column list for SELECT * after ALTER TABLE.
			const useAll = db.driver !== 'node:sqlite' || !text.includes('*')
			while (true) {
				try {
					const stmt = prepare(text)
					return (useAll && stmt.all ? stmt.all(...bound) : [...stmt.iterate(...bound)]) as SqlRow[]
				} catch (error) {
					// `node:sqlite` gives the error of a statement again when the statement is used the next time
					statements.delete(text)
					if (isSqliteBusySnapshot(error) || !(await waitBusy(error))) throw error
				}
			}
		},
		run: async (text, params = []) => {
			const bound = bind(params)
			while (true) {
				try {
					prepare(text).run(...bound)
					return
				} catch (error) {
					statements.delete(text)
					if (isSqliteBusySnapshot(error) || !(await waitBusy(error))) throw error
				}
			}
		},
		runChanges: async (text, params = []) => {
			const bound = bind(params)
			while (true) {
				try {
					return Number((prepare(text).run(...bound) as { changes: number | bigint }).changes)
				} catch (error) {
					statements.delete(text)
					if (isSqliteBusySnapshot(error) || !(await waitBusy(error))) throw error
				}
			}
		},
		insert: async (table, columns, rows, onConflict) => {
			if (!rows.length) return
			const prefix = insertInto(table, columns)
			const row = placeholders(columns)
			// Powers of two bound the statement cache. Even SQLite builds with a limit of 999 parameters fit a batch.
			for (let start = 0; start < rows.length; ) {
				const size = 2 ** Math.floor(Math.log2(Math.min(rows.length - start, 999 / columns.length)))
				const values = size === 1 ? row : Array(size).fill(row).join(', ')
				const params = bind(size === 1 ? rows[start]! : rows.slice(start, start + size).flat())
				const text = `${prefix}${values} ${onConflict}`
				while (true) {
					try {
						prepare(text).run(...params)
						break
					} catch (error) {
						statements.delete(text)
						if (isSqliteBusySnapshot(error) || !(await waitBusy(error))) throw error
					}
				}

				start += size
			}
		},
		// JSON has no bytes. Comparing them as text can't use an index, but all lists of bytes are short.
		among: (column, values) => {
			if (values.length === 1 && (typeof values[0] === 'string' || typeof values[0] === 'number')) {
				return { condition: `${column} = ?`, param: values[0] }
			}

			return {
				condition: `${values[0] instanceof Uint8Array ? `hex(${column})` : column} IN (SELECT value FROM json_each(?))`,
				param: JSON.stringify(
					values.map(value => (value instanceof Uint8Array ? Buffer.from(value).toString('hex').toUpperCase() : value))
				)
			}
		}
	}

	let isClosed = false
	let lost: Error | undefined
	const close = () => {
		isClosed = true
		db.close()
	}

	const whileOpen = <T>(work: () => Promise<T>) =>
		inOrder(async () => {
			if (lost) throw lost
			busyDeadline = 0
			busyPause = SQLITE_BUSY_INITIAL_DELAY_MS
			return work()
		})

	const waitExec = async (statement: string, firstError: unknown) => {
		let error = firstError
		while (true) {
			if (isSqliteBusySnapshot(error) || !(await waitBusy(error))) throw error
			try {
				db.exec(statement)
				return
			} catch (next) {
				error = next
			}
		}
	}

	const runBetween = async <T>(begin: string, work: (sql: Sql) => Promise<T>) => {
		while (true) {
			try {
				db.exec(begin)
			} catch (error) {
				await waitExec(begin, error)
			}

			try {
				const result = await work(sql)
				try {
					db.exec('COMMIT')
				} catch (error) {
					await waitExec('COMMIT', error)
				}

				return result
			} catch (error) {
				try {
					db.exec('ROLLBACK')
				} catch {
					// SQLite may have rolled back already
				}

				// If not, later changes would look saved without being so. Closing the connection undoes them all.
				if (isInTransaction(db)) {
					const message =
						'SQLite could not undo a failed change, so its connection was closed. What was not saved is lost. Open a new store to go on'
					lost = Object.assign(new Error(message), { cause: error })
					close()
					throw error
				}

				if (isSqliteBusySnapshot(error) && (await waitBusy(error))) continue
				throw error
			}
		}
	}

	/** Reads or sets how SQLite writes to the disk. It ignores that inside a transaction. */
	const setting = (name: 'synchronous' | 'fullfsync') => ({
		value: Number((db.prepare(`PRAGMA ${name}`).get() as Record<string, unknown>)[name]),
		set: (value: number) => db.exec(`PRAGMA ${name} = ${value}`)
	})

	/** Has the disk write everything before `work` is done. `fullfsync` only matters on Apple's systems. */
	const durably = async <T>(work: () => Promise<T>): Promise<T> => {
		const [synchronous, fullfsync] = [setting('synchronous'), setting('fullfsync')]
		try {
			// 2 is FULL, and only EXTRA is more
			synchronous.set(Math.max(synchronous.value, 2))
			fullfsync.set(1)
			return await work()
		} finally {
			for (const { value, set } of isClosed ? [] : [synchronous, fullfsync]) {
				try {
					set(value)
				} catch {
					// the work is done or has an error of its own, and the setting for now is only slower
				}
			}
		}
	}

	return {
		dialect: 'sqlite',
		autocommit: work => whileOpen(() => work(sql)),
		snapshot: work => whileOpen(() => runBetween('BEGIN', work)),
		transaction: (work, { isDurable } = {}) =>
			whileOpen(() => {
				const run = () => runBetween('BEGIN IMMEDIATE', work)
				return isDurable ? durably(run) : run()
			}),
		// someone else had the lock for too long, and nothing was saved
		isTemporary: isSqliteBusy,
		isRefusal: isSqliteRefusal,
		lost: () => lost,
		close: () => whileOpen(async () => close())
	}
}

/** Postgres quotes the values of a row in the details of an error, and here they are keys. */
const withoutValues = (error: unknown): unknown => {
	const { severity, code, table, constraint } = error as Record<string, unknown>
	if (!severity) return error
	const place = [table, constraint].filter(Boolean).join(', ')
	return Object.assign(new Error(`Postgres refused a statement (${String(code)}${place && `, ${place}`})`), { code })
}

/** Classes of errors that say nothing about the statement: connection, resources, a lock timeout, a stopped server. */
const TEMPORARY = /^(08|40|53|55|57)/

/** Whether the same work can succeed a moment later. `pg` has no code for a connection that is cut or takes too long. */
const isTemporary = (error: unknown) => {
	const { code, message } = error as { code?: unknown; message?: unknown }
	if (typeof code !== 'string') return /connection|timeout/i.test(String(message))
	return code.startsWith('E') || TEMPORARY.test(code)
}

/** Whether Postgres may have done the work all the same: only a code of its own says that it didn't. */
const isUnclear = (error: unknown) => typeof (error as { code?: unknown }).code !== 'string' || isTemporary(error)

/** Classes of errors about the values: their format, a constraint, or that they are too big. */
const isPostgresRefusal = (error: unknown) => /^(22|23|54)...$/.test(String((error as { code?: unknown }).code))

/** What Postgres answers to one of two transactions that wait for each other. */
const DEADLOCK = '40P01'

/** How often to run a transaction that Postgres ends because of that. */
const MAX_ATTEMPTS = 5

/** Postgres takes at most 65535 parameters in a statement. */
const MAX_ROWS_PER_INSERT = 1000

/** How long to wait for a connection, and then for each answer. The network can drop a connection without a word. */
const LIMIT_MS = 60_000

/**
 * How many times longer it may take to open, copy, close or delete an account, and to prepare the tables. In a large
 * database one statement can do a lot there, or wait for another process that does. If that ended early, each new try
 * would end in the same place.
 */
const LONG_FACTOR = 30

/** @param limitMs - only tests have another one */
export const openPostgresDatabase = (pool: PostgresPool, logger: ILogger, limitMs = LIMIT_MS): SqlDatabase => {
	// the pool has dropped it by then, and the next call gets a new one
	const onIdleLost = ({ message, code }: Error & { code?: unknown }) =>
		// not the error itself: `pg` adds the connection to it, with the password
		logger.warn({ message, code }, 'lost an idle connection to Postgres')
	// The pool stops listening before `connect` resolves. If the same data from the server also says that the connection
	// is lost, `pg` reports it in between, and the next query fails.
	const lostOnAcquire = new WeakMap<PostgresClient, Error>()
	const onAcquire = (client: PostgresClient) => {
		const record = (error: Error) => {
			lostOnAcquire.set(client, error)
		}

		client.on?.('error', record)
		process.nextTick(() => client.removeListener?.('error', record))
	}

	pool.on?.('error', onIdleLost)
	pool.on?.('acquire', onAcquire)
	const texts = new Map<string, string>()
	const numbered = (text: string) => {
		let count = 0
		return text.replace(/\?/g, () => `$${++count}`)
	}

	const sqlOn = (send: PostgresClient['query']): Sql => {
		const query = async (text: string, params: SqlValue[] = []) => {
			let converted = texts.get(text)
			if (!converted) {
				converted = numbered(text)
				// what saves several rows has another text for each number of them
				if (!text.startsWith('WITH')) texts.set(text, converted)
			}

			return (await send(converted, params)).rows
		}

		return {
			dialect: 'postgres',
			all: query,
			run: async (text, params) => {
				await query(text, params)
			},
			insert: async (table, columns, rows, onConflict) => {
				const row = placeholders(columns)
				for (let start = 0; start < rows.length; start += MAX_ROWS_PER_INSERT) {
					const some = rows.slice(start, start + MAX_ROWS_PER_INSERT)
					const text = `${insertInto(table, columns)}${some.map(() => row).join(', ')} ${onConflict}`
					// not kept, as there is one for each number of rows
					await send(numbered(text), some.flat())
				}
			},
			// `pg` sends an array as one parameter
			among: (column, values) => ({ condition: `${column} = ANY(?)`, param: values as unknown as SqlValue })
		}
	}

	type Query = PostgresClient['query']
	/** One use of a connection, from asking the pool for it until it is given back. */
	type Use = {
		/** When to give up, unless something is heard before. Never while nobody waits for an answer. */
		deadline: number
		onLate(now: number): void
	}

	const uses = new Set<Use>()
	/** How many of them have their connection. Each has a limit of its own, so one of them gets free in the end. */
	let connected = 0
	let timer: ReturnType<typeof setTimeout> | undefined

	// One timer for all, as starting and stopping one for each statement costs more than the rest of this. It never waits
	// for longer than the shortest limit, so whatever starts meanwhile can't be late before it.
	const watch = (ms: number) => {
		timer = setTimeout(() => {
			timer = undefined
			const now = performance.now()
			let next = now + limitMs
			for (const use of uses) {
				if (use.deadline <= now) use.onLate(now)
				if (uses.has(use)) next = Math.min(next, use.deadline)
			}

			if (uses.size) watch(Math.ceil(next - now))
		}, ms)
		// what is under way keeps the process alive by itself
		timer.unref?.()
	}

	const withClient = <T>(work: (query: Query) => Promise<T>, { isLong }: TransactionOptions = {}): Promise<T> =>
		new Promise<T>((resolve, reject) => {
			const start = performance.now()
			let client: PostgresClient | undefined
			let limit = limitMs
			let broken: Error | undefined
			let unanswered = 0
			/** What the caller gets if undoing the work gives no answer either. */
			let failure: unknown
			const onLost = (error: Error) => {
				broken = error
			}

			const use: Use = {
				deadline: start + limitMs,
				onLate: now => {
					// The pool can just be busy: many accounts share a few connections
					if (!client && connected && now - start < limitMs * LONG_FACTOR) {
						use.deadline = now + limitMs
						return
					}

					onLost(new Error(`The connection to Postgres gave no answer within ${limit / 1000} seconds`))
					end()
					reject(failure ?? broken)
				}
			}
			/** Gives the connection back, once. */
			const end = () => {
				if (!uses.delete(use) || !client) return
				connected--
				client.removeListener?.('error', onLost)
				client.release(broken)
			}

			const query: Query = async (text, values) => {
				// an answer that came too late must not go on with a connection that others can have by now
				if (!uses.has(use)) throw broken
				unanswered++
				use.deadline = performance.now() + limit
				try {
					const answer = await client!.query(text, values)
					// Only the first answer shows that the connection still works. `BEGIN` has nothing to wait for, so that is soon.
					if (isLong) limit = limitMs * LONG_FACTOR
					return answer
				} catch (error) {
					// Only the server gives a severity. Without its answer, the statement can still be under way; FATAL closes it.
					const severity = (error as { severity?: unknown }).severity
					if (!severity || severity === 'FATAL') onLost(error as Error)
					throw error
				} finally {
					use.deadline = --unanswered ? performance.now() + limit : Infinity
				}
			}

			const run = async () => {
				const taken = await pool.connect()
				const lost = lostOnAcquire.get(taken)
				lostOnAcquire.delete(taken)
				if (!uses.has(use)) {
					// too late, and nobody else would give it back
					taken.release(lost)
					return
				}

				client = taken
				connected++
				broken = lost
				use.deadline = Infinity
				client.on?.('error', onLost)
				try {
					resolve(await work(query))
				} catch (error) {
					failure = withoutValues(error)
					// Gives up what a failed statement left open. A connection that can't do that must not be used again. One that
					// didn't answer would only take as long once more, and closing it gives up everything too.
					if (!broken) await query('ROLLBACK').catch(onLost)
					throw failure
				} finally {
					end()
				}
			}

			uses.add(use)
			if (!timer) watch(limitMs)
			run().catch(error => {
				uses.delete(use)
				reject(error)
			})
		})

	const runBetween = <T>(begin: string, work: (sql: Sql) => Promise<T>, options: TransactionOptions = {}) =>
		withClient(async query => {
			await query(begin)
			// the other values all wait for the disk, and some for other servers too
			if (options.isDurable) {
				await query(
					"SELECT set_config('synchronous_commit', 'on', true) WHERE current_setting('synchronous_commit') = 'off'"
				)
			}

			const result = await work(sqlOn(query))
			await query('COMMIT')
			return result
		}, options)

	const retried = async <T>(attemptIt: () => Promise<T>): Promise<T> => {
		for (let attempt = 1; ; attempt++) {
			try {
				return await attemptIt()
			} catch (error) {
				// Whatsmeow saves LIDs in any order, so it and Baileys can each have a row that the other one waits for.
				// Postgres undid everything, and nothing is in the way of a new attempt.
				if ((error as { code?: unknown }).code !== DEADLOCK || attempt === MAX_ATTEMPTS) throw error
			}
		}
	}

	return {
		dialect: 'postgres',
		autocommit: work => retried(() => withClient(query => work(sqlOn(query)))),
		snapshot: (work, options) => runBetween('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY', work, options),
		transaction: (work, options) => retried(() => runBetween('BEGIN ISOLATION LEVEL READ COMMITTED', work, options)),
		isTemporary,
		isUnclear,
		isRefusal: isPostgresRefusal,
		// the app made the pool and closes it
		close: async () => {
			pool.removeListener?.('error', onIdleLost)
			pool.removeListener?.('acquire', onAcquire)
		}
	}
}
