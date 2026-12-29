/** Where records are named in stores with `lidLayout`, and that nothing changes for others. */
import { describe, expect, it } from '@jest/globals'
import { randomBytes } from 'crypto'
import { proto } from 'protococktail'
import { sessionReaderOf } from '../../Signal/libsignal'
import { mergeSenderKeys } from '../../Signal/lid-layout'
import { senderKeyFromGo, sessionFromGo } from '../../Utils/auth-store/records'
import { bytesField, readFields } from '../../Utils/proto-wire'
import { FIXTURE, fixtureRows } from '../TestUtils/auth-database'
import { bytes, openInMemory } from '../TestUtils/signal-side'

const [PN, LID] = ['222@s.whatsapp.net', '9222@lid']
const [ANSWERED, UNANSWERED] = fixtureRows('whatsmeow_sessions').map(row => sessionFromGo(row.session)) as [
	Uint8Array,
	Uint8Array
]

const parseSenderKey = (row: Uint8Array) => JSON.parse(Buffer.from(row).toString())

const idsOf = (records: Record<string, Record<string, unknown>>, type: string) =>
	Object.keys(records[type] ?? {}).sort()

describe.each([
	['with the layout of whatsmeow', true],
	['in other stores', false]
])('%s', (_, hasLayout) => {
	it(`the sender key of a member is under ${hasLayout ? 'the LID once it is known' : 'the address of the message'}`, async () => {
		const bob = openInMemory(false)
		const message = await bob.encryptGroup(FIXTURE.group, 'hello')
		const { records, ...alice } = openInMemory(hasLayout)
		await alice.repository.lidMapping.storeLIDPNMappings([{ pn: PN, lid: LID }])
		expect(await alice.decryptGroup(FIXTURE.group, '222:7@s.whatsapp.net', message)).toBe('hello')
		await alice.decryptGroup(FIXTURE.group, '333:7@s.whatsapp.net', { distribution: message.distribution })
		expect(idsOf(records, 'sender-key')).toEqual(
			[`${FIXTURE.group}::333::7`, `${FIXTURE.group}::${hasLayout ? '9222_1' : '222'}::7`].sort()
		)
	})

	it(`an identity ${hasLayout ? 'moves with its session' : 'stays when its session moves'}`, async () => {
		const { records, repository, store } = openInMemory(hasLayout)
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
		const { records, repository, store } = openInMemory(hasLayout)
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

it('a session that is archived and an identity without a session move too, and come after those of the LID', async () => {
	const { records, repository, store } = openInMemory(true)
	const [identity, other] = [randomBytes(33), randomBytes(33)]
	const [, ...archived] = [...readFields(sessionFromGo(fixtureRows('whatsmeow_sessions')[0]!.session))]
	const closed = Buffer.concat([
		...archived.map(({ field, value }) => bytesField(field, value as Uint8Array)),
		bytesField(2, [...readFields(ANSWERED)][0]!.value as Uint8Array)
	])
	await store.set({
		session: { '222.1': closed, '222.2': closed, '9222_1.2': ANSWERED },
		'identity-key': { '222.1': identity, '222.2': identity, '9222_1.2': other, '222.3': identity }
	})
	expect(await repository.migrateSession(PN, LID)).toEqual({ migrated: 1, skipped: 1, total: 2 })
	expect(records.session).toEqual({ '9222_1.1': closed, '9222_1.2': ANSWERED })
	expect(records['identity-key']).toEqual({ '9222_1.1': identity, '9222_1.2': other, '9222_1.3': identity })
	expect(store.lidLayout!.sessions.size).toBe(0)
})

it('only one of two identities goes on under the LID, with all its sessions', async () => {
	const { records, repository, store } = openInMemory(true)
	const [identity, other] = [randomBytes(33), randomBytes(33)]
	await store.set({
		session: {
			// a chat under the phone number, and only status messages under the LID
			'222.1': ANSWERED,
			'9222_1.1_status': UNANSWERED,
			// the other way round
			'222.2_status': UNANSWERED,
			'9222_1.2': ANSWERED,
			// only status messages, only under the phone number
			'222.3_status': UNANSWERED,
			// a chat under both
			'222.4': UNANSWERED,
			'222.4_status': UNANSWERED,
			'9222_1.4': ANSWERED
		},
		'identity-key': Object.fromEntries(
			['1', '2', '3', '4'].flatMap(device => [
				[`222.${device}`, identity],
				[`9222_1.${device}`, other]
			])
		)
	})
	expect(await repository.migrateSession(PN, LID)).toEqual({ migrated: 2, skipped: 2, total: 4 })
	expect(records.session).toEqual({
		'9222_1.1': ANSWERED,
		'9222_1.2': ANSWERED,
		'9222_1.3_status': UNANSWERED,
		'9222_1.4': ANSWERED
	})
	expect(records['identity-key']).toEqual({
		'9222_1.1': identity,
		'9222_1.2': other,
		'9222_1.3': identity,
		'9222_1.4': other
	})
})

it('device 99 goes on with one of the identities of its two addresses', async () => {
	const [identity, other] = [randomBytes(33), randomBytes(33)]
	const move = async (session: Record<string, Uint8Array>, identities: Record<string, Uint8Array>) => {
		const { records, repository, store } = openInMemory(true)
		await store.set({ session, 'identity-key': identities })
		await repository.migrateSession(PN, LID)
		return [records.session, records['identity-key']]
	}

	expect(
		await move(
			{ '222_128.99': ANSWERED, '222.99': UNANSWERED, '222.99_status': UNANSWERED, '9222_129.99_status': ANSWERED },
			{ '222_128.99': identity, '222.99': other, '9222_129.99': identity }
		)
	).toEqual([{ '9222_129.99': ANSWERED, '9222_129.99_status': ANSWERED }, { '9222_129.99': identity }])
	const byLid: Record<string, Uint8Array>[] = [{}, { '9222_129.99': randomBytes(33) }]
	for (const others of byLid) {
		expect(await move({ '222.99': ANSWERED }, { '222_128.99': identity, '222.99': other, ...others })).toEqual([
			{ '9222_129.99': ANSWERED },
			{ '9222_129.99': other }
		])
	}
})

describe('two sender keys of one member', () => {
	const [state] = parseSenderKey(fixtureRows('whatsmeow_sender_keys')[0]!.sender_key).SenderKeyStates
	const OTHER_KEY = Buffer.concat([Buffer.from([5]), randomBytes(32)]).toString('base64')
	/** A key and the next message, with earlier ones that can still be read. */
	type State = [id: number, iteration: number, open?: number[], signingKey?: string]
	const record = (states: State[]) =>
		senderKeyFromGo(
			Buffer.from(
				JSON.stringify({
					SenderKeyStates: states.map(([KeyID, Iteration, open = [], SigningKeyPublic = state.SigningKeyPublic]) => ({
						...state,
						KeyID,
						SigningKeyPublic,
						SenderChainKey: { ...state.SenderChainKey, Iteration },
						Keys: open.map(iteration => ({ Iteration: iteration, Seed: state.SenderChainKey.ChainKey }))
					}))
				})
			)
		)
	const newKeys = (...ids: number[]) => ids.map((id): State => [id, 0])

	it.each<[string, State[], State[], State[]]>([
		['with different keys become one', newKeys(3, 2), newKeys(4), newKeys(3, 4, 2)],
		[
			'lose the oldest keys of both when there are too many',
			newKeys(1, 2, 3),
			newKeys(4, 5, 6),
			newKeys(1, 4, 2, 5, 3)
		],
		['keep a new key next to five others', newKeys(1, 2, 3, 4, 5), newKeys(6), newKeys(1, 6, 2, 3, 4)],
		['keep five others next to an old key', newKeys(6), newKeys(1, 2, 3, 4, 5), newKeys(6, 1, 2, 3, 4)],
		['keep a key once', newKeys(1, 2, 3), newKeys(3, 4), newKeys(1, 3, 2, 4)],
		[
			'keep the key that got further',
			[
				[1, 5],
				[2, 7]
			],
			[
				[2, 6],
				[1, 9]
			],
			[
				[1, 9],
				[2, 7]
			]
		],
		['read no message again that one of them has read', [[1, 5, [1, 3]]], [[1, 5, [2, 3]]], [[1, 5, [3]]]],
		['read no message again when one got further', [[1, 6, [2, 4]]], [[1, 9, [2, 3, 6, 8]]], [[1, 9, [2, 6, 8]]]],
		['keep the first of two keys with one ID', [[1, 5, [2]]], [[1, 9, [3], OTHER_KEY]], [[1, 5, [2]]]],
		[
			'use what libraries find first of a key that whatsmeow added again',
			[
				[1, 7, [2]],
				[1, 3]
			],
			[[1, 6, [2, 5]]],
			[[1, 7, [2]]]
		]
	])('%s', (_, byLid, byPn, merged) => {
		expect(Buffer.from(mergeSenderKeys(record(byLid), record(byPn)))).toEqual(Buffer.from(record(merged)))
	})
})

it('sessions that are looked for together are found, though they are still under the phone number', async () => {
	const alice = openInMemory(true)
	const bob = openInMemory(false, '222:7@s.whatsapp.net', '9222:7@lid')
	await alice.encrypt('222:7@s.whatsapp.net', 'hello', await bob.bundle())
	expect(idsOf(alice.records, 'session')).toEqual(['222.7'])
	// saved by another account of the database, in another process
	alice.records['lid-mapping'] = { 222: '9222', '9222_reverse': '222' }
	const find = sessionReaderOf(alice.repository)!
	expect(await find(['9222:7@lid', '9222:8@lid', '9333:1@lid'], () => {})).toEqual([true, false, false])
	expect(idsOf(alice.records, 'session')).toEqual(['9222_1.7'])
	expect(await alice.encrypt('9222:7@lid', 'again')).toBeDefined()
})

it('nothing is done inside a transaction of someone else', async () => {
	const alice = openInMemory(true)
	const bob = openInMemory(false, '222:7@s.whatsapp.net', '9222:7@lid')
	const [jid, meId, group] = ['222:7@s.whatsapp.net', '9111:5@lid', FIXTURE.group]
	const [first, toGroup] = [
		await bob.encrypt('111:5@s.whatsapp.net', 'hello', await alice.bundle()),
		await bob.encryptGroup(group, 'to all')
	]
	const before = structuredClone(alice.records)
	const { repository, keys } = alice
	const operations: (() => Promise<unknown>)[] = [
		() => alice.decrypt(jid, first),
		() => alice.decryptGroup(group, jid, { distribution: toGroup.distribution }),
		() => alice.decryptGroup(group, jid, { data: toGroup.data }),
		() => repository.encryptMessage({ jid, data: randomBytes(9) }),
		() => repository.encryptGroupMessage({ group, meId, data: randomBytes(9) }),
		() => repository.getSenderKeyDistributionMessage({ group, meId }),
		() => repository.deleteSession([jid]),
		() => repository.migrateSession(PN, LID),
		() => repository.validateSession(jid),
		() => repository.getSessionInfo(jid)
	]
	for (const operation of operations) {
		await expect(keys.transaction(operation, 'any')).rejects.toThrow('inside a key store transaction')
	}

	expect(alice.records).toEqual(before)
	expect(await alice.decrypt(jid, first)).toBe('hello')
	expect(await alice.decryptGroup(group, jid, toGroup)).toBe('to all')
})

describe('a status that was built on a chat session and comes late', () => {
	const [ALICE, BOB] = ['111:5@s.whatsapp.net', '222:7@lid']
	const open = async () => {
		const alice = openInMemory(true)
		const bob = openInMemory(false, '222:7@s.whatsapp.net', BOB)
		expect(await alice.decrypt(BOB, await bob.encrypt(ALICE, 'chat', await alice.bundle()))).toBe('chat')
		const late = [await bob.encrypt(ALICE, 'late status'), await bob.encrypt(ALICE, 'later status')]
		expect(late[0]!.type).toBe('pkmsg')
		// two new sessions, so that the first is one of several archived ones
		for (const text of ['new', 'newer']) {
			expect(await alice.decrypt(BOB, await bob.encrypt(ALICE, text, await alice.bundle()))).toBe(text)
		}

		const [id] = idsOf(alice.records, 'session') as [string]
		const readStatus = (i: number) =>
			alice.repository.decryptMessage({
				jid: BOB,
				type: 'pkmsg',
				ciphertext: bytes(late[i]!.data),
				sessionScope: 'status'
			})
		const states = () => {
			const { currentSession, previousSessions } = proto.RecordStructure.decode(
				alice.records.session![id] as Uint8Array
			)
			return [currentSession!, ...previousSessions].map(state => proto.SessionStructure.encode(state).finish())
		}

		return { alice, bob, id, readStatus, states }
	}

	it('is read with that session, and the chat goes on with its own', async () => {
		const { alice, bob, id, readStatus, states } = await open()
		const before = states()
		expect(before).toHaveLength(3)
		expect(Buffer.from(await readStatus(1)).toString()).toContain('later status')
		const after = states()
		// only the oldest one has moved on
		expect(after.slice(0, 2)).toEqual(before.slice(0, 2))
		expect(after[2]).not.toEqual(before[2])
		expect(after).toHaveLength(3)
		// the message that was skipped can still be read, and each only once
		expect(Buffer.from(await readStatus(0)).toString()).toContain('late status')
		await expect(readStatus(0)).rejects.toThrow()
		await expect(readStatus(1)).rejects.toThrow()
		expect(idsOf(alice.records, 'session')).toEqual([id])
		expect(await bob.decrypt(ALICE, await alice.encrypt(BOB, 'reply'))).toBe('reply')
		expect(await alice.decrypt(BOB, await bob.encrypt(ALICE, 'next'))).toBe('next')
	})

	it('is refused once the contact has another identity', async () => {
		const { alice, id, readStatus, states } = await open()
		alice.records['identity-key']![id] = randomBytes(33)
		const before = states()
		await expect(readStatus(0)).rejects.toThrow()
		expect(states()).toEqual(before)
	})
})
