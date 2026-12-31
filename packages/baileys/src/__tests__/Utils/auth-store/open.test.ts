/** Opening the file of `openSqliteAuthStore`. */
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals'
import { promises as fs, readdirSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { type AuthStore, openSqliteAuthStore, type SqliteAuthStoreOptions } from '../../../Utils/open-auth-store'
import {
	type NodeSqliteDatabase,
	type SqliteAuthStateDriver,
	sqliteDriverLoaders,
	useSqliteAuthState
} from '../../../Utils/use-sqlite-auth-state'
import { silent } from '../../TestUtils/auth-database'
import { pair } from '../../TestUtils/signal-side'

type DatabaseClass = new (path: string) => NodeSqliteDatabase

const DRIVERS: SqliteAuthStateDriver[] = []
for (const driver of ['better-sqlite3', 'node:sqlite', 'bun:sqlite'] as const) {
	// Bun can't load the native module
	if (driver === 'better-sqlite3' && process.versions.bun !== undefined) continue
	await sqliteDriverLoaders[driver]().then(
		() => DRIVERS.push(driver),
		() => {}
	)
}

describe.each(DRIVERS)('the file of a store (%s)', driver => {
	const load = sqliteDriverLoaders[driver]
	const loadDriver = async () => (await load()) as unknown as DatabaseClass
	/** Replaces the driver by one that misbehaves. */
	const useDriver = (Database: DatabaseClass) => Object.assign(sqliteDriverLoaders, { [driver]: async () => Database })

	let dir: string
	const stores: AuthStore[] = []
	const file = (name = 'store.db') => join(dir, name)
	const openStore = async (dbPath = file(), options: Partial<SqliteAuthStoreOptions> = {}) => {
		const store = await openSqliteAuthStore({ dbPath, driver, logger: silent, ...options })
		stores.push(store)
		return store
	}

	/** Pairs an account, and closes it again. */
	const save = async (store: AuthStore, id: string, user: string) => {
		const { state, saveCreds, close } = await store.account(id)
		pair(state.creds, `${user}:1@s.whatsapp.net`, `9${user}:1@lid`)
		await saveCreds()
		await close()
	}

	const idsIn = async (store: AuthStore) => (await store.listAccounts()).map(({ id }) => id)

	beforeEach(async () => {
		dir = await fs.mkdtemp(join(tmpdir(), 'auth-store-open-'))
	})
	afterEach(async () => {
		Object.assign(sqliteDriverLoaders, { [driver]: load })
		await Promise.all(stores.splice(0).map(store => store.close()))
		await fs.rm(dir, { recursive: true, force: true })
	})

	it('can be open in two stores', async () => {
		const [one, two] = await Promise.all([openStore(), openStore()])
		await Promise.all([save(one, 'a', '111'), save(two, 'b', '222')])
		expect([await idsIn(one), await idsIn(two)]).toEqual([
			['a', 'b'],
			['a', 'b']
		])
	})

	it.each(['a link', 'a link made before the file', 'other letter case'])('can be opened through %s', async kind => {
		if (process.platform === 'win32') return
		const other = kind === 'other letter case' ? file('STORE.db') : file('link.db')
		if (kind === 'a link') await fs.writeFile(file(), '')
		if (other === file('link.db')) await fs.symlink(file(), other)
		const [one, two] = [await openStore(), await openStore(other)]
		await save(one, 'a', '111')
		await save(two, 'b', '222')
		await one.close()
		await save(two, 'c', '333')
		await two.close()

		// on a file system that tells letter case apart, these are two files
		const isOneFile = readdirSync(dir).filter(name => /^store\.db$/i.test(name)).length === 1
		expect(await idsIn(await openStore())).toEqual(isOneFile ? ['a', 'b', 'c'] : ['a'])
		expect(await idsIn(await openStore(other))).toEqual(isOneFile ? ['a', 'b', 'c'] : ['b', 'c'])
	})

	it('is waited for when another process is creating it', async () => {
		let refusals = 3
		class Contended extends (await loadDriver()) {
			override exec(sql: string) {
				// SQLite answers this at once instead of waiting for `busy_timeout`
				if (sql.includes('journal_mode') && refusals-- > 0) throw new Error('database is locked')
				return super.exec(sql)
			}
		}
		useDriver(Contended)
		await save(await openStore(), 'a', '111')
		expect(refusals).toBeLessThan(0)
	})

	it('is closed again when it cannot be used', async () => {
		let closed = 0
		class Faulty extends (await loadDriver()) {
			override exec(sql: string) {
				if (sql.includes('foreign_keys')) throw new Error('disk I/O error')
				return super.exec(sql)
			}

			override close(...args: []) {
				closed++
				super.close(...args)
			}
		}
		useDriver(Faulty)
		await expect(openStore()).rejects.toThrow('disk I/O error')
		expect(closed).toBe(1)
	})

	it('is closed again when it is that of another store', async () => {
		const old = await useSqliteAuthState({ dbPath: file(), driver })
		await old.saveCreds()
		await old.close()
		await expect(openStore()).rejects.toThrow('importAccount()')
		const again = await useSqliteAuthState({ dbPath: file(), driver })
		await again.saveCreds()
		await again.close()
	})

	it.each([
		'',
		'   ',
		'x.db ',
		' x.db',
		'file:',
		'file:x.db',
		'FILE:?cache=private',
		':MEMORY:',
		'x\0.db',
		'x\ud800.db'
	])('cannot have the path %j', async dbPath => {
		let opened = 0
		useDriver(
			class {
				constructor() {
					opened++
				}
			} as unknown as DatabaseClass
		)
		await expect(openStore(dbPath)).rejects.toThrow(/`dbPath` must/)
		expect(opened).toBe(0)
	})

	const settingsOf = (db: NodeSqliteDatabase) => ({
		...(db.prepare('PRAGMA synchronous').get() as { synchronous: number }),
		...(db.prepare('PRAGMA fullfsync').get() as { fullfsync: number })
	})
	const NORMAL = { synchronous: 1, fullfsync: 0 }
	const FULL = { synchronous: 2, fullfsync: 1 }

	/** Gives the settings of the connection that is opened next, now and at each of its commits. */
	const watchSettings = async () => {
		const watched = { now: (): object => ({}), commits: [] as object[] }
		class Watched extends (await loadDriver()) {
			override exec(sql: string) {
				watched.now = () => settingsOf(this)
				if (sql === 'COMMIT') watched.commits.push(settingsOf(this))
				return super.exec(sql)
			}

			override prepare(sql: string) {
				const statement = super.prepare(sql)
				if (!sql.startsWith('INSERT INTO') || !sql.includes('FROM baileys_sql_accounts')) return statement
				const db = this
				return new Proxy(statement, {
					get(target, prop) {
						const value = Reflect.get(target, prop, target)
						if (typeof value !== 'function') return value
						return (...args: unknown[]) => {
							if (prop === 'run' || prop === 'all') watched.commits.push(settingsOf(db))
							return (value as (...a: unknown[]) => unknown).apply(target, args)
						}
					}
				})
			}
		}
		useDriver(Watched)
		return watched
	}

	it.each([
		['by default', {}, NORMAL],
		["with 'normal'", { synchronous: 'normal' }, NORMAL],
		["with 'full'", { synchronous: 'full' }, FULL]
	] as const)('is written %s as it should be, also after a new device', async (_, options, expected) => {
		const watched = await watchSettings()
		const store = await openStore(file(), options)
		expect(watched.now()).toEqual(expected)
		const { state, saveCreds } = await store.account('a')
		await saveCreds()
		expect(watched.commits.at(-1)).toEqual(expected)

		pair(state.creds, '111:1@s.whatsapp.net', '9111:1@lid')
		const { keyId } = state.creds.signedPreKey
		// a column refuses it
		state.creds.signedPreKey.keyId = 0x1000000
		const error: unknown = await saveCreds().catch((error: unknown) => error)
		expect(error).toMatchObject({ message: expect.stringContaining('CHECK constraint failed') })
		expect(watched.now()).toEqual(expected)

		state.creds.signedPreKey.keyId = keyId
		await saveCreds()
		expect(watched.commits.at(-1)).toEqual(FULL)
		expect(watched.now()).toEqual(expected)
		await state.keys.set({ 'device-list': { '222': ['0'] } })
		expect(watched.commits.at(-1)).toEqual(expected)
	})

	it.each([undefined, 'normal', 'full'] as const)(
		'keeps its journal mode when it is not WAL, with `synchronous` %s',
		async synchronous => {
			const Database = await loadDriver()
			const db = new Database(file())
			db.exec('PRAGMA journal_mode = DELETE')
			db.exec('CREATE TABLE other (id INTEGER)')
			const own = settingsOf(db)
			db.close()

			const watched = await watchSettings()
			const store = await openStore(file(), { synchronous })
			expect(watched.now()).toEqual(synchronous === 'full' ? FULL : own)
			await save(store, 'a', '111')
			expect(watched.now()).toEqual(synchronous === 'full' ? FULL : own)
			await store.close()
			const again = new Database(file())
			expect(again.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'delete' })
			again.close()
		}
	)

	it.each(['FULL', 'off', '', 2, true, null])('is not made with `synchronous` %j', async synchronous => {
		const options = { synchronous } as unknown as Partial<SqliteAuthStoreOptions>
		await expect(openStore(file(), options)).rejects.toThrow("`synchronous` must be 'normal' or 'full'")
		expect(readdirSync(dir)).toEqual([])
	})

	it('does not leave a WAL file capped below its autocheckpoint size', async () => {
		let checked: { limit: number; walTarget: number } | undefined
		class Watched extends (await loadDriver()) {
			override exec(sql: string) {
				const result = super.exec(sql)
				const { journal_size_limit: limit } = this.prepare('PRAGMA journal_size_limit').get() as {
					journal_size_limit: number
				}
				const { wal_autocheckpoint: pages } = this.prepare('PRAGMA wal_autocheckpoint').get() as {
					wal_autocheckpoint: number
				}
				const { page_size: pageSize } = this.prepare('PRAGMA page_size').get() as { page_size: number }
				checked = { limit, walTarget: 32 + pages * (24 + pageSize) }
				return result
			}
		}
		useDriver(Watched)
		const store = await openStore()
		expect(checked).toBeDefined()
		expect(checked!.limit < 0 || checked!.limit >= checked!.walTarget).toBe(true)
		await store.close()
	})

	it('is not there with :memory:, which keeps nothing', async () => {
		const store = await openStore(':memory:')
		await save(store, 'a', '111')
		expect(await idsIn(store)).toEqual(['a'])
		await store.close()
		expect(await idsIn(await openStore(':memory:'))).toEqual([])
	})
})
