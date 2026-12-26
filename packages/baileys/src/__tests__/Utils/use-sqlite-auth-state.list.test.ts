/** `keys.list()` and `keys.listIds()` of both SQLite stores, with IDs that a JavaScript string can't hold exactly. */
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { BufferJSON } from '../../Utils/generics'
import {
	type BunSqliteDatabase,
	type NodeSqliteDatabase,
	openSqliteAuthStore,
	type SqliteAuthStateDriver,
	sqliteDriverLoaders,
	useSqliteAuthState
} from '../../Utils/use-sqlite-auth-state'

const available = (driver: 'node:sqlite' | 'bun:sqlite') =>
	sqliteDriverLoaders[driver]().then(
		() => true,
		() => false
	)
const DRIVERS: SqliteAuthStateDriver[] = [
	...(process.versions.bun === undefined ? ['better-sqlite3' as const] : []),
	...((await available('node:sqlite')) ? ['node:sqlite' as const] : []),
	...((await available('bun:sqlite')) ? ['bun:sqlite' as const] : [])
]

type DatabaseClass = new (path: string) => NodeSqliteDatabase

const PAGE = 256
const RECORDS = 267

/** IDs in the order of their bytes. The page ends in the middle of the ones that `special` makes. */
const idsWith = (special: (index: number) => Buffer) => [
	Buffer.from(''),
	Buffer.from('\0'),
	...Array.from({ length: PAGE - 8 }, (_, index) => Buffer.from(`a${1000 + index}`)),
	...Array.from({ length: RECORDS - PAGE + 6 }, (_, index) => special(index))
]

const IDS = {
	// each one is the lowest ID that can follow the one before it
	'NUL characters': idsWith(index => Buffer.from('b' + '\0'.repeat(index))),
	// `ff` never occurs in UTF-8, and a driver replaces it by a character that comes earlier
	'invalid bytes': idsWith(index => Buffer.from([0xff, 0x41 + index])),
	// half of a surrogate pair, which a driver replaces by a character that comes later
	'broken surrogate pairs': idsWith(index => Buffer.from([0xed, 0xa0, 0x80, 0x41 + index]))
}

const session = (index: number) => Buffer.from([index >> 8, index & 0xff])

const STORES = {
	useSqliteAuthState: {
		open: (dbPath: string, driver: SqliteAuthStateDriver) => useSqliteAuthState({ dbPath, driver }),
		rows: "signal_keys WHERE type = 'session'",
		insert: "INSERT INTO signal_keys (type, id, value) VALUES ('session', CAST(? AS TEXT), ?)"
	},
	openSqliteAuthStore: {
		open: async (dbPath: string, driver: SqliteAuthStateDriver) => {
			const store = await openSqliteAuthStore({ dbPath, driver })
			const other = await store.account('other')
			await other.state.keys.set({ session: { a1000: session(0), c: session(0) } })
			return { ...(await store.account('mine')), close: () => store.close() }
		},
		rows: "baileys_account_keys WHERE account_id = 'mine' AND type = 'session'",
		insert:
			"INSERT INTO baileys_account_keys (account_id, type, id, value) VALUES ('mine', 'session', CAST(? AS TEXT), ?)"
	}
}

describe.each(DRIVERS)('listing with %s', driver => {
	describe.each(Object.keys(STORES) as (keyof typeof STORES)[])('%s', name => {
		const store = STORES[name]
		const load = sqliteDriverLoaders[driver]
		let dir: string
		let auth: Awaited<ReturnType<typeof store.open>>
		/** A second connection. It also saves the IDs, because the shared store refuses most of these. */
		let other: NodeSqliteDatabase

		const openWith = async (ids: Buffer[]) => {
			const path = join(dir, 'keys.db')
			auth = await store.open(path, driver)
			other = new ((await load()) as DatabaseClass)(path)
			other.exec('BEGIN')
			const insert = other.prepare(store.insert)
			for (const [index, id] of ids.entries()) {
				// `node:sqlite` can turn empty bytes into NULL
				insert.run(id.length ? id : '', JSON.stringify(session(index), BufferJSON.replacer))
			}

			other.exec('COMMIT')
			// what the driver makes of the IDs
			const rows = other.prepare(`SELECT id FROM ${store.rows} ORDER BY id`).iterate() as IterableIterator<{
				id: string
			}>
			return Array.from(rows, ({ id }) => id)
		}

		const remove = (id: Buffer) => other.prepare(`DELETE FROM ${store.rows} AND id = CAST(? AS TEXT)`).run(id)

		/** Lists the records, and stops if there are too many, as the same page could come again and again. */
		const collect = async (method: 'list' | 'listIds', onRecord?: (count: number) => unknown) => {
			const listed: { id: string; index?: number }[] = []
			for await (const row of auth.state.keys[method]!('session')) {
				listed.push(typeof row === 'string' ? { id: row } : { id: row[0], index: (row[1][0]! << 8) | row[1][1]! })
				if (listed.length > 2 * RECORDS) break
				await onRecord?.(listed.length)
			}

			return listed
		}

		const expected = (method: 'list' | 'listIds', ids: string[]) =>
			ids.map((id, index) => (method === 'list' ? { id, index } : { id }))

		beforeEach(async () => {
			dir = await fs.mkdtemp(join(tmpdir(), 'baileys-sqlite-list-'))
		})

		afterEach(async () => {
			Object.assign(sqliteDriverLoaders, { [driver]: load })
			auth.close()
			if (driver === 'bun:sqlite') (other as unknown as BunSqliteDatabase).close(true)
			else other.close()
			await fs.rm(dir, { recursive: true, force: true })
		})

		describe.each(['list', 'listIds'] as const)('%s()', method => {
			it.each(Object.keys(IDS) as (keyof typeof IDS)[])('gives each record once with %s in the IDs', async kind => {
				const ids = await openWith(IDS[kind])
				expect(ids).toHaveLength(RECORDS)
				expect(await collect(method)).toEqual(expected(method, ids))
			})

			it.each(Object.keys(IDS) as (keyof typeof IDS)[])('allows saves and deletions with %s in the IDs', async kind => {
				const ids = await openWith(IDS[kind])
				const listed = await collect(method, async count => {
					await auth.state.keys.set({ 'lid-mapping': { [count]: 'saved' } })
					if (count === 100) await auth.state.keys.set({ session: { a1000: session(1), a1001: null } })
					// the last record of the page, and one of the next page
					if (count === PAGE) [PAGE - 1, PAGE + 3].forEach(index => remove(IDS[kind][index]!))
				})
				const left = expected(method, ids)
				left.splice(PAGE + 3, 1)
				expect(listed).toEqual(left)
				expect(await collect(method)).toHaveLength(RECORDS - 3)
			})

			it('gives each record once when another process deletes one while a page is read', async () => {
				const ids = IDS['NUL characters']
				let deleted = 0
				class Interrupted extends ((await load()) as DatabaseClass) {
					override prepare(sql: string) {
						const statement = super.prepare(sql)
						if (!sql.includes('OFFSET')) return statement
						const get = statement.get.bind(statement)
						statement.get = (...params: unknown[]) => {
							remove(ids[2 + deleted++]!)
							return get(...params)
						}

						return statement
					}
				}
				Object.assign(sqliteDriverLoaders, { [driver]: async () => Interrupted })
				const names = await openWith(ids)
				expect(await collect(method)).toEqual(expected(method, names))
				expect(deleted).toBe(1)
			})
		})
	})
})
