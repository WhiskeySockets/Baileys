import { describe, expect, it } from '@jest/globals'
import { SessionRecord } from 'baileys-core'
import { createHmac, hkdfSync } from 'crypto'
import { bytesField, readFields, varintField } from '../../../Utils/proto-wire'
import {
	mergeSenderKeys,
	senderKeyFromGo,
	senderKeyToGo,
	sessionFromGo,
	sessionToGo
} from '../../../Utils/whatsmeow-store/records'
import { fixtureRows } from '../../TestUtils/whatsmeow-database'

const sessionRow = (address: string) => fixtureRows('whatsmeow_sessions').find(row => row.their_id === address)!.session
/** Has a session in use and one in the archive. */
const BOB = sessionRow('9222_1:7')
/** Nobody has answered it yet. */
const CAROL = sessionRow('333:2')

/** What the tests read and change of the rows. */
type Chain = {
	SenderRatchetKeyPublic: string
	ChainKey: { Key: string; Index: number }
	MessageKeys: object[]
}
type State = {
	SessionVersion: number
	RootKey: string
	LocalIdentityPublic: string
	RemoteIdentityPublic: string
	SenderBaseKey: string
	PreviousCounter: number
	PendingPreKey: object | null
	SenderChain: Chain
	ReceiverChains: Chain[]
}
type Session = { SessionState: State; PreviousStates: [State, ...State[]] }
type SenderKey = {
	SenderKeyStates: [{ KeyID: number; SenderChainKey: { Iteration: number; ChainKey: string } }]
}

const last = <T>(list: T[]) => list[list.length - 1]!
const parse = (row: Uint8Array): Session => JSON.parse(Buffer.from(row).toString())
const parseSenderKey = (row: Uint8Array): SenderKey => JSON.parse(Buffer.from(row).toString())
const encode = (value: unknown) => Buffer.from(JSON.stringify(value))
/** A row of whatsmeow after a change. */
const changed = (row: Uint8Array, change: (session: Session) => void) => {
	const session = parse(row)
	change(session)
	return encode(session)
}

const statesIn = (record: Uint8Array) => [...readFields(record)].filter(({ field }) => field === 1 || field === 2)
const zeros = Buffer.alloc(32).toString('base64')

describe('sessions', () => {
	it.each([
		['with an archived session', BOB],
		['with a pending handshake', CAROL]
	])('come back as the same bytes %s', (_, row) => {
		const record = sessionFromGo(row)
		expect(sessionToGo(record)).toEqual({ row, dropped: 0 })
		// and the core reads and writes the record without a change
		const native = SessionRecord.deserialize(record)
		expect(Buffer.from(native.serialize())).toEqual(record)
		expect(native.haveOpenSession()).toBe(true)
		native.free()
	})

	describe('that whatsmeow went back to from the archive', () => {
		/** Only the last state counts. Copies of it and of others can be left in the archive. */
		it('have one state each', () => {
			const row = changed(BOB, session => {
				const copy = structuredClone(session.SessionState)
				last(copy.ReceiverChains).ChainKey.Index -= 1
				session.PreviousStates.push(copy, structuredClone(session.PreviousStates[0]))
			})
			expect(statesIn(sessionFromGo(row))).toHaveLength(2)
			expect(sessionToGo(sessionFromGo(row)).row).toEqual(BOB)
		})

		it.each([
			[
				'the same sending chain, further on',
				(copy: State) => {
					copy.SenderChain.ChainKey.Index += 1
				}
			],
			[
				'two more steps of the ratchet',
				(copy: State) => {
					copy.SenderChain.SenderRatchetKeyPublic = copy.SenderBaseKey
					for (const key of [copy.RemoteIdentityPublic, copy.LocalIdentityPublic]) {
						copy.ReceiverChains.push({ ...last(copy.ReceiverChains), SenderRatchetKeyPublic: key })
					}
				}
			],
			[
				'one more step, after more messages than the row knows of',
				(copy: State) => {
					copy.PreviousCounter = copy.SenderChain.ChainKey.Index
					copy.SenderChain.SenderRatchetKeyPublic = copy.SenderBaseKey
					copy.ReceiverChains.push({ ...last(copy.ReceiverChains), SenderRatchetKeyPublic: copy.RemoteIdentityPublic })
				}
			]
		])('are not used when a copy has %s, as their counters were used before', (_, advance) => {
			const withCopy = (position: 'current' | 'archived') =>
				changed(BOB, session => {
					const copy = structuredClone(position === 'current' ? session.SessionState : session.PreviousStates[0])
					advance(copy)
					session.PreviousStates.push(copy)
				})
			expect(() => sessionFromGo(withCopy('current'))).toThrow('ahead')
			expect(statesIn(sessionFromGo(withCopy('archived')))).toHaveLength(1)
		})
	})

	it('start after counters that the core has reserved', () => {
		const record = sessionFromGo(BOB)
		const { Index, Key } = parse(BOB).SessionState.SenderChain.ChainKey
		let key = Buffer.from(Key, 'base64')
		for (let i = 0; i < 5; i++)
			key = createHmac('sha256', key)
				.update(Buffer.from([2]))
				.digest()
		const { row } = sessionToGo(Buffer.concat([record, varintField(100, Index + 5)]))
		const session = parse(row!)
		expect(session.SessionState.SenderChain.ChainKey).toEqual({ Key: key.toString('base64'), Index: Index + 5 })
		// only the current session has them
		expect(session.PreviousStates).toEqual(parse(BOB).PreviousStates)
		expect(() => sessionToGo(Buffer.concat([record, varintField(100, Index + 2001)]))).toThrow('reserved')
	})

	it('get the keys of skipped messages from their seeds', () => {
		const seed = Buffer.alloc(32, 7)
		const state = [...readFields(sessionFromGo(BOB))].find(({ field }) => field === 1)!.value as Uint8Array
		const fields = [...readFields(state)].map(({ field, value }) => {
			if (typeof value === 'number') return varintField(field, value)
			const skipped = bytesField(4, Buffer.concat([varintField(1, 9), bytesField(100, seed)]))
			return bytesField(field, field === 7 ? Buffer.concat([value, skipped]) : value)
		})
		const { row } = sessionToGo(bytesField(1, Buffer.concat(fields)))
		const derived = Buffer.from(hkdfSync('sha256', seed, Buffer.alloc(32), 'WhisperMessageKeys', 80))
		expect(last(last(parse(row!).SessionState.ReceiverChains).MessageKeys)).toEqual({
			CipherKey: derived.toString('base64', 0, 32),
			MacKey: derived.toString('base64', 32, 64),
			IV: derived.toString('base64', 64),
			Index: 9
		})
	})

	it('give a closed receiving chain a secret key that is not the one it had', () => {
		const state = [...readFields(sessionFromGo(BOB))].find(({ field }) => field === 1)!.value as Uint8Array
		const withoutKey = (chain: Uint8Array) =>
			Buffer.concat(
				[...readFields(chain)].map(({ field, value }) =>
					bytesField(field, field === 3 ? varintField(1, 4) : (value as Uint8Array))
				)
			)
		const fields = [...readFields(state)].map(({ field, value }) =>
			typeof value === 'number' ? varintField(field, value) : bytesField(field, field === 7 ? withoutKey(value) : value)
		)
		const { row } = sessionToGo(bytesField(1, Buffer.concat(fields)))
		const keys = parse(row!).SessionState.ReceiverChains.map(chain => chain.ChainKey)
		const before = parse(BOB).SessionState.ReceiverChains.map(chain => chain.ChainKey.Key)
		expect(keys.length).toBeGreaterThan(0)
		for (const { Key, Index } of keys) {
			expect(Index).toBe(4)
			expect(Buffer.from(Key, 'base64')).toHaveLength(32)
			expect([...before, zeros]).not.toContain(Key)
		}
	})

	it('leave out what cannot be sent with, and say how many', () => {
		const [current, archived] = statesIn(sessionFromGo(BOB)).map(({ value }) => value as Uint8Array)
		const broken = bytesField(2, bytesField(4, Buffer.alloc(32)))
		const { row, dropped } = sessionToGo(
			Buffer.concat([bytesField(1, current!), broken, bytesField(2, archived!), broken])
		)
		expect(dropped).toBe(2)
		expect(row).toEqual(BOB)
		expect(sessionToGo(bytesField(2, archived!))).toEqual({ dropped: 1 })
	})

	it.each<[string, (session: Session) => unknown]>([
		['a post-quantum version', session => (session.SessionState.SessionVersion = 4)],
		['post-quantum archived sessions', session => (session.PreviousStates[0].SessionVersion = 4)],
		[
			'a post-quantum handshake',
			session => (session.SessionState.PendingPreKey = { SignedPreKeyID: 1, KyberCiphertext: 'AA==' })
		],
		['no session', session => Object.assign(session, { SessionState: null })],
		['no sending chain', session => Object.assign(session.SessionState, { SenderChain: null })],
		['a short key', session => (session.SessionState.RootKey = 'AAAA')],
		[
			'a key of another type',
			session => (session.SessionState.RemoteIdentityPublic = Buffer.alloc(33).toString('base64'))
		],
		['a negative counter', session => (session.SessionState.SenderChain.ChainKey.Index = -1)]
	])('are refused with %s', (_, change) => {
		expect(() => sessionFromGo(changed(BOB, change))).toThrow('invalid Signal record')
	})

	it('are refused without a word of what they contain', () => {
		const secret = parse(BOB).SessionState.RootKey
		for (const row of [Buffer.from(`{"RootKey":"${secret}"`), Buffer.from(secret), Buffer.alloc(0)]) {
			let error: unknown
			try {
				sessionFromGo(row)
			} catch (err) {
				error = err
			}

			expect(String((error as Error).stack)).toContain('not JSON')
			expect(String((error as Error).stack)).not.toContain(secret.slice(0, 6))
		}
	})
})

describe('sender keys', () => {
	const rows = fixtureRows('whatsmeow_sender_keys')

	it.each(rows)('of $sender_id come back as the same bytes', ({ sender_key: row }) => {
		// for a key that was only just received, whatsmeow writes `null` instead of the zeros it writes later
		const expected = row.toString().replace(/"SigningKeyPrivate":null/g, `"SigningKeyPrivate":"${zeros}"`)
		expect(senderKeyToGo(senderKeyFromGo(row)).toString()).toBe(expected)
	})

	it('have no private key unless it is ours', () => {
		const privateKeys = rows.map(({ sender_id: sender, sender_key: row }) => {
			const [state] = [...readFields(senderKeyFromGo(row))]
			const signing = [...readFields(state!.value as Uint8Array)].find(({ field }) => field === 3)!
			return [sender, [...readFields(signing.value as Uint8Array)].some(({ field }) => field === 2)]
		})
		expect(Object.fromEntries(privateKeys)).toEqual({ '9111_1:5': true, '9222_1:7': false, '333:2': false })
	})

	it('start after counters that the core has reserved', () => {
		const row = rows.find(({ sender_id: sender }) => sender === '9111_1:5')!.sender_key
		const { Iteration, ChainKey } = parseSenderKey(row).SenderKeyStates[0].SenderChainKey
		const key = createHmac('sha256', Buffer.from(ChainKey, 'base64'))
			.update(Buffer.from([2]))
			.digest('base64')
		const record = Buffer.concat([senderKeyFromGo(row), varintField(100, Iteration + 1)])
		expect(parseSenderKey(senderKeyToGo(record)).SenderKeyStates[0].SenderChainKey).toEqual({
			Iteration: Iteration + 1,
			ChainKey: key
		})
		expect(() => senderKeyToGo(Buffer.concat([senderKeyFromGo(row), varintField(100, Iteration + 2001)]))).toThrow(
			'reserved'
		)
	})

	it('of one member become one, the later ones first and at most five', () => {
		const states = (...ids: number[]) => encode({ SenderKeyStates: ids.map(KeyID => ({ KeyID })) })
		const idsOf = (row: Buffer) => parseSenderKey(row).SenderKeyStates.map(({ KeyID }) => KeyID)
		expect(idsOf(mergeSenderKeys(states(3, 2), states(4, 2, 1)))).toEqual([4, 1, 3, 2])
		expect(idsOf(mergeSenderKeys(states(1, 2, 3), states(4, 5, 6)))).toEqual([4, 5, 6, 1, 2])
		expect(idsOf(mergeSenderKeys(encode({ SenderKeyStates: null }), states(1)))).toEqual([1])
	})
})
