import { afterEach, beforeEach, describe, expect, it } from '@jest/globals'
import { randomBytes } from 'crypto'
import { join } from 'path'
import { proto } from 'protococktail'
import { decodePatches, ensureLTHashStateVersion } from '../../../Utils/chat-utils'
import { migrateAuthState } from '../../../Utils/migrate-auth-state'
import type { AuthStore } from '../../../Utils/open-auth-store'
import { useMultiFileAuthState } from '../../../Utils/use-multi-file-auth-state'
import { useSqliteAuthState } from '../../../Utils/use-sqlite-auth-state'
import { FIXTURES_ROOT, loadManifests } from '../../Migration/fixtures'
import { DATABASES, dump, silent, type TestDatabase } from '../../TestUtils/auth-database'
import { baileysSide, base64, openInMemory, pair } from '../../TestUtils/signal-side'

const releases = loadManifests().filter(({ version }) => ['6.7.24', '6.17.16', '7.0.2'].includes(version))

describe.each(DATABASES)('moving a bot to %s and back', (_, makeDatabase) => {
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

	const LIDS = { '444': '9444', '9444_reverse': '444' }
	const identity = () => Buffer.concat([Buffer.from([5]), randomBytes(32)])

	/** A bot in the store that came before. */
	const makeOld = async (user = '222', lids: Record<string, string> = LIDS) => {
		const old = await useSqliteAuthState({ dbPath: ':memory:' })
		pair(old.state.creds, `${user}:7@s.whatsapp.net`, `9${user}:7@lid`)
		await old.state.keys.set({ 'lid-mapping': lids })
		return old
	}

	it('copies nothing over another account', async () => {
		const bob = await store.account('bob')
		pair(bob.state.creds, '222:7@s.whatsapp.net', '9222:7@lid')
		await bob.saveCreds()
		await bob.state.keys.set({ 'device-list': { '1': ['0'] } })
		const before = await dump(database)
		const [same, other] = [await makeOld('222'), await makeOld('333')]
		await expect(store.importAccount('bob', other.state)).rejects.toThrow('already has an account')
		await expect(store.importAccount('222:7@s.whatsapp.net', same.state)).rejects.toThrow('already has an account')
		// the same device with another login, which would delete the first one if the phone had just linked it
		await expect(store.importAccount('new', same.state)).rejects.toThrow('already has an account')
		await expect(migrateAuthState({ from: other.state, to: bob.state })).rejects.toThrow('importAccount()')
		expect(await dump(database)).toEqual(before)
		await bob.state.keys.set({ 'device-list': { '1': ['0', '1'] } })
	})

	it('copies all of an account, or nothing', async () => {
		const [old, unpaired] = [await makeOld(), await useSqliteAuthState({ dbPath: ':memory:' })]
		const before = await dump(database)
		await expect(store.importAccount('bob', unpaired.state)).rejects.toThrow('not paired')
		await expect(store.importAccount('a\0b', old.state)).rejects.toThrow('account ID must be')
		const keys = { ...old.state.keys, list: undefined }
		await expect(store.importAccount('bob', { ...old.state, keys })).rejects.toThrow('`list()`')
		await old.state.keys.set({ 'device-list': { 'a\0b': ['0'] } })
		await expect(store.importAccount('bob', old.state)).rejects.toThrow('NUL character')
		expect(await dump(database)).toEqual(before)
		expect(await store.listAccounts()).toEqual([])
	})

	it('takes a name, or the JID of the device itself', async () => {
		const { state } = await makeOld()
		const before = await dump(database)
		for (const id of ['333:7@s.whatsapp.net', '222:8@s.whatsapp.net', '9222:7@lid', 'bob@example.com']) {
			await expect(store.importAccount(id, state)).rejects.toThrow('JID of another device')
		}

		expect(await dump(database)).toEqual(before)
		await store.importAccount('222:7@s.whatsapp.net', state)
		const { state: copy } = await store.account('222:7@s.whatsapp.net')
		expect(copy.creds.me!.id).toBe('222:7@s.whatsapp.net')
	})

	it('takes the place of an account that waits for a phone', async () => {
		const waiting = await store.account('bob')
		await store.importAccount('bob', (await makeOld()).state)
		pair(waiting.state.creds, '555:7@s.whatsapp.net', '9555:7@lid')
		await expect(waiting.saveCreds()).rejects.toThrow('copied from another auth state')
		expect(await store.listAccounts()).toEqual([{ id: 'bob', jid: '222:7@s.whatsapp.net' }])
	})

	it('goes by the number that a LID points back at, if several have it', async () => {
		const mappings = { '222': '9222', '333': '9222', '9222_reverse': '333', '9555_reverse': '555' }
		const old = await makeOld('111', mappings)
		await store.importAccount('bob', old.state)
		const { keys } = (await store.account('bob', { readOnly: true })).state
		expect(await keys.get('lid-mapping', ['222', '333', '555', '9222_reverse', '9555_reverse'])).toEqual({
			'333': '9222',
			'555': '9555',
			'9222_reverse': '333',
			'9555_reverse': '555'
		})
	})

	it('keeps the keys of a contact whose old LID still points back at the number', async () => {
		const mappings = { '555': '9556', '9556_reverse': '555', '9555_reverse': '555' }
		const old = await makeOld('111', mappings)
		const key = identity()
		await old.state.keys.set({ 'identity-key': { '555.0': key } })
		await store.importAccount('bob', old.state)
		const { keys } = (await store.account('bob')).state
		expect(await keys.get('lid-mapping', Object.keys(mappings))).toEqual({ '555': '9556', '9556_reverse': '555' })
		expect(await keys.get('identity-key', ['9556_1.0'])).toEqual({ '9556_1.0': key })
	})

	it('makes our own keys for groups anew, and keeps those of the members', async () => {
		const old = await makeOld()
		const group = '120363000000000001@g.us'
		const [own, member] = [baileysSide(old.state.creds, old.state.keys), openInMemory()]
		await own.encryptGroup(group, 'before')
		await own.decryptGroup(group, '9111:5@lid', await member.encryptGroup(group, 'hello'))
		await old.state.keys.set({ 'sender-key-memory': { [group]: { '9111:5@lid': true } } })
		await store.importAccount('bob', old.state)
		const { keys } = (await store.account('bob', { readOnly: true })).state
		const ids: string[] = []
		for (const type of ['sender-key', 'sender-key-memory'] as const) {
			for await (const id of keys.listIds!(type)) ids.push(id)
		}

		expect(ids).toEqual([`${group}::9111_1::5`])
		for (const side of [own, member]) side.repository.close?.()
	})

	it.each([
		// 444.1 would have gone to the LID of someone else
		['another LID for a number', { '444': '8444' }, ['888.1', '9444_1.2', '9666_1.1']],
		['another number for a LID', { '777': '9444' }, ['444.1', '888.1', '9444_1.2', '9666_1.1']]
	])('leaves %s to the accounts that are here', async (_, known, identities) => {
		const bob = await store.account('bob')
		pair(bob.state.creds, '333:7@s.whatsapp.net', '9333:7@lid')
		await bob.state.keys.set({ 'lid-mapping': known })
		await store.importAccount('carol', (await makeConflicting()).state)
		await expectLids(known, identities)
	})

	const makeConflicting = async () => {
		const old = await makeOld('222', { ...LIDS, '666': '9666', '9666_reverse': '666' })
		await old.state.keys.set({
			'identity-key': { '444.1': identity(), '9444_1.2': identity(), '666.1': identity(), '888.1': identity() }
		})
		return old
	}

	const expectLids = async (known: Record<string, string>, identities: string[]) => {
		const ids: string[] = []
		const { keys } = (await store.account('carol')).state
		for await (const id of keys.listIds!('identity-key')) ids.push(id)
		expect(ids.sort()).toEqual(identities)
		const pns = ['444', '777', '666']
		expect(await keys.get('lid-mapping', pns)).toEqual({ ...known, '666': '9666' })
	}

	describe('while another process saves', () => {
		/** Runs something in another process just before the import does a statement. */
		const importWith = async (
			statement: string,
			other: () => Promise<unknown>,
			old: Awaited<ReturnType<typeof makeOld>>
		) => {
			let run: (() => Promise<unknown>) | undefined = other
			const slow = await database.openWithHook(async (sql, when) => {
				if (when !== 'before' || !run || !sql.startsWith(statement)) return
				const now = run
				run = undefined
				await now()
			})
			try {
				await slow.importAccount('carol', old.state)
			} finally {
				expect(run).toBeUndefined()
				await slow.close()
			}
		}

		it('the same device, keeps what was first', async () => {
			if (database.dialect === 'sqlite') return
			const [first, second] = [await makeOld(), await makeOld()]
			await first.state.keys.set({ 'device-list': { '1': ['0'] } })
			await expect(
				importWith('INSERT INTO whatsmeow_device', () => store.importAccount('bob', first.state), second)
			).rejects.toThrow('already has an account')
			expect(await store.listAccounts()).toEqual([{ id: 'bob', jid: '222:7@s.whatsapp.net' }])
			const { state } = await store.account('bob')
			expect(await state.keys.get('device-list', ['1'])).toEqual({ '1': ['0'] })
		})

		it('a new account with the same name, leaves it alone, and works the next time', async () => {
			if (database.dialect === 'sqlite') return
			const old = await makeOld()
			const importing = importWith('INSERT INTO baileys_sql_accounts', () => store.account('carol'), old)
			await expect(importing).rejects.toThrow('already has an account')
			expect(await store.listAccounts()).toEqual([{ id: 'carol' }])
			await store.importAccount('carol', old.state)
			expect(await store.listAccounts()).toEqual([{ id: 'carol', jid: '222:7@s.whatsapp.net' }])
		})

		it('nothing yet, but opens the account before the import is done, gets all of it', async () => {
			if (database.dialect === 'sqlite') return
			const old = await makeOld()
			await old.state.keys.set({ 'device-list': { '1': ['0'] } })
			let opening: ReturnType<AuthStore['account']> | undefined
			const open = async () => {
				opening = store.account('carol')
				// it waits for the import, so the import can't wait for it
				await new Promise(resolve => setTimeout(resolve, 50))
			}

			await importWith('INSERT INTO whatsmeow_lid_map', open, old)
			const { state } = await opening!
			expect(state.creds.me?.id).toBe('222:7@s.whatsapp.net')
			expect(await state.keys.get('device-list', ['1'])).toEqual({ '1': ['0'] })
		})

		it('another LID, keeps that one', async () => {
			if (database.dialect === 'sqlite') return
			const bob = await store.account('bob')
			pair(bob.state.creds, '333:7@s.whatsapp.net', '9333:7@lid')
			await bob.saveCreds()
			const known = { '444': '8444' }
			const save = async () => bob.state.keys.set({ 'lid-mapping': known })
			await importWith('INSERT INTO whatsmeow_lid_map', save, await makeConflicting())
			await expectLids(known, ['888.1', '9444_1.2', '9666_1.1'])
		})
	})

	it('keeps a late group message across two sender keys from the single-account store', async () => {
		const group = '120363000000000001@g.us'
		const author = '9111:5@lid'
		const old = await useSqliteAuthState({ dbPath: ':memory:' })
		pair(old.state.creds, '222:7@s.whatsapp.net', '9222:7@lid')
		const receiver = baileysSide(old.state.creds, old.state.keys)
		const first = openInMemory()
		const second = openInMemory()
		try {
			const late = await first.encryptGroup(group, 'late')
			const next = await first.encryptGroup(group, 'next')
			await receiver.decryptGroup(group, author, { distribution: late.distribution, data: next.data })
			const rotated = await second.encryptGroup(group, 'rotated')
			await receiver.decryptGroup(group, author, rotated)

			await store.importAccount('bob', old.state)
			const { state } = await store.account('bob')
			const id = `${group}::9111_1::5`
			const record = (await state.keys.get('sender-key', [id]))[id]
			if (!record) throw new Error('Missing sender key after moving')
			const { senderKeyStates } = proto.SenderKeyRecordStructure.decode(record)
			const newest = proto.SenderKeyDistributionMessage.decode(Buffer.from(rotated.distribution, 'base64').subarray(1))
			expect(senderKeyStates[0]?.senderKeyId).toBe(newest.id)

			const moved = baileysSide(state.creds, state.keys)
			try {
				expect(await moved.decryptGroup(group, author, { data: late.data })).toBe('late')
				const latest = await second.encryptGroup(group, 'latest')
				expect(await moved.decryptGroup(group, author, { data: latest.data })).toBe('latest')
			} finally {
				moved.repository.close?.()
			}
		} finally {
			for (const side of [receiver, first, second]) side.repository.close?.()
			old.close()
		}
	})

	it.each(releases)('continues both chats and sync from $version', async manifest => {
		const { group, parties } = manifest
		for (const name of ['alice', 'bob'] as const) {
			const party = parties[name]
			const { state } = await useMultiFileAuthState(join(FIXTURES_ROOT, manifest.version, party.dir))
			// The fixture has both sides of every chat, but no phone to sign the device.
			state.creds.account = pair({ ...state.creds }, party.pnJid, party.lidJid).account
			await store.importAccount(name, state)
		}

		await store.close()
		store = await database.openStore()
		const alice = await store.account('alice')
		const bob = await store.account('bob')
		const a = baileysSide(alice.state.creds, alice.state.keys)
		const b = baileysSide(bob.state.creds, bob.state.keys)
		const rollback = await useSqliteAuthState({ dbPath: ':memory:' })
		try {
			for (const pending of manifest.pending) {
				const receiver = pending.receiver === 'alice' ? a.repository : b.repository
				const ciphertext = Buffer.from(pending.ciphertext, 'base64')
				const text =
					pending.kind === 'dm'
						? await receiver.decryptMessage({ jid: pending.jid, type: pending.type, ciphertext })
						: await receiver.decryptGroupMessage({ group, authorJid: pending.authorJid, msg: ciphertext })
				expect(Buffer.from(text).toString()).toBe(pending.plaintext)
			}

			const { name, pendingPatch, expectedVersion, expectedHash } = manifest.appState.bob
			const { keys } = bob.state
			const stored = (await keys.get('app-state-sync-version', [name]))[name]
			if (!stored) throw new Error('Missing sync state after moving')
			const { state } = await decodePatches(
				name,
				[proto.SyncdPatch.decode(Buffer.from(pendingPatch, 'base64'))],
				ensureLTHashStateVersion(stored),
				async id => (await keys.get('app-state-sync-key', [id]))[id],
				{},
				undefined,
				silent,
				true
			)
			expect(state.version).toBe(expectedVersion)
			expect(Buffer.from(state.hash).toString('base64')).toBe(expectedHash)

			const direct = await a.encrypt(parties.bob.jid, 'from the new store')
			expect(direct.type).toBe('msg')
			expect(await b.decrypt(parties.alice.jid, direct)).toBe('from the new store')
			const { ciphertext, senderKeyDistributionMessage } = await a.repository.encryptGroupMessage({
				group,
				meId: parties.alice.jid,
				data: Buffer.from('sent before moving back')
			})
			// moving here made her a new key
			await b.decryptGroup(group, parties.alice.jid, { distribution: base64(senderKeyDistributionMessage) })
			await bob.close()
			const source = await store.account('bob', { readOnly: true })
			const result = await migrateAuthState({ from: source.state, to: rollback.state })
			expect(result).toMatchObject({ verified: true, warnings: [] })
			await rollback.saveCreds()
			const back = baileysSide(rollback.state.creds, rollback.state.keys)
			try {
				const text = await back.repository.decryptGroupMessage({ group, authorJid: parties.alice.jid, msg: ciphertext })
				expect(Buffer.from(text).toString()).toBe('sent before moving back')
				const reply = await back.encrypt(parties.alice.jid, 'from the old store')
				expect(reply.type).toBe('msg')
				expect(await a.decrypt(parties.bob.jid, reply)).toBe('from the old store')
			} finally {
				back.repository.close?.()
			}
		} finally {
			a.repository.close?.()
			b.repository.close?.()
			rollback.close()
		}
	})
})
