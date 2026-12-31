/**
 * Stage 5 — `useSqliteAuthState` smoke test.
 *
 * Covers:
 *   - in-memory open, schema creation;
 *   - creds round-trip;
 *   - multi-type set lands as ONE atomic transaction;
 *   - get/set/delete on signal records;
 *   - list/listIds enumeration;
 *   - close+reopen preserves state.
 *
 * Every case runs against every driver the runtime offers: better-sqlite3,
 * Node's built-in `node:sqlite`, and Bun's built-in `bun:sqlite` (each
 * skipped when the runtime lacks it). Most cases use
 * `':memory:'` databases so they don't touch the filesystem.
 */
import { jest } from '@jest/globals'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { SignalDataSet, SignalDataTypeMap } from '../../Types'
import { addTransactionCapability } from '../../Utils/auth-utils'
import logger from '../../Utils/logger'
import { memberInsert } from '../../Utils/member-pairs'
import {
	type BunSqliteDatabase,
	type NodeSqliteDatabase,
	type SqliteAuthStateDriver,
	sqliteDriverLoaders,
	useSqliteAuthState as useSqliteAuthStateBase
} from '../../Utils/use-sqlite-auth-state'

const nodeSqliteAvailable = await sqliteDriverLoaders['node:sqlite']().then(
	() => true,
	() => false
)

const bunSqliteAvailable = await sqliteDriverLoaders['bun:sqlite']().then(
	() => true,
	() => false
)

// better-sqlite3 is a native addon that Bun cannot load
const isBun = process.versions.bun !== undefined
const describeNodeSqlite = nodeSqliteAvailable ? describe : describe.skip
const itNodeSqlite = nodeSqliteAvailable ? it : it.skip
const itUnlessBun = isBun ? it.skip : it

const DRIVERS: { driver: SqliteAuthStateDriver; available: boolean }[] = [
	{ driver: 'better-sqlite3', available: !isBun },
	{ driver: 'node:sqlite', available: nodeSqliteAvailable },
	{ driver: 'bun:sqlite', available: bunSqliteAvailable }
]

const tempDbPath = (label: string) =>
	join(tmpdir(), `baileys-sqlite-${label}-${Date.now()}-${Math.random().toString(16).slice(2)}.db`)

const removeDb = async (path: string) => {
	await fs.rm(path, { force: true })
	await fs.rm(`${path}-wal`, { force: true })
	await fs.rm(`${path}-shm`, { force: true })
}

// Return the precise `session` value type so call sites don't need an
// `as any` to satisfy `state.keys.set({ session: { ... } })`. Buffer is a
// Uint8Array at runtime; the cast is purely to widen one to the other for
// TypeScript's mapped-type machinery.
const sampleSession = (b: number): SignalDataTypeMap['session'] => Buffer.from([b])

describe.each(DRIVERS)('useSqliteAuthState ($driver)', ({ driver, available }) => {
	if (!available) {
		it.skip(`${driver} is not available in this runtime`, () => {})
		return
	}

	const useSqliteAuthState: typeof useSqliteAuthStateBase = opts => useSqliteAuthStateBase({ driver, ...opts })

	it('opens an in-memory database and accepts an in-process creds mutation', async () => {
		// Renamed from "round-trips creds" — this in-memory case doesn't
		// actually round-trip across opens (`:memory:` is per-connection,
		// so a `close()` would discard the DB). It just exercises the
		// in-process mutation path. The file-backed test below covers the
		// real cross-instance round-trip.
		const { state, saveCreds, close } = await useSqliteAuthState({ dbPath: ':memory:' })
		state.creds.advSecretKey = 'sentinel'
		await saveCreds()

		expect(state.creds.advSecretKey).toBe('sentinel')
		close()
	})

	it('persists creds across open/close on a file-backed db', async () => {
		const path = tempDbPath('persist')

		try {
			const a = await useSqliteAuthState({ dbPath: path })
			a.state.creds.advSecretKey = 'persistent-sentinel'
			a.state.creds.nctSalt = Buffer.from('test salt')
			await a.saveCreds()
			a.close()

			const b = await useSqliteAuthState({ dbPath: path })
			expect(b.state.creds.advSecretKey).toBe('persistent-sentinel')
			expect(b.state.creds.nctSalt).toEqual(Buffer.from('test salt'))
			b.state.creds.nctSalt = undefined
			await b.saveCreds()
			b.close()
			const c = await useSqliteAuthState({ dbPath: path })
			expect(c.state.creds.nctSalt).toBeUndefined()
			c.close()
		} finally {
			await removeDb(path)
		}
	})

	it('set/get/delete on signal records', async () => {
		const { state, close } = await useSqliteAuthState({ dbPath: ':memory:' })
		const jid = 'peer@s.whatsapp.net'

		await state.keys.set({ session: { [jid]: sampleSession(0x11) } })
		let got = await state.keys.get('session', [jid])
		expect(Buffer.from(got[jid] as Uint8Array)).toEqual(Buffer.from([0x11]))

		await state.keys.set({ session: { [jid]: null } })
		got = await state.keys.get('session', [jid])
		expect(got[jid]).toBeUndefined()
		close()
	})

	it('multi-type set commits atomically (BEGIN IMMEDIATE)', async () => {
		const { state, close } = await useSqliteAuthState({ dbPath: ':memory:' })
		const jid = 'peer@s.whatsapp.net'

		await state.keys.set({
			session: { [jid]: sampleSession(0x01) },
			'identity-key': { [jid]: sampleSession(0x02) }
		})

		const [{ [jid]: s }, { [jid]: i }] = await Promise.all([
			state.keys.get('session', [jid]),
			state.keys.get('identity-key', [jid])
		])

		expect(Buffer.from(s as Uint8Array)).toEqual(Buffer.from([0x01]))
		expect(Buffer.from(i as Uint8Array)).toEqual(Buffer.from([0x02]))
		close()
	})

	it('rejects a set and writes nothing when one of the values cannot be serialized', async () => {
		const { state, close } = await useSqliteAuthState({ dbPath: ':memory:' })
		const jid = 'peer@s.whatsapp.net'

		// Pre-seed identity-key so we can observe that nothing is overwritten
		// when serialization fails before any SQLite statement runs.
		await state.keys.set({ 'identity-key': { [jid]: sampleSession(0xa0) } })

		// Simulate an unserializable value via a circular reference; encoding
		// runs before BEGIN IMMEDIATE so the whole call rejects without writing.
		const circular: any = {}
		circular.self = circular

		await expect(
			state.keys.set({
				session: { [jid]: sampleSession(0xff) },
				'identity-key': { [jid]: circular }
			})
		).rejects.toThrow()

		// Session was NOT written; identity-key still holds A0.
		const got = await state.keys.get('session', [jid])
		expect(got[jid]).toBeUndefined()

		const idKey = await state.keys.get('identity-key', [jid])
		expect(Buffer.from(idKey[jid] as Uint8Array)).toEqual(Buffer.from([0xa0]))
		close()
	})

	it('list and listIds enumerate the stored records', async () => {
		const { state, close } = await useSqliteAuthState({ dbPath: ':memory:' })

		await state.keys.set({
			session: {
				'a@s.whatsapp.net': sampleSession(0x01),
				'b@s.whatsapp.net': sampleSession(0x02),
				'c@s.whatsapp.net': sampleSession(0x03)
			}
		})

		const ids: string[] = []
		for await (const id of state.keys.listIds!('session')) ids.push(id)
		expect(ids.sort()).toEqual(['a@s.whatsapp.net', 'b@s.whatsapp.net', 'c@s.whatsapp.net'])

		const seen = new Map<string, number>()
		for await (const [id, value] of state.keys.list!('session')) {
			seen.set(id, Buffer.from(value)[0]!)
		}

		expect(seen.get('a@s.whatsapp.net')).toBe(0x01)
		expect(seen.get('b@s.whatsapp.net')).toBe(0x02)
		expect(seen.get('c@s.whatsapp.net')).toBe(0x03)
		close()
	})

	describe.each(['list', 'listIds'] as const)('%s', method => {
		const RECORDS = 700
		const idOf = (index: number) => String(index).padStart(4, '0')
		const allIds = Array.from({ length: RECORDS }, (_, index) => idOf(index))

		const openWith = async (ids: string[]) => {
			const auth = await useSqliteAuthState({ dbPath: ':memory:' })
			await auth.state.keys.set({ session: Object.fromEntries(ids.map(id => [id, sampleSession(1)])) })
			async function* rows() {
				for await (const row of auth.state.keys[method]!('session')) yield typeof row === 'string' ? row : row[0]
			}

			return { ...auth, rows }
		}

		it('allows every kind of save while the records are read', async () => {
			const { state, saveCreds, close, rows } = await openWith(allIds)
			const keys = addTransactionCapability(state.keys, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 1 })
			const seen: string[] = []
			for await (const id of rows()) {
				seen.push(id)
				if (seen.length % 100 !== 1) continue
				await state.keys.set({ session: { [id]: sampleSession(2) }, 'lid-mapping': { [id]: 'saved' } })
				await keys.transaction(async () => keys.set({ 'device-list': { [id]: ['0'] } }), id)
				await saveCreds()
			}

			expect(seen).toEqual(allIds)
			const saved = allIds.filter((_, index) => index % 100 === 0)
			const sessions = await state.keys.get('session', saved)
			expect(Object.values(sessions).map(session => session[0])).toEqual(saved.map(() => 2))
			expect(Object.keys(await state.keys.get('lid-mapping', saved))).toEqual(saved)
			expect(Object.keys(await state.keys.get('device-list', saved))).toEqual(saved)
			close()
		})

		it('misses and repeats no record when others are deleted meanwhile', async () => {
			const { state, close, rows } = await openWith(allIds)
			const seen: string[] = []
			for await (const id of rows()) {
				seen.push(id)
				await state.keys.set({ session: { [id]: null } })
			}

			expect(seen).toEqual(allIds)
			expect(await state.keys.get('session', allIds)).toEqual({})
			close()
		})

		it('gives no more records after the state was closed', async () => {
			const { close, rows } = await openWith(allIds)
			const listing = rows()
			expect(await listing.next()).toEqual({ done: false, value: '0000' })
			close()
			await expect(listing.next()).rejects.toThrow('This SQLite auth state is closed')
		})

		it('comes to an end with IDs that contain a NUL character', async () => {
			const { close, rows } = await openWith(allIds.map(id => `same\0${id}`))
			const listing = rows()
			let count = 0
			while (count <= RECORDS && !(await listing.next()).done) count++
			expect(count).toBe(RECORDS)
			close()
		})
	})

	it('gives the error of the driver after the state was closed', async () => {
		const { state, saveCreds, close } = await useSqliteAuthState({ dbPath: ':memory:' })
		close()
		const { keys } = state
		const calls = [
			async () => keys.get('session', ['1']),
			async () => keys.set({ session: { '1': sampleSession(1) } }),
			async () => keys.clear!(),
			saveCreds
		]
		const messages: string[] = []
		for (const call of calls) {
			await call().catch((err: Error) => messages.push(err.message))
		}

		expect(messages).toHaveLength(calls.length)
		expect(messages).not.toContain('This SQLite auth state is closed')
	})

	describe('a change of one record', () => {
		/** Opens the same file twice, like two processes do. The first connection counts the transactions it starts. */
		const openTwice = async (path: string) => {
			const load = sqliteDriverLoaders[driver]
			const Database = (await load()) as new (path: string) => NodeSqliteDatabase
			const [database, other] = [new Database(path), new Database(path)] as [any, NodeSqliteDatabase]
			let started = 0
			const { exec, transaction } = database
			database.exec = (sql: string) => {
				if (sql.startsWith('BEGIN')) started++
				return exec.call(database, sql)
			}

			if (transaction) {
				database.transaction = (run: (arg: unknown) => void) => {
					const { immediate } = transaction.call(database, run)
					return {
						immediate: (arg: unknown) => {
							started++
							return immediate(arg)
						}
					}
				}
			}

			Object.assign(sqliteDriverLoaders, {
				[driver]: async () =>
					function () {
						return database
					}
			})
			const auth = await useSqliteAuthState({ dbPath: path }).finally(() =>
				Object.assign(sqliteDriverLoaders, { [driver]: load })
			)
			const closeBoth = () => {
				auth.close()
				// Bun only lets go of the file with `true`
				if (driver === 'bun:sqlite') (other as unknown as BunSqliteDatabase).close(true)
				else other.close()
			}

			return {
				keys: auth.state.keys,
				database: database as NodeSqliteDatabase,
				other,
				started: () => started,
				saved: () => (other.prepare(COUNT_SESSIONS).get() as { count: number }).count,
				closeBoth
			}
		}

		const COUNT_SESSIONS = "SELECT count(*) AS count FROM signal_keys WHERE type = 'session'"
		let path: string
		beforeEach(() => {
			path = tempDbPath('one')
		})
		afterEach(() => removeDb(path))

		it('is saved without a transaction around it, except with Bun on macOS, and others see it at once', async () => {
			// Bun on macOS keeps the transaction, so that the system can take back memory of the page cache
			const one = driver === 'bun:sqlite' && process.platform === 'darwin' ? 1 : 0
			const { keys, saved, started, closeBoth } = await openTwice(path)
			await keys.set({ session: { a: sampleSession(1) } })
			expect([saved(), started()]).toEqual([1, one])
			await keys.set({ session: { a: null }, 'identity-key': {} })
			expect([saved(), started()]).toEqual([0, 2 * one])
			await keys.set({ session: { a: sampleSession(1), b: sampleSession(2) } })
			expect([saved(), started()]).toEqual([2, 2 * one + 1])
			await keys.set({ session: { a: null }, 'identity-key': { a: sampleSession(3) } })
			expect([saved(), started()]).toEqual([1, 2 * one + 2])
			closeBoth()
		})

		it('is not reported as saved in a database of the app before others see it', async () => {
			const Database = (await sqliteDriverLoaders[driver]()) as new (path: string) => any
			const [database, other] = [new Database(path), new Database(path)]
			const { state } = await useSqliteAuthState({ dbPath: path, database })
			const save = () =>
				(async () => state.keys.set({ session: { a: sampleSession(1) } }))().then(
					() => true,
					() => false
				)
			const saved = () => other.prepare(COUNT_SESSIONS).get().count
			database.exec('CREATE TABLE app (x)')
			// SQLite commits nothing on this connection until all of these rows are read
			const rows = database.prepare('INSERT INTO app VALUES (1), (2) RETURNING x').iterate()
			rows.next()
			expect([await save(), saved()]).toEqual([false, 0])
			while (!rows.next().done);
			expect([await save(), saved()]).toEqual([true, 1])
			for (const db of [database, other]) db.close(...(driver === 'bun:sqlite' ? [true] : []))
		})

		it('waits for a lock and then fails, as a change of several does', async () => {
			const { keys, database, other, saved, closeBoth } = await openTwice(path)
			database.exec('PRAGMA busy_timeout = 60')
			other.exec('BEGIN IMMEDIATE')
			for (const ids of [['a'], ['a', 'b']]) {
				const session = Object.fromEntries(ids.map(id => [id, sampleSession(1)]))
				const start = performance.now()
				// better-sqlite3 keeps the error class of the first test file in this process, which `toThrow` doesn't take for an error
				await expect(keys.set({ session })).rejects.toMatchObject({ message: expect.stringContaining('locked') })
				expect(performance.now() - start).toBeGreaterThan(40)
			}

			other.exec('COMMIT')
			expect(saved()).toBe(0)
			await keys.set({ session: { a: sampleSession(1) } })
			expect(saved()).toBe(1)
			closeBoth()
		}, 20_000)

		it('leaves nothing open when it fails', async () => {
			const { keys, other, saved, closeBoth } = await openTwice(path)
			other.exec(
				"CREATE TRIGGER fail BEFORE INSERT ON signal_keys WHEN NEW.id = 'bad' BEGIN SELECT RAISE(ABORT, 'bad row'); END"
			)
			const circular: any = {}
			circular.self = circular
			await expect(keys.set({ session: { bad: sampleSession(1) } })).rejects.toMatchObject({ message: 'bad row' })
			await expect(keys.set({ session: { circular } })).rejects.toThrow()
			// one record of its own and an inherited one are two
			const session = Object.assign(Object.create({ circular }), { good: sampleSession(1) })
			await expect(keys.set({ session })).rejects.toThrow()
			expect(saved()).toBe(0)
			// it would have to wait for a transaction that is still open
			other.exec('BEGIN IMMEDIATE')
			other.exec('COMMIT')
			await keys.set({ session: { good: sampleSession(1) } })
			expect(saved()).toBe(1)
			closeBoth()
		})

		it('is saved completely or not at all when another record is added meanwhile', async () => {
			const { keys, saved, closeBoth } = await openTwice(path)
			const circular: Record<string, unknown> = {}
			circular.self = circular
			const added: Record<string, unknown> = {}
			const adds = {
				toJSON: () => {
					added.b = circular
					return 'a'
				}
			}
			const data = { session: { a: adds }, 'identity-key': added } as unknown as SignalDataSet
			const save = async () => keys.set(data)
			const isSaved = await save().then(
				() => true,
				() => false
			)
			expect(added.b).toBe(circular)
			expect(saved()).toBe(isSaved ? 1 : 0)
			closeBoth()
		})

		it.each([1, 2])('reads each record once when there are %i', async count => {
			const { keys, saved, closeBoth } = await openTwice(path)
			const reads: string[] = []
			const session: Record<string, Uint8Array> = {}
			for (const id of ['a', 'b'].slice(0, count)) {
				Object.defineProperty(session, id, {
					enumerable: true,
					get: () => {
						reads.push(id)
						return sampleSession(1)
					}
				})
			}

			await keys.set({ session })
			expect(reads).toEqual(['a', 'b'].slice(0, count))
			expect(saved()).toBe(count)
			closeBoth()
		})

		it('is undone when a trigger of the app fails after the row was saved', async () => {
			;(await openTwice(path)).closeBoth()
			const Database = (await sqliteDriverLoaders[driver]()) as new (path: string) => any
			const app = new Database(path)
			app.exec("CREATE TRIGGER fail AFTER INSERT ON signal_keys BEGIN SELECT RAISE(FAIL, 'bad row'); END")
			app.close(...(driver === 'bun:sqlite' ? [true] : []))
			const { keys, saved, closeBoth } = await openTwice(path)
			await expect(keys.set({ session: { a: sampleSession(1) } })).rejects.toMatchObject({ message: 'bad row' })
			expect(saved()).toBe(0)
			closeBoth()
		})
	})

	describe('when SQLite fails', () => {
		const load = sqliteDriverLoaders[driver]
		afterEach(() => {
			Object.assign(sqliteDriverLoaders, { [driver]: load })
		})

		/** Uses a driver whose `exec` throws what `fail` returns. */
		const failOn = async (fail: (sql: string) => string | undefined) => {
			const Database = (await load()) as new (path: string) => NodeSqliteDatabase
			class Faulty extends Database {
				override exec(sql: string) {
					const message = fail(sql)
					if (message) throw new Error(message)
					return super.exec(sql)
				}
			}
			Object.assign(sqliteDriverLoaders, { [driver]: async () => Faulty })
			return Faulty
		}

		it('opens a new file that another process is creating', async () => {
			let refusals = 3
			// SQLite answers this at once instead of waiting for `busy_timeout`
			await failOn(sql => (sql.includes('journal_mode') && refusals-- > 0 ? 'database is locked' : undefined))
			const { saveCreds, close } = await useSqliteAuthState({ dbPath: ':memory:' })
			await saveCreds()
			close()
			expect(refusals).toBeLessThan(0)
		})

		it('gives any other error at once', async () => {
			let tries = 0
			await failOn(sql => (sql.includes('journal_mode') && ++tries ? 'disk I/O error' : undefined))
			await expect(useSqliteAuthState({ dbPath: ':memory:' })).rejects.toThrow('disk I/O error')
			expect(tries).toBe(1)
		})

		// better-sqlite3 runs its own COMMIT and ROLLBACK, which a test can't make fail
		const itBuiltIn = driver === 'better-sqlite3' ? it.skip : it
		itBuiltIn.each(['own', 'given'])('never reports a change as saved after one it could not undo (%s)', async kind => {
			const path = tempDbPath('undo')
			let failsNow = false
			const Database = await failOn(sql =>
				failsNow && (sql === 'COMMIT' || sql === 'ROLLBACK') ? `${sql} failed` : undefined
			)
			const open = () => useSqliteAuthState({ dbPath: path, ...(kind === 'given' && { database: new Database(path) }) })
			const save = ({ state }: Awaited<ReturnType<typeof open>>, value: number) =>
				state.keys.set({ session: { peer: sampleSession(value), other: sampleSession(value) } })
			try {
				const store = await open()
				await save(store, 1)
				failsNow = true
				await expect(save(store, 2)).rejects.toThrow('COMMIT failed')
				failsNow = false
				const refusal = /could not undo it/
				await expect(save(store, 3)).rejects.toThrow(refusal)
				const members = [{ pnUser: '111', lidUser: '222' }]
				await expect(memberInsert(store.state.keys)!(members)).rejects.toThrow(refusal)
				await expect(store.saveCreds()).rejects.toThrow(refusal)
				await expect(store.state.keys.clear!()).rejects.toThrow(refusal)
				await expect(store.state.keys.get('session', ['peer'])).rejects.toThrow(refusal)
				store.close()

				const again = await open()
				expect((await again.state.keys.get('session', ['peer'])).peer?.[0]).toBe(1)
				await save(again, 4)
				again.close()
				const last = await open()
				expect((await last.state.keys.get('session', ['peer'])).peer?.[0]).toBe(4)
				last.close()
			} finally {
				await removeDb(path)
			}
		})

		itBuiltIn('refuses later changes after the pairs of a member list that it could not undo', async () => {
			let failsNow = false
			const Database = await failOn(sql =>
				failsNow && (sql === 'COMMIT' || sql === 'ROLLBACK') ? `${sql} failed` : undefined
			)
			const { state, close } = await useSqliteAuthState({ dbPath: ':memory:', database: new Database(':memory:') })
			failsNow = true
			await expect(memberInsert(state.keys)!([{ pnUser: '111', lidUser: '222' }])).rejects.toThrow('COMMIT failed')
			failsNow = false
			await expect(state.keys.set({ session: { peer: sampleSession(1) } })).rejects.toThrow(/could not undo it/)
			close()
		})

		itBuiltIn('refuses later changes after one that threw undefined and could not be undone', async () => {
			let failsNow = false
			const Base = (await sqliteDriverLoaders[driver]()) as unknown as new (path: string) => NodeSqliteDatabase
			const thrown: unknown = undefined
			class FailingDb extends Base {
				override exec(sql: string) {
					if (failsNow && sql === 'COMMIT') throw thrown
					if (failsNow && sql === 'ROLLBACK') throw new Error('ROLLBACK failed')
					return super.exec(sql)
				}
			}

			const { state, close } = await useSqliteAuthState({ dbPath: ':memory:', database: new FailingDb(':memory:') })
			failsNow = true
			await expect(
				state.keys.set({ session: { other: sampleSession(1), peer: sampleSession(2) } })
			).rejects.toBeUndefined()
			failsNow = false
			await expect(state.keys.set({ session: { peer: sampleSession(1) } })).rejects.toThrow(/could not undo it/)
			close()
		})

		itBuiltIn.each(['list', 'listIds'] as const)('ends a %s after a change that could not be undone', async method => {
			let failsNow = false
			const Database = await failOn(sql =>
				failsNow && (sql === 'COMMIT' || sql === 'ROLLBACK') ? `${sql} failed` : undefined
			)
			const { state, close } = await useSqliteAuthState({ dbPath: ':memory:', database: new Database(':memory:') })
			await state.keys.set({ session: { a: sampleSession(1), b: sampleSession(1) } })
			const rows = state.keys[method]!('session')[Symbol.asyncIterator]()
			expect((await rows.next()).done).toBe(false)
			failsNow = true
			const both = { a: sampleSession(2), b: sampleSession(2) }
			await expect(state.keys.set({ session: both })).rejects.toThrow('COMMIT failed')
			await expect(rows.next()).rejects.toThrow(/could not undo it/)
			close()
		})

		// only its older versions don't tell whether a transaction is open, so that we have to try
		const itOlderNode = driver === 'node:sqlite' ? it : it.skip
		itOlderNode('does not take its own transaction for one of the caller', async () => {
			const path = tempDbPath('probe')
			let failsNow = false
			const Database = await failOn(sql => (failsNow && sql === 'ROLLBACK' ? 'ROLLBACK failed' : undefined))
			const handle = new Database(path)
			const database: NodeSqliteDatabase = {
				exec: sql => handle.exec(sql),
				prepare: sql => handle.prepare(sql),
				close: () => handle.close()
			}
			try {
				const { state, close } = await useSqliteAuthState({ dbPath: path, database })
				await state.keys.set({ session: { peer: sampleSession(1) } })
				failsNow = true
				const refusal = /could not undo it/
				await expect(state.keys.set({ session: { peer: sampleSession(2) } })).rejects.toThrow(refusal)
				failsNow = false
				await expect(state.keys.get('session', ['peer'])).rejects.toThrow(refusal)
				close()

				const again = await useSqliteAuthState({ dbPath: path, driver })
				expect((await again.state.keys.get('session', ['peer'])).peer?.[0]).toBe(1)
				again.close()
			} finally {
				await removeDb(path)
			}
		})

		it('goes on after a change that the driver refused during a query of the caller', async () => {
			const Database = await failOn(() => undefined)
			const database = new Database(':memory:')
			const { state, close } = await useSqliteAuthState({ dbPath: ':memory:', database })
			await state.keys.set({ session: { a: sampleSession(1), b: sampleSession(2) } })
			const rows = database.prepare('SELECT id FROM signal_keys').iterate() as unknown as Iterable<{ id: string }>
			for (const { id } of rows) {
				try {
					await state.keys.set({ session: { [id]: sampleSession(3) } })
				} catch {
					// better-sqlite3 allows no change while it reads the rows
				}
			}

			await state.keys.set({ session: { a: sampleSession(4) } })
			expect((await state.keys.get('session', ['a'])).a?.[0]).toBe(4)
			close()
		})

		it('goes on after a failed change inside a transaction of the caller', async () => {
			const Database = await failOn(() => undefined)
			const database = new Database(':memory:')
			const { state, close } = await useSqliteAuthState({ dbPath: ':memory:', database })
			const circular: any = {}
			circular.self = circular
			database.exec('BEGIN')
			await expect(state.keys.set({ session: { peer: circular } })).rejects.toThrow()
			await state.keys.set({ session: { peer: sampleSession(5) } })
			database.exec('COMMIT')
			expect((await state.keys.get('session', ['peer'])).peer?.[0]).toBe(5)
			close()
		})

		itBuiltIn('calls exec() for COMMIT and ROLLBACK on a caller-supplied subclass', async () => {
			const Base = (await sqliteDriverLoaders[driver]()) as unknown as new (path: string) => NodeSqliteDatabase
			const seen: string[] = []
			// Named like the built-in class so a name/prototype check cannot bypass the subclass override.
			class DatabaseSync extends Base {
				override exec(sql: string) {
					seen.push(sql)
					return super.exec(sql)
				}
			}

			const database = new DatabaseSync(':memory:')
			const { state, close } = await useSqliteAuthState({ dbPath: ':memory:', database })
			seen.length = 0
			await state.keys.set({ session: { a: sampleSession(1), b: sampleSession(2) } })
			expect(seen).toContain('COMMIT')

			seen.length = 0
			database.exec(
				"CREATE TRIGGER reject_bad BEFORE INSERT ON signal_keys WHEN NEW.id = 'bad' BEGIN SELECT RAISE(ABORT, 'bad'); END"
			)
			await expect(state.keys.set({ session: { a: sampleSession(3), bad: sampleSession(4) } })).rejects.toThrow()
			expect(seen).toContain('ROLLBACK')
			close()
		})
	})

	it.each([false, true])('leaves the type index as it was (already present: %s)', async existing => {
		const path = tempDbPath('type-index')
		const Database = (await sqliteDriverLoaders[driver]()) as unknown as new (path: string) => NodeSqliteDatabase
		try {
			const first = await useSqliteAuthState({ dbPath: path })
			await first.state.keys.set({ session: { b: sampleSession(2), a: sampleSession(1) } })
			first.close()
			const db = new Database(path)
			try {
				if (existing) db.exec('CREATE INDEX signal_keys_type_idx ON signal_keys(type)')
				const { state, close } = await useSqliteAuthState({ dbPath: path })
				try {
					const ids: string[] = []
					for await (const [id, bytes] of state.keys.list!('session')) {
						ids.push(id)
						expect(bytes).toEqual(sampleSession(id === 'a' ? 1 : 2))
					}

					expect(ids).toEqual(['a', 'b'])
					const index = db.prepare("SELECT name FROM sqlite_master WHERE name = 'signal_keys_type_idx'").get()
					expect(!!index).toBe(existing)
				} finally {
					close()
				}
			} finally {
				if (driver === 'bun:sqlite') (db as unknown as BunSqliteDatabase).close(true)
				else db.close()
			}
		} finally {
			await removeDb(path)
		}
	})

	it('clear() empties signal_keys but keeps creds', async () => {
		const { state, saveCreds, close } = await useSqliteAuthState({ dbPath: ':memory:' })
		state.creds.advSecretKey = 'still-here'
		await saveCreds()

		await state.keys.set({ session: { 'peer@s.whatsapp.net': sampleSession(0x99) } })

		await state.keys.clear!()

		const got = await state.keys.get('session', ['peer@s.whatsapp.net'])
		expect(got).toEqual({})
		expect(state.creds.advSecretKey).toBe('still-here')
		close()
	})

	it('batches multi-ID keys.get() and falls back on non-storable IDs, non-string entries, non-arrays, and missing json_each', async () => {
		const { state, close } = await useSqliteAuthState({ dbPath: ':memory:' })
		try {
			const sessions: Record<string, Uint8Array> = {}
			const queryIds: string[] = []
			for (let i = 0; i < 16; i++) {
				const id = `10000${i}_1.0`
				if (i % 2 === 0) sessions[id] = sampleSession(i + 1)
				queryIds.push(id)
			}

			const nulId = 'nul\0id'
			const loneHighId = 'lone\ud800'
			const loneLowId = '\udc00low'
			sessions[nulId] = sampleSession(0xee)
			sessions[loneHighId] = sampleSession(0xef)
			sessions[loneLowId] = sampleSession(0xf0)
			sessions['10'] = sampleSession(0x10)
			await state.keys.set({ session: sessions })

			expect(await state.keys.get('session', [])).toEqual({})
			const single = await state.keys.get('session', ['100000_1.0'])
			expect(Buffer.from(single['100000_1.0'] as Uint8Array)).toEqual(Buffer.from([1]))

			const batched = await state.keys.get('session', [...queryIds, '100000_1.0', 'missing'])
			expect(Object.keys(batched).sort()).toEqual(
				Object.keys(sessions)
					.filter(id => id !== nulId && id !== loneHighId && id !== loneLowId && id !== '10')
					.sort()
			)
			expect(Buffer.from(batched['100004_1.0'] as Uint8Array)).toEqual(Buffer.from([5]))

			// Non-storable IDs (NUL byte, lone high/low surrogate) fall back to per-ID lookups
			const withNul = await state.keys.get('session', ['100000_1.0', '100002_1.0', '100004_1.0', nulId])
			expect(Buffer.from(withNul[nulId] as Uint8Array)).toEqual(Buffer.from([0xee]))
			expect(Buffer.from(withNul['100002_1.0'] as Uint8Array)).toEqual(Buffer.from([3]))

			const withHigh = await state.keys.get('session', ['100000_1.0', '100002_1.0', '100004_1.0', loneHighId])
			expect(Buffer.from(withHigh[loneHighId] as Uint8Array)).toEqual(Buffer.from([0xef]))
			expect(Buffer.from(withHigh['100000_1.0'] as Uint8Array)).toEqual(Buffer.from([1]))

			const withLow = await state.keys.get('session', ['100000_1.0', '100002_1.0', '100004_1.0', loneLowId])
			expect(Buffer.from(withLow[loneLowId] as Uint8Array)).toEqual(Buffer.from([0xf0]))
			expect(Buffer.from(withLow['100004_1.0'] as Uint8Array)).toEqual(Buffer.from([5]))

			// Non-array iterables (e.g. Set) and non-string entries follow the legacy for...of path
			const fromSet = await state.keys.get(
				'session',
				new Set(['100000_1.0', '100002_1.0', '100004_1.0', '100006_1.0']) as unknown as string[]
			)
			expect(Object.keys(fromSet).sort()).toEqual(['100000_1.0', '100002_1.0', '100004_1.0', '100006_1.0'])

			const singleNum = await state.keys.get('session', [10] as unknown as string[])
			const withNonStrings = await state.keys.get('session', [
				'100000_1.0',
				'100002_1.0',
				10,
				null
			] as unknown as string[])
			expect(Object.keys(withNonStrings).sort()).toEqual(['100000_1.0', '100002_1.0', ...Object.keys(singleNum)].sort())

			// `undefined` behaves identically to a single-ID lookup (returns {} on better-sqlite3/bun:sqlite, throws TypeError on node:sqlite)
			const settle = async (fn: () => unknown) => {
				try {
					return { ok: Object.keys((await fn()) as Record<string, unknown>).sort() }
				} catch (err) {
					return { err: (err as Error).name }
				}
			}

			const singleUndef = await settle(() => state.keys.get('session', [undefined] as unknown as string[]))
			const batchUndef = await settle(() =>
				state.keys.get('session', ['100000_1.0', '100002_1.0', '100004_1.0', undefined] as unknown as string[])
			)
			if ('err' in singleUndef) {
				expect(batchUndef).toEqual(singleUndef)
			} else {
				expect(batchUndef).toEqual({ ok: ['100000_1.0', '100002_1.0', '100004_1.0'] })
			}

			await state.keys.set({
				'app-state-sync-key': {
					k1: { keyData: Buffer.from([1, 2]) },
					k2: { keyData: Buffer.from([3, 4]) },
					k3: { keyData: Buffer.from([5, 6]) },
					k4: { keyData: Buffer.from([7, 8]) }
				}
			})
			const syncKeys = await state.keys.get('app-state-sync-key', ['k1', 'k2', 'k3', 'k4'])
			expect(Object.keys(syncKeys).sort()).toEqual(['k1', 'k2', 'k3', 'k4'])
			expect(Buffer.from(syncKeys.k4!.keyData!)).toEqual(Buffer.from([7, 8]))
		} finally {
			close()
		}

		// SQLite build without json_each falls back cleanly to per-ID lookups
		const Database = (await sqliteDriverLoaders[driver]()) as unknown as new (path: string) => NodeSqliteDatabase
		const inner = new Database(':memory:')
		const wrapped: NodeSqliteDatabase = {
			exec: sql => inner.exec(sql),
			prepare: sql => {
				if (sql.includes('json_each')) throw new Error('no such table: json_each')
				return inner.prepare(sql)
			},
			close: () => (driver === 'bun:sqlite' ? (inner as unknown as BunSqliteDatabase).close(true) : inner.close())
		}
		const fallback = await useSqliteAuthState({ dbPath: ':memory:', database: wrapped })
		try {
			await fallback.state.keys.set({
				session: { a: sampleSession(1), b: sampleSession(2), c: sampleSession(3), d: sampleSession(4) }
			})
			const got = await fallback.state.keys.get('session', ['a', 'b', 'c', 'd', 'e'])
			expect(Object.keys(got).sort()).toEqual(['a', 'b', 'c', 'd'])
			expect(Buffer.from(got.d as Uint8Array)).toEqual(Buffer.from([4]))
		} finally {
			fallback.close()
		}
	})

	it('handles empty list, duplicate IDs, >32766 IDs, and one damaged row identically to per-ID reads', async () => {
		const Database = (await sqliteDriverLoaders[driver]()) as unknown as new (path: string) => NodeSqliteDatabase
		const inner = new Database(':memory:')
		let keySelectCalls = 0
		const wrapped: NodeSqliteDatabase = {
			exec: sql => inner.exec(sql),
			prepare: sql => {
				const stmt = inner.prepare(sql)
				if (sql.includes('FROM signal_keys')) {
					return {
						get: (...params: unknown[]) => {
							keySelectCalls++
							return stmt.get(...params)
						},
						run: (...params: unknown[]) => stmt.run(...params),
						all: stmt.all
							? (...params: unknown[]) => {
									keySelectCalls++
									return stmt.all!(...params)
								}
							: undefined,
						iterate: (...params: unknown[]) => {
							keySelectCalls++
							return stmt.iterate(...params)
						}
					}
				}

				return stmt
			},
			close: () => (driver === 'bun:sqlite' ? (inner as unknown as BunSqliteDatabase).close(true) : inner.close())
		}

		const { state, close } = await useSqliteAuthState({ dbPath: ':memory:', database: wrapped })
		try {
			// 1. Empty list returns {} with zero SQL reads
			keySelectCalls = 0
			expect(await state.keys.get('session', [])).toEqual({})
			expect(keySelectCalls).toBe(0)

			// 2. Duplicate IDs return deduplicated map in one statement
			await state.keys.set({
				session: {
					a: sampleSession(0x11),
					b: sampleSession(0x22),
					c: sampleSession(0x33),
					d: sampleSession(0x44)
				}
			})
			keySelectCalls = 0
			const dup = await state.keys.get('session', ['a', 'a', 'b', 'a', 'c', 'd', 'b', 'missing', 'missing'])
			expect(Object.keys(dup).sort()).toEqual(['a', 'b', 'c', 'd'])
			expect(Buffer.from(dup.a as Uint8Array)).toEqual(Buffer.from([0x11]))
			expect(Buffer.from(dup.d as Uint8Array)).toEqual(Buffer.from([0x44]))
			expect(keySelectCalls).toBe(1)

			// 3. More IDs than SQLite's SQLITE_MAX_VARIABLE_NUMBER (32,766)
			const manyIds = Array.from({ length: 35_000 }, (_, i) => `id_${i}`)
			await state.keys.set({
				session: {
					id_0: sampleSession(0x01),
					id_17500: sampleSession(0x02),
					id_34999: sampleSession(0x03)
				}
			})
			keySelectCalls = 0
			const many = await state.keys.get('session', manyIds)
			expect(Object.keys(many).sort()).toEqual(['id_0', 'id_17500', 'id_34999'])
			expect(Buffer.from(many.id_34999 as Uint8Array)).toEqual(Buffer.from([0x03]))
			expect(keySelectCalls).toBe(1)

			// 4. One damaged row rejects with SyntaxError, matching per-ID reads; valid IDs still read
			inner.prepare("INSERT INTO signal_keys (type, id, value) VALUES ('session', 'broken', '{\"corrupt')").run()
			await expect(state.keys.get('session', ['a', 'b', 'c', 'broken', 'd'])).rejects.toThrow(SyntaxError)
			const healthy = await state.keys.get('session', ['a', 'b', 'c', 'd'])
			expect(Object.keys(healthy).sort()).toEqual(['a', 'b', 'c', 'd'])
		} finally {
			close()
		}
	})
})

describeNodeSqlite('useSqliteAuthState across drivers', () => {
	const jid = 'peer@s.whatsapp.net'

	const otherDriver = isBun ? 'bun:sqlite' : 'better-sqlite3'

	it.each([
		[otherDriver, 'node:sqlite'],
		['node:sqlite', otherDriver]
	] as const)('a database written by %s opens with %s', async (writer, reader) => {
		const path = tempDbPath('cross')
		try {
			const a = await useSqliteAuthStateBase({ dbPath: path, driver: writer })
			a.state.creds.advSecretKey = `written-by-${writer}`
			await a.saveCreds()
			await a.state.keys.set({ session: { [jid]: sampleSession(0x42) } })
			a.close()

			const b = await useSqliteAuthStateBase({ dbPath: path, driver: reader })
			expect(b.state.creds.advSecretKey).toBe(`written-by-${writer}`)
			const got = await b.state.keys.get('session', [jid])
			expect(Buffer.from(got[jid] as Uint8Array)).toEqual(Buffer.from([0x42]))
			b.close()
		} finally {
			await removeDb(path)
		}
	})

	it('accepts a pre-opened node:sqlite DatabaseSync as `database`', async () => {
		const DatabaseSync = await sqliteDriverLoaders['node:sqlite']()
		const database: NodeSqliteDatabase = new DatabaseSync(':memory:')

		const { state, close } = await useSqliteAuthStateBase({ dbPath: ':memory:', database })
		await state.keys.set({ session: { [jid]: sampleSession(0x07) } })
		const got = await state.keys.get('session', [jid])
		expect(Buffer.from(got[jid] as Uint8Array)).toEqual(Buffer.from([0x07]))
		close()
	})

	it('nests keys.set inside a transaction the caller opened on a node:sqlite handle', async () => {
		const DatabaseSync = await sqliteDriverLoaders['node:sqlite']()
		const database: NodeSqliteDatabase = new DatabaseSync(':memory:')
		const { state, close } = await useSqliteAuthStateBase({ dbPath: ':memory:', database })

		database.exec('BEGIN')
		await state.keys.set({ session: { [jid]: sampleSession(0x08) } })
		database.exec('ROLLBACK')
		expect((await state.keys.get('session', [jid]))[jid]).toBeUndefined()

		database.exec('BEGIN')
		await state.keys.set({ session: { [jid]: sampleSession(0x09) } })
		database.exec('COMMIT')
		const got = await state.keys.get('session', [jid])
		expect(Buffer.from(got[jid] as Uint8Array)).toEqual(Buffer.from([0x09]))
		close()
	})
})

describe('useSqliteAuthState driver selection', () => {
	const originalBunVersion = process.versions.bun

	afterEach(() => {
		jest.restoreAllMocks()
		if (originalBunVersion === undefined) {
			delete process.versions.bun
		} else {
			process.versions.bun = originalBunVersion
		}
	})

	// Jest runs on Node, where the Bun branches are exercised by pretending
	// to be Bun and mocking the loaders.
	const pretendToBeBun = () => {
		process.versions.bun = '1.4.5'
	}

	const failImport = (name: string) => async () => {
		throw new Error(`Cannot find module '${name}'`)
	}

	const itFallsBackToNode = nodeSqliteAvailable ? itUnlessBun : it.skip
	itFallsBackToNode('falls back to node:sqlite when better-sqlite3 cannot be imported', async () => {
		jest.spyOn(sqliteDriverLoaders, 'better-sqlite3').mockImplementation(failImport('better-sqlite3'))
		const nodeLoader = jest.spyOn(sqliteDriverLoaders, 'node:sqlite')

		const { state, close } = await useSqliteAuthStateBase({ dbPath: ':memory:' })
		await state.keys.set({ session: { 'peer@s.whatsapp.net': sampleSession(0x05) } })
		const got = await state.keys.get('session', ['peer@s.whatsapp.net'])
		expect(Buffer.from(got['peer@s.whatsapp.net'] as Uint8Array)).toEqual(Buffer.from([0x05]))
		expect(nodeLoader).toHaveBeenCalled()
		close()
	})

	itUnlessBun('prefers better-sqlite3 when no driver is given and it imports', async () => {
		const nodeLoader = jest.spyOn(sqliteDriverLoaders, 'node:sqlite')

		const { close } = await useSqliteAuthStateBase({ dbPath: ':memory:' })
		expect(nodeLoader).not.toHaveBeenCalled()
		close()
	})

	itUnlessBun('names both drivers when neither can be loaded', async () => {
		jest.spyOn(sqliteDriverLoaders, 'better-sqlite3').mockImplementation(failImport('better-sqlite3'))
		jest.spyOn(sqliteDriverLoaders, 'node:sqlite').mockImplementation(failImport('node:sqlite'))

		const err: Error = await useSqliteAuthStateBase({ dbPath: ':memory:' }).then(
			() => {
				throw new Error('expected useSqliteAuthState to reject')
			},
			(e: Error) => e
		)
		expect(err.message).toContain('better-sqlite3')
		expect(err.message).toContain('node:sqlite')
	})

	it('reports a missing bun:sqlite cleanly when it is requested explicitly', async () => {
		jest.spyOn(sqliteDriverLoaders, 'bun:sqlite').mockImplementation(failImport('bun:sqlite'))

		await expect(useSqliteAuthStateBase({ dbPath: ':memory:', driver: 'bun:sqlite' })).rejects.toThrow(
			/`bun:sqlite` is not available/
		)
	})

	it('reports a missing node:sqlite cleanly when it is requested explicitly', async () => {
		jest.spyOn(sqliteDriverLoaders, 'node:sqlite').mockImplementation(failImport('node:sqlite'))

		await expect(useSqliteAuthStateBase({ dbPath: ':memory:', driver: 'node:sqlite' })).rejects.toThrow(
			/`node:sqlite` is not available/
		)
	})

	itNodeSqlite('on Bun, uses bun:sqlite without loading better-sqlite3', async () => {
		pretendToBeBun()
		const betterLoader = jest.spyOn(sqliteDriverLoaders, 'better-sqlite3')
		const DatabaseSync = await sqliteDriverLoaders['node:sqlite']()
		// A node:sqlite handle stands in for the Bun Database constructor;
		// the wrapper only needs exec/prepare/close from it.
		jest.spyOn(sqliteDriverLoaders, 'bun:sqlite').mockImplementation(async () => DatabaseSync as never)
		const nodeLoader = jest.spyOn(sqliteDriverLoaders, 'node:sqlite')

		const { state, close } = await useSqliteAuthStateBase({ dbPath: ':memory:' })
		await state.keys.set({ session: { 'peer@s.whatsapp.net': sampleSession(0x0b) } })
		const got = await state.keys.get('session', ['peer@s.whatsapp.net'])
		expect(Buffer.from(got['peer@s.whatsapp.net'] as Uint8Array)).toEqual(Buffer.from([0x0b]))
		expect(betterLoader).not.toHaveBeenCalled()
		expect(nodeLoader).not.toHaveBeenCalled()
		close()
	})

	itNodeSqlite('on Bun, tries node:sqlite when bun:sqlite fails to load', async () => {
		pretendToBeBun()
		jest.spyOn(sqliteDriverLoaders, 'bun:sqlite').mockImplementation(failImport('bun:sqlite'))
		const nodeLoader = jest.spyOn(sqliteDriverLoaders, 'node:sqlite')

		const { state, close } = await useSqliteAuthStateBase({ dbPath: ':memory:' })
		await state.keys.set({ session: { 'peer@s.whatsapp.net': sampleSession(0x0c) } })
		const got = await state.keys.get('session', ['peer@s.whatsapp.net'])
		expect(Buffer.from(got['peer@s.whatsapp.net'] as Uint8Array)).toEqual(Buffer.from([0x0c]))
		expect(nodeLoader).toHaveBeenCalled()
		close()
	})

	it('on Bun, names both built-in drivers when neither can be loaded', async () => {
		pretendToBeBun()
		jest.spyOn(sqliteDriverLoaders, 'bun:sqlite').mockImplementation(failImport('bun:sqlite'))
		jest.spyOn(sqliteDriverLoaders, 'node:sqlite').mockImplementation(failImport('node:sqlite'))

		const err: Error = await useSqliteAuthStateBase({ dbPath: ':memory:' }).then(
			() => {
				throw new Error('expected useSqliteAuthState to reject')
			},
			(e: Error) => e
		)
		expect(err.message).toContain('bun:sqlite')
		expect(err.message).toContain('node:sqlite')
	})

	itNodeSqlite('accepts a pre-opened Bun handle and force-closes it', async () => {
		const DatabaseSync = await sqliteDriverLoaders['node:sqlite']()
		const inner = new DatabaseSync(':memory:')
		const close = jest.fn((_throwOnError?: boolean) => {
			void _throwOnError
			inner.close()
		})
		const database: BunSqliteDatabase = {
			get inTransaction() {
				return inner.isTransaction ?? false
			},
			exec: sql => inner.exec(sql),
			prepare: sql => inner.prepare(sql),
			close
		}

		const { state, close: closeState } = await useSqliteAuthStateBase({ dbPath: ':memory:', database })
		await state.keys.set({ session: { 'peer@s.whatsapp.net': sampleSession(0x0d) } })
		const got = await state.keys.get('session', ['peer@s.whatsapp.net'])
		expect(Buffer.from(got['peer@s.whatsapp.net'] as Uint8Array)).toEqual(Buffer.from([0x0d]))
		closeState()
		// Bun's close(true) is what finalizes retained statements today.
		expect(close).toHaveBeenCalledWith(true)
	})
})
