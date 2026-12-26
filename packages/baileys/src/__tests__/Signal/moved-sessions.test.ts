import { jest } from '@jest/globals'
import P from 'pino'
import { makeLibSignalRepository } from '../../Signal/libsignal'
import type { SignalDataSet, SignalKeyStore } from '../../Types'
import { addTransactionCapability, Curve, generateSignalPubKey, initAuthCreds } from '../../Utils'

const logger = P({ level: 'silent' })
const PN = '15550000002'
const LID = '200000000000001'
const pn = `${PN}@s.whatsapp.net`
const lid = `${LID}@lid`
const otherPn = '15550000003@s.whatsapp.net'
const otherLid = '200000000000009@lid'

const makeStore = () => {
	const rows = new Map<string, unknown>()
	const store = {
		rows,
		save: async () => {},
		keys: {
			get: async (type: string, ids: string[]) =>
				Object.fromEntries(ids.filter(id => rows.has(`${type} ${id}`)).map(id => [id, rows.get(`${type} ${id}`)])),
			set: async (data: SignalDataSet) => {
				await store.save()
				for (const [type, records] of Object.entries(data)) {
					for (const [id, value] of Object.entries(records)) {
						if (value === null) rows.delete(`${type} ${id}`)
						else rows.set(`${type} ${id}`, value)
					}
				}
			}
		} as SignalKeyStore
	}
	return store
}

const makeSession = () => {
	const { signedIdentityKey, signedPreKey, registrationId } = initAuthCreds()
	const { keyId, keyPair, signature } = signedPreKey
	return {
		registrationId,
		identityKey: generateSignalPubKey(signedIdentityKey.public),
		preKey: { keyId: 1, publicKey: generateSignalPubKey(Curve.generateKeyPair().public) },
		signedPreKey: { keyId, publicKey: generateSignalPubKey(keyPair.public), signature }
	}
}

const setup = () => {
	const store = makeStore()
	const keys = addTransactionCapability(store.keys, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 1 })
	const onMappingUpdate = jest.fn()
	const repository = makeLibSignalRepository({ creds: initAuthCreds(), keys }, logger, undefined, onMappingUpdate)
	const hasMoved = (from = pn, to = lid) => repository.hasMovedSessions!(from, to)
	const save = (jid: string) => repository.injectE2ESession({ jid, session: makeSession() })
	return { store, keys, repository, hasMoved, save, onMappingUpdate }
}

describe('sessions that were moved to the LID', () => {
	it('are known for the device that was named', async () => {
		const { repository, hasMoved } = setup()
		expect(hasMoved()).toBe(false)
		await repository.migrateSession(pn, lid)
		expect(hasMoved()).toBe(true)
		expect(hasMoved(`${PN}:5@s.whatsapp.net`)).toBe(false)
		expect(hasMoved(pn, `${LID}:5@lid`)).toBe(false)
		expect(hasMoved(otherPn)).toBe(false)
		expect(hasMoved(pn, otherLid)).toBe(false)
		expect(hasMoved(pn, 'not a LID')).toBe(false)
		expect(hasMoved(pn, pn)).toBe(false)
	})

	it('are always looked for when an app asks for it', async () => {
		const { store, repository, hasMoved, save } = setup()
		await save(pn)
		const session = store.rows.get(`session ${PN}.0`)
		expect((await repository.migrateSession(pn, lid)).migrated).toBe(1)
		expect(hasMoved()).toBe(true)

		store.rows.delete(`session ${LID}_1.0`)
		store.rows.set(`session ${PN}.0`, session)
		expect((await repository.migrateSession(pn, lid)).migrated).toBe(1)
	})

	it.each(['', ':5', ':99'])('are looked for again once one is saved at the number (device "%s")', async device => {
		const { repository, hasMoved, save } = setup()
		await repository.migrateSession(pn, lid)
		await repository.migrateSession(otherPn, otherLid)
		await save(device === ':99' ? `${PN}:99@hosted` : `${PN}${device}@s.whatsapp.net`)
		expect(hasMoved()).toBe(false)
		expect(hasMoved(otherPn, otherLid)).toBe(true)
	})

	it('are looked for again when one is saved at the number during the move', async () => {
		const { store, repository, hasMoved, save } = setup()
		await save(pn)
		let saveNow = () => {}

		store.save = () => new Promise(resolve => (saveNow = resolve))
		const move = repository.migrateSession(pn, lid)
		await new Promise(resolve => setTimeout(resolve, 20))
		expect(hasMoved()).toBe(false)
		const moved = saveNow
		store.save = async () => {}

		await save(`${PN}:7@s.whatsapp.net`)
		moved()
		await move
		expect(hasMoved()).toBe(false)
	})

	it.each([lid, pn, `${LID}:5@lid`])('are looked for again after deleteSession of %s', async jid => {
		const { repository, hasMoved } = setup()
		await repository.migrateSession(pn, lid)
		await repository.migrateSession(otherPn, otherLid)
		await repository.deleteSession([jid])
		expect(hasMoved()).toBe(false)
		expect(hasMoved(otherPn, otherLid)).toBe(true)
	})

	it('are looked for again after a deletion that failed', async () => {
		const { store, repository, hasMoved } = setup()
		await repository.migrateSession(pn, lid)
		store.save = () => Promise.reject(new Error('disk full'))
		await expect(repository.deleteSession([lid])).rejects.toThrow('disk full')
		expect(hasMoved()).toBe(false)
	})

	it.each([
		['the number has another LID', { lid: otherLid, pn }],
		['the LID has another number', { lid, pn: otherPn }]
	])('are looked for again when %s', async (_, pair) => {
		const { repository, hasMoved, onMappingUpdate } = setup()
		await repository.migrateSession(pn, lid)
		await repository.lidMapping.storeLIDPNMappings([{ lid, pn }])
		expect(hasMoved()).toBe(true)
		await repository.lidMapping.storeLIDPNMappings([pair])
		expect(hasMoved()).toBe(false)
		expect(onMappingUpdate).toHaveBeenCalledTimes(2)
	})

	it('are looked for again after a device of the contact was set up anew', async () => {
		const { repository, hasMoved, save } = setup()
		await repository.migrateSession(pn, lid)
		await save(`${LID}:5@lid`)
		expect(hasMoved()).toBe(true)
		await save(`${LID}:5@lid`)
		expect(hasMoved()).toBe(false)
	})

	it('are looked for again when saving the move failed', async () => {
		const { store, repository, hasMoved, save } = setup()
		await repository.migrateSession(pn, lid)
		await save(pn)
		store.save = () => Promise.reject(new Error('disk full'))
		await expect(repository.migrateSession(pn, lid)).rejects.toThrow('disk full')
		expect(hasMoved()).toBe(false)
	})

	it('are looked for again when the move is part of a transaction, which can still fail', async () => {
		const { keys, repository, hasMoved } = setup()
		await keys.transaction(() => repository.migrateSession(pn, lid), 'app')
		expect(hasMoved()).toBe(false)
	})

	it('are remembered for a limited number of devices', async () => {
		const { repository, hasMoved } = setup()
		const numbered = (n: number) => [`1556${n}@s.whatsapp.net`, `3000${n}@lid`] as const
		for (let n = 0; n <= 5_000; n++) await repository.migrateSession(...numbered(n))
		expect(hasMoved(...numbered(0))).toBe(false)
		expect(hasMoved(...numbered(1))).toBe(true)
		expect(hasMoved(...numbered(5_000))).toBe(true)
	})
})
