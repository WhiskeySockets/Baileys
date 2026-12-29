import { jest } from '@jest/globals'
import P from 'pino'
import { makeLibSignalRepository } from '../../Signal/libsignal'
import type { SignalDataSet, SignalKeyStore } from '../../Types'
import { addTransactionCapability, initAuthCreds } from '../../Utils/auth-utils'
import { Curve } from '../../Utils/crypto'
import { encodeBigEndian } from '../../Utils/generics'
import { endHandshakeTurns, takeHandshakeTurn, takeHandshakeTurns } from '../../Utils/handshake-turns'
import { canJoinSaves } from '../../Utils/joined-saves'
import { parseAndInjectE2ESessions, xmppPreKey, xmppSignedPreKey } from '../../Utils/signal'
import type { BinaryNode } from '../../WABinary'

const logger = P({ level: 'silent' })
const pass = () => new Promise<void>(resolve => setImmediate(resolve))
const userOf = (i: number) => String(100000000000 + i)

const makeAccount = (jid = `${userOf(1)}@lid`) => {
	const rows = new Map<string, unknown>()
	/** what every write waits for */
	const disk: { write: (data: SignalDataSet) => Promise<void> } = { write: async () => {} }
	const saves: SignalDataSet[] = []
	const store = {
		get: async (type: string, ids: string[]) =>
			Object.fromEntries(ids.filter(id => rows.has(`${type}:${id}`)).map(id => [id, rows.get(`${type}:${id}`)])),
		set: async (data: SignalDataSet) => {
			await disk.write(data)
			saves.push(data)
			for (const [type, entries] of Object.entries(data)) {
				for (const [id, value] of Object.entries(entries)) {
					if (value === null) rows.delete(`${type}:${id}`)
					else rows.set(`${type}:${id}`, value)
				}
			}
		}
	} as unknown as SignalKeyStore
	const creds = initAuthCreds()
	const keys = addTransactionCapability(canJoinSaves(store), logger, { maxCommitRetries: 1, delayBetweenTriesMs: 0 })
	return { jid, creds, keys, rows, disk, saves, repository: makeLibSignalRepository({ creds, keys }, logger) }
}

type Account = ReturnType<typeof makeAccount>

/** the entries of `count` new contacts in the answer to a key query */
const strangers = (count: number, offset = 1_000): BinaryNode[] =>
	Array.from({ length: count }, (_, i) => {
		const creds = initAuthCreds()
		return {
			tag: 'user',
			attrs: { jid: `${userOf(offset + i)}@lid` },
			content: [
				{ tag: 'registration', attrs: {}, content: encodeBigEndian(creds.registrationId) },
				{ tag: 'identity', attrs: {}, content: creds.signedIdentityKey.public },
				xmppPreKey(Curve.generateKeyPair(), 1),
				xmppSignedPreKey(creds.signedPreKey)
			]
		}
	})
const setUp = (account: Account, users: BinaryNode[], withoutKeys?: Set<string>) =>
	parseAndInjectE2ESessions(
		{ tag: 'iq', attrs: {}, content: [{ tag: 'list', attrs: {}, content: users }] },
		account.repository,
		true,
		withoutKeys
	)
const jidsOf = (users: BinaryNode[]) => users.map(({ attrs }) => attrs.jid!)
const sessionsOf = ({ rows }: Account) => [...rows.keys()].filter(key => key.startsWith('session:')).length

/** counts how often the event loop went on while `work` ran */
const passesDuring = async (work: () => Promise<unknown>) => {
	let passes = 0
	let next = setImmediate(function count() {
		passes++
		next = setImmediate(count)
	})
	try {
		await work()
	} finally {
		clearImmediate(next)
	}

	return passes
}

describe('setting up many sessions at once', () => {
	it('lets the event loop go on while the sessions of a large group are set up', async () => {
		const me = makeAccount()
		const members = strangers(80)
		expect(await passesDuring(() => setUp(me, members))).toBeGreaterThanOrEqual(19)
		expect(sessionsOf(me)).toBe(80)
	})

	it('shares the turns between all connections of the process', async () => {
		const accounts = Array.from({ length: 40 }, () => makeAccount())
		const contacts = strangers(40)
		await pass()
		let done = 0
		const perPass: number[] = []
		const all = Promise.all(accounts.map((account, i) => setUp(account, [contacts[i]!]).then(() => done++)))
		while (done < 40) {
			const before = done
			await pass()
			perPass.push(done - before)
		}

		await all
		expect(Math.max(...perPass)).toBeLessThanOrEqual(8)
		expect(accounts.map(sessionsOf)).toEqual(accounts.map(() => 1))
	})

	it('starts what waits in the order it came, and a large group does not go first', async () => {
		const [group, chat] = [makeAccount(), makeAccount()]
		const members = strangers(60)
		const contact = strangers(1, 5_000)
		let isGroupDone = false
		const groupSetUp = setUp(group, members).then(() => (isGroupDone = true))
		await pass()
		await setUp(chat, contact)
		expect(isGroupDone).toBe(false)
		expect(sessionsOf(group)).toBeLessThan(20)
		await groupSetUp

		await pass()
		const order: number[] = []
		await Promise.all(Array.from({ length: 30 }, (_, i) => takeHandshakeTurn().then(() => order.push(i))))
		expect(order).toEqual(order.map((_, i) => i))
	})

	it('starts what has the least left to do', async () => {
		await pass()
		const order: number[] = []
		const all = [40, 3, 40, 7, 1, 30].map(left => takeHandshakeTurn(left).then(() => order.push(left)))
		// the first four begin at once, nobody else is there yet
		await Promise.all(all)
		expect(order).toEqual([40, 3, 40, 7, 1, 30])

		await pass()
		order.length = 0
		const free = Array.from({ length: 4 }, () => takeHandshakeTurn())
		await Promise.all([
			...free,
			...[40, 3, 41, 7, 1, 30, 3].map((left, i) => takeHandshakeTurn(left).then(() => order.push(left + i / 10)))
		])
		expect(order).toEqual([1.4, 3.1, 3.6, 7.3, 30.5, 40, 41.2])
	})

	it('finishes the messages it has begun before others, and small groups before big ones', async () => {
		const done: string[] = []
		const accounts = Array.from({ length: 12 }, makeAccount)
		const big = accounts.map((account, i) => setUp(account, strangers(40)).then(() => done.push(`big ${i}`)))
		await pass()
		const begun = () => accounts.filter(account => sessionsOf(account) > 0 && sessionsOf(account) < 40).length
		await setUp(makeAccount(), strangers(8, 5_000)).then(() => done.push('small'))
		expect(done).toEqual(['small'])
		let most = 0
		let isDone = false
		const all = Promise.all(big).then(() => (isDone = true))
		while (!isDone) {
			most = Math.max(most, begun())
			await pass()
		}

		await all
		expect(most).toBeLessThanOrEqual(8)
	})

	it('ends the waiting of one connection only', async () => {
		await pass()
		const [mine, other] = [{}, {}]
		const order: string[] = []
		const take = (name: string, connection: object) => takeHandshakeTurn(9, connection).then(() => order.push(name))
		await Promise.all(Array.from({ length: 4 }, () => takeHandshakeTurn()))
		const all = [take('other', other), take('mine', mine), take('mine', mine)]
		endHandshakeTurns(mine)
		await Promise.resolve()
		await Promise.resolve()
		expect(order).toEqual(['mine', 'mine'])
		await Promise.all(all)
		expect(order).toEqual(['mine', 'mine', 'other'])
	})

	it('counts the first turn of each batch once and shares the remaining turns', async () => {
		await pass()
		const batches = await Promise.all([takeHandshakeTurns(8), takeHandshakeTurns(8)])
		expect(batches).toEqual([3, 1])
		expect(await takeHandshakeTurns(8)).toBe(4)
	})

	it('stops before saving the next batch when its connection ends while waiting', async () => {
		const me = makeAccount()
		const connection = {}
		const remaining: number[] = []
		const users = strangers(9)
		const nextTurn = async (left: number) => {
			remaining.push(left)
			const turn = takeHandshakeTurn(left, connection)
			if (remaining.length === 2) {
				endHandshakeTurns(connection)
				await turn
				throw new Error('Connection Closed')
			}

			await turn
		}

		await pass()
		const setup = parseAndInjectE2ESessions(
			{ tag: 'iq', attrs: {}, content: [{ tag: 'list', attrs: {}, content: users }] },
			me.repository,
			true,
			undefined,
			nextTurn
		)
		await expect(setup).rejects.toThrow('Connection Closed')
		expect(remaining).toEqual([9, 5])
		expect(sessionsOf(me)).toBe(4)
		expect(me.saves).toHaveLength(1)
	})

	it('does not hold up chats that have a session already', async () => {
		const me = makeAccount()
		await setUp(me, strangers(1, 5_000))
		const members = strangers(60)
		let isDone = false
		const groupSetUp = setUp(me, members).then(() => (isDone = true))
		await pass()
		const passes = await passesDuring(() =>
			me.repository.encryptMessage({ jid: `${userOf(5_000)}@lid`, data: Buffer.from('hi') })
		)
		expect(passes).toBe(0)
		expect(isDone).toBe(false)
		await groupSetUp
	})

	it('goes on for others while one store is slow and another one fails', async () => {
		const [slow, broken, healthy] = [makeAccount(), makeAccount(), makeAccount()]
		let finishWrite!: () => void
		const written = new Promise<void>(resolve => (finishWrite = resolve))
		slow.disk.write = () => written
		broken.disk.write = async () => {
			throw new Error('disk full')
		}

		const waiting = Array.from({ length: 10 }, (_, i) => setUp(slow, strangers(1, 2_000 + i)))
		const failing = Array.from({ length: 10 }, (_, i) => setUp(broken, strangers(1, 3_000 + i)))
		const results = Promise.allSettled(failing)
		await setUp(healthy, strangers(10))
		expect(sessionsOf(healthy)).toBe(10)
		expect(sessionsOf(slow)).toBe(0)
		expect((await results).map(({ status }) => status)).toEqual(failing.map(() => 'rejected'))
		finishWrite()
		await Promise.all(waiting)
		expect(sessionsOf(slow)).toBe(10)
	})

	it('stays part of a transaction of the app', async () => {
		const me = makeAccount()
		const members = strangers(12)
		const cancelled = me.keys.transaction(async () => {
			await setUp(me, members)
			throw new Error('changed my mind')
		}, 'app')
		await expect(cancelled).rejects.toThrow('changed my mind')
		expect(sessionsOf(me)).toBe(0)

		await me.keys.transaction(async () => {
			await setUp(me, members)
			expect(sessionsOf(me)).toBe(0)
		}, 'app')
		expect(sessionsOf(me)).toBe(12)
	})

	it('gives turns while an app fakes the timers in its tests', async () => {
		await pass()
		jest.useFakeTimers()
		try {
			await Promise.all(Array.from({ length: 12 }, () => takeHandshakeTurn()))
		} finally {
			jest.useRealTimers()
		}
	})

	it('saves the sessions of a few devices together, each with its identity', async () => {
		const me = makeAccount()
		const members = strangers(40)
		await pass()
		await setUp(me, members)
		expect(sessionsOf(me)).toBe(40)
		// all could be read after any of the saves, if the process ended there
		for (const { session, 'identity-key': identities } of me.saves) {
			expect(Object.keys(session!)).toEqual(Object.keys(identities!))
			expect(Object.keys(session!).length).toBeLessThanOrEqual(4)
		}

		expect(me.saves.length).toBeLessThanOrEqual(12)
	})

	it('writes the identity of a new contact first, and the session first when an identity changed', async () => {
		const me = makeAccount()
		await setUp(me, strangers(1))
		// the same address with other keys
		await setUp(me, strangers(1))
		expect(me.saves.map(save => Object.keys(save))).toEqual([
			['identity-key', 'session'],
			['session', 'identity-key']
		])
	})

	it('goes on with the others when the keys of one device cannot be used', async () => {
		const me = makeAccount()
		const members = strangers(12)
		const refused = members[5]!
		const [other] = strangers(1, 9_000)
		// signed by someone else
		const content = refused.content as BinaryNode[]
		content[1] = (other!.content as BinaryNode[])[1]!
		const withoutKeys = new Set(jidsOf(members))
		await expect(setUp(me, members, withoutKeys)).rejects.toThrow(/signature/i)
		expect(sessionsOf(me)).toBe(11)
		expect([...withoutKeys]).toEqual([refused.attrs.jid])
	})

	it('goes on with the others when the keys of one device are incomplete', async () => {
		const me = makeAccount()
		const members = strangers(12)
		;(members[5]!.content as BinaryNode[]).splice(1, 1)
		const withoutKeys = new Set(jidsOf(members))
		await expect(setUp(me, members, withoutKeys)).rejects.toThrow()
		expect(sessionsOf(me)).toBe(11)
		expect([...withoutKeys]).toEqual([members[5]!.attrs.jid])
	})

	it('keeps what could be saved and stops when a session cannot be saved', async () => {
		const me = makeAccount()
		const members = strangers(40)
		const refused = me.repository.jidToSignalProtocolAddress(members[5]!.attrs.jid!)
		me.disk.write = async data => {
			if (refused in (data.session ?? {})) throw new Error('disk full')
		}

		const withoutKeys = new Set(jidsOf(members))
		await expect(setUp(me, members, withoutKeys)).rejects.toThrow('disk full')
		expect(me.rows.has(`session:${refused}`)).toBe(false)
		expect(me.rows.has(`identity-key:${refused}`)).toBe(false)
		expect(sessionsOf(me)).toBeGreaterThanOrEqual(5)
		expect(sessionsOf(me)).toBeLessThan(9)
		expect(withoutKeys.size).toBe(0)
	})

	it('sets up one session with a device that is there twice', async () => {
		const me = makeAccount()
		const [member] = strangers(1)
		await setUp(me, [member!, member!, member!])
		expect(sessionsOf(me)).toBe(1)
		expect(me.saves).toHaveLength(1)
	})
})
