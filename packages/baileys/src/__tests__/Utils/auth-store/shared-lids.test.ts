/** Accounts of one database share what they know about LIDs, but each has its own sessions and keys to move. */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals'
import { randomBytes } from 'crypto'
import { LIDMappingStore } from '../../../Signal/lid-mapping'
import type { SignalKeyStore } from '../../../Types'
import { senderKeyFromGo, sessionFromGo } from '../../../Utils/auth-store/records'
import { addTransactionCapability, makeCacheableSignalKeyStore } from '../../../Utils/auth-utils'
import type { InboundDecryption } from '../../../Utils/inbound-decryption'
import type { AuthStore } from '../../../Utils/open-auth-store'
import { DATABASES, FIXTURE, fixtureRows, silent, type TestDatabase } from '../../TestUtils/auth-database'
import { baileysSide, openInMemory, pair } from '../../TestUtils/signal-side'

const { group } = FIXTURE
const ALICE = '111:5@s.whatsapp.net'
const BOB = { pn: '222:7@s.whatsapp.net', lid: '9222:7@lid' }
const SENDER_KEY = senderKeyFromGo(fixtureRows('whatsmeow_sender_keys')[0]!.sender_key)
const SESSION = sessionFromGo(fixtureRows('whatsmeow_sessions')[0]!.session)

/** With `inbound`, a message brought the pair. */
type Migrate = (pn: string, lid: string, inbound?: InboundDecryption) => Promise<{ migrated: number }>
type Side = Awaited<ReturnType<typeof openAccount>>

const openAccount = async (store: AuthStore, user: string, wrap = (keys: SignalKeyStore) => keys) => {
	const { state, saveCreds, close } = await store.account(user)
	pair(state.creds, `${user}:5@s.whatsapp.net`, `9${user}:5@lid`)
	await saveCreds()
	// everything that a socket puts around its keys
	const keys = wrap(makeCacheableSignalKeyStore(state.keys, silent).claim!(jest.fn()))
	return { ...baileysSide(state.creds, keys), raw: state.keys, close }
}

/** Someone who has a chat and a group with the account, which only knows the phone number. */
const startChat = async (alice: Side, jid = ALICE) => {
	const bob = openInMemory(false, BOB.pn, BOB.lid)
	const toGroup = async (text: string) => ({ data: (await bob.encryptGroup(group, text)).data })
	expect(await bob.decrypt(jid, await alice.encrypt(BOB.pn, 'one', await bob.bundle()))).toBe('one')
	expect(await alice.decrypt(BOB.pn, await bob.encrypt(jid, 'two'))).toBe('two')
	expect(await alice.decryptGroup(group, BOB.pn, await bob.encryptGroup(group, 'to all'))).toBe('to all')
	return { bob, toGroup }
}

const underPhoneNumbers = async (database: TestDatabase, jid = ALICE) =>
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

/** Waits for the sessions, which move as soon as a LID is saved. Group keys follow when they are used. */
const untilSessionsMoved = async (database: TestDatabase) => {
	for (let i = 0; i < 100 && (await underPhoneNumbers(database)).length > 1; i++) {
		await new Promise(resolve => setTimeout(resolve, 10))
	}

	expect(await underPhoneNumbers(database)).toEqual(['222:7'])
	expect(await database.query('SELECT their_id AS id FROM whatsmeow_sessions')).toEqual([{ id: '9222_1:7' }])
}

describe.each(DATABASES)('LIDs in %s', (_, makeDatabase) => {
	let database: TestDatabase
	let store: AuthStore

	beforeEach(async () => {
		database = await makeDatabase()
		store = await database.openStore()
	})

	afterEach(async () => {
		await store.close()
		await database.drop()
	})

	it.each(['a lookup', 'a save', 'a save of what is there already'])(
		'are not replaced by an older one in the cache after %s',
		async action => {
			const isSave = action === 'a save'
			const NEW = { ...BOB, lid: '8222:7@lid' }
			let reach!: () => void
			let resume!: () => void
			const reached = new Promise<void>(resolve => (reach = resolve))
			const resumed = new Promise<void>(resolve => (resume = resolve))
			const wait = () => {
				reach()
				return resumed
			}

			const alice = await openAccount(store, '111', keys => ({
				...keys,
				get: async (type, ids) => {
					const found = await keys.get(type, ids)
					if (type === 'lid-mapping' && !isSave) await wait()
					return found
				},
				set: async data => {
					await keys.set(data)
					if (data['lid-mapping']) await wait()
				}
			}))
			const other = (await openAccount(store, '444')).repository.lidMapping
			const { lidMapping } = alice.repository
			if (!isSave) await other.storeLIDPNMappings([BOB])
			const work = action === 'a lookup' ? lidMapping.getLIDForPN(BOB.pn) : lidMapping.storeLIDPNMappings([BOB])
			await reached
			await other.storeLIDPNMappings([NEW])
			resume()
			await work
			expect(await lidMapping.getLIDForPN(BOB.pn)).toBe(NEW.lid)
			expect(await lidMapping.getPNForLID(NEW.lid)).toBe(NEW.pn)
			expect(await lidMapping.getPNForLID(BOB.lid)).toBeNull()
		}
	)

	// history sync, device queries and `lid-mapping.update` save them without moving anything
	describe.each(['this account', 'another account'])('that %s saves', learner => {
		it.each([
			['the phone number', BOB.pn],
			['the LID', BOB.lid]
		])('break no chats and groups when messages come from %s', async (_, from) => {
			const alice = await openAccount(store, '111')
			const { bob, toGroup } = await startChat(alice)
			const { repository } = learner === 'this account' ? alice : await openAccount(store, '444')
			await repository.lidMapping.storeLIDPNMappings([BOB], { emit: false })

			expect(await alice.decrypt(from, await bob.encrypt(ALICE, 'three'))).toBe('three')
			const answer = await alice.encrypt(from, 'four')
			expect(answer.type).toBe('msg')
			expect(await bob.decrypt(ALICE, answer)).toBe('four')
			expect(await alice.decryptGroup(group, from, await toGroup('again'))).toBe('again')
			expect(await underPhoneNumbers(database)).toEqual([])
			// what a received message with both addresses does
			expect(await alice.repository.migrateSession(BOB.pn, BOB.lid)).toEqual({ migrated: 0, skipped: 0, total: 0 })
			expect((await alice.repository.validateSession(BOB.pn)).exists).toBe(true)
		})

		it('are found by the first question about a session, and by its deletion', async () => {
			const alice = await openAccount(store, '111')
			await startChat(alice)
			const { repository } = learner === 'this account' ? alice : await openAccount(store, '444')
			await repository.lidMapping.storeLIDPNMappings([BOB])
			expect(await alice.repository.validateSession(BOB.lid)).toEqual({ exists: true })
			expect(await alice.repository.getSessionInfo(BOB.pn)).not.toBeNull()
			await alice.repository.deleteSession([BOB.pn])
			expect(await alice.repository.validateSession(BOB.lid)).toMatchObject({ exists: false })
			expect(await database.query('SELECT their_id FROM whatsmeow_sessions')).toEqual([])
		})
	})

	it.each([
		['the account', 'this account'],
		['the account', 'another account'],
		['the store', 'this account']
	])('are in place for whatsmeow once %s is closed, also when %s saved them', async (closed, learner) => {
		const alice = await openAccount(store, '111')
		await startChat(alice)
		const { repository } = learner === 'this account' ? alice : await openAccount(store, '444')
		await repository.lidMapping.storeLIDPNMappings([BOB], { emit: false })
		// also if this process ends here
		await untilSessionsMoved(database)
		await (closed === 'the store' ? store : alice).close()
		expect(await underPhoneNumbers(database)).toEqual([])
		for (const [table, column] of [
			['whatsmeow_sessions', 'their_id'],
			['whatsmeow_identity_keys', 'their_id'],
			['whatsmeow_sender_keys', 'sender_id']
		]) {
			expect(await database.query(`SELECT ${column} AS id FROM ${table}`)).toEqual([{ id: '9222_1:7' }])
		}

		await alice.close()
	})

	it('move no session early to a LID with the identity of someone else', async () => {
		const alice = await openAccount(store, '111')
		const { bob } = await startChat(alice)
		const [dave, erin] = [
			openInMemory(false, BOB.lid, BOB.lid),
			openInMemory(false, '333:7@s.whatsapp.net', '9333:7@lid')
		]
		const { identity } = await dave.bundle()
		await alice.keys.set({
			'identity-key': { '9222_1.7': Buffer.concat([Buffer.from([5]), Buffer.from(identity, 'base64')]) }
		})
		await alice.encrypt('333:7@s.whatsapp.net', 'one', await erin.bundle())

		await alice.repository.lidMapping.storeLIDPNMappings([BOB, { pn: '333:7@s.whatsapp.net', lid: '9333:7@lid' }])
		const readSessions = async () =>
			(await database.query('SELECT their_id AS id FROM whatsmeow_sessions ORDER BY their_id')).map(({ id }) => id)
		// the store does these moves in order
		for (let i = 0; i < 100 && (await readSessions()).includes('333:7'); i++) {
			await new Promise(resolve => setTimeout(resolve, 10))
		}

		expect(await readSessions()).toEqual(['222:7', '9333_1:7'])
		// a message does show whose it is
		expect(await alice.decrypt(BOB.lid, await bob.encrypt(ALICE, 'three'))).toBe('three')
	})

	describe.each([
		['the phone number', '222.7', '9222_1.7', BOB.pn],
		['the LID', '9222_1.7', '222.7', BOB.lid]
	])('keep a session under %s that has no saved identity, not the identity of someone else', (_, id, other, jid) => {
		const start = async () => {
			const alice = await openAccount(store, '111')
			const bob = openInMemory(false, BOB.pn, BOB.lid)
			expect(await bob.decrypt(ALICE, await alice.encrypt(jid, 'one', await bob.bundle()))).toBe('one')
			expect(await alice.decrypt(jid, await bob.encrypt(ALICE, 'two'))).toBe('two')
			const late = await bob.encrypt(ALICE, 'late')
			await alice.keys.set({ 'identity-key': { [id]: null } })
			await alice.keys.set({
				'identity-key': { [other]: Buffer.concat([Buffer.from([5]), randomBytes(32)]) }
			})
			return { alice, bob, late }
		}

		const readRows = async () => [
			await database.query('SELECT their_id AS id FROM whatsmeow_sessions'),
			await database.query('SELECT their_id AS id FROM whatsmeow_identity_keys')
		]

		it('when the account is closed', async () => {
			const { alice, bob, late } = await start()
			// another process learns the LID
			await (await openAccount(await database.openStore(), '444')).keys.set({ 'lid-mapping': { '222': '9222' } })
			await alice.close()
			expect(await readRows()).toEqual([[{ id: '9222_1:7' }], []])
			const again = await openAccount(store, '111')
			expect(await again.decrypt(BOB.lid, await bob.encrypt(ALICE, 'three'))).toBe('three')
			expect(await again.decrypt(BOB.lid, late)).toBe('late')
			expect(await bob.decrypt(ALICE, await again.encrypt(BOB.lid, 'four'))).toBe('four')
			await again.close()
		})

		it('when Baileys moves it', async () => {
			const { alice, bob, late } = await start()
			await alice.repository.lidMapping.storeLIDPNMappings([BOB])
			await alice.repository.migrateSession('222@s.whatsapp.net', '9222@lid')
			expect(await readRows()).toEqual([[{ id: '9222_1:7' }], []])
			expect(await alice.decrypt(BOB.lid, await bob.encrypt(ALICE, 'three'))).toBe('three')
			expect(await alice.decrypt(BOB.lid, late)).toBe('late')
			expect(await bob.decrypt(ALICE, await alice.encrypt(BOB.lid, 'four'))).toBe('four')
			await alice.close()
		})
	})

	it('move a good session over one that nobody can read', async () => {
		const alice = await openAccount(store, '111')
		const { bob } = await startChat(alice)
		await alice.keys.set({ session: { '9222_1.7': SESSION } })
		await database.query('UPDATE whatsmeow_sessions SET session = $1 WHERE their_id = $2', [
			Buffer.from('damaged'),
			'9222_1:7'
		])
		await (await openAccount(await database.openStore(), '444')).keys.set({ 'lid-mapping': { '222': '9222' } })
		await alice.close()
		const again = await openAccount(store, '111')
		expect(await again.decrypt(BOB.lid, await bob.encrypt(ALICE, 'three'))).toBe('three')
		await again.close()
	})

	it('are left to whoever has the account when an earlier one closes', async () => {
		const alice = await openAccount(store, '111')
		await startChat(alice)
		const other = await database.openStore()
		await openAccount(other, '111')
		await (await openAccount(other, '444')).keys.set({ 'lid-mapping': { '222': '9222' } })
		await alice.close()
		await untilSessionsMoved(database)
		await other.close()
		expect(await underPhoneNumbers(database)).toEqual([])
	})

	it('make closing fail when nothing could be moved, and the next try works', async () => {
		let isBroken = false
		const failing = await database.openWithHook(sql => {
			if (isBroken && sql.startsWith('DELETE')) throw new Error('disk full')
		})
		const alice = await openAccount(failing, '111')
		await startChat(alice)
		await alice.keys.set({ 'lid-mapping': { '222': '9222' } })
		isBroken = true
		await expect(alice.close()).rejects.toThrow('disk full')
		expect(await underPhoneNumbers(database)).toHaveLength(3)
		isBroken = false
		await alice.close()
		expect(await underPhoneNumbers(database)).toEqual([])

		const dave = await openAccount(failing, '444')
		await dave.close()
		const again = await openAccount(failing, '111')
		await again.keys.set({ session: { '333.0': SESSION } })
		// A different store learns the LID, so a background move here cannot finish before the failing close.
		await (await openAccount(store, '666')).keys.set({ 'lid-mapping': { '333': '9333' } })
		const carol = await openAccount(failing, '555')
		isBroken = true
		const closing = failing.close()
		await Promise.all([expect(closing).rejects.toThrow('disk full'), carol.close()])
		isBroken = false
		// only the account that could not be closed says so
		await dave.close()
		expect(await underPhoneNumbers(database)).toHaveLength(1)
		await again.close()
		expect(await underPhoneNumbers(database)).toEqual([])
		await failing.close()
	})

	it('make the first message from the LID wait for the first one from the phone number', async () => {
		let gate: Promise<void> | undefined
		const alice = await openAccount(store, '111', keys => ({
			...keys,
			set: async data => {
				if (!data['lid-mapping']) await gate
				await keys.set(data)
			}
		}))
		const bob = openInMemory(false, BOB.pn, BOB.lid)
		const direct = [await bob.encrypt(ALICE, 'one', await alice.bundle()), await bob.encrypt(ALICE, 'two')]
		const toAll = [await bob.encryptGroup(group, 'one'), { data: (await bob.encryptGroup(group, 'two')).data }]
		let open = () => {}

		gate = new Promise(resolve => (open = resolve))
		const early = [
			alice.decrypt(BOB.pn, direct[0]!),
			alice.decryptGroup(group, BOB.pn, { ...toAll[0], data: undefined })
		]
		await new Promise(resolve => setTimeout(resolve, 20))
		await alice.repository.lidMapping.storeLIDPNMappings([BOB])
		const late = [alice.decrypt(BOB.lid, direct[1]!), alice.decryptGroup(group, BOB.lid, toAll[1]!)]
		await new Promise(resolve => setTimeout(resolve, 20))
		open()
		gate = undefined
		expect(await Promise.all([...early, ...late])).toEqual(['one', '', 'two', 'two'])
		// a session of its own for the LID could read them again
		for (const message of direct) await expect(alice.decrypt(BOB.pn, message)).rejects.toThrow()
		expect(await bob.decrypt(ALICE, await alice.encrypt(BOB.pn, 'three'))).toBe('three')
		expect(await underPhoneNumbers(database)).toEqual([])
	})

	it('stay when another account gave them to someone else', async () => {
		const [alice, dave] = [await openAccount(store, '111'), await openAccount(store, '444')]
		const pairs = async () =>
			(await database.query<{ lid: string; pn: string }>('SELECT lid, pn FROM whatsmeow_lid_map ORDER BY lid')).map(
				({ lid, pn }) => [lid, pn]
			)
		await alice.repository.lidMapping.storeLIDPNMappings([BOB])
		await dave.repository.lidMapping.storeLIDPNMappings([{ pn: '333@s.whatsapp.net', lid: '9222@lid' }])
		expect(await alice.keys.get('lid-mapping', ['222', '9222_reverse'])).toEqual({ '9222_reverse': '333' })
		await alice.repository.lidMapping.storeLIDPNMappings([{ pn: '222@s.whatsapp.net', lid: '8222@lid' }])
		expect(await pairs()).toEqual([
			['8222', '222'],
			['9222', '333']
		])
		// what a caller that read them earlier would still ask for
		await alice.raw.claim!(jest.fn()).set({
			'lid-mapping': { '9222_reverse': null, '222': '7222', '7222_reverse': '222', '8222_reverse': null }
		})
		expect(await pairs()).toEqual([
			['7222', '222'],
			['9222', '333']
		])
		await dave.keys.set({ 'lid-mapping': { '333': null, '9222_reverse': null } })
		expect(await pairs()).toEqual([['7222', '222']])
	})

	it.each(['known from a message to the number', 'known from a message from the LID'])(
		'that another account replaced delete nothing of others, %s',
		async source => {
			const [alice, dave] = [await openAccount(store, '111'), await openAccount(store, '444')]
			const { bob, toGroup } = await startChat(alice)
			const carol = openInMemory(false, '333:7@s.whatsapp.net', BOB.lid)
			expect(await alice.decrypt(BOB.lid, await carol.encrypt(ALICE, 'hi', await alice.bundle()))).toBe('hi')
			expect(await alice.decryptGroup(group, BOB.lid, await carol.encryptGroup(group, 'hi'))).toBe('hi')
			const late = await bob.encrypt(ALICE, 'late')

			await dave.repository.lidMapping.storeLIDPNMappings([BOB])
			const { lidMapping } = alice.repository
			if (source.endsWith('number')) await lidMapping.getLIDForPN(BOB.pn)
			else await lidMapping.getPNForLID(BOB.lid)
			const corrected = { pn: BOB.pn, lid: '8222:7@lid' }
			await dave.repository.lidMapping.storeLIDPNMappings([corrected])

			const { data } = await carol.encryptGroup(group, 'again')
			const messages = [
				async () => alice.decrypt(BOB.lid, await carol.encrypt(ALICE, 'again')),
				() => alice.decryptGroup(group, BOB.lid, { data })
			]
			// the first one notices, for the other one too
			if (source.endsWith('LID')) messages.reverse()
			for (const read of messages) expect(await read()).toBe('again')
			await alice.repository.migrateSession(corrected.pn, corrected.lid)
			// what he has moved to his own LID, and she kept hers
			expect(await underPhoneNumbers(database)).toEqual(['222:7'])
			expect(await database.query('SELECT their_id AS id FROM whatsmeow_sessions ORDER BY their_id')).toEqual([
				{ id: '8222_1:7' },
				{ id: '9222_1:7' }
			])
			expect(await alice.decrypt(corrected.lid, late)).toBe('late')
			expect(await alice.decryptGroup(group, corrected.lid, await toGroup('late'))).toBe('late')
			expect(await alice.decrypt(BOB.lid, await carol.encrypt(ALICE, 'end'))).toBe('end')
			expect(await underPhoneNumbers(database)).toEqual([])
		}
	)

	it.each([true, false])('that another account replaced are saved again only for a message (%s)', async isMessage => {
		const [alice, dave] = [await openAccount(store, '111'), await openAccount(store, '444')]
		const { bob } = await startChat(alice)
		// only the move that is asked for
		alice.raw.lidLayout!.onLid = undefined
		await alice.repository.lidMapping.storeLIDPNMappings([BOB])
		await dave.repository.lidMapping.storeLIDPNMappings([{ pn: BOB.pn, lid: '8222@lid' }])
		const migrate: Migrate = alice.repository.migrateSession
		const moved = await migrate(BOB.pn, BOB.lid, isMessage ? { isLeftToNextSocket: () => false } : undefined)
		expect(moved).toMatchObject(isMessage ? { migrated: 1 } : { migrated: 0, skipped: 1 })
		expect(await alice.decrypt(BOB.pn, await bob.encrypt(ALICE, 'three'))).toBe('three')
		expect(await dave.keys.get('lid-mapping', ['222'])).toEqual({ '222': isMessage ? '9222' : '8222' })
	})

	it.each([true, false])('that another account replaces during a move stay (for a message: %s)', async isMessage => {
		const [alice, dave] = [await openAccount(store, '111'), await openAccount(store, '444')]
		const { bob } = await startChat(alice)
		alice.raw.lidLayout!.onLid = undefined
		let release!: () => void
		const held = new Promise<void>(resolve => (release = resolve))
		const message = alice.keys.transactWith({ records: [{ type: 'session', id: '222.7' }] }, () => held)
		await alice.repository.lidMapping.storeLIDPNMappings([BOB])
		const migrate: Migrate = alice.repository.migrateSession
		const move = migrate(BOB.pn, BOB.lid, isMessage ? { isLeftToNextSocket: () => false } : undefined)
		await new Promise(resolve => setTimeout(resolve, 20))
		await dave.repository.lidMapping.storeLIDPNMappings([{ pn: BOB.pn, lid: '8222@lid' }])
		release()
		await message
		expect(await move).toEqual({ migrated: 0, skipped: 1, total: 1 })
		expect(await dave.keys.get('lid-mapping', ['222', '9222_reverse'])).toEqual({ '222': '8222' })
		expect(await alice.decrypt(BOB.pn, await bob.encrypt(ALICE, 'three'))).toBe('three')
	})

	it('from the server are not saved inside a transaction of the app, but given to it', async () => {
		const { state } = await store.account('111')
		pair(state.creds, ALICE, '9111:5@lid')
		const keys = addTransactionCapability(state.keys, silent, { maxCommitRetries: 1, delayBetweenTriesMs: 1 })
		const lidMapping = new LIDMappingStore(keys, silent, async () => [{ pn: '222@s.whatsapp.net', lid: '9222@lid' }])
		const look = () => lidMapping.getLIDForPN(BOB.pn)
		expect(await keys.transaction(look, 'app')).toBe(BOB.lid)
		expect(await keys.get('lid-mapping', ['222'])).toEqual({})
		expect(await look()).toBe(BOB.lid)
		expect(await keys.get('lid-mapping', ['222'])).toEqual({ '222': '9222' })
	})

	it('that change at every look end a message with an error', async () => {
		const alice = await openAccount(store, '111')
		const { bob } = await startChat(alice)
		const message = await bob.encrypt(ALICE, 'three')
		// as if the pair was replaced again each time
		const search = jest.spyOn(alice.repository.lidMapping, 'getLIDForPN').mockResolvedValue(BOB.lid)
		await expect(alice.decrypt(BOB.pn, message)).rejects.toThrow('keep changing the LID')
		await expect(alice.decryptGroup(group, BOB.pn, { data: message.data })).rejects.toThrow('keep changing the LID')
		search.mockRestore()
		expect(await alice.decrypt(BOB.pn, message)).toBe('three')
	})

	it('of an account are in place in another that closes before the store', async () => {
		const alice = await openAccount(store, '111')
		await startChat(alice)
		const { state, saveCreds, close } = await store.account('444')
		pair(state.creds, '444:5@s.whatsapp.net', '9444:5@lid')
		await Promise.all([saveCreds(), state.keys.set({ 'lid-mapping': { '222': '9222' } }), alice.close(), close()])
		expect(await underPhoneNumbers(database)).toEqual([])
	})

	it('give each account its own error when the store cannot move their keys', async () => {
		let isBroken = false
		const failing = await database.openWithHook(sql => {
			if (isBroken && sql.startsWith('DELETE')) throw new Error(sql.includes('sender_keys') ? 'groups' : 'chats')
		})
		const [alice, dave] = [await openAccount(failing, '111'), await openAccount(failing, '444')]
		await alice.keys.set({ session: { '222.7': SESSION } })
		await dave.keys.set({ 'sender-key': { [`${group}::222::7`]: SENDER_KEY }, 'lid-mapping': { '222': '9222' } })
		isBroken = true
		const closings = [failing.close(), alice.close(), dave.close()]
		const errors = (await Promise.allSettled(closings)).map(result => (result as PromiseRejectedResult).reason.message)
		expect(errors).toEqual(['chats', 'chats', 'groups'])
	})

	it('stay when another account saved them while this one was saving its own', async () => {
		const other: { save?: () => Promise<void> } = {}
		const alice = await openAccount(store, '111', keys => ({
			...keys,
			set: async data => {
				await other.save?.()
				await keys.set(data)
			}
		}))
		const dave = await openAccount(store, '444')
		const pair = (pn: string, lid: string) => ({ pn: `${pn}@s.whatsapp.net`, lid: `${lid}@lid` })
		await alice.repository.lidMapping.storeLIDPNMappings([pair('222', '9222'), pair('333', '9333')])
		other.save = () => dave.repository.lidMapping.storeLIDPNMappings([pair('333', '9222')])
		await alice.repository.lidMapping.storeLIDPNMappings([pair('222', '9333')])
		expect(await database.query('SELECT lid, pn FROM whatsmeow_lid_map ORDER BY lid')).toEqual([
			{ lid: '9222', pn: '333' },
			{ lid: '9333', pn: '222' }
		])
	})

	it('are not saved inside a transaction of someone else, which can still fail', async () => {
		const alice = await openAccount(store, '111')
		const { bob } = await startChat(alice)
		const { lidMapping } = alice.repository
		await expect(alice.keys.transaction(() => lidMapping.storeLIDPNMappings([BOB]), 'app')).rejects.toThrow(
			'inside a key store transaction'
		)
		expect(await lidMapping.getLIDForPN(BOB.pn)).toBeNull()
		await lidMapping.storeLIDPNMappings([BOB])
		expect(await alice.decrypt(BOB.lid, await bob.encrypt(ALICE, 'three'))).toBe('three')
	})

	it('of one account are in place for all others when the store closes at once', async () => {
		const alice = await openAccount(store, '111')
		await startChat(alice)
		const { state, saveCreds } = await store.account('444')
		pair(state.creds, '444:5@s.whatsapp.net', '9444:5@lid')
		await Promise.all([saveCreds(), state.keys.set({ 'lid-mapping': { '222': '9222' } }), store.close()])
		expect(await underPhoneNumbers(database)).toEqual([])
	})

	it.each(['first', 'last'])('of one account are in place when another closes %s, with the store', async position => {
		const alice = await openAccount(store, '111')
		await startChat(alice)
		const { state, saveCreds } = await store.account('444')
		pair(state.creds, '444:5@s.whatsapp.net', '9444:5@lid')
		const early = position === 'first' ? alice.close() : undefined
		const saving = [saveCreds(), state.keys.set({ 'lid-mapping': { '222': '9222' } }), store.close()]
		await Promise.all([early, ...saving, alice.close()])
		expect(await underPhoneNumbers(database)).toEqual([])
	})

	it('are in place when an account and its store close at the same time', async () => {
		const alice = await openAccount(store, '111')
		await startChat(alice)
		await alice.keys.set({ 'lid-mapping': { '222': '9222' } })
		const closings = [alice.close(), store.close(), store.close()]
		await closings[2]
		expect(await underPhoneNumbers(database)).toEqual([])
		await Promise.all(closings)
	})

	it.each(['this account', 'another account'])(
		'that %s saves while messages are handled lose no progress',
		async learner => {
			let gate: Promise<void> | undefined
			const alice = await openAccount(store, '111', keys => ({
				...keys,
				set: async data => {
					if (!data['lid-mapping']) await gate
					await keys.set(data)
				}
			}))
			const { bob, toGroup } = await startChat(alice)
			const { repository } = learner === 'this account' ? alice : await openAccount(store, '444')
			const direct = [await bob.encrypt(ALICE, 'three'), await bob.encrypt(ALICE, 'four')]
			const toAll = [await toGroup('three'), await toGroup('four')]

			let open = () => {}

			gate = new Promise(resolve => (open = resolve))
			// The first of each has read its keys, and can't save them yet. The second waits for it.
			const early = [
				alice.decrypt(BOB.pn, direct[0]!),
				alice.encrypt(BOB.pn, 'five'),
				alice.encrypt(BOB.pn, 'six'),
				alice.decryptGroup(group, BOB.pn, toAll[0]!)
			] as const
			await new Promise(resolve => setTimeout(resolve, 20))
			await repository.lidMapping.storeLIDPNMappings([BOB])
			const late = [
				alice.decrypt(BOB.lid, direct[1]!),
				alice.encrypt(BOB.lid, 'seven'),
				alice.decryptGroup(group, BOB.lid, toAll[1]!)
			] as const
			await new Promise(resolve => setTimeout(resolve, 20))
			open()
			gate = undefined

			expect([await early[0], await late[0], await early[3], await late[2]]).toEqual(['three', 'four', 'three', 'four'])
			// with a key that was used twice, the second message could not be read
			const sent = [await early[1], await early[2], await late[1]]
			expect(await Promise.all(sent.map(message => bob.decrypt(ALICE, message)))).toEqual(['five', 'six', 'seven'])
			for (const from of [BOB.pn, BOB.lid]) {
				for (const message of direct) await expect(alice.decrypt(from, message)).rejects.toThrow()
				for (const message of toAll) await expect(alice.decryptGroup(group, from, message)).rejects.toThrow()
			}

			expect(await underPhoneNumbers(database)).toEqual([])
		}
	)

	it('are noticed when they come between the search for them and the lock', async () => {
		const alice = await openAccount(store, '111')
		const { bob, toGroup } = await startChat(alice)
		const { lidMapping } = alice.repository
		await lidMapping.storeLIDPNMappings([BOB])
		expect(await alice.decrypt(BOB.lid, await bob.encrypt(ALICE, 'three'))).toBe('three')
		expect(await alice.decryptGroup(group, BOB.lid, await toGroup('three'))).toBe('three')

		// both looked before the pair was saved, and everything has moved since
		const search = jest.spyOn(lidMapping, 'getLIDForPN')
		search.mockResolvedValueOnce(null)
		expect(await bob.decrypt(ALICE, await alice.encrypt(BOB.pn, 'four'))).toBe('four')
		search.mockResolvedValueOnce(null)
		expect(await alice.decryptGroup(group, BOB.pn, await toGroup('four'))).toBe('four')
		expect(await underPhoneNumbers(database)).toEqual([])
	})

	it('move the sessions of devices that no list has', async () => {
		const alice = await openAccount(store, '111')
		await alice.keys.set({ 'device-list': { '222': ['0'] } })
		const { bob } = await startChat(alice)
		await alice.repository.migrateSession('222@s.whatsapp.net', '9222@lid')
		// the pair is saved with the move, or nobody would find the session
		expect(await bob.decrypt(ALICE, await alice.encrypt(BOB.pn, 'three'))).toBe('three')
		expect(await alice.repository.lidMapping.getPNForLID(BOB.lid)).toBe(BOB.pn)
	})

	it('are forgotten by all accounts that are open when one of them saves another', async () => {
		const [alice, dave] = [await openAccount(store, '111'), await openAccount(store, '444')]
		await alice.repository.lidMapping.storeLIDPNMappings([BOB])
		await dave.repository.lidMapping.storeLIDPNMappings([{ pn: BOB.pn, lid: '8222:7@lid' }])
		expect(await alice.repository.lidMapping.getLIDForPN(BOB.pn)).toBe('8222:7@lid')
		expect(await alice.repository.lidMapping.getPNForLID(BOB.lid)).toBeNull()
		await dave.repository.lidMapping.storeLIDPNMappings([{ pn: '333:7@s.whatsapp.net', lid: '8222:7@lid' }])
		expect(await alice.repository.lidMapping.getPNForLID('8222:7@lid')).toBe('333:7@s.whatsapp.net')
	})

	it.each([
		['the LID', '9222_1:7'],
		['the phone number', '222:7']
	])('keep the sender key that can be read when the one of %s cannot', async (_, damaged) => {
		const alice = await openAccount(store, '111')
		const { toGroup } = await startChat(alice)
		await alice.close()
		const copy = (from: string, to: string) =>
			database.query(
				`INSERT INTO whatsmeow_sender_keys SELECT our_jid, chat_id, '${to}', sender_key FROM whatsmeow_sender_keys WHERE sender_id = '${from}'`
			)
		await copy('222:7', '9222_1:7')
		await database.query('UPDATE whatsmeow_sender_keys SET sender_key = $1 WHERE sender_id = $2', [
			Buffer.from('damaged'),
			damaged
		])
		await database.query("INSERT INTO whatsmeow_lid_map (lid, pn) VALUES ('9222', '222')")
		const again = await openAccount(store, '111')
		expect(await again.decryptGroup(group, BOB.lid, await toGroup('two'))).toBe('two')
	})

	it('make one sender key of two', async () => {
		const alice = await openAccount(store, '111')
		const { toGroup } = await startChat(alice)
		// from messages that had only the LID, with a new key
		const again = openInMemory(false, BOB.pn, BOB.lid)
		expect(await alice.decryptGroup(group, BOB.lid, await again.encryptGroup(group, 'new key'))).toBe('new key')
		const late = await toGroup('late')
		await alice.repository.lidMapping.storeLIDPNMappings([BOB])
		expect(await alice.decryptGroup(group, BOB.pn, late)).toBe('late')
		const { data } = await again.encryptGroup(group, 'next')
		expect(await alice.decryptGroup(group, BOB.lid, { data })).toBe('next')
	})

	it('are used by an account that has just been paired, for all it saved at once', async () => {
		const { state } = await store.account('new')
		pair(state.creds, ALICE, '9111:5@lid')
		await Promise.all([
			state.keys.set({ session: { '222.7': SESSION } }),
			state.keys.set({ session: { '333.7': SESSION } })
		])
		const { repository } = baileysSide(state.creds, state.keys.claim!(jest.fn()))
		await repository.lidMapping.storeLIDPNMappings([BOB, { pn: '333@s.whatsapp.net', lid: '9333@lid' }])
		expect(await repository.validateSession(BOB.lid)).toEqual({ exists: true })
		expect(await repository.validateSession('9333:7@lid')).toEqual({ exists: true })
	})

	it('show the newer of two tokens, also behind a cache', async () => {
		const { keys } = await openAccount(store, '111')
		const token = (timestamp: string) => ({ token: Buffer.from(timestamp), timestamp })
		await keys.set({ 'lid-mapping': { '222': '9222' }, tctoken: { '9222@lid': token('10') } })
		expect(await keys.get('tctoken', ['9222@lid'])).toEqual({ '9222@lid': token('10') })
		await keys.set({ tctoken: { '222@s.whatsapp.net': token('20') } })
		expect(await keys.get('tctoken', ['9222@lid'])).toEqual({ '9222@lid': token('20') })
	})

	it('move a session together with its identity when an account opens', async () => {
		const alice = await openAccount(store, '111')
		const { bob } = await startChat(alice)
		await alice.close()
		const readIdentities = () =>
			database.query<{ id: string; identity: Uint8Array }>(
				'SELECT their_id AS id, identity FROM whatsmeow_identity_keys ORDER BY their_id'
			)
		const { identity } = (await readIdentities())[0]!
		await database.query('INSERT INTO whatsmeow_identity_keys (our_jid, their_id, identity) VALUES ($1, $2, $3)', [
			ALICE,
			'9222_1:7',
			Buffer.alloc(32, 7)
		])
		await database.query("INSERT INTO whatsmeow_lid_map (lid, pn) VALUES ('9222', '222')")
		const again = await openAccount(store, '111')
		const [moved, ...others] = await readIdentities()
		expect(others).toEqual([])
		expect([moved!.id, Buffer.from(moved!.identity)]).toEqual(['9222_1:7', Buffer.from(identity)])
		expect(await again.decrypt(BOB.lid, await bob.encrypt(ALICE, 'three'))).toBe('three')
	})

	it('keep the session under the LID with its identity when an account opens', async () => {
		const alice = await openAccount(store, '111')
		await startChat(alice)
		await alice.close()
		const later = Buffer.alloc(32, 7)
		await database.query(
			"INSERT INTO whatsmeow_sessions (our_jid, their_id, session) SELECT our_jid, '9222_1:7', session FROM whatsmeow_sessions"
		)
		await database.query('INSERT INTO whatsmeow_identity_keys (our_jid, their_id, identity) VALUES ($1, $2, $3)', [
			ALICE,
			'9222_1:7',
			later
		])
		await database.query("INSERT INTO whatsmeow_lid_map (lid, pn) VALUES ('9222', '222')")
		await openAccount(store, '111')
		const identities = await database.query<{ identity: Uint8Array }>('SELECT identity FROM whatsmeow_identity_keys')
		expect(identities.map(({ identity }) => Buffer.from(identity))).toEqual([later])
	})

	it('leave a device only sessions of one identity when an account opens', async () => {
		const alice = await openAccount(store, '111')
		await alice.close()
		const { session } = fixtureRows('whatsmeow_sessions')[0]!
		const addresses = [
			// a chat under the phone number, and only status messages under the LID
			...['222:1', '9222_1:1_status'],
			// the other way round
			...['222:2_status', '9222_1:2'],
			// only status messages, only under the phone number
			'222:3_status',
			// a chat under both
			...['222:4', '222:4_status', '9222_1:4']
		]
		for (const address of addresses) {
			await database.query('INSERT INTO whatsmeow_sessions (our_jid, their_id, session) VALUES ($1, $2, $3)', [
				ALICE,
				address,
				session
			])
		}

		const [byPn, byLid] = [Buffer.alloc(32, 1), Buffer.alloc(32, 2)]
		for (const device of [1, 2, 3, 4]) {
			for (const [address, identity] of [
				[`222:${device}`, byPn],
				[`9222_1:${device}`, byLid]
			]) {
				await database.query('INSERT INTO whatsmeow_identity_keys (our_jid, their_id, identity) VALUES ($1, $2, $3)', [
					ALICE,
					address,
					identity
				])
			}
		}

		await database.query("INSERT INTO whatsmeow_lid_map (lid, pn) VALUES ('9222', '222')")
		await store.account('111')
		const sessions = await database.query<{ id: string }>('SELECT their_id AS id FROM whatsmeow_sessions')
		expect(sessions.map(({ id }) => id).sort()).toEqual(['9222_1:1', '9222_1:2', '9222_1:3_status', '9222_1:4'])
		const identities = await database.query<{ id: string; identity: Uint8Array }>(
			'SELECT their_id AS id, identity FROM whatsmeow_identity_keys ORDER BY their_id'
		)
		expect(identities.map(({ id, identity }) => [id, Buffer.from(identity)])).toEqual([
			['9222_1:1', byPn],
			['9222_1:2', byLid],
			['9222_1:3', byPn],
			['9222_1:4', byLid]
		])
	})

	it.each([
		['no identity', []],
		['an identity of its own', ['9222_129:99']]
	])('use the identity of the address that has the session of device 99, with %s under the LID', async (_, others) => {
		const alice = await openAccount(store, '111')
		await alice.close()
		const { session } = fixtureRows('whatsmeow_sessions')[0]!
		await database.query("INSERT INTO whatsmeow_sessions (our_jid, their_id, session) VALUES ($1, '222:99', $2)", [
			ALICE,
			session
		])
		for (const [i, address] of ['222:99', '222_128:99', ...others].entries()) {
			await database.query('INSERT INTO whatsmeow_identity_keys (our_jid, their_id, identity) VALUES ($1, $2, $3)', [
				ALICE,
				address,
				Buffer.alloc(32, i + 1)
			])
		}

		await database.query("INSERT INTO whatsmeow_lid_map (lid, pn) VALUES ('9222', '222')")
		await store.account('111')
		expect(await database.query('SELECT their_id AS id FROM whatsmeow_sessions')).toEqual([{ id: '9222_129:99' }])
		const rows = await database.query<{ id: string; identity: Uint8Array }>(
			'SELECT their_id AS id, identity FROM whatsmeow_identity_keys'
		)
		expect(rows.map(({ id, identity }) => [id, Buffer.from(identity)])).toEqual([['9222_129:99', Buffer.alloc(32, 1)]])
	})

	it.each([
		['alone', ['222:99'], '222:99'],
		['next to one with it', ['222:99', '222_128:99'], '222_128:99']
	])('find device 99 without the mark of a hosted one, %s', async (_, addresses, expected) => {
		const alice = await openAccount(store, '111')
		await alice.close()
		const identities = new Map(addresses.map((address, i) => [address, Buffer.alloc(32, i + 1)]))
		const { session } = fixtureRows('whatsmeow_sessions')[0]!
		for (const [address, identity] of identities) {
			await database.query('INSERT INTO whatsmeow_sessions (our_jid, their_id, session) VALUES ($1, $2, $3)', [
				ALICE,
				address,
				session
			])
			await database.query('INSERT INTO whatsmeow_identity_keys (our_jid, their_id, identity) VALUES ($1, $2, $3)', [
				ALICE,
				address,
				identity
			])
		}

		await database.query("INSERT INTO whatsmeow_lid_map (lid, pn) VALUES ('9222', '222')")
		const { state } = await store.account('111')
		expect(Object.keys(await state.keys.get('session', ['9222_129.99']))).toHaveLength(1)
		const rows = await database.query<{ id: string; identity: Uint8Array }>(
			'SELECT their_id AS id, identity FROM whatsmeow_identity_keys'
		)
		expect(rows.map(({ id, identity }) => [id, Buffer.from(identity)])).toEqual([
			['9222_129:99', identities.get(expected)]
		])
	})

	it('are read when an account opens, and its rows are moved then', async () => {
		const { raw } = await openAccount(store, '111')
		// the socket is gone, and a script goes on with the state
		const { state: before } = await store.account('111')
		const session = { '222.0': SESSION, '222.7_status': SESSION, '222_128.99': SESSION, '333.0': SESSION }
		await before.keys.set({
			session,
			'sender-key': {
				[`${group}::222::7`]: SENDER_KEY,
				[`${group}::333::7`]: SENDER_KEY,
				[`${group}::444::7`]: SENDER_KEY
			}
		})
		await expect(raw.set({ session })).rejects.toThrow()
		const dave = await openAccount(store, '555')
		await dave.keys.set({ 'lid-mapping': { '222': '9222', '333': '9333' } })
		expect((await underPhoneNumbers(database)).sort()).toEqual([
			'222:0',
			'222:7',
			'222:7_status',
			'222_128:99',
			'333:0',
			'333:7',
			'444:7'
		])
		const { state } = await store.account('111')
		expect((await underPhoneNumbers(database)).sort()).toEqual(['444:7', '9222_129:99'])
		expect(state.keys.lidLayout).toEqual({ sessions: new Map(), senderKeys: new Set(['444.7']) })
		expect(
			Object.keys(await state.keys.get('session', ['9222_1.0', '9222_1.7_status', '9222_129.99', '9333_1.0']))
		).toHaveLength(4)
	})
})

const postgres = DATABASES.filter(([name]) => name === 'Postgres')
// on SQLite nobody can save anything during a transaction
if (postgres.length) {
	describe.each(postgres)('LIDs in %s, saved by another account at any moment', (_, makeDatabase) => {
		let database: TestDatabase
		let other: AuthStore
		let store: AuthStore
		let dave: Side
		let onStatement: ((sql: string) => Promise<void>) | undefined

		beforeEach(async () => {
			database = await makeDatabase()
			other = await database.openStore()
			dave = await openAccount(other, '444')
			store = await database.openWithHook(async (sql, when) => {
				if (when === 'before') await onStatement?.(sql)
			})
		})

		afterEach(async () => {
			onStatement = undefined
			await store.close()
			await other.close()
			await database.drop()
		})

		it('hide nothing from an account that is saving messages meanwhile', async () => {
			const interrupted = new Set<string>()
			for (let position = 1; ; position++) {
				await database.query('DELETE FROM whatsmeow_lid_map')
				const user = `111${position}`
				const jid = `${user}:5@s.whatsapp.net`
				const alice = await openAccount(store, user)
				const { bob, toGroup } = await startChat(alice, jid)
				let count = 0
				onStatement = async sql => {
					if (++count !== position) return
					interrupted.add(sql)
					await dave.keys.set({ 'lid-mapping': { '222': '9222' } })
				}

				const read = await Promise.all([
					alice.decrypt(BOB.pn, await bob.encrypt(jid, 'three')),
					alice.decryptGroup(group, BOB.pn, await toGroup('three'))
				])
				onStatement = undefined
				expect([position, ...read]).toEqual([position, 'three', 'three'])
				if (count < position) break

				expect(await alice.decrypt(BOB.lid, await bob.encrypt(jid, 'four'))).toBe('four')
				expect(await alice.decryptGroup(group, BOB.lid, await toGroup('four'))).toBe('four')
				expect(await underPhoneNumbers(database, jid)).toEqual([])
			}

			for (const table of ['whatsmeow_sessions', 'whatsmeow_sender_keys']) {
				expect([...interrupted]).toContainEqual(expect.stringContaining(`INSERT INTO ${table}`))
			}
		})

		it('cannot change while the rows of an account move to them', async () => {
			await openAccount(store, '111')
			const { state } = await store.account('111')
			await state.keys.set({ session: { '222.7': SESSION } })
			await dave.keys.set({ 'lid-mapping': { '222': '9222' } })
			let changing: Promise<unknown> | undefined
			onStatement = async sql => {
				if (changing || !sql.startsWith('INSERT INTO whatsmeow_sessions')) return
				changing = database.query(
					"SET LOCAL lock_timeout = '100ms'; UPDATE whatsmeow_lid_map SET lid = '9999' WHERE pn = '222'"
				)
				await changing.catch(() => {})
			}

			await store.account('111')
			// 55P03: it had to wait for a lock
			await expect(changing).rejects.toMatchObject({ code: '55P03' })
			expect(await database.query('SELECT their_id FROM whatsmeow_sessions')).toEqual([{ their_id: '9222_1:7' }])
		})

		it('are saved in a new attempt when whatsmeow locks the same rows in another order', async () => {
			const { keys } = await openAccount(store, '111')
			await keys.set({ 'lid-mapping': { '222': '9222', '333': '9333' } })
			const { Pool } = (await import('pg')).default
			const pool = new Pool({ connectionString: database.address })
			// dropping the database can cut its connections, as `end()` doesn't wait until Postgres has closed them
			pool.on('error', () => {})
			const go = await pool.connect()
			const lock = (lid: string) => go.query('UPDATE whatsmeow_lid_map SET pn = pn WHERE lid = $1', [lid])
			// so that Postgres never ends this side, also when both have waited for about as long; only a superuser may set it
			await go.query(
				"SELECT set_config('deadlock_timeout', '20s', false) FROM pg_roles WHERE rolname = current_user AND rolsuper"
			)
			await go.query('BEGIN')
			await lock('9333')
			let attempts = 0
			onStatement = async sql => {
				if (sql.includes('FROM whatsmeow_lid_map') && sql.includes('FOR UPDATE')) attempts++
			}

			// has the first row and waits for the second
			const saving = keys.set({ 'lid-mapping': { '222': '8222', '9222_reverse': null, '333': '9333' } })
			const waiting =
				"SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%whatsmeow_lid_map%'"
			while (!(await pool.query(waiting)).rows.length) await new Promise(resolve => setTimeout(resolve, 10))
			// waits for the first, and Postgres ends the transaction that has been waiting for longer
			await lock('9222')
			await go.query('COMMIT')
			await saving
			expect(attempts).toBeGreaterThan(2)
			go.release()
			await pool.end()
			expect(await database.query('SELECT lid, pn FROM whatsmeow_lid_map ORDER BY lid')).toEqual([
				{ lid: '8222', pn: '222' },
				{ lid: '9333', pn: '333' }
			])
		})

		it('are in place when the store closes just before they are saved', async () => {
			const alice = await openAccount(store, '111')
			await startChat(alice)
			const { keys } = await openAccount(store, '555')
			let release = () => {}

			const paused = new Promise<void>(resolve => {
				onStatement = async sql => {
					if (sql !== 'COMMIT' && !sql.includes('INSERT INTO whatsmeow_lid_map')) return
					onStatement = undefined
					const gate = new Promise<void>(open => (release = open))
					resolve()
					await gate
				}
			})
			const saving = keys.set({ 'lid-mapping': { '222': '9222' } })
			await paused
			const closing = store.close()
			await new Promise(resolve => setTimeout(resolve, 50))
			release()
			await Promise.all([saving, closing])
			expect(await underPhoneNumbers(database)).toEqual([])
		})

		it.each(['alone', 'with the store'])('are in place when an account closes %s before they are saved', async how => {
			const alice = await openAccount(store, '111')
			await startChat(alice)
			const { keys } = await openAccount(store, '555')
			let release = () => {}

			const gate = new Promise<void>(open => (release = open))
			const paused = new Promise<void>(resolve => {
				onStatement = async sql => {
					if (sql !== 'COMMIT' && !sql.includes('INSERT INTO whatsmeow_lid_map')) return
					onStatement = undefined
					resolve()
					await gate
				}
			})
			const saving = keys.set({ 'lid-mapping': { '222': '9222' } })
			await paused
			const closing = [alice.close(), how === 'alone' ? undefined : store.close()]
			await new Promise(resolve => setTimeout(resolve, 50))
			release()
			await Promise.all([...closing, saving])
			expect(await underPhoneNumbers(database)).toEqual([])
		})

		it('and accounts are gone when the store has closed while it deletes one', async () => {
			await (await openAccount(store, '111')).close()
			onStatement = async sql => {
				if (sql.startsWith('DELETE')) await new Promise(resolve => setTimeout(resolve, 50))
			}

			const deleting = store.deleteAccount('111')
			await store.close()
			expect(await database.query("SELECT jid FROM whatsmeow_device WHERE jid LIKE '111%'")).toEqual([])
			expect(await deleting).toBe(true)
		})

		it('and accounts are left alone by a store that closes while it opens one', async () => {
			const alice = await openAccount(other, '111')
			let closing: Promise<void> | undefined
			onStatement = async sql => {
				if (/^UPDATE baileys_sql_accounts SET .*owner = /.test(sql)) closing ??= store.close()
			}

			await expect(store.account('111')).rejects.toThrow('closed')
			await closing
			await alice.keys.set({ 'device-list': { '1': ['0'] } })
		})

		it('and a closed store do not end before an account that has just been taken over is there', async () => {
			await openAccount(store, '111')
			let closing: Promise<void> | undefined
			const order: string[] = []
			onStatement = async sql => {
				if (sql !== 'COMMIT' || closing) return
				closing = store.close().then(() => void order.push('closed'))
				await new Promise(resolve => setTimeout(resolve, 50))
			}

			const { state } = await store.account('111')
			order.push('opened')
			await closing
			expect(order).toEqual(['opened', 'closed'])
			await expect(state.keys.get('session', ['1.0'])).rejects.toThrow('closed')
		})

		it('are replaced when they differ from the ones that are saved last', async () => {
			const { keys } = await openAccount(store, '111')
			const seen: string[] = []
			onStatement = async sql => {
				seen.push(sql)
				// the row does not exist when the first statement looks for it
				if (sql.startsWith('INSERT INTO whatsmeow_lid_map') && seen.filter(one => one === sql).length === 1) {
					await dave.keys.set({ 'lid-mapping': { '222': '8222', '333': '9222' } })
				}
			}

			await keys.set({ 'lid-mapping': { '222': '9222', '9222_reverse': '222' } })
			onStatement = undefined
			expect(await database.query('SELECT lid, pn FROM whatsmeow_lid_map')).toEqual([{ lid: '9222', pn: '222' }])
		})
	})
}
