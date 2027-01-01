import { afterEach, beforeEach, describe, expect, it } from '@jest/globals'
import { type ChildProcess, spawn } from 'child_process'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { DisconnectReason } from '../../../Types'
import { openSqliteDatabase } from '../../../Utils/auth-store/database'
import { makeAuthStore } from '../../../Utils/auth-store/store'
import { type AuthStore, openSqliteAuthStore } from '../../../Utils/open-auth-store'
import { runWithSqliteBusyRetry } from '../../../Utils/sqlite-errors'
import { openSqlite, type SqliteAuthStateDriver, type SqliteConnection } from '../../../Utils/use-sqlite-auth-state'
import { ALL_DATABASES, silent, type TestDatabase } from '../../TestUtils/auth-database'
import { pair } from '../../TestUtils/signal-side'

const LOCKED = { message: expect.stringMatching(/database is locked|SQLITE_BUSY/i) }
const REPLACED = { output: { statusCode: DisconnectReason.connectionReplaced } }
const DRIVERS = ALL_DATABASES.filter(([name]) => name !== 'Postgres')

const makeDriverError = (driver: string, name: 'SQLITE_BUSY' | 'SQLITE_BUSY_SNAPSHOT' | 'SQLITE_LOCKED') => {
	const codes = { SQLITE_BUSY: 5, SQLITE_BUSY_SNAPSHOT: 517, SQLITE_LOCKED: 6 }
	const err = new Error(`mock ${name}`) as Error & { code?: string; errcode?: number; errno?: number }
	if (driver === 'node:sqlite') {
		err.code = 'ERR_SQLITE_ERROR'
		err.errcode = codes[name]
	} else {
		err.code = name
		err.errno = codes[name]
	}

	return err
}

/** Ends a helper process and waits until it is gone, so that it holds no lock or open file any more. */
const stop = async (child: ChildProcess) => {
	if (child.exitCode !== null || child.signalCode !== null) return
	const exited = new Promise(resolve => child.once('exit', resolve))
	child.kill()
	await exited
}

const spawnLocker = async (
	driver: string,
	dbPath: string,
	lockMs: number,
	mode: 'IMMEDIATE' | 'EXCLUSIVE' = 'IMMEDIATE',
	beforeCommitSql?: string
) => {
	const isBun = process.versions.bun !== undefined
	const openCode = isBun
		? `const { Database } = require('bun:sqlite'); const db = new Database(process.argv[1]);`
		: driver === 'better-sqlite3'
			? `const Database = require('better-sqlite3'); const db = new Database(process.argv[1]);`
			: `const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(process.argv[1]);`
	const script =
		openCode +
		`db.exec('BEGIN ${mode}');` +
		(beforeCommitSql ? `db.exec(${JSON.stringify(beforeCommitSql)});` : '') +
		`process.stdout.write('locked');` +
		`setTimeout(() => { db.exec('COMMIT'); db.close(); process.exit(0); }, ${lockMs});`
	const child = spawn(process.execPath, ['-e', script, dbPath], { stdio: ['ignore', 'pipe', 'inherit'] })
	await new Promise((resolve, reject) => {
		child.stdout.once('data', resolve)
		child.once('exit', code => reject(new Error(`lock helper exited early (${code})`)))
	})
	return child
}

const measureLoopStandstill = async <T>(work: () => Promise<T>): Promise<{ result: T; maxGapMs: number }> => {
	let last = performance.now()
	let maxGapMs = 0
	const tick = () => {
		const now = performance.now()
		maxGapMs = Math.max(maxGapMs, now - last)
		last = now
	}

	const iv = setInterval(tick, 5)
	try {
		const result = await work()
		tick()
		return { result, maxGapMs }
	} finally {
		clearInterval(iv)
	}
}

describe.each(DRIVERS)('non-blocking SQLite busy waits, with %s', (driver, make) => {
	let database: TestDatabase
	let connections: SqliteConnection[]
	let stores: AuthStore[]
	let tempDirs: string[]

	const connect = async (dbPath = database.address) => {
		const db = await openSqlite(dbPath, driver as SqliteAuthStateDriver)
		db.exec('PRAGMA busy_timeout = 0')
		db.exec('PRAGMA foreign_keys = ON')
		connections.push(db)
		return db
	}

	const openPaired = async (store: AuthStore, id: string, num: number) => {
		const account = await store.account(id)
		pair(account.state.creds, `${1000 + num}:5@s.whatsapp.net`, `${9000 + num}:5@lid`)
		await account.saveCreds()
		return account
	}

	beforeEach(async () => {
		connections = []
		stores = []
		tempDirs = []
		database = await make()
	})

	afterEach(async () => {
		for (const store of stores) await store.close().catch(() => {})
		for (const db of connections) {
			try {
				db.close()
			} catch {
				// already closed
			}
		}

		for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
		await database.drop()
	})

	it('fails at once on SQLITE_LOCKED without retrying', async () => {
		let attempts = 0
		expect(() =>
			runWithSqliteBusyRetry(
				() => {
					attempts++
					throw makeDriverError(driver, 'SQLITE_LOCKED')
				},
				{ maxWaitMs: 500 }
			)
		).toThrow(/SQLITE_LOCKED/)
		expect(attempts).toBe(1)

		const raw = await connect()
		let beginAttempts = 0
		const wrapped: SqliteConnection = {
			...raw,
			exec: sql => {
				if (sql === 'BEGIN IMMEDIATE') {
					beginAttempts++
					throw makeDriverError(driver, 'SQLITE_LOCKED')
				}

				raw.exec(sql)
			}
		}
		const sqlDb = openSqliteDatabase(wrapped, { busyWaitMs: 500 })
		await expect(sqlDb.transaction(async () => {})).rejects.toThrow(/SQLITE_LOCKED/)
		expect(beginAttempts).toBe(1)
	})

	it('restarts the whole transaction on SQLITE_BUSY_SNAPSHOT and never continues inside it', async () => {
		const raw = await connect()
		raw.exec('CREATE TABLE items (id TEXT PRIMARY KEY, val TEXT NOT NULL)')
		const events: string[] = []
		let injected = false

		const wrapped: SqliteConnection = {
			...raw,
			exec: sql => {
				events.push(sql)
				raw.exec(sql)
			},
			prepare: sql => {
				const stmt = raw.prepare(sql)
				return {
					get: (...p) => stmt.get(...p),
					iterate: (...p) => stmt.iterate(...p),
					...(stmt.all ? { all: (...p) => stmt.all!(...p) } : {}),
					run: (...p) => {
						if (!injected && p[0] === 'step2') {
							injected = true
							events.push('INJECT_SNAPSHOT')
							throw makeDriverError(driver, 'SQLITE_BUSY_SNAPSHOT')
						}

						return stmt.run(...p)
					}
				}
			}
		}

		const sqlDb = openSqliteDatabase(wrapped, { busyWaitMs: 500 })
		let bodyRuns = 0
		await sqlDb.transaction(async sql => {
			bodyRuns++
			await sql.run('INSERT INTO items (id, val) VALUES (?, ?)', [`step1-${bodyRuns}`, 'ok'])
			await sql.run('INSERT INTO items (id, val) VALUES (?, ?)', ['step2', `run-${bodyRuns}`])
		})

		expect(bodyRuns).toBe(2)
		expect(events.slice(0, 6)).toEqual([
			'BEGIN IMMEDIATE',
			'INJECT_SNAPSHOT',
			'ROLLBACK',
			'BEGIN',
			'ROLLBACK',
			'BEGIN IMMEDIATE'
		])
		// First run's partial insert must have been rolled back before restarting.
		const rows = [...raw.prepare('SELECT id, val FROM items ORDER BY id').iterate()] as { id: string; val: string }[]
		expect(rows).toEqual([
			{ id: 'step1-2', val: 'ok' },
			{ id: 'step2', val: 'run-2' }
		])
	})

	it('retries COMMIT while blocking another account from touching the connection until COMMIT finishes', async () => {
		const raw = await connect()
		raw.exec('PRAGMA journal_mode = WAL')
		let commitBusyLeft = 0
		const timeline: string[] = []
		let onFirstCommitBusy: (() => void) | undefined

		const wrapped: SqliteConnection = {
			...raw,
			exec: sql => {
				if (sql === 'COMMIT' && commitBusyLeft > 0) {
					commitBusyLeft--
					timeline.push('COMMIT_BUSY')
					const cb = onFirstCommitBusy
					onFirstCommitBusy = undefined
					cb?.()
					throw makeDriverError(driver, 'SQLITE_BUSY')
				}

				if (sql === 'BEGIN IMMEDIATE' || sql === 'COMMIT' || sql === 'ROLLBACK') timeline.push(sql)
				raw.exec(sql)
			},
			prepare: sql => {
				const stmt = raw.prepare(sql)
				const note = (params: unknown[]) => {
					if (sql.includes('baileys_sql_keys') && params.includes('acct-b-key')) timeline.push('B_STMT')
					if (sql.includes('baileys_sql_keys') && params.includes('acct-a-key')) timeline.push('A_STMT')
				}

				return {
					get: (...p) => {
						note(p)
						return stmt.get(...p)
					},
					run: (...p) => {
						note(p)
						return stmt.run(...p)
					},
					iterate: (...p) => {
						note(p)
						return stmt.iterate(...p)
					},
					...(stmt.all
						? {
								all: (...p) => {
									note(p)
									return stmt.all!(...p)
								}
							}
						: {})
				}
			}
		}

		const store = await makeAuthStore(openSqliteDatabase(wrapped, { busyWaitMs: 2_000 }), silent)
		stores.push(store)
		const a = await openPaired(store, 'alice', 1)
		const b = await openPaired(store, 'bob', 2)

		timeline.length = 0
		commitBusyLeft = 3
		let bPromise: Promise<void> | undefined
		onFirstCommitBusy = () => {
			bPromise = b.state.keys.set({ 'device-list': { 'acct-b-key': ['from-b'] } }) as Promise<void>
		}

		// Force a multi-row transaction so Account A enters BEGIN IMMEDIATE ... COMMIT.
		await a.state.keys.set({
			'device-list': { 'acct-a-key': ['from-a'], 'acct-a-key-2': ['from-a-2'] }
		})
		await bPromise!

		const commitIdx = timeline.indexOf('COMMIT')
		const bStmtIdx = timeline.indexOf('B_STMT')
		expect(timeline.filter(e => e === 'COMMIT_BUSY')).toHaveLength(3)
		expect(commitIdx).toBeGreaterThan(-1)
		expect(bStmtIdx).toBeGreaterThan(commitIdx)
		expect(await a.state.keys.get('device-list', ['acct-a-key'])).toEqual({ 'acct-a-key': ['from-a'] })
		expect(await b.state.keys.get('device-list', ['acct-b-key'])).toEqual({ 'acct-b-key': ['from-b'] })

		// When COMMIT keeps returning SQLITE_BUSY past busyWaitMs, it rolls back cleanly and the next account still works.
		const failDir = mkdtempSync(join(tmpdir(), 'baileys-nb-commit-fail-'))
		tempDirs.push(failDir)
		const raw2 = await connect(join(failDir, 'fail.db'))
		raw2.exec('PRAGMA journal_mode = WAL')
		let failCommit = false
		const wrapped2: SqliteConnection = {
			...raw2,
			exec: sql => {
				if (sql === 'COMMIT' && failCommit) throw makeDriverError(driver, 'SQLITE_BUSY')
				raw2.exec(sql)
			}
		}
		const store2 = await makeAuthStore(openSqliteDatabase(wrapped2, { busyWaitMs: 60 }), silent)
		stores.push(store2)
		const a2 = await openPaired(store2, 'alice', 1)
		const b2 = await openPaired(store2, 'bob', 2)
		failCommit = true
		await expect(a2.state.keys.set({ 'device-list': { lost: ['1'], lost2: ['2'] } })).rejects.toMatchObject(LOCKED)
		failCommit = false
		await b2.state.keys.set({ 'device-list': { ok: ['yes'] } })
		expect(await a2.state.keys.get('device-list', ['lost'])).toEqual({})
		expect(await b2.state.keys.get('device-list', ['ok'])).toEqual({ ok: ['yes'] })
	})

	it('backs off from 2 ms up to 50 ms so waiting does not spin', async () => {
		let attempts = 0
		const start = performance.now()
		await expect(
			runWithSqliteBusyRetry(
				() => {
					attempts++
					throw makeDriverError(driver, 'SQLITE_BUSY')
				},
				{ maxWaitMs: 300 }
			)
		).rejects.toThrow(/SQLITE_BUSY/)
		const elapsed = performance.now() - start
		expect(elapsed).toBeGreaterThanOrEqual(270)
		// 2 + 4 + 8 + 16 + 32 + 50*5 ≈ 312 ms -> around 7-16 attempts, far below 150 at fixed 2 ms.
		expect(attempts).toBeGreaterThanOrEqual(5)
		expect(attempts).toBeLessThanOrEqual(18)
	})

	it('keeps the event loop live while opening a locked file and writing to it', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'baileys-nb-open-'))
		tempDirs.push(dir)
		const dbPath = join(dir, 'locked.db')

		// Brand-new file locked by another process for 250 ms.
		const child = await spawnLocker(driver, dbPath, 250, 'IMMEDIATE')
		let store: AuthStore
		try {
			const { result, maxGapMs } = await measureLoopStandstill(() =>
				openSqliteAuthStore({ dbPath, driver: driver as SqliteAuthStateDriver, logger: silent })
			)
			store = result
			stores.push(store)
			expect(maxGapMs).toBeLessThan(120)
		} finally {
			await stop(child)
		}

		const alice = await openPaired(store, 'alice', 1)
		const child2 = await spawnLocker(driver, dbPath, 250, 'IMMEDIATE')
		try {
			const { maxGapMs } = await measureLoopStandstill(async () => {
				await alice.state.keys.set({ 'device-list': { k1: ['v1'] } })
			})
			expect(maxGapMs).toBeLessThan(120)
		} finally {
			await stop(child2)
		}

		expect(await alice.state.keys.get('device-list', ['k1'])).toEqual({ k1: ['v1'] })

		// Existing non-WAL file under EXCLUSIVE lock for 250 ms.
		const dir2 = mkdtempSync(join(tmpdir(), 'baileys-nb-open-excl-'))
		tempDirs.push(dir2)
		const dbPath2 = join(dir2, 'excl.db')
		const initStore = await openSqliteAuthStore({
			dbPath: dbPath2,
			driver: driver as SqliteAuthStateDriver,
			logger: silent
		})
		await initStore.close()
		const prep = await connect(dbPath2)
		prep.exec('PRAGMA journal_mode = DELETE')
		prep.close()

		const child3 = await spawnLocker(driver, dbPath2, 250, 'EXCLUSIVE')
		try {
			const { result: store2, maxGapMs } = await measureLoopStandstill(() =>
				openSqliteAuthStore({ dbPath: dbPath2, driver: driver as SqliteAuthStateDriver, logger: silent })
			)
			stores.push(store2)
			expect(maxGapMs).toBeLessThan(120)
		} finally {
			await stop(child3)
		}
	}, 15_000)

	it('handles close() called during a busy wait without losing the pending write', async () => {
		const store = await openSqliteAuthStore({
			dbPath: database.address,
			driver: driver as SqliteAuthStateDriver,
			logger: silent
		})
		stores.push(store)
		const alice = await openPaired(store, 'alice', 1)

		const child = await spawnLocker(driver, database.address, 250, 'IMMEDIATE')
		try {
			const { maxGapMs } = await measureLoopStandstill(async () => {
				alice.state.creds.accountSyncCounter = 42
				const saving = alice.saveCreds()
				const keySaving = alice.state.keys.set({ 'device-list': { closed: ['saved'] } })
				const closing = store.close()
				await Promise.all([saving, keySaving, closing])
			})
			expect(maxGapMs).toBeLessThan(120)
		} finally {
			await stop(child)
		}

		const reopened = await openSqliteAuthStore({
			dbPath: database.address,
			driver: driver as SqliteAuthStateDriver,
			logger: silent
		})
		stores.push(reopened)
		const alice2 = await reopened.account('alice')
		expect(alice2.state.creds.accountSyncCounter).toBe(42)
		expect(await alice2.state.keys.get('device-list', ['closed'])).toEqual({ closed: ['saved'] })
	}, 15_000)

	it('detects takeover by another process during a busy wait and writes nothing', async () => {
		const store = await openSqliteAuthStore({
			dbPath: database.address,
			driver: driver as SqliteAuthStateDriver,
			logger: silent
		})
		stores.push(store)
		const alice = await openPaired(store, 'alice', 1)

		const child = await spawnLocker(
			driver,
			database.address,
			200,
			'IMMEDIATE',
			"UPDATE baileys_sql_accounts SET owner = 'other-proc' WHERE id = 'alice'"
		)
		try {
			const { maxGapMs } = await measureLoopStandstill(async () => {
				alice.state.creds.accountSyncCounter = 99
				await expect(alice.saveCreds()).rejects.toMatchObject(REPLACED)
				await expect(alice.state.keys.set({ 'device-list': { stolen: ['no'] } })).rejects.toMatchObject(REPLACED)
			})
			expect(maxGapMs).toBeLessThan(120)
		} finally {
			await stop(child)
		}

		const check = await connect()
		const row = check.prepare("SELECT creds FROM baileys_sql_accounts WHERE id = 'alice'").get() as { creds: string }
		expect(JSON.parse(row.creds).accountSyncCounter).not.toBe(99)
		const keys = check.prepare("SELECT count(*) AS n FROM baileys_sql_keys WHERE id = 'stolen'").get() as { n: number }
		expect(Number(keys.n)).toBe(0)
	}, 15_000)

	it('runs the exact same statements and zero extra macrotask turns when uncontended', async () => {
		const runCount = async (busyWaitMs: number) => {
			const dir = mkdtempSync(join(tmpdir(), 'baileys-nb-count-'))
			tempDirs.push(dir)
			const raw = await connect(join(dir, 'c.db'))
			raw.exec('PRAGMA journal_mode = WAL')
			const stmts: string[] = []
			const wrapped: SqliteConnection = {
				...raw,
				exec: sql => {
					stmts.push(sql)
					raw.exec(sql)
				},
				prepare: sql => {
					const s = raw.prepare(sql)
					return {
						get: (...p) => {
							stmts.push(sql)
							return s.get(...p)
						},
						run: (...p) => {
							stmts.push(sql)
							return s.run(...p)
						},
						iterate: (...p) => {
							stmts.push(sql)
							return s.iterate(...p)
						},
						...(s.all
							? {
									all: (...p) => {
										stmts.push(sql)
										return s.all!(...p)
									}
								}
							: {})
					}
				}
			}

			const store = await makeAuthStore(openSqliteDatabase(wrapped, { busyWaitMs }), silent)
			stores.push(store)
			const a = await openPaired(store, 'alice', 1)

			stmts.length = 0
			let turns = 0
			let done = false
			const tick = () => {
				if (done) return
				turns++
				setImmediate(tick)
			}

			setImmediate(tick)
			await a.state.keys.set({ 'device-list': { d1: ['1'] } })
			await a.state.keys.set({ 'device-list': { d2: ['2'], d3: ['3'] } })
			await a.state.keys.get('device-list', ['d1', 'd2', 'd3'])
			a.state.creds.accountSyncCounter = 5
			await a.saveCreds()
			done = true
			return { stmts: stmts.length, turns }
		}

		const base = await runCount(0)
		const nb = await runCount(5_000)
		expect(nb.stmts).toBe(base.stmts)
		expect(nb.turns).toBe(base.turns)
	})

	it('saves cleanly beside another process writing continuously', async () => {
		const store = await openSqliteAuthStore({
			dbPath: database.address,
			driver: driver as SqliteAuthStateDriver,
			logger: silent
		})
		stores.push(store)
		const alice = await openPaired(store, 'alice', 1)

		const isBun = process.versions.bun !== undefined
		const openCode = isBun
			? `const { Database } = require('bun:sqlite'); const db = new Database(process.argv[1]);`
			: driver === 'better-sqlite3'
				? `const Database = require('better-sqlite3'); const db = new Database(process.argv[1]);`
				: `const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(process.argv[1]);`
		// On Bun (macOS system SQLite), zero pause reproduces the starvation that busy_timeout = 0 hit; on Node, a
		// 2 ms pause between 8 ms write locks keeps the test deterministic because even a 5 s busy_timeout can starve
		// against a zero-pause loop.
		const pauseCode = isBun ? `await new Promise(r => setImmediate(r));` : `await new Promise(r => setTimeout(r, 2));`
		const writerScript =
			openCode +
			`db.exec('PRAGMA busy_timeout = 20000');` +
			`db.exec('CREATE TABLE IF NOT EXISTS _busy_probe (x INTEGER)');` +
			`process.stdout.write('ready');` +
			`(async () => {` +
			`for (;;) {` +
			`db.exec('BEGIN IMMEDIATE');` +
			`const end = performance.now() + 8;` +
			`db.exec('INSERT INTO _busy_probe VALUES (1)');` +
			`while (performance.now() < end) {}` +
			`db.exec('COMMIT');` +
			pauseCode +
			`}` +
			`})();`
		const writer = spawn(process.execPath, ['-e', writerScript, database.address], {
			stdio: ['ignore', 'pipe', 'inherit']
		})
		try {
			await new Promise((resolve, reject) => {
				writer.stdout.once('data', resolve)
				writer.once('exit', code => reject(new Error(`writer exited early (${code})`)))
			})

			const saves = 10
			const { maxGapMs } = await measureLoopStandstill(async () => {
				for (let i = 0; i < saves; i++) {
					await alice.state.keys.set({ 'device-list': { [`cont-${i}`]: [String(i)] } })
					await new Promise(r => setTimeout(r, 15))
				}
			})

			// Event loop stays responsive under continuous contention; generous bound avoids slow-CI scheduler flakes.
			expect(maxGapMs).toBeLessThan(1500)
			const ids = Array.from({ length: saves }, (_, i) => `cont-${i}`)
			const got = await alice.state.keys.get('device-list', ids)
			for (let i = 0; i < saves; i++) expect(got[`cont-${i}`]).toEqual([String(i)])
		} finally {
			if (writer.exitCode === null && writer.signalCode === null) {
				const exited = new Promise(r => writer.once('exit', r))
				writer.kill('SIGKILL')
				await exited
			}
		}
	}, 15_000)

	it('rejects with SQLITE_BUSY after busyWaitMs expires', async () => {
		const raw = await connect()
		raw.exec('PRAGMA journal_mode = WAL')
		const store = await makeAuthStore(openSqliteDatabase(raw, { busyWaitMs: 120 }), silent)
		stores.push(store)
		const alice = await openPaired(store, 'alice', 1)

		const child = await spawnLocker(driver, database.address, 400, 'IMMEDIATE')
		try {
			const { maxGapMs } = await measureLoopStandstill(async () => {
				const start = performance.now()
				await expect(alice.state.keys.set({ 'device-list': { t: ['1'] } })).rejects.toMatchObject(LOCKED)
				expect(performance.now() - start).toBeGreaterThanOrEqual(100)
			})
			expect(maxGapMs).toBeLessThan(80)
		} finally {
			await stop(child)
		}
	}, 15_000)
})
