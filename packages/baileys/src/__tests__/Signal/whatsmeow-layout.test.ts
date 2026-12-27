/** Where records are named in stores with `whatsmeowLayout`, and that nothing changes for others. */
import { describe, expect, it } from '@jest/globals'
import { randomBytes } from 'crypto'
import type { SignalDataSet, SignalKeyStore } from '../../Types'
import { initAuthCreds } from '../../Utils/auth-utils'
import { sessionFromGo } from '../../Utils/whatsmeow-store/records'
import { baileysSide, pair } from '../TestUtils/signal-side'
import { FIXTURE, fixtureRows } from '../TestUtils/whatsmeow-database'

const [PN, LID] = ['222@s.whatsapp.net', '9222@lid']
const [ANSWERED, UNANSWERED] = fixtureRows('whatsmeow_sessions').map(row => sessionFromGo(row.session)) as [
	Uint8Array,
	Uint8Array
]

const openMemory = (whatsmeowLayout: boolean) => {
	const records: Record<string, Record<string, unknown>> = {}
	const store: SignalKeyStore = {
		...(whatsmeowLayout ? { whatsmeowLayout } : {}),
		get: async (type, ids) =>
			Object.fromEntries(ids.flatMap(id => (records[type]?.[id] ? [[id, records[type][id]]] : []))) as never,
		set: async (data: SignalDataSet) => {
			for (const [type, changes] of Object.entries(data)) {
				const of = (records[type] ??= {})
				for (const [id, value] of Object.entries(changes)) {
					if (value) of[id] = value
					else delete of[id]
				}
			}
		}
	}
	const creds = pair(initAuthCreds(), '111:5@s.whatsapp.net', '9111:5@lid')
	return { ...baileysSide(creds, store), records, store }
}

const idsOf = (records: Record<string, Record<string, unknown>>, type: string) =>
	Object.keys(records[type] ?? {}).sort()

describe.each([
	['with the layout of whatsmeow', true],
	['in other stores', false]
])('%s', (_, hasLayout) => {
	it(`the sender key of a member is under ${hasLayout ? 'the LID once it is known' : 'the address of the message'}`, async () => {
		const bob = openMemory(false)
		const message = await bob.encryptGroup(FIXTURE.group, 'hello')
		const { records, ...alice } = openMemory(hasLayout)
		await alice.repository.lidMapping.storeLIDPNMappings([{ pn: PN, lid: LID }])
		expect(await alice.decryptGroup(FIXTURE.group, '222:7@s.whatsapp.net', message)).toBe('hello')
		await alice.decryptGroup(FIXTURE.group, '333:7@s.whatsapp.net', { distribution: message.distribution })
		expect(idsOf(records, 'sender-key')).toEqual(
			[`${FIXTURE.group}::333::7`, `${FIXTURE.group}::${hasLayout ? '9222_1' : '222'}::7`].sort()
		)
	})

	it(`an identity ${hasLayout ? 'moves with its session' : 'stays when its session moves'}`, async () => {
		const { records, repository, store } = openMemory(hasLayout)
		await store.set({
			session: { '222.0': ANSWERED, '222.7': ANSWERED },
			'identity-key': { '222.0': randomBytes(33), '222.7': randomBytes(33) },
			'device-list': { '222': ['0', '7'] }
		})
		expect(await repository.migrateSession(PN, LID)).toEqual({ migrated: 2, skipped: 0, total: 2 })
		expect(idsOf(records, 'session')).toEqual(['9222_1.0', '9222_1.7'])
		expect(idsOf(records, 'identity-key')).toEqual(hasLayout ? ['9222_1.0', '9222_1.7'] : ['222.0', '222.7'])
	})

	it(`an older session under the phone number ${hasLayout ? 'goes when' : 'stays although'} the LID has one`, async () => {
		const { records, repository, store } = openMemory(hasLayout)
		const identity = randomBytes(33)
		await store.set({
			session: { '222.7': UNANSWERED, '9222_1.7': ANSWERED },
			'identity-key': { '222.7': randomBytes(33), '9222_1.7': identity },
			'device-list': { '222': ['7'] }
		})
		expect((await repository.migrateSession(PN, LID)).migrated).toBe(0)
		expect(records.session!['9222_1.7']).toEqual(ANSWERED)
		expect(records['identity-key']!['9222_1.7']).toEqual(identity)
		for (const type of ['session', 'identity-key']) {
			expect(idsOf(records, type)).toEqual(hasLayout ? ['9222_1.7'] : ['222.7', '9222_1.7'])
		}
	})
})
