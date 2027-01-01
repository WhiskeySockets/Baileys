import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals'
import { spawn } from 'child_process'
import { type AddressInfo, connect as connectSocket, createServer } from 'net'
import { dirname, join } from 'path'
import type { PoolConfig } from 'pg'
import { createInterface } from 'readline'
import { fileURLToPath } from 'url'
import { DisconnectReason, type SignalKeyStore } from '../../../Types'
import { openPostgresDatabase } from '../../../Utils/auth-store/database'
import { sessionFromGo } from '../../../Utils/auth-store/records'
import { makeAuthStore } from '../../../Utils/auth-store/store'
import { delay } from '../../../Utils/generics'
import { type AuthStore, openPostgresAuthStore, type PostgresPool } from '../../../Utils/open-auth-store'
import {
	ALL_DATABASES,
	DATABASES,
	dump,
	fixtureRows,
	makeLosingPool,
	refusal,
	silent,
	type TestDatabase
} from '../../TestUtils/auth-database'
import { pair } from '../../TestUtils/signal-side'

const REPLACED = { output: { statusCode: DisconnectReason.connectionReplaced } }
const GROUP = 'group@g.us'
const record = sessionFromGo(fixtureRows('whatsmeow_sessions')[0]!.session)
const key = (byte: number) => new Uint8Array(32).fill(byte)

let database: TestDatabase
let stores: AuthStore[] = []
const track = (store: AuthStore) => {
	stores.push(store)
	return store
}

const openPaired = async (store: AuthStore, id = 'alice', jid = '444:5@s.whatsapp.net', lid = '9444:5@lid') => {
	const account = await store.account(id)
	pair(account.state.creds, jid, lid)
	await account.saveCreds()
	return account
}

/** What a message to a group saves for some of its members, in calls that run at the same time. */
const saveTogether = (keys: SignalKeyStore, byte: number) =>
	Promise.allSettled([
		keys.set({ session: { '9222_1.7': record }, 'identity-key': { '9222_1.7': key(byte) } }),
		keys.set({ session: { '9333_1.8': null }, 'identity-key': { '9333_1.8': key(byte) } }),
		keys.set({ 'sender-key-memory': { [GROUP]: { [`${byte}:1@lid`]: true } }, 'device-list': { '1': [String(byte)] } })
	])

const statusOf = (results: PromiseSettledResult<unknown>[]) => results.map(({ status }) => status)
const ALL_SAVED = ['fulfilled', 'fulfilled', 'fulfilled']

/** The number that each kind of record was saved with last. */
const saved = async () => {
	const identities = await database.query<{ identity: Uint8Array }>('SELECT identity FROM whatsmeow_identity_keys')
	const [list] = await database.query<{ value: string }>(
		"SELECT value FROM baileys_sql_keys WHERE type = 'device-list'"
	)
	return [...identities.map(({ identity }) => identity[0]), list && Number(JSON.parse(list.value)[0])]
}

describe.each(DATABASES)('keys in %s', (_, makeDatabase) => {
	beforeEach(async () => {
		database = await makeDatabase()
	})
	afterEach(async () => {
		await Promise.allSettled(stores.map(store => store.close()))
		stores = []
		await database.drop()
	})

	it('saved at the same time are one commit', async () => {
		const statements: string[] = []
		const store = track(
			await database.openWithHook((sql, when) => {
				if (when === 'before') statements.push(sql)
			})
		)
		const { state } = await openPaired(store)
		statements.length = 0
		expect(statusOf(await saveTogether(state.keys, 1))).toEqual(ALL_SAVED)
		if (database.dialect === 'postgres') expect(statements).toHaveLength(1)
		else expect(statements.filter(sql => sql === 'COMMIT')).toHaveLength(1)
		expect(await saved()).toEqual([1, 1, 1])
	})

	it('keep the last change of a record, also if it is removed', async () => {
		const { state } = await openPaired(track(await database.openStore()))
		const changes = [['1'], null, ['2'], null, ['3']]
		await Promise.all([
			...changes.map(list => state.keys.set({ 'device-list': { a: list } })),
			...changes.slice(0, 4).map(list => state.keys.set({ 'device-list': { b: list } }))
		])
		expect(await state.keys.get('device-list', ['a', 'b'])).toEqual({ a: ['3'] })
	})

	it('are complete when they are more rows than fit in a statement', async () => {
		const { state } = await openPaired(track(await database.openStore()))
		const ids = Array.from({ length: 2500 }, (_, i) => `${i}_1.0`)
		await Promise.all(ids.map((id, i) => state.keys.set({ 'identity-key': { [id]: key(i % 256) } })))
		const found = await state.keys.get('identity-key', ids)
		expect(ids.every((id, i) => found[id]?.[1] === i % 256)).toBe(true)
		await state.keys.set({ 'identity-key': Object.fromEntries(ids.map(id => [id, null])) })
		expect(await state.keys.get('identity-key', ids)).toEqual({})
	})

	it('that are read at the same time come with one statement for each type in Postgres, and in order with saves', async () => {
		const statements: string[] = []
		const store = track(
			await database.openWithHook((sql, when) => {
				if (when === 'before') statements.push(sql)
			})
		)
		const { state } = await openPaired(store)
		const ids = Array.from({ length: 50 }, (_, i) => `${i}_1.0`)
		await state.keys.set({ 'identity-key': Object.fromEntries(ids.map((id, i) => [id, key(i)])) })
		await state.keys.set({ 'device-list': { '1': ['0'] } })
		statements.length = 0
		const [lists, again, missing, ...identities] = await Promise.all([
			state.keys.get('device-list', ['1']),
			state.keys.get('device-list', ['1']),
			state.keys.get('session', ['1_1.0']),
			...ids.map(id => state.keys.get('identity-key', [id]))
		])
		if (database.dialect === 'postgres') expect(statements).toHaveLength(4)
		expect(lists).toEqual({ '1': ['0'] })
		expect(again).toEqual(lists)
		// a caller may change what it got
		expect(again['1']).not.toBe(lists['1'])
		expect(missing).toEqual({})
		expect(identities.map((found, i) => found[ids[i]!]?.[1])).toEqual(ids.map((_, i) => i))

		const list = async () => (await state.keys.get('device-list', ['1']))['1']
		const [before, , between, , after] = await Promise.all([
			list(),
			state.keys.set({ 'device-list': { '1': ['1'] } }),
			list(),
			state.keys.set({ 'device-list': { '1': ['2'] } }),
			list()
		])
		expect([before, between, after]).toEqual([['0'], ['1'], ['2']])
	})

	it('that are read at the same time do not fail with one that cannot be read', async () => {
		let isFailing = false
		const store = track(
			await database.openWithHook((sql, when) => {
				if (!isFailing || when !== 'before' || !sql.includes('whatsmeow_identity_keys')) return
				isFailing = false
				throw refusal(database.dialect)
			})
		)
		const { state } = await openPaired(store)
		await state.keys.set({ 'identity-key': { '1_1.0': key(1), '2_1.0': key(2) }, 'device-list': { '1': ['0'] } })
		isFailing = true
		const results = await Promise.allSettled([
			state.keys.get('identity-key', ['1_1.0']),
			state.keys.get('identity-key', ['2_1.0']),
			state.keys.get('device-list', ['1'])
		])
		// Postgres reads the first two with one statement, and then each on its own
		const first = database.dialect === 'postgres' ? 'fulfilled' : 'rejected'
		expect(results.map(({ status }) => status)).toEqual([first, 'fulfilled', 'fulfilled'])
		expect(results[2]).toMatchObject({ value: { '1': ['0'] } })
		isFailing = true
		await expect(state.keys.get('identity-key', ['1_1.0'])).rejects.toThrow('refused')
	})

	it('that are read at the same time are asked for only once while the database is away', async () => {
		let attempts = 0
		let isAway = false
		const store = track(
			await database.openWithHook((_, when) => {
				if (!isAway || when !== 'before') return
				attempts++
				throw new Error('Connection terminated unexpectedly')
			})
		)
		const { state } = await openPaired(store)
		isAway = true
		const ids = Array.from({ length: 20 }, (_, i) => `${i}_1.0`)
		const results = await Promise.allSettled(ids.map(id => state.keys.get('identity-key', [id])))
		isAway = false
		expect(new Set(statusOf(results))).toEqual(new Set(['rejected']))
		// SQLite answers at once, so nothing is joined there.
		expect(attempts).toBe(database.dialect === 'postgres' ? 1 : 20)
	})

	it('of a contact with two JIDs are deleted under both, unless one is saved later', async () => {
		const { state } = await openPaired(track(await database.openStore()))
		const [lid, pn] = ['9222@lid', '222@s.whatsapp.net']
		const token = { token: Buffer.from([7]), timestamp: '5' }
		const has = async () => Object.keys(await state.keys.get('tctoken', [lid, pn])).sort()
		await state.keys.set({ 'lid-mapping': { '222': '9222', '9222_reverse': '222' } })
		await Promise.all([state.keys.set({ tctoken: { [pn]: token } }), state.keys.set({ tctoken: { [lid]: null } })])
		expect(await has()).toEqual([])
		await Promise.all([state.keys.set({ tctoken: { [lid]: null } }), state.keys.set({ tctoken: { [pn]: token } })])
		expect(await has()).toEqual([pn, lid])
		await state.keys.set({ tctoken: { [lid]: null, [pn]: token } })
		expect(await has()).toEqual([pn, lid])
		// the pair of the account itself is not in the table of LIDs
		const [ownLid, ownPn] = ['9444@lid', '444@s.whatsapp.net']
		await state.keys.set({ tctoken: { [ownPn]: token } })
		expect(await state.keys.get('tctoken', [ownLid])).toEqual({ [ownLid]: token })
		await state.keys.set({ tctoken: { [ownLid]: null } })
		expect(await state.keys.get('tctoken', [ownPn, ownLid])).toEqual({})
	})

	it('do not bring back a deleted privacy token from the other JID when a save of the same ID joins the group', async () => {
		const { state } = await openPaired(track(await database.openStore()))
		const [lid, pn] = ['9222@lid', '222@s.whatsapp.net']
		const oldToken = { token: Buffer.from([1]), timestamp: '10' }
		const newToken = { token: Buffer.from([2]), timestamp: '5' }
		await state.keys.set({ 'lid-mapping': { '222': '9222', '9222_reverse': '222' } })
		await state.keys.set({ tctoken: { [pn]: oldToken } })
		await Promise.all([state.keys.set({ tctoken: { [lid]: null } }), state.keys.set({ tctoken: { [lid]: newToken } })])
		expect(await state.keys.get('tctoken', [lid, pn])).toEqual({ [lid]: newToken, [pn]: newToken })
	})

	it('lose only the second session of a contact whose identity changed', async () => {
		const { state } = await openPaired(track(await database.openStore()))
		const ids = ['1_1.0', '2_1.0', '3_1.0', '4_1.0']
		await state.keys.set({ 'identity-key': Object.fromEntries(ids.map((id, i) => [id, key(i)])) })
		for (const id of ids) {
			await database.query('INSERT INTO whatsmeow_sessions (our_jid, their_id, session) VALUES ($1, $2, $3)', [
				'444:5@s.whatsapp.net',
				`${id.replace('.', ':')}_pq`,
				key(9)
			])
		}

		// the second one gets the key that the first one has
		await state.keys.set({ 'identity-key': { '1_1.0': key(0), '2_1.0': key(0), '3_1.0': null } })
		expect(await database.query('SELECT their_id FROM whatsmeow_sessions ORDER BY their_id')).toEqual([
			{ their_id: '1_1:0_pq' },
			{ their_id: '4_1:0_pq' }
		])
	})

	it('are all saved or none if another process takes the account over at any statement', async () => {
		const other = track(await database.openStore())
		let takeAt = Infinity
		let count = 0
		let taking: ReturnType<AuthStore['account']> | undefined
		const store = track(
			await database.openWithHook(async (_, when) => {
				if (when !== 'before' || ++count !== takeAt) return
				taking = other.account('alice')
				// it is either done by then, or waits for a lock
				await Promise.race([taking, delay(100)])
			})
		)
		let saves = 0
		for (let byte = 1; ; byte++) {
			const { state } = byte === 1 ? await openPaired(store) : await store.account('alice')
			const before = await saved()
			count = 0
			takeAt = byte
			taking = undefined
			const results = await saveTogether(state.keys, byte)
			takeAt = Infinity
			const isTaken = !!taking
			await taking
			if (results.every(({ status }) => status === 'fulfilled')) {
				saves++
				expect(await saved()).toEqual([byte, byte, byte])
			} else {
				for (const result of results) expect(result).toMatchObject({ status: 'rejected', reason: REPLACED })
				expect(await saved()).toEqual(before)
			}

			if (!isTaken) break
		}

		expect(saves).toBeGreaterThan(0)
	})

	it('are not lost by two processes that take the account from each other, also if one is killed', async () => {
		await openPaired(track(await database.openStore()))
		const script = join(dirname(fileURLToPath(import.meta.url)), '../../TestUtils/counter.ts')
		const loader = process.versions.bun === undefined ? ['--import', 'tsx'] : []
		const printed: number[] = []
		const start = () => {
			const child = spawn(process.execPath, [...loader, script, database.dialect, database.address, 'alice'], {
				stdio: ['ignore', 'pipe', 'inherit'],
				env: { ...process.env, NODE_OPTIONS: '' }
			})
			let count = 0
			let onCount: (() => void) | undefined
			createInterface({ input: child.stdout }).on('line', line => {
				printed.push(Number(line))
				if (++count >= 30) onCount?.()
			})
			const exited = new Promise(resolve => child.once('close', resolve))
			return {
				counted: new Promise<void>((resolve, reject) => {
					onCount = resolve
					void exited.then(() => reject(new Error('the process stopped by itself')))
				}),
				kill: async () => {
					child.kill('SIGKILL')
					await exited
				}
			}
		}

		let running = [start(), start()]
		let kills = 0
		try {
			for (let round = 0; round < 3; round++) {
				await Promise.all(running.map(({ counted }) => counted))
				await running.shift()!.kill()
				kills++
				// in one statement, as the other process goes on
				const [row] = await database.query<{ identity: Uint8Array; value: string }>(
					"SELECT identity, value FROM whatsmeow_identity_keys, baileys_sql_keys WHERE id = 'counter'"
				)
				expect(Buffer.from(row!.identity).readUInt32BE()).toBe(Number(JSON.parse(row!.value)[0]))
				if (round < 2) running.push(start())
			}
		} finally {
			for (const { kill } of running) await kill()
			kills += running.length
			running = []
		}

		// a number twice would mean that one process saved over what the other one had saved
		expect(new Set(printed).size).toBe(printed.length)
		const [last] = await database.query<{ value: string }>("SELECT value FROM baileys_sql_keys WHERE id = 'counter'")
		const total = Number(JSON.parse(last!.value)[0])
		expect(total).toBeGreaterThanOrEqual(printed.length)
		expect(total).toBeLessThanOrEqual(printed.length + kills)
	}, 60_000)
})

const postgres = DATABASES.find(([name]) => name === 'Postgres')

if (postgres) {
	describe('saves whose connection to Postgres is lost', () => {
		type Query = [text: string, values?: unknown[]]

		/** Opens the store on a pool whose statements can be held back. */
		const openWith = async (onQuery: (query: Query) => void | Promise<void>) => {
			const { Pool } = (await import('pg')).default
			const pool = new Pool({ connectionString: database.address })
			pool.on('error', () => {})
			const store = track(
				await openPostgresAuthStore({
					pool: {
						connect: async () => {
							const client = await pool.connect()
							return {
								query: async (...query) => {
									await onQuery(query)
									return client.query(...query)
								},
								release: error => client.release(error),
								on: (event, listener) => client.on(event, listener),
								removeListener: (event, listener) => client.removeListener(event, listener)
							}
						}
					},
					logger: {
						level: 'silent',
						child: jest.fn(),
						trace() {},
						debug() {},
						info() {},
						warn() {},
						error() {}
					} as never
				})
			)
			pools.push(pool)
			return { store, pool }
		}

		/** A connection next to the store. */
		const connect = async () => {
			const { Client } = (await import('pg')).default
			const client = new Client({ connectionString: database.address })
			await client.connect()
			pools.push(client)
			return client
		}

		/** Opens the store with less patience than an app has. */
		const openImpatient = async (pool: PostgresPool, limitMs: number) =>
			track(await makeAuthStore(openPostgresDatabase(pool, silent, limitMs), silent))

		const makePool = async (options: PoolConfig = {}) => {
			const { Pool } = (await import('pg')).default
			const pool = new Pool({ connectionString: database.address, ...options })
			pool.on('error', () => {})
			pools.push(pool)
			return pool
		}

		const pools: { end(): Promise<void> }[] = []
		beforeEach(async () => {
			database = await postgres[1]()
		})
		afterEach(async () => {
			// the last one first, as it can hold a lock that the store waits for
			for (const client of pools.splice(1).reverse()) await client.end()
			await Promise.allSettled(stores.map(store => store.close()))
			stores = []
			await pools.pop()?.end()
			await database.drop()
		})

		it.each([1, 3])('cannot be stored over later ones when the statement of %i saves arrives late', async count => {
			let late: Query | undefined
			let isLosing = false
			const { store, pool } = await openWith(query => {
				if (!isLosing) return
				isLosing = false
				late = query
				throw new Error('Connection terminated unexpectedly')
			})
			const { state } = await openPaired(store)
			const save = async (byte: number) => {
				const lists = Array.from({ length: count }, (_, i) => ({ [`${i}`]: [String(byte)] }))
				return Promise.allSettled(lists.map(list => state.keys.set({ 'device-list': list })))
			}

			isLosing = true
			for (const { status } of await save(1)) expect(status).toBe('rejected')
			for (const { status } of await save(2)) expect(status).toBe('fulfilled')
			const before = await dump(database)
			await pool.query(...late!)
			expect(await dump(database)).toEqual(before)
			// and the account can still be used, also by a new handle
			for (const { status } of await save(3)) expect(status).toBe('fulfilled')
			expect(await (await store.account('alice')).state.keys.get('device-list', ['0'])).toEqual({ '0': ['3'] })
		})

		it('are all refused, or all there, and the next ones work', async () => {
			const { store } = await openWith(() => {})
			const { state } = await openPaired(store)
			const blocker = await connect()
			await blocker.query('BEGIN')
			await blocker.query('SELECT 1 FROM baileys_sql_accounts FOR UPDATE')
			const saving = saveTogether(state.keys, 1)
			await delay(100)
			const cut = await blocker.query(
				"SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'"
			)
			expect(cut.rows).toHaveLength(1)
			expect(statusOf(await saving)).toEqual(['rejected', 'rejected', 'rejected'])
			await blocker.query('COMMIT')
			expect(await saved()).toEqual([undefined])
			expect(statusOf(await saveTogether(state.keys, 2))).toEqual(ALL_SAVED)
			expect(await saved()).toEqual([2, 2, 2])
		})

		it('are one statement for new LIDs, and still replace what another account saved', async () => {
			let count = 0
			const { store, pool } = await openWith(() => void count++)
			const { state } = await openPaired(store)
			const pairs = { '222': '9222', '9222_reverse': '222', '333': '9333', '9333_reverse': '333' }
			count = 0
			await state.keys.set({ 'lid-mapping': pairs })
			expect(count).toBe(1)
			await pool.query("UPDATE whatsmeow_lid_map SET lid = '9000' WHERE pn = '222'")
			await state.keys.set({ 'lid-mapping': { ...pairs, '444': '9444', '9444_reverse': '444' } })
			expect((await pool.query('SELECT lid, pn FROM whatsmeow_lid_map ORDER BY lid')).rows).toEqual([
				{ lid: '9222', pn: '222' },
				{ lid: '9333', pn: '333' },
				{ lid: '9444', pn: '444' }
			])
			await pool.query("UPDATE baileys_sql_accounts SET owner = 'another process'")
			const late = state.keys.set({ 'lid-mapping': { '555': '9555', '9555_reverse': '555' } })
			await expect(late).rejects.toMatchObject(REPLACED)
			expect((await pool.query("SELECT 1 FROM whatsmeow_lid_map WHERE pn = '555'")).rows).toEqual([])
		})

		it.each([
			['alone', 'is cut'],
			['alone', 'gets no answer'],
			['together with others', 'is cut'],
			['together with others', 'gets no answer']
		])(
			'are deleted by the next save, also when they were saved %s, their COMMIT %s and arrives after it began',
			async (how, loss) => {
				const losing = makeLosingPool(await makePool())
				losing.isSilent = loss === 'gets no answer'
				// the next save waits for the COMMIT for much less than that, also on a busy machine
				const store = await openImpatient(losing.pool, 1500)
				const { state } = await openPaired(store)
				// a pre-key makes it a transaction, and so do too many rows for a statement
				const others = Object.fromEntries(Array.from({ length: 1001 }, (_, i) => [`${i}_1.0`, key(1)]))
				const first =
					how === 'alone'
						? [{ session: { '9222_1.7': record }, 'pre-key': { '5': { private: key(1), public: key(1) } } }]
						: [{ session: { '9222_1.7': record } }, { 'identity-key': others }]
				losing.commitAfterMs = losing.isSilent ? 1700 : 300
				const saves = await Promise.allSettled(first.map(data => state.keys.set(data)))
				expect(new Set(statusOf(saves))).toEqual(new Set(['rejected']))
				expect(losing.commitAfterMs).toBeUndefined()
				await state.keys.set({ session: { '9222_1.7': null } })
				expect(await state.keys.get('session', ['9222_1.7'])).toEqual({})
				// both were saved, and the account goes on
				expect(await database.query('SELECT their_id FROM whatsmeow_sessions')).toEqual([])
				await state.keys.set({ 'device-list': { '1': ['0'] } })
				expect(await (await store.account('alice')).state.keys.get('device-list', ['1'])).toEqual({ '1': ['0'] })
			}
		)

		it('do not cost the account when several in a row were saved without an answer', async () => {
			const losing = makeLosingPool(await makePool())
			const store = track(await openPostgresAuthStore({ pool: losing.pool, logger: silent }))
			const { state } = await openPaired(store)
			// a pre-key makes it a transaction, which nothing tries again
			const save = (id: string) => state.keys.set({ 'pre-key': { [id]: { private: key(1), public: key(1) } } })
			for (const id of ['5', '6', '7']) {
				losing.commitAfterMs = 0
				await expect(save(id)).rejects.toThrow('terminated')
			}

			await save('8')
			expect(Object.keys(await state.keys.get('pre-key', ['5', '6', '7', '8']))).toEqual(['5', '6', '7', '8'])
		})

		it('leave the account to whoever opens it here before the COMMIT arrives', async () => {
			const losing = makeLosingPool(await makePool())
			const store = track(await openPostgresAuthStore({ pool: losing.pool, logger: silent }))
			const first = await openPaired(store)
			let step = 0
			const lose = async () => {
				// change a device column so saveCreds runs inside a transaction with a COMMIT to lose
				first.state.creds.me!.name = `step-${++step}`
				losing.commitAfterMs = 200
				await expect(first.saveCreds()).resolves.toBeUndefined()
				expect(losing.commitAfterMs).toBeUndefined()
			}

			await lose()
			// the next one has a token waiting already
			await lose()
			first.state.creds.accountSyncCounter = 7
			losing.commitAfterMs = 200
			const change = { 'pre-key': { '5': { private: key(1), public: key(1) } } }
			await expect(first.state.keys.set(change)).rejects.toThrow('terminated')
			const second = await store.account('alice')
			// the credentials in use, not those of the database
			expect(second.state.creds).toBe(first.state.creds)
			await expect(first.state.keys.set(change)).rejects.toMatchObject(REPLACED)
			await second.state.keys.set({ 'device-list': { '1': ['0'] } })
			await second.close()
			const [row] = await database.query<{ owner: string }>('SELECT owner FROM baileys_sql_accounts')
			expect(row).toEqual({ owner: '' })
		})

		it('are deleted by the next save, also when their statement was given up and is done after it began', async () => {
			const store = await openImpatient(await makePool(), 300)
			const { state } = await openPaired(store)
			for (const statement of [
				'CREATE TABLE seen (id TEXT)',
				"CREATE FUNCTION see() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN INSERT INTO seen VALUES (new.their_id); RETURN new; END'",
				'CREATE TRIGGER see AFTER INSERT ON whatsmeow_sessions FOR EACH ROW EXECUTE FUNCTION see()'
			]) {
				await database.query(statement)
			}

			const blocker = await connect()
			await blocker.query('BEGIN')
			await blocker.query('SELECT 1 FROM baileys_sql_accounts FOR UPDATE')
			await expect(state.keys.set({ session: { '9222_1.7': record } })).rejects.toThrow('no answer within 0.3 seconds')
			const deleting = state.keys.set({ session: { '9222_1.7': null } })
			await delay(50)
			await blocker.query('COMMIT')
			await deleting
			// the server went on with it, and did it first
			expect(await database.query('SELECT id FROM seen')).toEqual([{ id: '9222_1:7' }])
			expect(await database.query('SELECT their_id FROM whatsmeow_sessions')).toEqual([])
		})

		it('fail when a connection goes silent, and the next ones and `close()` work', async () => {
			const links: { isSilent: boolean }[] = []
			const { port, hostname } = new URL(database.address)
			const proxy = createServer(socket => {
				const server = connectSocket(Number(port) || 5432, hostname.replace(/^\[|\]$/g, ''))
				const link = { isSilent: false }
				links.push(link)
				socket.on('data', data => link.isSilent || server.write(data))
				server.on('data', data => link.isSilent || socket.write(data))
				for (const [one, other] of [
					[socket, server],
					[server, socket]
				] as const) {
					one.on('error', () => {})
					one.on('close', () => other.destroy())
				}
			})
			await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve))
			try {
				const url = new URL(database.address)
				url.host = `127.0.0.1:${(proxy.address() as AddressInfo).port}`
				const store = await openImpatient(await makePool({ connectionString: url.href }), 500)
				const { state, saveCreds, close } = await openPaired(store)
				for (const save of [() => state.keys.set({ 'device-list': { '1': ['0'] } }), saveCreds]) {
					for (const link of links) link.isSilent = true
					if (save === saveCreds) await save()
					else await expect(save()).rejects.toThrow('no answer within')
					await save()
				}

				// what may take longer still finds out soon that the connection it got is dead
				for (const link of links) link.isSilent = true
				await expect(store.account('alice')).rejects.toThrow('no answer within 0.5 seconds')
				await close()
				await store.close()
			} finally {
				proxy.close()
			}
		})

		it('that got no connection in time leave none behind', async () => {
			const pool = await makePool({ max: 1 })
			const store = await openImpatient(pool, 200)
			const { state } = await openPaired(store)
			const taken = await pool.connect()
			await expect(state.keys.set({ 'device-list': { '1': ['0'] } })).rejects.toThrow('no answer within')
			taken.release()
			await state.keys.set({ 'device-list': { '1': ['1'] } })
			expect([pool.totalCount, pool.idleCount, pool.waitingCount]).toEqual([1, 1, 0])
		})

		it('wait for their turn while others use all connections and get their answers', async () => {
			const postgres = openPostgresDatabase(await makePool({ max: 1 }), silent, 200)
			const busy = postgres.transaction(async sql => {
				for (let i = 0; i < 6; i++) await sql.all('SELECT pg_sleep(0.1)')
			})
			await expect(postgres.autocommit(sql => sql.all('SELECT 1 AS found'))).resolves.toEqual([{ found: 1 }])
			await busy
			await postgres.close()
		})

		it('fail in time while another process works on the tables, but opening and closing wait for it', async () => {
			const limitMs = 100
			const blocker = await connect()
			/** Whether something is still waiting after several times the limit. It must end once the other process has. */
			const waitsFor = async (work: Promise<unknown>, end: string) => {
				let isDone = false
				const done = work.finally(() => (isDone = true))
				await Promise.race([done.catch(() => {}), delay(limitMs * 5)])
				expect(isDone).toBe(false)
				await blocker.query(end)
				await done
			}

			// the lock that a process has while it makes the tables
			await blocker.query('SELECT pg_advisory_lock(7221506815)')
			const opening = openImpatient(await makePool(), limitMs)
			await waitsFor(opening, 'SELECT pg_advisory_unlock(7221506815)')
			const store = await opening
			const { state, close } = await openPaired(store)
			await state.keys.set({ 'sender-key-memory': { [GROUP]: { '9222:7@lid': true } } })

			const lock = async () => {
				await blocker.query('BEGIN')
				await blocker.query('LOCK TABLE baileys_sql_accounts, baileys_sql_keys')
			}

			await lock()
			await expect(state.keys.set({ 'device-list': { '1': ['1'] } })).rejects.toThrow('no answer within')
			await waitsFor(close(), 'COMMIT')
			// the lost save could have been that a member left
			expect(await database.query("SELECT id FROM baileys_sql_keys WHERE type = 'sender-key-memory'")).toEqual([])
			await lock()
			await waitsFor(store.account('alice'), 'COMMIT')
			await lock()
			await waitsFor(store.deleteAccount('alice'), 'COMMIT')
		})

		it('of credentials that failed before are done by `close()`, which waits for another process then', async () => {
			const store = await openImpatient(await makePool(), 100)
			const { state, saveCreds, close } = await openPaired(store)
			await database.query(
				"CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RAISE EXCEPTION ''refused''; END'"
			)
			await database.query(
				'CREATE TRIGGER refuse BEFORE UPDATE ON baileys_sql_accounts FOR EACH ROW EXECUTE FUNCTION refuse()'
			)
			state.creds.accountSyncCounter = 7
			await expect(saveCreds()).rejects.toThrow('Postgres refused a statement')
			await database.query('DROP TRIGGER refuse ON baileys_sql_accounts')
			const blocker = await connect()
			await blocker.query('BEGIN')
			await blocker.query('LOCK TABLE baileys_sql_accounts')
			const closing = close()
			await Promise.race([closing.catch(() => {}), delay(500)])
			await blocker.query('COMMIT')
			await closing
			expect((await store.account('alice')).state.creds.accountSyncCounter).toBe(7)
		})

		it('of new LIDs cannot change anything when their statement arrives after a later save', async () => {
			let late: Query | undefined
			let isLosing = false
			const { store, pool } = await openWith(query => {
				if (!isLosing) return
				isLosing = false
				late = query
				throw new Error('Connection terminated unexpectedly')
			})
			const { state } = await openPaired(store)
			isLosing = true
			await expect(state.keys.set({ 'lid-mapping': { '222': '9222', '9222_reverse': '222' } })).rejects.toThrow()
			await state.keys.set({ 'device-list': { '222': ['0'] } })
			const before = await dump(database)
			await pool.query(...late!)
			expect(await dump(database)).toEqual(before)
		})

		it('are refused if the account is taken over while their statement waits', async () => {
			const { store } = await openWith(() => {})
			const { state } = await openPaired(store)
			// what is to be deleted
			await state.keys.set({ session: { '9333_1.8': record } })
			const other = await connect()
			await other.query('BEGIN')
			await other.query("UPDATE baileys_sql_accounts SET owner = 'another process'")
			const saving = saveTogether(state.keys, 1)
			await delay(100)
			await other.query('COMMIT')
			for (const result of await saving) expect(result).toMatchObject({ status: 'rejected', reason: REPLACED })
			expect(await saved()).toEqual([undefined])
			expect(await database.query('SELECT their_id FROM whatsmeow_sessions')).toEqual([{ their_id: '9333_1:8' }])
		})

		it('caps concurrent pool connections for overlapping reads of the same key', async () => {
			const { Pool } = (await import('pg')).default
			const pool = new Pool({ connectionString: database.address, max: 5, connectionTimeoutMillis: 300 })
			pool.on('error', () => {})
			pools.push(pool)
			let current = 0
			let peak = 0
			const store = track(
				await openPostgresAuthStore({
					pool: {
						connect: async () => {
							current++
							peak = Math.max(peak, current)
							const client = await pool.connect()
							return {
								query: async (...query) => {
									await delay(5)
									return client.query(...query)
								},
								release: error => {
									current--
									client.release(error)
								}
							}
						}
					},
					logger: silent
				})
			)
			const alice = await openPaired(store, 'alice', '444:5@s.whatsapp.net', '9444:5@lid')
			const bob = await openPaired(store, 'bob', '555:5@s.whatsapp.net', '9555:5@lid')
			await alice.state.keys.set({ 'sender-key-memory': { [GROUP]: { '1:1@lid': true } } })
			peak = 0
			const reads = Array.from({ length: 40 }, () => alice.state.keys.get('sender-key-memory', [GROUP]))
			const otherSave = delay(15).then(() => bob.state.keys.set({ 'device-list': { q: ['1'] } }))
			const results = await Promise.allSettled([...reads, otherSave])
			expect(peak).toBeLessThanOrEqual(3)
			expect(results.every(({ status }) => status === 'fulfilled')).toBe(true)
		})
	})
}

describe.each(ALL_DATABASES)('isolation of driver and decode errors in %s', (_, makeDatabase) => {
	beforeEach(async () => {
		database = await makeDatabase()
	})
	afterEach(async () => {
		await Promise.allSettled(stores.map(store => store.close()))
		stores = []
		await database.drop()
	})

	it('isolates an unbindable value from healthy saves of the same and other accounts', async () => {
		const store = track(await database.openStore())
		const alice = await openPaired(store, 'alice', '444:5@s.whatsapp.net', '9444:5@lid')
		const bob = await openPaired(store, 'bob', '555:5@s.whatsapp.net', '9555:5@lid')
		const bad = {
			'message-secret': { '1@s.whatsapp.net_2@s.whatsapp.net_ABC': { secret: undefined as never, timestampS: 1 } }
		}
		const results = await Promise.allSettled([
			alice.state.keys.set(bad),
			alice.state.keys.set({ session: { '2_1.0': record } }),
			alice.state.keys.set({ 'device-list': { y: ['1'] } }),
			bob.state.keys.set({ session: { '3_1.0': record } }),
			bob.state.keys.set({ 'device-list': { z: ['1'] } })
		])
		expect(statusOf(results)).toEqual(['rejected', 'fulfilled', 'fulfilled', 'fulfilled', 'fulfilled'])
		expect(await alice.state.keys.get('device-list', ['y'])).toEqual({ y: ['1'] })
		expect(await bob.state.keys.get('device-list', ['z'])).toEqual({ z: ['1'] })
	})

	it('isolates a corrupt stored row from healthy concurrent reads of the same type', async () => {
		const store = track(await database.openStore())
		const alice = await openPaired(store)
		await alice.state.keys.set({ 'device-list': { good: ['1'], bad: ['1'], other: ['2'] } })
		await database.query("UPDATE baileys_sql_keys SET value = '{oops' WHERE id = 'bad'")
		const results = await Promise.allSettled([
			alice.state.keys.get('device-list', ['good']),
			alice.state.keys.get('device-list', ['bad']),
			alice.state.keys.get('device-list', ['other'])
		])
		expect(statusOf(results)).toEqual(['fulfilled', 'rejected', 'fulfilled'])
		expect(results[0]).toMatchObject({ value: { good: ['1'] } })
		expect(results[2]).toMatchObject({ value: { other: ['2'] } })
	})
})
