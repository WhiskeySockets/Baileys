import { afterEach, beforeEach, describe, expect, it } from '@jest/globals'
import { DisconnectReason } from '../../../Types'
import { openSqliteDatabase } from '../../../Utils/auth-store/database'
import { makeAuthStore } from '../../../Utils/auth-store/store'
import { addTransactionCapability } from '../../../Utils/auth-utils'
import type { ILogger } from '../../../Utils/logger'
import type { AuthStore } from '../../../Utils/open-auth-store'
import { openSqlite, type SqliteAuthStateDriver, type SqliteConnection } from '../../../Utils/use-sqlite-auth-state'
import { ALL_DATABASES, silent, type TestDatabase } from '../../TestUtils/auth-database'
import { pair } from '../../TestUtils/signal-side'

const LOCKED = { message: expect.stringMatching(/database is locked/) }
const REPLACED = { output: { statusCode: DisconnectReason.connectionReplaced } }
const DRIVERS = ALL_DATABASES.filter(([name]) => name !== 'Postgres')

describe.each(DRIVERS)('a file that is locked by someone else, with %s', (driver, make) => {
	let database: TestDatabase
	let connections: SqliteConnection[]
	let stores: AuthStore[]
	/** Runs when a try has failed and another one follows. */
	let onRetry: () => void
	/** What the store has started to run since the file was locked. */
	let started: string[]
	let other: SqliteConnection

	const logger = { ...silent, warn: () => onRetry(), child: () => logger } as unknown as ILogger
	const connect = async () => {
		const db = await openSqlite(database.address, driver as SqliteAuthStateDriver)
		connections.push(db)
		return db
	}

	/** Opens a store that waits 50 ms for a lock, not 5 seconds. */
	const open = async () => {
		const db = await connect()
		db.exec('PRAGMA busy_timeout = 50')
		db.exec('PRAGMA foreign_keys = ON')
		const run = <T>(sql: string, work: () => T) => {
			started.push(sql)
			return work()
		}

		const store = await makeAuthStore(
			openSqliteDatabase({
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
			}),
			logger
		)
		stores.push(store)
		return store
	}

	const openPaired = async (store: AuthStore) => {
		const account = await store.account('alice')
		pair(account.state.creds, '444:5@s.whatsapp.net', '9444:5@lid')
		await account.saveCreds()
		return account
	}

	const lock = (mode = 'IMMEDIATE') => {
		other.exec(`BEGIN ${mode}`)
		started = []
	}

	const tries = () => started.filter(sql => sql === 'BEGIN IMMEDIATE').length

	/** Has the file note each value of a column, in the order they are saved. */
	const watch = (table: string, column: string, when = '') => {
		other.exec('CREATE TABLE seen (value TEXT)')
		for (const event of ['INSERT', 'UPDATE']) {
			other.exec(
				`CREATE TRIGGER on_${event} AFTER ${event} ON ${table} ${when} BEGIN INSERT INTO seen VALUES (new.${column}); END`
			)
		}

		return () =>
			[...other.prepare('SELECT value FROM seen ORDER BY rowid').iterate()].map(row =>
				JSON.parse((row as { value: string }).value)
			)
	}

	const watchCreds = () => {
		const seen = watch('baileys_sql_accounts', 'creds')
		return () => seen().map(({ accountSyncCounter }) => accountSyncCounter)
	}

	/** What another process does when it opens the account. */
	const takeOver = () => {
		other.prepare("UPDATE baileys_sql_accounts SET owner = 'other' WHERE id = 'alice'").run()
		other.exec('COMMIT')
	}

	beforeEach(async () => {
		connections = []
		stores = []
		started = []
		onRetry = () => {}

		database = await make()
		other = await connect()
		other.exec('PRAGMA journal_mode = WAL')
	})

	afterEach(async () => {
		for (const store of stores) await store.close().catch(() => {})
		for (const db of connections) {
			try {
				db.close()
			} catch {
				// its store has closed it
			}
		}

		await database.drop()
	})

	it('gets the credentials once it is free, and only once', async () => {
		const { state, saveCreds } = await openPaired(await open())
		const seen = watchCreds()
		lock()
		onRetry = () => other.exec('COMMIT')
		state.creds.accountSyncCounter = 7
		await saveCreds()
		expect(tries()).toBe(2)
		expect(seen()).toEqual([7])
	})

	/** Saves the credentials with another number in them. */
	const saverOf =
		({ state, saveCreds }: Awaited<ReturnType<AuthStore['account']>>) =>
		(count: number) => {
			state.creds.accountSyncCounter = count
			return saveCreds()
		}

	it('gets the credentials of several calls in order, and none of them twice', async () => {
		const save = saverOf(await openPaired(await open()))
		const seen = watchCreds()
		let last: Promise<void> | undefined
		onRetry = () => {
			other.exec('COMMIT')
			last = save(3)
		}

		lock()
		await Promise.all([save(1), save(2)])
		await last
		expect(seen()).toEqual([2, 3])
	})

	it('is not asked again for credentials that a later call has saved', async () => {
		const save = saverOf(await openPaired(await open()))
		const seen = watchCreds()
		let later: Promise<void> | undefined
		onRetry = () => {
			other.exec('COMMIT')
			// then it is locked again, for longer than all tries take
			later = save(3).then(() => lock())
		}

		lock()
		await save(2)
		await later
		expect(tries()).toBe(0)
		other.exec('COMMIT')
		expect(seen()).toEqual([3])
	})

	it('still gets credentials that changed after a later call had saved', async () => {
		const save = saverOf(await openPaired(await open()))
		const seen = watchCreds()
		let later: Promise<void> | undefined
		onRetry = () => {
			other.exec('COMMIT')
			onRetry = () => other.exec('COMMIT')
			later = save(3).then(() => {
				lock()
				return save(4)
			})
		}

		lock()
		await save(2)
		await later
		expect(seen()).toEqual([3, 4])
	})

	it('gets no credentials from a process that has lost the account meanwhile', async () => {
		const { state, saveCreds } = await openPaired(await open())
		const seen = watchCreds()
		lock()
		onRetry = takeOver
		state.creds.accountSyncCounter = 7
		await expect(saveCreds()).rejects.toMatchObject(REPLACED)
		expect(tries()).toBe(2)
		// the other process has changed the row, but not what is in it
		expect(seen()).not.toContain(7)
	})

	it('gets keys once and in order when they are saved again', async () => {
		const { state } = await openPaired(await open())
		const seen = watch('baileys_sql_keys', 'value', "WHEN new.type = 'device-list'")
		const keys = addTransactionCapability(state.keys, logger, { maxCommitRetries: 3, delayBetweenTriesMs: 20 })
		const save = (device: string) =>
			keys.transaction(() => keys.set({ 'device-list': { '1': [device] } }) as Promise<void>, 'alice')

		lock()
		await expect(state.keys.set({ 'device-list': { '1': ['0'] } })).rejects.toMatchObject(LOCKED)
		// only the transactions around it try again
		expect(started).toHaveLength(1)
		onRetry = () => {
			onRetry = () => {}

			other.exec('COMMIT')
		}

		await Promise.all([save('1'), save('2')])
		expect(seen()).toEqual([['1'], ['2']])
		expect(await state.keys.get('device-list', ['1'])).toEqual({ '1': ['2'] })
	})

	it('gets no keys from a process that has lost the account meanwhile', async () => {
		const { state } = await openPaired(await open())
		const seen = watch('baileys_sql_keys', 'value', "WHEN new.type = 'device-list'")
		const keys = addTransactionCapability(state.keys, logger, { maxCommitRetries: 2, delayBetweenTriesMs: 20 })
		lock()
		onRetry = () => {
			onRetry = () => {}

			takeOver()
		}

		const saving = keys.transaction(() => keys.set({ 'device-list': { '1': ['1'] } }) as Promise<void>, 'alice')
		await expect(saving).rejects.toMatchObject(REPLACED)
		expect(seen()).toEqual([])
	})

	it('is asked only once for each read of keys', async () => {
		// readers only have to wait without WAL
		other.exec('PRAGMA journal_mode = DELETE')
		const { state } = await openPaired(await open())
		const ids = ['1', '2', '3']
		await state.keys.set({ 'device-list': Object.fromEntries(ids.map(id => [id, [id]])) })
		const read = () => Promise.allSettled(ids.map(id => state.keys.get('device-list', [id])))
		lock('EXCLUSIVE')
		for (const result of await read()) expect(result).toMatchObject({ status: 'rejected', reason: LOCKED })
		expect(started).toHaveLength(ids.length)
		other.exec('COMMIT')
		expect(await read()).toEqual(ids.map(id => ({ status: 'fulfilled', value: { [id]: [id] } })))
	})

	it('is not taken over by an account that could not be opened', async () => {
		const [store, second] = [await open(), await open()]
		const { state } = await openPaired(store)
		lock()
		await expect(second.account('alice')).rejects.toMatchObject(LOCKED)
		// nothing was taken, so it doesn't look whether it has the account now
		expect(started).toEqual(['BEGIN IMMEDIATE'])
		other.exec('COMMIT')
		await state.keys.set({ 'device-list': { '1': ['1'] } })
		expect(await state.keys.get('device-list', ['1'])).toEqual({ '1': ['1'] })
	})

	// the pauses between the tries take 4 seconds
	if (driver === DRIVERS[0]![0]) {
		it('does not keep close() waiting forever', async () => {
			const store = await open()
			const { state, saveCreds } = await openPaired(store)
			const seen = watchCreds()
			lock()
			state.creds.accountSyncCounter = 7
			const [saved, closed] = await Promise.allSettled([saveCreds(), store.close()])
			expect(saved).toMatchObject({ status: 'rejected', reason: LOCKED })
			expect(closed).toMatchObject({ status: 'rejected', reason: LOCKED })
			// four for the credentials, and one more to close
			expect(tries()).toBe(5)
			other.exec('COMMIT')
			await store.close()
			expect(seen()).toContain(7)
		}, 30_000)
	}
})
