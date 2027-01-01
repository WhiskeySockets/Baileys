import { afterEach, beforeEach, describe, expect, it } from '@jest/globals'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { DisconnectReason } from '../../../Types'
import { Curve, signedKeyPair } from '../../../Utils/crypto'
import { migrateAuthState } from '../../../Utils/migrate-auth-state'
import { type AuthStore, openPostgresAuthStore } from '../../../Utils/open-auth-store'
import { useSqliteAuthState } from '../../../Utils/use-sqlite-auth-state'
import { ALL_DATABASES, makeLosingPool, silent, type TestDatabase } from '../../TestUtils/auth-database'
import { pair } from '../../TestUtils/signal-side'

const REPLACED = { output: { statusCode: DisconnectReason.connectionReplaced } }

describe.each(ALL_DATABASES)('one-statement saveCreds when device is unchanged in %s', (_, makeDatabase) => {
	let database: TestDatabase
	let stores: AuthStore[] = []
	let tempDirs: string[] = []
	const track = (store: AuthStore) => {
		stores.push(store)
		return store
	}

	beforeEach(async () => {
		database = await makeDatabase()
	})
	afterEach(async () => {
		await Promise.allSettled(stores.map(store => store.close()))
		stores = []
		for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
		tempDirs = []
		await database.drop()
	})

	it('uses one statement when whatsmeow_device is unchanged, and falls back when any device column changes', async () => {
		const statements: string[] = []
		const store = track(
			await database.openWithHook((sql, when) => {
				if (when === 'before') statements.push(sql)
			})
		)

		const alice = await store.account('alice')
		// Unpaired saveCreds after clean open uses 1 statement.
		statements.length = 0
		alice.state.creds.accountSyncCounter = 1
		await alice.saveCreds()
		expect(statements).toHaveLength(1)
		expect(statements[0]).toMatch(/^UPDATE baileys_sql_accounts SET jid = (\?|\$1), creds = /)

		// Pairing transitions from unpaired -> paired and must use the full durable path (inserts whatsmeow_device).
		pair(alice.state.creds, '15550001111:1@s.whatsapp.net', '90000001111:1@lid')
		statements.length = 0
		await alice.saveCreds()
		expect(statements.some(s => s.includes('INSERT INTO whatsmeow_device'))).toBe(true)

		// Subsequent saveCreds with unchanged whatsmeow_device columns runs exactly 1 statement.
		statements.length = 0
		alice.state.creds.accountSyncCounter = 2
		alice.state.creds.nextPreKeyId = 42
		alice.state.creds.routingInfo = Buffer.from([1, 2, 3, 4])
		await alice.saveCreds()
		expect(statements).toHaveLength(1)
		expect(statements[0]).toMatch(/^UPDATE baileys_sql_accounts SET jid = (\?|\$1), creds = /)
		expect(statements[0]).not.toContain('whatsmeow_device')

		// Changing a whatsmeow_device column (push_name, platform, lid, signedPreKey) must use the full path.
		statements.length = 0
		alice.state.creds.me!.name = 'Renamed'
		await alice.saveCreds()
		expect(statements.some(s => s.includes('INSERT INTO whatsmeow_device'))).toBe(true)

		statements.length = 0
		Object.assign(alice.state.creds, { signedPreKey: signedKeyPair(alice.state.creds.signedIdentityKey, 2) })
		await alice.saveCreds()
		expect(statements.some(s => s.includes('INSERT INTO whatsmeow_device'))).toBe(true)

		// After that committed full save, another non-device change returns to 1 statement.
		statements.length = 0
		alice.state.creds.accountSyncCounter = 3
		await alice.saveCreds()
		expect(statements).toHaveLength(1)

		// Reopening the account also starts with a trusted device snapshot -> first saveCreds takes 1 statement.
		await alice.close()
		const reopened = await store.account('alice')
		expect(reopened.state.creds.accountSyncCounter).toBe(3)
		expect(reopened.state.creds.me!.name).toBe('Renamed')
		expect(reopened.state.creds.signedPreKey.keyId).toBe(2)
		expect(reopened.state.creds.nextPreKeyId).toBe(42)

		statements.length = 0
		reopened.state.creds.accountSyncCounter = 4
		await reopened.saveCreds()
		expect(statements).toHaveLength(1)

		// Monotonic next_pre_key_id: a lower creds.nextPreKeyId must never shrink stored next_pre_key_id.
		await reopened.state.keys.set({ 'pre-key': { '100': Curve.generateKeyPair() } })
		reopened.state.creds.nextPreKeyId = 50
		await reopened.saveCreds()
		const [row] = await database.query<{ next_pre_key_id: number }>(
			"SELECT next_pre_key_id FROM baileys_sql_accounts WHERE id = 'alice'"
		)
		expect(Number(row!.next_pre_key_id)).toBe(101)
	})

	it('falls back to the full ownership check and rejects with connectionReplaced after takeover or deletion', async () => {
		const store1 = track(await database.openStore())
		const store2 = track(await database.openStore())
		const a1 = await store1.account('alice')
		pair(a1.state.creds, '15550002222:1@s.whatsapp.net', '90000002222:1@lid')
		await a1.saveCreds()

		let replacedErr: unknown
		a1.state.keys.claim!(err => {
			replacedErr = err
		})

		// Another store takes over alice.
		const a2 = await store2.account('alice')
		a2.state.creds.accountSyncCounter = 9
		await a2.saveCreds()

		// a1 tries an unchanged-device saveCreds: fast path updates 0 rows -> falls back -> replaced!
		a1.state.creds.accountSyncCounter = 99
		await a1.saveCreds()
		expect(replacedErr).toMatchObject(REPLACED)

		// Without a claim listener, saveCreds rejects directly with connectionReplaced.
		const b1 = await store1.account('bob')
		pair(b1.state.creds, '15550003333:1@s.whatsapp.net', '90000003333:1@lid')
		await b1.saveCreds()
		await store2.deleteAccount('bob')
		b1.state.creds.accountSyncCounter = 10
		await expect(b1.saveCreds()).rejects.toMatchObject(REPLACED)
		expect((await store2.account('alice')).state.creds.accountSyncCounter).toBe(9)
	})

	it('does not trust savedCreds after a failed save and uses the full path next time', async () => {
		let failNext = false
		const statements: string[] = []
		const store = track(
			await database.openWithHook((sql, when) => {
				if (when !== 'before') return
				statements.push(sql)
				if (failNext && sql.startsWith('UPDATE baileys_sql_accounts SET jid = ')) {
					failNext = false
					throw new Error('simulated failure')
				}
			})
		)

		const alice = await store.account('alice')
		pair(alice.state.creds, '15550004444:1@s.whatsapp.net', '90000004444:1@lid')
		await alice.saveCreds()

		failNext = true
		alice.state.creds.accountSyncCounter = 5
		await expect(alice.saveCreds()).rejects.toThrow('simulated failure')

		// Next save must use the full path (not the 1-statement fast path).
		statements.length = 0
		alice.state.creds.accountSyncCounter = 6
		await alice.saveCreds()
		expect(statements.some(s => s.includes('INSERT INTO whatsmeow_device'))).toBe(true)

		// After that full save succeeds, the fast path resumes.
		statements.length = 0
		alice.state.creds.accountSyncCounter = 7
		await alice.saveCreds()
		expect(statements).toHaveLength(1)
	})

	it('keeps the saved credentials when migrateAuthState copies them to a single-account store', async () => {
		const store = track(await database.openStore())
		const alice = await store.account('alice')
		pair(alice.state.creds, '15550005555:1@s.whatsapp.net', '90000005555:1@lid')
		await alice.saveCreds()

		// Save several non-device updates via the 1-statement fast path.
		alice.state.creds.accountSyncCounter = 11
		alice.state.creds.lastAccountSyncTimestamp = 1700000123
		alice.state.creds.routingInfo = Buffer.from([9, 8, 7, 6])
		await alice.saveCreds()
		await alice.close()

		const dir = mkdtempSync(join(tmpdir(), 'save-creds-migrate-'))
		tempDirs.push(dir)
		const from = await store.account('alice', { readOnly: true })
		const single = await useSqliteAuthState({ dbPath: join(dir, 'single.db') })
		try {
			const { verified } = await migrateAuthState({ from: from.state, to: single.state })
			expect(verified).toBe(true)
			await single.saveCreds()
			await single.close()

			const reopened = await useSqliteAuthState({ dbPath: join(dir, 'single.db') })
			try {
				expect(reopened.state.creds.me?.id).toBe('15550005555:1@s.whatsapp.net')
				expect(reopened.state.creds.accountSyncCounter).toBe(11)
				expect(reopened.state.creds.lastAccountSyncTimestamp).toBe(1700000123)
				expect(Buffer.from(reopened.state.creds.routingInfo!)).toEqual(Buffer.from([9, 8, 7, 6]))
			} finally {
				await reopened.close()
			}
		} finally {
			await from.close()
		}
	})
})

const POSTGRES = ALL_DATABASES.filter(([name]) => name === 'Postgres')

if (POSTGRES.length) {
	describe.each(POSTGRES)('one-statement saveCreds unclear Postgres commit recovery', (_, makeDatabase) => {
		let database: TestDatabase
		beforeEach(async () => {
			database = await makeDatabase()
		})
		afterEach(async () => {
			await database.drop()
		})

		it('uses the full path after an unclear Postgres commit failure on saveCreds', async () => {
			const { Pool } = (await import('pg')).default
			const rawPool = new Pool({ connectionString: database.address })
			const losing = makeLosingPool(rawPool)
			const statements: string[] = []
			const wrappedPool = {
				connect: async () => {
					const client = await losing.pool.connect()
					return {
						query: async (text: string, values?: unknown[]) => {
							statements.push(text)
							return client.query(text, values)
						},
						release: (err?: Error) => client.release(err)
					}
				}
			}

			const store = await openPostgresAuthStore({ pool: wrappedPool, logger: silent })
			try {
				const alice = await store.account('alice')
				pair(alice.state.creds, '15550006666:1@s.whatsapp.net', '90000006666:1@lid')
				await alice.saveCreds()

				// Force a connection drop right on the next autocommit saveCreds UPDATE (unclear outcome).
				let dropOnce = true
				const origConnect = losing.pool.connect
				losing.pool.connect = async () => {
					const client = await origConnect()
					return {
						query: async (text: string, values?: unknown[]) => {
							if (dropOnce && text.startsWith('UPDATE baileys_sql_accounts SET jid = $1, creds = ')) {
								dropOnce = false
								throw new Error('Connection terminated unexpectedly')
							}

							return client.query(text, values)
						},
						release: (err?: Error) => client.release(err)
					}
				}

				statements.length = 0
				alice.state.creds.accountSyncCounter = 12
				// trySaveCreds retries after the temporary connection drop, and the retry must use the full path (nextToken set).
				await alice.saveCreds()
				expect(statements.some(s => s.includes('INSERT INTO whatsmeow_device'))).toBe(true)

				// Once the full path succeeds and clears nextToken, the next saveCreds takes 1 statement again.
				statements.length = 0
				alice.state.creds.accountSyncCounter = 13
				await alice.saveCreds()
				expect(statements).toHaveLength(1)
				expect(statements[0]).toMatch(/^UPDATE baileys_sql_accounts SET jid = \$1, creds = /)
			} finally {
				await store.close()
				await rawPool.end()
			}
		})

		it('does not trust savedCreds after an unclear Postgres open (hasTaken recovery)', async () => {
			const { Pool } = (await import('pg')).default
			const rawPool = new Pool({ connectionString: database.address })
			const losing = makeLosingPool(rawPool)
			const statements: string[] = []
			const wrappedPool = {
				connect: async () => {
					const client = await losing.pool.connect()
					return {
						query: async (text: string, values?: unknown[]) => {
							statements.push(text)
							return client.query(text, values)
						},
						release: (err?: Error) => client.release(err)
					}
				}
			}

			const store = await openPostgresAuthStore({ pool: wrappedPool, logger: silent })
			try {
				const setup = await store.account('alice')
				pair(setup.state.creds, '15550007777:1@s.whatsapp.net', '90000007777:1@lid')
				await setup.saveCreds()
				await setup.close()

				// Drop the COMMIT reply on open: the transaction commits on Postgres, so hasTaken() recovers the open.
				losing.commitAfterMs = 0
				const alice = await store.account('alice')
				expect(losing.commitAfterMs).toBeUndefined()

				// First saveCreds after unclear open must take the full path.
				statements.length = 0
				alice.state.creds.accountSyncCounter = 14
				await alice.saveCreds()
				expect(statements.some(s => s.includes('INSERT INTO whatsmeow_device'))).toBe(true)

				// Once committed, the 1-statement fast path is enabled.
				statements.length = 0
				alice.state.creds.accountSyncCounter = 15
				await alice.saveCreds()
				expect(statements).toHaveLength(1)
			} finally {
				await store.close()
				await rawPool.end()
			}
		})

		it('blocks a held fast UPDATE that arrives late after retry and newer creds', async () => {
			const { Pool } = (await import('pg')).default
			const rawPool = new Pool({ connectionString: database.address })
			let held: { text: string; values?: unknown[] } | undefined
			let holdNext = false
			const wrappedPool = {
				connect: async () => {
					const client = await rawPool.connect()
					return {
						query: async (text: string, values?: unknown[]) => {
							if (holdNext && text.startsWith('UPDATE baileys_sql_accounts SET jid = $1, creds = ')) {
								holdNext = false
								held = { text, values: values ? [...values] : undefined }
								throw new Error('Connection terminated unexpectedly')
							}

							return client.query(text, values)
						},
						release: (err?: Error) => client.release(err)
					}
				}
			}

			const store = await openPostgresAuthStore({ pool: wrappedPool, logger: silent })
			try {
				const alice = await store.account('alice')
				pair(alice.state.creds, '15550008888:1@s.whatsapp.net', '90000008888:1@lid')
				await alice.saveCreds()

				// Hold back the fast UPDATE, return a connection error, and let trySaveCreds retry and commit.
				holdNext = true
				alice.state.creds.accountSyncCounter = 20
				await alice.saveCreds()
				expect(held).toBeDefined()

				// Save newer credentials after the retry succeeded.
				alice.state.creds.accountSyncCounter = 99
				await alice.saveCreds()

				// Deliver the held older fast UPDATE on a raw connection: owner has rotated, so 0 rows change.
				const late = await rawPool.query(held!.text, held!.values)
				expect(late.rowCount).toBe(0)

				await alice.close()
				const reopened = await store.account('alice', { readOnly: true })
				expect(reopened.state.creds.accountSyncCounter).toBe(99)
				await reopened.close()
			} finally {
				await store.close()
				await rawPool.end()
			}
		})
	})
}
