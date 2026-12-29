/** `openSqliteAuthStore`: several accounts in one file. */
import { promises as fs, readdirSync, readFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import P from 'pino'
import { proto } from 'protococktail'
import type { SignalDataSet, SignalDataTypeMap } from '../../Types'
import { addTransactionCapability } from '../../Utils/auth-utils'
import { BufferJSON } from '../../Utils/generics'
import { memberInsert } from '../../Utils/member-pairs'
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

	it.each(['own', 'shared'])('only inserts fresh pairs together in the %s file', async kind => {
		const store = await openStore()
		const path = kind === 'own' ? file('own.db') : shared()
		const account = kind === 'own' ? await openOwn(path) : await store.account('a')
		const { keys } = account.state
		const insert = memberInsert(keys)!
		const pnUser = '00123456789'
		const lidUser = '98765432109876543210'
		const pair = { pnUser, lidUser }
		const other = { pnUser: '5555', lidUser: '2222' }
		try {
			await saveSession(await store.account('b'), pnUser + '.0', 3)
			for (const id of [pnUser + '.4_status', pnUser + '_128.99']) {
				await saveSession(account, id, 2)
				expect(await insert([other, pair])).toBeUndefined()
				expect(await keys.get('lid-mapping', [other.pnUser])).toEqual({})
				await keys.set({ session: { [id]: null } })
			}

			// A prefix alone is not a match for a phone number.
			await saveSession(account, pnUser + '1.0', 1)
			expect(await insert([pair])).toEqual(new Set())
			expect(await insert([pair, { pnUser: '1234', lidUser: '4321' }])).toEqual(new Set([pnUser]))
			expect(await keys.get('lid-mapping', ['4321_reverse'])).toEqual({ '4321_reverse': '1234' })
			expect(await insert([pair])).toEqual(new Set([pnUser]))
			expect(await keys.get('lid-mapping', [pnUser, lidUser + '_reverse'])).toEqual({
				[pnUser]: lidUser,
				[lidUser + '_reverse']: pnUser
			})
			expect(await insert([{ pnUser, lidUser: other.lidUser }])).toBeUndefined()
			expect(await insert([{ pnUser: other.pnUser, lidUser }])).toBeUndefined()
			expect(await keys.get('lid-mapping', [other.pnUser, other.lidUser + '_reverse'])).toEqual({})

			const raw = await openRaw(driver, path)
			raw.db.exec(`CREATE TRIGGER fail BEFORE INSERT ON ${kind === 'own' ? 'signal_keys' : 'baileys_account_keys'}
				WHEN NEW.id = '2222_reverse' BEGIN SELECT RAISE(ABORT, 'bad reverse'); END`)
			raw.close()
			await expect(insert([other])).rejects.toMatchObject({ message: expect.stringContaining('bad reverse') })
			expect(await keys.get('lid-mapping', [other.pnUser, other.lidUser + '_reverse'])).toEqual({})
		} finally {
			account.close()
			store.close()
		}

		await expect(insert([other])).rejects.toBeDefined()
	})

	it('refuses new members of an account that was closed while the store is open', async () => {
		const store = await openStore()
		const account = await store.account('a')
		account.close()
		await expect(memberInsert(account.state.keys)!([{ pnUser: '111', lidUser: '222' }])).rejects.toThrow(
			/auth state is closed/
		)
		expect(await (await store.account('a')).state.keys.get('lid-mapping', ['111'])).toEqual({})
		store.close()
	})

	it('falls back to get and set on SQLite builds without JSON or with a wrapped store', async () => {
		const Database = await loadDriver(driver)
		useDatabase(
			class extends Database {
				override prepare(sql: string) {
					if (sql.includes('json_each')) throw new Error('no such table: json_each')
					return super.prepare(sql)
				}
			}
		)
		const account = await openOwn(file('own.db'))
		const { keys } = account.state
		try {
			expect(await memberInsert(keys)!([{ pnUser: '111', lidUser: '222' }])).toBeUndefined()
			await keys.set({ 'lid-mapping': { '111': '222' } })
			expect(await keys.get('lid-mapping', ['111'])).toEqual({ '111': '222' })
			expect(memberInsert({ ...keys })).toBeUndefined()
			const { get, set } = keys
			keys.get = get.bind(keys)
			expect(memberInsert(keys)).toBeUndefined()
			keys.get = get
			keys.set = set.bind(keys)
			expect(memberInsert(keys)).toBeUndefined()
		} finally {
			account.close()
		}
	})

	it.each(['own', 'shared'])(
		'saves many pairs with few statements in the %s file without crossing accounts or types',
		async kind => {
			const Database = await loadDriver(driver)
			let executions = 0
			const count =
				<T>(run: (...args: unknown[]) => T) =>
				(...args: unknown[]) => {
					executions++
					return run(...args)
				}

			useDatabase(
				class extends Database {
					override prepare(sql: string) {
						const statement = super.prepare(sql)
						return {
							get: count(statement.get.bind(statement)),
							run: count(statement.run.bind(statement)),
							iterate: count(statement.iterate.bind(statement))
						}
					}
				}
			)
			const store = await openStore()
			const account = kind === 'own' ? await openOwn(file('own.db')) : await store.account('a')
			const { keys } = account.state
			const ids = Array.from({ length: 1001 }, (_, i) => `peer-${i}`)
			const mappings = Object.fromEntries(ids.map(id => [id, `value-"${id}"`]))
			try {
				await (await store.account('b')).state.keys.set({ 'lid-mapping': { 'peer-0': 'other', missing: 'other' } })
				executions = 0
				await keys.set({ 'lid-mapping': mappings, session: { 'peer-0': bytes(1), missing: bytes(2) } })
				expect(executions).toBeGreaterThan(0)
				expect(executions).toBeLessThan(20)
				const requested = [...ids, 'peer-0', 'missing']
				expect(await keys.get('lid-mapping', requested)).toEqual(mappings)
				expect(await keys.get('session', requested)).toEqual({ 'peer-0': bytes(1), missing: bytes(2) })

				await keys.set({ 'lid-mapping': { ...mappings, 'peer-0': null, 'peer-1000': 'new', 'peer-23': null } })
				delete mappings['peer-0']
				delete mappings['peer-23']
				mappings['peer-1000'] = 'new'
				expect(await keys.get('lid-mapping', requested)).toEqual(mappings)

				const raw = await openRaw(driver, kind === 'own' ? file('own.db') : shared())
				raw.db.exec(
					`CREATE TRIGGER fail BEFORE INSERT ON ${kind === 'own' ? 'signal_keys' : 'baileys_account_keys'}
				WHEN NEW.id = 'bad' BEGIN SELECT RAISE(ABORT, 'bad row'); END`
				)
				raw.close()
				await expect(keys.set({ 'lid-mapping': { ...mappings, 'peer-1': 'wrong', bad: 'bad' } })).rejects.toMatchObject(
					{
						message: expect.stringContaining('bad row')
					}
				)
				expect(await keys.get('lid-mapping', ['peer-1', 'bad'])).toEqual({ 'peer-1': mappings['peer-1'] })
			} finally {
				account.close()
				store.close()
			}
		}
	)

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
			"CREATE TRIGGER fail BEFORE INSERT ON baileys_account_keys WHEN NEW.id = 'bad' BEGIN SELECT RAISE(ABORT, 'bad row'); END"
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

	it('saves one record without a transaction around it, except with Bun on macOS, and several in one', async () => {
		let started = 0
		class Counting extends (await loadDriver(driver)) {
			override exec(sql: string) {
				if (sql.startsWith('BEGIN')) started++
				return super.exec(sql)
			}

			transaction(run: (arg: unknown) => void) {
				const { immediate } = (
					super['transaction' as 'exec'] as unknown as (fn: typeof run) => { immediate: typeof run }
				).call(this, run)
				return {
					immediate: (arg: unknown) => {
						started++
						return immediate(arg)
					}
				}
			}
		}
		useDatabase(Counting)
		const store = await openStore()
		const [a, b] = [await store.account('a'), await store.account('b')]
		const raw = await openRaw(driver, shared())
		const saved = () => raw.row('SELECT count(*) AS count FROM baileys_account_keys').count
		// Bun on macOS keeps the transaction, so that the system can take back memory of the page cache
		const one = driver === 'bun:sqlite' && process.platform === 'darwin' ? 1 : 0
		started = 0
		await saveSession(a, 'p', 1)
		await saveSession(b, 'p', 2)
		expect([saved(), started]).toEqual([2, 2 * one])
		await a.state.keys.set({ session: { p: null } })
		expect([saved(), started]).toEqual([1, 3 * one])
		await a.state.keys.set({ session: { p: bytes(3) }, 'identity-key': { p: bytes(4) } })
		expect([saved(), started]).toEqual([3, 3 * one + 1])
		expect([await firstByteOf(a, 'p'), await firstByteOf(b, 'p')]).toEqual([3, 2])
		raw.close()
		store.close()
	})

	it('undoes one record when a trigger of the app fails after its row was saved', async () => {
		;(await openStore()).close()
		const raw = await openRaw(driver, shared())
		raw.db.exec("CREATE TRIGGER fail AFTER INSERT ON baileys_account_keys BEGIN SELECT RAISE(FAIL, 'bad row'); END")
		const store = await openStore()
		await expect(saveSession(await store.account('a'), 'p', 1)).rejects.toMatchObject({ message: 'bad row' })
		expect(raw.row('SELECT count(*) AS count FROM baileys_account_keys').count).toBe(0)
		raw.close()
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
		const ids = ["x' OR '1'='1", '"; DROP TABLE baileys_accounts; --', '%', 'A', 'a', 'konto-ü-😀']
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

			const insert = memberInsert(a.state.keys)!
			await expect(during(() => insert([{ pnUser: '111', lidUser: '222' }]))).rejects.toThrow(refusal)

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
				raw.db.exec('BEGIN IMMEDIATE; UPDATE baileys_account_keys SET value = \'"other"\'')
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
			expect(runs).toBe(1)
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
			raw.db.exec("UPDATE baileys_accounts SET value = '{broken'")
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
			expect(await account.state.keys.get('session', Array(130).fill(id))).toEqual({})
			store.close()
		})

		// better-sqlite3 runs its own COMMIT and ROLLBACK, which a test can't make fail
		const itBuiltIn = driver === 'better-sqlite3' ? it.skip : it
		itBuiltIn.each(['two records', 'new members'])(
			'end the store when %s could not be undone, and a new store works',
			async kind => {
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
				const saving =
					kind === 'two records'
						? a.state.keys.set({ session: { p: bytes(2), q: bytes(2) } })
						: memberInsert(a.state.keys)!([{ pnUser: '111', lidUser: '222' }])
				await expect(saving).rejects.toThrow('disk I/O error')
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
			}
		)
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
			['a key', "UPDATE signal_keys SET value = 'private{' WHERE type = 'session'"]
		])('refuses a source where %s cannot be read', async (_, damage) => {
			await seed('own.db', 'login')
			const raw = await openRaw(driver, file('own.db'))
			raw.db.exec(damage)
			raw.close()
			const store = await openStore()
			const error = await store.importAccount({ dbPath: file('own.db'), accountId: 'a' }).catch(err => err)
			expect(error.message).toMatch(/damaged record/)
			expect(error.message).not.toMatch(/private/)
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
