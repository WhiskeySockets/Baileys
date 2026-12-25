/**
 * Safety tests of `useSqliteAuthState`: what a user could lose when they
 * upgrade, roll back, share a database or move an account into one.
 */
import { jest } from '@jest/globals'
import { spawn } from 'child_process'
import { existsSync, promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { proto } from 'protococktail'
import type { SignalDataSet, SignalDataTypeMap } from '../../Types'
import { BufferJSON } from '../../Utils/generics'
import {
	type BunSqliteDatabase,
	deleteSqliteAuthStateAccount,
	listSqliteAuthStateAccounts,
	migrateSqliteAuthStateToShared,
	type NodeSqliteDatabase,
	type SqliteAuthStateDriver,
	sqliteDriverLoaders,
	useSqliteAuthState
} from '../../Utils/use-sqlite-auth-state'

const isBun = process.versions.bun !== undefined
const available = (driver: 'node:sqlite' | 'bun:sqlite') =>
	sqliteDriverLoaders[driver]().then(
		() => true,
		() => false
	)
const DRIVERS: SqliteAuthStateDriver[] = [
	...(isBun ? [] : ['better-sqlite3' as const]),
	...((await available('node:sqlite')) ? ['node:sqlite' as const] : []),
	...((await available('bun:sqlite')) ? ['bun:sqlite' as const] : [])
]

/** Opens a handle the way an application would, outside Baileys. */
const openRaw = async (driver: SqliteAuthStateDriver, path: string) => {
	const Database = (await sqliteDriverLoaders[driver]()) as new (path: string) => NodeSqliteDatabase
	const db = new Database(path)
	return {
		db,
		row: (sql: string, ...params: unknown[]) => db.prepare(sql).get(...params) as Record<string, unknown>,
		close: () => (driver === 'bun:sqlite' ? (db as unknown as BunSqliteDatabase).close(true) : db.close())
	}
}

const bytes = (fill: number, length = 32) => Buffer.alloc(length, fill)

/** One record of every type Baileys stores. */
const everyType = (): SignalDataSet => ({
	'pre-key': { '1': { public: bytes(1), private: bytes(2) } },
	session: { 'peer_1.0': bytes(3, 900) },
	'sender-key': { 'group@g.us::peer::0': bytes(4, 300) },
	'sender-key-memory': { 'group@g.us': { 'peer:1@lid': true } },
	'app-state-sync-key': {
		key: proto.Message.AppStateSyncKeyData.fromObject({ keyData: bytes(5), timestamp: 1_700_000_000 })
	},
	'app-state-sync-version': {
		regular: { version: 2, hash: bytes(6, 128), indexValueMap: { a: { valueMac: bytes(7) } } }
	},
	'lid-mapping': { '123': '456' },
	'device-list': { '123': ['0', '7'] },
	tctoken: { 'peer@lid': { token: bytes(8), timestamp: '1700000000', senderTimestamp: 1_700_000_001 } },
	'identity-key': { 'peer_1.0': bytes(9, 33) },
	'message-secret': { 'chat:id': { secret: bytes(10), timestampS: 1_700_000_000 } }
})

const comparable = (value: unknown) => JSON.parse(JSON.stringify(value, BufferJSON.replacer))

describe.each(DRIVERS)('useSqliteAuthState safety (%s)', driver => {
	let dir: string
	const file = (name: string) => join(dir, name)

	beforeEach(async () => {
		dir = await fs.mkdtemp(join(tmpdir(), 'baileys-sqlite-safety-'))
	})

	afterEach(async () => {
		await fs.rm(dir, { recursive: true, force: true })
	})

	// better-sqlite3 sees a URI as a file name, and so does the SQLite of Bun on Linux
	const itWithUris = driver === 'node:sqlite' ? it : it.skip

	it('writes per-account rows that every older version can read, so a rollback keeps all keys', async () => {
		const data = everyType()
		const store = await useSqliteAuthState({ dbPath: file('a.db'), driver })
		await store.saveCreds()
		await store.state.keys.set(data)
		store.close()

		// how 7.3.0 and earlier read a row
		const raw = await openRaw(driver, file('a.db'))
		for (const type of Object.keys(data) as (keyof SignalDataTypeMap)[]) {
			for (const [id, value] of Object.entries(data[type]!)) {
				const { value: stored } = raw.row('SELECT value FROM signal_keys WHERE type = ? AND id = ?', type, id)
				expect({ type, storage: typeof stored }).toEqual({ type, storage: 'string' })
				expect(comparable(JSON.parse(stored as string, BufferJSON.reviver))).toEqual(comparable(value))
			}
		}

		raw.close()
	})

	it('commits each account on its own, so a failed write of one never undoes another', async () => {
		const raw = await openRaw(driver, file('shared.db'))
		const open = (accountId: string) => useSqliteAuthState({ dbPath: 'unused', database: raw.db, accountId })
		const [a, b] = [await open('a'), await open('b')]
		raw.db.exec(
			"CREATE TRIGGER fail BEFORE INSERT ON account_signal_keys WHEN NEW.id = 'bad' BEGIN SELECT RAISE(ABORT, 'bad row'); END"
		)

		const [first, bad, second] = await Promise.allSettled([
			b.state.keys.set({ session: { before: bytes(1) } }),
			a.state.keys.set({ session: { good: bytes(2), bad: bytes(3) } }),
			b.state.keys.set({ session: { after: bytes(4) } })
		])

		expect([first.status, bad.status, second.status]).toEqual(['fulfilled', 'rejected', 'fulfilled'])
		expect(Object.keys(await b.state.keys.get('session', ['before', 'after'])).sort()).toEqual(['after', 'before'])
		expect(await a.state.keys.get('session', ['good', 'bad'])).toEqual({})
		raw.close()
	})

	it('refuses reads and writes after close(), so an old socket cannot overwrite a new login', async () => {
		const open = () => useSqliteAuthState({ dbPath: file('shared.db'), accountId: 'a', driver })
		const other = await useSqliteAuthState({ dbPath: file('shared.db'), accountId: 'b', driver })
		const old = await open()
		old.state.creds.advSecretKey = 'old login'
		await old.saveCreds()
		old.close()
		await deleteSqliteAuthStateAccount({ dbPath: file('shared.db'), accountId: 'a', driver })

		const paired = await open()
		paired.state.creds.advSecretKey = 'new login'
		await paired.saveCreds()

		await expect(old.saveCreds()).rejects.toThrow(/closed/)
		await expect(old.state.keys.set({ session: { late: bytes(1) } })).rejects.toThrow(/closed/)
		await expect(old.state.keys.get('session', ['late'])).rejects.toThrow(/closed/)
		await expect((async () => old.state.keys.clear!())()).rejects.toThrow(/closed/)
		await expect(old.state.keys.listIds!('session')[Symbol.asyncIterator]().next()).rejects.toThrow(/closed/)
		paired.close()

		const reopened = await open()
		expect(reopened.state.creds.advSecretKey).toBe('new login')
		expect(await reopened.state.keys.get('session', ['late'])).toEqual({})
		reopened.close()
		other.close()
	})

	it('gives the error of the driver after the close() of an own file, as before', async () => {
		const { state, saveCreds, close } = await useSqliteAuthState({ dbPath: file('own.db'), driver })
		await saveCreds()
		close()
		for (const call of [() => saveCreds(), () => state.keys.get('session', ['a'])]) {
			const error: Error = await (async () => call())().then(
				() => new Error('did not reject'),
				err => err
			)
			expect(error.message).not.toMatch(/did not reject|auth state is closed/)
		}
	})

	it('keeps two files apart whose paths only look the same', async () => {
		await fs.mkdir(file('real/sub'), { recursive: true })
		await fs.symlink(file('real/sub'), file('link'), 'junction')
		// the system follows the link before it goes up, so this is real/shared.db; `join` would hide that
		const linked = `${dir}/link/../shared.db`
		const open = (dbPath: string) => useSqliteAuthState({ dbPath, accountId: 'a', driver })
		const first = await open(linked)
		const second = await open(file('shared.db'))
		await first.state.keys.set({ session: { 'peer_1.0': bytes(1) } })
		// Windows goes up first, and then both are the same file
		const isSame = !existsSync(file('real/shared.db'))
		expect(isSame).toBe(process.platform === 'win32')
		expect(Object.keys(await second.state.keys.get('session', ['peer_1.0']))).toHaveLength(isSame ? 1 : 0)
		first.close()
		second.close()
	})

	it('opens the new file when another one took the place of the open one', async () => {
		if (process.platform === 'win32') return
		const open = () => useSqliteAuthState({ dbPath: file('shared.db'), accountId: 'a', driver })
		const old = await open()
		await old.state.keys.set({ session: { 'peer_1.0': bytes(1) } })
		await fs.rename(file('shared.db'), file('old.db'))
		for (const end of ['-wal', '-shm']) await fs.rm(file(`shared.db${end}`), { force: true })
		const store = await open()
		expect(await store.state.keys.get('session', ['peer_1.0'])).toEqual({})
		store.close()
		old.close()
	})

	it.each(['x\ud800', '\udc00', 'a\0b'])('refuses %j as an account ID, which SQLite would change', async accountId => {
		const dbPath = file('shared.db')
		const own = await useSqliteAuthState({ dbPath: file('own.db'), driver })
		await own.saveCreds()
		own.close()
		const calls = [
			() => useSqliteAuthState({ dbPath, accountId, driver }),
			() => deleteSqliteAuthStateAccount({ dbPath, accountId, driver }),
			() => migrateSqliteAuthStateToShared({ fromDbPath: file('own.db'), toDbPath: dbPath, accountId, driver })
		]
		for (const call of calls) await expect(call()).rejects.toThrow(/valid Unicode/)
		expect(existsSync(dbPath)).toBe(false)
	})

	it.each([undefined, 'konto-ü-😀'])('lists all IDs with a NUL character (account %s)', async accountId => {
		const store = await useSqliteAuthState({ dbPath: file('nul.db'), accountId, driver })
		// more than one page, and all of them start the same
		const ids = Array.from({ length: 600 }, (_, i) => `a\0${i}`)
		await store.state.keys.set({ session: Object.fromEntries(ids.map(id => [id, bytes(1)])) })
		for (const list of [store.state.keys.listIds!('session'), store.state.keys.list!('session')]) {
			const listed: unknown[] = []
			for await (const entry of list as AsyncIterable<unknown>) {
				listed.push(entry)
				// it once went on for ever
				if (listed.length > ids.length) break
			}

			expect(listed).toHaveLength(ids.length)
		}

		store.close()
	})

	it.each([undefined, 'a'])(
		'reads many records at once with a NUL character in one ID (account %s)',
		async accountId => {
			const store = await useSqliteAuthState({ dbPath: file('nul.db'), driver, accountId })
			await store.state.keys.set({ session: { n: bytes(1), 'n\0tail': bytes(2) } })
			for (const count of [5, 6, 70]) {
				const others = Array.from({ length: count }, (_, i) => `missing-${i}`)
				const found = await store.state.keys.get('session', ['n', 'n\0tail', ...others])
				expect(comparable(found)).toEqual(comparable({ n: bytes(1), 'n\0tail': bytes(2) }))
			}

			store.close()
		}
	)

	itWithUris('lists and deletes the accounts of a database given as a URI', async () => {
		const path = file('with space.db')
		const dbPath = `file:${path.replace(/ /g, '%20')}?mode=rwc`
		const store = await useSqliteAuthState({ dbPath, driver, accountId: 'a' })
		await store.saveCreds()
		expect(await listSqliteAuthStateAccounts({ dbPath, driver })).toEqual(['a'])
		store.close()
		expect(await listSqliteAuthStateAccounts({ dbPath })).toEqual(['a'])
		expect(await deleteSqliteAuthStateAccount({ dbPath, driver, accountId: 'a' })).toBe(true)
		expect(await listSqliteAuthStateAccounts({ dbPath: path, driver })).toEqual([])
	})

	it('opens the file only a few times when many accounts start together', async () => {
		const load = sqliteDriverLoaders[driver]
		const Database = (await load()) as new (path: string) => NodeSqliteDatabase
		let open = 0
		let most = 0
		class Counted extends Database {
			constructor(path: string) {
				super(path)
				most = Math.max(most, ++open)
			}

			override close(...args: []) {
				open--
				super.close(...args)
			}
		}

		sqliteDriverLoaders[driver] = (async () => Counted) as never
		try {
			const stores = await Promise.all(
				Array.from({ length: 50 }, (_, i) => useSqliteAuthState({ dbPath: file('many.db'), accountId: `${i}`, driver }))
			)
			expect(most).toBeLessThanOrEqual(2)
			for (const { close } of stores) close()
			expect(open).toBe(0)
		} finally {
			sqliteDriverLoaders[driver] = load as never
		}
	})

	describe('migrateSqliteAuthStateToShared', () => {
		const shared = () => file('shared.db')
		const migrate = (from: string, accountId = 'a') =>
			migrateSqliteAuthStateToShared({ fromDbPath: file(from), toDbPath: shared(), accountId, driver })
		const seed = async (name: string, secret: string) => {
			const store = await useSqliteAuthState({ dbPath: file(name), driver })
			store.state.creds.advSecretKey = secret
			await store.saveCreds()
			await store.state.keys.set(everyType())
			store.close()
		}

		const loginOf = async (accountId: string) => {
			const store = await useSqliteAuthState({ dbPath: shared(), accountId, driver })
			const { advSecretKey } = store.state.creds
			store.close()
			return advSecretKey
		}

		const expectSameInBoth = async (saved?: unknown) => {
			const data = everyType()
			const creds: unknown[] = saved ? [saved] : []
			for (const opts of [{ dbPath: file('source.db') }, { dbPath: shared(), accountId: 'a' }]) {
				const store = await useSqliteAuthState({ ...opts, driver })
				expect(store.state.creds.advSecretKey).toBe('login')
				creds.push(comparable(store.state.creds))
				for (const type of Object.keys(data) as (keyof SignalDataTypeMap)[]) {
					const ids = Object.keys(data[type]!)
					expect(comparable(await store.state.keys.get(type, ids))).toEqual(comparable(data[type]))
				}

				store.close()
			}

			for (const other of creds) expect(other).toEqual(creds[0])
		}

		it('moves every record type and leaves the source as it was', async () => {
			await seed('source.db', 'login')
			expect(await migrate('source.db')).toEqual({ migrated: true, keys: 11 })
			await expectSameInBoth()
		})

		it('fails on a missing or empty source without creating it or touching the destination', async () => {
			await seed('source.db', 'login')
			await migrate('source.db')
			await expect(migrate('typo.db')).rejects.toThrow(/typo\.db/)
			expect(existsSync(file('typo.db'))).toBe(false)

			const raw = await openRaw(driver, file('empty.db'))
			raw.db.exec('CREATE TABLE unrelated (a)')
			raw.close()
			await expect(migrate('empty.db', 'new')).rejects.toThrow(/no credentials/)
			expect(await loginOf('a')).toBe('login')
			expect(await listSqliteAuthStateAccounts({ dbPath: shared(), driver })).toEqual(['a'])
		})

		it('copies nothing when an ID has a NUL character, as it could be cut off', async () => {
			await seed('source.db', 'login')
			const store = await useSqliteAuthState({ dbPath: file('source.db'), driver })
			await store.state.keys.set({ session: { 'a\0b': bytes(1) } })
			store.close()
			await expect(migrate('source.db')).rejects.toThrow(/NUL character/)
			expect(existsSync(shared())).toBe(false)
		})

		it('copies an account from a file that saves text as UTF-16', async () => {
			const { db } = await openRaw(driver, file('source.db'))
			db.exec("PRAGMA encoding = 'UTF-16le'")
			const store = await useSqliteAuthState({ dbPath: '', database: db })
			store.state.creds.advSecretKey = 'login'
			await store.saveCreds()
			await store.state.keys.set(everyType())
			const saved = comparable(store.state.creds)
			store.close()
			expect(await migrate('source.db')).toEqual({ migrated: true, keys: 11 })
			await expectSameInBoth(saved)
		})

		// only node:sqlite reads URIs everywhere; better-sqlite3, and Bun on Linux, make a file with this name
		const inMemory = [':memory:', '', ...(driver === 'node:sqlite' ? ['file:copy?mode=memory&cache=shared'] : [])]
		it.each(inMemory)('refuses %j as the destination, where the copy would be gone at once', async toDbPath => {
			await seed('source.db', 'login')
			const fromDbPath = file('source.db')
			await expect(migrateSqliteAuthStateToShared({ fromDbPath, toDbPath, accountId: 'a', driver })).rejects.toThrow(
				/toDbPath/
			)
		})

		it('never says to delete the file when the account was copied inside it', async () => {
			await seed('shared.db', 'login')
			await migrate('shared.db')
			const own = await useSqliteAuthState({ dbPath: shared(), driver })
			await own.state.keys.set({ session: { 'peer_1.0': bytes(88) } })
			own.close()
			const error: Error = await migrate('shared.db').then(
				() => new Error('did not throw'),
				err => err
			)
			expect(error.message).toMatch(/deleteSqliteAuthStateAccount/)
			expect(error.message).not.toMatch(/file can be deleted/)
		})

		it('can run again after it finished, without undoing what the account did since', async () => {
			await seed('source.db', 'login')
			await migrate('source.db')
			const store = await useSqliteAuthState({ dbPath: shared(), accountId: 'a', driver })
			await store.state.keys.set({ session: { 'peer_1.0': bytes(77) } })
			expect(await migrate('source.db')).toEqual({ migrated: false, keys: 0 })
			expect(comparable(await store.state.keys.get('session', ['peer_1.0']))).toEqual(
				comparable({ 'peer_1.0': bytes(77) })
			)
			store.close()
		})

		it('refuses to run again when the own file was used in the meantime', async () => {
			await seed('source.db', 'login')
			await migrate('source.db')

			// back to the own file, where the sessions move on
			const own = await useSqliteAuthState({ dbPath: file('source.db'), driver })
			await own.state.keys.set({ session: { 'peer_1.0': bytes(88) } })
			own.close()
			await expect(migrate('source.db')).rejects.toThrow(/deleteSqliteAuthStateAccount/)

			await deleteSqliteAuthStateAccount({ dbPath: shared(), accountId: 'a', driver })
			expect(await migrate('source.db')).toEqual({ migrated: true, keys: 11 })
			const store = await useSqliteAuthState({ dbPath: shared(), accountId: 'a', driver })
			expect(comparable(await store.state.keys.get('session', ['peer_1.0']))).toEqual(
				comparable({ 'peer_1.0': bytes(88) })
			)
			// saving the credentials does not make the copy look like another one
			store.state.creds.nextPreKeyId = 99
			await store.saveCreds()
			store.close()
			expect(await migrate('source.db')).toEqual({ migrated: false, keys: 0 })
		})

		it('refuses to run again when only the credentials of the own file changed', async () => {
			await seed('source.db', 'login')
			await migrate('source.db')
			const own = await useSqliteAuthState({ dbPath: file('source.db'), driver })
			own.state.creds.nextPreKeyId = 99
			await own.saveCreds()
			own.close()
			await expect(migrate('source.db')).rejects.toThrow(/deleteSqliteAuthStateAccount/)
		})

		it('refuses a login that got into the shared file another way', async () => {
			await seed('source.db', 'login')
			const own = await useSqliteAuthState({ dbPath: file('source.db'), driver })
			const store = await useSqliteAuthState({ dbPath: shared(), accountId: 'a', driver })
			Object.assign(store.state.creds, own.state.creds)
			await store.saveCreds()
			store.close()
			own.close()
			await expect(migrate('source.db')).rejects.toThrow(/deleteSqliteAuthStateAccount/)
		})

		it('refuses an accountId another login already uses', async () => {
			await seed('source.db', 'login')
			await seed('other.db', 'other login')
			await migrate('source.db')
			await expect(migrate('other.db')).rejects.toThrow(/another login/)
			expect(await loginOf('a')).toBe('login')
		})

		it('treats an accountId as data, not as SQL', async () => {
			await seed('source.db', 'login')
			const ids = ["x' OR '1'='1", '"; DROP TABLE account_creds; --', '%', 'A', 'a']
			for (const id of ids) await migrate('source.db', id)
			await deleteSqliteAuthStateAccount({ dbPath: shared(), accountId: ids[0]!, driver })
			await deleteSqliteAuthStateAccount({ dbPath: shared(), accountId: '%', driver })
			expect(await listSqliteAuthStateAccounts({ dbPath: shared(), driver })).toEqual([ids[1], 'A', 'a'].sort())
		})
	})

	it('does not create a database when listing or deleting accounts of a missing one', async () => {
		expect(await listSqliteAuthStateAccounts({ dbPath: file('none.db'), driver })).toEqual([])
		expect(await deleteSqliteAuthStateAccount({ dbPath: file('none.db'), accountId: 'a', driver })).toBe(false)
		expect(existsSync(file('none.db'))).toBe(false)
	})

	it('keeps the settings of a handle the caller opened, and leaves it open when loading fails', async () => {
		const raw = await openRaw(driver, file('mine.db'))
		raw.db.exec('PRAGMA busy_timeout = 30000; PRAGMA cache_size = -20000; PRAGMA wal_autocheckpoint = 50')
		await useSqliteAuthState({ dbPath: 'unused', database: raw.db })
		expect(Object.values(raw.row('PRAGMA busy_timeout'))).toEqual([30000])
		expect(Object.values(raw.row('PRAGMA cache_size'))).toEqual([-20000])
		expect(Object.values(raw.row('PRAGMA wal_autocheckpoint'))).toEqual([50])

		raw.db.exec("INSERT INTO creds VALUES ('__creds__', '{broken')")
		await expect(useSqliteAuthState({ dbPath: 'unused', database: raw.db })).rejects.toThrow()
		expect(Object.values(raw.row('SELECT 1'))).toEqual([1])
		raw.close()
	})

	it('gives an account the durability it asked for on a handle another account already uses', async () => {
		const raw = await openRaw(driver, file('mine.db'))
		const open = (accountId: string, synchronous?: 'normal' | 'full') =>
			useSqliteAuthState({ dbPath: 'unused', database: raw.db, accountId, synchronous })
		await open('a')
		expect(Object.values(raw.row('PRAGMA synchronous'))).toEqual([1])
		await open('b', 'full')
		expect(Object.values(raw.row('PRAGMA synchronous'))).toEqual([2])
		await open('c')
		expect(Object.values(raw.row('PRAGMA synchronous'))).toEqual([2])
		// the tables of a single account in the same file
		await useSqliteAuthState({ dbPath: 'unused', database: raw.db })
		expect(Object.values(raw.row('PRAGMA synchronous'))).toEqual([2])
		raw.close()
	})

	it('stops a listing when the state is closed', async () => {
		const store = await useSqliteAuthState({ dbPath: file('list.db'), driver })
		await store.state.keys.set({ session: { a: bytes(1), b: bytes(2) } })
		const lists = [store.state.keys.list!('session'), store.state.keys.listIds!('session')].map(list =>
			(list as AsyncIterable<unknown>)[Symbol.asyncIterator]()
		)
		for (const list of lists) expect((await list.next()).done).toBe(false)
		store.close()
		for (const list of lists) await expect(list.next()).rejects.toThrow('closed')
	})

	it('waits when another process is creating the same database', async () => {
		const load = sqliteDriverLoaders[driver]
		const Database = (await load()) as new (path: string) => NodeSqliteDatabase
		let refusals = 3
		class Contended extends Database {
			override exec(sql: string) {
				// SQLite answers this at once instead of waiting for `busy_timeout`
				if (sql.includes('journal_mode') && refusals-- > 0) throw new Error('database is locked')
				return super.exec(sql)
			}
		}

		sqliteDriverLoaders[driver] = (async () => Contended) as never
		try {
			const store = await useSqliteAuthState({ dbPath: file('new.db'), accountId: 'a', driver })
			await store.saveCreds()
			store.close()
			expect(await listSqliteAuthStateAccounts({ dbPath: file('new.db'), driver })).toEqual(['a'])
		} finally {
			sqliteDriverLoaders[driver] = load as never
		}
	})

	it('keeps the safest mode when accounts open one handle at the same time', async () => {
		const { db: database, row, close } = await openRaw(driver, file('one-handle.db'))
		await Promise.all([
			useSqliteAuthState({ dbPath: '', database, accountId: 'a', synchronous: 'full' }),
			useSqliteAuthState({ dbPath: '', database, accountId: 'b' })
		])
		expect(row('PRAGMA synchronous')).toEqual({ synchronous: 2 })
		close()
	})

	it('retries asynchronously without blocking the event loop or reordering writes when another process holds the lock', async () => {
		const dbPath = file('contended.db')
		const store = await useSqliteAuthState({ dbPath, driver })
		await store.saveCreds()

		// A separate process holds BEGIN IMMEDIATE until it is told to stop, so the
		// OS/SQLite lock is genuine across processes (not in-process shared cache).
		const holderScript = isBun
			? `
				const { Database } = require('bun:sqlite');
				const db = new Database(process.argv[1]);
				db.exec('BEGIN IMMEDIATE');
				db.exec("INSERT OR REPLACE INTO creds (key, value) VALUES ('__holder__', '1')");
				process.stdout.write('LOCKED\\n');
				process.stdin.once('data', () => { db.exec('COMMIT'); db.close(true); process.exit(); });
			`
			: `
				const Database = require('better-sqlite3');
				const db = new Database(process.argv[1]);
				db.exec('BEGIN IMMEDIATE');
				db.exec("INSERT OR REPLACE INTO creds (key, value) VALUES ('__holder__', '1')");
				process.stdout.write('LOCKED\\n');
				process.stdin.once('data', () => { db.exec('COMMIT'); db.close(); process.exit(); });
			`
		const child = spawn(process.execPath, ['-e', holderScript, dbPath], { stdio: ['pipe', 'pipe', 'pipe'] })
		let timer: ReturnType<typeof setInterval> | undefined
		try {
			await new Promise<void>((resolve, reject) => {
				let out = ''
				let err = ''
				child.stdout.on('data', chunk => {
					out += chunk.toString()
					if (out.includes('LOCKED')) resolve()
				})
				child.stderr.on('data', chunk => {
					err += chunk.toString()
				})
				child.on('exit', code => {
					if (!out.includes('LOCKED')) reject(new Error(`holder exited (${code}): ${err}`))
				})
				child.on('error', reject)
			})

			// If the writes blocked the event loop, this process could not tell the other one to stop.
			let ticks = 0
			timer = setInterval(() => {
				if (++ticks === 5) child.stdin.write('stop')
			}, 10)

			// Queue multiple overlapping writes against the same key while the lock is held.
			// Every write must succeed once the holder commits, and final state must reflect
			// exact FIFO call order (v3 after v2 after v1).
			store.state.creds.advSecretKey = 'after-lock'
			const writes = Promise.all([
				store.state.keys.set({ session: { 'peer.0': bytes(1) } }),
				store.state.keys.set({ session: { 'peer.0': bytes(2) } }),
				store.saveCreds(),
				store.state.keys.set({ session: { 'peer.0': bytes(3) } })
			])

			await writes
			expect(ticks).toBeGreaterThanOrEqual(5)

			const got = await store.state.keys.get('session', ['peer.0'])
			expect(Buffer.from(got['peer.0'] as Uint8Array)).toEqual(bytes(3))
			store.close()

			const reopened = await useSqliteAuthState({ dbPath, driver })
			expect(reopened.state.creds.advSecretKey).toBe('after-lock')
			const gotReopened = await reopened.state.keys.get('session', ['peer.0'])
			expect(Buffer.from(gotReopened['peer.0'] as Uint8Array)).toEqual(bytes(3))
			reopened.close()
		} finally {
			clearInterval(timer)
			child.kill()
			store.close()
		}
	})
})

const builtIn = DRIVERS.filter(driver => driver !== 'better-sqlite3')
const describeBuiltIn = builtIn.length ? describe : describe.skip
describeBuiltIn.each(builtIn.length ? builtIn : ['no built-in driver' as SqliteAuthStateDriver])(
	'a failed SQLite write that cannot be rolled back (%s)',
	driver => {
		let dir: string
		let failsNow = false
		const load = sqliteDriverLoaders[driver]
		beforeEach(async () => {
			dir = await fs.mkdtemp(join(tmpdir(), 'baileys-sqlite-rollback-'))
		})

		afterEach(async () => {
			Object.assign(sqliteDriverLoaders, { [driver]: load })
			await fs.rm(dir, { recursive: true, force: true })
		})

		/** The next write fails at its COMMIT, and so does the ROLLBACK after it. */
		const makeFaulty = async () => {
			const Database = (await load()) as new (path: string) => NodeSqliteDatabase
			return class extends Database {
				override exec(sql: string) {
					if (failsNow && sql === 'COMMIT') throw new Error('disk I/O error')
					if (failsNow && sql === 'ROLLBACK') {
						failsNow = false
						throw new Error('no rollback')
					}

					return super.exec(sql)
				}
			}
		}

		it.each([undefined, 'a'])('never reports a later write as saved (account %s)', async accountId => {
			const Faulty = await makeFaulty()
			Object.assign(sqliteDriverLoaders, { [driver]: async () => Faulty })
			const dbPath = join(dir, 'own.db')
			const store = await useSqliteAuthState({ dbPath, driver, accountId })
			await store.state.keys.set({ session: { before: bytes(1) } })
			failsNow = true
			await expect(store.state.keys.set({ session: { failed: bytes(2) } })).rejects.toThrow('disk I/O error')

			const closed = 'its SQLite connection was closed'
			await expect(store.state.keys.set({ session: { after: bytes(3) } })).rejects.toThrow(closed)
			await expect(store.saveCreds()).rejects.toThrow(closed)
			await expect(store.state.keys.get('session', ['before'])).rejects.toThrow(closed)

			// the file is free again, also for another account of it
			const next = await useSqliteAuthState({ dbPath, driver, accountId })
			await next.state.keys.set({ session: { next: bytes(4) } })
			store.close()
			const found = await next.state.keys.get('session', ['before', 'failed', 'after', 'next'])
			expect(Object.keys(found).sort()).toEqual(['before', 'next'])
			next.close()
		})

		it('rejects writes on a handle of the application until the application has rolled back', async () => {
			const Faulty = await makeFaulty()
			const database = new Faulty(join(dir, 'app.db'))
			const store = await useSqliteAuthState({ dbPath: 'unused', database, accountId: 'a' })
			failsNow = true
			await expect(store.state.keys.set({ session: { failed: bytes(1) } })).rejects.toThrow('disk I/O error')
			await expect(store.state.keys.set({ session: { after: bytes(2) } })).rejects.toThrow('Roll it back first')
			await expect(store.saveCreds()).rejects.toThrow('Roll it back first')

			database.exec('ROLLBACK')
			await store.state.keys.set({ session: { next: bytes(3) } })
			expect(Object.keys(await store.state.keys.get('session', ['failed', 'after', 'next']))).toEqual(['next'])
			store.close()
			database.close()
		})
	}
)

const describeTwoLibraries = !isBun && DRIVERS.length > 1 ? describe : describe.skip
describeTwoLibraries('two SQLite libraries in one process', () => {
	const pairs = [
		['node:sqlite', 'better-sqlite3'],
		['better-sqlite3', 'node:sqlite']
	] as const
	let dir: string
	const warnings: string[] = []
	const loaders = { ...sqliteDriverLoaders }
	/** The drivers that were loaded since the start of the test. */
	let loaded: SqliteAuthStateDriver[]

	beforeEach(async () => {
		dir = await fs.mkdtemp(join(tmpdir(), 'baileys-sqlite-libraries-'))
		warnings.length = 0
		// Jest gives a test its own `process`, which never gets the 'warning' event
		jest.spyOn(process, 'emitWarning').mockImplementation(((message: string, options?: { code?: string }) => {
			if (options?.code === 'BAILEYS_MIXED_SQLITE_LIBRARIES') warnings.push(message)
		}) as typeof process.emitWarning)
		loaded = []
		for (const driver of ['node:sqlite', 'better-sqlite3'] as const) {
			Object.assign(sqliteDriverLoaders, {
				[driver]: () => {
					loaded.push(driver)
					return loaders[driver]()
				}
			})
		}
	})

	afterEach(async () => {
		jest.restoreAllMocks()
		Object.assign(sqliteDriverLoaders, loaders)
		await fs.rm(dir, { recursive: true, force: true })
	})

	describe.each(pairs)('%s, then %s', (first, second) => {
		it('opens a file with the library of the handle the application passed, whatever path leads to it', async () => {
			const path = join(dir, 'shared.db')
			const raw = await openRaw(first, path)
			const a = await useSqliteAuthState({ dbPath: path, database: raw.db, accountId: 'a' })
			await fs.symlink(path, join(dir, 'link.db'))
			loaded = []
			for (const dbPath of [path, `${dir}/./shared.db`, join(dir, 'link.db')]) {
				const b = await useSqliteAuthState({ dbPath, driver: second, accountId: 'b' })
				await b.saveCreds()
				b.close()
				expect(await listSqliteAuthStateAccounts({ dbPath, driver: second })).toEqual(['b'])
				expect(await deleteSqliteAuthStateAccount({ dbPath, driver: second, accountId: 'b' })).toBe(true)
			}

			expect(new Set(loaded)).toEqual(new Set([first]))
			a.close()
			raw.close()

			// nothing has it open any more
			loaded = []
			expect(await listSqliteAuthStateAccounts({ dbPath: path, driver: second })).toEqual([])
			expect(loaded).toEqual([second])
			expect(warnings).toEqual([])
		})

		it.each([undefined, 'b'])('opens a file with the library of another state (account %s)', async accountId => {
			const path = join(dir, 'own.db')
			const a = await useSqliteAuthState({ dbPath: path, driver: first, accountId: 'a' })
			loaded = []
			const b = await useSqliteAuthState({ dbPath: path, driver: second, accountId })
			await Promise.all([a.saveCreds(), b.saveCreds()])
			expect(loaded).toEqual([first])
			a.close()
			b.close()
		})

		it('warns when the application passes handles of both, and deletes no account then', async () => {
			const path = join(dir, 'handles.db')
			const [one, two] = [await openRaw(first, path), await openRaw(second, path)]
			const a = await useSqliteAuthState({ dbPath: path, database: one.db, accountId: 'a' })
			await a.saveCreds()
			expect(warnings).toEqual([])
			const b = await useSqliteAuthState({ dbPath: path, database: two.db, accountId: 'b' })
			expect(warnings).toEqual([expect.stringContaining(`${first} and ${second}`)])

			const both = 'Two SQLite libraries have the same database open'
			await expect(deleteSqliteAuthStateAccount({ dbPath: path, accountId: 'a' })).rejects.toThrow(both)
			await expect(listSqliteAuthStateAccounts({ dbPath: path })).rejects.toThrow(both)
			a.close()
			b.close()
			two.close()
			expect(await deleteSqliteAuthStateAccount({ dbPath: path, accountId: 'a' })).toBe(true)
			one.close()
		})
	})
})
