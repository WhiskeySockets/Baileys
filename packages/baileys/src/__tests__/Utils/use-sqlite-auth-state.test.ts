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
import type { SignalDataTypeMap } from '../../Types'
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
const sampleSession = (b: number): SignalDataTypeMap['session'] => Buffer.from([b]) as Uint8Array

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
			await a.saveCreds()
			a.close()

			const b = await useSqliteAuthState({ dbPath: path })
			expect(b.state.creds.advSecretKey).toBe('persistent-sentinel')
			b.close()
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

	it.each([3, 15, 16, 64, 65, 200])('get of %i ids gives the stored ones, whatever is asked for', async count => {
		const { state, close } = await useSqliteAuthState({ dbPath: ':memory:' })
		const id = (i: number) => `user${i}`
		const stored = Array.from({ length: count }, (_, i) => i).filter(i => i % 3 !== 1)
		await state.keys.set({
			'lid-mapping': Object.fromEntries(stored.map(i => [id(i), `lid${i}`])),
			// the same ids under another type must not turn up
			session: { [id(1)]: sampleSession(1) }
		})

		// from the last to the first, and one of them twice
		const ids = Array.from({ length: count - 1 }, (_, i) => id(count - 1 - i)).concat(id(count - 1))
		const got = await state.keys.get('lid-mapping', ids)
		const expected = stored.filter(i => i > 0).reverse()
		expect(Object.entries(got)).toEqual(expected.map(i => [id(i), `lid${i}`]))
		close()
	})

	it.each([
		['a NUL', 'p\0x'],
		['a broken surrogate', 'p\ud800']
	])('get gives the same for an id with %s, alone or with many others', async (_, odd) => {
		const { state, close } = await useSqliteAuthState({ dbPath: ':memory:' })
		await state.keys.set({ 'lid-mapping': { [odd]: '911', known: '912' } })

		const alone = { ...(await state.keys.get('lid-mapping', ['p'])), ...(await state.keys.get('lid-mapping', [odd])) }
		const others = Array.from({ length: 20 }, (_, i) => `missing${i}`)
		const got = await state.keys.get('lid-mapping', ['p', odd, 'known', ...others])
		expect(got).toEqual({ ...alone, known: '912' })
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

	it('rolls back a partial set when one of the inner writes throws', async () => {
		const { state, close } = await useSqliteAuthState({ dbPath: ':memory:' })
		const jid = 'peer@s.whatsapp.net'

		// Pre-seed identity-key so the partial-write test has something to
		// observe; if rollback works, this value remains.
		await state.keys.set({ 'identity-key': { [jid]: sampleSession(0xa0) } })

		// Simulate a corrupt value that fails JSON.stringify by passing a
		// circular reference. The whole call runs inside BEGIN IMMEDIATE; a
		// throw inside rolls back the whole tx.
		const circular: any = {}
		circular.self = circular

		await expect(
			state.keys.set({
				session: { [jid]: sampleSession(0xff) },
				'identity-key': { [jid]: circular }
			})
		).rejects.toThrow()

		// Session was NOT written (rolled back); identity-key still holds A0.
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

	it('reads the ids of a long list with few statements', async () => {
		const DatabaseSync = await sqliteDriverLoaders['node:sqlite']()
		const database: NodeSqliteDatabase = new DatabaseSync(':memory:')
		let runs = 0
		const prepare = database.prepare.bind(database)
		database.prepare = sql => {
			const statement = prepare(sql)
			for (const method of ['get', 'iterate'] as const) {
				const run = statement[method].bind(statement) as (...params: unknown[]) => never
				statement[method] = (...params: unknown[]) => {
					runs++
					return run(...params)
				}
			}

			return statement
		}

		const { state, close } = await useSqliteAuthStateBase({ dbPath: ':memory:', database })
		const ids = Array.from({ length: 256 }, (_, i) => `user${i}`)
		await state.keys.set({ 'lid-mapping': Object.fromEntries(ids.map(id => [id, '911'])) })
		runs = 0
		expect(Object.keys(await state.keys.get('lid-mapping', ids))).toEqual(ids)
		expect(runs).toBe(4)
		close()
	})

	it('reads what a transaction of the caller has written so far, also for a long list', async () => {
		const DatabaseSync = await sqliteDriverLoaders['node:sqlite']()
		const database: NodeSqliteDatabase = new DatabaseSync(':memory:')
		const { state, close } = await useSqliteAuthStateBase({ dbPath: ':memory:', database })
		const ids = Array.from({ length: 100 }, (_, i) => `user${i}`)
		const saved = Object.fromEntries(ids.map(id => [id, 'old']))
		await state.keys.set({ 'lid-mapping': saved })

		database.exec('BEGIN')
		await state.keys.set({ 'lid-mapping': { user1: 'new', user99: null } })
		const left = Object.fromEntries(ids.slice(0, 99).map(id => [id, 'old']))
		expect(await state.keys.get('lid-mapping', ids)).toEqual({ ...left, user1: 'new' })
		database.exec('ROLLBACK')
		expect(await state.keys.get('lid-mapping', ids)).toEqual(saved)
		close()
	})

	it('makes no index on the type, and leaves the one of an existing file', async () => {
		const DatabaseSync = await sqliteDriverLoaders['node:sqlite']()
		const database: NodeSqliteDatabase = new DatabaseSync(':memory:')
		const indexes = () =>
			database.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'signal_keys_type_idx'").get()

		await useSqliteAuthStateBase({ dbPath: ':memory:', database })
		expect(indexes()).toEqual({ n: 0 })

		database.exec('CREATE INDEX signal_keys_type_idx ON signal_keys(type)')
		const { close } = await useSqliteAuthStateBase({ dbPath: ':memory:', database })
		expect(indexes()).toEqual({ n: 1 })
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
