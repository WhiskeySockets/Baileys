/** Accounts of one database share what they know about LIDs, but each has its own sessions and keys to move. */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals'
import type { SignalDataSet, SignalKeyStore } from '../../../Types'
import { makeCacheableSignalKeyStore } from '../../../Utils/auth-utils'
import type { WhatsmeowAuthStore } from '../../../Utils/use-whatsmeow-auth-store'
import { senderKeyFromGo, sessionFromGo } from '../../../Utils/whatsmeow-store/records'
import { baileysSide, openInMemory, pair } from '../../TestUtils/signal-side'
import { DATABASES, FIXTURE, fixtureRows, silent, type TestDatabase } from '../../TestUtils/whatsmeow-database'

const { group } = FIXTURE
const ALICE = '111:5@s.whatsapp.net'
const BOB = { pn: '222:7@s.whatsapp.net', lid: '9222:7@lid' }
const [SENDER_KEY, OTHER_SENDER_KEY] = fixtureRows('whatsmeow_sender_keys').map(row =>
	senderKeyFromGo(row.sender_key)
) as [Uint8Array, Uint8Array]
const SESSION = sessionFromGo(fixtureRows('whatsmeow_sessions')[0]!.session)

describe.each(DATABASES)('LIDs in %s', (_, makeDatabase) => {
	let database: TestDatabase
	let store: WhatsmeowAuthStore

	const openAccount = async (user: string, from = store) => {
		const { state, saveCreds } = await from.account(user)
		pair(state.creds, `${user}:5@s.whatsapp.net`, `9${user}:5@lid`)
		await saveCreds()
		return { creds: state.creds, raw: state.keys }
	}

	/** An account with everything that a socket puts around its keys. */
	const openSide = async (user: string) => {
		const { creds, raw } = await openAccount(user)
		return baileysSide(creds, makeCacheableSignalKeyStore(raw, silent).claim!(jest.fn()))
	}

	const underPhoneNumbers = async (jid = ALICE) =>
		(
			await database.query<{ id: string }>(
				'SELECT their_id AS id FROM whatsmeow_sessions WHERE our_jid = $1 UNION ALL ' +
					'SELECT their_id FROM whatsmeow_identity_keys WHERE our_jid = $2 UNION ALL ' +
					'SELECT sender_id FROM whatsmeow_sender_keys WHERE our_jid = $3',
				[jid, jid, jid]
			)
		)
			.map(({ id }) => id)
			.filter(id => !id.includes('_1:'))

	beforeEach(async () => {
		database = await makeDatabase()
		store = await database.openStore()
	})

	afterEach(async () => {
		await store.close()
		await database.drop()
	})

	it('that another account learns break no chats and groups, and are used after the move', async () => {
		const [alice, dave] = [await openSide('111'), await openSide('444')]
		const bob = openInMemory(false, BOB.pn, BOB.lid)
		expect(await bob.decrypt(ALICE, await alice.encrypt(BOB.pn, 'one', await bob.bundle()))).toBe('one')
		expect(await alice.decrypt(BOB.pn, await bob.encrypt(ALICE, 'two'))).toBe('two')
		const { distribution, data } = await bob.encryptGroup(group, 'to all')
		expect(await alice.decryptGroup(group, BOB.pn, { distribution, data })).toBe('to all')

		await dave.repository.lidMapping.storeLIDPNMappings([BOB])
		expect(await dave.repository.lidMapping.getLIDForPN(BOB.pn)).toBe(BOB.lid)
		const next = await alice.encrypt(BOB.pn, 'three')
		expect(next.type).toBe('msg')
		expect(await bob.decrypt(ALICE, next)).toBe('three')
		expect(await alice.decryptGroup(group, BOB.pn, { data: (await bob.encryptGroup(group, 'again')).data })).toBe(
			'again'
		)

		// what a received message with both addresses does
		await alice.repository.lidMapping.storeLIDPNMappings([BOB])
		expect(await alice.repository.migrateSession(BOB.pn, BOB.lid)).toMatchObject({ migrated: 1 })
		expect(await alice.decrypt(BOB.lid, await bob.encrypt(ALICE, 'four'))).toBe('four')
		expect(await alice.decryptGroup(group, BOB.lid, { data: (await bob.encryptGroup(group, 'more')).data })).toBe(
			'more'
		)
		const last = await alice.encrypt(BOB.pn, 'five')
		expect(last.type).toBe('msg')
		expect(await bob.decrypt(ALICE, last)).toBe('five')
		expect(await underPhoneNumbers()).toEqual([])
	})

	it('move the sessions of devices that no list has', async () => {
		const alice = await openSide('111')
		const bob = openInMemory(false, BOB.pn, BOB.lid)
		await alice.keys.set({ 'device-list': { '222': ['0'] } })
		// fills a cache, if there was one
		await alice.keys.get('device-list', ['222'])
		await bob.decrypt(ALICE, await alice.encrypt(BOB.pn, 'one', await bob.bundle()))
		await alice.repository.lidMapping.storeLIDPNMappings([{ pn: '222@s.whatsapp.net', lid: '9222@lid' }])
		expect(await alice.repository.migrateSession('222@s.whatsapp.net', '9222@lid')).toMatchObject({ migrated: 1 })
		expect(await bob.decrypt(ALICE, await alice.encrypt(BOB.pn, 'two'))).toBe('two')
		expect(await underPhoneNumbers()).toEqual([])
	})

	it('leave no outdated sender key in a cache', async () => {
		const { keys } = await openSide('111')
		const [byPn, byLid] = [`${group}::222::7`, `${group}::9222_1::7`]
		await keys.set({ 'sender-key': { [byPn]: OTHER_SENDER_KEY, [byLid]: SENDER_KEY } })
		await keys.get('sender-key', [byPn, byLid])
		await keys.set({ 'lid-mapping': { '222': '9222', '9222_reverse': '222' } })
		const { [byLid]: merged } = await keys.get('sender-key', [byLid])
		expect(Buffer.from(merged!)).toEqual(Buffer.concat([OTHER_SENDER_KEY, SENDER_KEY]))
		expect(await keys.get('sender-key', [byPn])).toEqual({})
	})

	it('can come while a message is decrypted, whose sender key then replaces nothing', async () => {
		const { raw } = await openAccount('111')
		const [byPn, byLid] = [`${group}::222::7`, `${group}::9222_1::7`]
		await raw.set({ 'sender-key': { [byPn]: OTHER_SENDER_KEY, [byLid]: SENDER_KEY } })
		const { [byLid]: before } = await raw.get('sender-key', [byLid])
		await raw.set({ 'lid-mapping': { '222': '9222' } })
		await raw.set({ 'sender-key': { [byLid]: before! } })
		const { [byLid]: merged } = await raw.get('sender-key', [byLid])
		expect(Buffer.from(merged!)).toEqual(Buffer.concat([OTHER_SENDER_KEY, SENDER_KEY]))
		// the next message started with both, so what it saves is all there is
		await raw.set({ 'sender-key': { [byLid]: SENDER_KEY } })
		expect(Buffer.from((await raw.get('sender-key', [byLid]))[byLid]!)).toEqual(Buffer.from(SENDER_KEY))
	})

	it('are read when an account opens, and its rows are moved then', async () => {
		const { raw } = await openAccount('111')
		const session = { '222.0': SESSION, '222.7_status': SESSION, '222_128.99': SESSION, '333.0': SESSION }
		await raw.set({ session, 'sender-key': { [`${group}::222::7`]: SENDER_KEY, [`${group}::333::7`]: SENDER_KEY } })
		const { raw: dave } = await openAccount('444')
		await dave.set({ 'lid-mapping': { '222': '9222', '333': '9333' } })
		expect(await raw.get('lid-mapping', ['222', '9222_reverse'])).toEqual({})
		expect((await underPhoneNumbers()).sort()).toEqual([
			'222:0',
			'222:7',
			'222:7_status',
			'222_128:99',
			'333:0',
			'333:7'
		])
		const { state } = await store.account('111')
		expect(await underPhoneNumbers()).toEqual(['9222_129:99'])
		expect(await state.keys.get('lid-mapping', ['222', '9222_reverse'])).toEqual({
			'222': '9222',
			'9222_reverse': '222'
		})
		expect(
			Object.keys(await state.keys.get('session', ['9222_1.0', '9222_1.7_status', '9222_129.99', '9333_1.0']))
		).toHaveLength(4)
	})
})

const postgres = DATABASES.filter(([name]) => name === 'Postgres')
// on SQLite nobody can save anything during a transaction
if (postgres.length) {
	describe.each(postgres)('LIDs in %s, saved by another account at any moment', (_, makeDatabase) => {
		const SAVES: [string, SignalDataSet][] = [
			['a sender key', { 'sender-key': { [`${group}::222::7`]: SENDER_KEY } }],
			['a session', { session: { '222.7': SESSION } }]
		]
		it.each(SAVES)('while %s is saved, never hide it', async (_, data) => {
			const database = await makeDatabase()
			const other = await database.openStore()
			const { state: dave } = await other.account('dave')
			pair(dave.creds, '444:5@s.whatsapp.net', '9444:5@lid')
			await dave.keys.set({ 'device-list': { '1': ['0'] } })
			let countdown = Infinity
			const statements: string[] = []
			const store = await database.openWithHook(async (sql, when) => {
				if (when === 'before') return
				statements.push(sql.split(' ')[0]!)
				if (--countdown === 0) await dave.keys.set({ 'lid-mapping': { '222': '9222' } })
			})
			const { state: alice } = await store.account('alice')
			pair(alice.creds, ALICE, '9111:5@lid')
			await alice.keys.set({ 'device-list': { '1': ['0'] } })

			/** Looks where Baileys would: under the LID if it is known. */
			const find = async (keys: SignalKeyStore) => {
				const { '222': lid } = await keys.get('lid-mapping', ['222'])
				const user = lid ? `${lid}_1` : '222'
				const { [`${group}::${user}::7`]: senderKey } = await keys.get('sender-key', [`${group}::${user}::7`])
				const { [`${user}.7`]: session } = await keys.get('session', [`${user}.7`])
				return senderKey ?? session
			}

			for (let position = 1; ; position++) {
				await database.query('DELETE FROM whatsmeow_lid_map')
				await alice.keys.clear!()
				countdown = position
				statements.length = 0
				await alice.keys.set(data)
				const isDone = countdown > 0
				countdown = Infinity
				const saved = [...statements]
				expect([position, !!(await find(alice.keys))]).toEqual([position, true])
				if (!isDone) continue
				expect(saved).toEqual(expect.arrayContaining(['BEGIN', 'INSERT', 'COMMIT']))
				expect(position).toBe(saved.length + 1)
				break
			}

			await store.close()
			await other.close()
			await database.drop()
		})
	})
}
