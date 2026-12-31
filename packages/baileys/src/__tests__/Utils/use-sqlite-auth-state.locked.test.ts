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
import { joinSaves, save as saveJoined } from '../../Utils/joined-saves'
import {
	type BunSqliteDatabase,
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

/**
 * The message a write fails with. `rejects.toThrow()` doesn't know an error of better-sqlite3 when another test file has
 * loaded the driver first.
 */
const failureOf = (write: void | Promise<void>) =>
	Promise.resolve(write).then(
		() => 'nothing, it was saved',
		(error: Error) => error.message
	)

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

	const readBack = async () => {
		const store = await useSqliteAuthState({ dbPath, driver })
		const { a, b } = await store.state.keys.get('session', ['a', 'b'])
		const { advSecretKey } = store.state.creds
		store.close()
		return { a, b, advSecretKey }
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
		expect(await readBack()).toEqual({ a: bytes(2), b: undefined, advSecretKey: 'before close' })
	})

	it('does not keep the transaction in memory in which a waiting write was made', async () => {
		const store = await useSqliteAuthState({ dbPath, driver })
		await store.saveCreds()
		const unlock = await lock()
		const context = new AsyncLocalStorage<object>()
		const kept: unknown[] = []
		const { setTimeout } = globalThis
		const spy = jest.spyOn(globalThis, 'setTimeout').mockImplementation((...args: Parameters<typeof setTimeout>) => {
			kept.push(context.getStore())
			return setTimeout(...args)
		})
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

	it('reads what was written before when the app opens the file again without close()', async () => {
		const first = await useSqliteAuthState({ dbPath, driver })
		await first.saveCreds()
		await lockElsewhere(300)
		first.state.creds.advSecretKey = 'just paired'
		// as in `ev.on('creds.update', saveCreds)`, where nobody waits for it
		const writes = [first.state.keys.set({ session: { a: bytes(1) } }), first.saveCreds()]

		const second = await useSqliteAuthState({ dbPath, driver })
		expect(second.state.creds.advSecretKey).toBe('just paired')
		expect(await second.state.keys.get('session', ['a'])).toEqual({ a: bytes(1) })
		await second.saveCreds()
		await Promise.all(writes)
		first.close()
		second.close()
		expect(await readBack()).toEqual({ a: bytes(1), b: undefined, advSecretKey: 'just paired' })
	})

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
		if (isBun) (raw as unknown as BunSqliteDatabase).close(true)
		else raw.close()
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
		if (isBun) (raw as unknown as BunSqliteDatabase).close(true)
		else raw.close()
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

	it('reads a record after the writes that wait for it, and others at once', async () => {
		const [store, second] = [await useSqliteAuthState({ dbPath, driver }), await useSqliteAuthState({ dbPath, driver })]
		const { keys } = store.state
		await keys.set({ session: { a: bytes(1), b: bytes(1), c: bytes(1) }, 'device-list': { a: ['0'] } })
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
		await new Promise(resolve => setImmediate(resolve))
		expect(read).toBe(0)

		unlock()
		expect(await Promise.all(reads)).toEqual(Array(4).fill({ a: bytes(2), c: bytes(1) }))
		await write
		store.close()
		second.close()
	})

	it('settles a read that waits for a write when the state is closed', async () => {
		const store = await useSqliteAuthState({ dbPath, driver })
		await lockElsewhere(300)
		const write = store.state.keys.set({ session: { a: bytes(1) } })
		const read = store.state.keys.get('session', ['a'])
		store.close()
		await expect(read).rejects.toThrow(/closed|not open|finalized/i)
		await write
	})

	it.each(['own file', 'link'])('keeps the order of writes from two states of one file (%s)', async difference => {
		const first = await useSqliteAuthState({ dbPath, driver })
		await first.saveCreds()
		const link = join(dir, 'link.db')
		await fs.symlink(dbPath, link)
		const second = await useSqliteAuthState({ dbPath: difference === 'link' ? link : dbPath, driver })
		const unlock = await lock()
		const older = first.state.keys.set({ session: { a: bytes(1) } })
		unlock()
		await second.state.keys.set({ session: { a: bytes(2) } })
		await older
		expect(await first.state.keys.get('session', ['a'])).toEqual({ a: bytes(2) })
		first.close()
		second.close()
	})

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
			try {
				if (isBun) (db as unknown as BunSqliteDatabase).close(true)
				else db.close()
			} catch {
				// single-account state.close() already closed the handle
			}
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
				await useSqliteAuthState({ dbPath, driver }),
				await useSqliteAuthState({ dbPath, database })
			]
			database.exec('BEGIN IMMEDIATE')
			const outside = store.state.keys.set({ session: { a: bytes(1) } })
			const started = performance.now()
			await inside.state.keys.set({ session: { a: bytes(2) } })
			expect(await inside.state.keys.get('session', ['a'])).toEqual({ a: bytes(2) })
			const again = await useSqliteAuthState({ dbPath, database })
			expect(performance.now() - started).toBeLessThan(2_000)
			database.exec('COMMIT')
			await outside
			again.close()
			store.close()
		},
		20_000
	)

	it.each(['COMMIT', 'ROLLBACK'])(
		'writes on a handle of the app at once, as a part of its transaction (%s)',
		async end => {
			const database = await openHandle()
			const store = await useSqliteAuthState({ dbPath, driver })
			const own = await useSqliteAuthState({ dbPath, database })
			const { keys, creds } = own.state
			await keys.set({ session: { a: bytes(1) } })
			const unlock = await lock()
			// others wait for the file, and what is on the handle doesn't wait for them
			const others = store.state.keys.set({ session: { b: bytes(3) } })
			unlock()
			database.exec('BEGIN')
			creds.account = { details: bytes(1), accountSignature: bytes(2) }
			const saved = [keys.set({ session: { a: bytes(2) } }), own.saveCreds()]
			expect(await keys.get('session', ['a'])).toEqual({ a: bytes(2) })
			database.exec(end)
			await Promise.all([...saved, others])
			expect(await keys.get('session', ['a'])).toEqual({ a: bytes(end === 'COMMIT' ? 2 : 1) })
			own.close()
			store.close()
			const again = await useSqliteAuthState({ dbPath, driver })
			expect(!!again.state.creds.account).toBe(end === 'COMMIT')
			again.close()
			expect((await readBack()).b).toEqual(bytes(3))
		},
		20_000
	)

	it('fails a write on a handle of the app when its own timeout is over, and none of another connection', async () => {
		const database = await openHandle()
		const own = await useSqliteAuthState({ dbPath, database })
		const store = await useSqliteAuthState({ dbPath, driver })
		database.exec('PRAGMA busy_timeout = 0')
		const unlock = await lock()
		const first = store.state.keys.set({ session: { a: bytes(1) } })
		expect(await failureOf(own.state.keys.set({ session: { c: bytes(2) } }))).toContain('locked')
		expect(await failureOf(own.saveCreds())).toContain('locked')
		database.exec('BEGIN')
		unlock()
		store.state.creds.account = { details: bytes(1), accountSignature: bytes(2) }
		await Promise.all([first, store.saveCreds(), store.state.keys.set({ session: { b: bytes(3) } })])
		database.exec('ROLLBACK')
		expect(Object.keys(await own.state.keys.get('session', ['c']))).toEqual([])
		own.close()
		store.close()
		expect((await readBack()).a).toEqual(bytes(1))
	}, 20_000)

	const itWithFaults = driver === 'better-sqlite3' ? it.skip : it
	itWithFaults.each(['later', 'at the end of the process'])(
		'saves the writes of other connections when one connection cannot write (%s)',
		async when => {
			const load = sqliteDriverLoaders[driver]
			const Database = (await load()) as new (path: string) => NodeSqliteDatabase
			let failsNow = false
			class Faulty extends Database {
				override exec(sql: string) {
					if (failsNow && sql === 'BEGIN IMMEDIATE') {
						throw Object.assign(new Error('database table is locked'), { errcode: 6, errno: 6 })
					}

					return super.exec(sql)
				}
			}
			Object.assign(sqliteDriverLoaders, { [driver]: async () => Faulty })
			const faulty = await useSqliteAuthState({ dbPath, driver }).finally(() =>
				Object.assign(sqliteDriverLoaders, { [driver]: load })
			)
			const store = await useSqliteAuthState({ dbPath, driver })
			const before = process.listeners('exit')
			const unlock = await lock()
			failsNow = true
			const saved = Promise.allSettled([
				// two records force a BEGIN IMMEDIATE transaction on `faulty`
				faulty.state.keys.set({ session: { a: bytes(1), x: bytes(1) } }),
				store.state.keys.set({ session: { b: bytes(2) } })
			])
			unlock()
			if (when !== 'later') process.listeners('exit').find(listener => !before.includes(listener))!(0)
			expect((await saved).map(({ status }) => status)).toEqual(['rejected', 'fulfilled'])
			faulty.close()
			store.close()
			expect((await readBack()).b).toEqual(bytes(2))
		},
		30_000
	)

	it('fails a write at once whose error only sounds like a locked file', async () => {
		const store = await useSqliteAuthState({ dbPath, driver })
		const raw = await openHandle()
		raw.exec(
			"CREATE TRIGGER t BEFORE INSERT ON signal_keys WHEN NEW.id = 'bad' BEGIN SELECT RAISE(ABORT, 'the door: database is locked'); END"
		)
		const started = performance.now()
		expect(await failureOf(store.state.keys.set({ session: { bad: bytes(1) } }))).toContain('the door')
		expect(performance.now() - started).toBeLessThan(2_000)
		store.close()
	}, 20_000)

	it('settles every write when very many wait and a state is closed', async () => {
		const [a, b] = [await useSqliteAuthState({ dbPath, driver }), await useSqliteAuthState({ dbPath, driver })]
		await lock()
		// more than a function can take as arguments
		const others = Array.from({ length: 150_000 }, () => b.state.keys.set({ session: { a: bytes(1) } }))
		const saved = Promise.allSettled([...others, a.state.keys.set({ session: { b: bytes(2) } })])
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
		// the listener of the test before this one goes away a moment after its last write
		while (process.listeners('exit').some(({ name }) => name === 'saveAllBeforeExit')) {
			await new Promise(resolve => setTimeout(resolve, 5))
		}

		const before = process.listeners('exit')
		const writes = Promise.allSettled(stores.map(({ state }) => state.keys.set({ session: { a: bytes(1) } })))
		const [added] = process.listeners('exit').filter(listener => !before.includes(listener))
		const started = performance.now()
		added!(0)
		expect(performance.now() - started).toBeLessThan(8_000)
		expect((await writes).map(({ status }) => status)).toEqual(['rejected', 'rejected'])
		for (const store of stores) store.close()
	}, 30_000)

	it('fails only the writes of the state that is closed when the file stays locked', async () => {
		const [a, b] = [await useSqliteAuthState({ dbPath, driver }), await useSqliteAuthState({ dbPath, driver })]
		const unlock = await lock()
		const saved = Promise.allSettled([
			b.state.keys.set({ session: { a: bytes(1) } }),
			a.state.keys.set({ session: { c: bytes(2) } }),
			b.state.keys.set({ session: { b: bytes(3) } })
		])
		// waits as long as it can, and this process can't unlock the file meanwhile
		a.close()
		unlock()
		expect((await saved).map(({ status }) => status)).toEqual(['fulfilled', 'rejected', 'fulfilled'])
		expect(await b.state.keys.get('session', ['a', 'b', 'c'])).toEqual({ a: bytes(1), b: bytes(3) })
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

	/**
	 * `app` is on a handle of the application, which opens transactions on it, and `own` is on a connection of its own.
	 * Others lock the file now and then. In the end the file has what the writes say in the order they were made,
	 * without those that failed or that the app has undone.
	 */
	it('still reads what is saved when a write fails while saveCreds() saves a new login', async () => {
		const store = await useSqliteAuthState({ dbPath, driver })
		await store.saveCreds()
		await store.state.keys.set({ session: { a: bytes(1) } })
		const unlock = await lock()
		const write = failureOf(store.state.keys.set({ session: { a: bytes(2) } }))
		const read = Promise.resolve(store.state.keys.get('session', ['a']))
		store.state.creds.account = { details: bytes(3) }
		const login = failureOf(store.saveCreds())
		expect(await write).toMatch(/locked/)
		expect(await login).toMatch(/locked/)
		expect((await read).a).toEqual(bytes(1))
		unlock()
		store.close()
	}, 20_000)

	it('keeps a read behind a waiting write of another state while saveCreds() saves a new login', async () => {
		const other = await useSqliteAuthState({ dbPath, driver })
		const store = await useSqliteAuthState({ dbPath, driver })
		await store.saveCreds()
		await store.state.keys.set({ session: { a: bytes(1) } })
		const unlock = await lock()
		const first = failureOf(store.state.keys.set({ session: { b: bytes(1) } }))
		// a little later, so that this write still has time when the first one fails
		await new Promise(resolve => setTimeout(resolve, 500))
		const write = other.state.keys.set({ session: { a: bytes(2) } })
		const read = Promise.resolve(store.state.keys.get('session', ['a']))
		store.state.creds.account = { details: bytes(3) }
		// the login is saved synchronously, so nothing else runs before unlock()
		const login = failureOf(store.saveCreds())
		unlock()
		expect(await first).toMatch(/locked/)
		expect(await login).toMatch(/locked/)
		await write
		expect((await read).a).toEqual(bytes(2))
		other.close()
		store.close()
	}, 20_000)

	it('has every record as it was written last, whatever the app and others do meanwhile', async () => {
		const database = await openHandle()
		const stores = {
			app: await useSqliteAuthState({ dbPath, database }),
			own: await useSqliteAuthState({ dbPath, driver })
		}
		database.exec('PRAGMA busy_timeout = 0')
		const raw = await openHandle()
		raw.exec("CREATE TRIGGER t BEFORE INSERT ON signal_keys WHEN NEW.id = 'bad' BEGIN SELECT RAISE(ABORT, 'bad'); END")
		const seen = { inApp: 0, undone: 0, failed: 0, waited: 0 }
		type Write = { values: Record<string, string | undefined>; isSaved: boolean }
		const writes: Write[] = []
		for (let seed = 1; seed <= 60; seed++) {
			// mulberry32
			let state = seed
			const random = (below: number) => {
				state = (state + 0x6d2b79f5) | 0
				let t = Math.imul(state ^ (state >>> 15), 1 | state)
				t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
				return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * below)
			}

			const done: Array<Promise<void>> = []
			let value = seed * 1000
			let inApp: Write[] | undefined
			let unlock: (() => void) | undefined
			const end = (how: 'COMMIT' | 'ROLLBACK') => {
				database.exec(how)
				if (how === 'ROLLBACK') {
					for (const write of inApp!) write.isSaved = false
					seen.undone += inApp!.length
				}

				inApp = undefined
			}

			const write = async () => {
				const which = random(2) === 0 ? 'app' : 'own'
				const store = stores[which]
				const keys = which === 'app' ? ['ax', 'ay'] : ['ox', 'oy']
				const made: Write = { values: {}, isSaved: false }
				const session: Record<string, Buffer | null> = {}
				for (const id of keys) {
					if (random(3) === 0) continue
					made.values[id] = random(3) ? `${++value}` : undefined
					session[id] = made.values[id] === undefined ? null : Buffer.from(made.values[id])
				}

				if (random(6) === 0) session.bad = Buffer.from('bad')
				const saving = Promise.resolve(store.state.keys.set({ session }))
				writes.push(made)
				let isSettled = false
				const settled = saving
					.then(
						() => void (made.isSaved = true),
						(error: Error) => {
							// nothing keeps the file locked for long, but a handle of the app doesn't wait here
							expect(error.message).toMatch(which === 'own' ? /bad/ : /bad|locked/)
							seen.failed++
						}
					)
					.finally(() => (isSettled = true))
				done.push(settled)
				await new Promise(resolve => setImmediate(resolve))
				if (which === 'own') {
					if (!isSettled) seen.waited++
				} else {
					expect(isSettled).toBe(true)
					if (inApp && made.isSaved) seen.inApp = Math.max(seen.inApp, inApp.push(made))
				}
			}

			for (let step = 0; step < 40; step++) {
				const does = random(10)
				if (does < 5) await write()
				else if (does === 5 && !inApp) {
					database.exec('BEGIN')
					inApp = []
				} else if (does === 6 && inApp) end(random(2) ? 'COMMIT' : 'ROLLBACK')
				else if (does === 7 && !unlock && !inApp) unlock = await lock()
				else if (does === 8) {
					unlock?.()
					unlock = undefined
				} else await new Promise(resolve => setTimeout(resolve, random(8)))
			}

			unlock?.()
			if (inApp) end(random(2) ? 'COMMIT' : 'ROLLBACK')
			await Promise.all(done)
			const expected: Record<string, string | undefined> = {}
			for (const { values, isSaved } of writes) if (isSaved) Object.assign(expected, values)
			const got = await stores.own.state.keys.get('session', ['ax', 'ay', 'ox', 'oy'])
			const text = (id: string) => got[id] && Buffer.from(got[id]).toString()
			expect({ seed, ax: text('ax'), ay: text('ay'), ox: text('ox'), oy: text('oy') }).toEqual({
				seed,
				ax: expected.ax,
				ay: expected.ay,
				ox: expected.ox,
				oy: expected.oy
			})
		}

		stores.app.close()
		stores.own.close()
		// it has to come to what this is about
		expect(Math.min(seen.undone, seen.failed, seen.waited)).toBeGreaterThan(20)
		expect(seen.inApp).toBeGreaterThan(2)
	}, 60_000)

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

	it('never lets a closed connection reject another connection waiting on the same file', async () => {
		const a = await useSqliteAuthState({ dbPath, driver })
		const b = await useSqliteAuthState({ dbPath, driver })
		const c = await useSqliteAuthState({ dbPath, driver })
		c.close()

		const unlock = await lock()
		const writeA = a.state.keys.set({ session: { a: bytes(1) } })
		const writeC = c.state.keys.set({ session: { c: bytes(2) } })
		const writeB = b.state.keys.set({ session: { b: bytes(3) } })
		unlock()

		expect(() => b.close()).not.toThrow()
		await expect(writeA).resolves.toBeUndefined()
		await expect(writeC).rejects.toThrow(/closed|not open|finalized/i)
		await expect(writeB).resolves.toBeUndefined()
		expect(await a.state.keys.get('session', ['a', 'b', 'c'])).toEqual({ a: bytes(1), b: bytes(3) })
		a.close()
	})

	it('reads a getter only once when a single-record write hits a lock', async () => {
		const store = await useSqliteAuthState({ dbPath, driver })
		const unlock = await lock()
		let reads = 0
		const payload = {
			session: {
				get x() {
					return bytes(++reads)
				}
			}
		}
		const write = store.state.keys.set(payload)
		unlock()
		await write
		expect(reads).toBe(1)
		expect(await store.state.keys.get('session', ['x'])).toEqual({ x: bytes(1) })
		store.close()
	})

	it('keeps set(first), get(), set(second) in order while the file is locked', async () => {
		const store = await useSqliteAuthState({ dbPath, driver })
		const unlock = await lock()
		const first = store.state.keys.set({ session: { k: bytes(1) } })
		const read = store.state.keys.get('session', ['k'])
		const second = store.state.keys.set({ session: { k: bytes(2) } })
		unlock()

		await Promise.all([first, second])
		expect(await read).toEqual({ k: bytes(1) })
		expect(await store.state.keys.get('session', ['k'])).toEqual({ k: bytes(2) })
		store.close()
	})

	it('keeps list() and listIds() in order between queued writes while the file is locked', async () => {
		const a = await useSqliteAuthState({ dbPath, driver })
		const b = await useSqliteAuthState({ dbPath, driver })
		const c = await useSqliteAuthState({ dbPath, driver })
		const unlock = await lock()
		const first = a.state.keys.set({ session: { k: bytes(1) } })
		const listed = b.state.keys.list!('session')[Symbol.asyncIterator]().next()
		const listedId = c.state.keys.listIds!('session')[Symbol.asyncIterator]().next()
		const read = c.state.keys.get('session', ['k'])
		const del = b.state.keys.set({ session: { k: null } })
		unlock()

		await Promise.all([first, del])
		expect(await read).toEqual({ k: bytes(1) })
		expect(await listed).toEqual({ done: false, value: ['k', bytes(1)] })
		expect(await listedId).toEqual({ done: false, value: 'k' })
		expect(await a.state.keys.get('session', ['k'])).toEqual({})
		a.close()
		b.close()
		c.close()
	})

	it('does not lose an outer single-record write when a re-entrant write runs inside a hook', async () => {
		const Database = (await sqliteDriverLoaders[driver]()) as new (...args: unknown[]) => {
			exec(sql: string): unknown
			close(throwOnError?: boolean): void
		}
		let armed = false
		let inner: Promise<void> | undefined
		const ref: { keys?: Awaited<ReturnType<typeof useSqliteAuthState>>['state']['keys'] } = {}
		const trigger = (sql: unknown) => {
			if (!armed || typeof sql !== 'string' || !sql.startsWith('BEGIN IMMEDIATE')) return
			armed = false
			inner = Promise.resolve(ref.keys!.set({ session: { inner: bytes(2) } }))
		}

		let database: unknown
		if (driver === 'better-sqlite3') {
			database = new Database(dbPath, { verbose: trigger })
		} else {
			const raw = new Database(dbPath)
			const origExec = raw.exec.bind(raw)
			raw.exec = (sql: string) => {
				trigger(sql)
				return origExec(sql)
			}

			database = raw
		}

		const store = await useSqliteAuthState({ dbPath, database: database as never })
		ref.keys = store.state.keys
		;(database as { exec(sql: string): void }).exec(
			"CREATE TRIGGER reject_inner BEFORE INSERT ON signal_keys WHEN NEW.id = 'inner' BEGIN SELECT RAISE(ABORT, 'rejected'); END"
		)
		armed = true
		await expect(store.state.keys.set({ session: { outer: bytes(1) } })).resolves.toBeUndefined()
		await expect(inner).rejects.toThrow(/rejected|busy executing a query/)
		expect(await store.state.keys.get('session', ['outer', 'inner'])).toEqual({ outer: bytes(1) })
		store.close()
	})

	it.each([false, true])(
		'keeps a nested write started by toJSON() even when toJSON() throws (multi=%s)',
		async multi => {
			const store = await useSqliteAuthState({ dbPath, driver })
			let nested: Promise<void> | undefined
			const bad = {
				toJSON() {
					nested = Promise.resolve(store.state.keys.set({ session: { inner: bytes(2) } }))
					throw new Error('cannot serialize')
				}
			} as never
			const batch: Record<string, Uint8Array> = multi ? { x: bytes(1), outer: bad } : { outer: bad }
			await expect(store.state.keys.set({ session: batch })).rejects.toThrow('cannot serialize')
			await expect(nested).resolves.toBeUndefined()
			expect(await store.state.keys.get('session', ['x', 'outer', 'inner'])).toEqual({ inner: bytes(2) })
			store.close()

			const reopened = await useSqliteAuthState({ dbPath, driver })
			expect(await reopened.state.keys.get('session', ['x', 'outer', 'inner'])).toEqual({ inner: bytes(2) })
			reopened.close()
		}
	)

	it('waits in the background and stays all-or-nothing when a joined save meets a locked file', async () => {
		const store = await useSqliteAuthState({ dbPath, driver })
		await lockElsewhere(120)
		let ticks = 0
		const timer = setInterval(() => {
			ticks++
		}, 15)

		try {
			await joinSaves(() =>
				Promise.all([
					saveJoined(store.state.keys, { session: { a: bytes(1) } }),
					saveJoined(store.state.keys, { session: { b: bytes(2) } })
				])
			)
		} finally {
			clearInterval(timer)
		}

		expect(ticks).toBeGreaterThanOrEqual(2)
		expect(await store.state.keys.get('session', ['a', 'b'])).toEqual({ a: bytes(1), b: bytes(2) })

		// A constraint failure on one record in a joined save must roll back the joined batch and still save the valid one on retry.
		const Database = (await sqliteDriverLoaders[driver]()) as new (path: string) => NodeSqliteDatabase
		const other = new Database(dbPath)
		other.exec(
			"CREATE TRIGGER reject_bad BEFORE INSERT ON signal_keys WHEN NEW.id = 'bad' BEGIN SELECT RAISE(ABORT, 'bad'); END"
		)
		const results = await joinSaves(() =>
			Promise.allSettled([
				saveJoined(store.state.keys, { session: { good: bytes(3) } }),
				saveJoined(store.state.keys, { session: { bad: bytes(4) } })
			])
		)
		expect(results.map(r => r.status)).toEqual(['fulfilled', 'rejected'])
		expect(await store.state.keys.get('session', ['good', 'bad'])).toEqual({ good: bytes(3) })
		if (isBun) (other as unknown as BunSqliteDatabase).close(true)
		else other.close()
		store.close()
	})
})
