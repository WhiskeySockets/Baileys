/** `useSqliteAuthState`: many LID pairs, or many records, in one step. */
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { memberInsert } from '../../Utils/member-pairs'
import {
	type BunSqliteDatabase,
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

type DatabaseClass = new (path: string) => NodeSqliteDatabase
const loadDriver = async (driver: SqliteAuthStateDriver) => (await sqliteDriverLoaders[driver]()) as DatabaseClass

/** Makes saving a row with this ID fail, the way another program with the file open could. */
const refuseRow = async (driver: SqliteAuthStateDriver, path: string, id: string, reason: string) => {
	const db = new (await loadDriver(driver))(path)
	db.exec(`CREATE TRIGGER fail BEFORE INSERT ON signal_keys
		WHEN NEW.id = '${id}' BEGIN SELECT RAISE(ABORT, '${reason}'); END`)
	if (driver === 'bun:sqlite') (db as unknown as BunSqliteDatabase).close(true)
	else db.close()
}

const bytes = (fill: number) => Buffer.alloc(32, fill)

let dir: string
let path: string
beforeEach(async () => {
	dir = await fs.mkdtemp(join(tmpdir(), 'baileys-sqlite-pairs-'))
	path = join(dir, 'auth.db')
})

afterEach(async () => {
	await fs.rm(dir, { recursive: true, force: true })
})

describe.each(DRIVERS)('many pairs at once in SQLite (%s)', driver => {
	const load = sqliteDriverLoaders[driver]
	afterEach(() => {
		Object.assign(sqliteDriverLoaders, { [driver]: load })
	})

	const open = () => useSqliteAuthState({ dbPath: path, driver })
	/** Replaces the driver by one that misbehaves. */
	const useDatabase = (Database: DatabaseClass) =>
		Object.assign(sqliteDriverLoaders, { [driver]: async () => Database })

	it('only inserts fresh pairs together, and all or none of them', async () => {
		const { state, close } = await open()
		const { keys } = state
		const insert = memberInsert(keys)!
		const pnUser = '00123456789'
		const lidUser = '98765432109876543210'
		const pair = { pnUser, lidUser }
		const other = { pnUser: '5555', lidUser: '2222' }
		const rowsOfOther = [other.pnUser, other.lidUser + '_reverse']
		try {
			for (const id of [pnUser + '.4_status', pnUser + '_128.99']) {
				await keys.set({ session: { [id]: bytes(2) } })
				expect(await insert([other, pair])).toBeUndefined()
				expect(await keys.get('lid-mapping', [other.pnUser])).toEqual({})
				await keys.set({ session: { [id]: null } })
			}

			// A prefix alone is not a match for a phone number.
			await keys.set({ session: { [pnUser + '1.0']: bytes(1) } })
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
			expect(await keys.get('lid-mapping', rowsOfOther)).toEqual({})

			await refuseRow(driver, path, '2222_reverse', 'bad reverse')
			await expect(insert([other])).rejects.toMatchObject({ message: expect.stringContaining('bad reverse') })
			expect(await keys.get('lid-mapping', rowsOfOther)).toEqual({})
		} finally {
			close()
		}

		await expect(insert([other])).rejects.toBeDefined()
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
		const { state, close } = await open()
		const { keys } = state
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
			close()
		}
	})

	it('saves and reads many pairs with few statements, and all or none of them', async () => {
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
		const { state, close } = await open()
		const { keys } = state
		const ids = Array.from({ length: 1001 }, (_, i) => `peer-${i}`)
		const mappings = Object.fromEntries(ids.map(id => [id, `value-"${id}"`]))
		try {
			executions = 0
			await keys.set({ 'lid-mapping': mappings, session: { 'peer-0': bytes(1), missing: bytes(2) } })
			expect(executions).toBeGreaterThan(0)
			expect(executions).toBeLessThan(20)
			const requested = [...ids, 'peer-0', 'missing']
			executions = 0
			expect(await keys.get('lid-mapping', requested)).toEqual(mappings)
			expect(executions).toBeLessThan(20)
			expect(await keys.get('session', requested)).toEqual({ 'peer-0': bytes(1), missing: bytes(2) })

			await keys.set({ 'lid-mapping': { ...mappings, 'peer-0': null, 'peer-1000': 'new', 'peer-23': null } })
			delete mappings['peer-0']
			delete mappings['peer-23']
			mappings['peer-1000'] = 'new'
			expect(await keys.get('lid-mapping', requested)).toEqual(mappings)

			await refuseRow(driver, path, 'bad', 'bad row')
			await expect(keys.set({ 'lid-mapping': { ...mappings, 'peer-1': 'wrong', bad: 'bad' } })).rejects.toMatchObject({
				message: expect.stringContaining('bad row')
			})
			expect(await keys.get('lid-mapping', ['peer-1', 'bad'])).toEqual({ 'peer-1': mappings['peer-1'] })
		} finally {
			close()
		}
	})
})
