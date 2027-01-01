import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals'
import { execFile } from 'child_process'
import { randomBytes } from 'crypto'
import { dirname, join } from 'path'
import P from 'pino'
import { fileURLToPath } from 'url'
import { promisify } from 'util'
import { setFlagsFromString } from 'v8'
import { runInNewContext } from 'vm'
import { makeGroupSenderKeys } from '../../../Socket/group-sender-keys'
import { DisconnectReason, type SignalDataSet, type SignalKeyStore } from '../../../Types'
import { senderKeyFromGo, sessionFromGo } from '../../../Utils/auth-store/records'
import { addTransactionCapability, makeCacheableSignalKeyStore } from '../../../Utils/auth-utils'
import { Curve } from '../../../Utils/crypto'
import { type AuthStore, openPostgresAuthStore } from '../../../Utils/open-auth-store'
import {
	ALL_DATABASES,
	DATABASES,
	dump,
	FIXTURE,
	fixtureRows,
	insertFixture,
	makeLosingPool,
	refusal,
	silent,
	type TestDatabase,
	upgradeInWhatsmeow
} from '../../TestUtils/auth-database'
import { baileysSide, openInBaileys, pair, type Side } from '../../TestUtils/signal-side'

const JID = '444:5@s.whatsapp.net'
const LID = '9444:5@lid'
const REPLACED = { output: { statusCode: DisconnectReason.connectionReplaced } }

const devices = async (keys: SignalKeyStore, id = '1') => keys.set({ 'device-list': { [id]: ['0'] } })

/** A database of one test. */
const useDatabase = (makeDatabase: () => Promise<TestDatabase>) => {
	const current = {} as { database: TestDatabase }
	const stores: AuthStore[] = []
	beforeEach(async () => {
		current.database = await makeDatabase()
	})
	afterEach(async () => {
		await Promise.all(stores.splice(0).map(store => store.close()))
		await current.database.drop()
	})
	return {
		current,
		open: async (...args: Parameters<TestDatabase['openStore']>) => {
			const store = await current.database.openStore(...args)
			stores.push(store)
			return store
		},
		openWithHook: async (...args: Parameters<TestDatabase['openWithHook']>) => {
			const store = await current.database.openWithHook(...args)
			stores.push(store)
			return store
		}
	}
}

describe.each(ALL_DATABASES)('accounts in %s', (_, makeDatabase) => {
	const { current, open, openWithHook } = useDatabase(makeDatabase)

	const openPaired = async (store: AuthStore, id = 'alice', jid = JID, lid = LID) => {
		const account = await store.account(id)
		pair(account.state.creds, jid, lid)
		await account.saveCreds()
		return account
	}

	it('replace a damaged group key, and count nobody as having the new one', async () => {
		const store = await open()
		const group = '120363000000000001@g.us'
		const [me, member] = await Promise.all([
			openPaired(store),
			openPaired(store, 'bob', '555:5@s.whatsapp.net', '9555:5@lid')
		])
		const mine = baileysSide(me.state.creds, me.state.keys)
		const theirs = baileysSide(member.state.creds, member.state.keys)
		const damage = async (sender: string) =>
			current.database.query(
				`UPDATE whatsmeow_sender_keys SET sender_key = '${JSON.stringify({ SenderKeyStates: [{ KeyID: 1 }] })}' WHERE our_jid = '${sender}'`
			)
		expect(await theirs.decryptGroup(group, LID, await mine.encryptGroup(group, 'one'))).toBe('one')
		await me.state.keys.set({ 'sender-key-memory': { [group]: { '9555:5@lid': true } } })

		// the copy of a member
		await damage('555:5@s.whatsapp.net')
		const second = await mine.encryptGroup(group, 'two')
		await expect(theirs.decryptGroup(group, LID, { data: second.data })).rejects.toThrow()
		expect(await theirs.decryptGroup(group, LID, second)).toBe('two')

		await damage(JID)
		const request = { group, meId: LID, data: Buffer.from('three\x01') }
		expect(await mine.repository.hasSenderKey(request)).toBe(false)
		await expect(mine.repository.getSenderKeyDistributionMessage(request)).rejects.toThrow('damaged')
		const { senderKeyReplaced } = await mine.repository.encryptGroupMessage(request)
		expect(senderKeyReplaced).toBe(true)
		expect(await me.state.keys.get('sender-key-memory', [group])).toEqual({})
		expect(await theirs.decryptGroup(group, LID, await mine.encryptGroup(group, 'four'))).toBe('four')
	})

	describe('that whatsmeow made', () => {
		beforeEach(() => insertFixture(current.database))

		it('go on with their chats and groups', async () => {
			const { messages, bob, carol, group } = FIXTURE
			const alice = await openInBaileys(current.database, FIXTURE.jid)
			expect(await alice.decrypt(bob.lid, messages.archived as Parameters<Side['decrypt']>[1])).toBe(
				'on the archived session'
			)
			expect(await alice.decrypt(bob.jid, messages.next as Parameters<Side['decrypt']>[1])).toBe('next')
			expect(await alice.decrypt(bob.lid, messages.skipped as Parameters<Side['decrypt']>[1])).toBe('skipped')
			for (const message of [messages.archived, messages.next, messages.skipped]) {
				await expect(alice.decrypt(bob.lid, message as Parameters<Side['decrypt']>[1])).rejects.toThrow()
			}

			expect((await alice.encrypt(carol.jid, 'again')).type).toBe('pkmsg')
			expect(await alice.decryptGroup(group, bob.lid, { data: messages.groupNext })).toBe('group next')
			expect(await alice.decryptGroup(group, bob.jid, { data: messages.groupSkipped })).toBe('group one')
			expect(await alice.decryptGroup(group, carol.jid, { data: messages.groupCarol })).toBe('group Carol')
			await alice.close()
		})

		it('have complete credentials', async () => {
			const store = await open()
			expect(await store.listAccounts()).toEqual([{ id: FIXTURE.jid, jid: FIXTURE.jid }])
			const { creds } = (await store.account(FIXTURE.jid)).state
			const [device] = fixtureRows('whatsmeow_device')
			expect(creds).toMatchObject({
				me: { id: FIXTURE.jid, lid: FIXTURE.lid, name: 'Name of 111' },
				registrationId: device!.registration_id,
				registered: true,
				nextPreKeyId: 4,
				firstUnuploadedPreKeyId: 4,
				accountSyncCounter: 1,
				myAppStateKeyId: 'AAAAAAAB',
				advSecretKey: device!.adv_key.toString('base64')
			})
			expect(creds.signalIdentities).toHaveLength(1)
			const message = randomBytes(8)
			const signature = Curve.sign(creds.signedIdentityKey.private, message)
			expect(Curve.verify(creds.signedIdentityKey.public, message, signature)).toBe(true)
		})

		it('are listed under the name that they get', async () => {
			const store = await open()
			await store.account(FIXTURE.jid)
			await openPaired(store)
			await store.account('new')
			expect(await store.listAccounts()).toEqual([
				{ id: FIXTURE.jid, jid: FIXTURE.jid },
				{ id: 'alice', jid: JID },
				{ id: 'new' }
			])
		})

		it('forget our own group keys, as nobody knows who has them', async () => {
			const alice = await openInBaileys(current.database, FIXTURE.jid)
			expect(await alice.repository.hasSenderKey({ group: FIXTURE.group, meId: FIXTURE.lid })).toBe(false)
			await alice.close()
			const senders = await current.database.query('SELECT sender_id FROM whatsmeow_sender_keys ORDER BY sender_id')
			expect(senders.map(row => row.sender_id).sort()).toEqual(['333:2', '9222_1:7'])
		})

		it('can be read without taking them over', async () => {
			const store = await open()
			const before = await dump(current.database)
			const { state, saveCreds } = await store.account(FIXTURE.jid, { readOnly: true })
			expect(state.creds.me?.id).toBe(FIXTURE.jid)
			expect(Object.keys(await state.keys.get('session', ['9222_1.7', '333.2']))).toHaveLength(2)
			await expect(devices(state.keys)).rejects.toThrow('readOnly')
			await expect(saveCreds()).rejects.toThrow('readOnly')
			expect(await dump(current.database)).toEqual(before)

			// not even when a second socket gets the state, which makes an owner forget its group keys
			state.keys.claim!(() => {})
			const { get } = state.keys.claim!(() => {})
			expect(Object.keys(await get('session', ['9222_1.7']))).toHaveLength(1)
			expect(await dump(current.database)).toEqual(before)

			const owner = await store.account(FIXTURE.jid)
			await store.account(FIXTURE.jid, { readOnly: true })
			await expect(owner.saveCreds()).resolves.toBeUndefined()
		})
	})

	describe('keep our own group keys', () => {
		const GROUP = '120363000000000009@g.us'
		const MEMORY = { [GROUP]: { '9222:7@lid': true } }

		/** Sends to a group, and closes the account unless it is to look like a crash. */
		const start = async ({ closes = true } = {}) => {
			const store = await open()
			const account = await openPaired(store)
			const keys = account.state.keys.claim!(() => {})
			const side = baileysSide(account.state.creds, keys)
			await side.encryptGroup(GROUP, 'one')
			await keys.set({ 'sender-key-memory': MEMORY })
			if (closes) await account.close()
			return { store, account, keys, side }
		}

		const reopen = async () => {
			const { state } = await (await open()).account('alice')
			const side = baileysSide(state.creds, state.keys)
			return [
				await side.repository.hasSenderKey({ group: GROUP, meId: LID }),
				await state.keys.get('sender-key-memory', [GROUP])
			]
		}

		const KEPT = [true, MEMORY]
		const FORGOTTEN = [false, {}]

		it('when the account was closed', async () => {
			await start()
			expect(await reopen()).toEqual(KEPT)
		})

		it('when the whole store was closed', async () => {
			const { store } = await start({ closes: false })
			await store.close()
			expect(await reopen()).toEqual(KEPT)
		})

		it('but not after a crash, as a member can have left', async () => {
			await start({ closes: false })
			expect(await reopen()).toEqual(FORGOTTEN)
		})

		it('but not once whatsmeow has opened the database', async () => {
			await start()
			await upgradeInWhatsmeow(current.database)
			expect(await reopen()).toEqual(FORGOTTEN)
		})

		it('but not when a change could not be saved', async () => {
			const { account, keys } = await start({ closes: false })
			await expect(keys.set({ session: { '9222_1.7': new Uint8Array([1]) } })).rejects.toThrow()
			await account.close()
			expect(await reopen()).toEqual(FORGOTTEN)
		})

		it('but not when a second socket has replaced the first', async () => {
			const { account } = await start({ closes: false })
			account.state.keys.claim!(() => {})
			await account.close()
			expect(await reopen()).toEqual(FORGOTTEN)
		})

		describe('but not when the socket still had to', () => {
			const OTHER = '120363000000000010@g.us'

			/** The part of a socket that replaces our group keys. */
			const startSocket = async () => {
				const started = await start({ closes: false })
				const { creds } = started.account.state
				const groupKeys = makeGroupSenderKeys({
					keys: addTransactionCapability(started.keys, silent, { maxCommitRetries: 1, delayBetweenTriesMs: 1 }),
					signalRepository: started.side.repository,
					logger: silent,
					getOwnJids: () => [creds.me!.id, creds.me!.lid!],
					runForGroup: (_, work) => work()
				})
				return { ...started, groupKeys }
			}

			it('replace a key as someone left whose LID it does not know', async () => {
				const { account, groupKeys } = await startSocket()
				await groupKeys.rotateForParticipants(GROUP, ['222@s.whatsapp.net'])
				await account.close()
				expect(await reopen()).toEqual(FORGOTTEN)
			})

			it('save who got a key', async () => {
				const { account, groupKeys } = await startSocket()
				groupKeys.startDelivery(OTHER)
				await account.close()
				expect(await reopen()).toEqual(FORGOTTEN)
			})

			it('find the groups of someone whose device changed', async () => {
				const { account, groupKeys } = await startSocket()
				const rotated = groupKeys.rotateForUser(['222@s.whatsapp.net', '9222@lid'])
				await account.close()
				await rotated
				expect(await reopen()).toEqual(FORGOTTEN)
			})

			it('check the other groups of someone whose LID it learned late', async () => {
				const { account, groupKeys, side } = await startSocket()
				await groupKeys.rotateForUser(['222@s.whatsapp.net'], 7)
				await side.repository.lidMapping.storeLIDPNMappings([{ pn: '222@s.whatsapp.net', lid: '9222@lid' }])
				await groupKeys.getMemoryForSend(OTHER)
				await account.close()
				expect(await reopen()).toEqual(FORGOTTEN)
			})

			it('check a device that changed while it got the key', async () => {
				const { account, groupKeys } = await startSocket()
				await groupKeys.getMemoryForSend(OTHER)
				await groupKeys.rotateForUser(['333@s.whatsapp.net', '9333@lid'])
				groupKeys.startDelivery(OTHER)
				groupKeys.endDelivery(OTHER)
				await account.close()
				expect(await reopen()).toEqual(FORGOTTEN)
			})

			it('give a device the key again that has it already', async () => {
				const { account, groupKeys } = await startSocket()
				groupKeys.onDevicesForgotten(GROUP, ['9222:7@lid'])
				await account.close()
				expect(await reopen()).toEqual(FORGOTTEN)
			})

			it('replace a key, also if a new socket was refused meanwhile', async () => {
				const { account, groupKeys, side } = await startSocket()
				await groupKeys.rotateForParticipants(GROUP, ['222@s.whatsapp.net'])
				const closed = account.close()
				const refused = account.state.keys.claim!(() => {})
				makeGroupSenderKeys({
					keys: addTransactionCapability(refused, silent, { maxCommitRetries: 1, delayBetweenTriesMs: 1 }),
					signalRepository: side.repository,
					logger: silent,
					getOwnJids: () => [],
					runForGroup: (_, work) => work()
				})
				await closed
				// whatsmeow finds none either
				expect(await current.database.query('SELECT sender_id FROM whatsmeow_sender_keys')).toEqual([])
				expect(await reopen()).toEqual(FORGOTTEN)
			})

			it('replace the key of someone whose LID another process corrected', async () => {
				const { account, groupKeys, side } = await startSocket()
				// what it knows from before
				await side.repository.lidMapping.storeLIDPNMappings([{ pn: '222@s.whatsapp.net', lid: '8222@lid' }])
				const other = await openPaired(await open(), 'dave', '555:5@s.whatsapp.net', '9555:5@lid')
				await other.state.keys.set({ 'lid-mapping': { '222': '9222', '9222_reverse': '222' } })
				await groupKeys.rotateForParticipants(GROUP, ['222@s.whatsapp.net'])
				expect(await side.repository.hasSenderKey({ group: GROUP, meId: LID })).toBe(false)
				await account.close()
				expect(await reopen()).toEqual(FORGOTTEN)
			})

			it('replace the key of a device that changed before its LID was known here', async () => {
				const { account, groupKeys, side } = await startSocket()
				await side.repository.lidMapping.storeLIDPNMappings([{ pn: '222@s.whatsapp.net', lid: '8222@lid' }])
				const other = await openPaired(await open(), 'dave', '555:5@s.whatsapp.net', '9555:5@lid')
				await other.state.keys.set({ 'lid-mapping': { '777': '8222', '8222_reverse': '777' } })
				await groupKeys.rotateForUser(['222@s.whatsapp.net'], 7)
				await other.state.keys.set({ 'lid-mapping': { '222': '9222', '9222_reverse': '222' } })
				expect(await groupKeys.getMemoryForSend(GROUP)).toEqual({})
				await account.close()
			})

			it('do nothing, unlike here', async () => {
				const { account, groupKeys, side } = await startSocket()
				groupKeys.startDelivery(GROUP)
				groupKeys.endDelivery(GROUP)
				groupKeys.onDevicesForgotten(GROUP, ['9222:7@lid'])
				groupKeys.onMemoryChanged(GROUP, MEMORY[GROUP]!)
				await side.repository.lidMapping.storeLIDPNMappings([{ pn: '333@s.whatsapp.net', lid: '9333@lid' }])
				await groupKeys.rotateForParticipants(GROUP, ['333@s.whatsapp.net'])
				await account.close()
				expect(await reopen()).toEqual(KEPT)
			})
		})

		it('but not when one of them is still under our phone number', async () => {
			await start()
			await current.database.query(
				"INSERT INTO whatsmeow_sender_keys SELECT our_jid, 'other@g.us', '444:5', sender_key FROM whatsmeow_sender_keys"
			)
			expect(await reopen()).toEqual(FORGOTTEN)
		})
	})

	it('that are not paired refuse to be cleared once they are closed', async () => {
		const { state, close } = await (await open()).account('new')
		await expect(state.keys.clear!()).resolves.toBeUndefined()
		await close()
		await expect(state.keys.clear!()).rejects.toThrow('closed')
	})

	it('open by their name and by their JID', async () => {
		const store = await open()
		const { state } = await openPaired(store)
		const identity = Buffer.from(state.creds.signedIdentityKey.private)
		await store.close()
		for (const id of ['alice', JID]) {
			const again = await open()
			const { creds } = (await again.account(id)).state
			expect(Buffer.from(creds.signedIdentityKey.private)).toEqual(identity)
			expect(await again.listAccounts()).toEqual([{ id: 'alice', jid: JID }])
			await again.close()
		}
	})

	it('can be copied from a read-only Postgres database', async () => {
		if (current.database.dialect !== 'postgres') return
		const store = await open()
		const owner = await openPaired(store)
		await devices(owner.state.keys)
		const { Pool } = (await import('pg')).default
		const pool = new Pool({
			connectionString: current.database.address,
			options: '-c default_transaction_read_only=on'
		})
		// dropping the database can cut its connections, as `end()` doesn't wait until Postgres has closed them
		pool.on('error', () => {})
		try {
			const reader = await openPostgresAuthStore({ pool, logger: silent })
			try {
				const copy = await reader.account('alice', { readOnly: true })
				expect(copy.state.creds.me?.id).toBe(JID)
				expect(await copy.state.keys.get('device-list', ['1'])).toEqual({ '1': ['0'] })
				await expect(reader.account('alice')).rejects.toMatchObject({ code: '25006' })
			} finally {
				await reader.close()
			}
		} finally {
			await pool.end()
		}

		await owner.saveCreds()
	})

	it.each([
		['their owner goes on', true],
		['another process takes them over', false]
	])('are read as they were at one moment, also while %s', async (_, readOnly) => {
		// on SQLite one process does all of this in order
		if (current.database.dialect !== 'postgres') return
		const store = await open()
		let { state } = await openPaired(store)
		const save = (version: number) =>
			state.keys.set({
				'app-state-sync-version': {
					regular: {
						version,
						hash: Buffer.alloc(128, version),
						indexValueMap: { [Buffer.alloc(32).toString('base64')]: { valueMac: Buffer.alloc(32, version) } }
					}
				}
			})
		await save(1)
		let saves = 0
		const reader = await current.database.openWithHook(async (sql, when) => {
			if (when !== 'before' || saves || !sql.includes('FROM whatsmeow_app_state_mutation_macs')) return
			saves++
			if (!readOnly) state = (await store.account('alice')).state
			await save(2)
		})
		try {
			const copy = await reader.account('alice', { readOnly })
			const { regular } = await copy.state.keys.get('app-state-sync-version', ['regular'])
			expect(saves).toBe(1)
			expect(regular!.version).toBe(1)
			expect(Object.values(regular!.indexValueMap)).toEqual([{ valueMac: Buffer.alloc(32, 1) }])
		} finally {
			await reader.close()
		}
	})

	it('keep what whatsmeow has no column for', async () => {
		const store = await open()
		const account = await openPaired(store)
		Object.assign(account.state.creds, {
			accountSettings: { unarchiveChats: true },
			lastAccountSyncTimestamp: 1_700_000_000,
			routingInfo: Buffer.from('route'),
			processedHistoryMessages: [{ key: { id: 'M' }, messageTimestamp: 5 }]
		})
		account.state.creds.signedPreKey.timestampS = 1_700_000_001
		const expected = structuredClone(account.state.creds)
		await account.saveCreds()
		await store.close()
		const { creds } = (await (await open()).account('alice')).state
		expect(creds.accountSettings).toEqual(expected.accountSettings)
		expect(creds.lastAccountSyncTimestamp).toBe(1_700_000_000)
		expect(creds.routingInfo).toEqual(Buffer.from('route'))
		expect(creds.processedHistoryMessages).toEqual(expected.processedHistoryMessages)
		expect(creds.signedPreKey.timestampS).toBe(1_700_000_001)
		expect(Buffer.from(creds.noiseKey.public)).toEqual(Buffer.from(expected.noiseKey.public))
	})

	it('save the credentials as they were when it was asked for', async () => {
		const { state, saveCreds } = await openPaired(await open())
		const { creds } = state
		const { keyId } = creds.signedPreKey
		const before = creds.accountSyncCounter
		const saved = saveCreds()
		creds.accountSyncCounter = before + 1
		// what a socket does with an update
		Object.assign(creds, { signedPreKey: { ...creds.signedPreKey, keyId: keyId + 1 } })
		await saved
		const { state: found } = await (await open()).account('alice', { readOnly: true })
		expect([found.creds.accountSyncCounter, found.creds.signedPreKey.keyId]).toEqual([before, keyId])
	})

	it('save the bytes of credentials as they were, too', async () => {
		const { state, saveCreds } = await openPaired(await open())
		await devices(state.keys)
		const before = Buffer.from(state.creds.signedIdentityKey.private)
		const saved = saveCreds()
		state.creds.signedIdentityKey.private.fill(1)
		await saved
		const { state: found } = await (await open()).account('alice', { readOnly: true })
		expect(Buffer.from(found.creds.signedIdentityKey.private)).toEqual(before)
		expect(await found.keys.get('device-list', ['1'])).toEqual({ '1': ['0'] })
	})

	it('can only be read if they exist', async () => {
		const store = await open()
		await expect(store.account('nobody', { readOnly: true })).rejects.toThrow('no such account')
		expect(await store.listAccounts()).toEqual([])
	})

	it.each(['deleted', 'linked again under the same JID'])('can only be read until the device is %s', async change => {
		const store = await open()
		const { state } = await openPaired(store)
		await devices(state.keys)
		const { keys } = (await (await open()).account('alice', { readOnly: true })).state
		expect(await keys.get('device-list', ['1'])).toEqual({ '1': ['0'] })
		await store.deleteAccount('alice')
		if (change !== 'deleted') {
			const next = await openPaired(store)
			await devices(next.state.keys)
			expect(await next.state.keys.get('device-list', ['1'])).toEqual({ '1': ['0'] })
		}

		await expect(keys.get('device-list', ['1'])).rejects.toMatchObject(REPLACED)
		await expect(keys.get('session', ['1.0'])).rejects.toMatchObject(REPLACED)
		await expect(keys.list!('device-list')[Symbol.asyncIterator]().next()).rejects.toMatchObject(REPLACED)
	})

	it('cost one more query per read only if they are opened to read', async () => {
		const queries: string[] = []
		const store = await openWithHook((sql, when) => {
			if (when === 'before' && sql.startsWith('SELECT')) queries.push(sql)
		})
		const { state } = await openPaired(store)
		await devices(state.keys)
		const copy = await store.account('alice', { readOnly: true })
		const count = async (keys: SignalKeyStore) => {
			queries.length = 0
			await keys.get('device-list', ['1'])
			return queries.length
		}

		expect(await count(state.keys)).toBe(1)
		expect(await count(copy.state.keys)).toBe(2)
	})

	it('ask Postgres to write to the disk at once only for a new device', async () => {
		if (current.database.dialect !== 'postgres') return
		const asked = jest.fn()
		const store = await openWithHook((sql, when) => {
			if (when === 'before' && sql.includes('synchronous_commit')) asked()
		})
		const { state, saveCreds } = await openPaired(store)
		expect(asked).toHaveBeenCalledTimes(1)
		await devices(state.keys)
		await state.keys.set({ 'device-list': { '2': ['0'] }, tctoken: { '1': { token: Buffer.from([1]) } } })
		state.creds.accountSyncCounter++
		await saveCreds()
		expect(asked).toHaveBeenCalledTimes(1)
	})

	it('are read as they were at one moment', async () => {
		if (current.database.dialect !== 'postgres') return
		const owner = await openPaired(await open())
		const { creds } = owner.state
		const before = [creds.me!.name, creds.accountSyncCounter]
		let change: (() => Promise<void>) | undefined
		const store = await openWithHook(async (sql, when) => {
			if (when !== 'after' || !sql.includes('FROM baileys_sql_accounts')) return
			const run = change
			change = undefined
			await run?.()
		})
		change = async () => {
			creds.accountSyncCounter++
			creds.me = { ...creds.me!, name: 'new' }
			await owner.saveCreds()
		}

		const { state } = await store.account('alice', { readOnly: true })
		expect(change).toBeUndefined()
		expect([state.creds.me!.name || undefined, state.creds.accountSyncCounter]).toEqual(before)
	})

	describe('are opened while something else happens in Postgres:', () => {
		/** Lets a store go on up to its next COMMIT, and gives what lets it finish. */
		const openPausing = async () => {
			let onCommit: (() => Promise<void>) | undefined
			const store = await openWithHook((sql, when) => {
				if (when === 'before' && sql === 'COMMIT') return onCommit?.()
			})
			const pause = () => {
				let resume = () => {}

				const gate = new Promise<void>(resolve => (resume = resolve))
				const reached = new Promise<void>(resolve => {
					onCommit = () => {
						onCommit = undefined
						resolve()
						return gate
					}
				})
				return { reached, resume: () => resume() }
			}

			return { store, pause }
		}

		const untilOneWaits = async () => {
			for (;;) {
				const waiting = await current.database.query(
					"SELECT 1 AS found FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'"
				)
				if (waiting.length) return
				await new Promise(resolve => setTimeout(resolve, 5))
			}
		}

		it('one that waits for a save has the device of that save', async () => {
			if (current.database.dialect !== 'postgres') return
			const { store, pause } = await openPausing()
			const { state, saveCreds } = await openPaired(store)
			const other = await open()
			const { reached, resume } = pause()
			state.creds.me!.name = 'New name'
			state.creds.accountSyncCounter = 7
			const saving = saveCreds()
			await reached
			const opening = other.account('alice')
			await untilOneWaits().finally(resume)
			await saving
			const { creds } = (await opening).state
			expect([creds.me!.name, creds.accountSyncCounter]).toEqual(['New name', 7])
			const [device] = await current.database.query('SELECT push_name FROM whatsmeow_device')
			expect(device).toEqual({ push_name: 'New name' })
		})

		it('one that waits for a pairing is paired', async () => {
			if (current.database.dialect !== 'postgres') return
			const { store, pause } = await openPausing()
			const { state, saveCreds } = await store.account('alice')
			const other = await open()
			pair(state.creds, JID, LID)
			const { reached, resume } = pause()
			const saving = saveCreds()
			await reached
			const opening = other.account('alice')
			await untilOneWaits().finally(resume)
			await saving
			const { creds } = (await opening).state
			expect(creds.me).toMatchObject({ id: JID, lid: LID })
			expect(creds.signedIdentityKey).toEqual(state.creds.signedIdentityKey)
			expect(await other.listAccounts()).toEqual([{ id: 'alice', jid: JID }])
		})

		it('what whatsmeow changes in the device meanwhile stays', async () => {
			if (current.database.dialect !== 'postgres') return
			await (await openPaired(await open())).close()
			let isRead = false
			const store = await openWithHook(async (sql, when) => {
				if (isRead || when !== 'after' || !sql.includes('whatsmeow_device')) return
				isRead = true
				await current.database.query("UPDATE whatsmeow_device SET push_name = 'From the phone', platform = 'iphone'")
			})
			isRead = false
			await store.account('alice')
			expect(isRead).toBe(true)
			const [device] = await current.database.query('SELECT push_name, platform FROM whatsmeow_device')
			expect(device).toEqual({ push_name: 'From the phone', platform: 'iphone' })
		})

		it('a paired one takes five statements, one after the other', async () => {
			if (current.database.dialect !== 'postgres') return
			await (await openPaired(await open())).close()
			let isCounting = false
			let running = 0
			const statements: string[] = []
			const store = await openWithHook((sql, when) => {
				if (!isCounting) return
				running += when === 'before' ? 1 : -1
				expect(running).toBeLessThan(2)
				if (when === 'before') statements.push(sql.split(' ')[0]!)
			})
			isCounting = true
			await store.account('alice')
			isCounting = false
			expect(statements).toEqual(['BEGIN', 'SELECT', 'SELECT', 'UPDATE', 'COMMIT'])
		})

		it('a connection that ends at any statement leaves an account that opens', async () => {
			if (current.database.dialect !== 'postgres') return
			await insertFixture(current.database)
			await (await openPaired(await open())).close()
			let failAt = Infinity
			let count = 0
			const store = await openWithHook(async () => {
				if (++count !== failAt) return
				await current.database.query(
					'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()'
				)
				// the pool hears of its idle connections
				await new Promise(resolve => setTimeout(resolve, 20))
			})
			const other = await open()
			for (const id of ['alice', FIXTURE.jid]) {
				let isDone = false
				for (let at = 1; !isDone; at++) {
					const before = await dump(current.database)
					count = 0
					failAt = at
					const account = await store.account(id).catch(() => undefined)
					isDone = count < at
					failAt = Infinity
					if (!account) expect(await dump(current.database)).toEqual(before)
					const again = await other.account(id)
					expect(again.state.creds.me!.id).toBe(id === 'alice' ? JID : id)
					await again.close()
				}
			}
		})
	})

	it('open with a Postgres driver that gives `undefined` for NULL, and bytes as an `ArrayBuffer`', async () => {
		if (current.database.dialect !== 'postgres') return
		const { Pool } = (await import('pg')).default
		const pool = new Pool({ connectionString: current.database.address })
		// the database is dropped before the server has closed every connection
		pool.on('error', () => {})
		const valueOf = (name: string, value: unknown) => {
			if (value === null) return undefined
			return name === 'bytes' ? new Uint8Array(value as Uint8Array).buffer : value
		}

		const store = await openPostgresAuthStore({
			pool: {
				connect: async () => {
					const client = await pool.connect()
					return {
						query: async (sql, values) => {
							const { rows } = await client.query(sql, values)
							return {
								rows: (rows ?? []).map(row =>
									Object.fromEntries(Object.entries(row).map(([name, value]) => [name, valueOf(name, value)]))
								)
							}
						},
						release: error => client.release(error)
					}
				}
			},
			logger: silent
		})
		try {
			// no pre-key is saved, so the database has no highest ID
			const { state, close } = await openPaired(store)
			await state.keys.set({ 'app-state-sync-key': { AAAAAAAB: { keyData: randomBytes(32) } } })
			await state.keys.set({ tctoken: { '555@lid': { token: randomBytes(8), timestamp: '5' } } })
			// or it would only give what is in memory
			await close()
			let save = async () => {}

			for (const readOnly of [true, false]) {
				const { creds } = (await (await open()).account('alice', { readOnly: true })).state
				const { state: found, saveCreds } = await store.account('alice', { readOnly })
				save = saveCreds
				expect(found.creds.nextPreKeyId).toBe(1)
				expect(found.creds.firstUnuploadedPreKeyId).toBe(1)
				expect(found.creds.myAppStateKeyId).toBe('AAAAAAAB')
				expect(found.creds).toEqual(creds)
				const { '555@lid': token } = await found.keys.get('tctoken', ['555@lid'])
				expect(token).toEqual({ token: expect.any(Buffer), timestamp: '5' })
			}

			// the device is there, but belongs to no account
			await current.database.query('UPDATE baileys_sql_accounts SET jid = NULL')
			await save()
			await store.account('new')
			expect(await store.listAccounts()).toStrictEqual([{ id: 'alice', jid: JID }, { id: 'new' }])
		} finally {
			await store.close()
			await pool.end()
		}
	})

	it('updates the device only when one of its columns changes', async () => {
		const account = await openPaired(await open())
		const version = async () => {
			if (current.database.dialect === 'postgres') {
				return current.database.query('SELECT xmin::text AS version FROM whatsmeow_device')
			}

			return current.database.query('SELECT COUNT(*) AS version FROM updates')
		}

		if (current.database.dialect === 'sqlite') {
			await current.database.query('CREATE TABLE updates (jid TEXT)')
			await current.database.query(
				'CREATE TRIGGER device_update AFTER UPDATE ON whatsmeow_device BEGIN INSERT INTO updates VALUES (NEW.jid); END'
			)
		}

		const before = await version()
		account.state.creds.accountSyncCounter = 3
		await account.saveCreds()
		expect(await version()).toEqual(before)
		account.state.creds.me!.name = 'New name'
		await account.saveCreds()
		expect(await version()).not.toEqual(before)
	})

	it('keep unpaired credentials until the pairing is done', async () => {
		const store = await open()
		const { state, saveCreds } = await store.account('new')
		// what asking for a pairing code leaves
		state.creds.me = { id: JID, name: '~' }
		state.creds.pairingCode = 'ABCDEFGH'
		await saveCreds()
		await store.close()
		const again = await (await open()).account('new')
		expect(again.state.creds.pairingCode).toBe('ABCDEFGH')
		expect(again.state.creds.noiseKey).toEqual(state.creds.noiseKey)
		expect(await current.database.query('SELECT jid FROM whatsmeow_device')).toEqual([])
	})

	it('have to exist when they are opened by JID', async () => {
		const store = await open()
		await expect(store.account(JID)).rejects.toThrow('no such device')
		for (const id of ['', 'with \0', 'broken \ud800', undefined as unknown as string]) {
			await expect(store.account(id)).rejects.toThrow('account ID')
			await expect(store.deleteAccount(id)).rejects.toThrow('account ID')
		}

		expect(await store.listAccounts()).toEqual([])
	})

	it('start from nothing when the phone links the same number anew', async () => {
		const store = await open()
		const account = await openPaired(store)
		await account.state.keys.set({ 'device-list': { '1': ['0'] }, 'pre-key': { '9': Curve.generateKeyPair() } })
		await account.close()
		await store.deleteAccount('alice')
		const other = await openPaired(store, 'other')
		await devices(other.state.keys)
		// the same JID with a new identity takes the device over from the account that had it
		const again = await openPaired(store, 'again')
		expect(await again.state.keys.get('device-list', ['1'])).toEqual({})
		expect(await store.listAccounts()).toEqual([{ id: 'again', jid: JID }])
		await expect(devices(other.state.keys)).rejects.toMatchObject(REPLACED)
	})

	it('are one device only once', async () => {
		const store = await open()
		const { state } = await openPaired(store)
		const copy = await store.account('copy')
		Object.assign(copy.state.creds, state.creds)
		await expect(copy.saveCreds()).rejects.toThrow('already in the database, under another account ID')
		// closing tries once more, and says that these are not saved
		await expect(copy.close()).rejects.toThrow('already in the database, under another account ID')
		expect((await store.listAccounts()).sort((a, b) => (a.id < b.id ? -1 : 1))).toEqual([
			{ id: 'alice', jid: JID },
			{ id: 'copy' }
		])
		await store.deleteAccount('copy')
	})

	it('are refused with incomplete credentials, before whatsmeow finds them', async () => {
		const store = await open()
		const { state, saveCreds, close } = await store.account('alice')
		pair(state.creds, JID, LID)
		state.creds.account!.deviceSignature = null
		await expect(saveCreds()).rejects.toThrow('incomplete')
		await expect(devices(state.keys)).rejects.toThrow('incomplete')
		expect(await store.listAccounts()).toEqual([{ id: 'alice' }])
		// closing doesn't hide that the last ones are not saved
		await expect(close()).rejects.toThrow('incomplete')
		await expect(store.close()).rejects.toThrow('incomplete')
		state.creds.account!.deviceSignature = Buffer.alloc(64)
		await close()
		await store.close()
		expect(await (await open()).listAccounts()).toEqual([{ id: 'alice', jid: JID }])
	})

	it('save the device with the first keys, even if the credentials are not saved yet', async () => {
		const store = await open()
		const { state } = await store.account('alice')
		pair(state.creds, JID, LID)
		await devices(state.keys)
		await store.close()
		const again = await (await open()).account('alice')
		expect(again.state.creds.me).toMatchObject({ id: JID, lid: LID })
		expect(await again.state.keys.get('device-list', ['1'])).toEqual({ '1': ['0'] })
	})

	describe('are used by one at a time:', () => {
		it.each(['open', 'delete'])('a late reply to an earlier %s leaves the latest owner in place', async operation => {
			if (current.database.dialect !== 'postgres') return
			let pause: (() => Promise<void>) | undefined
			const store = await openWithHook((sql, when) => {
				if (when === 'after' && sql === 'COMMIT') return pause?.()
			})
			await (await openPaired(store)).close()

			// Two connections can receive their replies in the opposite order to the commits.
			let resume = () => {}

			const gate = new Promise<void>(resolve => (resume = resolve))
			const committed = new Promise<void>(resolve => {
				pause = () => {
					pause = undefined
					resolve()
					return gate
				}
			})
			const earlier = operation === 'open' ? store.account(JID) : store.deleteAccount(JID)
			await committed
			const latest = await store.account('alice').finally(resume)
			const previous = await earlier
			if (typeof previous === 'boolean') expect(previous).toBe(true)
			else await expect(previous.saveCreds()).rejects.toMatchObject(REPLACED)
			await expect(latest.saveCreds()).resolves.toBeUndefined()
		})

		it('opening one again keeps the credentials that are in use', async () => {
			const store = await open()
			const first = await openPaired(store)
			// a change that is not saved yet
			first.state.creds.nextPreKeyId = 70
			const second = await store.account('alice')
			expect(second.state.creds).toBe(first.state.creds)
			await expect(devices(first.state.keys)).rejects.toMatchObject(REPLACED)
			await expect(first.saveCreds()).rejects.toMatchObject(REPLACED)
			await devices(second.state.keys)
		})

		it('opening one again hands out no pre-key ID twice', async () => {
			const store = await open()
			const first = await openPaired(store)
			// saved, used up and deleted, before the credentials are
			await first.state.keys.set({ 'pre-key': { '41': Curve.generateKeyPair() } })
			await first.state.keys.set({ 'pre-key': { '41': null } })
			const { state } = await store.account('alice')
			expect(state.creds).toMatchObject({ nextPreKeyId: 42, firstUnuploadedPreKeyId: 42 })
			state.creds.nextPreKeyId = 50
			expect((await store.account('alice')).state.creds.nextPreKeyId).toBe(50)
		})

		it('nothing but the socket saves keys once there is one', async () => {
			const store = await open()
			const { state, saveCreds } = await openPaired(store)
			await devices(state.keys)
			const keys = state.keys.claim!(jest.fn())
			await devices(keys, '2')
			await expect(devices(state.keys, '3')).rejects.toMatchObject(REPLACED)
			await expect(Promise.resolve(state.keys.clear!())).rejects.toMatchObject(REPLACED)
			expect(await state.keys.get('device-list', ['1', '2', '3'])).toEqual({ '1': ['0'], '2': ['0'] })
			await saveCreds()
			// the state can be used for the next socket, also through the keys of the last one
			const next = keys.claim!(jest.fn())
			await expect(devices(keys)).rejects.toMatchObject(REPLACED)
			await devices(next)
		})

		it('another process takes one over, and the socket of the first is told once', async () => {
			const [store, other] = [await open(), await open()]
			const first = await openPaired(store)
			const onReplaced = jest.fn()
			const keys = first.state.keys.claim!(onReplaced)
			await devices(keys)
			const second = await other.account('alice')
			expect(onReplaced).not.toHaveBeenCalled()
			await expect(devices(keys)).rejects.toMatchObject(REPLACED)
			expect(onReplaced).toHaveBeenCalledTimes(1)
			expect(onReplaced.mock.calls[0]![0]).toMatchObject(REPLACED)
			// from then on nothing is read either, and the app has no error to handle
			await expect(keys.get('session', ['1.0'])).rejects.toMatchObject(REPLACED)
			await expect(first.saveCreds()).resolves.toBeUndefined()
			expect(onReplaced).toHaveBeenCalledTimes(1)
			await devices(second.state.keys, '2')
			expect(await second.state.keys.get('device-list', ['1', '2'])).toEqual({ '1': ['0'], '2': ['0'] })
		})

		it('the last claim counts, also one that the listener of the one before makes', async () => {
			const { state } = await openPaired(await open())
			let last: SignalKeyStore | undefined
			state.keys.claim!(() => (last = state.keys.claim!(() => {})))
			const onReplaced = jest.fn()
			const next = state.keys.claim!(onReplaced)
			await devices(last!)
			await expect(devices(next)).rejects.toMatchObject(REPLACED)
			expect(onReplaced).toHaveBeenCalledTimes(1)
		})

		it('a session upsert checks the owner in the same statement, even after another process takes over', async () => {
			const [store, other] = [await open(), await open()]
			const { state } = await openPaired(store)
			const first = sessionFromGo(fixtureRows('whatsmeow_sessions')[0]!.session)
			const later = sessionFromGo(fixtureRows('whatsmeow_sessions')[1]!.session)
			const save = (value: typeof first) => state.keys.set({ session: { '9222_1.7': value } })
			await save(first)
			await other.account('alice')
			const before = await dump(current.database)
			await expect(save(later)).rejects.toMatchObject(REPLACED)
			expect(await dump(current.database)).toEqual(before)
		})

		it('saves a message secret and its timestamps together only for the current owner', async () => {
			const [store, other] = [await open(), await open()]
			const { state } = await openPaired(store)
			const id = 'group@g.us_9222@lid_M1'
			const first = { secret: randomBytes(32), timestampS: 100, expiresAtS: 200 }
			const next = { secret: randomBytes(32), timestampS: 300, expiresAtS: 400 }
			await state.keys.set({ 'message-secret': { [id]: first } })
			const current = await other.account('alice')
			await expect(state.keys.set({ 'message-secret': { [id]: next } })).rejects.toMatchObject(REPLACED)
			expect(await current.state.keys.get('message-secret', [id])).toEqual({ [id]: first })
			await current.state.keys.set({ 'message-secret': { [id]: next } })
			expect(await current.state.keys.get('message-secret', [id])).toEqual({ [id]: next })
		})

		it.each(['here', 'by another process'])('one that was replaced %s does not stay in memory', async where => {
			// needs V8's garbage collector
			if (process.versions.bun !== undefined) return
			setFlagsFromString('--expose-gc')
			const gc = runInNewContext('gc') as () => void
			const [store, other] = [await open(), await open()]
			await openPaired(store)
			// each of these keeps a whole socket in memory
			const listeners: WeakRef<object>[] = []
			for (let i = 0; i < 10; i++) {
				const { state } = await store.account('alice')
				const onReplaced = () => {}

				const keys = state.keys.claim!(onReplaced)
				await devices(keys, String(i))
				if (where === 'by another process') {
					await other.account('alice')
					await expect(devices(keys)).rejects.toMatchObject(REPLACED)
				}

				listeners.push(new WeakRef(onReplaced))
			}

			// here the last one has the account
			const replaced = listeners.slice(0, -1)
			for (let i = 0; i < 20 && replaced.some(listener => listener.deref()); i++) {
				await new Promise(resolve => setTimeout(resolve, 10))
				gc()
			}

			expect(replaced.filter(listener => listener.deref())).toHaveLength(0)
		})

		it('a replaced one can still be closed, and the store waits for what it had begun', async () => {
			if (current.database.dialect !== 'postgres') return
			let resume = () => {}

			let isHeld = false
			const store = await openWithHook((sql, when) => {
				if (!isHeld || when !== 'before' || !sql.startsWith('INSERT INTO baileys_sql_keys')) return
				isHeld = false
				return new Promise<void>(resolve => (resume = resolve))
			})
			const first = await openPaired(store)
			isHeld = true
			const saving = devices(first.state.keys).catch((error: unknown) => error)
			const again = await store.account('alice')
			let isClosed = false
			const closing = store.close().then(() => (isClosed = true))
			await new Promise(resolve => setTimeout(resolve, 50))
			expect(isClosed).toBe(false)
			resume()
			await closing
			expect(await saving).toMatchObject(REPLACED)
			await expect(first.close()).resolves.toBeUndefined()
			await expect(again.close()).resolves.toBeUndefined()
		})

		it('a second socket replaces the first, and makes new group keys', async () => {
			const store = await open()
			const { state } = await openPaired(store)
			const onReplaced = jest.fn()
			const first = baileysSide(state.creds, state.keys.claim!(onReplaced))
			await first.encryptGroup(FIXTURE.group, 'one')
			expect(await first.repository.hasSenderKey({ group: FIXTURE.group, meId: LID })).toBe(true)
			const second = baileysSide(state.creds, state.keys.claim!(jest.fn()))
			expect(onReplaced).toHaveBeenCalledTimes(1)
			await expect(first.encryptGroup(FIXTURE.group, 'two')).rejects.toThrow('Another socket')
			expect(await second.repository.hasSenderKey({ group: FIXTURE.group, meId: LID })).toBe(false)
			await second.encryptGroup(FIXTURE.group, 'three')
			expect(await second.repository.hasSenderKey({ group: FIXTURE.group, meId: LID })).toBe(true)
		})

		it('a closed one refuses everything, and tells a new socket', async () => {
			const store = await open()
			const { state, saveCreds, close } = await openPaired(store)
			const saving = devices(state.keys)
			await close()
			await saving
			await expect(devices(state.keys)).rejects.toThrow('closed')
			await expect(saveCreds()).rejects.toThrow('closed')
			const onReplaced = jest.fn()
			const keys = state.keys.claim!(onReplaced)
			await expect(devices(keys)).rejects.toThrow('closed')
			expect(onReplaced).toHaveBeenCalledTimes(1)
			await close()
			const again = await store.account('alice')
			expect(await again.state.keys.get('device-list', ['1'])).toEqual({ '1': ['0'] })
		})

		it('a deleted one refuses everything, in every process', async () => {
			const [store, other] = [await open(), await open()]
			const { state } = await openPaired(store)
			await devices(state.keys)
			const onReplaced = jest.fn()
			const keys = state.keys.claim!(onReplaced)
			expect(await other.deleteAccount('alice')).toBe(true)
			expect(await other.deleteAccount('alice')).toBe(false)
			await expect(devices(keys)).rejects.toMatchObject(REPLACED)
			expect(onReplaced).toHaveBeenCalledTimes(1)
			const contents = await dump(current.database)
			for (const [table, rows] of Object.entries(contents)) {
				if (!table.endsWith('_version') || table.includes('app_state')) expect([table, rows]).toEqual([table, []])
			}
		})

		it('a closed store refuses everything, after it has saved what it was given', async () => {
			const store = await open()
			const { state, saveCreds } = await openPaired(store)
			const saving = devices(state.keys)
			await store.close()
			await saving
			await store.close()
			for (const call of [
				() => state.keys.get('session', ['1.0']),
				() => devices(state.keys),
				saveCreds,
				() => store.account('alice'),
				() => store.listAccounts(),
				() => store.deleteAccount('alice')
			]) {
				await expect(call()).rejects.toThrow('closed')
			}

			const onReplaced = jest.fn()
			state.keys.claim!(onReplaced)
			await Promise.resolve()
			expect(onReplaced).toHaveBeenCalledWith(expect.objectContaining({ message: 'This auth store is closed' }))
			expect(await current.database.query('SELECT id FROM baileys_sql_keys')).toEqual([{ id: '1' }])
		})

		it('a replaced one is not retried, and its cache is not used', async () => {
			const [store, other] = [await open(), await open()]
			const { state } = await openPaired(store)
			const cached = makeCacheableSignalKeyStore(state.keys, silent)
			const onReplaced = jest.fn()
			const keys = addTransactionCapability(cached.claim!(onReplaced), silent, {
				maxCommitRetries: 5,
				delayBetweenTriesMs: 60_000
			})
			await keys.transaction(() => devices(keys), 'test')
			await other.account('alice')
			// would take minutes with retries
			await expect(keys.transaction(() => devices(keys, '2'), 'test')).rejects.toMatchObject(REPLACED)
			expect(onReplaced).toHaveBeenCalledTimes(1)
			await expect(cached.get('device-list', ['1'])).rejects.toMatchObject(REPLACED)
		})
	})

	it('are not harmed by the damaged credentials of another one', async () => {
		const store = await open()
		await (await store.account('new')).close()
		await openPaired(store)
		await current.database.query("UPDATE baileys_sql_accounts SET creds = '{broken' WHERE id = 'new'")
		await expect(store.account('new')).rejects.toThrow()
		const alice = await store.account('alice')
		await alice.saveCreds()
		expect(await store.deleteAccount('new')).toBe(true)
		expect((await store.account('new')).state.creds.me).toBeUndefined()
	})

	it.each(['', 'x\ud800', '\udc00', 'a\0b'])('cannot have the ID %j', async id => {
		const store = await open()
		for (const call of [store.account(id), store.deleteAccount(id)]) {
			await expect(call).rejects.toThrow('account ID must be')
		}
	})

	it('keeps a read between two session saves in order', async () => {
		const { state } = await openPaired(await open())
		const id = '9222_1.7'
		const [one, two] = fixtureRows('whatsmeow_sessions').map(row => sessionFromGo(row.session))
		const first = state.keys.set({ session: { [id]: one! } })
		const reading = state.keys.get('session', [id])
		const second = state.keys.set({ session: { [id]: two! } })
		await Promise.all([first, second])
		expect((await reading)[id]).toEqual(one)
		expect((await state.keys.get('session', [id]))[id]).toEqual(two)
	})

	it('saves concurrent sessions together and reports success only after commit', async () => {
		const order: string[] = []
		const store = await openWithHook((sql, when) => {
			if (when === 'after' && (sql === 'COMMIT' || sql.startsWith('WITH account'))) order.push('commit')
		})
		const { state } = await openPaired(store)
		const record = sessionFromGo(fixtureRows('whatsmeow_sessions')[0]!.session)
		order.length = 0
		await Promise.all(
			['9222_1.7', '9333_1.8'].map(async id => {
				await state.keys.set({ session: { [id]: record } })
				order.push('saved')
			})
		)
		expect(order).toEqual(['commit', 'saved', 'saved'])
	})

	it('saves a session alone in one statement', async () => {
		const statements: string[] = []
		const store = await openWithHook((sql, when) => {
			if (when === 'before') statements.push(sql.split(' ', 1)[0]!)
		})
		const { state } = await openPaired(store)
		const record = sessionFromGo(fixtureRows('whatsmeow_sessions')[0]!.session)
		statements.length = 0
		await state.keys.set({ session: { '9222_1.7': record } })
		expect(statements).toHaveLength(1)
	})

	it('keeps the other account’s session when one owner in a SQLite commit was replaced', async () => {
		if (current.database.dialect !== 'sqlite') return
		let commits = 0
		const store = await openWithHook((sql, when) => {
			if (when === 'after' && sql === 'COMMIT') commits++
		})
		const alice = await openPaired(store)
		const bob = await openPaired(store, 'bob', '555:1@s.whatsapp.net', '9555:1@lid')
		await (await open()).account('alice')
		const record = sessionFromGo(fixtureRows('whatsmeow_sessions')[0]!.session)
		commits = 0
		const [first, second] = await Promise.allSettled([
			alice.state.keys.set({ session: { '9222_1.7': record } }),
			bob.state.keys.set({ session: { '9333_1.8': record } })
		])
		expect(first).toMatchObject({ status: 'rejected', reason: REPLACED })
		expect(second.status).toBe('fulfilled')
		expect(commits).toBe(1)
		expect(await current.database.query('SELECT their_id FROM whatsmeow_sessions')).toEqual([{ their_id: '9333_1:8' }])
	})

	it('finishes sessions that are saved together before another process gets the account', async () => {
		if (current.database.dialect === 'sqlite') return
		const other = await open()
		const ids = ['9222_1.7', '9333_1.8', '9444_1.9']
		const take = async () => {
			const { state } = await other.account('alice')
			// right away, as the sessions must be there by then
			return { taken: state, seen: Object.keys(await state.keys.get('session', ids)).sort() }
		}

		let taking: ReturnType<typeof take> | undefined
		let isSaving = false
		const store = await openWithHook((sql, when) => {
			if (!isSaving || taking || when !== 'before' || !sql.includes('INSERT INTO whatsmeow_sessions')) return
			// while the statement runs, as that takes 300 ms
			setTimeout(() => (taking = take()), 100)
		})
		await current.database.query(
			'CREATE FUNCTION wait() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(0.1); RETURN new; END $$'
		)
		await current.database.query(
			'CREATE TRIGGER wait BEFORE INSERT ON whatsmeow_sessions FOR EACH ROW EXECUTE FUNCTION wait()'
		)
		const { state } = await openPaired(store)
		const record = sessionFromGo(fixtureRows('whatsmeow_sessions')[0]!.session)
		const save = () => Promise.allSettled(ids.map(id => state.keys.set({ session: { [id]: record } })))
		isSaving = true
		expect((await save()).map(({ status }) => status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled'])
		const { taken, seen } = await taking!
		expect(seen).toEqual(ids)
		// from now on, all of a group are refused
		await taken.keys.set({ session: Object.fromEntries(ids.map(id => [id, null])) })
		for (const result of await save()) expect(result).toMatchObject({ status: 'rejected', reason: REPLACED })
		expect(await taken.keys.get('session', ids)).toEqual({})
	})

	it('gives each caller bytes of its own when they ask for one row by both JIDs', async () => {
		const store = await open()
		const { state } = await openPaired(store)
		const [pn, lid] = ['777@s.whatsapp.net', '9777@lid']
		const secretId = (jid: string) => `${jid}_${jid}_M1`
		await state.keys.set({ 'lid-mapping': { '777': '9777', '9777_reverse': '777' } })
		await state.keys.set({
			tctoken: { [lid]: { token: Buffer.from([1, 2, 3]), timestamp: '5' } },
			'message-secret': { [secretId(lid)]: { secret: Buffer.alloc(32, 7) } as never }
		})
		const [byPn, byLid] = await Promise.all([pn, lid].map(jid => state.keys.get('tctoken', [jid])))
		byPn![pn]!.token[0] = 9
		expect([...byLid![lid]!.token]).toEqual([1, 2, 3])
		const [secretByPn, secretByLid] = await Promise.all(
			[pn, lid].map(jid => state.keys.get('message-secret', [secretId(jid)]))
		)
		secretByPn![secretId(pn)]!.secret[0] = 9
		expect(secretByLid![secretId(lid)]!.secret[0]).toBe(7)
	})

	it('isolates a failed session save from others queued with it', async () => {
		const store = await open()
		const { state } = await openPaired(store)
		const record = sessionFromGo(fixtureRows('whatsmeow_sessions')[0]!.session)
		await current.database.query(
			current.database.dialect === 'postgres'
				? "ALTER TABLE whatsmeow_sessions ADD CHECK (their_id <> '9333_1:8')"
				: "CREATE TRIGGER refuse BEFORE INSERT ON whatsmeow_sessions WHEN new.their_id = '9333_1:8' BEGIN SELECT RAISE(ABORT, 'refused'); END"
		)
		const ids = ['9222_1.7', '9333_1.8', '9444_1.9']
		const results = await Promise.allSettled(ids.map(id => state.keys.set({ session: { [id]: record } })))
		expect(results.map(result => result.status)).toEqual(['fulfilled', 'rejected', 'fulfilled'])
		expect(Object.keys(await state.keys.get('session', ids)).sort()).toEqual([ids[0], ids[2]])
	})

	it.each([
		['the database is locked', 'BEGIN'],
		['the connection is cut', 'INSERT INTO whatsmeow_sessions']
	])('tries sessions that are saved together only once while %s', async (_, failing) => {
		const isDown = failing === 'BEGIN' ? 'database is locked' : 'Connection terminated unexpectedly'
		let attempts = 0
		let isFailing = false
		const store = await openWithHook((sql, when) => {
			if (!isFailing || when !== 'before') return
			// a statement of its own has no BEGIN
			if (!sql.startsWith(failing) && !sql.includes('INSERT INTO')) return
			attempts++
			throw new Error(isDown)
		})
		const { state } = await openPaired(store)
		const record = sessionFromGo(fixtureRows('whatsmeow_sessions')[0]!.session)
		const ids = ['9222_1.7', '9333_1.8', '9444_1.9']
		const save = () => Promise.allSettled(ids.map(id => state.keys.set({ session: { [id]: record } })))
		isFailing = true
		for (const result of await save()) expect(result).toMatchObject({ status: 'rejected', reason: { message: isDown } })
		expect(attempts).toBe(1)
		isFailing = false
		for (const { status } of await save()) expect(status).toBe('fulfilled')
	})

	it('stops trying sessions one by one when the database goes away meanwhile', async () => {
		let inserts = 0
		const store = await openWithHook((sql, when) => {
			if (when !== 'before' || !sql.includes('INSERT INTO whatsmeow_sessions')) return
			inserts++
			if (inserts === 1) throw refusal(current.database.dialect)
			if (inserts === 3) throw new Error('Connection terminated unexpectedly')
		})
		const { state } = await openPaired(store)
		const record = sessionFromGo(fixtureRows('whatsmeow_sessions')[0]!.session)
		const ids = ['9222_1.7', '9333_1.8', '9444_1.9', '9555_1.1']
		const results = await Promise.allSettled(ids.map(id => state.keys.set({ session: { [id]: record } })))
		expect(results.map(({ status }) => status)).toEqual(['fulfilled', 'rejected', 'rejected', 'rejected'])
		expect(inserts).toBe(3)
	})

	it('makes new group keys after a session could not be saved, even if it closes at once', async () => {
		let isFailing = false
		const store = await openWithHook((sql, when) => {
			if (isFailing && when === 'before' && sql.startsWith('INSERT INTO whatsmeow_sessions')) throw new Error('full')
		})
		const { state, close } = await openPaired(store)
		await state.keys.set({ 'sender-key-memory': { 'group@g.us': { '9222:7@lid': true } } })
		isFailing = true
		const record = sessionFromGo(fixtureRows('whatsmeow_sessions')[0]!.session)
		const saving = state.keys.set({ session: { '9222_1.7': record } })
		const [saved, closed] = await Promise.allSettled([saving, close()])
		expect([saved.status, closed.status]).toEqual(['rejected', 'fulfilled'])
		expect(await current.database.query("SELECT id FROM baileys_sql_keys WHERE type = 'sender-key-memory'")).toEqual([])
	})

	it('never retries a group of session saves after losing the commit reply', async () => {
		let lost = false
		let inserts = 0
		const store = await openWithHook((sql, when) => {
			if (when !== 'after') return
			const isSave = sql.includes('INSERT INTO whatsmeow_sessions')
			if (isSave) inserts++
			if (lost && (sql === 'COMMIT' || (isSave && sql.startsWith('WITH')))) throw new Error('no answer')
		})
		const { state } = await openPaired(store)
		const record = sessionFromGo(fixtureRows('whatsmeow_sessions')[0]!.session)
		lost = true
		const ids = ['9222_1.7', '9333_1.8']
		const results = await Promise.allSettled(ids.map(id => state.keys.set({ session: { [id]: record } })))
		lost = false
		expect(results.map(result => result.status)).toEqual(['rejected', 'rejected'])
		expect(inserts).toBe(1)
		expect(Object.keys(await state.keys.get('session', ids)).sort()).toEqual(ids)
	})

	it('save in the order they were asked to', async () => {
		const store = await open()
		const { state } = await openPaired(store)
		await Promise.all(
			Array.from({ length: 30 }, (_, i) => state.keys.set({ 'device-list': { '1': [String(i)], [`n${i}`]: [] } }))
		)
		expect(await state.keys.get('device-list', ['1'])).toEqual({ '1': ['29'] })
	})

	it('work side by side in one database', async () => {
		const store = await open()
		const accounts = await Promise.all(
			Array.from({ length: 8 }, (_, i) => openPaired(store, `account ${i}`, `55${i}:1@s.whatsapp.net`, `955${i}:1@lid`))
		)
		const mappings = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`${600 + i}`, `${9600 + i}`]))
		const reversed = Object.fromEntries(Object.entries(mappings).reverse())
		// all of them write to the table that they share, in opposite orders
		await Promise.all(
			accounts.flatMap(({ state, saveCreds }, i) => [
				state.keys.set({ 'lid-mapping': i % 2 ? mappings : reversed, 'device-list': { '1': [String(i)] } }),
				saveCreds()
			])
		)
		for (const [i, { state }] of accounts.entries()) {
			expect(await state.keys.get('device-list', ['1'])).toEqual({ '1': [String(i)] })
		}

		expect(await accounts[0]!.state.keys.get('lid-mapping', Object.keys(mappings))).toEqual(mappings)
	})
})

/** One change of every kind, each to a database with the account of the fixture. */
const CHANGES: [name: string, change: (store: AuthStore) => Promise<() => Promise<unknown>>][] = [
	['opening an account', async store => () => store.account(FIXTURE.jid)],
	[
		'saving keys',
		async store => {
			const { state } = await store.account(FIXTURE.jid)
			const [sessions, senderKeys] = [fixtureRows('whatsmeow_sessions'), fixtureRows('whatsmeow_sender_keys')]
			const data: SignalDataSet = {
				'pre-key': { '1': null, '50': Curve.generateKeyPair() },
				session: {
					'9222_1.7': sessionFromGo(sessions[1]!.session),
					'333.2': null,
					'444.0': sessionFromGo(sessions[0]!.session)
				},
				'identity-key': { '444.0': randomBytes(32), '333.2': randomBytes(32) },
				'sender-key': { [`${FIXTURE.group}::333::2`]: senderKeyFromGo(senderKeys[0]!.sender_key) },
				'sender-key-memory': { [FIXTURE.group]: { '9222:7@lid': true } },
				'app-state-sync-version': {
					regular_low: {
						version: 3,
						hash: randomBytes(128),
						indexValueMap: { [randomBytes(32).toString('base64')]: { valueMac: randomBytes(32) } }
					}
				},
				'lid-mapping': { '333': '9333' },
				'device-list': { '333': ['2'] },
				tctoken: { '222@s.whatsapp.net': null, '333@s.whatsapp.net': { token: randomBytes(9), timestamp: '5' } },
				'message-secret': {
					[`${FIXTURE.group}_9222@lid_M1`]: null,
					[`${FIXTURE.group}_9222@lid_M2`]: { secret: randomBytes(32) }
				}
			}
			return async () => state.keys.set(data)
		}
	],
	[
		'saving credentials',
		async store => {
			const { state, saveCreds } = await store.account(FIXTURE.jid)
			state.creds.nextPreKeyId = 99
			state.creds.me!.name = 'New name'
			return saveCreds
		}
	],
	[
		'linking the number again',
		async store => {
			const { state, saveCreds } = await store.account('again')
			pair(state.creds, FIXTURE.jid, FIXTURE.lid)
			return saveCreds
		}
	],
	['deleting an account', async store => () => store.deleteAccount(FIXTURE.jid)],
	[
		'closing an account that learned a LID',
		async store => {
			const { state, close } = await store.account(FIXTURE.jid)
			await state.keys.set({ 'lid-mapping': { '333': '9333' } })
			return close
		}
	],
	[
		'clearing the keys',
		async store => {
			const { state } = await store.account(FIXTURE.jid)
			return async () => state.keys.clear!()
		}
	]
]

describe.each(DATABASES)('a failure in %s', (_, makeDatabase) => {
	const { current, openWithHook } = useDatabase(makeDatabase)
	beforeEach(() => insertFixture(current.database))

	it.each(CHANGES)('at any statement while %s changes nothing, and the next try works', async (_, prepare) => {
		let failAt = Infinity
		let count = 0
		const store = await openWithHook((_, when) => {
			if (when === 'before' && ++count === failAt) throw new Error('lost power')
		})
		const change = await prepare(store)
		const before = await dump(current.database)
		let statements = 0
		for (; ; statements++) {
			count = 0
			failAt = statements + 1
			const isDone = await change().then(
				() => true,
				error => {
					expect(error).toMatchObject({ message: 'lost power' })
					return false
				}
			)
			if (isDone) break
			expect(await dump(current.database)).toEqual(before)
		}

		failAt = Infinity
		// at least the transaction, the check of the owner and one change
		expect(statements).toBeGreaterThanOrEqual(4)
		expect(await dump(current.database)).not.toEqual(before)
	})

	it.each(CHANGES)('to hear that %s was saved does no harm when it is done again', async (name, prepare) => {
		let isLost = false
		const store = await openWithHook((sql, when) => {
			if (isLost && sql === 'COMMIT' && when === 'after') throw new Error('no answer')
		})
		const change = await prepare(store)
		isLost = true
		// this one finds out by itself, see below
		if (name === 'opening an account' && current.database.dialect === 'postgres') await change()
		else await expect(change()).rejects.toThrow('no answer')
		const saved = await dump(current.database)
		isLost = false
		await change()
		const again = await dump(current.database)
		// opening an account puts another random token there each time
		const withoutOwner = ({ baileys_sql_accounts: accounts, ...tables }: Record<string, string[]>) => ({
			...tables,
			accounts: accounts!.map(row => ({ ...JSON.parse(row), owner: '' }))
		})
		expect(withoutOwner(again)).toEqual(withoutOwner(saved))
	})

	it.each([0, 300])('to hear that an account was opened keeps what is in use, also %i ms before that', async ms => {
		if (current.database.dialect === 'sqlite') return
		const { Pool } = (await import('pg')).default
		const pool = new Pool({ connectionString: current.database.address })
		// connections that are cut when the database is dropped
		pool.on('error', () => {})
		try {
			const losing = makeLosingPool(pool)
			const store = await openPostgresAuthStore({ pool: losing.pool, logger: silent })
			const first = await store.account(FIXTURE.jid)
			const onReplaced = jest.fn()
			first.state.keys.claim!(onReplaced)
			// not saved yet
			first.state.creds.accountSyncCounter = 7
			losing.commitAfterMs = ms
			const second = await store.account(FIXTURE.jid)
			expect(losing.commitAfterMs).toBeUndefined()
			expect(second.state.creds).toBe(first.state.creds)
			expect(onReplaced).toHaveBeenCalledWith(expect.objectContaining({ message: 'This account was opened again' }))
			await devices(second.state.keys)
			await second.saveCreds()
			await store.close()
		} finally {
			await pool.end()
		}
	})

	describe('while a session is saved alone', () => {
		const id = '9777_1.1'
		const [older, newer] = fixtureRows('whatsmeow_sessions').map(row => sessionFromGo(row.session))
		const LATER: [name: string, change: NonNullable<SignalDataSet['session']>][] = [
			['one session', { [id]: newer! }],
			['two sessions', { [id]: newer!, '9888_1.1': newer! }],
			['its deletion', { [id]: null }]
		]

		it.each(
			['has no answer in time', 'loses its connection'].flatMap(how =>
				LATER.map(([name, change]) => [how, name, change] as const)
			)
		)('and %s, the database ends up with %s that came later', async (how, _name, change) => {
			if (current.database.dialect === 'sqlite') return
			const { Pool } = (await import('pg')).default
			const isTimeout = how === 'has no answer in time'
			const pool = new Pool({
				connectionString: current.database.address,
				query_timeout: isTimeout ? 700 : undefined
			})
			pool.on('error', () => {})
			const cuts: (() => void)[] = []
			pool.on('connect', client => {
				const { connection } = client as unknown as { connection: { stream: { destroy(): void } } }
				cuts.push(() => connection.stream.destroy())
			})
			const others = new Pool({ connectionString: current.database.address })
			others.on('error', () => {})
			const count = async (condition: string) => {
				const { rows } = await others.query(
					`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND ${condition}`
				)
				return rows.length
			}

			const until = async (isDone: () => Promise<boolean>) => {
				while (!(await isDone())) await new Promise(resolve => setTimeout(resolve, 10))
			}

			const blocker = await others.connect()
			let isBlocking = true
			try {
				const store = await openPostgresAuthStore({ pool, logger: silent })
				const { state } = await store.account(FIXTURE.jid)
				await blocker.query('BEGIN')
				await blocker.query('LOCK TABLE whatsmeow_sessions IN SHARE MODE')

				const saving = expect(state.keys.set({ session: { [id]: older! } })).rejects.toThrow()
				await until(async () => (await count("wait_event_type = 'Lock'")) === 1)
				if (!isTimeout) for (const cut of cuts) cut()
				await saving
				// the server doesn't know yet that nobody waits for this one
				expect(await count("wait_event_type = 'Lock'")).toBe(1)

				const saved = state.keys.set({ session: change })
				await until(async () => (await count("wait_event_type = 'Lock'")) === 2)
				await blocker.query('COMMIT')
				isBlocking = false
				await saved
				await until(async () => (await count("state <> 'idle'")) === 0)
				expect((await state.keys.get('session', [id]))[id]).toEqual(change[id] ?? undefined)
				await store.close()
			} finally {
				// closes the connection if it still holds the lock, as the others would wait for it
				blocker.release(isBlocking)
				await pool.end()
				await others.end()
			}
		})
	})

	it('to open an account again leaves it to the socket that has it', async () => {
		let isLost = false
		let lookups = 0
		const store = await openWithHook((sql, when) => {
			if (when !== 'before') return
			if (isLost && sql === 'COMMIT') throw new Error('no answer')
			// the first tries to find out fail too
			if (isLost && sql.startsWith('SELECT owner') && ++lookups < 3) throw new Error('Connection terminated')
		})
		const { state } = await store.account(FIXTURE.jid)
		const onReplaced = jest.fn()
		const keys = state.keys.claim!(onReplaced)
		isLost = true
		await expect(store.account(FIXTURE.jid)).rejects.toThrow('no answer')
		isLost = false
		expect(lookups).toBe(current.database.dialect === 'postgres' ? 3 : 0)
		await devices(keys)
		expect(onReplaced).not.toHaveBeenCalled()
	})

	it('gives an error without a word of the row', async () => {
		let logs = ''
		const store = await openWithHook(() => {}, P({ level: 'trace' }, { write: line => void (logs += line) }))
		const { state, saveCreds } = await store.account(FIXTURE.jid)
		// a column refuses it, and Postgres would quote the whole row
		state.creds.signedPreKey.keyId = 0x1000000
		const error = await saveCreds().then(
			() => undefined,
			(err: Error) => err
		)
		// not `toBeInstanceOf`, as the error of a native driver comes from outside the test's context
		expect(error?.stack).toBeDefined()
		const text = [
			logs,
			error!.stack,
			...Object.getOwnPropertyNames(error).map(name => JSON.stringify(error![name as keyof Error]))
		]
			.join('\n')
			.toLowerCase()
		const { noiseKey, signedIdentityKey, signedPreKey, advSecretKey } = state.creds
		const secrets = [
			noiseKey.private,
			signedIdentityKey.private,
			signedPreKey.keyPair.private,
			Buffer.from(advSecretKey, 'base64')
		]
		for (const secret of secrets) {
			for (const encoding of ['hex', 'base64'] as const) {
				expect(text).not.toContain(Buffer.from(secret).toString(encoding).slice(0, 12).toLowerCase())
			}
		}

		for (const word of [FIXTURE.jid, FIXTURE.lid, 'name of 111']) expect(text).not.toContain(word)
		// or closing would try it again
		state.creds.signedPreKey.keyId = 1
		await saveCreds()
	})

	it('of a connection that nobody uses is heard, and does not end the process', async () => {
		if (current.database.dialect === 'sqlite') return
		const { Pool } = (await import('pg')).default
		const pool = new Pool({ connectionString: current.database.address })
		try {
			let logs = ''
			const logger = P({}, { write: line => void (logs += line) })
			const store = await openPostgresAuthStore({ pool, logger })
			// as `pg` does it
			pool.emit('error', Object.assign(new Error('cut'), { client: { password: 'secret' } }), {} as never)
			expect(logs).toContain('"message":"cut"')
			expect(logs).not.toContain('secret')
			await store.close()
			expect(pool.listenerCount('error')).toBe(0)
		} finally {
			// `end()` doesn't wait until Postgres has closed the connections, and dropping the database cuts what is left
			pool.on('error', () => {})
			await pool.end()
		}
	})

	it.each(['the account', 'the store'])(
		'of a connection does not keep %s from saving before it closes',
		async closing => {
			if (current.database.dialect === 'sqlite') return
			let failures = 0
			const store = await openWithHook((sql, when) => {
				if (!failures || when !== 'before' || !sql.startsWith('UPDATE baileys_sql_accounts SET jid')) return
				failures--
				throw new Error('Connection terminated unexpectedly')
			})
			const { state, saveCreds, close } = await store.account(FIXTURE.jid)
			state.keys.claim!(() => {})
			failures = 1
			state.creds.accountSyncCounter = 7
			const saved = saveCreds()
			const closed = (closing === 'the store' ? store : { close }).close()
			// too late, also for the next try of the save above
			state.creds.accountSyncCounter = 99
			state.creds.signedIdentityKey.private.fill(1)
			await closed
			await expect(saved).resolves.toBeUndefined()
			expect(failures).toBe(0)
			// a socket that goes on gets no error that would end the process
			await expect(saveCreds()).resolves.toBeUndefined()
			const other = await openWithHook(() => {})
			const { state: found } = await other.account(FIXTURE.jid, { readOnly: true })
			expect(found.creds.accountSyncCounter).toBe(7)
		}
	)

	describe('to save the credentials is made good on close:', () => {
		/** An account in a store that can't save credentials while `isBroken`. */
		const start = async (id = FIXTURE.jid) => {
			const db = { isBroken: false, writes: 0 }
			const store = await openWithHook((sql, when) => {
				if (when !== 'before' || !sql.startsWith('UPDATE baileys_sql_accounts SET jid')) return
				if (db.isBroken) throw new Error('disk full')
				db.writes++
			})
			const account = await store.account(id)
			db.writes = 0
			return { db, store, ...account }
		}

		const readRow = async () => {
			const [row] = await current.database.query<{ owner: string }>('SELECT owner FROM baileys_sql_accounts')
			const { state } = await (await openWithHook(() => {})).account(FIXTURE.jid, { readOnly: true })
			return { isReleased: row!.owner === '', counter: state.creds.accountSyncCounter }
		}

		it.each(['the account', 'the store'])('by %s, with what the app wanted to save', async closing => {
			const { db, store, state, saveCreds, close } = await start()
			db.isBroken = true
			state.creds.accountSyncCounter = 7
			await expect(saveCreds()).rejects.toThrow('disk full')
			db.isBroken = false
			state.creds.accountSyncCounter = 99
			await (closing === 'the store' ? store : { close }).close()
			expect(await readRow()).toEqual({ isReleased: true, counter: 7 })
			expect(db.writes).toBe(1)
		})

		it('not when a later save has worked', async () => {
			const { db, state, saveCreds, close } = await start()
			db.isBroken = true
			await expect(saveCreds()).rejects.toThrow('disk full')
			db.isBroken = false
			state.creds.accountSyncCounter = 7
			await saveCreds()
			expect(db.writes).toBe(1)
			await close()
			expect(db.writes).toBe(1)
			expect(await readRow()).toEqual({ isReleased: true, counter: 7 })
		})

		it('or the account is not released, until a later call works', async () => {
			const { db, state, saveCreds, close } = await start()
			db.isBroken = true
			state.creds.accountSyncCounter = 7
			await expect(saveCreds()).rejects.toThrow('disk full')
			const both = await Promise.allSettled([close(), close()])
			expect(both.map(({ status }) => status)).toEqual(['rejected', 'rejected'])
			expect((await readRow()).isReleased).toBe(false)
			db.isBroken = false
			await Promise.all([close(), close()])
			await close()
			expect(db.writes).toBe(1)
			expect(await readRow()).toEqual({ isReleased: true, counter: 7 })
		})

		it.each(['the account', 'the store'])('by %s, after closing the store has failed', async closing => {
			const { db, store, state, saveCreds, close } = await start()
			db.isBroken = true
			state.creds.accountSyncCounter = 7
			await expect(saveCreds()).rejects.toThrow('disk full')
			const both = await Promise.allSettled([store.close(), store.close()])
			expect(both.map(({ status }) => status)).toEqual(['rejected', 'rejected'])
			// it is closed for everything else
			await expect(store.listAccounts()).rejects.toThrow('closed')
			await expect(store.close()).rejects.toThrow('disk full')
			expect((await readRow()).isReleased).toBe(false)
			db.isBroken = false
			await (closing === 'the store' ? store : { close }).close()
			expect(await readRow()).toEqual({ isReleased: true, counter: 7 })
			await store.close()
			await store.close()
			expect(db.writes).toBe(1)
		})

		it('also for a device that was just linked', async () => {
			const { db, state, saveCreds, close } = await start('new')
			pair(state.creds, JID, LID)
			db.isBroken = true
			await expect(saveCreds()).rejects.toThrow('disk full')
			db.isBroken = false
			await close()
			const devices = await current.database.query('SELECT jid FROM whatsmeow_device ORDER BY jid')
			expect(devices).toEqual([{ jid: FIXTURE.jid }, { jid: JID }])
		})

		it('not over whoever has the account by now', async () => {
			const { db, state, saveCreds, close } = await start()
			db.isBroken = true
			state.creds.accountSyncCounter = 7
			await expect(saveCreds()).rejects.toThrow('disk full')
			db.isBroken = false
			const next = await (await openWithHook(() => {})).account(FIXTURE.jid)
			next.state.creds.accountSyncCounter = 8
			await next.saveCreds()
			await close()
			expect(await readRow()).toEqual({ isReleased: false, counter: 8 })
		})

		it('or fails soon while Postgres stays away, and lets the process end', async () => {
			if (current.database.dialect === 'sqlite') return
			const script = join(dirname(fileURLToPath(import.meta.url)), '../../TestUtils/closing-app.ts')
			const loader = process.versions.bun ? [] : ['--import', 'tsx']
			const { stdout } = await promisify(execFile)(
				process.execPath,
				[...loader, script, current.database.address, FIXTURE.jid],
				{ timeout: 20_000, env: { ...process.env, NODE_OPTIONS: '' } }
			)
			const { results, ms } = JSON.parse(stdout)
			expect(results).toEqual(['rejected', 'rejected', 'rejected'])
			// the save tries for 4.25 seconds, and closing once more
			expect(ms).toBeLessThan(6000)
			expect((await readRow()).isReleased).toBe(false)
		}, 30_000)
	})

	describe('to save the credentials is made good when the account is opened again:', () => {
		/** An account whose changed credentials can't be saved while `isBroken`. */
		const start = async (id = FIXTURE.jid, error = new Error('disk full')) => {
			const db = { isBroken: false }
			const store = await openWithHook((sql, when) => {
				if (db.isBroken && when === 'before' && sql.startsWith('UPDATE baileys_sql_accounts SET jid')) throw error
			})
			return { db, store, ...(await store.account(id)) }
		}

		const savedCounter = async () => {
			const { state } = await (await openWithHook(() => {})).account(FIXTURE.jid, { readOnly: true })
			return state.creds.accountSyncCounter
		}

		it('after closing it has failed', async () => {
			const { db, store, state, saveCreds, close } = await start()
			db.isBroken = true
			state.creds.accountSyncCounter = 7
			await expect(saveCreds()).rejects.toThrow('disk full')
			await expect(close()).rejects.toThrow('disk full')
			// too late, as it is closed
			state.creds.accountSyncCounter = 99
			// neither older credentials nor two accounts that differ
			await expect(store.account(FIXTURE.jid)).rejects.toThrow('disk full')
			db.isBroken = false
			const next = await store.account(FIXTURE.jid)
			expect(next.state.creds.accountSyncCounter).toBe(7)
			expect(await savedCounter()).toBe(7)
			next.state.creds.accountSyncCounter = 8
			await next.saveCreds()
			await close()
			expect(await savedCounter()).toBe(8)
			await devices(next.state.keys)
			await next.close()
		})

		it('with the device that was just linked', async () => {
			const { db, store, state, saveCreds, close } = await start('new')
			pair(state.creds, JID, LID)
			db.isBroken = true
			await expect(saveCreds()).rejects.toThrow('disk full')
			await expect(close()).rejects.toThrow('disk full')
			db.isBroken = false
			const next = await store.account('new')
			expect(next.state.creds.me).toMatchObject({ id: JID, lid: LID })
			expect(next.state.creds.signedIdentityKey).toEqual(state.creds.signedIdentityKey)
			expect(await store.listAccounts()).toContainEqual({ id: 'new', jid: JID })
			await devices(next.state.keys)
			await close()
			await next.close()
		})

		it('while closing it still waits for them', async () => {
			const { db, store, state, saveCreds, close } = await start(
				FIXTURE.jid,
				new Error('Connection terminated unexpectedly')
			)
			state.creds.accountSyncCounter = 7
			db.isBroken = true
			const saved = Promise.allSettled([saveCreds()])
			// in Postgres it waits for another try by now
			if (current.database.dialect === 'postgres') await new Promise(resolve => setTimeout(resolve, 100))
			db.isBroken = false
			const closed = close()
			const next = await store.account(FIXTURE.jid)
			expect(next.state.creds.accountSyncCounter).toBe(7)
			await closed
			await saved
			await next.close()
			expect(await savedCounter()).toBe(7)
		})

		it('by the listener of the socket that is closing', async () => {
			const { store, state, saveCreds, close } = await start()
			const opened: ReturnType<AuthStore['account']>[] = []
			state.keys.claim!(() => opened.push(store.account(FIXTURE.jid)))
			state.creds.accountSyncCounter = 7
			const saved = saveCreds()
			const closed = close()
			const next = await store.account(FIXTURE.jid)
			await Promise.all([saved, closed])
			for (const { state } of [next, ...(await Promise.all(opened))]) {
				expect(state.creds.accountSyncCounter).toBe(7)
			}

			await store.close()
			expect(await savedCounter()).toBe(7)
		})

		it('but not while they are incomplete', async () => {
			let isDurable = false
			const store = await openWithHook((sql, when) => {
				if (when === 'before' && /PRAGMA synchronous = 2|set_config\('synchronous_commit', 'on'/.test(sql))
					isDurable = true
			})
			const { state, saveCreds, close } = await store.account('new')
			pair(state.creds, JID, LID)
			state.creds.account!.deviceSignature = null
			await expect(saveCreds()).rejects.toThrow('incomplete')
			await expect(close()).rejects.toThrow('incomplete')
			await expect(store.account('new')).rejects.toThrow('incomplete')
			state.creds.account!.deviceSignature = Buffer.alloc(64)
			isDurable = false
			const next = await store.account('new')
			expect(next.state.creds.me!.id).toBe(JID)
			// this is the first save of the new device
			expect(isDurable).toBe(true)
			await next.close()
			await close()
		})

		it.each([
			['', 0],
			[', also if the answer to that is late', 100]
		])('with what changed in the meantime%s', async (_, delayMs) => {
			let change: (() => void) | undefined
			let isLate = false
			const store = await openWithHook(async (sql, when) => {
				if (when === 'before' && sql.startsWith('UPDATE baileys_sql_accounts SET jid')) {
					isLate = !!change
					change?.()
					change = undefined
				} else if (when === 'after' && sql === 'COMMIT' && isLate) {
					isLate = false
					await new Promise(resolve => setTimeout(resolve, delayMs))
				}
			})
			const { state, saveCreds } = await store.account(FIXTURE.jid)
			let saved: Promise<unknown> | undefined
			change = () => {
				state.creds.accountSyncCounter = 7
				saved = Promise.allSettled([saveCreds()])
			}

			const next = await store.account(FIXTURE.jid)
			await saved
			expect(next.state.creds.accountSyncCounter).toBe(7)
			await next.close()
			expect(await savedCounter()).toBe(7)
		})

		it('but not over another process that has it by then', async () => {
			let change: (() => void) | undefined
			const store = await openWithHook((sql, when) => {
				if (when !== 'before' || !sql.startsWith('UPDATE baileys_sql_accounts SET jid')) return
				change?.()
				change = undefined
			})
			const { state, saveCreds } = await store.account(FIXTURE.jid)
			let saved: Promise<unknown> | undefined
			change = () => {
				state.creds.accountSyncCounter = 7
				saved = Promise.allSettled([saveCreds()])
			}

			const next = await store.account(FIXTURE.jid)
			await saved
			const other = await (await openWithHook(() => {})).account(FIXTURE.jid)
			other.state.creds.accountSyncCounter = 8
			await other.saveCreds()
			await next.close()
			expect(await savedCounter()).toBe(8)
		})

		it('or the account can be deleted, also when the store could not close', async () => {
			const { db, store, state, saveCreds } = await start()
			db.isBroken = true
			state.creds.accountSyncCounter = 7
			await expect(saveCreds()).rejects.toThrow('disk full')
			const closed = store.close()
			// waits for the answer to that
			const deleted = store.deleteAccount(FIXTURE.jid)
			await expect(closed).rejects.toThrow('disk full')
			expect(await deleted).toBe(true)
			await store.close()
			await expect(store.deleteAccount(FIXTURE.jid)).rejects.toThrow('closed')
			expect(await current.database.query('SELECT jid FROM whatsmeow_device')).toEqual([])
		})
	})

	it('of a connection only delays the credentials', async () => {
		if (current.database.dialect === 'sqlite') return
		let failures = 0
		let commits = 0
		const store = await openWithHook((sql, when) => {
			if (when === 'after' && sql === 'COMMIT') commits++
			if (!failures || when !== 'before' || !sql.startsWith('UPDATE baileys_sql_accounts')) return
			failures--
			throw new Error('Connection terminated unexpectedly')
		})
		const { state, saveCreds } = await store.account(FIXTURE.jid)
		failures = 1
		commits = 0
		state.creds.accountSyncCounter = 6
		const saved = saveCreds()
		state.creds.accountSyncCounter = 7
		await Promise.all([saved, saveCreds()])
		expect(failures).toBe(0)
		// the second call has saved them, so the first one doesn't have to
		expect(commits).toBe(1)
		const copy = await store.account(FIXTURE.jid, { readOnly: true })
		expect(copy.state.creds.accountSyncCounter).toBe(7)
	})

	it('of the connection does not end the process, and the next call gets a new one', async () => {
		if (current.database.dialect === 'sqlite') return
		let isCut = false
		const store = await openWithHook(() => {})
		const { state } = await store.account(FIXTURE.jid)
		const cut = () =>
			current.database.query(
				'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()'
			)
		const saving = Promise.allSettled(Array.from({ length: 200 }, (_, i) => devices(state.keys, String(i))))
		for (let i = 0; i < 5; i++) {
			await new Promise(resolve => setTimeout(resolve, 10))
			await cut().then(
				() => (isCut = true),
				() => {}
			)
		}

		const results = await saving
		expect(isCut).toBe(true)
		await devices(state.keys, 'last')
		const saved = await state.keys.get('device-list', [...results.keys(), 'last'].map(String))
		expect(saved.last).toEqual(['0'])
		// what was reported as saved is there
		for (const [i, { status }] of results.entries()) if (status === 'fulfilled') expect(saved[i]).toEqual(['0'])
	})
})
