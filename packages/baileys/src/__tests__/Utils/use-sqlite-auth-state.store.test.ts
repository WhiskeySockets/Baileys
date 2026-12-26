/** `openSqliteAuthStore`: several accounts in one file. */
import { promises as fs, readdirSync, readFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import P from 'pino'
import { proto } from 'protococktail'
import type { SignalDataSet, SignalDataTypeMap } from '../../Types'
import { addTransactionCapability } from '../../Utils/auth-utils'
import { BufferJSON } from '../../Utils/generics'
import { migrateAuthState } from '../../Utils/migrate-auth-state'
import {
	type BunSqliteDatabase,
	type NodeSqliteDatabase,
	openSqliteAuthStore,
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

type Raw = Awaited<ReturnType<typeof openRaw>>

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

type Account = Awaited<ReturnType<typeof useSqliteAuthState>>

const saveSession = async (account: Account, id: string, fill: number) =>
	account.state.keys.set({ session: { [id]: bytes(fill) } })
const firstByteOf = async (account: Account, id: string) => (await account.state.keys.get('session', [id]))[id]?.[0]

const expectEveryType = async (account: Account) => {
	const data = everyType()
	for (const type of Object.keys(data) as (keyof SignalDataTypeMap)[]) {
		const saved = await account.state.keys.get(type, Object.keys(data[type]!))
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

describe.each(DRIVERS)('openSqliteAuthStore (%s)', driver => {
	const load = sqliteDriverLoaders[driver]
	afterEach(() => {
		Object.assign(sqliteDriverLoaders, { [driver]: load })
	})

	const shared = () => file('shared.db')
	const openStore = (dbPath = shared()) => openSqliteAuthStore({ dbPath, driver })
	const openOwn = (dbPath: string) => useSqliteAuthState({ dbPath, driver })
	/** Replaces the driver by one that misbehaves. */
	const useDatabase = (Database: DatabaseClass) =>
		Object.assign(sqliteDriverLoaders, { [driver]: async () => Database })

	it('keeps every record type of each account apart, also after the file was closed', async () => {
		const store = await openStore()
		const [a, b] = await Promise.all([store.account('a'), store.account('b')])
		a.state.creds.advSecretKey = 'login a'
		b.state.creds.advSecretKey = 'login b'
		await Promise.all([a.saveCreds(), b.saveCreds(), a.state.keys.set(everyType()), saveSession(b, 'peer_1.0', 99)])
		await expectEveryType(a)
		expect(await collect(b.state.keys.list!('session'))).toEqual([['peer_1.0', bytes(99)]])
		await b.state.keys.clear!()
		store.close()

		const again = await openStore()
		const [a2, b2] = [await again.account('a'), await again.account('b')]
		expect([a2.state.creds.advSecretKey, b2.state.creds.advSecretKey]).toEqual(['login a', 'login b'])
		await expectEveryType(a2)
		expect(await collect(b2.state.keys.listIds!('session'))).toEqual([])
		await a2.state.keys.set({ session: { 'peer_1.0': null } })
		expect(await firstByteOf(a2, 'peer_1.0')).toBeUndefined()
		again.close()
	})

	it('commits each account on its own, so a failed change of one never undoes another', async () => {
		const store = await openStore()
		const [a, b] = [await store.account('a'), await store.account('b')]
		const circular: Record<string, unknown> = {}
		circular.self = circular
		const raw = await openRaw(driver, shared())
		raw.db.exec(
			"CREATE TRIGGER fail BEFORE INSERT ON baileys_keys WHEN NEW.id = 'bad' BEGIN SELECT RAISE(ABORT, 'bad row'); END"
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
		store.close()
	})

	it('lists more than one page while records change', async () => {
		const store = await openStore()
		const [a, b] = [await store.account('a'), await store.account('b')]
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
		store.close()
	})

	it('lists and deletes accounts', async () => {
		const store = await openStore()
		const ids = ["x' OR '1'='1", '"; DROP TABLE baileys_creds; --', '%', 'A', 'a', 'konto-ü-😀']
		const accounts = await Promise.all(ids.map(id => store.account(id)))
		expect(await store.listAccounts()).toEqual([])
		for (const account of accounts) {
			await account.saveCreds()
			await saveSession(account, 'p', 1)
		}

		expect(await store.listAccounts()).toEqual([...ids].sort())
		expect(await store.deleteAccount(ids[0]!)).toBe(true)
		expect(await store.deleteAccount(ids[0]!)).toBe(false)
		expect(await store.listAccounts()).toEqual(ids.slice(1).sort())
		for (const account of accounts.slice(1)) expect(await firstByteOf(account, 'p')).toBe(1)
		store.close()
	})

	describe('close()', () => {
		/** Every way to use an account. */
		const callsOf = (account: Account) => {
			const listing = account.state.keys.listIds!('session')[Symbol.asyncIterator]()
			return [
				() => account.saveCreds(),
				() => saveSession(account, 'late', 1),
				() => account.state.keys.get('session', ['late']),
				async () => account.state.keys.clear!(),
				async () => listing.next()
			]
		}

		const expectRefusal = async (account: Account, message: RegExp) => {
			for (const call of callsOf(account)) await expect(call()).rejects.toThrow(message)
		}

		it('of an old socket leaves the new state of a reconnect alone', async () => {
			const store = await openStore()
			const old = await store.account('a')
			const fresh = await store.account('a')
			expect(fresh.state.creds).toBe(old.state.creds)
			old.state.creds.advSecretKey = 'changed late'
			old.close()
			old.close()
			await expectRefusal(old, /auth state is closed/)

			await fresh.saveCreds()
			await saveSession(fresh, 'p', 1)
			const third = await store.account('a')
			expect(third.state.creds).toBe(fresh.state.creds)
			fresh.close()
			expect(await firstByteOf(third, 'p')).toBe(1)
			third.close()

			// nothing uses the account any more, so it is read from the file
			const later = await store.account('a')
			expect(later.state.creds).not.toBe(old.state.creds)
			expect(later.state.creds.advSecretKey).toBe('changed late')
			store.close()
		})

		it('of the store ends every state, and can be repeated', async () => {
			const store = await openStore()
			const account = await store.account('a')
			await account.saveCreds()
			store.close()
			store.close()
			await expectRefusal(account, /auth store is closed/)
			account.close()
			for (const call of [
				() => store.account('a'),
				() => store.listAccounts(),
				() => store.deleteAccount('a'),
				() => store.importAccount({ dbPath: file('own.db'), accountId: 'b' })
			]) {
				await expect(call()).rejects.toThrow(/auth store is closed/)
			}
		})

		it('is not needed before a deletion, and the old socket cannot write into a new login', async () => {
			const store = await openStore()
			const old = await store.account('a')
			await old.saveCreds()
			await saveSession(old, 'p', 1)
			expect(await store.deleteAccount('a')).toBe(true)
			const paired = await store.account('a')
			expect(paired.state.creds).not.toBe(old.state.creds)
			paired.state.creds.advSecretKey = 'new login'
			await paired.saveCreds()

			await expectRefusal(old, /account was deleted/)
			old.close()
			expect((await store.account('a')).state.creds).toBe(paired.state.creds)
			expect(await collect(paired.state.keys.listIds!('session'))).toEqual([])
			store.close()
		})

		it('during a change keeps that change out', async () => {
			const store = await openStore()
			const [old, fresh] = [await store.account('a'), await store.account('a')]
			await saveSession(fresh, 'p', 2)
			const session = {
				get p() {
					old.close()
					return bytes(1)
				}
			}
			await expect(old.state.keys.set({ session })).rejects.toThrow(/auth state is closed/)
			expect(await firstByteOf(fresh, 'p')).toBe(2)

			const creds = fresh.state.creds as unknown as Record<string, unknown>
			creds.extra = { toJSON: () => fresh.close() }
			await expect(fresh.saveCreds()).rejects.toThrow(/auth state is closed/)
			expect(await store.listAccounts()).toEqual([])
			store.close()
		})
	})

	describe('a change made while another one is being encoded', () => {
		const refusal = /changed while this change was being encoded/

		it('is not overwritten by the older keys', async () => {
			const store = await openStore()
			const [a, b] = [await store.account('a'), await store.account('b')]
			const during = async (work: () => Promise<unknown> | undefined) => {
				let nested: Promise<unknown> | undefined
				const session = {
					get p() {
						nested = work()
						return bytes(1)
					}
				}
				try {
					await a.state.keys.set({ session })
				} finally {
					await nested
				}
			}

			await expect(during(() => saveSession(a, 'p', 2))).rejects.toThrow(refusal)
			expect(await firstByteOf(a, 'p')).toBe(2)
			await expect(during(async () => a.state.keys.clear!())).rejects.toThrow(refusal)
			expect(await firstByteOf(a, 'p')).toBeUndefined()

			// another account, or a change that failed, is no reason to refuse
			await during(() => saveSession(b, 'p', 3))
			expect(await firstByteOf(a, 'p')).toBe(1)
			await during(() => saveSession(a, 'a\0b', 4).catch(() => {}))
			expect(await firstByteOf(a, 'p')).toBe(1)
			store.close()
		})

		it('is not overwritten by the older credentials', async () => {
			const store = await openStore()
			const account = await store.account('a')
			const creds = account.state.creds as unknown as Record<string, unknown>
			let nested: Promise<void> | undefined
			creds.nextPreKeyId = 1
			creds.extra = {
				toJSON: () => {
					delete creds.extra
					creds.nextPreKeyId = 2
					nested = account.saveCreds()
				}
			}
			await expect(account.saveCreds()).rejects.toThrow(refusal)
			await nested
			account.close()
			expect((await store.account('a')).state.creds.nextPreKeyId).toBe(2)
			store.close()
		})
	})

	it('gives a record whose ID is __proto__', async () => {
		const store = await openStore()
		const { keys } = (await store.account('a')).state
		await keys.set({ 'lid-mapping': Object.fromEntries([['__proto__', '456']]) })
		expect(Object.entries(await keys.get('lid-mapping', ['__proto__', 'x']))).toEqual([['__proto__', '456']])
		store.close()
	})

	describe('get() of many IDs', () => {
		const numbered = (count: number) => Array.from({ length: count }, (_, i) => `user${i}`)

		it.each([15, 16, 64, 65, 200])('gives the records of its own account and type (%i IDs)', async count => {
			const store = await openStore()
			const [a, b] = [await store.account('a'), await store.account('b')]
			const ids = numbered(count)
			const saved = ids.filter((_, i) => i % 3 !== 1)
			await a.state.keys.set({
				'lid-mapping': Object.fromEntries([...saved.map(id => [id, `a ${id}`]), ['__proto__', 'a']]),
				'device-list': { [ids[1]!]: ['0'] }
			})
			await b.state.keys.set({ 'lid-mapping': Object.fromEntries(ids.map(id => [id, `b ${id}`])) })

			// in the order asked for, also with one ID twice and some that can't be saved
			const asked = [...ids].reverse().concat(ids[0]!, `${ids[1]!}\0`, `${ids[2]!}\ud800`, '__proto__')
			expect(Object.entries(await a.state.keys.get('lid-mapping', asked))).toEqual([
				...[...saved].reverse().map(id => [id, `a ${id}`]),
				['__proto__', 'a']
			])
			store.close()
		})

		it('sees its own transaction, but no other account and nothing that is not committed', async () => {
			const store = await openStore()
			const [a, b] = [await store.account('a'), await store.account('b')]
			const ids = numbered(100)
			const all = (value: string) => Object.fromEntries(ids.map(id => [id, value]))
			await a.state.keys.set({ 'lid-mapping': all('a') })
			const raw = await openRaw(driver, shared())
			const keys = addTransactionCapability(a.state.keys, P({ level: 'silent' }), {
				maxCommitRetries: 1,
				delayBetweenTriesMs: 0
			})

			await keys.transaction(async () => {
				await keys.set({ 'lid-mapping': { [ids[1]!]: 'mine' } })
				await b.state.keys.set({ 'lid-mapping': all('b') })
				raw.db.exec('BEGIN IMMEDIATE; UPDATE baileys_keys SET value = \'"other"\'')
				expect(await keys.get('lid-mapping', ids)).toEqual({ ...all('a'), [ids[1]!]: 'mine' })
				expect(await a.state.keys.get('lid-mapping', ids)).toEqual(all('a'))
				expect(await b.state.keys.get('lid-mapping', ids)).toEqual(all('b'))
				raw.db.exec('COMMIT')
				expect(await a.state.keys.get('lid-mapping', ids)).toEqual(all('other'))
			}, 'test')
			expect(await a.state.keys.get('lid-mapping', ids)).toEqual({ ...all('other'), [ids[1]!]: 'mine' })
			expect(await b.state.keys.get('lid-mapping', ids)).toEqual(all('other'))
			raw.close()
			store.close()
		})

		it('takes few statements', async () => {
			let runs = 0
			class Counted extends (await loadDriver(driver)) {
				override prepare(sql: string) {
					const statement = super.prepare(sql)
					for (const method of ['get', 'iterate'] as const) {
						const run = statement[method].bind(statement) as (...params: unknown[]) => never
						statement[method] = (...params: unknown[]) => {
							runs++
							return run(...params)
						}
					}

					return statement
				}
			}
			useDatabase(Counted)
			const store = await openStore()
			const { keys } = (await store.account('a')).state
			const ids = numbered(256)
			await keys.set({ 'lid-mapping': Object.fromEntries(ids.map(id => [id, '911'])) })
			runs = 0
			expect(Object.keys(await keys.get('lid-mapping', ids))).toEqual(ids)
			expect(runs).toBe(4)
			store.close()
		})
	})

	describe('one file', () => {
		it('can be open in two stores', async () => {
			const [one, two] = await Promise.all([openStore(), openStore()])
			const [a, b] = [await one.account('a'), await two.account('b')]
			await a.saveCreds()
			await b.saveCreds()
			await saveSession(a, 'p', 1)
			one.close()
			await saveSession(b, 'p', 2)
			two.close()

			const store = await openStore()
			expect(await store.listAccounts()).toEqual(['a', 'b'])
			expect(await firstByteOf(await store.account('a'), 'p')).toBe(1)
			expect(await firstByteOf(await store.account('b'), 'p')).toBe(2)
			store.close()
		})

		it('can also hold a useSqliteAuthState() account and tables of the app', async () => {
			const raw = await openRaw(driver, shared())
			raw.db.exec("CREATE TABLE account_creds (mine TEXT); INSERT INTO account_creds VALUES ('app')")
			const own = await openOwn(shared())
			own.state.creds.advSecretKey = 'own'
			await own.saveCreds()
			await saveSession(own, 'p', 1)
			const store = await openStore()
			const account = await store.account('a')
			await account.saveCreds()
			await saveSession(account, 'p', 2)

			expect([await firstByteOf(own, 'p'), await firstByteOf(account, 'p')]).toEqual([1, 2])
			await store.deleteAccount('a')
			expect(await firstByteOf(own, 'p')).toBe(1)
			expect(raw.row('SELECT mine FROM account_creds')).toEqual({ mine: 'app' })
			for (const user of [store, own, raw]) user.close()
		})

		it.each(['a link', 'a link made before the file', 'other letter case'])('can be opened through %s', async kind => {
			if (isWindows) return
			const other = kind === 'other letter case' ? file('SHARED.db') : file('link.db')
			if (kind === 'a link') await fs.writeFile(shared(), '')
			if (other === file('link.db')) await fs.symlink(shared(), other)
			const [one, two] = [await openStore(), await openStore(other)]
			await saveSession(await one.account('a'), 'p', 1)
			await saveSession(await two.account('b'), 'p', 2)
			one.close()
			await saveSession(await two.account('b'), 'q', 3)
			two.close()

			// on a file system that tells letter case apart, these are two files
			const isOneFile = readdirSync(dir).filter(name => /^shared\.db$/i.test(name)).length === 1
			const [first, second] = [await openStore(), await openStore(other)]
			expect(await firstByteOf(await first.account('a'), 'p')).toBe(1)
			expect(await firstByteOf(await second.account('b'), 'q')).toBe(3)
			expect(await firstByteOf(await first.account('b'), 'p')).toBe(isOneFile ? 2 : undefined)
			first.close()
			second.close()
		})

		it('waits when another process is creating it', async () => {
			let refusals = 3
			class Contended extends (await loadDriver(driver)) {
				override exec(sql: string) {
					// SQLite answers this at once instead of waiting for `busy_timeout`
					if (sql.includes('journal_mode') && refusals-- > 0) throw new Error('database is locked')
					return super.exec(sql)
				}
			}
			useDatabase(Contended)
			const store = await openStore()
			await (await store.account('a')).saveCreds()
			expect(await store.listAccounts()).toEqual(['a'])
			store.close()
		})
	})

	describe('errors', () => {
		it('closes the file again when it cannot be used', async () => {
			let closed = 0
			class Faulty extends (await loadDriver(driver)) {
				override exec(sql: string) {
					if (sql.includes('wal_autocheckpoint')) throw new Error('disk I/O error')
					return super.exec(sql)
				}

				override close(...args: []) {
					closed++
					super.close(...args)
				}
			}
			useDatabase(Faulty)
			await expect(openStore()).rejects.toThrow('disk I/O error')
			expect(closed).toBe(1)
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
		])('refuse %j as the path of the file', async dbPath => {
			let opened = 0
			useDatabase(
				class {
					constructor() {
						opened++
					}
				} as unknown as DatabaseClass
			)
			await expect(openStore(dbPath)).rejects.toThrow(/`dbPath` must/)
			expect(opened).toBe(0)
		})

		it('do not come from a store in memory, which keeps nothing', async () => {
			const store = await openStore(':memory:')
			const account = await store.account('a')
			await account.saveCreds()
			await saveSession(account, 'p', 1)
			expect(await firstByteOf(account, 'p')).toBe(1)
			store.close()
			const again = await openStore(':memory:')
			expect(await again.listAccounts()).toEqual([])
			again.close()
		})

		it('with damaged credentials of one account do not affect the others', async () => {
			const store = await openStore()
			const [a, b] = [await store.account('a'), await store.account('b')]
			await a.saveCreds()
			a.close()
			const raw = await openRaw(driver, shared())
			raw.db.exec("UPDATE baileys_creds SET value = '{broken'")
			raw.close()
			await expect(store.account('a')).rejects.toThrow()
			await b.saveCreds()
			expect(await store.deleteAccount('a')).toBe(true)
			await (await store.account('a')).saveCreds()
			store.close()
		})

		it.each(['', 'x\ud800', '\udc00', 'a\0b'])('refuse %j as an account ID', async accountId => {
			const store = await openStore()
			const refusal = /account ID must be/
			await expect(store.account(accountId)).rejects.toThrow(refusal)
			await expect(store.deleteAccount(accountId)).rejects.toThrow(refusal)
			await expect(store.importAccount({ dbPath: file('own.db'), accountId })).rejects.toThrow(refusal)
			store.close()
		})

		it.each(['a\0b', 'a\ud800'])('refuse %j as the ID of a record, and save nothing of that call', async id => {
			const store = await openStore()
			const account = await store.account('a')
			await expect(account.state.keys.set({ session: { a: bytes(1), [id]: bytes(2) } })).rejects.toThrow(
				/ID of a session/
			)
			await saveSession(account, 'a\ufffd', 3)
			expect(await account.state.keys.get('session', ['a', id])).toEqual({})
			store.close()
		})

		// better-sqlite3 runs its own COMMIT and ROLLBACK, which a test can't make fail
		const itBuiltIn = driver === 'better-sqlite3' ? it.skip : it
		itBuiltIn('end the store when a change could not be undone, and a new store works', async () => {
			let failsNow = false
			class Faulty extends (await loadDriver(driver)) {
				override exec(sql: string) {
					if (failsNow && sql === 'COMMIT') throw new Error('disk I/O error')
					if (failsNow && sql === 'ROLLBACK') throw new Error('no rollback')
					return super.exec(sql)
				}
			}
			useDatabase(Faulty)
			const store = await openStore()
			const [a, b] = [await store.account('a'), await store.account('b')]
			await saveSession(b, 'p', 1)
			failsNow = true
			await expect(saveSession(a, 'p', 2)).rejects.toThrow('disk I/O error')
			failsNow = false
			const refusal = /could not be undone.*openSqliteAuthStore\(\)/
			await expect(saveSession(b, 'p', 3)).rejects.toThrow(refusal)
			await expect(b.saveCreds()).rejects.toThrow(refusal)
			await expect(store.account('c')).rejects.toThrow(refusal)

			// the file is free at once, also before the old store is closed
			const again = await openStore()
			const fresh = await again.account('b')
			expect(await firstByteOf(fresh, 'p')).toBe(1)
			await saveSession(fresh, 'p', 4)
			b.close()
			store.close()
			store.close()
			again.close()
			const last = await openStore()
			expect(await firstByteOf(await last.account('b'), 'p')).toBe(4)
			expect(await firstByteOf(await last.account('a'), 'p')).toBeUndefined()
			last.close()
		})
	})

	describe('a file of the first revisions with this store', () => {
		// both as those revisions had them
		const OLD_SCHEMA = `
			CREATE TABLE IF NOT EXISTS baileys_accounts (account_id TEXT PRIMARY KEY, value TEXT NOT NULL, source TEXT);
			CREATE TABLE IF NOT EXISTS baileys_account_keys (
				account_id TEXT NOT NULL, type TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL,
				PRIMARY KEY (account_id, type, id)
			);`
		const prepareOld = ({ db }: Raw) => ({
			loadCreds: db.prepare('SELECT value FROM baileys_accounts WHERE account_id = ?'),
			saveCreds: db.prepare(
				'INSERT INTO baileys_accounts (account_id, value) VALUES (?, ?) ON CONFLICT(account_id) DO UPDATE SET value = excluded.value'
			),
			get: db.prepare('SELECT value FROM baileys_account_keys WHERE account_id = ? AND type = ? AND id = ?'),
			set: db.prepare(
				'INSERT INTO baileys_account_keys (account_id, type, id, value) VALUES (?, ?, ?, ?) ON CONFLICT(account_id, type, id) DO UPDATE SET value = excluded.value'
			)
		})
		const count = (raw: Raw, table: string) => raw.row(`SELECT count(*) AS n FROM ${table}`).n
		/** Everything in the file except for indexes. */
		const tablesOf = (raw: Raw) =>
			raw.row("SELECT group_concat(name) AS names FROM (SELECT name FROM sqlite_master WHERE type <> 'index')").names

		const makeOldFile = async (more: [type: string, id: string, value: unknown][] = []) => {
			const raw = await openRaw(driver, shared())
			raw.db.exec('PRAGMA journal_mode = WAL')
			raw.db.exec(OLD_SCHEMA)
			raw.db.exec(`INSERT INTO baileys_accounts VALUES ('a', '{"advSecretKey":"login"}', 'source')`)
			raw.db.exec('BEGIN')
			const add = raw.db.prepare('INSERT INTO baileys_account_keys VALUES (?, ?, ?, ?)')
			for (const [type, records] of Object.entries(everyType())) {
				for (const [id, value] of Object.entries(records)) {
					add.run('a', type, id, JSON.stringify(value, BufferJSON.replacer))
				}
			}

			// more than one page, and the same IDs for an account without credentials
			for (const account of ['a', 'b']) {
				for (let i = 0; i < 600; i++) add.run(account, 'lid-mapping', `n${i}`, JSON.stringify(account + i))
			}

			for (const [type, id, value] of more) add.run('a', type, id, value)
			raw.db.exec('COMMIT')
			raw.close()
		}

		it('is taken over with every record', async () => {
			await makeOldFile([
				['session', 'damaged', '{"_sessions":'],
				['message-secret', 'bytes', Buffer.from('null')],
				['of the app', 'x', '"value"']
			])
			// the first time it is taken over, then it is only opened
			for (let opened = 0; opened < 2; opened++) {
				const store = await openStore()
				const [a, b] = [await store.account('a'), await store.account('b')]
				expect(a.state.creds.advSecretKey).toBe('login')
				await expectEveryType(a)
				expect(await collect(a.state.keys.listIds!('lid-mapping'))).toHaveLength(601)
				expect(await collect(b.state.keys.listIds!('lid-mapping'))).toHaveLength(600)
				expect(await b.state.keys.get('lid-mapping', ['n0', 'n599', '123'])).toEqual({ n0: 'b0', n599: 'b599' })
				await expect(a.state.keys.get('session', ['damaged'])).rejects.toThrow(/JSON/)
				expect(await a.state.keys.get('message-secret', ['bytes'])).toEqual({ bytes: null })
				expect(await a.state.keys.get('of the app' as 'session', ['x'])).toEqual({ x: 'value' })
				expect(await store.listAccounts()).toEqual(['a'])
				store.close()
			}

			// by which importing the same file again is noticed
			const raw = await openRaw(driver, shared())
			expect(raw.row('SELECT source FROM baileys_creds').source).toBe('source')
			raw.close()
		})

		it.each(['baileys_accounts', 'baileys_account_keys'])('is taken over when it only has %s', async name => {
			// they were created one after the other
			await makeOldFile()
			const raw = await openRaw(driver, shared())
			raw.db.exec(`DROP TABLE ${name === 'baileys_accounts' ? 'baileys_account_keys' : 'baileys_accounts'}`)
			raw.close()
			const store = await openStore()
			expect(await store.listAccounts()).toEqual(name === 'baileys_accounts' ? ['a'] : [])
			const ids = await collect((await store.account('a')).state.keys.listIds!('lid-mapping'))
			expect(ids).toHaveLength(name === 'baileys_accounts' ? 0 : 601)
			store.close()
		})

		it('stays as it was when that fails', async () => {
			await makeOldFile()
			class Stopped extends (await loadDriver(driver)) {
				override exec(sql: string) {
					// the last step
					if (sql.startsWith('CREATE VIEW baileys_account_keys')) throw new Error('stopped')
					return super.exec(sql)
				}
			}
			useDatabase(Stopped)
			await expect(openStore()).rejects.toThrow(/converted once, and that failed: stopped. Nothing was changed/)
			Object.assign(sqliteDriverLoaders, { [driver]: load })
			const raw = await openRaw(driver, shared())
			expect(tablesOf(raw)).toBe('baileys_accounts,baileys_account_keys')
			expect(count(raw, 'baileys_account_keys')).toBe(1211)
			raw.close()
			const store = await openStore()
			await expectEveryType(await store.account('a'))
			store.close()
		})

		it('keeps each record as it was, until it is saved again', async () => {
			// the IDs are broken Unicode, and the same text for JavaScript
			await makeOldFile()
			const raw = await openRaw(driver, shared())
			for (const id of ['80', '81']) {
				raw.db.exec(`INSERT INTO baileys_account_keys VALUES ('a', 'session', CAST(X'${id}' AS TEXT), '${id}')`)
			}

			const store = await openStore()
			const stored = (id: string) =>
				raw.row(
					`SELECT group_concat(typeof(value) || ' ' || hex(CAST(id AS BLOB)), ',') AS found FROM baileys_keys
						WHERE type = 's' AND CAST(id AS BLOB) IN (${id})`
				).found
			expect(count(raw, 'baileys_keys')).toBe(1213)
			expect(stored("X'80', X'81'")).toBe('text 80,text 81')
			expect(stored("CAST('peer_1.0' AS BLOB)")).toMatch(/^text /)
			await saveSession(await store.account('a'), 'peer_1.0', 1)
			expect(stored("CAST('peer_1.0' AS BLOB)")).toMatch(/^blob /)
			raw.close()
			store.close()
		})

		it('is refused when it has new tables too, as two logins of an account must not be mixed', async () => {
			const store = await openStore()
			await saveSession(await store.account('b'), 'p', 1)
			store.close()
			const raw = await openRaw(driver, shared())
			for (const name of ['baileys_accounts', 'baileys_account_keys']) raw.db.exec(`DROP VIEW ${name}`)
			raw.close()
			await makeOldFile()
			await expect(openStore()).rejects.toThrow(/already exists. Nothing was changed/)
			const after = await openRaw(driver, shared())
			expect([count(after, 'baileys_account_keys'), count(after, 'baileys_keys')]).toEqual([1211, 1])
			after.close()
		})

		// root may write to it anyway
		const itReadOnly = isWindows || process.getuid?.() === 0 ? it.skip : it
		itReadOnly('gives an error that says what to do when it is read-only', async () => {
			await makeOldFile()
			await fs.chmod(shared(), 0o444)
			await expect(openStore()).rejects.toThrow(/converted once.*readonly database.*have to be writable/)
			// SQLite made some of them just now, with the same permissions
			for (const name of readdirSync(dir)) await fs.chmod(file(name), 0o644)
			const store = await openStore()
			await expectEveryType(await store.account('a'))
			store.close()
		})

		/** Waiting for a lock would stop this thread, which has to give it back. */
		const useImpatientDatabase = async () => {
			class Impatient extends (await loadDriver(driver)) {
				override exec(sql: string) {
					super.exec('PRAGMA busy_timeout = 1')
					return super.exec(sql)
				}
			}
			useDatabase(Impatient)
		}

		it('waits for another process that is moving many keys', async () => {
			await makeOldFile()
			await useImpatientDatabase()
			const raw = await openRaw(driver, shared())
			raw.db.exec('BEGIN IMMEDIATE')
			const opening = openStore()
			await new Promise(resolve => setTimeout(resolve, 100))
			raw.db.exec('COMMIT')
			raw.close()
			const store = await opening
			await expectEveryType(await store.account('a'))
			store.close()
		})

		it('fails after two minutes when another process does not unlock it', async () => {
			await makeOldFile()
			await useImpatientDatabase()
			const raw = await openRaw(driver, shared())
			raw.db.exec('BEGIN IMMEDIATE')
			const { now } = performance
			let time = 0
			performance.now = () => (time += 50_000)
			try {
				await expect(openStore()).rejects.toThrow(/converted once, and that failed: .*locked/)
			} finally {
				performance.now = now
			}

			raw.close()
		})

		it('is refused by those revisions from then on, also by a process that has it open', async () => {
			await makeOldFile()
			const raw = await openRaw(driver, shared())
			const old = prepareOld(raw)
			expect(old.loadCreds.get('a')).toBeDefined()
			const store = await openStore()
			// a login without its keys would break, and so would one that two processes change
			expect(() => old.get.get('a', 'session', 'peer_1.0')).toThrow(/no such column/)
			expect(() => old.set.run('a', 'session', 'peer_1.0', '1')).toThrow(/view/)
			expect(() => old.loadCreds.get('a')).toThrow(/no such column/)
			for (const id of ['a', 'new']) expect(() => old.saveCreds.run(id, '{}')).toThrow(/view/)
			// opening it again
			raw.db.exec(OLD_SCHEMA)
			expect(() => prepareOld(raw)).toThrow(/no such column/)
			raw.close()
			expect((await store.account('a')).state.creds.advSecretKey).toBe('login')
			await expectEveryType(await store.account('a'))
			store.close()
		})

		it('is refused by those revisions when it is new too, as they would pair its accounts again', async () => {
			const store = await openStore()
			await saveSession(await store.account('a'), 'p', 1)
			const raw = await openRaw(driver, shared())
			raw.db.exec(OLD_SCHEMA)
			expect(() => prepareOld(raw)).toThrow(/no such column/)
			raw.close()
			store.close()
			const again = await openStore()
			expect(await firstByteOf(await again.account('a'), 'p')).toBe(1)
			again.close()
		})

		it('is opened when another process prepared it a moment earlier', async () => {
			;(await openStore(file('other.db'))).close()
			const other = await openRaw(driver, file('other.db'))
			const { schema } = other.row("SELECT group_concat(sql, ';') AS schema FROM sqlite_master")
			other.close()
			const raw = await openRaw(driver, shared())
			let isFirstLook = true
			class Overtaken extends (await loadDriver(driver)) {
				override prepare(sql: string) {
					const statement = super.prepare(sql)
					if (!sql.includes('sqlite_master')) return statement
					const iterate = statement.iterate.bind(statement)
					statement.iterate = (...params) => {
						const found = [...(iterate(...params) as IterableIterator<unknown>)]
						if (isFirstLook)
							raw.db.exec(`${schema}; INSERT INTO baileys_creds VALUES ('a', '{"advSecretKey":"login"}', NULL)`)
						isFirstLook = false
						return found.values()
					}

					return statement
				}
			}
			useDatabase(Overtaken)
			const store = await openStore()
			expect(isFirstLook).toBe(false)
			expect((await store.account('a')).state.creds.advSecretKey).toBe('login')
			store.close()
			raw.close()
		})

		it('is not called one of those when it is new and can not be prepared', async () => {
			class Full extends (await loadDriver(driver)) {
				override exec(sql: string) {
					if (sql.includes('CREATE TABLE baileys_keys')) throw new Error('database or disk is full')
					return super.exec(sql)
				}
			}
			useDatabase(Full)
			await expect(openStore()).rejects.toThrow(/^database or disk is full$/)
		})

		it.each(['new', 'converted'])('is opened while another process writes to it, once it is %s', async kind => {
			if (kind === 'converted') await makeOldFile()
			;(await openStore()).close()
			const raw = await openRaw(driver, shared())
			raw.db.exec('BEGIN IMMEDIATE')
			const started = performance.now()
			;(await openStore()).close()
			// it would wait for 5 seconds
			expect(performance.now() - started).toBeLessThan(4000)
			raw.db.exec('COMMIT')
			raw.close()
		})
	})

	it('finds every type where files of users have it', async () => {
		const store = await openStore()
		const a = await store.account('a')
		await saveSession(a, 'p', 1)
		const raw = await openRaw(driver, shared())
		// not computed, so that a change of the places is noticed: the keys of every user would be missing after it
		const places: [area: number, letter: string, type: string][] = [
			[0, 's', 'session'],
			[0, 'i', 'identity-key'],
			[0, 'd', 'device-list'],
			[0, 't', 'tctoken'],
			[0, 'm', 'message-secret'],
			[1, 'l', 'lid-mapping'],
			[2, 'k', 'sender-key'],
			[2, 'm', 'sender-key-memory'],
			[3, 'p', 'pre-key'],
			[4, 'app-state-sync-version', 'app-state-sync-version'],
			[4, 'of the app', 'of the app']
		]
		for (const [area, letter, type] of places) {
			raw.db.exec(`INSERT INTO baileys_keys VALUES (1, ${area}, 'x', '${letter}', '"${type}"')`)
		}

		raw.close()
		for (const [, , type] of places) expect(await a.state.keys.get(type as 'session', ['x'])).toEqual({ x: type })
		store.close()
	})

	it('writes nothing for a change without records, and deletes an account that only has keys', async () => {
		const store = await openStore()
		const a = await store.account('a')
		await a.state.keys.set({})
		await a.state.keys.set({ session: {} })
		const raw = await openRaw(driver, shared())
		expect(raw.row('SELECT count(*) AS n FROM baileys_account_numbers').n).toBe(0)
		raw.close()
		await saveSession(a, 'p', 1)
		expect(await store.deleteAccount('a')).toBe(true)
		expect(await store.deleteAccount('a')).toBe(false)
		store.close()
	})

	it('leaves rows of a kind it does not know alone until the keys of the account are deleted', async () => {
		const store = await openStore()
		const [a, b] = [await store.account('a'), await store.account('b')]
		await Promise.all([a.state.keys.set(everyType()), saveSession(b, 'peer_1.0', 1)])
		const raw = await openRaw(driver, shared())
		const unknown =
			"SELECT group_concat(account || area || id || hex(value)) AS found FROM baileys_keys WHERE type = 'z'"
		for (const account of [1, 2]) {
			for (const area of [0, 1, 2, 3]) {
				raw.db.exec(`INSERT INTO baileys_keys VALUES (${account}, ${area}, 'peer_1.0', 'z', X'FF')`)
			}
		}

		await expectEveryType(a)
		for (const [type, records] of Object.entries(everyType())) {
			expect(await collect(a.state.keys.listIds!(type as 'session'))).toEqual(Object.keys(records))
			const listed = (await collect(a.state.keys.list!(type as 'session'))) as [string, unknown][]
			expect(comparable(Object.fromEntries(listed))).toEqual(comparable(records))
		}

		await saveSession(a, 'peer_1.0', 2)
		await a.state.keys.set({ session: { 'peer_1.0': null } })
		expect(raw.row(unknown).found).toBe(
			[1, 2].flatMap(account => [0, 1, 2, 3].map(area => `${account}${area}peer_1.0FF`)).join()
		)
		await a.state.keys.clear!()
		expect(raw.row(unknown).found).toBe([0, 1, 2, 3].map(area => `2${area}peer_1.0FF`).join())
		await store.deleteAccount('b')
		expect(raw.row(unknown).found).toBeNull()
		raw.close()
		store.close()
	})

	describe('the number of an account', () => {
		it('does not go to another one after a deletion', async () => {
			const [store, other] = [await openStore(), await openStore()]
			const [a, open] = [await store.account('a'), await other.account('a')]
			await saveSession(a, 'p', 1)
			expect(await firstByteOf(open, 'p')).toBe(1)
			await store.deleteAccount('a')
			const b = await store.account('b')
			await saveSession(b, 'q', 2)
			// this process doesn't know about the deletion
			await saveSession(open, 'p', 3)
			expect(await firstByteOf(b, 'p')).toBeUndefined()
			expect(await firstByteOf(await store.account('a'), 'p')).toBe(3)
			store.close()
			other.close()
		})

		it('is found when another process saved the first key', async () => {
			const [store, other] = [await openStore(), await openStore()]
			const [here, there] = [await store.account('a'), await other.account('a')]
			expect(await firstByteOf(here, 'p')).toBeUndefined()
			expect(await collect(here.state.keys.listIds!('session'))).toEqual([])
			await saveSession(there, 'p', 1)
			expect(await firstByteOf(here, 'p')).toBe(1)
			expect(await collect(here.state.keys.listIds!('session'))).toEqual(['p'])
			await here.state.keys.clear!()
			expect(await firstByteOf(there, 'p')).toBeUndefined()
			store.close()
			other.close()
		})

		it('is its own after a first change that failed', async () => {
			const [store, other] = [await openStore(), await openStore()]
			const raw = await openRaw(driver, shared())
			raw.db.exec(
				"CREATE TRIGGER fail BEFORE INSERT ON baileys_keys WHEN NEW.id = 'bad' BEGIN SELECT RAISE(ABORT, 'bad row'); END"
			)
			raw.close()
			const [a, b] = [await store.account('a'), await other.account('b')]
			const failing = a.state.keys.set({ session: { p: bytes(1), bad: bytes(1) } })
			// better-sqlite3 keeps the error class of the first test file that loads it, which toThrow() doesn't accept
			await expect(failing).rejects.toMatchObject({ message: 'bad row' })
			await saveSession(b, 'p', 2)
			await saveSession(a, 'q', 1)
			expect([await firstByteOf(a, 'p'), await firstByteOf(a, 'q')]).toEqual([undefined, 1])
			expect([await firstByteOf(b, 'p'), await firstByteOf(b, 'q')]).toEqual([2, undefined])
			store.close()
			other.close()
		})
	})

	describe('importAccount()', () => {
		const seed = async (name: string, secret: string) => {
			const own = await openOwn(file(name))
			own.state.creds.advSecretKey = secret
			await own.saveCreds()
			await own.state.keys.set(everyType())
			own.close()
		}

		it('copies every record, once, and leaves the old file as it was', async () => {
			await seed('own.db', 'login')
			const before = readFileSync(file('own.db'), 'hex')
			const store = await openStore()
			const other = await store.account('b')
			await saveSession(other, 'peer_1.0', 99)
			const source = { dbPath: file('own.db'), accountId: 'a' }
			expect(await store.importAccount(source)).toEqual({ migrated: true, keys: 11 })
			expect(readFileSync(file('own.db'), 'hex')).toBe(before)

			const account = await store.account('a')
			expect(account.state.creds.advSecretKey).toBe('login')
			await expectEveryType(account)
			await saveSession(account, 'peer_1.0', 77)
			await account.saveCreds()
			expect(await store.importAccount(source)).toEqual({ migrated: false, keys: 0 })
			expect([await firstByteOf(account, 'peer_1.0'), await firstByteOf(other, 'peer_1.0')]).toEqual([77, 99])
			store.close()
		})

		it('copies an account within one file', async () => {
			await seed('shared.db', 'login')
			const store = await openStore()
			expect(await store.importAccount({ dbPath: shared(), accountId: 'a' })).toEqual({ migrated: true, keys: 11 })
			await expectEveryType(await store.account('a'))
			store.close()
		})

		it('waits for the disk during the copy only', async () => {
			await seed('own.db', 'login')
			const settings: string[] = []
			class Recorded extends (await loadDriver(driver)) {
				override exec(sql: string) {
					if (/PRAGMA (synchronous|fullfsync)/.test(sql)) settings.push(sql.replace('PRAGMA ', ''))
					return super.exec(sql)
				}
			}
			useDatabase(Recorded)
			const store = await openStore()
			await store.importAccount({ dbPath: file('own.db'), accountId: 'a' })
			expect(settings).toEqual([
				'synchronous = NORMAL',
				'synchronous = FULL',
				'fullfsync = 1',
				'fullfsync = 0',
				'synchronous = NORMAL'
			])
			store.close()
		})

		it('saves bytes for the same records as a change does', async () => {
			await seed('own.db', 'login')
			const own = await openOwn(file('own.db'))
			const session = { _sessions: {}, version: 'v1' }
			await own.state.keys.set({ session: { real: session as unknown as SignalDataTypeMap['session'] } })
			own.close()
			const store = await openStore()
			await store.importAccount({ dbPath: file('own.db'), accountId: 'a' })
			const a = await store.account('a')
			expect(await a.state.keys.get('session', ['real'])).toEqual({ real: session })
			const raw = await openRaw(driver, shared())
			const types = "SELECT DISTINCT type FROM baileys_keys WHERE typeof(value) = 'blob' ORDER BY type"
			expect(raw.row(`SELECT group_concat(type, '') AS types FROM (${types})`).types).toBe('ikms')
			raw.close()
			store.close()
		})

		it('refuses an ID that has keys but no credentials, as they are of another login', async () => {
			await seed('own.db', 'login')
			const store = await openStore()
			const a = await store.account('a')
			await saveSession(a, 'p', 1)
			a.close()
			const source = { dbPath: file('own.db'), accountId: 'a' }
			await expect(store.importAccount(source)).rejects.toThrow(/already in this store/)
			await store.deleteAccount('a')
			// the other way round
			const b = await store.account('b')
			await b.saveCreds()
			b.close()
			await expect(store.importAccount({ ...source, accountId: 'b' })).rejects.toThrow(/already in this store/)
			expect(await store.importAccount(source)).toMatchObject({ migrated: true })
			expect(await firstByteOf(await store.account('a'), 'p')).toBeUndefined()
			store.close()
		})

		it('refuses an ID that is in use, or an old file that changed after the copy', async () => {
			await seed('own.db', 'login')
			await seed('other.db', 'other login')
			const store = await openStore()
			const unsaved = await store.account('a')
			const source = { dbPath: file('own.db'), accountId: 'a' }
			await expect(store.importAccount(source)).rejects.toThrow(/is open in this store/)
			unsaved.close()
			await store.importAccount(source)
			await expect(store.importAccount({ dbPath: file('other.db'), accountId: 'a' })).rejects.toThrow(
				/already in this store.*deleteAccount/
			)

			const own = await openOwn(file('own.db'))
			await saveSession(own, 'peer_1.0', 88)
			own.close()
			await expect(store.importAccount(source)).rejects.toThrow(/already in this store/)

			await store.deleteAccount('a')
			expect(await store.importAccount(source)).toEqual({ migrated: true, keys: 11 })
			expect(await firstByteOf(await store.account('a'), 'peer_1.0')).toBe(88)
			store.close()
		})

		it('refuses a source that is not the file of an account, and changes nothing', async () => {
			const store = await openStore()
			const importFrom = (dbPath: string) => store.importAccount({ dbPath, accountId: 'a' })
			await seed('own.db', 'login')
			for (const dbPath of ['', ':memory:', 'file:own.db', 'FILE:own.db?mode=memory', `${file('own.db')} `]) {
				await expect(importFrom(dbPath)).rejects.toThrow(/`dbPath` must/)
			}

			await expect(importFrom(file('typo.db'))).rejects.toThrow(/no file at .*typo\.db/)
			await expect(importFrom(shared())).rejects.toThrow(/no credentials/)
			await fs.link(file('own.db'), file('hardlink.db'))
			await expect(importFrom(file('own.db'))).rejects.toThrow(/hard links.*original path.*Don't copy/)
			await expect(importFrom(file('hardlink.db'))).rejects.toThrow(/hard links/)
			await fs.rm(file('hardlink.db'))
			const own = await openOwn(file('own.db'))
			await saveSession(own, 'a\0b', 1)
			own.close()
			await expect(importFrom(file('own.db'))).rejects.toThrow(/NUL character/)
			expect(await store.listAccounts()).toEqual([])
			store.close()
			// the SQLite of macOS, which Bun uses there, keeps empty `-wal` files after close()
			const databases = readdirSync(dir).filter(name => !/-(wal|shm)$/.test(name))
			expect(databases.sort()).toEqual(['own.db', 'shared.db'])
		})

		it.each([
			['the credentials', "UPDATE creds SET value = '{broken'"],
			['the credentials, which are no object', "UPDATE creds SET value = 'null'"],
			['a key', "UPDATE signal_keys SET value = 'myPrivateKey{' WHERE type = 'session'"]
		])('refuses a source where %s cannot be read', async (_, damage) => {
			await seed('own.db', 'login')
			const raw = await openRaw(driver, file('own.db'))
			raw.db.exec(damage)
			raw.close()
			const store = await openStore()
			const error = await store.importAccount({ dbPath: file('own.db'), accountId: 'a' }).catch(err => err)
			expect(error.message).toMatch(/damaged record/)
			expect(error.message).not.toMatch(/myPrivateKey/)
			expect(await store.listAccounts()).toEqual([])
			store.close()
		})

		it('has a way back to a file of its own', async () => {
			await seed('own.db', 'login')
			const store = await openStore()
			await store.importAccount({ dbPath: file('own.db'), accountId: 'a' })
			const [from, to] = [await store.account('a'), await openOwn(file('new.db'))]
			const { verified } = await migrateAuthState({ from: from.state, to: to.state })
			expect(verified).toBe(true)
			await to.saveCreds()
			store.close()
			to.close()
			const own = await openOwn(file('new.db'))
			expect(own.state.creds.advSecretKey).toBe('login')
			await expectEveryType(own)
			own.close()
		})
	})
})
