import { afterEach, beforeEach, describe, expect, it } from '@jest/globals'
import { join } from 'path'
import { proto } from 'protococktail'
import { decodePatches, ensureLTHashStateVersion } from '../../../Utils/chat-utils'
import { migrateAuthState } from '../../../Utils/migrate-auth-state'
import type { AuthStore } from '../../../Utils/open-auth-store'
import { useMultiFileAuthState } from '../../../Utils/use-multi-file-auth-state'
import { useSqliteAuthState } from '../../../Utils/use-sqlite-auth-state'
import { FIXTURES_ROOT, loadManifests } from '../../Migration/fixtures'
import { DATABASES, silent, type TestDatabase } from '../../TestUtils/auth-database'
import { baileysSide, openInMemory, pair } from '../../TestUtils/signal-side'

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

	it('refuses an ID that has another account, and changes nothing', async () => {
		const target = await store.account('bob')
		pair(target.state.creds, '222:7@s.whatsapp.net', '9222:7@lid')
		await target.saveCreds()
		const old = await useSqliteAuthState({ dbPath: ':memory:' })
		pair(old.state.creds, '333:7@s.whatsapp.net', '9333:7@lid')
		await expect(migrateAuthState({ from: old.state, to: target.state })).rejects.toThrow('another paired account')
		expect(target.state.creds.me?.id).toBe('222:7@s.whatsapp.net')
		await old.close()
	})

	it('is verified although the accounts of the store share their LIDs', async () => {
		for (const [name, user, contact] of [
			['bob', '222', '444'],
			['carol', '333', '555']
		] as const) {
			const old = await useSqliteAuthState({ dbPath: ':memory:' })
			pair(old.state.creds, `${user}:7@s.whatsapp.net`, `9${user}:7@lid`)
			await old.state.keys.set({ 'lid-mapping': { [contact]: `9${contact}`, [`9${contact}_reverse`]: contact } })
			const { state } = await store.account(name)
			expect(await migrateAuthState({ from: old.state, to: state })).toMatchObject({ verified: true, warnings: [] })
			await old.close()
		}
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

			const target = await store.account('bob')
			const result = await migrateAuthState({ from: old.state, to: target.state })
			expect(result).toMatchObject({ verified: true, warnings: [] })
			await target.saveCreds()
			await target.close()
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
			const target = await store.account(name)
			const result = await migrateAuthState({ from: state, to: target.state })
			expect(result).toMatchObject({ verified: true, warnings: [] })
			await target.saveCreds()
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
			const { ciphertext } = await a.repository.encryptGroupMessage({
				group,
				meId: parties.alice.jid,
				data: Buffer.from('sent before moving back')
			})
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
