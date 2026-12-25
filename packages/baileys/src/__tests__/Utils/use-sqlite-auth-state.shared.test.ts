/** `useSqliteAuthState` with `accountId`: several accounts in one file. */
import { existsSync, promises as fs, readdirSync, readFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { proto } from 'protococktail'
import type { SignalDataSet, SignalDataTypeMap } from '../../Types'
import { BufferJSON } from '../../Utils/generics'
import { migrateAuthState } from '../../Utils/migrate-auth-state'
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
const isWindows = process.platform === 'win32'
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

type DatabaseClass = new (path: string) => NodeSqliteDatabase
const loadDriver = async (driver: SqliteAuthStateDriver) => (await sqliteDriverLoaders[driver]()) as DatabaseClass

/** Opens a file the way an application would, outside Baileys. */
const openRaw = async (driver: SqliteAuthStateDriver, path: string) => {
	const db = new (await loadDriver(driver))(path)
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

type Store = Awaited<ReturnType<typeof useSqliteAuthState>>

const saveSession = (store: Store, id: string, fill: number) => store.state.keys.set({ session: { [id]: bytes(fill) } })
const firstByteOf = async (store: Store, id: string) => (await store.state.keys.get('session', [id]))[id]?.[0]

const expectEveryType = async (store: Store) => {
	const data = everyType()
	for (const type of Object.keys(data) as (keyof SignalDataTypeMap)[]) {
		const saved = await store.state.keys.get(type, Object.keys(data[type]!))
		expect(comparable(saved)).toEqual(comparable(data[type]))
	}
}

const collect = async (list: AsyncIterable<unknown>) => {
	const all: unknown[] = []
	for await (const entry of list) all.push(entry)
	return all
}

let dir: string
const file = (name: string) => join(dir, name)

beforeEach(async () => {
	dir = await fs.mkdtemp(join(tmpdir(), 'baileys-sqlite-shared-'))
})

afterEach(async () => {
	await fs.rm(dir, { recursive: true, force: true })
})

describe.each(DRIVERS)('useSqliteAuthState with accountId (%s)', driver => {
	const load = sqliteDriverLoaders[driver]
	afterEach(() => {
		Object.assign(sqliteDriverLoaders, { [driver]: load })
	})

	const shared = () => file('shared.db')
	const open = (accountId: string, dbPath = shared()) => useSqliteAuthState({ dbPath, accountId, driver })
	const openOwn = (dbPath: string) => useSqliteAuthState({ dbPath, driver })

	/** Replaces the driver by one that counts its open connections, or misbehaves. */
	const useDatabase = (Database: DatabaseClass) =>
		Object.assign(sqliteDriverLoaders, { [driver]: async () => Database })
	const countConnections = async () => {
		const count = { opened: 0, closed: 0 }
		class Counted extends (await loadDriver(driver)) {
			constructor(path: string) {
				super(path)
				count.opened++
			}

			override close(...args: []) {
				count.closed++
				super.close(...args)
			}
		}
		useDatabase(Counted)
		return count
	}

	it('keeps every record type of each account apart, also after the file was closed', async () => {
		const [a, b] = await Promise.all([open('a'), open('b')])
		a.state.creds.advSecretKey = 'login a'
		b.state.creds.advSecretKey = 'login b'
		await Promise.all([a.saveCreds(), b.saveCreds(), a.state.keys.set(everyType()), saveSession(b, 'peer_1.0', 99)])
		await expectEveryType(a)
		expect(await collect(b.state.keys.list!('session'))).toEqual([['peer_1.0', bytes(99)]])

		await b.state.keys.clear!()
		a.close()
		b.close()

		const [again, other] = [await open('a'), await open('b')]
		expect([again.state.creds.advSecretKey, other.state.creds.advSecretKey]).toEqual(['login a', 'login b'])
		await expectEveryType(again)
		expect(await collect(other.state.keys.listIds!('session'))).toEqual([])
		await again.state.keys.set({ session: { 'peer_1.0': null } })
		expect(await firstByteOf(again, 'peer_1.0')).toBeUndefined()
		again.close()
		other.close()
	})

	it('commits each account on its own, so a failed change of one never undoes another', async () => {
		const [a, b] = [await open('a'), await open('b')]
		const circular: Record<string, unknown> = {}
		circular.self = circular
		const raw = await openRaw(driver, shared())
		raw.db.exec(
			"CREATE TRIGGER fail BEFORE INSERT ON account_signal_keys WHEN NEW.id = 'bad' BEGIN SELECT RAISE(ABORT, 'bad row'); END"
		)
		raw.close()

		const results = await Promise.allSettled([
			saveSession(b, 'before', 1),
			a.state.keys.set({ session: { good: bytes(2), bad: bytes(3) } }),
			a.state.keys.set({ session: { good: bytes(2), other: circular as unknown as Uint8Array } }),
			saveSession(b, 'after', 4)
		])
		expect(results.map(({ status }) => status)).toEqual(['fulfilled', 'rejected', 'rejected', 'fulfilled'])
		expect([await firstByteOf(b, 'before'), await firstByteOf(b, 'after')]).toEqual([1, 4])
		expect(await a.state.keys.get('session', ['good', 'bad', 'other'])).toEqual({})
		a.close()
		b.close()
	})

	it('lists more than one page while records change', async () => {
		const [a, b] = [await open('a'), await open('b')]
		const ids = ['', ...Array.from({ length: 599 }, (_, i) => `id-${1000 + i}`)]
		await a.state.keys.set({ session: Object.fromEntries(ids.map(id => [id, bytes(1)])) })
		expect(await collect(a.state.keys.listIds!('session'))).toEqual(ids)

		const listed: string[] = []
		for await (const [id] of a.state.keys.list!('session')) {
			listed.push(id)
			// also the last record of a page, where the next one starts
			await a.state.keys.set({ session: { [id]: null } })
			await saveSession(b, id, 2)
		}

		expect(listed).toEqual(ids)
		expect(await collect(a.state.keys.listIds!('session'))).toEqual([])
		a.close()
		b.close()
	})

	describe('one connection', () => {
		it('is opened once for calls that come together, and closed with the last account', async () => {
			const count = await countConnections()
			const stores = await Promise.all(Array.from({ length: 50 }, (_, i) => open(`${i}`)))
			await Promise.all([...stores.map(store => store.saveCreds()), listSqliteAuthStateAccounts({ dbPath: shared() })])
			expect(count).toEqual({ opened: 1, closed: 0 })

			const last = stores.pop()!
			for (const store of stores) {
				store.close()
				store.close()
			}

			expect(count.closed).toBe(0)
			await saveSession(last, 'p', 1)
			last.close()
			last.close()
			expect(count).toEqual({ opened: 1, closed: 1 })

			const again = await open('49')
			expect(await firstByteOf(again, 'p')).toBe(1)
			again.close()
			expect(count).toEqual({ opened: 2, closed: 2 })
		})

		it('refuses everything after close(), so an old socket cannot overwrite a new login', async () => {
			const [old, other] = [await open('a'), await open('b')]
			await old.saveCreds()
			await saveSession(old, 'p', 1)
			const listing = old.state.keys.listIds!('session')[Symbol.asyncIterator]()
			old.close()
			await deleteSqliteAuthStateAccount({ dbPath: shared(), accountId: 'a', driver })
			const paired = await open('a')
			paired.state.creds.advSecretKey = 'new login'
			await paired.saveCreds()

			for (const call of [
				() => old.saveCreds(),
				() => saveSession(old, 'late', 1),
				() => old.state.keys.get('session', ['late']),
				async () => old.state.keys.clear!(),
				async () => listing.next()
			]) {
				await expect(call()).rejects.toThrow('This SQLite auth state is closed')
			}

			paired.close()
			const again = await open('a')
			expect(again.state.creds.advSecretKey).toBe('new login')
			expect(await firstByteOf(again, 'late')).toBeUndefined()
			again.close()
			other.close()
		})

		it('gives everyone who waits the error of a failed opening, and tries again after it', async () => {
			await fs.mkdir(file('folder'))
			const results = await Promise.allSettled([open('a', file('folder')), open('b', file('folder'))])
			expect(results.map(({ status }) => status)).toEqual(['rejected', 'rejected'])

			await fs.rmdir(file('folder'))
			const store = await open('a', file('folder'))
			await store.saveCreds()
			store.close()
		})

		it('closes when the credentials of the only account are damaged', async () => {
			const store = await open('a')
			await store.saveCreds()
			store.close()
			const raw = await openRaw(driver, shared())
			raw.db.exec("UPDATE account_creds SET value = '{broken'")
			raw.close()

			const count = await countConnections()
			await expect(open('a')).rejects.toThrow()
			expect(count).toEqual({ opened: 1, closed: 1 })
		})

		it('is found by every path to the file', async () => {
			if (isWindows) return
			const count = await countConnections()
			const first = await open('a')
			await saveSession(first, 'p', 1)
			await fs.symlink(shared(), file('symlink.db'))
			await fs.link(shared(), file('hardlink.db'))
			await fs.mkdir(file('real'))
			await fs.symlink(file('real'), file('folder'))
			for (const path of [file('symlink.db'), file('hardlink.db'), `${dir}/folder/../shared.db`]) {
				const store = await open('a', path)
				expect(await firstByteOf(store, 'p')).toBe(1)
				store.close()
			}

			expect(count.opened).toBe(1)
			first.close()
		})

		it.each([
			['deleted', false],
			['replaced', true]
		])('is not joined after the file was %s', async (_, replace) => {
			// Windows doesn't allow this for an open file
			if (isWindows) return
			const backup = await open('a', file('backup.db'))
			await saveSession(backup, 'p', 7)
			backup.close()

			const old = await open('a')
			await saveSession(old, 'p', 1)
			for (const end of ['', '-wal', '-shm']) await fs.rm(`${shared()}${end}`, { force: true })
			if (replace) await fs.copyFile(file('backup.db'), shared())
			const before = readdirSync(dir).sort()

			await expect(open('a')).rejects.toThrow(/was moved, replaced or deleted/)
			await expect(open('b')).rejects.toThrow(/was moved, replaced or deleted/)
			expect(readdirSync(dir).sort()).toEqual(before)

			old.close()
			const fresh = await open('a')
			expect(await firstByteOf(fresh, 'p')).toBe(replace ? 7 : undefined)
			fresh.close()
		})

		it('is not opened under the new name of a moved file', async () => {
			if (isWindows) return
			const count = await countConnections()
			const store = await open('a')
			await saveSession(store, 'p', 1)
			await fs.rename(shared(), file('moved.db'))
			await expect(open('a', file('moved.db'))).rejects.toThrow(/was moved/)
			await expect(openOwn(file('moved.db'))).rejects.toThrow(/holds several accounts/)
			expect(count.opened).toBe(1)
			store.close()
		})

		it('waits for the disk on every change once one account asks for it', async () => {
			const settings: string[] = []
			class Recorded extends (await loadDriver(driver)) {
				override exec(sql: string) {
					if (/PRAGMA (synchronous|fullfsync)/.test(sql)) settings.push(sql.replace('PRAGMA ', ''))
					return super.exec(sql)
				}
			}
			useDatabase(Recorded)
			const own = await openOwn(file('own.db'))
			await own.saveCreds()
			own.close()
			settings.length = 0

			const a = await open('a')
			expect(settings.splice(0)).toEqual(['synchronous = NORMAL', 'fullfsync = 0'])
			const b = await useSqliteAuthState({ dbPath: shared(), accountId: 'b', driver, synchronous: 'full' })
			expect(settings.splice(0)).toEqual(['synchronous = FULL', 'fullfsync = 1'])
			const c = await open('c')
			expect(settings).toEqual([])
			// the copy waits for the disk, and must not change it back
			await migrateSqliteAuthStateToShared({
				fromDbPath: file('own.db'),
				toDbPath: shared(),
				accountId: 'd',
				driver
			})
			expect(settings.filter(sql => sql.startsWith('synchronous')).pop()).toBe('synchronous = FULL')
			for (const store of [a, b, c]) store.close()
		})

		it('waits when another process is creating the same file', async () => {
			let refusals = 3
			class Contended extends (await loadDriver(driver)) {
				override exec(sql: string) {
					// SQLite answers this at once instead of waiting for `busy_timeout`
					if (sql.includes('journal_mode') && refusals-- > 0) throw new Error('database is locked')
					return super.exec(sql)
				}
			}
			useDatabase(Contended)
			const stores = await Promise.all([open('a'), open('b')])
			for (const store of stores) {
				await store.saveCreds()
				store.close()
			}

			expect(await listSqliteAuthStateAccounts({ dbPath: shared(), driver })).toEqual(['a', 'b'])
		})
	})

	describe('refuses', () => {
		/** Every file in the folder, with its content. */
		const snapshot = () => Object.fromEntries(readdirSync(dir).map(name => [name, readFileSync(file(name), 'hex')]))

		it('the file of one account, without a change to it', async () => {
			const own = await openOwn(file('own.db'))
			await own.saveCreds()
			await saveSession(own, 'p', 1)
			own.close()
			const before = snapshot()
			const dbPath = file('own.db')
			await expect(open('a', dbPath)).rejects.toThrow(/belongs to one account.*migrateSqliteAuthStateToShared/)
			await expect(listSqliteAuthStateAccounts({ dbPath, driver })).rejects.toThrow(/belongs to one account/)
			await expect(deleteSqliteAuthStateAccount({ dbPath, accountId: 'a', driver })).rejects.toThrow(
				/belongs to one account/
			)
			expect(snapshot()).toEqual(before)
		})

		it('a shared file without accountId, open or not, without a change to it', async () => {
			const store = await open('a')
			await store.saveCreds()
			const count = await countConnections()
			await expect(openOwn(shared())).rejects.toThrow(/holds several accounts.*accountId/)
			// not even opened, as another driver could already do harm
			expect(count.opened).toBe(0)
			store.close()

			const before = snapshot()
			await expect(openOwn(shared())).rejects.toThrow(/holds several accounts/)
			expect(count).toEqual({ opened: 1, closed: 1 })
			const raw = await openRaw(driver, shared())
			await expect(useSqliteAuthState({ dbPath: 'unused', database: raw.db })).rejects.toThrow(/several accounts/)
			raw.close()
			expect(snapshot()).toEqual(before)
		})

		it('to make one new file shared and not shared at the same time', async () => {
			const results = await Promise.allSettled([open('a'), openOwn(shared()), open('b')])
			for (const result of results) if (result.status === 'fulfilled') result.value.close()
			const raw = await openRaw(driver, shared())
			const has = (name: string) => Boolean(raw.row('SELECT 1 FROM sqlite_master WHERE name = ?', name))
			expect(has('signal_keys')).not.toBe(has('account_signal_keys'))
			raw.close()
		})

		it.each(['', ':memory:', 'file:shared.db', 'FILE:shared.db?mode=memory', 'shared.db '])(
			'%j as the path of a shared file',
			async dbPath => {
				const own = await openOwn(file('own.db'))
				await own.saveCreds()
				own.close()
				const move = (fromDbPath: string, toDbPath: string) =>
					migrateSqliteAuthStateToShared({ fromDbPath, toDbPath, accountId: 'a', driver })
				await expect(open('a', dbPath)).rejects.toThrow(/`dbPath` must/)
				await expect(listSqliteAuthStateAccounts({ dbPath, driver })).rejects.toThrow(/`dbPath` must/)
				await expect(deleteSqliteAuthStateAccount({ dbPath, accountId: 'a', driver })).rejects.toThrow(/`dbPath` must/)
				await expect(move(file('own.db'), dbPath)).rejects.toThrow(/`toDbPath` must/)
				await expect(move(dbPath, shared())).rejects.toThrow(/`fromDbPath` must/)
			}
		)

		it.each(['', 'x\ud800', '\udc00', 'a\0b'])('%j as an account ID', async accountId => {
			const dbPath = shared()
			const refusal = /`accountId` must be/
			await expect(open(accountId)).rejects.toThrow(refusal)
			await expect(deleteSqliteAuthStateAccount({ dbPath, accountId, driver })).rejects.toThrow(refusal)
			await expect(
				migrateSqliteAuthStateToShared({ fromDbPath: file('own.db'), toDbPath: dbPath, accountId, driver })
			).rejects.toThrow(refusal)
			expect(readdirSync(dir)).toEqual([])
		})

		it.each(['a\0b', 'a\ud800'])('%j as the ID of a record, and saves nothing of that call', async id => {
			const store = await open('a')
			await expect(store.state.keys.set({ session: { a: bytes(1), [id]: bytes(2) } })).rejects.toThrow(
				/ID of a session/
			)
			await saveSession(store, 'a\ufffd', 3)
			expect(await store.state.keys.get('session', ['a', id])).toEqual({})
			store.close()
		})

		it('options that do not fit together', async () => {
			const raw = await openRaw(driver, file('raw.db'))
			await expect(useSqliteAuthState({ dbPath: shared(), database: raw.db, accountId: 'a' })).rejects.toThrow(
				/does not work with `database`/
			)
			raw.close()
			await expect(useSqliteAuthState({ dbPath: shared(), driver, synchronous: 'full' })).rejects.toThrow(/accountId/)
			const synchronous = 'off' as 'full'
			await expect(useSqliteAuthState({ dbPath: shared(), driver, accountId: 'a', synchronous })).rejects.toThrow(
				/Unknown `synchronous`/
			)
			expect(existsSync(shared())).toBe(false)
		})
	})

	describe('migrateSqliteAuthStateToShared', () => {
		const migrate = (from: string, accountId = 'a') =>
			migrateSqliteAuthStateToShared({ fromDbPath: file(from), toDbPath: shared(), accountId, driver })
		const seed = async (name: string, secret: string) => {
			const store = await openOwn(file(name))
			store.state.creds.advSecretKey = secret
			await store.saveCreds()
			await store.state.keys.set(everyType())
			store.close()
		}

		it('copies every record, once, and leaves the old file as it was', async () => {
			await seed('own.db', 'login')
			const before = readFileSync(file('own.db'), 'hex')
			const other = await open('b')
			await saveSession(other, 'peer_1.0', 99)
			expect(await migrate('own.db')).toEqual({ migrated: true, keys: 11 })
			expect(readFileSync(file('own.db'), 'hex')).toBe(before)

			const store = await open('a')
			expect(store.state.creds.advSecretKey).toBe('login')
			await expectEveryType(store)
			await saveSession(store, 'peer_1.0', 77)
			await store.saveCreds()
			expect(await migrate('own.db')).toEqual({ migrated: false, keys: 0 })
			expect([await firstByteOf(store, 'peer_1.0'), await firstByteOf(other, 'peer_1.0')]).toEqual([77, 99])
			store.close()
			other.close()
		})

		it('refuses an account ID that is in use, or an old file that changed after the copy', async () => {
			await seed('own.db', 'login')
			await seed('other.db', 'other login')
			await migrate('own.db')
			await expect(migrate('other.db')).rejects.toThrow(/already in .*deleteSqliteAuthStateAccount/)

			const own = await openOwn(file('own.db'))
			await saveSession(own, 'peer_1.0', 88)
			own.close()
			await expect(migrate('own.db')).rejects.toThrow(/already in/)

			expect(await deleteSqliteAuthStateAccount({ dbPath: shared(), accountId: 'a', driver })).toBe(true)
			expect(await migrate('own.db')).toEqual({ migrated: true, keys: 11 })
			const store = await open('a')
			expect(await firstByteOf(store, 'peer_1.0')).toBe(88)
			store.close()
		})

		it('refuses a file without an account, and changes nothing', async () => {
			await expect(migrate('typo.db')).rejects.toThrow(/typo\.db/)
			const raw = await openRaw(driver, file('empty.db'))
			raw.db.exec('CREATE TABLE unrelated (a)')
			raw.close()
			await expect(migrate('empty.db')).rejects.toThrow(/no credentials/)

			await seed('own.db', 'login')
			await expect(migrate('own.db', 'a\0')).rejects.toThrow(/accountId/)
			const own = await openOwn(file('own.db'))
			await saveSession(own, 'a\0b', 1)
			own.close()
			await expect(migrate('own.db')).rejects.toThrow(/NUL character/)
			expect(readdirSync(dir).sort()).toEqual(['empty.db', 'own.db'])
		})

		it('refuses a shared file as the source, and the same file as both', async () => {
			await seed('own.db', 'login')
			await migrate('own.db')
			const store = await open('a')
			await expect(migrate('shared.db')).rejects.toThrow(/two files/)
			const toDbPath = file('second.db')
			const copy = () => migrateSqliteAuthStateToShared({ fromDbPath: shared(), toDbPath, accountId: 'a', driver })
			await expect(copy()).rejects.toThrow(/holds several accounts/)
			store.close()
			await expect(copy()).rejects.toThrow(/holds several accounts/)
			await expect(
				migrateSqliteAuthStateToShared({ fromDbPath: file('own.db'), toDbPath: file('own.db'), accountId: 'a', driver })
			).rejects.toThrow(/two files/)
			expect(existsSync(toDbPath)).toBe(false)
		})

		it('has a way back to a file of its own', async () => {
			await seed('own.db', 'login')
			await migrate('own.db')
			const [from, to] = [await open('a'), await openOwn(file('new.db'))]
			const { verified } = await migrateAuthState({ from: from.state, to: to.state })
			expect(verified).toBe(true)
			await to.saveCreds()
			from.close()
			to.close()
			const store = await openOwn(file('new.db'))
			expect(store.state.creds.advSecretKey).toBe('login')
			await expectEveryType(store)
			store.close()
		})
	})

	it('lists and deletes accounts, and does not create a missing file for it', async () => {
		const dbPath = shared()
		expect(await listSqliteAuthStateAccounts({ dbPath, driver })).toEqual([])
		expect(await deleteSqliteAuthStateAccount({ dbPath, accountId: 'a', driver })).toBe(false)
		expect(existsSync(dbPath)).toBe(false)

		const ids = ["x' OR '1'='1", '"; DROP TABLE account_creds; --', '%', 'A', 'a', 'konto-ü-😀']
		const stores = await Promise.all(ids.map(id => open(id)))
		for (const store of stores) {
			await store.saveCreds()
			await saveSession(store, 'p', 1)
		}

		expect(await listSqliteAuthStateAccounts({ dbPath })).toEqual([...ids].sort())
		stores.shift()!.close()
		expect(await deleteSqliteAuthStateAccount({ dbPath, accountId: ids[0]!, driver })).toBe(true)
		expect(await deleteSqliteAuthStateAccount({ dbPath, accountId: ids[0]!, driver })).toBe(false)
		for (const store of stores) {
			expect(await firstByteOf(store, 'p')).toBe(1)
			store.close()
		}

		expect(await listSqliteAuthStateAccounts({ dbPath, driver })).toEqual(ids.slice(1).sort())
	})

	// better-sqlite3 runs its own COMMIT and ROLLBACK, which a test can't make fail
	const itBuiltIn = driver === 'better-sqlite3' ? it.skip : it
	itBuiltIn('never reports a change as saved after one that could not be undone', async () => {
		let failsNow = false
		class Faulty extends (await loadDriver(driver)) {
			override exec(sql: string) {
				if (failsNow && sql === 'COMMIT') throw new Error('disk I/O error')
				if (failsNow && sql === 'ROLLBACK') throw new Error('no rollback')
				return super.exec(sql)
			}
		}
		useDatabase(Faulty)
		const [a, b] = [await open('a'), await open('b')]
		await saveSession(b, 'p', 1)
		failsNow = true
		await expect(saveSession(a, 'p', 2)).rejects.toThrow('disk I/O error')
		failsNow = false
		await expect(saveSession(b, 'p', 3)).rejects.toThrow(/could not be undone/)
		await expect(b.saveCreds()).rejects.toThrow(/could not be undone/)

		// a new state works at once, and the old ones can still be closed
		const again = await open('b')
		a.close()
		b.close()
		expect(await firstByteOf(again, 'p')).toBe(1)
		await saveSession(again, 'p', 4)
		again.close()
		const last = await open('b')
		expect(await firstByteOf(last, 'p')).toBe(4)
		last.close()
	})
})

const describeTwoDrivers = DRIVERS.length > 1 ? describe : describe.skip
describeTwoDrivers('a shared file and two drivers', () => {
	const [first, second] = DRIVERS as [SqliteAuthStateDriver, SqliteAuthStateDriver]
	const open = (accountId: string, driver?: SqliteAuthStateDriver) =>
		useSqliteAuthState({ dbPath: file('shared.db'), accountId, driver })

	it('uses the driver that has the file open, and refuses another one', async () => {
		const [a, refused, b] = await Promise.allSettled([open('a', second), open('b', first), open('b')])
		expect([a.status, refused.status, b.status]).toEqual(['fulfilled', 'rejected', 'fulfilled'])
		await expect(open('b', first)).rejects.toThrow(`is already open with \`${second}\``)
		await expect(listSqliteAuthStateAccounts({ dbPath: file('shared.db'), driver: first })).rejects.toThrow(
			/already open/
		)
		for (const store of [a, b]) if (store.status === 'fulfilled') store.value.close()

		const later = await open('b', first)
		later.close()
	})
})
