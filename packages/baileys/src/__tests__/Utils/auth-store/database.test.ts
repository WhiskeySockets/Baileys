import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals'
import { mkdtempSync, rmSync } from 'fs'
import { type AddressInfo, createServer } from 'net'
import { tmpdir } from 'os'
import { join } from 'path'
import {
	openPostgresDatabase,
	openSqliteDatabase,
	type PostgresClient,
	type SqlValue
} from '../../../Utils/auth-store/database'
import { makeAuthStore } from '../../../Utils/auth-store/store'
import { initAuthCreds } from '../../../Utils/auth-utils'
import { Curve } from '../../../Utils/crypto'
import { delay } from '../../../Utils/generics'
import {
	openSqlite,
	type SqliteAuthStateDriver,
	type SqliteConnection,
	sqliteDriverLoaders
} from '../../../Utils/use-sqlite-auth-state'
import { silent } from '../../TestUtils/auth-database'
import { openInMemory, pair } from '../../TestUtils/signal-side'

const drivers: SqliteAuthStateDriver[] = []
for (const driver of ['node:sqlite', 'bun:sqlite', 'better-sqlite3'] as const) {
	// Bun can't load the native module
	if (driver === 'better-sqlite3' && process.versions.bun !== undefined) continue
	await sqliteDriverLoaders[driver]().then(
		() => drivers.push(driver),
		() => {}
	)
}

const [JID, LID] = ['444:5@s.whatsapp.net', '9444:5@lid']
const NORMAL = { synchronous: 1, fullfsync: 0 }
const FULL = { synchronous: 2, fullfsync: 1 }

describe.each(drivers)('a SQLite connection (%s)', driver => {
	let dir: string
	let db: SqliteConnection
	beforeEach(async () => {
		dir = mkdtempSync(join(tmpdir(), 'auth-store-'))
		db = await openSqlite(join(dir, 'store.db'), driver)
		db.exec('PRAGMA journal_mode = WAL')
		db.exec('PRAGMA foreign_keys = ON')
		db.exec('PRAGMA synchronous = NORMAL')
	})
	afterEach(() => rmSync(dir, { recursive: true }))

	const settings = () => ({
		...(db.prepare('PRAGMA synchronous').get() as object),
		...(db.prepare('PRAGMA fullfsync').get() as object)
	})

	/** The store on this connection, and the settings that each commit was made with. */
	const open = async (onExec: (sql: string) => void = () => {}) => {
		const commits: object[] = []
		const exec = (sql: string) => {
			if (sql === 'COMMIT') commits.push(settings())
			onExec(sql)
			db.exec(sql)
		}

		const store = await makeAuthStore(openSqliteDatabase({ ...db, exec }), silent)
		commits.length = 0
		return { store, commits }
	}

	it('has the disk write a new device before it counts as saved, and nothing else', async () => {
		const { store, commits } = await open()
		const [alice, bob] = [await store.account('alice'), await store.account('bob')]
		await alice.saveCreds()
		expect(commits).toEqual([NORMAL, NORMAL])
		expect(settings()).toEqual(NORMAL)
		commits.length = 0

		pair(alice.state.creds, JID, LID)
		await alice.saveCreds()
		await alice.saveCreds()
		await alice.state.keys.set({ 'pre-key': { '1': Curve.generateKeyPair() } })
		expect(commits).toEqual([FULL, NORMAL])
		expect(settings()).toEqual(NORMAL)
		commits.length = 0

		// here the first keys save the device
		pair(bob.state.creds, '555:5@s.whatsapp.net', '9555:5@lid')
		await bob.state.keys.set({ 'pre-key': { '1': Curve.generateKeyPair() } })
		await bob.saveCreds()
		expect(commits).toEqual([FULL])
		bob.state.creds.me!.name = 'Bob'
		await bob.saveCreds()
		expect(commits).toEqual([FULL, NORMAL])
		expect(settings()).toEqual(NORMAL)
		await store.close()
	})

	it('has the disk write a new device that is only saved when its account is opened again', async () => {
		let isBroken = false
		const { store, commits } = await open(sql => {
			if (isBroken && sql === 'COMMIT') throw new Error('disk I/O error')
		})
		const { state, saveCreds, close } = await store.account('alice')
		pair(state.creds, '444:5@s.whatsapp.net', '9444:5@lid')
		isBroken = true
		await expect(saveCreds()).rejects.toThrow('disk I/O error')
		await expect(close()).rejects.toThrow('disk I/O error')
		isBroken = false
		// of no interest any more
		state.creds.account = undefined
		commits.length = 0
		const { state: next } = await store.account('alice')
		expect(next.creds.me!.id).toBe('444:5@s.whatsapp.net')
		expect(commits).toEqual([FULL])
		await store.close()
	})

	it('has the disk write a new device whose credentials were incomplete when its account was closed', async () => {
		const { store, commits } = await open()
		const { state, saveCreds, close } = await store.account('alice')
		pair(state.creds, JID, LID)
		state.creds.account!.deviceSignature = null
		await expect(saveCreds()).rejects.toThrow('incomplete')
		await expect(close()).rejects.toThrow('incomplete')
		state.creds.account!.deviceSignature = Buffer.alloc(64)
		commits.length = 0
		const { state: next } = await store.account('alice')
		expect(next.creds.me!.id).toBe(JID)
		expect(commits).toEqual([FULL])
		await store.close()
	})

	it('has the disk write a copied account before it counts as saved', async () => {
		const { store, commits } = await open()
		const creds = pair(initAuthCreds(), JID, LID)
		await store.importAccount('alice', { creds, keys: { ...openInMemory().store, list: async function* () {} } })
		expect(commits).toEqual([FULL])
		expect(settings()).toEqual(NORMAL)
		await store.close()
	})

	it.each([
		['of an app', 3, 1],
		['by default', 1, 0]
	])('gets its settings %s back after a new device was refused', async (_, synchronous, fullfsync) => {
		const { store } = await open()
		db.exec(`PRAGMA synchronous = ${synchronous}`)
		db.exec(`PRAGMA fullfsync = ${fullfsync}`)
		const { state, saveCreds } = await store.account('alice')
		pair(state.creds, JID, LID)
		// a column refuses it
		state.creds.signedPreKey.keyId = 0x1000000
		// not `toThrow`, as the module of `better-sqlite3` can have its error class from another test file
		const error: unknown = await saveCreds().catch((error: unknown) => error)
		expect(error).toMatchObject({ message: expect.stringContaining('CHECK constraint failed') })
		expect(settings()).toEqual({ synchronous, fullfsync })
		// closing tries it once more
		const closing: unknown = await store.close().catch((error: unknown) => error)
		expect(closing).toMatchObject({ message: expect.stringContaining('CHECK constraint failed') })
	})

	it('says whether it refused a value or does not work', async () => {
		const sqlite = openSqliteDatabase(db)
		const errorOf = async (text: string, params: SqlValue[] = []) =>
			sqlite
				.autocommit(sql => sql.run(text, params))
				.then(
					() => undefined,
					(error: unknown) => error
				)
		db.exec('CREATE TABLE numbers (id INTEGER PRIMARY KEY, small INTEGER NOT NULL CHECK (small < 10))')
		expect(sqlite.isRefusal(await errorOf('INSERT INTO numbers VALUES (1, ?)', [11]))).toBe(true)
		expect(sqlite.isRefusal(await errorOf('INSERT INTO numbers VALUES (1, ?)', [null]))).toBe(true)
		expect(sqlite.isRefusal(await errorOf('INSERT INTO numbers VALUES (?, 1)', ['text']))).toBe(true)

		const other = await openSqlite(join(dir, 'store.db'), driver)
		other.exec('BEGIN IMMEDIATE')
		db.exec('PRAGMA busy_timeout = 0')
		const locked = await errorOf('INSERT INTO numbers VALUES (1, 1)')
		expect(locked).toBeDefined()
		expect(sqlite.isRefusal(locked)).toBe(false)
		other.close()
		await sqlite.close()
	})

	it('is closed when it cannot undo a failed change', async () => {
		let isBroken = false
		const { store } = await open(sql => {
			if (isBroken && (sql === 'COMMIT' || sql === 'ROLLBACK')) throw new Error('disk I/O error')
		})
		const { state, saveCreds } = await store.account('alice')
		await saveCreds()
		isBroken = true
		pair(state.creds, JID, LID)
		state.creds.accountSyncCounter = 7
		await expect(saveCreds()).rejects.toThrow('disk I/O error')
		isBroken = false
		state.creds.accountSyncCounter = 8
		await expect(saveCreds()).rejects.toThrow()

		db = await openSqlite(join(dir, 'store.db'), driver)
		const { store: again } = await open()
		expect((await again.account('alice')).state.creds.accountSyncCounter).toBe(initAuthCreds().accountSyncCounter)
		await again.close()
	})

	it.each(['the account', 'the store'])('that could not undo a change says so once when %s closes', async closing => {
		let isBroken = false
		const { store } = await open(sql => {
			if (isBroken && (sql === 'COMMIT' || sql === 'ROLLBACK')) throw new Error('disk I/O error')
		})
		const { state, saveCreds, close } = await store.account('alice')
		isBroken = true
		pair(state.creds, JID, LID)
		state.creds.accountSyncCounter = 7
		await expect(saveCreds()).rejects.toThrow('disk I/O error')
		isBroken = false
		await expect(store.account('alice')).rejects.toThrow('Open a new store')
		if (closing === 'the account') {
			await expect(close()).rejects.toThrow('Open a new store')
			await close()
		}

		const both = await Promise.allSettled([store.close(), close()])
		expect(both.map(({ status }) => status)).toEqual(['rejected', closing === 'the account' ? 'fulfilled' : 'rejected'])
		expect((both[0] as PromiseRejectedResult).reason).toMatchObject({
			message: expect.stringContaining('Open a new store'),
			cause: { message: 'disk I/O error' }
		})
		await store.close()
		await close()
		await expect(store.deleteAccount('alice')).rejects.toThrow('closed')
	})

	it('sees a column added after a cached SELECT *', async () => {
		const sqlite = openSqliteDatabase(db)
		db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)')
		db.exec("INSERT INTO items (id, name) VALUES (1, 'first')")
		const before = await sqlite.autocommit(sql => sql.all('SELECT * FROM items WHERE id = ?', [1]))
		expect(before).toEqual([{ id: 1, name: 'first' }])

		db.exec("ALTER TABLE items ADD COLUMN extra TEXT NOT NULL DEFAULT 'added'")
		const after = await sqlite.autocommit(sql => sql.all('SELECT * FROM items WHERE id = ?', [1]))
		expect(after).toEqual([{ id: 1, name: 'first', extra: 'added' }])
		await sqlite.close()
	})
})

it('survives a Postgres connection that is lost in the moment it opens', async () => {
	const message = (type: string, body: Buffer) => {
		const length = Buffer.alloc(4)
		length.writeUInt32BE(body.length + 4)
		return Buffer.concat([Buffer.from(type), length, body])
	}

	let connections = 0
	const server = createServer(socket => {
		connections++
		socket.on('error', () => {})
		// logged in, ready and shut down, all in one piece of data
		socket.once('data', () =>
			socket.end(
				Buffer.concat([
					message('R', Buffer.alloc(4)),
					message('Z', Buffer.from('I')),
					message('E', Buffer.from('SFATAL\0C57P01\0Mterminating connection\0\0'))
				])
			)
		)
	})
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
	const { Pool } = (await import('pg')).default
	const pool = new Pool({ host: '127.0.0.1', port: (server.address() as AddressInfo).port, user: 'test' })
	const listeners = pool.listenerCount('acquire')
	const postgres = openPostgresDatabase(pool, silent)
	try {
		for (const count of [1, 2]) {
			await expect(postgres.autocommit(sql => sql.all('SELECT 1'))).rejects.toThrow()
			expect(connections).toBe(count)
		}
	} finally {
		await postgres.close()
		await pool.end()
		await new Promise(resolve => server.close(resolve))
	}

	expect(pool.listenerCount('acquire')).toBe(listeners)
})

it('survives a Postgres connection that times out on connect and is lost on acquire', async () => {
	const { EventEmitter } = await import('events')
	const poolEmitter = new EventEmitter()
	let releasedWith: Error | undefined
	let resolveConnect!: (client: unknown) => void
	const pool = {
		connect: () => new Promise<never>(resolve => (resolveConnect = resolve as (client: unknown) => void)),
		on: poolEmitter.on.bind(poolEmitter),
		removeListener: poolEmitter.removeListener.bind(poolEmitter)
	}
	const postgres = openPostgresDatabase(pool, silent, 30)
	try {
		await expect(postgres.autocommit(sql => sql.all('SELECT 1'))).rejects.toThrow('no answer within 0.03 seconds')
		const client = Object.assign(new EventEmitter(), {
			query: async () => ({ rows: [] }),
			release: (error?: Error) => {
				releasedWith = error
			}
		})
		poolEmitter.emit('acquire', client)
		const fatal = Object.assign(new Error('terminating connection'), { severity: 'FATAL', code: '57P01' })
		client.emit('error', fatal)
		resolveConnect(client)
		await new Promise(resolve => setImmediate(resolve))
		expect(releasedWith).toBe(fatal)
	} finally {
		await postgres.close()
	}
})

describe('the limit for an answer from Postgres', () => {
	const LIMIT_MS = 300
	const NO_ANSWER = 'no answer within 0.3 seconds'

	/** A pool whose only connection answers as `answer` says. It notes what it was sent and how it was given back. */
	const openWith = (answer: (text: string) => Promise<unknown>) => {
		const sent: string[] = []
		const released: unknown[] = []
		const client: PostgresClient = {
			query: async text => {
				sent.push(text)
				await answer(text)
				return { rows: [] }
			},
			release: error => void released.push(error)
		}
		const postgres = openPostgresDatabase({ connect: async () => client }, silent, LIMIT_MS)
		return { postgres, sent, released }
	}

	/** An answer that comes, or fails, when the test says so. */
	const later = () => {
		let come!: () => void
		let fail!: (error: Error) => void
		const answer = new Promise<void>((resolve, reject) => {
			come = resolve
			fail = reject
		})
		return { answer, come, fail }
	}

	it('closes the connection and reports no transaction as saved, also if COMMIT is answered later', async () => {
		const { answer, come } = later()
		const { postgres, sent, released } = openWith(text => (text === 'COMMIT' ? answer : Promise.resolve()))
		const saving = postgres.transaction(sql => sql.run('SELECT 1'))
		await expect(saving).rejects.toThrow(NO_ANSWER)
		expect(released).toEqual([expect.objectContaining({ message: expect.stringContaining(NO_ANSWER) })])
		come()
		await delay(10)
		await expect(saving).rejects.toThrow(NO_ANSWER)
		expect(released).toHaveLength(1)
		expect(sent.at(-1)).toBe('COMMIT')
	})

	it('sends nothing more on a connection that was given up, when its answer comes late', async () => {
		const { answer, come } = later()
		const { postgres, sent, released } = openWith(text => (text === 'first' ? answer : Promise.resolve()))
		const work = postgres.transaction(async sql => {
			await sql.run('first')
			await sql.run('second')
		})
		await expect(work).rejects.toThrow(NO_ANSWER)
		come()
		await delay(10)
		expect(sent).toEqual([expect.stringContaining('BEGIN'), 'first'])
		expect(released).toHaveLength(1)
	})

	it('leaves no unhandled rejection when a connection that was given up fails later', async () => {
		const unhandled: unknown[] = []
		const note = (error: unknown) => void unhandled.push(error)
		process.on('unhandledRejection', note)
		try {
			const statement = later()
			const connection = later()
			const { postgres } = openWith(() => statement.answer)
			const connecting = openPostgresDatabase(
				{ connect: () => connection.answer.then(() => Promise.reject(new Error('never'))) },
				silent,
				LIMIT_MS
			)
			const calls = [postgres, connecting].map(database => database.autocommit(sql => sql.run('SELECT 1')))
			for (const { status } of await Promise.allSettled(calls)) expect(status).toBe('rejected')
			statement.fail(new Error('lost'))
			connection.fail(new Error('lost'))
			await delay(20)
			expect(unhandled).toEqual([])
		} finally {
			process.removeListener('unhandledRejection', note)
		}
	})

	it('starts anew with each answer, also when several statements wait on one connection', async () => {
		// a connection answers one after the other
		let last: Promise<unknown> = Promise.resolve()
		const { postgres, released } = openWith(() => (last = last.then(() => delay(LIMIT_MS * 0.5))))
		await postgres.autocommit(sql => Promise.all(['1', '2', '3', '4'].map(text => sql.run(text))))
		expect(released).toEqual([undefined])
	})

	it('does not go on after the first of several answers', async () => {
		const { answer } = later()
		const { postgres, released } = openWith(text => (text === 'silent' ? answer : Promise.resolve()))
		const work = postgres.autocommit(sql => Promise.all(['first', 'silent'].map(text => sql.run(text))))
		await expect(work).rejects.toThrow(NO_ANSWER)
		expect(released).toHaveLength(1)
	})

	it('does not count the time between two statements', async () => {
		const { postgres, released } = openWith(() => Promise.resolve())
		await postgres.transaction(async sql => {
			await sql.run('SELECT 1')
			await delay(LIMIT_MS * 2)
			await sql.run('SELECT 2')
		})
		expect(released).toEqual([undefined])
	})

	it('keeps the error of a statement when its ROLLBACK gets no answer', async () => {
		const { answer } = later()
		const refused = Object.assign(new Error('refused'), { code: '23514', severity: 'ERROR' })
		const { postgres, released } = openWith(text => {
			if (text === 'ROLLBACK') return answer
			return text === 'bad' ? Promise.reject(refused) : Promise.resolve()
		})
		await expect(postgres.transaction(sql => sql.run('bad'))).rejects.toMatchObject({ code: '23514' })
		expect(released).toEqual([expect.objectContaining({ message: expect.stringContaining(NO_ANSWER) })])
	})

	it('takes one timer for many statements, which keeps no process alive', async () => {
		const timers = jest.spyOn(globalThis, 'setTimeout')
		try {
			const { postgres } = openWith(() => Promise.resolve())
			for (let i = 0; i < 20; i++) {
				await postgres.transaction(async sql => {
					for (let j = 0; j < 10; j++) await sql.run('SELECT 1')
				})
			}

			const own = timers.mock.results.filter((_, i) => timers.mock.calls[i]![1] === LIMIT_MS)
			expect(own).toHaveLength(1)
			expect((own[0]!.value as NodeJS.Timeout).hasRef()).toBe(false)
		} finally {
			timers.mockRestore()
		}
	})

	it('ends the wait for a connection after a while, even if others go on for long', async () => {
		let connects = 0
		const waiting = later()
		const client = { query: async () => ({ rows: [] }), release: () => {} }
		const shared = openPostgresDatabase(
			{ connect: () => (connects++ ? waiting.answer.then(() => client) : Promise.resolve(client)) },
			silent,
			10
		)
		let isOver = false
		const busy = shared.autocommit(async sql => {
			while (!isOver) await sql.run('SELECT 1').then(() => delay(5))
		})
		const start = Date.now()
		await expect(shared.autocommit(sql => sql.run('SELECT 1'))).rejects.toThrow('no answer within')
		// 30 times the limit
		expect(Date.now() - start).toBeGreaterThanOrEqual(290)
		isOver = true
		await busy
	})
})

if (process.env.TEST_POSTGRES) {
	it.each([
		['off', 'on'],
		['local', 'local']
	])('Postgres with synchronous_commit %s has it %s for what must survive a power cut', async (normal, durable) => {
		const { Pool } = (await import('pg')).default
		const pool = new Pool({
			connectionString: process.env.TEST_POSTGRES,
			options: `-c synchronous_commit=${normal}`,
			max: 1
		})
		const postgres = openPostgresDatabase(pool, silent)
		const read = (isDurable: boolean) => postgres.transaction(sql => sql.all('SHOW synchronous_commit'), { isDurable })
		try {
			expect(await read(false)).toEqual([{ synchronous_commit: normal }])
			expect(await read(true)).toEqual([{ synchronous_commit: durable }])
			// the connection has its own setting back
			expect(await read(false)).toEqual([{ synchronous_commit: normal }])
		} finally {
			await postgres.close()
			await pool.end()
		}
	})
}
