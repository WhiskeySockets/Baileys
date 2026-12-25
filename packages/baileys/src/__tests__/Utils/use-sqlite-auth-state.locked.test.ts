/**
 * What happens to reads and writes of `useSqliteAuthState` while someone else has the database locked. A write that
 * was called must not be lost, whatever comes after it.
 */
import { jest } from '@jest/globals'
import { AsyncLocalStorage } from 'async_hooks'
import { spawn } from 'child_process'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { performance } from 'perf_hooks'
import {
	type BunSqliteDatabase,
	deleteSqliteAuthStateAccount,
	type NodeSqliteDatabase,
	type SqliteAuthStateDriver,
	sqliteDriverLoaders,
	useSqliteAuthState
} from '../../Utils/use-sqlite-auth-state'

const isBun = process.versions.bun !== undefined
const hasNodeSqlite = await sqliteDriverLoaders['node:sqlite']().then(
	() => true,
	() => false
)
const DRIVERS: SqliteAuthStateDriver[] = isBun
	? ['bun:sqlite']
	: ['better-sqlite3', ...(hasNodeSqlite ? ['node:sqlite' as const] : [])]

const bytes = (fill: number) => Buffer.alloc(32, fill)

describe.each(DRIVERS)('useSqliteAuthState on a locked database (%s)', driver => {
	let dir: string
	let dbPath: string
	const cleanups: (() => void)[] = []

	beforeEach(async () => {
		dir = await fs.mkdtemp(join(tmpdir(), 'baileys-sqlite-locked-'))
		dbPath = join(dir, 'auth.db')
	})

	afterEach(async () => {
		for (const cleanup of cleanups.splice(0)) cleanup()
		await fs.rm(dir, { recursive: true, force: true })
	})

	/** Locks a file from this process, until `unlock()`. */
	const lock = async (path = dbPath) => {
		const Database = (await sqliteDriverLoaders[driver]()) as new (path: string) => NodeSqliteDatabase
		const db = new Database(path)
		db.exec('BEGIN IMMEDIATE')
		let isLocked = true
		const unlock = () => {
			if (!isLocked) return
			isLocked = false
			db.exec('ROLLBACK')
			if (isBun) (db as unknown as BunSqliteDatabase).close(true)
			else db.close()
		}

		cleanups.push(unlock)
		return unlock
	}

	/** Locks the file from another process, which unlocks it even while this one is blocked. */
	const lockElsewhere = async (ms: number) => {
		const script = `
			const Database = ${isBun ? "require('bun:sqlite').Database" : "require('better-sqlite3')"}
			const db = new Database(process.argv[1])
			db.exec('BEGIN IMMEDIATE')
			process.stdout.write('locked')
			setTimeout(() => db.exec('ROLLBACK'), ${ms})
		`
		const child = spawn(process.execPath, ['-e', script, dbPath], { stdio: ['ignore', 'pipe', 'inherit'] })
		cleanups.push(() => child.kill())
		await new Promise((resolve, reject) => {
			child.stdout.once('data', resolve)
			child.once('exit', () => reject(new Error('could not lock the database')))
		})
	}

	const readBack = async (accountId?: string) => {
		const store = await useSqliteAuthState({ dbPath, driver, accountId })
		const { a } = await store.state.keys.get('session', ['a'])
		const { advSecretKey } = store.state.creds
		store.close()
		return { a, advSecretKey }
	}

	it('saves what was written before close(), even if nobody waited for it', async () => {
		const store = await useSqliteAuthState({ dbPath, driver })
		await store.saveCreds()
		await lockElsewhere(300)
		store.state.creds.advSecretKey = 'before close'
		const writes = [
			store.state.keys.set({ session: { a: bytes(1) } }),
			store.state.keys.set({ session: { a: bytes(2) } }),
			store.saveCreds()
		]
		store.close()
		expect((await Promise.allSettled(writes)).map(({ status }) => status)).toEqual(Array(3).fill('fulfilled'))
		expect(await readBack()).toEqual({ a: bytes(2), advSecretKey: 'before close' })
	})

	it('does not keep the transaction in memory in which a waiting write was made', async () => {
		const store = await useSqliteAuthState({ dbPath, driver })
		await store.saveCreds()
		const unlock = await lock()
		const context = new AsyncLocalStorage<object>()
		const kept: unknown[] = []
		const { setTimeout } = globalThis
		const spy = jest.spyOn(globalThis, 'setTimeout').mockImplementation(((...args: Parameters<typeof setTimeout>) => {
			kept.push(context.getStore())
			return setTimeout(...args)
		}) as typeof setTimeout)
		try {
			const write = context.run({}, () => store.state.keys.set({ session: { a: bytes(1) } }))
			await new Promise(resolve => setImmediate(resolve))
			unlock()
			await write
		} finally {
			spy.mockRestore()
			store.close()
		}

		expect(kept.length).toBeGreaterThan(0)
		expect(kept.filter(Boolean)).toEqual([])
	})

	it('saves what an account of a shared file wrote before its close(), so nothing comes back after a delete', async () => {
		const open = (accountId: string) => useSqliteAuthState({ dbPath, driver, accountId })
		const [a, b] = [await open('a'), await open('b')]
		await a.saveCreds()
		await lockElsewhere(300)
		const writes = [
			b.state.keys.set({ session: { a: bytes(1) } }),
			a.state.keys.set({ session: { a: bytes(2) } }),
			b.state.keys.set({ session: { a: bytes(3) } })
		]
		a.close()
		await deleteSqliteAuthStateAccount({ dbPath, accountId: 'a', driver })
		await Promise.all(writes)
		expect((await readBack('a')).a).toBeUndefined()
		expect((await readBack('b')).a).toEqual(bytes(3))
		b.close()
	})

	it.each([undefined, 'a'])(
		'reads what was written before when the app opens the file again without close() (account %s)',
		async accountId => {
			const first = await useSqliteAuthState({ dbPath, driver, accountId })
			await first.saveCreds()
			await lockElsewhere(300)
			first.state.creds.advSecretKey = 'just paired'
			// as in `ev.on('creds.update', saveCreds)`, where nobody waits for it
			const writes = [first.state.keys.set({ session: { a: bytes(1) } }), first.saveCreds()]

			const second = await useSqliteAuthState({ dbPath, driver, accountId })
			expect(second.state.creds.advSecretKey).toBe('just paired')
			expect(await second.state.keys.get('session', ['a'])).toEqual({ a: bytes(1) })
			await second.saveCreds()
			await Promise.all(writes)
			first.close()
			second.close()
			expect(await readBack(accountId)).toEqual({ a: bytes(1), advSecretKey: 'just paired' })
		}
	)

	it('saves what was written before the process exits', async () => {
		const store = await useSqliteAuthState({ dbPath, driver })
		const Database = (await sqliteDriverLoaders[driver]()) as new (path: string) => NodeSqliteDatabase
		const raw = new Database(dbPath)
		const saved = raw.prepare("SELECT value FROM signal_keys WHERE type = 'session' AND id = 'a'")
		const before = process.listeners('exit')
		await lockElsewhere(300)
		const write = store.state.keys.set({ session: { a: bytes(1) } })
		const added = process.listeners('exit').filter(listener => !before.includes(listener))
		expect(added).toHaveLength(1)
		added[0]!(0)
		// at once, because the write would also be saved later if the process went on
		expect(saved.get()).toBeTruthy()
		raw.close()
		expect((await readBack()).a).toEqual(bytes(1))
		await write
		await new Promise(resolve => setTimeout(resolve, 50))
		expect(process.listeners('exit')).toEqual(before)
		store.close()
	})

	it('keeps the order of writes, and one that fails does not stop the others', async () => {
		const store = await useSqliteAuthState({ dbPath, driver })
		const Database = (await sqliteDriverLoaders[driver]()) as new (path: string) => NodeSqliteDatabase
		const raw = new Database(dbPath)
		raw.exec("CREATE TRIGGER t BEFORE INSERT ON signal_keys WHEN NEW.id = 'bad' BEGIN SELECT RAISE(ABORT, 'bad'); END")
		raw.close()
		const unlock = await lock()
		const { keys } = store.state
		const writes = [
			keys.set({ session: { a: bytes(1), b: bytes(1) } }),
			keys.set({ session: { a: bytes(2), bad: bytes(2) } }),
			keys.set({ session: { b: null } }),
			(async () => keys.clear!())(),
			keys.set({ session: { a: bytes(3) } })
		]
		setTimeout(unlock, 50)
		expect((await Promise.allSettled(writes)).map(({ status }) => status)).toEqual([
			'fulfilled',
			'rejected',
			'fulfilled',
			'fulfilled',
			'fulfilled'
		])
		expect(await keys.get('session', ['a', 'b', 'bad'])).toEqual({ a: bytes(3) })
		store.close()
	})

	it('fails every waiting write after 5 seconds, and nobody reads a value that is not saved', async () => {
		const store = await useSqliteAuthState({ dbPath, driver })
		const { keys } = store.state
		await keys.set({ session: { a: bytes(1), b: bytes(1) } })
		await lock()
		let longest = 0
		let last = performance.now()
		const timer = setInterval(() => {
			const now = performance.now()
			longest = Math.max(longest, now - last)
			last = now
		}, 5)
		try {
			const started = performance.now()
			const writes = Array.from({ length: 300 }, (_, i) => keys.set({ session: { a: bytes(i % 256) } }))
			const read = keys.get('session', ['a'])
			expect(await keys.get('session', ['b'])).toEqual({ b: bytes(1) })
			expect(performance.now() - started).toBeLessThan(2_000)
			const results = await Promise.allSettled(writes)
			const took = performance.now() - started

			for (const result of results) {
				expect(result.status).toBe('rejected')
				expect(String((result as PromiseRejectedResult).reason)).toMatch(/locked/)
			}

			expect(await read).toEqual({ a: bytes(1) })
			expect(await keys.get('session', ['a'])).toEqual({ a: bytes(1) })
			expect(took).toBeGreaterThan(4_900)
			expect(took).toBeLessThan(8_000)
			expect(longest).toBeLessThan(1_000)
		} finally {
			clearInterval(timer)
			store.close()
		}
	}, 60_000)

	it.each([undefined, 'a'])(
		'reads a record after the writes that wait for it, and others at once (account %s)',
		async accountId => {
			const open = (id = accountId) => useSqliteAuthState({ dbPath, driver, accountId: id })
			const [store, second, other] = [await open(), await open(), accountId ? await open('other') : undefined]
			const { keys } = store.state
			await keys.set({ session: { a: bytes(1), b: bytes(1), c: bytes(1) }, 'device-list': { a: ['0'] } })
			await other?.state.keys.set({ session: { a: bytes(9) } })
			const unlock = await lock()
			const write = keys.set({ session: { a: bytes(2), b: null } })

			let read = 0
			const reads = [store, second].flatMap(({ state }) => [
				(async (): Promise<unknown> => state.keys.get('session', ['a', 'b', 'c']))(),
				(async (): Promise<unknown> => {
					const listed: unknown[] = []
					for await (const row of state.keys.list!('session')) listed.push(row)
					return Object.fromEntries(listed as [string, unknown][])
				})()
			])
			for (const one of reads) void one.then(() => read++)
			expect(await keys.get('session', ['c'])).toEqual({ c: bytes(1) })
			expect(await keys.get('device-list', ['a'])).toEqual({ a: ['0'] })
			if (other) expect(await other.state.keys.get('session', ['a'])).toEqual({ a: bytes(9) })
			await new Promise(resolve => setImmediate(resolve))
			expect(read).toBe(0)

			unlock()
			expect(await Promise.all(reads)).toEqual(Array(4).fill({ a: bytes(2), c: bytes(1) }))
			await write
			for (const { close } of [store, second, ...(other ? [other] : [])]) close()
		}
	)

	it('settles a read that waits for a write when the account is closed', async () => {
		const store = await useSqliteAuthState({ dbPath, driver, accountId: 'a' })
		await lockElsewhere(300)
		const write = store.state.keys.set({ session: { a: bytes(1) } })
		const read = store.state.keys.get('session', ['a'])
		store.close()
		await expect(read).rejects.toThrow('closed')
		await write
	})

	it.each(['own file', 'link', 'synchronous'])(
		'keeps the order of writes from two states of one file (%s)',
		async difference => {
			const accountId = difference === 'synchronous' ? 'a' : undefined
			const first = await useSqliteAuthState({ dbPath, driver, accountId })
			await first.saveCreds()
			const link = join(dir, 'link.db')
			await fs.symlink(dbPath, link)
			const second = await useSqliteAuthState({
				dbPath: difference === 'link' ? link : dbPath,
				driver,
				accountId,
				synchronous: accountId && 'full'
			})
			const unlock = await lock()
			const older = first.state.keys.set({ session: { a: bytes(1) } })
			unlock()
			await second.state.keys.set({ session: { a: bytes(2) } })
			await older
			expect(await first.state.keys.get('session', ['a'])).toEqual({ a: bytes(2) })
			first.close()
			second.close()
		}
	)

	it('reads what was written before when the app opens the file again through a link', async () => {
		const first = await useSqliteAuthState({ dbPath, driver })
		await first.saveCreds()
		const link = join(dir, 'link.db')
		await fs.symlink(dbPath, link)
		await lockElsewhere(300)
		first.state.creds.advSecretKey = 'just paired'
		const saved = first.saveCreds()
		const second = await useSqliteAuthState({ dbPath: link, driver })
		expect(second.state.creds.advSecretKey).toBe('just paired')
		await saved
		first.close()
		second.close()
	})

	/** A handle of the application. Node before 22.16 doesn't tell whether a transaction is open. */
	const openHandle = async (tellsTransaction = true) => {
		const Database = (await sqliteDriverLoaders[driver]()) as new (path: string) => NodeSqliteDatabase
		const db = new Database(dbPath)
		cleanups.push(() => {
			if (isBun) (db as unknown as BunSqliteDatabase).close(true)
			else db.close()
		})
		if (tellsTransaction) return db
		return { exec: sql => db.exec(sql), prepare: sql => db.prepare(sql), close: () => {} } as NodeSqliteDatabase
	}

	it.each([
		['', true],
		[' when the handle does not tell that it is in one', false]
	])(
		'does not make a transaction of the application wait for writes that wait for it%s',
		async (_, tells) => {
			const database = await openHandle(tells)
			const [store, inside] = [
				await useSqliteAuthState({ dbPath, driver, accountId: 'a' }),
				await useSqliteAuthState({ dbPath, database, accountId: 'a' })
			]
			database.exec('BEGIN IMMEDIATE')
			const outside = store.state.keys.set({ session: { a: bytes(1) } })
			const started = performance.now()
			await inside.state.keys.set({ session: { a: bytes(2) } })
			expect(await inside.state.keys.get('session', ['a'])).toEqual({ a: bytes(2) })
			const again = await useSqliteAuthState({ dbPath, database, accountId: 'a' })
			expect(performance.now() - started).toBeLessThan(2_000)
			database.exec('COMMIT')
			await outside
			again.close()
			inside.close()
			store.close()
		},
		20_000
	)

	it('does not save a write inside a transaction that the application opened after it', async () => {
		const database = await openHandle()
		const [store, own] = [
			await useSqliteAuthState({ dbPath, driver, accountId: 'a' }),
			await useSqliteAuthState({ dbPath, database, accountId: 'b' })
		]
		const unlock = await lock()
		const first = store.state.keys.set({ session: { a: bytes(1) } })
		const second = own.state.keys.set({ session: { a: bytes(2) } })
		database.exec('BEGIN')
		unlock()
		await first
		await new Promise(resolve => setTimeout(resolve, 100))
		database.exec('ROLLBACK')
		await second
		expect(await own.state.keys.get('session', ['a'])).toEqual({ a: bytes(2) })
		own.close()
		store.close()
	}, 20_000)

	it('settles every write when very many wait and an account is closed', async () => {
		const open = (accountId: string) => useSqliteAuthState({ dbPath, driver, accountId })
		const [a, b] = [await open('a'), await open('b')]
		await lock()
		// more than a function can take as arguments
		const others = Array.from({ length: 150_000 }, () => b.state.keys.set({ session: { a: bytes(1) } }))
		const saved = Promise.allSettled([...others, a.state.keys.set({ session: { a: bytes(2) } })])
		a.close()
		b.close()
		expect((await saved).filter(({ status }) => status === 'rejected')).toHaveLength(150_001)
	}, 60_000)

	it('waits 5 seconds in all when the process exits, not for every file', async () => {
		const stores = [
			await useSqliteAuthState({ dbPath, driver }),
			await useSqliteAuthState({ dbPath: join(dir, 'other.db'), driver })
		]
		await lock()
		await lock(join(dir, 'other.db'))
		const before = process.listeners('exit')
		const writes = Promise.allSettled(stores.map(({ state }) => state.keys.set({ session: { a: bytes(1) } })))
		const [added] = process.listeners('exit').filter(listener => !before.includes(listener))
		const started = performance.now()
		added!(0)
		expect(performance.now() - started).toBeLessThan(8_000)
		expect((await writes).map(({ status }) => status)).toEqual(['rejected', 'rejected'])
		for (const store of stores) store.close()
	}, 30_000)

	it('fails only the writes of the account that is closed when the file stays locked', async () => {
		const open = (accountId: string) => useSqliteAuthState({ dbPath, driver, accountId })
		const [a, b] = [await open('a'), await open('b')]
		const unlock = await lock()
		const saved = Promise.allSettled([
			b.state.keys.set({ session: { a: bytes(1) } }),
			a.state.keys.set({ session: { a: bytes(2) } }),
			b.state.keys.set({ session: { b: bytes(3) } })
		])
		// waits as long as it can, and this process can't unlock the file meanwhile
		a.close()
		unlock()
		expect((await saved).map(({ status }) => status)).toEqual(['fulfilled', 'rejected', 'fulfilled'])
		expect(await b.state.keys.get('session', ['a', 'b'])).toEqual({ a: bytes(1), b: bytes(3) })
		b.close()
	}, 20_000)

	it('has a new login in the file when saveCreds() returns, as the phone is told right after', async () => {
		const store = await useSqliteAuthState({ dbPath, driver })
		await store.saveCreds()
		const Database = (await sqliteDriverLoaders[driver]()) as new (path: string) => NodeSqliteDatabase
		const raw = new Database(dbPath)
		const isSaved = () => {
			const { value } = raw.prepare('SELECT value FROM creds').get() as { value: string }
			return !!JSON.parse(value).account
		}

		await lockElsewhere(300)
		store.state.creds.account = { details: bytes(1), accountSignature: bytes(2) }
		const saved = store.saveCreds()
		expect(isSaved()).toBe(true)
		await saved
		if (isBun) (raw as unknown as BunSqliteDatabase).close(true)
		else raw.close()
		store.close()
	})

	it('has a new login in the file when saveCreds() returns, even if it came while older credentials waited', async () => {
		const store = await useSqliteAuthState({ dbPath, driver })
		const unlock = await lock()
		const older = store.saveCreds()
		store.state.creds.account = { details: bytes(1), accountSignature: bytes(2) }
		unlock()
		await older
		const Database = (await sqliteDriverLoaders[driver]()) as new (path: string) => NodeSqliteDatabase
		const raw = new Database(dbPath)
		const select = raw.prepare('SELECT value FROM creds')
		await lockElsewhere(300)
		const saved = store.saveCreds()
		const { value } = select.get() as { value: string }
		expect(JSON.parse(value).account).toBeTruthy()
		await saved
		if (isBun) (raw as unknown as BunSqliteDatabase).close(true)
		else raw.close()
		store.close()
	})

	it('says so when a new login has to wait for a transaction of the app, and saves it with the next saveCreds()', async () => {
		const database = await openHandle()
		const own = await useSqliteAuthState({ dbPath, database, accountId: 'a' })
		const store = await useSqliteAuthState({ dbPath, driver, accountId: 'b' })
		const unlock = await lock()
		const first = store.state.keys.set({ session: { a: bytes(1) } })
		const waits = own.state.keys.set({ session: { a: bytes(1) } })
		database.exec('BEGIN')
		unlock()
		// from here only the transaction of the app is in the way
		await first
		store.state.creds.account = { details: bytes(1), accountSignature: bytes(2) }
		await expect(store.saveCreds()).rejects.toThrow('the application has a transaction open')
		database.exec('COMMIT')
		await store.saveCreds()
		await waits
		own.close()
		store.close()
		const again = await useSqliteAuthState({ dbPath, driver, accountId: 'b' })
		expect(again.state.creds.account).toBeTruthy()
		again.close()
	}, 20_000)

	it('lets other work go on while many waiting writes fail', async () => {
		const store = await useSqliteAuthState({ dbPath, driver })
		const Database = (await sqliteDriverLoaders[driver]()) as new (path: string) => NodeSqliteDatabase
		const raw = new Database(dbPath)
		raw.exec("CREATE TRIGGER t BEFORE INSERT ON signal_keys WHEN NEW.id = 'bad' BEGIN SELECT RAISE(ABORT, 'bad'); END")
		if (isBun) (raw as unknown as BunSqliteDatabase).close(true)
		else raw.close()

		const unlock = await lock()
		let failed = 0
		const write = async () => store.state.keys.set({ session: { good: bytes(1), bad: bytes(2) } })
		const writes = Array.from({ length: 3_000 }, () => write().catch(() => void failed++))
		const done = Promise.all(writes).then(() => true)
		unlock()
		const seen = new Set<number>()
		while (!(await Promise.race([done, new Promise(resolve => setImmediate(resolve, false))]))) seen.add(failed)
		expect(failed).toBe(writes.length)
		// some of them had failed, and others not yet, when something else got a turn
		expect([...seen].some(count => count > 0 && count < writes.length)).toBe(true)
		store.close()
	})

	it('reads all records of a call before a write that came after it', async () => {
		const store = await useSqliteAuthState({ dbPath, driver })
		const { keys } = store.state
		for (const count of [2, 9, 40, 100]) {
			const ids = Array.from({ length: count }, (_, i) => `peer.${i}`)
			const all = (fill: number) => Object.fromEntries(ids.map(id => [id, bytes(fill)]))
			await keys.set({ session: all(1) })
			const read = keys.get('session', ids)
			const write = keys.set({ session: all(2) })
			expect(await read).toEqual(all(1))
			await write
		}

		store.close()
	})
})
