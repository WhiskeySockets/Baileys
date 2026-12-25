/**
 * Up to 7.3.0 the pair of a phone number and a LID was often saved without moving the sessions. They stayed at the
 * phone number, where nothing looked for them any more. The fixture is what a published 7.3.0 left in its key store,
 * with the contact's next message.
 */
import { describe, expect, it } from '@jest/globals'
import { readFileSync } from 'fs'
import { dirname, join } from 'path'
import P from 'pino'
import { fileURLToPath } from 'url'
import { makeLibSignalRepository } from '../../Signal/libsignal'
import type { SignalDataSet, SignalKeyStore } from '../../Types'
import { addTransactionCapability, initAuthCreds } from '../../Utils/auth-utils'
import { BufferJSON } from '../../Utils/generics'

const logger = P({ level: 'silent' })
const fixturePath = join(dirname(fileURLToPath(import.meta.url)), '../fixtures/left-session-7.3.0.json')
const loadFixture = () => JSON.parse(readFileSync(fixturePath, 'utf-8'), BufferJSON.reviver)

const pn = '4400000001:5@s.whatsapp.net'
const lid = '5500000001:5@lid'
const pnRow = 'session/4400000001.5'
const lidRow = 'session/5500000001_1.5'

const open = (change: (rows: Map<string, any>) => void = () => {}) => {
	const { creds: saved, rows: savedRows, message, text } = loadFixture()
	const rows = new Map<string, any>(Object.entries(savedRows))
	change(rows)
	const reads: string[] = []
	const store: SignalKeyStore = {
		get: async (type, ids) => {
			reads.push(type)
			return Object.fromEntries(ids.flatMap(id => (rows.has(`${type}/${id}`) ? [[id, rows.get(`${type}/${id}`)]] : [])))
		},
		set: async (data: SignalDataSet) => {
			for (const [type, records] of Object.entries(data)) {
				for (const [id, value] of Object.entries(records)) {
					if (value === null) rows.delete(`${type}/${id}`)
					else rows.set(`${type}/${id}`, value)
				}
			}
		}
	}
	const keys = addTransactionCapability(store, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 1 })
	const repo = makeLibSignalRepository({ creds: { ...initAuthCreds(), ...saved }, keys }, logger)
	const decrypt = async (jid: string) => Buffer.from(await repo.decryptMessage({ jid, ...message })).toString()
	return { rows, reads, repo, keys, decrypt, text }
}

/** What a message without a session cost before, to compare with. */
const failWithoutPair = async () => {
	const { reads, decrypt } = open(rows => {
		for (const row of [...rows.keys()]) if (!row.startsWith('identity-key/')) rows.delete(row)
	})
	const error: Error = await decrypt('9900000001:5@lid').then(
		() => new Error('did not fail'),
		err => err
	)
	return { error, reads }
}

describe('a session that an older version left at the phone number', () => {
	it.each([lid, pn])('opens the next message of the contact, from %s', async jid => {
		const { rows, decrypt, text } = open()
		expect(rows.has(pnRow)).toBe(true)
		expect(rows.has(lidRow)).toBe(false)
		expect(await decrypt(jid)).toBe(text)
		expect(rows.has(pnRow)).toBe(false)
		expect(rows.has(lidRow)).toBe(true)
	})

	it('is moved once, also for messages that come at the same moment', async () => {
		const { decrypt, text } = open()
		const results = await Promise.allSettled([decrypt(lid), decrypt(lid)])
		// the second one is a copy of the first, whose key is used up
		expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected'])
		expect(results.find(({ status }) => status === 'fulfilled')).toMatchObject({ value: text })
	})

	it('changes nothing when there is none, and reads the store at most twice more', async () => {
		const { rows, reads, decrypt } = open(all => all.delete(pnRow))
		const before = new Map(rows)
		const { error } = await failWithoutPair()
		await expect(decrypt(lid)).rejects.toMatchObject({ code: (error as Error & { code: string }).code })
		expect(rows).toEqual(before)
		// the session at the LID and the identity key as always, then the pair and the session at the phone number
		const extra =
			reads.filter(type => type === 'lid-mapping').length + reads.filter(type => type === 'session').length - 1
		expect(extra).toBe(2)
		expect(reads).not.toContain('device-list')
	})

	it('gives the same error as before when the move fails, and leaves the session where it is', async () => {
		const { error } = await failWithoutPair()
		const { code } = error as Error & { code: string }

		const failing = open()
		const { transactWith } = failing.keys
		failing.keys.transactWith = async (scope, work) => {
			if (scope.records.some(({ type }) => type === 'device-list')) throw new Error('cannot save')
			return transactWith(scope, work)
		}

		await expect(failing.decrypt(lid)).rejects.toMatchObject({ code })
		expect(failing.rows.has(pnRow)).toBe(true)
	})

	it.each([lid, pn])('stays deleted when the session of %s is deleted', async jid => {
		const { rows, repo, decrypt } = open()
		await repo.deleteSession([jid])
		expect(rows.has(pnRow)).toBe(false)
		await expect(decrypt(lid)).rejects.toThrow()
		expect(rows.has(lidRow)).toBe(false)
	})

	it.each([lid, pn])('stays deleted when %s is deleted while an app saves the pair', async jid => {
		const { rows, repo, keys, decrypt } = open(all => {
			all.delete('lid-mapping/4400000001')
			all.delete('lid-mapping/5500000001_reverse')
		})
		let end!: () => void
		const ending = new Promise<void>(resolve => (end = resolve))
		let saved!: () => void
		const isSaved = new Promise<void>(resolve => (saved = resolve))
		const app = keys.transaction(async () => {
			await repo.lidMapping.storeLIDPNMappings([{ pn, lid }])
			saved()
			await ending
		}, 'app')
		await isSaved
		await repo.deleteSession([jid])
		end()
		await app
		await expect(decrypt(lid)).rejects.toThrow()
		expect(rows.has(pnRow)).toBe(false)
		expect(rows.has(lidRow)).toBe(false)
	})

	it('stays deleted when an app has moved the session itself, before the pair is saved', async () => {
		const { rows, repo, keys, decrypt } = open(all => {
			all.delete('lid-mapping/4400000001')
			all.delete('lid-mapping/5500000001_reverse')
			all.set(lidRow, all.get(pnRow))
			all.set('identity-key/5500000001_1.5', all.get('identity-key/4400000001.5'))
		})
		await keys.transaction(() => repo.migrateSession(pn, lid), 'app')
		// the LID keeps its own session, and the other one stays where it is
		expect(rows.has(pnRow)).toBe(true)
		await repo.deleteSession([pn])
		await repo.lidMapping.storeLIDPNMappings([{ pn, lid }])
		await expect(decrypt(lid)).rejects.toThrow()
		expect(rows.has(pnRow)).toBe(false)
		expect(rows.has(lidRow)).toBe(false)
	})

	it('keeps the chat session when only the one for statuses is deleted', async () => {
		const { rows, repo } = open(all => all.set(`${pnRow}_status`, all.get(pnRow)))
		await repo.deleteSession([lid], 'status')
		expect(rows.has(`${pnRow}_status`)).toBe(false)
		expect(rows.has(pnRow)).toBe(true)
	})

	it('is kept when the LID that is deleted belongs to an older pair of the phone number', async () => {
		const { rows, repo } = open(all => all.set('lid-mapping/4400000001', '6600000001'))
		await repo.deleteSession([lid])
		expect(rows.has(pnRow)).toBe(true)
	})

	it('stays deleted when the new LID that an app is saving for its number is deleted', async () => {
		const { rows, repo, keys } = open(all => {
			all.set('lid-mapping/4400000001', '6600000001')
			all.delete('lid-mapping/5500000001_reverse')
		})
		let end!: () => void
		const ending = new Promise<void>(resolve => (end = resolve))
		let saved!: () => void
		const isSaved = new Promise<void>(resolve => (saved = resolve))
		const app = keys.transaction(async () => {
			await repo.lidMapping.storeLIDPNMappings([{ pn, lid }])
			saved()
			await ending
		}, 'app')
		await isSaved
		expect(rows.get('lid-mapping/4400000001')).toBe('6600000001')
		await repo.deleteSession([lid])
		end()
		await app
		expect(rows.has(pnRow)).toBe(false)
	})

	it('is not used by the phone number any more when the LID goes to another one after the move', async () => {
		const { repo, keys, decrypt, text } = open()
		const taker = [{ pn: '7700000001@s.whatsapp.net', lid: '5500000001@lid' }]
		expect(await decrypt(lid)).toBe(text)
		const undone = keys.transaction(async () => {
			await repo.lidMapping.storeLIDPNMappings(taker)
			expect(repo.lidMapping.peekLIDUser('4400000001')).toBeUndefined()
			throw new Error('undone')
		}, 'app')
		await expect(undone).rejects.toThrow('undone')
		expect(repo.lidMapping.peekLIDUser('4400000001')).toBe('5500000001')

		await repo.lidMapping.storeLIDPNMappings(taker)
		expect(repo.lidMapping.peekLIDUser('4400000001')).toBeUndefined()
		await expect(repo.encryptMessage({ jid: pn, data: Buffer.from('for the one who lost it') })).rejects.toThrow()
	})

	it('is not moved to a LID that the phone number no longer has', async () => {
		const { rows, repo, keys, decrypt } = open()
		const { transactWith } = keys
		let remapped = false
		// the phone number gets another LID after the message found the old one, and before the sessions are locked
		keys.transactWith = async (scope, work) => {
			if (!remapped && scope.records.some(({ type }) => type === 'device-list')) {
				remapped = true
				// only the pair, as when another device's session was moved with it
				const newPair = { 'lid-mapping': { '4400000001': '6600000001', '6600000001_reverse': '4400000001' } }
				await keys.set({ ...newPair })
				repo.lidMapping.close()
				await repo.lidMapping.getLIDForPN(pn, { useUSync: false })
			}

			return transactWith(scope, work)
		}

		await expect(decrypt(lid)).rejects.toThrow()
		expect(remapped).toBe(true)
		expect(rows.has(pnRow)).toBe(true)
		expect(rows.has(lidRow)).toBe(false)
	})
})
