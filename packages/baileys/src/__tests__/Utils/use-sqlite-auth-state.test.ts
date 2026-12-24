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
import { spawn } from 'child_process'
import { existsSync, promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import { proto } from 'protococktail'
import type { SignalDataTypeMap } from '../../Types'
import { BufferJSON } from '../../Utils/generics'
import { migrateAuthState } from '../../Utils/migrate-auth-state'
import {
	type BunSqliteDatabase,
	deleteSqliteAuthStateAccount,
	listSqliteAuthStateAccounts,
	migrateSqliteAuthStateToShared,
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

	it.each([
		['its own file', undefined],
		['a shared file', 'acct']
	])('round-trips every record type in %s', async (_, accountId) => {
		const path = tempDbPath(`all-types-${driver.replace(':', '-')}`)
		try {
			const legacySession = {
				_sessions: {
					baseKey1: {
						registrationId: 42,
						currentRatchet: {
							ephemeralKeyPair: { pubKey: 'AAAA', privKey: 'BBBB' },
							lastRemoteEphemeralKey: 'CCCC',
							previousCounter: 3,
							rootKey: 'DDDD'
						},
						indexInfo: { baseKey: 'baseKey1', closed: -1, remoteIdentityKey: 'EEEE' },
						_chains: {}
					}
				},
				version: 'v1'
			}

			const a = await useSqliteAuthState({ dbPath: path, accountId })
			await a.state.keys.set({
				session: {
					'native.0': Buffer.from([1, 2, 3, 4]),
					'legacy.0': legacySession as unknown as SignalDataTypeMap['session']
				},
				'identity-key': { 'peer.0': Buffer.from([5, 6, 7]) },
				'sender-key': { 'grp::sender': Buffer.from([8, 9, 10]) },
				'pre-key': {
					'1': { public: Buffer.from([0xaa, 0xbb]), private: Buffer.from([0xcc, 0xdd]) },
					// Extra unknown field exercises lossless BufferJSON fallback
					'2': {
						public: Buffer.from([0x11]),
						private: Buffer.from([0x22]),
						extra: 'keep'
					} as unknown as SignalDataTypeMap['pre-key']
				},
				'message-secret': {
					'only-secret': { secret: Buffer.alloc(32, 0x33) },
					'with-ts': { secret: Buffer.alloc(32, 0x44), timestampS: 1700000000 },
					'with-both': { secret: Buffer.alloc(32, 0x55), timestampS: 1700000001, expiresAtS: 1700086401 }
				},
				tctoken: {
					'tok-1': { token: Buffer.from([0x71, 0x72]) },
					'tok-2': { token: Buffer.from([0x73, 0x74]), timestamp: '1700000100', senderTimestamp: 1700000101 }
				},
				'lid-mapping': {
					'12345': '99999@lid',
					empty: '',
					'not-utf8': '\ud800',
					'looks-like-json': '{"not":"json"}'
				},
				'device-list': { '12345': ['0', '1', '2'] },
				'sender-key-memory': { 'grp@g.us': { 'peer@s.whatsapp.net': true } },
				'app-state-sync-key': {
					'k-1': {
						keyData: Buffer.from([0xc1, 0xc2, 0xc3]),
						fingerprint: { rawId: 1, currentIndex: 0, deviceIndexes: [0] },
						timestamp: 1700000000
					}
				},
				'app-state-sync-version': {
					regular: {
						version: 7,
						hash: Buffer.alloc(128, 0x0f),
						indexValueMap: { idx1: { valueMac: Buffer.from([0x01, 0x02]) } }
					}
				}
			})
			a.close()

			const b = await useSqliteAuthState({ dbPath: path, accountId })

			const sessions = await b.state.keys.get('session', ['native.0', 'legacy.0', 'missing.0'])
			expect(Buffer.isBuffer(sessions['native.0'])).toBe(true)
			expect(Buffer.from(sessions['native.0']!)).toEqual(Buffer.from([1, 2, 3, 4]))
			expect(sessions['legacy.0']).toEqual(legacySession)
			expect(sessions['missing.0']).toBeUndefined()

			const idKeys = await b.state.keys.get('identity-key', ['peer.0'])
			expect(Buffer.isBuffer(idKeys['peer.0'])).toBe(true)
			expect(Buffer.from(idKeys['peer.0']!)).toEqual(Buffer.from([5, 6, 7]))

			const sks = await b.state.keys.get('sender-key', ['grp::sender'])
			expect(Buffer.isBuffer(sks['grp::sender'])).toBe(true)
			expect(Buffer.from(sks['grp::sender']!)).toEqual(Buffer.from([8, 9, 10]))

			const pks = await b.state.keys.get('pre-key', ['1', '2'])
			expect(Buffer.isBuffer(pks['1']!.public)).toBe(true)
			expect(Buffer.isBuffer(pks['1']!.private)).toBe(true)
			expect(Buffer.from(pks['1']!.public)).toEqual(Buffer.from([0xaa, 0xbb]))
			expect(Buffer.from(pks['1']!.private)).toEqual(Buffer.from([0xcc, 0xdd]))
			expect((pks['2'] as unknown as { extra: string }).extra).toBe('keep')

			const secrets = await b.state.keys.get('message-secret', ['only-secret', 'with-ts', 'with-both'])
			expect(Buffer.isBuffer(secrets['only-secret']!.secret)).toBe(true)
			expect(secrets['only-secret']!.timestampS).toBeUndefined()
			expect(secrets['only-secret']!.expiresAtS).toBeUndefined()
			expect(secrets['with-ts']!.timestampS).toBe(1700000000)
			expect(secrets['with-ts']!.expiresAtS).toBeUndefined()
			expect(secrets['with-both']!.timestampS).toBe(1700000001)
			expect(secrets['with-both']!.expiresAtS).toBe(1700086401)
			expect(Buffer.from(secrets['with-both']!.secret)).toEqual(Buffer.alloc(32, 0x55))

			const tokens = await b.state.keys.get('tctoken', ['tok-1', 'tok-2'])
			expect(Buffer.isBuffer(tokens['tok-1']!.token)).toBe(true)
			expect(tokens['tok-1']!.timestamp).toBeUndefined()
			expect(tokens['tok-2']!.timestamp).toBe('1700000100')
			expect(tokens['tok-2']!.senderTimestamp).toBe(1700000101)

			const lids = await b.state.keys.get('lid-mapping', ['12345', 'empty', 'not-utf8', 'looks-like-json'])
			expect(lids).toEqual({
				'12345': '99999@lid',
				empty: '',
				'not-utf8': '\ud800',
				'looks-like-json': '{"not":"json"}'
			})

			const devLists = await b.state.keys.get('device-list', ['12345'])
			expect(devLists['12345']).toEqual(['0', '1', '2'])

			const skMem = await b.state.keys.get('sender-key-memory', ['grp@g.us'])
			expect(skMem['grp@g.us']).toEqual({ 'peer@s.whatsapp.net': true })

			const appKeys = await b.state.keys.get('app-state-sync-key', ['k-1'])
			expect(appKeys['k-1']).toBeInstanceOf(proto.Message.AppStateSyncKeyData)
			expect(Buffer.from(appKeys['k-1']!.keyData!)).toEqual(Buffer.from([0xc1, 0xc2, 0xc3]))

			const appVers = await b.state.keys.get('app-state-sync-version', ['regular'])
			expect(appVers['regular']!.version).toBe(7)
			expect(Buffer.isBuffer(appVers['regular']!.hash)).toBe(true)
			expect(Buffer.from(appVers['regular']!.indexValueMap['idx1']!.valueMac)).toEqual(Buffer.from([0x01, 0x02]))

			b.close()
		} finally {
			await removeDb(path)
		}
	})

	it('opens legacy single-account TEXT databases without losing data and mixes them with new writes', async () => {
		const path = tempDbPath(`legacy-${driver.replace(':', '-')}`)
		try {
			// Build a pre-optimization schema DB with legacy BufferJSON TEXT rows.
			const openRaw = async () => {
				if (driver === 'better-sqlite3') {
					const Ctor = await sqliteDriverLoaders['better-sqlite3']()
					return new Ctor(path)
				}

				if (driver === 'bun:sqlite') {
					const Ctor = await sqliteDriverLoaders['bun:sqlite']()
					return new Ctor(path)
				}

				const Ctor = await sqliteDriverLoaders['node:sqlite']()
				return new Ctor(path)
			}

			const rawDb = await openRaw()
			rawDb.exec(`
				PRAGMA journal_mode = WAL;
				CREATE TABLE creds (key TEXT PRIMARY KEY, value TEXT NOT NULL);
				CREATE TABLE signal_keys (type TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (type, id));
				CREATE INDEX signal_keys_type_idx ON signal_keys(type);
			`)
			const legacyCreds = {
				registrationId: 777,
				advSecretKey: 'legacy-secret',
				noiseKey: { public: Buffer.from([1, 2]), private: Buffer.from([3, 4]) },
				signedIdentityKey: { public: Buffer.from([5, 6]), private: Buffer.from([7, 8]) },
				signedPreKey: {
					keyId: 1,
					keyPair: { public: Buffer.from([9, 10]), private: Buffer.from([11, 12]) },
					signature: Buffer.from([13, 14])
				},
				pairingEphemeralKeyPair: { public: Buffer.from([15]), private: Buffer.from([16]) },
				processedHistoryMessages: [],
				nextPreKeyId: 2,
				firstUnuploadedPreKeyId: 1,
				accountSyncCounter: 0,
				accountSettings: { unarchiveChats: false },
				registered: true
			}
			rawDb
				.prepare('INSERT INTO creds (key, value) VALUES (?, ?)')
				.run('__creds__', JSON.stringify(legacyCreds, BufferJSON.replacer))
			rawDb
				.prepare('INSERT INTO signal_keys (type, id, value) VALUES (?, ?, ?)')
				.run('session', 'old-peer.0', JSON.stringify(Buffer.from([0xde, 0xad]), BufferJSON.replacer))
			rawDb
				.prepare('INSERT INTO signal_keys (type, id, value) VALUES (?, ?, ?)')
				.run(
					'pre-key',
					'1',
					JSON.stringify({ public: Buffer.from([0x10]), private: Buffer.from([0x20]) }, BufferJSON.replacer)
				)
			if (driver === 'bun:sqlite') {
				;(rawDb as BunSqliteDatabase).close(true)
			} else {
				rawDb.close()
			}

			const opened = await useSqliteAuthState({ dbPath: path })
			expect(opened.state.creds.advSecretKey).toBe('legacy-secret')
			expect(Buffer.isBuffer(opened.state.creds.signedIdentityKey.private)).toBe(true)

			const oldSess = await opened.state.keys.get('session', ['old-peer.0'])
			expect(Buffer.from(oldSess['old-peer.0']!)).toEqual(Buffer.from([0xde, 0xad]))

			const oldPk = await opened.state.keys.get('pre-key', ['1'])
			expect(Buffer.from(oldPk['1']!.public)).toEqual(Buffer.from([0x10]))

			// Write a new record alongside the old rows, then reopen.
			await opened.state.keys.set({ session: { 'new-peer.0': sampleSession(0xbe) } })
			opened.close()

			const reopened = await useSqliteAuthState({ dbPath: path })
			const both = await reopened.state.keys.get('session', ['old-peer.0', 'new-peer.0'])
			expect(Buffer.from(both['old-peer.0']!)).toEqual(Buffer.from([0xde, 0xad]))
			expect(Buffer.from(both['new-peer.0']!)).toEqual(Buffer.from([0xbe]))
			reopened.close()
		} finally {
			await removeDb(path)
		}
	})

	it('handles large batch get (> 300 ids) and paginated list/listIds with interleaved writes', async () => {
		const { state, close } = await useSqliteAuthState({ dbPath: ':memory:' })
		const total = 320
		const preKeys: Record<string, SignalDataTypeMap['pre-key']> = {
			'': { public: Buffer.from([0]), private: Buffer.from([255]) }
		}
		const expectedIds = ['']
		for (let i = 1; i <= total; i++) {
			const id = `k-${String(i).padStart(4, '0')}`
			expectedIds.push(id)
			preKeys[id] = { public: Buffer.from([i & 0xff]), private: Buffer.from([(i + 1) & 0xff]) }
		}

		await state.keys.set({ 'pre-key': preKeys })

		// Batch get with > 128 + 16 + remainder + missing IDs
		const got = await state.keys.get('pre-key', [...expectedIds, 'non-existent-1', 'non-existent-2'])
		expect(Object.keys(got).length).toBe(expectedIds.length)
		expect(Buffer.from(got['']!.public)).toEqual(Buffer.from([0]))
		expect(Buffer.from(got['k-0320']!.public)).toEqual(Buffer.from([320 & 0xff]))
		expect(got['non-existent-1']).toBeUndefined()

		// Paginated listIds (> 256 page size)
		const listedIds: string[] = []
		for await (const id of state.keys.listIds!('pre-key')) listedIds.push(id)
		expect(listedIds).toEqual(expectedIds.sort())

		// Paginated list with an interleaved keys.set() mid-iteration must not fail
		const seen = new Map<string, number>()
		let wroteMidStream = false
		for await (const [id, val] of state.keys.list!('pre-key')) {
			seen.set(id, val.public[0]!)
			if (!wroteMidStream) {
				wroteMidStream = true
				await state.keys.set({ session: { 'interleaved.0': sampleSession(0x77) } })
			}
		}

		expect(seen.size).toBe(expectedIds.length)
		expect(seen.get('')).toBe(0)
		expect(seen.get('k-0320')).toBe(320 & 0xff)
		const interleaved = await state.keys.get('session', ['interleaved.0'])
		expect(Buffer.from(interleaved['interleaved.0']!)).toEqual(Buffer.from([0x77]))
		close()
	})

	it('isolates accounts in a shared database, shares one ref-counted connection, and migrates cleanly', async () => {
		const sharedPath = tempDbPath(`shared-${driver.replace(':', '-')}`)
		const singlePath = tempDbPath(`single-${driver.replace(':', '-')}`)
		try {
			// Open two accounts concurrently against the same file
			const [a, b] = await Promise.all([
				useSqliteAuthState({ dbPath: sharedPath, accountId: 'alice' }),
				useSqliteAuthState({ dbPath: sharedPath, accountId: 'bob' })
			])

			a.state.creds.advSecretKey = 'alice-secret'
			b.state.creds.advSecretKey = 'bob-secret'
			await Promise.all([a.saveCreds(), b.saveCreds()])

			await Promise.all([
				a.state.keys.set({ session: { 'peer.0': sampleSession(0x11), 'only-a.0': sampleSession(0x12) } }),
				b.state.keys.set({ session: { 'peer.0': sampleSession(0x21), 'only-b.0': sampleSession(0x22) } })
			])

			// Strict read isolation
			expect(Buffer.from((await a.state.keys.get('session', ['peer.0']))['peer.0']!)).toEqual(Buffer.from([0x11]))
			expect(Buffer.from((await b.state.keys.get('session', ['peer.0']))['peer.0']!)).toEqual(Buffer.from([0x21]))
			expect((await a.state.keys.get('session', ['only-b.0']))['only-b.0']).toBeUndefined()

			// Strict list/listIds isolation
			const aIds: string[] = []
			for await (const id of a.state.keys.listIds!('session')) aIds.push(id)
			expect(aIds.sort()).toEqual(['only-a.0', 'peer.0'])

			// Strict clear() isolation: clearing alice leaves bob intact
			await a.state.keys.clear!()
			expect(await a.state.keys.get('session', ['peer.0'])).toEqual({})
			expect(Buffer.from((await b.state.keys.get('session', ['peer.0']))['peer.0']!)).toEqual(Buffer.from([0x21]))

			// Closing alice decrements ref-count; bob keeps working cleanly
			a.close()
			a.close() // idempotent
			await b.state.keys.set({ session: { 'after-a-close.0': sampleSession(0x23) } })
			expect(Buffer.from((await b.state.keys.get('session', ['after-a-close.0']))['after-a-close.0']!)).toEqual(
				Buffer.from([0x23])
			)
			b.close()

			// Account listing + deletion
			expect(await listSqliteAuthStateAccounts({ dbPath: sharedPath, driver })).toEqual(['alice', 'bob'])
			expect(await deleteSqliteAuthStateAccount({ dbPath: sharedPath, accountId: 'alice', driver })).toBe(true)
			expect(await deleteSqliteAuthStateAccount({ dbPath: sharedPath, accountId: 'alice', driver })).toBe(false)
			expect(await listSqliteAuthStateAccounts({ dbPath: sharedPath, driver })).toEqual(['bob'])

			// Migrate a single-account DB file into the shared DB
			const single = await useSqliteAuthState({ dbPath: singlePath })
			single.state.creds.advSecretKey = 'carol-secret'
			await single.saveCreds()
			await single.state.keys.set({
				session: { 'c-peer.0': sampleSession(0x31) },
				'pre-key': { '9': { public: Buffer.from([0x32]), private: Buffer.from([0x33]) } }
			})
			single.close()

			const mig = await migrateSqliteAuthStateToShared({
				fromDbPath: singlePath,
				toDbPath: sharedPath,
				accountId: 'carol',
				driver
			})
			expect(mig).toEqual({ migrated: true, keys: 2 })

			// Verify migrated carol & existing bob both open cleanly
			const carol = await useSqliteAuthState({ dbPath: sharedPath, accountId: 'carol' })
			expect(carol.state.creds.advSecretKey).toBe('carol-secret')
			expect(Buffer.from((await carol.state.keys.get('session', ['c-peer.0']))['c-peer.0']!)).toEqual(
				Buffer.from([0x31])
			)
			expect(Buffer.from((await carol.state.keys.get('pre-key', ['9']))['9']!.public)).toEqual(Buffer.from([0x32]))
			carol.close()

			// Also verify migrateAuthState works directly from single-account -> shared accountId
			const singleSrc = await useSqliteAuthState({ dbPath: singlePath })
			const daveDst = await useSqliteAuthState({ dbPath: sharedPath, accountId: 'dave' })
			const migGeneric = await migrateAuthState({ from: singleSrc.state, to: daveDst.state, verify: true })
			await daveDst.saveCreds()
			expect(migGeneric.verified).toBe(true)
			expect(daveDst.state.creds.advSecretKey).toBe('carol-secret')
			singleSrc.close()
			daveDst.close()

			// In-place migration from single-account tables into shared tables in the same file
			const inPlace = await migrateSqliteAuthStateToShared({
				fromDbPath: singlePath,
				toDbPath: singlePath,
				accountId: 'carol-inplace',
				driver
			})
			expect(inPlace).toEqual({ migrated: true, keys: 2 })
			const carolInPlace = await useSqliteAuthState({ dbPath: singlePath, accountId: 'carol-inplace' })
			expect(carolInPlace.state.creds.advSecretKey).toBe('carol-secret')
			carolInPlace.close()
		} finally {
			await removeDb(sharedPath)
			await removeDb(singlePath)
		}
	})

	it('rejects bad options, and a value it cannot store fails only its own call', async () => {
		const path = tempDbPath(`durability-${driver.replace(':', '-')}`)
		try {
			await expect(useSqliteAuthState({ dbPath: path, accountId: '' })).rejects.toThrow(/non-empty string/)
			await expect(useSqliteAuthState({ dbPath: path, synchronous: 'off' as unknown as 'normal' })).rejects.toThrow(
				/synchronous/
			)

			const [a, b] = await Promise.all([
				useSqliteAuthState({ dbPath: path, accountId: 'a', synchronous: 'full' }),
				useSqliteAuthState({ dbPath: path, accountId: 'b', synchronous: 'full' })
			])

			const circular: Record<string, unknown> = {}
			circular.self = circular

			// a circular value rejects ONLY the bad caller
			const [resA, resBad, resB] = await Promise.allSettled([
				a.state.keys.set({ session: { 'p.0': sampleSession(0xaa) } }),
				a.state.keys.set({ 'identity-key': { 'bad.0': circular as unknown as Uint8Array } }),
				b.state.keys.set({ session: { 'p.0': sampleSession(0xbb) } })
			])
			expect(resA.status).toBe('fulfilled')
			expect(resBad.status).toBe('rejected')
			expect(resB.status).toBe('fulfilled')

			a.close()
			b.close()
		} finally {
			await removeDb(path)
		}
	})

	it('rejects cleanly on a busy database (SQLITE_BUSY) and recovers once the lock releases', async () => {
		const path = tempDbPath(`busy-${driver.replace(':', '-')}`)
		const openLocker = async () => {
			if (driver === 'better-sqlite3') {
				const Ctor = await sqliteDriverLoaders['better-sqlite3']()
				return new Ctor(path)
			}

			if (driver === 'bun:sqlite') {
				const Ctor = await sqliteDriverLoaders['bun:sqlite']()
				return new Ctor(path)
			}

			const Ctor = await sqliteDriverLoaders['node:sqlite']()
			return new Ctor(path)
		}

		let locker: ReturnType<typeof openLocker> extends Promise<infer T> ? T | undefined : never
		let store: Awaited<ReturnType<typeof useSqliteAuthState>> | undefined
		try {
			const handle = await openLocker()
			handle.exec('PRAGMA busy_timeout = 40')
			store = await useSqliteAuthState({ dbPath: path, database: handle })
			await store.state.keys.set({ session: { 'p.0': sampleSession(0x01) } })

			locker = await openLocker()
			locker.exec('BEGIN EXCLUSIVE')

			// not `toThrow`: the driver makes its errors with the class of the first test file this worker ran
			await expect(store.state.keys.set({ session: { 'p.0': sampleSession(0x02) } })).rejects.toMatchObject({
				message: expect.stringMatching(/locked|busy/i)
			})

			// Previous committed value must still be intact and readable
			expect(Buffer.from((await store.state.keys.get('session', ['p.0']))['p.0']!)).toEqual(Buffer.from([0x01]))

			locker.exec('ROLLBACK')

			// After lock releases, writes succeed again
			await store.state.keys.set({ session: { 'p.0': sampleSession(0x03) } })
			expect(Buffer.from((await store.state.keys.get('session', ['p.0']))['p.0']!)).toEqual(Buffer.from([0x03]))
		} finally {
			store?.close()
			if (locker) {
				if (driver === 'bun:sqlite') {
					;(locker as BunSqliteDatabase).close(true)
				} else {
					locker.close()
				}
			}

			await removeDb(path)
		}
	})

	it('rolls back cleanly on SQLITE_FULL (disk full) and recovers once space frees up', async () => {
		const path = tempDbPath(`full-${driver.replace(':', '-')}`)
		const openRaw = async () => {
			if (driver === 'better-sqlite3') {
				const Ctor = await sqliteDriverLoaders['better-sqlite3']()
				return new Ctor(path)
			}

			if (driver === 'bun:sqlite') {
				const Ctor = await sqliteDriverLoaders['bun:sqlite']()
				return new Ctor(path)
			}

			const Ctor = await sqliteDriverLoaders['node:sqlite']()
			return new Ctor(path)
		}

		let rawDb: Awaited<ReturnType<typeof openRaw>> | undefined
		try {
			rawDb = await openRaw()
			const store = await useSqliteAuthState({ dbPath: path, database: rawDb, accountId: 'acct-full' })
			await store.state.keys.set({
				session: { 'seed.0': sampleSession(0x10) },
				'identity-key': { 'seed.0': sampleSession(0x11) }
			})

			// Restrict SQLite pager to current page count so any page growth triggers real SQLITE_FULL
			const countRow = rawDb.prepare('PRAGMA page_count').get() as { page_count: number }
			rawDb.exec(`PRAGMA max_page_count = ${countRow.page_count}`)

			const bigBlob = Buffer.alloc(64 * 1024, 0xab) as Uint8Array
			await expect(
				store.state.keys.set({
					session: { 'seed.0': sampleSession(0x99), 'overflow.0': bigBlob },
					'identity-key': { 'seed.0': sampleSession(0x98) }
				})
			).rejects.toMatchObject({ message: expect.stringMatching(/full/i) })

			// Atomic rollback: neither seed.0 nor overflow.0 changed
			expect(Buffer.from((await store.state.keys.get('session', ['seed.0']))['seed.0']!)).toEqual(Buffer.from([0x10]))
			expect(Buffer.from((await store.state.keys.get('identity-key', ['seed.0']))['seed.0']!)).toEqual(
				Buffer.from([0x11])
			)
			expect((await store.state.keys.get('session', ['overflow.0']))['overflow.0']).toBeUndefined()

			// Lift limit (free disk space) and verify DB is healthy and writable
			rawDb.exec('PRAGMA max_page_count = 1073741823')
			await store.state.keys.set({ session: { 'after-full.0': sampleSession(0x42) } })
			expect(Buffer.from((await store.state.keys.get('session', ['after-full.0']))['after-full.0']!)).toEqual(
				Buffer.from([0x42])
			)
			const integrity = rawDb.prepare('PRAGMA integrity_check').get() as { integrity_check: string }
			expect(integrity.integrity_check).toBe('ok')

			store.close()
		} finally {
			if (rawDb) {
				if (driver === 'bun:sqlite') {
					;(rawDb as BunSqliteDatabase).close(true)
				} else {
					rawDb.close()
				}
			}

			await removeDb(path)
		}
	})
})

describe('useSqliteAuthState crash safety (SIGKILL / kill -9)', () => {
	const childArgs = (code: string) => (isBun ? ['-e', code] : ['--input-type=module', '-e', code])
	const childEntry = isBun
		? resolve(process.cwd(), 'src/Utils/use-sqlite-auth-state.ts')
		: resolve(process.cwd(), 'lib/Utils/use-sqlite-auth-state.js')
	// CI sets this after it has built lib/, so that these tests fail there instead of being skipped
	const mustRun = process.env.REQUIRE_CRASH_TESTS === 'true'
	const itCrash = mustRun || existsSync(childEntry) ? it : it.skip
	const hasNodeSqlite = nodeSqliteAvailable || (mustRun && !isBun && parseInt(process.versions.node) >= 22)

	const crashDrivers: Array<{ driver: SqliteAuthStateDriver; accountId?: string }> = [
		...(!isBun
			? [{ driver: 'better-sqlite3' as const }, { driver: 'better-sqlite3' as const, accountId: 'acct-1' }]
			: []),
		...(hasNodeSqlite ? [{ driver: 'node:sqlite' as const, accountId: 'acct-1' }] : []),
		...(bunSqliteAvailable ? [{ driver: 'bun:sqlite' as const, accountId: 'acct-1' }] : [])
	]

	itCrash.each(crashDrivers)(
		'survives SIGKILL mid-write without corruption or torn transactions ($driver, accountId=$accountId)',
		async ({ driver, accountId }) => {
			const path = tempDbPath(`sigkill-${driver.replace(':', '-')}-${accountId ?? 'single'}`)
			try {
				const childCode = `
					import { pathToFileURL } from 'url';
					const mod = await import(pathToFileURL(${JSON.stringify(childEntry)}).href);
					const opts = ${JSON.stringify({ dbPath: path, driver, ...(accountId ? { accountId } : {}) })};
					const { state, saveCreds } = await mod.useSqliteAuthState(opts);
					state.creds.advSecretKey = 'before-kill';
					await saveCreds();
					for (let seq = 1; ; seq++) {
						const buf = Buffer.alloc(64);
						buf.writeUInt32BE(seq, 0);
						await state.keys.set({
							session: { 'peer.0': buf },
							'identity-key': { 'peer.0': buf }
						});
						if (seq === 10) process.stdout.write('READY\\n');
					}
				`
				const child = spawn(process.execPath, childArgs(childCode), {
					stdio: ['ignore', 'pipe', 'pipe']
				})

				const exited = new Promise(r => child.once('exit', (_code, signal) => r(signal)))
				await new Promise<void>((resolveReady, rejectReady) => {
					let out = ''
					let err = ''
					child.stdout.on('data', chunk => {
						out += String(chunk)
						if (out.includes('READY')) resolveReady()
					})
					child.stderr.on('data', chunk => {
						err += String(chunk)
					})
					child.once('exit', code => {
						if (!out.includes('READY')) {
							rejectReady(new Error(`child exited before READY (code=${code}): ${err}`))
						}
					})
				})

				// Let the child stay actively mid-write, then kill -9
				await new Promise(r => setTimeout(r, 25))
				child.kill('SIGKILL')
				expect(await exited).toBe('SIGKILL')

				// Reopen and verify integrity + cross-type transaction atomicity
				const reopened = await useSqliteAuthStateBase({
					dbPath: path,
					driver,
					...(accountId ? { accountId } : {})
				})
				expect(reopened.state.creds.advSecretKey).toBe('before-kill')
				const sess = (await reopened.state.keys.get('session', ['peer.0']))['peer.0']
				const idKey = (await reopened.state.keys.get('identity-key', ['peer.0']))['peer.0']
				expect(sess).toBeDefined()
				expect(idKey).toBeDefined()
				const sessSeq = Buffer.from(sess!).readUInt32BE(0)
				const idSeq = Buffer.from(idKey!).readUInt32BE(0)
				expect(sessSeq).toBeGreaterThanOrEqual(10)
				expect(sessSeq).toBe(idSeq)
				reopened.close()

				// Run SQLite integrity_check directly
				const checkIntegrity = async () => {
					if (driver === 'better-sqlite3') {
						const Ctor = await sqliteDriverLoaders['better-sqlite3']()
						const raw = new Ctor(path)
						try {
							return (raw.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check
						} finally {
							raw.close()
						}
					}

					const Ctor = await sqliteDriverLoaders[driver]()
					const raw = new Ctor(path)
					try {
						return (raw.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check
					} finally {
						if (driver === 'bun:sqlite') (raw as BunSqliteDatabase).close(true)
						else raw.close()
					}
				}

				expect(await checkIntegrity()).toBe('ok')
			} finally {
				await removeDb(path)
			}
		},
		15_000
	)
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

	itNodeSqlite('does not close a caller-supplied pre-opened handle when accountId is set', async () => {
		const DatabaseSync = await sqliteDriverLoaders['node:sqlite']()
		const inner = new DatabaseSync(':memory:')
		const close = jest.fn(() => inner.close())
		const database: NodeSqliteDatabase = {
			get isTransaction() {
				return inner.isTransaction
			},
			exec: sql => inner.exec(sql),
			prepare: sql => inner.prepare(sql),
			close
		}

		const a = await useSqliteAuthStateBase({ dbPath: ':memory:', database, accountId: 'a' })
		const b = await useSqliteAuthStateBase({ dbPath: ':memory:', database, accountId: 'b' })
		await a.state.keys.set({ session: { 'p.0': sampleSession(0x01) } })
		await b.state.keys.set({ session: { 'p.0': sampleSession(0x02) } })
		a.close()
		expect(close).not.toHaveBeenCalled()
		expect(Buffer.from((await b.state.keys.get('session', ['p.0']))['p.0']!)).toEqual(Buffer.from([0x02]))
		b.close()
		expect(close).not.toHaveBeenCalled()
		inner.close()
	})
})
