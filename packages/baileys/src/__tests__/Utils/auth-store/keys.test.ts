import { afterEach, beforeEach, describe, expect, it } from '@jest/globals'
import { createHash, randomBytes } from 'crypto'
import P from 'pino'
import { proto } from 'protococktail'
import type { LTHashState, SignalDataSet, SignalDataTypeMap, SignalKeyStore } from '../../../Types'
import { senderKeyFromGo, sessionFromGo } from '../../../Utils/auth-store/records'
import { Curve } from '../../../Utils/crypto'
import { migrateAuthState } from '../../../Utils/migrate-auth-state'
import type { AuthStore, AuthStoreState } from '../../../Utils/open-auth-store'
import { useSqliteAuthState } from '../../../Utils/use-sqlite-auth-state'
import { ALL_DATABASES, dump, fixtureRows, type TestDatabase } from '../../TestUtils/auth-database'
import { pair } from '../../TestUtils/signal-side'

const JID = '111:5@s.whatsapp.net'
const LID = '9111:5@lid'
const GROUP = '120363000000000001@g.us'

const SESSION = sessionFromGo(fixtureRows('whatsmeow_sessions')[0]!.session)
const SENDER_KEY = senderKeyFromGo(fixtureRows('whatsmeow_sender_keys')[0]!.sender_key)

const signalKey = () => Buffer.concat([Buffer.from([5]), randomBytes(32)])
const index = (fill: number) => Buffer.alloc(32, fill).toString('base64')
const syncKey = (timestamp: number) =>
	proto.Message.AppStateSyncKeyData.fromObject({
		keyData: randomBytes(32),
		fingerprint: { rawId: 7, currentIndex: 1, deviceIndexes: [0, 1] },
		timestamp
	})

/** Every type, with IDs that whatsmeow knows and some that it doesn't. */
const everyType = () =>
	({
		'pre-key': { '1': Curve.generateKeyPair(), '16777216': Curve.generateKeyPair() },
		session: {
			'9222_1.7': SESSION,
			'444.0': SESSION,
			'444.0_status': SESSION,
			'333_128.99': SESSION,
			'not an address': SESSION
		},
		'identity-key': { '9222_1.7': signalKey(), '444.0': signalKey(), 'not an address': signalKey() },
		'sender-key': { [`${GROUP}::9222_1::7`]: SENDER_KEY, 'status@broadcast::333::0': SENDER_KEY, other: SENDER_KEY },
		'sender-key-memory': { [GROUP]: { '9222:7@lid': true } },
		'app-state-sync-key': { AAAAAAAB: syncKey(1_700_000_000), 'AAAAAAAB.1': syncKey(1_600_000_000) },
		'app-state-sync-version': {
			regular: {
				version: 2,
				hash: randomBytes(128),
				indexValueMap: { [index(1)]: { valueMac: randomBytes(32) }, [index(2)]: { valueMac: randomBytes(32) } }
			},
			regular_low: { version: 0, hash: Buffer.alloc(128), indexValueMap: {} },
			regular_high: {
				version: 1,
				hash: randomBytes(128),
				indexValueMap: {},
				chatAssignments: { '222@s.whatsapp.net': { agentId: 'agent' } }
			}
		},
		'lid-mapping': { '222': '9222', '9222_reverse': '222' },
		'device-list': { '222': ['0', '7'] },
		tctoken: {
			'9222@lid': { token: randomBytes(16), timestamp: '1700000000', senderTimestamp: 1_700_000_005 },
			// only that we have sent one
			'333@s.whatsapp.net': { token: Buffer.alloc(0), senderTimestamp: 5 }
		},
		'message-secret': {
			[`${GROUP}_9222@lid_M1`]: { secret: randomBytes(32), timestampS: 1, expiresAtS: 2 },
			[`${GROUP}_9222@lid_M%5f2`]: { secret: randomBytes(32) },
			other: { secret: randomBytes(32), timestampS: 3 }
		}
	}) as unknown as { [T in keyof SignalDataTypeMap]: Record<string, SignalDataTypeMap[T]> }

const TYPES = Object.keys(everyType()) as (keyof SignalDataTypeMap)[]

/** Values without what only their class adds, and with a short name for bytes. */
const plain = (value: unknown): unknown => {
	if (value instanceof Uint8Array) return createHash('sha1').update(value).digest('hex')
	if (Array.isArray(value)) return value.map(plain)
	if (value && typeof value === 'object') {
		const isLong = 'toNumber' in value
		if (isLong) return Number(value)
		return Object.fromEntries(Object.entries(value).map(([name, inner]) => [name, plain(inner)]))
	}

	return value
}

const getOne = async <T extends keyof SignalDataTypeMap>(keys: SignalKeyStore, type: T, id: string) =>
	(await keys.get(type, [id]))[id]

const listAll = async (keys: SignalKeyStore, type: keyof SignalDataTypeMap) => {
	const [ids, records]: [string[], Record<string, unknown>] = [[], {}]
	for await (const id of keys.listIds!(type)) ids.push(id)
	for await (const [id, value] of keys.list!(type)) records[id] = value
	return { ids: ids.sort(), records }
}

describe.each(ALL_DATABASES)('keys in %s', (_, makeDatabase) => {
	let database: TestDatabase
	let store: AuthStore
	let account: AuthStoreState
	let keys: SignalKeyStore
	let logs: string

	const open = async () => {
		// without the time and the process ID, which can have any digits in them
		store = await database.openStore(
			P({ level: 'trace', base: null, timestamp: false }, { write: line => void (logs += line) })
		)
		account = await store.account('alice')
		keys = account.state.keys
	}

	beforeEach(async () => {
		logs = ''
		database = await makeDatabase()
		await open()
		pair(account.state.creds, JID, LID)
	})

	afterEach(async () => {
		await store.close()
		await database.drop()
	})

	const countRows = async () =>
		Object.fromEntries(Object.entries(await dump(database)).map(([table, rows]) => [table, rows.length]))

	it('of every type come back, are listed and can be deleted', async () => {
		const data = everyType()
		await keys.set(data)
		for (const type of TYPES) {
			const ids = Object.keys(data[type])
			const read = await keys.get(type, [...ids, 'missing', '__proto__', 'with \0', 'broken \ud800'])
			expect(plain(read)).toEqual(plain(data[type]))
			const listed = await listAll(keys, type)
			expect(listed.ids).toEqual(ids.sort())
			expect(plain(listed.records)).toEqual(plain(data[type]))
		}

		// a new reader finds the same
		await store.close()
		await open()
		for (const type of TYPES) {
			expect(plain(await keys.get(type, Object.keys(data[type])))).toEqual(plain(data[type]))
		}

		const removed: Record<string, Record<string, null>> = {}
		for (const type of TYPES) {
			// opening it added lists of the devices that have a session under a phone number
			const { ids } = await listAll(keys, type)
			removed[type] = Object.fromEntries(ids.map(id => [id, null]))
		}

		await keys.set(removed)
		for (const type of TYPES) expect((await listAll(keys, type)).ids).toEqual([])
		expect(await countRows()).toMatchObject({ whatsmeow_device: 1, whatsmeow_lid_map: 0, baileys_sql_keys: 0 })
	})

	it('are where whatsmeow looks for them', async () => {
		await keys.set(everyType())
		const columns = async (table: string, ...names: string[]) =>
			(await database.query(`SELECT ${names.join(', ')} FROM whatsmeow_${table} ORDER BY ${names.join(', ')}`)).map(
				row =>
					names.map(name =>
						row[name] instanceof Uint8Array ? Buffer.from(row[name]).toString('base64') : String(row[name])
					)
			)
		expect(await columns('pre_keys', 'jid', 'key_id')).toEqual([[JID, '1']])
		expect(await database.query('SELECT key_id FROM whatsmeow_pre_keys WHERE NOT uploaded')).toEqual([])
		expect((await columns('sessions', 'their_id')).flat().sort()).toEqual([
			'333_128:99',
			'444:0',
			'444:0_status',
			'9222_1:7'
		])
		expect((await columns('identity_keys', 'their_id')).flat().sort()).toEqual(['444:0', '9222_1:7'])
		expect(await columns('sender_keys', 'chat_id', 'sender_id')).toEqual([
			[GROUP, '9222_1:7'],
			['status@broadcast', '333:0']
		])
		expect(await columns('app_state_sync_keys', 'key_id', 'timestamp')).toEqual([['AAAAAAAB', '1700000000']])
		// whatsmeow has no row for a version of 0
		expect(await columns('app_state_version', 'name', 'version')).toEqual([
			['regular', '2'],
			['regular_high', '1']
		])
		expect(await columns('app_state_mutation_macs', 'name', 'version', 'index_mac')).toEqual([
			['regular', '2', index(1)],
			['regular', '2', index(2)]
		])
		expect(await columns('lid_map', 'lid', 'pn')).toEqual([['9222', '222']])
		expect(await columns('privacy_tokens', 'our_jid', 'their_jid', 'timestamp', 'sender_timestamp')).toEqual([
			[JID, '9222@lid', '1700000000', '1700000005']
		])
		expect((await columns('message_secrets', 'chat_jid', 'sender_jid', 'message_id')).sort()).toEqual([
			[GROUP, '9222@lid', 'M1'],
			[GROUP, '9222@lid', 'M_2']
		])
	})

	it('can all be cleared, except for the LIDs that every account uses', async () => {
		const other = await store.account('bob')
		pair(other.state.creds, '222:7@s.whatsapp.net', '9222:7@lid')
		await other.state.keys.set(everyType())
		const before = await countRows()
		await keys.set(everyType())
		await keys.clear!()
		expect(await countRows()).toEqual({
			...before,
			whatsmeow_device: 2,
			baileys_sql_accounts: 2
		})
		expect(await getOne(keys, 'lid-mapping', '222')).toBe('9222')
		expect(await getOne(other.state.keys, 'session', '444.0')).toBeDefined()
	})

	it('are listed page by page', async () => {
		const lists = (count: number) =>
			Object.fromEntries(Array.from({ length: count }, (_, i) => [String(i), [String(i)]])) as Record<string, string[]>
		const preKeys = Object.fromEntries(
			Array.from({ length: 2_001 }, (_, i) => {
				const key = randomBytes(32)
				return [String(i + 1), { private: key, public: key }]
			})
		)
		await keys.set({ 'device-list': lists(1_000), 'pre-key': preKeys })
		expect((await listAll(keys, 'device-list')).ids).toHaveLength(1_000)
		expect(new Set((await listAll(keys, 'pre-key')).ids).size).toBe(2_001)
		await keys.set({ 'pre-key': { '16777216': { private: randomBytes(32), public: randomBytes(32) } } })
		expect((await listAll(keys, 'pre-key')).ids).toHaveLength(2_002)
	})

	it('are listed once each while they change', async () => {
		const bob = await store.account('bob')
		pair(bob.state.creds, '222:7@s.whatsapp.net', '9222:7@lid')
		const ids = Array.from({ length: 2100 }, (_, i) => `id-${1000 + i}`)
		const all = Object.fromEntries(ids.map(id => [id, ['0']]))
		await keys.set({ 'device-list': all })
		await bob.state.keys.set({ 'device-list': all })
		const listed: string[] = []
		for await (const id of keys.listIds!('device-list')) {
			listed.push(id)
			// also the last one of a page, where the next page starts
			if (listed.length % 100 === 0) await keys.set({ 'device-list': { [id]: null } })
		}

		expect(listed).toEqual(ids)
		expect((await listAll(bob.state.keys, 'device-list')).ids).toEqual(ids)
		expect((await listAll(keys, 'device-list')).ids).toHaveLength(2079)
	})

	it('are found among many, also with an ID like __proto__, but not with one that no database can have', async () => {
		const ids = [...Array.from({ length: 200 }, (_, i) => `user${i}`), '__proto__']
		await keys.set({ 'device-list': Object.fromEntries(ids.map(id => [id, [id]])) })
		const found = await keys.get('device-list', [...ids, 'user1', 'user1\0', 'user2\ud800', 'missing'])
		expect(Object.entries(found).sort()).toEqual(ids.map(id => [id, [id]]).sort())
	})

	it('of messages are saved under IDs that Postgres can only store escaped, next to others', async () => {
		const [plain, escaped] = [`${GROUP}_9222@lid_M1`, `${GROUP}_9222@lid_M%002`]
		const secrets = { [plain]: { secret: randomBytes(32) }, [escaped]: { secret: randomBytes(32), timestampS: 1 } }
		await keys.set({ 'message-secret': secrets })
		expect(await keys.get('message-secret', [plain, escaped])).toEqual(secrets)
		expect((await listAll(keys, 'message-secret')).ids.sort()).toEqual([escaped, plain])
		await keys.set({ 'message-secret': { [plain]: null, [escaped]: null } })
		expect(await keys.get('message-secret', [plain, escaped])).toEqual({})
	})

	it('rolls back earlier batches when the last pre-key is invalid', async () => {
		const key = Curve.generateKeyPair()
		const preKeys = Object.fromEntries(Array.from({ length: 1_001 }, (_, i) => [String(i + 1), key]))
		preKeys['1001'] = { ...key, private: Buffer.alloc(31) }
		await expect(keys.set({ 'pre-key': preKeys })).rejects.toMatchObject({ message: expect.any(String) })
		expect(await database.query('SELECT key_id FROM whatsmeow_pre_keys')).toEqual([])
	})

	it('cannot be saved before there is a device they belong to', async () => {
		const { state } = await store.account('new')
		await expect(state.keys.set({ 'device-list': { '222': ['0'] } })).rejects.toThrow('after the account was paired')
		expect(await state.keys.get('session', ['222.0'])).toEqual({})
		expect((await listAll(state.keys, 'session')).ids).toEqual([])
		await expect(state.keys.clear!()).resolves.toBeUndefined()
	})

	it('are saved completely or not at all', async () => {
		const good = { 'device-list': { '222': ['0'] } }
		await keys.set(good)
		const before = await dump(database)
		for (const bad of [
			{ session: { '222.0': Buffer.from('no session') } },
			{ 'device-list': { 'with \0': ['0'] } },
			// the database refuses this one, after it has taken others
			{ 'pre-key': { '5': { private: Buffer.alloc(31), public: Buffer.alloc(32) } } }
		] as SignalDataSet[]) {
			// an error of SQLite's own is no `Error` of this Jest environment
			await expect(
				keys.set({ 'device-list': { '222': null }, tctoken: everyType().tctoken, ...bad })
			).rejects.toMatchObject({ message: expect.any(String) })
			expect(await dump(database)).toEqual(before)
		}
	})

	it('that cannot be read are missing or empty, and the log says nothing of them', async () => {
		await keys.set(everyType())
		const secret = 'c2VjcmV0'
		await database.query('UPDATE whatsmeow_sessions SET session = $1 WHERE their_id = $2', [
			Buffer.from(`{"RootKey":"${secret}"`),
			'444:0'
		])
		await database.query('UPDATE whatsmeow_sender_keys SET sender_key = $1 WHERE sender_id = $2', [
			Buffer.from(`{"SenderKeyStates":[{"KeyID":1,"SigningKeyPublic":"${secret}"}]}`),
			'333:0'
		])
		expect(Object.keys(await keys.get('session', ['444.0', '9222_1.7']))).toEqual(['9222_1.7'])
		// not missing: a send has to know that there was one
		expect(await getOne(keys, 'sender-key', 'status@broadcast::333::0')).toHaveLength(0)
		expect(logs).toContain('ignoring a stored key')
		for (const word of [secret, '222', '333', '444', 'status@broadcast']) expect(logs).not.toContain(word)
	})

	describe('for synced settings', () => {
		const readState = () => getOne(keys, 'app-state-sync-version', 'regular')
		const readMacs = async () =>
			(
				await database.query<{ version: number; index_mac: Buffer }>(
					'SELECT version, index_mac FROM whatsmeow_app_state_mutation_macs ORDER BY index_mac'
				)
			).map(row => [Number(row.version), Buffer.from(row.index_mac)[0]])
		const makeState = (version: number, macs: Record<string, Buffer>): LTHashState => ({
			version,
			hash: randomBytes(128),
			indexValueMap: Object.fromEntries(Object.entries(macs).map(([i, valueMac]) => [index(Number(i)), { valueMac }]))
		})

		it('change only the rows that changed', async () => {
			const [one, two, three, newer] = [randomBytes(32), randomBytes(32), randomBytes(32), randomBytes(32)]
			await keys.set({ 'app-state-sync-version': { regular: makeState(1, { 1: one, 2: two, 3: three }) } })
			const next = makeState(2, { 1: one, 2: newer, 4: three })
			await keys.set({ 'app-state-sync-version': { regular: next } })
			expect(plain(await readState())).toEqual(plain(next))
			expect(await readMacs()).toEqual([
				[1, 1],
				[2, 2],
				[2, 4]
			])
		})

		it('use the last value where whatsmeow has several, and leave one', async () => {
			const [old, now, next] = [randomBytes(32), randomBytes(32), randomBytes(32)]
			await keys.set({ 'app-state-sync-version': { regular: makeState(2, { 1: now }) } })
			await database.query('INSERT INTO whatsmeow_app_state_mutation_macs VALUES ($1, $2, 1, $3, $4)', [
				JID,
				'regular',
				Buffer.alloc(32, 1),
				old
			])
			expect((await readState())!.indexValueMap[index(1)]!.valueMac).toEqual(now)
			await keys.set({ 'app-state-sync-version': { regular: makeState(3, { 1: next }) } })
			expect(await readMacs()).toEqual([[3, 1]])
		})

		it('can change completely', async () => {
			const many = (seed: number) =>
				({
					version: seed,
					hash: randomBytes(128),
					indexValueMap: Object.fromEntries(
						Array.from({ length: 1_200 }, (_, i) => {
							const mac = Buffer.alloc(32, seed)
							mac.writeUInt32BE(i)
							return [mac.toString('base64'), { valueMac: randomBytes(32) }]
						})
					)
				}) satisfies LTHashState
			await keys.set({ 'app-state-sync-version': { regular: many(1) } })
			const next = many(2)
			await keys.set({ 'app-state-sync-version': { regular: next } })
			expect(plain(await readState())).toEqual(plain(next))
		})

		it('start again from version 0 and go on from there', async () => {
			await keys.set({ 'app-state-sync-version': { regular: makeState(4, { 1: randomBytes(32) }) } })
			const empty = makeState(0, {})
			await keys.set({ 'app-state-sync-version': { regular: empty } })
			expect(plain(await readState())).toEqual(plain(empty))
			expect(await database.query('SELECT * FROM whatsmeow_app_state_version')).toEqual([])
			const next = makeState(1, { 2: randomBytes(32) })
			await keys.set({ 'app-state-sync-version': { regular: next } })
			expect(plain(await readState())).toEqual(plain(next))
			expect((await listAll(keys, 'app-state-sync-version')).ids).toEqual(['regular'])
		})

		it('forget what only Baileys added once whatsmeow has gone on', async () => {
			const { regular_high: state } = everyType()['app-state-sync-version']
			await keys.set({ 'app-state-sync-version': { regular_high: state! } })
			const read = () => getOne(keys, 'app-state-sync-version', 'regular_high')
			expect(await read()).toHaveProperty('chatAssignments')
			await database.query('UPDATE whatsmeow_app_state_version SET version = 2')
			expect(await read()).not.toHaveProperty('chatAssignments')
		})
	})

	describe('of LIDs', () => {
		it('are one row for both directions', async () => {
			await keys.set({ 'lid-mapping': { '222': '9222' } })
			expect(await keys.get('lid-mapping', ['222', '9222_reverse'])).toEqual({ '222': '9222', '9222_reverse': '222' })
			// a new LID for the number, and a new number for the LID
			await keys.set({ 'lid-mapping': { '222': '9333', '9333_reverse': '222' } })
			await keys.set({ 'lid-mapping': { '333': '9333', '9333_reverse': '333' } })
			expect(await database.query('SELECT lid, pn FROM whatsmeow_lid_map')).toEqual([{ lid: '9333', pn: '333' }])
		})

		it('fail when the database does not keep them', async () => {
			if (database.dialect === 'postgres') return
			await database.query(
				'CREATE TRIGGER ignore_lids BEFORE INSERT ON whatsmeow_lid_map BEGIN SELECT RAISE(IGNORE); END'
			)
			await expect(keys.set({ 'lid-mapping': { '222': '9222' } })).rejects.toThrow('did not keep')
		})

		it('take the number that the LID points back at when several have it', async () => {
			await keys.set({ 'lid-mapping': { '222': '9222', '333': '9222', '444': '9222', '9222_reverse': '333' } })
			expect(await database.query('SELECT lid, pn FROM whatsmeow_lid_map')).toEqual([{ lid: '9222', pn: '333' }])
			// one direction alone replaces nothing that is known
			await keys.set({ 'lid-mapping': { '9222_reverse': '444', '9555_reverse': '555' } })
			expect(await keys.get('lid-mapping', ['9222_reverse', '555'])).toEqual({ '9222_reverse': '333', '555': '9555' })
		})
	})

	describe('under the other JID of a person', () => {
		const PN = '222@s.whatsapp.net'
		beforeEach(() => keys.set({ 'lid-mapping': { '222': '9222' } }))

		it('are found, the newer token first', async () => {
			const [older, newer] = [randomBytes(16), randomBytes(16)]
			await keys.set({
				tctoken: { [PN]: { token: newer, timestamp: '20' }, '9222@lid': { token: older, timestamp: '10' } }
			})
			expect((await getOne(keys, 'tctoken', '9222@lid'))?.token).toEqual(newer)
			expect((await getOne(keys, 'tctoken', PN))?.token).toEqual(newer)
			await keys.set({ tctoken: { [PN]: null } })
			expect(await keys.get('tctoken', [PN, '9222@lid'])).toEqual({})
		})

		it('are found for secrets, unless there is one under the JID asked for', async () => {
			const [byPn, byLid] = [{ secret: randomBytes(32) }, { secret: randomBytes(32) }]
			await keys.set({ 'message-secret': { [`${GROUP}_${PN}_M`]: byPn } })
			expect(await getOne(keys, 'message-secret', `${GROUP}_9222@lid_M`)).toEqual(byPn)
			const dated = { secret: byPn.secret, timestampS: 5, expiresAtS: 9 }
			await keys.set({ 'message-secret': { [`${GROUP}_${PN}_M`]: dated } })
			expect(await getOne(keys, 'message-secret', `${GROUP}_9222@lid_M`)).toEqual(dated)
			await keys.set({ 'message-secret': { [`${GROUP}_${PN}_M`]: byPn } })
			await keys.set({ 'message-secret': { [`${GROUP}_9222@lid_M`]: byLid } })
			expect(await keys.get('message-secret', [`${GROUP}_9222@lid_M`, `${GROUP}_${PN}_M`])).toEqual({
				[`${GROUP}_9222@lid_M`]: byLid,
				[`${GROUP}_${PN}_M`]: byPn
			})
			await keys.set({ 'message-secret': { [`${GROUP}_${PN}_M`]: null } })
			expect((await listAll(keys, 'message-secret')).ids).toEqual([])
		})
	})

	it('are found for secrets when no other JID is known, not even our own', async () => {
		const other = await store.account('without a LID')
		pair(other.state.creds, '777:1@s.whatsapp.net', '')
		const id = `${GROUP}_888@s.whatsapp.net_M`
		const record = { secret: randomBytes(32) }
		await other.state.keys.set({ 'message-secret': { [id]: record } })
		expect(await getOne(other.state.keys, 'message-secret', id)).toEqual(record)
	})

	it('lists the tokens that whatsmeow added in the index', async () => {
		expect(await keys.get('tctoken', ['__index'])).toEqual({})
		await keys.set({ tctoken: { ...everyType().tctoken, __index: { token: Buffer.from('[]') } } })
		await database.query('INSERT INTO whatsmeow_privacy_tokens VALUES ($1, $2, $3, 5, NULL)', [
			JID,
			'444@s.whatsapp.net',
			randomBytes(16)
		])
		const tracked = JSON.parse((await getOne(keys, 'tctoken', '__index'))!.token.toString())
		expect(tracked.sort()).toEqual(['333@s.whatsapp.net', '444@s.whatsapp.net', '9222@lid'])
	})

	it('removes the post-quantum session of a fork when the identity changes', async () => {
		const identity = signalKey()
		await keys.set({
			'identity-key': { '222.0': identity, '333.0': identity },
			session: { '222.0': SESSION, '333.0': SESSION }
		})
		for (const address of ['222:0_pq', '333:0_pq']) {
			await database.query('INSERT INTO whatsmeow_sessions VALUES ($1, $2, $3)', [JID, address, randomBytes(10)])
		}

		// not a session that Baileys knows
		expect((await listAll(keys, 'session')).ids).toEqual(['222.0', '333.0'])
		await keys.set({ 'identity-key': { '222.0': identity, '333.0': signalKey() } })
		expect(await database.query('SELECT their_id FROM whatsmeow_sessions ORDER BY their_id')).toEqual(
			['222:0', '222:0_pq', '333:0'].map(address => ({ their_id: address }))
		)
	})

	it('remembers the highest pre-key ID, even if that key is used up before the credentials are saved', async () => {
		await account.saveCreds()
		await keys.set({ 'pre-key': { '40': Curve.generateKeyPair(), '41': Curve.generateKeyPair() } })
		await keys.set({ 'pre-key': { '41': null } })
		await store.close()
		await open()
		expect(account.state.creds.nextPreKeyId).toBe(42)
	})

	describe('are all there when copied', () => {
		const ALL: SignalDataSet = everyType()
		// each store makes up its own
		delete ALL['sender-key-memory']

		const expectAll = async (copy: SignalKeyStore) => {
			for (const type of TYPES) {
				const ids = Object.keys(ALL[type] ?? {})
				expect(plain(await copy.get(type, ids))).toEqual(plain(ALL[type] ?? {}))
			}
		}

		it('to this store', async () => {
			const other = await useSqliteAuthState({ dbPath: ':memory:' })
			pair(other.state.creds, '555:5@s.whatsapp.net', '9555:5@lid')
			await other.state.keys.set(ALL)
			await store.importAccount('copy', other.state)
			const { state } = await store.account('copy')
			await expectAll(state.keys)
			expect(state.creds.me).toEqual(other.state.creds.me)
			await other.close()
		})

		it('from this store', async () => {
			const other = await useSqliteAuthState({ dbPath: ':memory:' })
			await keys.set(ALL)
			const result = await migrateAuthState({ from: account.state, to: other.state })
			expect(result).toMatchObject({ creds: { copied: true }, verified: true, warnings: [] })
			await expectAll(other.state.keys)
			expect(other.state.creds.me).toEqual(account.state.creds.me)
			await other.close()
		})
	})
})
