import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals'
import { randomBytes } from 'crypto'
import { proto } from 'protococktail'
import type { LTHashState, WAPatchName } from '../../Types'
import { DisconnectReason } from '../../Types'
import { chatModificationToAppPatch, decodePatches, encodeSyncdPatch, newLTHashState } from '../../Utils/chat-utils'
import { signedKeyPair } from '../../Utils/crypto'
import { unpadRandomMax16 } from '../../Utils/generics'
import { getMessageSecretKeyId } from '../../Utils/message-secret-store'
import { DATABASES, type TestDatabase } from '../TestUtils/auth-database'
import {
	baileysSide,
	bytes,
	type Message,
	openInBaileys,
	openInMemory,
	pair,
	type Side
} from '../TestUtils/signal-side'
import {
	buildWhatsmeow,
	cleanUp,
	pairInWhatsmeow,
	runHandoff,
	runReceiver,
	startSender,
	startWhatsmeow,
	type Whatsmeow,
	whatsmeowSide
} from './helpers'

const ALICE = '111:5@s.whatsapp.net'
const ALICE_LID = '9111:5@lid'
const BOB = '222:7@s.whatsapp.net'
const BOB_LID = '9222:7@lid'
const GROUP = '120363000000000001@g.us'

jest.setTimeout(60_000)
beforeAll(() => void buildWhatsmeow(), 600_000)
afterAll(cleanUp)

describe.each(DATABASES)('one %s database in both libraries', (_, makeDatabase) => {
	let database: TestDatabase
	/** Bob is in a database of his own, so that nothing of Alice comes from there. */
	let bobsDatabase: TestDatabase
	let whatsmeow: Whatsmeow
	let bobs: Whatsmeow

	/** In the order they were sent. Each has to be one that Bob hasn't read yet. */
	const decryptAll = async (bob: Side, messages: Message[]) => {
		const texts: string[] = []
		for (const message of messages) texts.push(await bob.decrypt(ALICE_LID, message))
		return texts
	}

	const openWhatsmeow = async () => {
		await whatsmeow.call('open', database.go)
		return whatsmeowSide(whatsmeow, ALICE)
	}

	const restartWhatsmeow = async () => {
		await whatsmeow.kill()
		whatsmeow = startWhatsmeow()
	}

	const learnLids = async ({ call }: Whatsmeow) => {
		await call('put-lid', { lid: '9111@lid', pn: '111@s.whatsapp.net' })
		await call('put-lid', { lid: '9222@lid', pn: '222@s.whatsapp.net' })
	}

	const pairInBaileys = async (id = 'alice') => {
		const alice = await openInBaileys(database, id)
		pair(alice.creds, ALICE, ALICE_LID)
		await alice.saveCreds()
		return alice
	}

	beforeEach(async () => {
		;[database, bobsDatabase] = [await makeDatabase(), await makeDatabase()]
		whatsmeow = startWhatsmeow()
		bobs = startWhatsmeow()
		await bobs.call('open', bobsDatabase.go)
		await pairInWhatsmeow(bobs, BOB, BOB_LID)
		await learnLids(bobs)
	})

	afterEach(async () => {
		await Promise.all([whatsmeow.kill(), bobs.kill()])
		await database.drop()
		await bobsDatabase.drop()
	})

	describe('chats', () => {
		it('go on in Baileys and back in whatsmeow', async () => {
			const bob = whatsmeowSide(bobs, BOB)
			let alice = await openWhatsmeow()
			await pairInWhatsmeow(whatsmeow, ALICE, ALICE_LID)
			await learnLids(whatsmeow)
			expect(await bob.decrypt(ALICE_LID, await alice.encrypt(BOB_LID, 'first', await bob.bundle()))).toBe('first')
			expect(await alice.decrypt(BOB_LID, await bob.encrypt(ALICE_LID, 'second'))).toBe('second')
			const late = await bob.encrypt(ALICE_LID, 'late')
			const later = await bob.encrypt(ALICE_LID, 'later')
			expect(await alice.decrypt(BOB_LID, await bob.encrypt(ALICE_LID, 'third'))).toBe('third')
			await whatsmeow.call('close')

			const inBaileys = await openInBaileys(database, ALICE)
			// a key that whatsmeow skipped, by either address
			expect(await inBaileys.decrypt(BOB, late)).toBe('late')
			await expect(inBaileys.decrypt(BOB_LID, late)).rejects.toThrow()
			expect(await bob.decrypt(ALICE_LID, await inBaileys.encrypt(BOB, 'from Baileys'))).toBe('from Baileys')
			expect(await inBaileys.decrypt(BOB_LID, await bob.encrypt(ALICE_LID, 'to Baileys'))).toBe('to Baileys')
			const lateToBaileys = await bob.encrypt(ALICE_LID, 'late again')
			expect(await inBaileys.decrypt(BOB_LID, await bob.encrypt(ALICE_LID, 'fourth'))).toBe('fourth')
			await inBaileys.close()

			alice = await openWhatsmeow()
			expect(await alice.decrypt(BOB_LID, later)).toBe('later')
			expect(await alice.decrypt(BOB_LID, lateToBaileys)).toBe('late again')
			await expect(alice.decrypt(BOB_LID, late)).rejects.toThrow()
			expect(await bob.decrypt(ALICE_LID, await alice.encrypt(BOB_LID, 'back'))).toBe('back')
			expect(await alice.decrypt(BOB_LID, await bob.encrypt(ALICE_LID, 'done'))).toBe('done')
		})

		it('go on in whatsmeow and back in Baileys', async () => {
			const bob = whatsmeowSide(bobs, BOB)
			let alice = await pairInBaileys()
			const bundle = await alice.bundle()
			// two unanswered messages, so the session still sends its handshake
			const first = await bob.encrypt(ALICE_LID, 'first', bundle)
			expect(first.type).toBe('pkmsg')
			const second = await bob.encrypt(ALICE_LID, 'second')
			expect(await alice.decrypt(BOB_LID, second)).toBe('second')
			await alice.close()

			const inWhatsmeow = await openWhatsmeow()
			expect(await inWhatsmeow.decrypt(BOB_LID, first)).toBe('first')
			expect(await bob.decrypt(ALICE_LID, await inWhatsmeow.encrypt(BOB_LID, 'from whatsmeow'))).toBe('from whatsmeow')
			expect(await inWhatsmeow.decrypt(BOB_LID, await bob.encrypt(ALICE_LID, 'third'))).toBe('third')
			await whatsmeow.call('close')

			alice = await openInBaileys(database, 'alice')
			expect(await bob.decrypt(ALICE_LID, await alice.encrypt(BOB_LID, 'back'))).toBe('back')
			expect(await alice.decrypt(BOB_LID, await bob.encrypt(ALICE_LID, 'done'))).toBe('done')
			await alice.close()
		})

		it('keep a handshake that nobody answered yet', async () => {
			const bob = whatsmeowSide(bobs, BOB)
			const alice = await openWhatsmeow()
			await pairInWhatsmeow(whatsmeow, ALICE, ALICE_LID)
			await learnLids(whatsmeow)
			await alice.encrypt(BOB_LID, 'lost', await bob.bundle())
			await whatsmeow.call('close')

			const inBaileys = await openInBaileys(database, ALICE)
			const second = await inBaileys.encrypt(BOB_LID, 'second')
			expect(second.type).toBe('pkmsg')
			await inBaileys.close()

			const again = await openWhatsmeow()
			const third = await again.encrypt(BOB_LID, 'third')
			expect(third.type).toBe('pkmsg')
			expect(await bob.decrypt(ALICE_LID, third)).toBe('third')
			expect(await bob.decrypt(ALICE_LID, second)).toBe('second')
		})

		it('still read messages of a session that was replaced', async () => {
			const bob = whatsmeowSide(bobs, BOB)
			const alice = await openWhatsmeow()
			await pairInWhatsmeow(whatsmeow, ALICE, ALICE_LID)
			await learnLids(whatsmeow)
			await bob.decrypt(ALICE_LID, await alice.encrypt(BOB_LID, 'one', await bob.bundle()))
			await alice.decrypt(BOB_LID, await bob.encrypt(ALICE_LID, 'two'))
			const old = await bob.encrypt(ALICE_LID, 'on the old session')
			await bob.decrypt(ALICE_LID, await alice.encrypt(BOB_LID, 'new session', await bob.bundle()))
			await alice.decrypt(BOB_LID, await bob.encrypt(ALICE_LID, 'answer'))
			await whatsmeow.call('close')

			const inBaileys = await openInBaileys(database, ALICE)
			expect(await inBaileys.decrypt(BOB_LID, old)).toBe('on the old session')
			expect(await bob.decrypt(ALICE_LID, await inBaileys.encrypt(BOB_LID, 'after'))).toBe('after')
			await inBaileys.close()
			expect(await bob.decrypt(ALICE_LID, await (await openWhatsmeow()).encrypt(BOB_LID, 'end'))).toBe('end')
		})
	})

	describe('groups', () => {
		it('go on with the keys of others, and hand out our own', async () => {
			const bob = whatsmeowSide(bobs, BOB)
			let alice = await openWhatsmeow()
			await pairInWhatsmeow(whatsmeow, ALICE, ALICE_LID)
			await learnLids(whatsmeow)
			const [one, two, three] = [
				await bob.encryptGroup(GROUP, 'one'),
				await bob.encryptGroup(GROUP, 'two'),
				await bob.encryptGroup(GROUP, 'three')
			]
			expect(await alice.decryptGroup(GROUP, BOB_LID, { distribution: one.distribution, data: two.data })).toBe('two')
			const own = await alice.encryptGroup(GROUP, 'from whatsmeow')
			expect(await bob.decryptGroup(GROUP, ALICE_LID, own)).toBe('from whatsmeow')
			await whatsmeow.call('close')

			const inBaileys = await openInBaileys(database, ALICE)
			// whatsmeow looks under the LID, whatever address the message has
			expect(await inBaileys.decryptGroup(GROUP, BOB, { data: one.data })).toBe('one')
			// nobody knows who has the key from whatsmeow, so there is a new one
			expect(await inBaileys.repository.hasSenderKey({ group: GROUP, meId: ALICE_LID })).toBe(false)
			const fromBaileys = await inBaileys.encryptGroup(GROUP, 'from Baileys')
			expect(fromBaileys.distribution).not.toBe(own.distribution)
			expect(await bob.decryptGroup(GROUP, ALICE_LID, fromBaileys)).toBe('from Baileys')
			const four = await bob.encryptGroup(GROUP, 'four')
			expect(await inBaileys.decryptGroup(GROUP, BOB_LID, { data: four.data })).toBe('four')
			await inBaileys.close()

			alice = await openWhatsmeow()
			expect(await alice.decryptGroup(GROUP, BOB_LID, { data: three.data })).toBe('three')
			await expect(alice.decryptGroup(GROUP, BOB_LID, { data: four.data })).rejects.toThrow()
			const last = await alice.encryptGroup(GROUP, 'last')
			// the key that Baileys made, one step further
			expect(await bob.decryptGroup(GROUP, ALICE_LID, { data: last.data })).toBe('last')
		})
	})

	describe('synced settings', () => {
		const keyId = Buffer.from([0, 0, 0, 0, 0, 1])
		const keyData = randomBytes(32)

		it('go on from the version the other library left', async () => {
			await openWhatsmeow()
			await pairInWhatsmeow(whatsmeow, ALICE, ALICE_LID)
			const { call } = whatsmeow
			await call('put-sync-key', {
				device: ALICE,
				data: keyId.toString('base64'),
				extra: keyData.toString('base64'),
				number: 1_700_000_000
			})
			const { name, data } = await call('encode-patch', { device: ALICE, to: '333@s.whatsapp.net', uploaded: true })
			await call('apply-patches', { device: ALICE, name, patches: [data] })
			const collection = name as WAPatchName
			await restartWhatsmeow()

			const alice = await openInBaileys(database, ALICE)
			expect(alice.creds.myAppStateKeyId).toBe(keyId.toString('base64'))
			expect(alice.creds.accountSyncCounter).toBe(1)
			const getKey = async (id: string) => (await alice.keys.get('app-state-sync-key', [id]))[id]
			const readState = async () => (await alice.keys.get('app-state-sync-version', [name]))[name]
			let state = (await readState())!
			expect(state.version).toBe(1)
			expect(Object.keys(state.indexValueMap)).toHaveLength(1)

			/** One change by Baileys, as the server would give it back. */
			const change = async (before: LTHashState, pin: boolean) => {
				const { patch, state: next } = await encodeSyncdPatch(
					chatModificationToAppPatch({ pin }, '333@s.whatsapp.net'),
					alice.creds.myAppStateKeyId!,
					before,
					getKey
				)
				return { patch: { ...patch, version: { version: next.version } }, next }
			}

			// replaces the value that whatsmeow set
			const { patch, next } = await change(state, false)
			await alice.keys.set({ 'app-state-sync-version': { [name]: next } })
			state = (await readState())!
			expect(state).toEqual(next)
			// and a second reader of the same patches gets to the same hash
			const fromServer = await decodePatches(
				collection,
				[proto.SyncdPatch.decode(Buffer.from(data, 'base64')), proto.SyncdPatch.fromObject(patch)],
				newLTHashState(),
				getKey,
				{}
			)
			expect(fromServer.state.hash.equals(state.hash)).toBe(true)
			await alice.close()

			await openWhatsmeow()
			expect(await whatsmeow.call('app-state', { device: ALICE, name })).toMatchObject({
				version: 2,
				hash: state.hash.toString('base64')
			})
			// whatsmeow checks the MACs of the whole collection here, so Baileys' rows have to be right
			const third = await whatsmeow.call('encode-patch', { device: ALICE, to: '333@s.whatsapp.net', uploaded: true })
			const applied = await whatsmeow.call('apply-patches', { device: ALICE, name, patches: [third.data] })
			expect(applied).toMatchObject({ version: 3, indexes: [['pin_v1', '333@s.whatsapp.net']] })
		})

		it('hand over keys that Baileys got', async () => {
			const alice = await pairInBaileys()
			const id = keyId.toString('base64')
			const key = proto.Message.AppStateSyncKeyData.fromObject({
				keyData,
				fingerprint: { rawId: 7, currentIndex: 1, deviceIndexes: [0, 1] },
				timestamp: 1_700_000_000
			})
			const older = proto.Message.AppStateSyncKeyData.fromObject({ ...key, keyData: randomBytes(32) })
			await alice.keys.set({ 'app-state-sync-key': { [id]: key, [`${id}.1`]: older } })
			const read = await alice.keys.get('app-state-sync-key', [id, `${id}.1`])
			expect(Object.keys(read).sort()).toEqual([id, `${id}.1`])
			expect(Buffer.from(read[id]!.keyData!)).toEqual(keyData)
			expect(read[id]!.fingerprint).toMatchObject({ rawId: 7, currentIndex: 1, deviceIndexes: [0, 1] })
			await alice.close()

			await openWhatsmeow()
			expect((await whatsmeow.call('latest-sync-key', { device: ALICE })).data).toBe(id)
			const { name, data } = await whatsmeow.call('encode-patch', { device: ALICE, to: '333@s.whatsapp.net' })
			await expect(whatsmeow.call('apply-patches', { device: ALICE, name, patches: [data] })).resolves.toMatchObject({
				version: 1
			})
		})
	})

	describe('credentials', () => {
		it('are the same device in both libraries', async () => {
			await openWhatsmeow()
			const device = await pairInWhatsmeow(whatsmeow, ALICE, ALICE_LID)
			const { ids } = await whatsmeow.call('prekeys', { device: ALICE, count: 10 })
			await whatsmeow.call('close')

			const alice = await openInBaileys(database, ALICE)
			const { creds } = alice
			const b64 = (value: Uint8Array | null | undefined) => Buffer.from(value!).toString('base64')
			expect(creds.me).toEqual({ id: ALICE, lid: ALICE_LID, name: 'Name of 111' })
			expect(creds.registered).toBe(true)
			expect(creds.platform).toBe('smba')
			expect({
				registrationId: creds.registrationId,
				noise: b64(creds.noiseKey.private),
				identity: b64(creds.signedIdentityKey.private),
				identityPublic: b64(creds.signedIdentityKey.public),
				signedPreKey: b64(creds.signedPreKey.keyPair.private),
				signedPreKeyId: creds.signedPreKey.keyId,
				signature: b64(creds.signedPreKey.signature),
				advSecret: creds.advSecretKey,
				details: b64(creds.account!.details),
				accountSig: b64(creds.account!.accountSignature),
				accountSigKey: b64(creds.account!.accountSignatureKey),
				deviceSig: b64(creds.account!.deviceSignature)
			}).toEqual({
				registrationId: device.registrationId,
				noise: device.noise,
				identity: device.identity,
				identityPublic: device.identityPublic,
				signedPreKey: device.signedPreKey,
				signedPreKeyId: device.signedPreKeyId,
				signature: device.signature,
				advSecret: Buffer.from(device.advSecret, 'base64').toString('base64'),
				details: device.details,
				accountSig: device.accountSig,
				accountSigKey: device.accountSigKey,
				deviceSig: device.deviceSig
			})
			// continues after the keys of whatsmeow
			expect(creds.nextPreKeyId).toBe(Math.max(...ids) + 1)
			const bundle = await alice.bundle()
			expect(bundle.preKeyId).toBe(Math.max(...ids) + 1)
			creds.me!.name = 'New name'
			await alice.close()

			const side = await openWhatsmeow()
			const after = await whatsmeow.call('device', { device: ALICE })
			expect(after).toEqual({ ...device, id: after.id, pushName: 'New name' })
			// ours are not offered again, and the next ID is free
			expect((await side.bundle()).preKeyId).not.toBe(bundle.preKeyId)
		})

		it('keep a rotated signed pre-key when whatsmeow stops after issuing a bundle', async () => {
			const alice = await pairInBaileys()
			const { creds } = alice
			const before = await alice.bundle()
			const rotated = signedKeyPair(creds.signedIdentityKey, creds.signedPreKey.keyId + 1)
			Object.assign(creds, { signedPreKey: { ...rotated, timestampS: 1_700_000_000 } })
			await alice.close()

			const bundle = await (await openWhatsmeow()).bundle()
			await restartWhatsmeow()
			expect(bundle.signedId).toBe(rotated.keyId)
			expect(bundle.preKeyId).toBeGreaterThan(before.preKeyId)
			const bob = whatsmeowSide(bobs, BOB)
			const first = await bob.encrypt(ALICE_LID, 'hello', bundle)
			const again = await openInBaileys(database, 'alice')
			expect(again.creds.signedPreKey.timestampS).toBe(1_700_000_000)
			expect(await again.decrypt(BOB_LID, first)).toBe('hello')
			expect((await again.bundle()).preKeyId).toBeGreaterThan(bundle.preKeyId)
			await again.close()
		})

		it('are the latest ones in both when Baileys could only save them on close', async () => {
			let isBroken = false
			const store = await database.openWithHook((sql, when) => {
				if (isBroken && when === 'before' && sql.startsWith('UPDATE baileys_sql_accounts')) throw new Error('disk full')
			})
			const { state, saveCreds, close } = await store.account('alice')
			const { creds } = state
			pair(creds, ALICE, ALICE_LID)
			await saveCreds()
			const rotated = signedKeyPair(creds.signedIdentityKey, creds.signedPreKey.keyId + 1)
			Object.assign(creds, { signedPreKey: rotated })
			isBroken = true
			await expect(saveCreds()).rejects.toThrow('disk full')
			isBroken = false
			await close()
			await store.close()

			const bundle = await (await openWhatsmeow()).bundle()
			expect(bundle.signedId).toBe(rotated.keyId)
			await whatsmeow.call('close')
			const first = await whatsmeowSide(bobs, BOB).encrypt(ALICE_LID, 'hello', bundle)
			const again = await openInBaileys(database, 'alice')
			expect(again.creds.signedPreKey.keyId).toBe(rotated.keyId)
			expect(await again.decrypt(BOB_LID, first)).toBe('hello')
			await again.close()
		})

		it('that Baileys made open in whatsmeow', async () => {
			const alice = await pairInBaileys()
			const { creds } = alice
			await alice.close()
			await openWhatsmeow()
			expect((await whatsmeow.call('devices')).jids).toEqual([ALICE])
			expect(await whatsmeow.call('device', { device: ALICE })).toMatchObject({
				lid: ALICE_LID,
				registrationId: creds.registrationId,
				identity: Buffer.from(creds.signedIdentityKey.private).toString('base64'),
				platform: 'smba',
				pushName: 'Name of 111'
			})
		})

		it('go when whatsmeow deletes the device', async () => {
			await (await pairInBaileys()).close()
			await openWhatsmeow()
			await whatsmeow.call('delete', { device: ALICE })
			await whatsmeow.call('close')
			const store = await database.openStore()
			expect(await store.listAccounts()).toEqual([])
			expect((await store.account('alice')).state.creds.me).toBeUndefined()
			await store.close()
		})
	})

	it('keeps several accounts apart', async () => {
		const bob = whatsmeowSide(bobs, BOB)
		await openWhatsmeow()
		await pairInWhatsmeow(whatsmeow, ALICE, ALICE_LID)
		const CAROL = '333:2@s.whatsapp.net'
		await pairInWhatsmeow(whatsmeow, CAROL, '9333:2@lid')
		await learnLids(whatsmeow)
		for (const device of [ALICE, CAROL]) {
			const side = whatsmeowSide(whatsmeow, device)
			await bob.decrypt(
				device === ALICE ? ALICE_LID : '9333:2@lid',
				await side.encrypt(BOB_LID, 'hello', await bob.bundle())
			)
		}

		await whatsmeow.call('close')
		const store = await database.openStore()
		expect(await store.listAccounts()).toEqual([ALICE, CAROL].map(jid => ({ id: jid, jid })))
		const accounts = await Promise.all([ALICE, CAROL, 'dave'].map(id => store.account(id)))
		const [alice, carol] = accounts.map(({ state }) => baileysSide(state.creds, state.keys))
		expect(await bob.decrypt(ALICE_LID, await alice!.encrypt(BOB_LID, 'from Alice'))).toBe('from Alice')
		expect(await bob.decrypt('9333:2@lid', await carol!.encrypt(BOB_LID, 'from Carol'))).toBe('from Carol')
		expect(await store.deleteAccount(CAROL)).toBe(true)
		await expect(carol!.encrypt(BOB_LID, 'after')).rejects.toThrow('deleted')
		expect(await store.listAccounts()).toEqual([{ id: ALICE, jid: ALICE }, { id: 'dave' }])
		await store.close()

		const side = await openWhatsmeow()
		expect((await whatsmeow.call('devices')).jids).toEqual([ALICE])
		expect(await bob.decrypt(ALICE_LID, await side.encrypt(BOB_LID, 'still here'))).toBe('still here')
	})

	describe('LID migration', () => {
		it('finds what whatsmeow has under the phone number', async () => {
			const bob = whatsmeowSide(bobs, BOB)
			const alice = await openWhatsmeow()
			await pairInWhatsmeow(whatsmeow, ALICE, ALICE_LID)
			await bob.decrypt(ALICE_LID, await alice.encrypt(BOB, 'one', await bob.bundle()))
			const group = await bob.encryptGroup(GROUP, 'group one')
			await alice.decryptGroup(GROUP, BOB, group)
			// the mapping comes from another account, for which whatsmeow moves nothing here
			await whatsmeow.call('put-lid', { lid: '9222@lid', pn: '222@s.whatsapp.net' })
			await whatsmeow.call('close')

			const inBaileys = await openInBaileys(database, ALICE)
			expect(await inBaileys.decrypt(BOB_LID, await bob.encrypt(ALICE_LID, 'two'))).toBe('two')
			const second = await bob.encryptGroup(GROUP, 'group two')
			expect(await inBaileys.decryptGroup(GROUP, BOB_LID, { data: second.data })).toBe('group two')
			await inBaileys.close()

			const again = await openWhatsmeow()
			expect(await bob.decrypt(ALICE_LID, await again.encrypt(BOB_LID, 'three'))).toBe('three')
			const rows = await database.query('SELECT their_id FROM whatsmeow_sessions')
			expect(rows).toEqual([{ their_id: '9222_1:7' }])
		})

		it('goes on in whatsmeow when Baileys learned a LID and did nothing with it', async () => {
			const bob = whatsmeowSide(bobs, BOB)
			const alice = await pairInBaileys()
			await bob.decrypt(ALICE_LID, await alice.encrypt(BOB, 'one', await bob.bundle()))
			expect(await alice.decrypt(BOB, await bob.encrypt(ALICE_LID, 'two'))).toBe('two')
			const late = await bob.encryptGroup(GROUP, 'group one')
			await alice.decryptGroup(GROUP, BOB, { distribution: late.distribution })
			await alice.repository.lidMapping.storeLIDPNMappings([{ pn: BOB, lid: BOB_LID }], { emit: false })
			await alice.close()

			const inWhatsmeow = await openWhatsmeow()
			expect(await inWhatsmeow.decrypt(BOB_LID, await bob.encrypt(ALICE_LID, 'three'))).toBe('three')
			expect(await bob.decrypt(ALICE_LID, await inWhatsmeow.encrypt(BOB_LID, 'four'))).toBe('four')
			expect(await inWhatsmeow.decryptGroup(GROUP, BOB_LID, { data: late.data })).toBe('group one')
		})

		it('is there for whatsmeow when Baileys stops without closing anything', async () => {
			const bob = whatsmeowSide(bobs, BOB)
			const alice = await pairInBaileys()
			await bob.decrypt(ALICE_LID, await alice.encrypt(BOB, 'one', await bob.bundle()))
			expect(await alice.decrypt(BOB, await bob.encrypt(ALICE_LID, 'two'))).toBe('two')
			await alice.repository.lidMapping.storeLIDPNMappings([{ pn: BOB, lid: BOB_LID }], { emit: false })
			for (let i = 0; i < 100; i++) {
				const rows = await database.query('SELECT their_id AS id FROM whatsmeow_sessions')
				if (rows[0]!.id === '9222_1:7') break
				await new Promise(resolve => setTimeout(resolve, 10))
			}

			// Baileys still has the account open, as after a crash
			const inWhatsmeow = await openWhatsmeow()
			expect(await inWhatsmeow.decrypt(BOB_LID, await bob.encrypt(ALICE_LID, 'three'))).toBe('three')
			const group = await inWhatsmeow.encryptGroup(GROUP, 'from the fallback')
			expect(await bob.decryptGroup(GROUP, ALICE_LID, group)).toBe('from the fallback')
			await whatsmeow.call('close')

			// and back, again without closing anything
			const again = await openInBaileys(database, 'alice')
			expect(await again.decrypt(BOB_LID, await bob.encrypt(ALICE_LID, 'four'))).toBe('four')
			expect(await bob.decrypt(ALICE_LID, await again.encrypt(BOB_LID, 'five'))).toBe('five')
			const own = await again.encryptGroup(GROUP, 'back in Baileys')
			expect(await bob.decryptGroup(GROUP, ALICE_LID, own)).toBe('back in Baileys')
			await again.close()
		})

		it('keeps a separate status session when whatsmeow migrates the phone number and stops', async () => {
			const alice = await pairInBaileys()
			const bob = whatsmeowSide(bobs, BOB)
			const first = await bob.encrypt(ALICE_LID, 'first', await alice.bundle())
			await alice.repository.decryptMessage({
				jid: BOB,
				type: first.type,
				ciphertext: bytes(first.data),
				sessionScope: 'status'
			})
			await alice.close()

			await openWhatsmeow()
			await learnLids(whatsmeow)
			await whatsmeow.call('migrate-lid', { device: ALICE, pn: BOB, lid: BOB_LID })
			await restartWhatsmeow()
			expect(await database.query('SELECT their_id FROM whatsmeow_sessions')).toEqual([{ their_id: '9222_1:7_status' }])

			const again = await openInBaileys(database, 'alice')
			const next = await bob.encrypt(ALICE_LID, 'next')
			const text = await again.repository.decryptMessage({
				jid: BOB_LID,
				type: next.type,
				ciphertext: bytes(next.data),
				sessionScope: 'status'
			})
			expect(Buffer.from(unpadRandomMax16(text)).toString()).toBe('next')
			await again.close()
		})

		it.each(['alice', 'carol'])('needs at most one migration when %s stops just after saving a LID', async id => {
			const alice = await pairInBaileys()
			if (id === 'carol') {
				const carol = await openInBaileys(database, id)
				pair(carol.creds, '333:2@s.whatsapp.net', '9333:2@lid')
				await carol.close()
			}

			const devices = [
				{ side: whatsmeowSide(bobs, BOB), pn: BOB, lid: BOB_LID, chat: GROUP },
				{
					side: openInMemory(false, '222:3@s.whatsapp.net', '9222:3@lid'),
					pn: '222:3@s.whatsapp.net',
					lid: '9222:3@lid',
					chat: 'status@broadcast'
				}
			]
			for (const { side, pn, chat } of devices) {
				await side.decrypt(ALICE_LID, await alice.encrypt(pn, 'one', await side.bundle()))
				await alice.decrypt(pn, await side.encrypt(ALICE_LID, 'two'))
				await alice.decryptGroup(chat, pn, await side.encryptGroup(chat, 'first'))
			}

			await alice.close()
			await runHandoff(database, id, { pn: BOB, lid: BOB_LID })
			const go = await openWhatsmeow()
			expect((await whatsmeow.call('get-lid', { pn: '222@s.whatsapp.net' })).lid).toBe('9222@lid')
			const pending: (() => Promise<string>)[] = []
			for (const { side, lid, chat } of devices) {
				const direct = await side.encrypt(ALICE_LID, 'three')
				const { data } = await side.encryptGroup(chat, 'second')
				pending.push(
					() => go.decrypt(lid, direct),
					() => go.decryptGroup(chat, lid, { data })
				)
			}

			// A message addressed by LID can arrive before a phone-number message triggers Go's migration.
			const results = await Promise.allSettled(pending.map(read => read()))
			const failures = results.filter(result => result.status === 'rejected')
			for (const failure of failures) expect(failure.reason.message).toMatch(/no session|no sender key/i)
			if (failures.length) {
				await whatsmeow.call('migrate-lid', { device: ALICE, pn: BOB, lid: BOB_LID })
			}

			const texts = await Promise.all(
				results.map((result, i) => (result.status === 'fulfilled' ? result.value : pending[i]!()))
			)
			expect(texts).toEqual(['three', 'second', 'three', 'second'])
		})

		describe.each([
			['a session under the phone number and another identity under the LID', false],
			['a session under the LID and another identity under the phone number', true]
		])('with %s', (_, isUnderLid) => {
			/** Alice with a chat with Bob whose identity was never saved, as in files of older versions. */
			const openWithoutIdentity = async () => {
				const bob = whatsmeowSide(bobs, BOB)
				const alice = await pairInBaileys()
				const jid = isUnderLid ? BOB_LID : BOB
				await bob.decrypt(ALICE_LID, await alice.encrypt(jid, 'one', await bob.bundle()))
				expect(await alice.decrypt(jid, await bob.encrypt(ALICE_LID, 'two'))).toBe('two')
				// still on their way while the session moves
				const late = [await bob.encrypt(ALICE_LID, 'late'), await bob.encrypt(ALICE_LID, 'later')] as const
				await alice.keys.set({ 'identity-key': { [isUnderLid ? '9222_1.7' : '222.7']: null } })
				await alice.keys.set({
					'identity-key': { [isUnderLid ? '222.7' : '9222_1.7']: Buffer.concat([Buffer.from([5]), randomBytes(32)]) }
				})
				return { alice, bob, late }
			}

			it('goes on in whatsmeow and back in Baileys', async () => {
				const { alice, bob, late } = await openWithoutIdentity()
				await alice.repository.lidMapping.storeLIDPNMappings([{ pn: BOB, lid: BOB_LID }], { emit: false })
				await alice.close()
				const go = await openWhatsmeow()
				expect(await bob.decrypt(ALICE_LID, await go.encrypt(BOB_LID, 'three'))).toBe('three')
				expect(await go.decrypt(BOB_LID, await bob.encrypt(ALICE_LID, 'four'))).toBe('four')
				expect(await go.decrypt(BOB_LID, late[0])).toBe('late')
				await whatsmeow.call('close')
				const again = await openInBaileys(database, ALICE)
				expect(await bob.decrypt(ALICE_LID, await again.encrypt(BOB_LID, 'five'))).toBe('five')
				expect(await again.decrypt(BOB_LID, await bob.encrypt(ALICE_LID, 'six'))).toBe('six')
				expect(await again.decrypt(BOB_LID, late[1])).toBe('later')
				await again.close()
			})

			it('goes on in Baileys and then in whatsmeow', async () => {
				const { alice, bob, late } = await openWithoutIdentity()
				await alice.repository.lidMapping.storeLIDPNMappings([{ pn: BOB, lid: BOB_LID }], { emit: false })
				await alice.repository.migrateSession('222@s.whatsapp.net', '9222@lid')
				expect(await bob.decrypt(ALICE_LID, await alice.encrypt(BOB_LID, 'three'))).toBe('three')
				expect(await alice.decrypt(BOB_LID, await bob.encrypt(ALICE_LID, 'four'))).toBe('four')
				expect(await alice.decrypt(BOB_LID, late[0])).toBe('late')
				await alice.close()
				const go = await openWhatsmeow()
				expect(await bob.decrypt(ALICE_LID, await go.encrypt(BOB_LID, 'five'))).toBe('five')
				expect(await go.decrypt(BOB_LID, await bob.encrypt(ALICE_LID, 'six'))).toBe('six')
				expect(await go.decrypt(BOB_LID, late[1])).toBe('later')
			})
		})

		it.each(['whatsmeow', 'Baileys'])('goes on in %s when the session under the LID is damaged', async next => {
			const bob = whatsmeowSide(bobs, BOB)
			const alice = await pairInBaileys()
			await bob.decrypt(ALICE_LID, await alice.encrypt(BOB, 'one', await bob.bundle()))
			expect(await alice.decrypt(BOB, await bob.encrypt(ALICE_LID, 'two'))).toBe('two')
			const { '222.7': session } = await alice.keys.get('session', ['222.7'])
			await alice.keys.set({ session: { '9222_1.7': session! } })
			await database.query('UPDATE whatsmeow_sessions SET session = $1 WHERE their_id = $2', [
				Buffer.from('damaged'),
				'9222_1:7'
			])
			await alice.repository.lidMapping.storeLIDPNMappings([{ pn: BOB, lid: BOB_LID }], { emit: false })
			await alice.close()
			const inBaileys = next === 'Baileys' ? await openInBaileys(database, ALICE) : undefined
			const again: Side = inBaileys ?? (await openWhatsmeow())
			expect(await bob.decrypt(ALICE_LID, await again.encrypt(BOB_LID, 'three'))).toBe('three')
			expect(await again.decrypt(BOB_LID, await bob.encrypt(ALICE_LID, 'four'))).toBe('four')
			await inBaileys?.close()
		})

		it('leaves nothing behind when Baileys learns the LID', async () => {
			const bob = whatsmeowSide(bobs, BOB)
			const alice = await openWhatsmeow()
			await pairInWhatsmeow(whatsmeow, ALICE, ALICE_LID)
			await bob.decrypt(ALICE_LID, await alice.encrypt(BOB, 'one', await bob.bundle()))
			const group = await bob.encryptGroup(GROUP, 'group one')
			await alice.decryptGroup(GROUP, BOB, group)
			await whatsmeow.call('close')

			const inBaileys = await openInBaileys(database, ALICE)
			const pn = '222@s.whatsapp.net'
			const lid = '9222@lid'
			await inBaileys.repository.lidMapping.storeLIDPNMappings([{ pn, lid }])
			// device 7 is only known from the session that whatsmeow made
			await inBaileys.repository.migrateSession(pn, lid)
			expect(await inBaileys.decrypt(BOB_LID, await bob.encrypt(ALICE_LID, 'two'))).toBe('two')
			const second = await bob.encryptGroup(GROUP, 'group two')
			expect(await inBaileys.decryptGroup(GROUP, BOB, { data: second.data })).toBe('group two')
			await inBaileys.close()

			for (const [table, column] of [
				['whatsmeow_sessions', 'their_id'],
				['whatsmeow_identity_keys', 'their_id'],
				['whatsmeow_sender_keys', 'sender_id']
			]) {
				expect(await database.query(`SELECT ${column} AS id FROM ${table}`)).toEqual([{ id: '9222_1:7' }])
			}

			const again = await openWhatsmeow()
			await whatsmeow.call('migrate-lid', { device: ALICE, pn, lid })
			expect(await bob.decrypt(ALICE_LID, await again.encrypt(BOB_LID, 'three'))).toBe('three')
		})
	})

	it('shares message secrets and privacy tokens', async () => {
		await openWhatsmeow()
		await pairInWhatsmeow(whatsmeow, ALICE, ALICE_LID)
		await learnLids(whatsmeow)
		const { call } = whatsmeow
		const [secret, own, token] = [randomBytes(32), randomBytes(32), randomBytes(16)]
		await call('put-secret', {
			device: ALICE,
			chat: GROUP,
			to: BOB_LID,
			message: 'M1',
			data: secret.toString('base64')
		})
		await call('put-secret', {
			device: ALICE,
			chat: GROUP,
			to: ALICE_LID,
			message: 'M_2',
			data: own.toString('base64')
		})
		await call('put-token', { device: ALICE, to: BOB, data: token.toString('base64'), number: 1_700_000_000 })
		await restartWhatsmeow()

		const alice = await openInBaileys(database, ALICE)
		const idOf = (id: string, participant?: string) =>
			getMessageSecretKeyId({ remoteJid: GROUP, id, participant, fromMe: !participant }, ALICE)!
		const read = async (id: string) => (await alice.keys.get('message-secret', [id]))[id]
		expect((await read(idOf('M1', BOB_LID)))?.secret).toEqual(secret)
		expect((await read(idOf('M1', BOB)))?.secret).toEqual(secret)
		// whatsmeow has it under our LID, Baileys asks by our phone number
		expect((await read(idOf('M_2')))?.secret).toEqual(own)
		const third = randomBytes(32)
		await alice.keys.set({
			'message-secret': { [idOf('M3', BOB)]: { secret: third, timestampS: 5, expiresAtS: 9 }, [idOf('M1', BOB)]: null }
		})
		expect(await read(idOf('M3', BOB))).toEqual({ secret: third, timestampS: 5, expiresAtS: 9 })
		expect(await read(idOf('M1', BOB_LID))).toBeUndefined()

		const tokens = await alice.keys.get('tctoken', ['9222@lid', '__index'])
		expect(tokens['9222@lid']).toEqual({ token, timestamp: '1700000000' })
		expect(JSON.parse(tokens.__index!.token.toString())).toEqual(['222@s.whatsapp.net'])
		const newer = randomBytes(16)
		await alice.keys.set({
			tctoken: { '9222@lid': { token: newer, timestamp: '1700000009', senderTimestamp: 1_700_000_005 } }
		})
		await alice.close()

		await openWhatsmeow()
		expect((await whatsmeow.call('get-secret', { device: ALICE, chat: GROUP, to: BOB_LID, message: 'M3' })).data).toBe(
			third.toString('base64')
		)
		expect(
			(await whatsmeow.call('get-secret', { device: ALICE, chat: GROUP, to: BOB_LID, message: 'M1' })).data
		).toBeFalsy()
		expect(await whatsmeow.call('get-token', { device: ALICE, to: BOB })).toMatchObject({
			data: newer.toString('base64'),
			number: 1_700_000_009,
			sender: 1_700_000_005
		})
	})

	describe('processes', () => {
		/** Alice has a session with Bob, which `sender.ts` uses. */
		const startChat = async () => {
			const alice = await pairInBaileys()
			const bob = whatsmeowSide(bobs, BOB)
			await bob.decrypt(ALICE_LID, await alice.encrypt(BOB_LID, 'one', await bob.bundle()))
			await alice.decrypt(BOB_LID, await bob.encrypt(ALICE_LID, 'two'))
			await alice.close()
			return bob
		}

		it('exchange direct and group messages after repeated abrupt stops on both sides', async () => {
			const bob = await startChat()
			const alice = await openInBaileys(database, 'alice')
			const first = await bob.encryptGroup(GROUP, 'first')
			expect(await alice.decryptGroup(GROUP, BOB_LID, first)).toBe('first')
			await alice.close()

			for (let i = 0; i < 4; i++) {
				const reply = await runHandoff(database, 'alice', {
					contact: BOB_LID,
					group: GROUP,
					direct: await bob.encrypt(ALICE_LID, `direct ${i}`),
					groupData: (await bob.encryptGroup(GROUP, `group ${i}`)).data
				})
				if (!reply) throw new Error('Baileys stopped before replying')
				const go = await openWhatsmeow()
				expect(await bob.decrypt(ALICE_LID, reply.direct)).toBe(`direct ${i}`)
				expect(await bob.decryptGroup(GROUP, ALICE_LID, reply.group)).toBe(`group ${i}`)
				expect(await go.decrypt(BOB_LID, await bob.encrypt(ALICE_LID, `next ${i}`))).toBe(`next ${i}`)
				const { data } = await bob.encryptGroup(GROUP, `next group ${i}`)
				expect(await go.decryptGroup(GROUP, BOB_LID, { data })).toBe(`next group ${i}`)
				// Go handles the requests in order. Stop it with the rest of the batch still queued or in flight.
				const batch = Array.from({ length: 8 }, (_, j) => {
					const text = `reply ${i}.${j}`
					return j % 2 ? go.encryptGroup(GROUP, text) : go.encrypt(BOB_LID, text)
				})
				const results = Promise.allSettled(batch)
				await batch[i + 1]
				await restartWhatsmeow()
				for (const [j, result] of (await results).entries()) {
					if (result.status === 'rejected') {
						expect(result.reason).toEqual(new Error('whatsmeow stopped with SIGKILL'))
						continue
					}

					const message = result.value
					const text =
						'distribution' in message
							? await bob.decryptGroup(GROUP, ALICE_LID, { data: message.data })
							: await bob.decrypt(ALICE_LID, message)
					expect(text).toBe(`reply ${i}.${j}`)
				}
			}
		})

		it('that are killed at any time leave an account that whatsmeow can use', async () => {
			const bob = await startChat()
			for (let i = 0; i < 4; i++) {
				const sender = startSender(database, 'alice', BOB_LID)
				await sender.printed(3 + i)
				// somewhere in the next save
				await new Promise(resolve => setTimeout(resolve, Math.random() * 8))
				await sender.kill()
				expect(sender.lines.length).toBeGreaterThanOrEqual(3 + i)
				const { jids } = await openWhatsmeow().then(() => whatsmeow.call('devices'))
				expect(jids).toEqual([ALICE])
				const next = await whatsmeowSide(whatsmeow, ALICE).encrypt(BOB_LID, 'from whatsmeow')
				await whatsmeow.call('close')
				// A counter that was used twice would fail here. The last message can be lost, but not half of it.
				const [first] = (await decryptAll(bob, sender.lines)).map(text => Number(text.split(' ')[1]))
				expect(first).toBe(0)
				expect(await bob.decrypt(ALICE_LID, next)).toBe('from whatsmeow')
			}
		})

		it('that die after any statement leave a message read or unread, and nothing in between', async () => {
			await (await pairInBaileys()).close()
			const stops: string[] = []
			for (let statements = 1; ; statements++) {
				const alice = await openInBaileys(database, 'alice')
				const bundle = await alice.bundle()
				await alice.close()
				// someone new each time, so that it saves a session and an identity, and removes a pre-key
				const contact = `9222${statements}:7@lid`
				const bob = openInMemory(false, `222${statements}:7@s.whatsapp.net`, contact)
				const message = await bob.encrypt(ALICE_LID, 'hello', bundle)
				const last = await runReceiver(database, 'alice', contact, message, statements)
				const reading = (await openWhatsmeow()).decrypt(contact, message)
				// the second one saves everything at once
				const isSaved = last === undefined || last === 'COMMIT' || last.startsWith('WITH account')
				if (isSaved) await expect(reading).rejects.toThrow()
				else expect([last, await reading]).toEqual([last, 'hello'])
				await whatsmeow.call('close')
				if (last === undefined) break
				stops.push(last)
			}

			for (const change of [
				'DELETE FROM whatsmeow_pre_keys',
				'INSERT INTO whatsmeow_identity_keys',
				'INSERT INTO whatsmeow_sessions'
			]) {
				expect(stops).toContainEqual(expect.stringContaining(change))
			}
		})

		it('that open the same account use no counter twice', async () => {
			const bob = await startChat()
			const senders = []
			for (let i = 0; i < 4; i++) {
				senders.push(startSender(database, 'alice', BOB_LID))
				await senders[i]!.printed(5)
			}

			// each one stopped the one before
			for (const sender of senders.slice(0, -1)) {
				await sender.exited
				expect(sender.lines.pop()).toEqual({ isReplaced: true })
			}

			await senders.at(-1)!.kill()
			const texts = await decryptAll(
				bob,
				senders.flatMap(({ lines }) => lines)
			)
			expect(new Set(texts).size).toBe(texts.length)
			expect(new Set(texts.map(text => text.split(' ')[0])).size).toBe(senders.length)
		})
	})

	it('has the same tables as a database that whatsmeow made', async () => {
		await (await database.openStore()).close()
		await openWhatsmeow()
		await whatsmeow.call('close')
		const own = /baileys_sql/
		const readSchema = async ({ dialect, query }: TestDatabase) => {
			if (dialect === 'sqlite') {
				const tables = await query<{ name: string }>(
					"SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name"
				)
				const schema: Record<string, unknown> = {}
				for (const { name } of tables) {
					if (own.test(name)) continue
					schema[name] = [
						await query(
							`SELECT name, upper(type) AS type, "notnull", dflt_value, pk FROM pragma_table_info('${name}') ORDER BY name`
						),
						await query(
							`SELECT "table", "from", "to", on_update, on_delete FROM pragma_foreign_key_list('${name}') ORDER BY "from"`
						)
					]
				}

				const indexes = await query<{ name: string; tbl_name: string }>(
					"SELECT m.name, m.tbl_name, i.name AS col FROM sqlite_master m, pragma_index_info(m.name) i WHERE m.type = 'index' ORDER BY m.name, i.seqno"
				)
				return { schema, indexes: indexes.filter(({ tbl_name: table }) => !own.test(table)) }
			}

			type OfTable = { table_name: string }
			const columns = await query<OfTable>(
				"SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema = 'public' ORDER BY 1, 2"
			)
			const constraints = await query<OfTable>(
				"SELECT conrelid::regclass::text AS table_name, conname, pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE connamespace = 'public'::regnamespace ORDER BY 1, 2"
			)
			const indexes = await query<OfTable>(
				"SELECT tablename AS table_name, indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' ORDER BY 1, 2"
			)
			return [columns, constraints, indexes].map(rows => rows.filter(({ table_name: table }) => !own.test(table)))
		}

		// Bob's database is whatsmeow's own. In SQLite Baileys keeps message secrets in the primary key tree, so that table
		// has no index for its key, and its key columns can't be NULL. The columns and all statements are the same.
		const secrets = 'whatsmeow_message_secrets'
		const theirs = await readSchema(bobsDatabase)
		if (!Array.isArray(theirs)) {
			theirs.indexes = theirs.indexes.filter(({ name }) => name !== `sqlite_autoindex_${secrets}_1`)
			const [columns] = theirs.schema[secrets] as [{ pk: number; notnull: number }[]]
			for (const column of columns) if (column.pk) column.notnull = 1
		}

		expect(await readSchema(database)).toEqual(theirs)
		const version = 'SELECT version, compat FROM whatsmeow_version'
		expect(await database.query(version)).toEqual(await bobsDatabase.query(version))
	})

	it('lets only the last process that opened an account save', async () => {
		const first = await pairInBaileys()
		const bob = whatsmeowSide(bobs, BOB)
		await bob.decrypt(ALICE_LID, await first.encrypt(BOB_LID, 'one', await bob.bundle()))
		const rows = () => database.query('SELECT session FROM whatsmeow_sessions')

		const second = await openInBaileys(database, 'alice')
		expect(await bob.decrypt(ALICE_LID, await second.encrypt(BOB_LID, 'two'))).toBe('two')
		const before = await rows()
		await expect(first.encrypt(BOB_LID, 'with the key of "two"')).rejects.toMatchObject({
			output: { statusCode: DisconnectReason.connectionReplaced }
		})
		expect(await rows()).toEqual(before)
		expect(first.replaced).toHaveLength(1)
		// the socket has the error, so the listener of `creds.update` gets none
		await expect(first.saveCreds()).resolves.toBeUndefined()
		expect(await bob.decrypt(ALICE_LID, await second.encrypt(BOB_LID, 'three'))).toBe('three')
		expect(second.replaced).toHaveLength(0)
		await first.store.close()
		await second.close()
	})
})
