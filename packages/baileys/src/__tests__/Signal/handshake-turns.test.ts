import { jest } from '@jest/globals'
import { performance as clock } from 'node:perf_hooks'
import P from 'pino'
import { makeLibSignalRepository } from '../../Signal/libsignal'
import type { SignalDataSet, SignalKeyStore } from '../../Types'
import { addTransactionCapability, initAuthCreds } from '../../Utils/auth-utils'
import { Curve } from '../../Utils/crypto'
import { encodeBigEndian } from '../../Utils/generics'
import { endHandshakeTurns, type Handshakes, takeHandshakeTurn, takeKeysTurn } from '../../Utils/handshake-turns'
import { parseAndInjectE2ESessions, xmppPreKey, xmppSignedPreKey } from '../../Utils/signal'
import type { BinaryNode } from '../../WABinary'

const logger = P({ level: 'silent' })
const pass = () => new Promise<void>(resolve => setImmediate(resolve))
/** a slow machine must not use up the time of a pass, or let a request count as waiting for too long */
const stopClock = () => jest.spyOn(clock, 'now').mockReturnValue(clock.now())
const userOf = (i: number) => String(100000000000 + i)

const makeAccount = (jid = `${userOf(1)}@lid`) => {
	const rows = new Map<string, unknown>()
	/** what every write waits for */
	const disk = { write: async () => {} }
	const store = {
		get: async (type: string, ids: string[]) =>
			Object.fromEntries(ids.filter(id => rows.has(`${type}:${id}`)).map(id => [id, rows.get(`${type}:${id}`)])),
		set: async (data: SignalDataSet) => {
			await disk.write()
			for (const [type, entries] of Object.entries(data)) {
				for (const [id, value] of Object.entries(entries)) {
					if (value === null) rows.delete(`${type}:${id}`)
					else rows.set(`${type}:${id}`, value)
				}
			}
		}
	} as unknown as SignalKeyStore
	const creds = initAuthCreds()
	const keys = addTransactionCapability(store, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 0 })
	return { jid, creds, keys, rows, disk, repository: makeLibSignalRepository({ creds, keys }, logger) }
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
const setUp = (account: Account, users: BinaryNode[]) =>
	parseAndInjectE2ESessions(
		{ tag: 'iq', attrs: {}, content: [{ tag: 'list', attrs: {}, content: users }] },
		account.repository,
		true
	)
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
	afterEach(() => {
		jest.restoreAllMocks()
	})

	it('lets the event loop go on while the sessions of a large group are set up', async () => {
		const me = makeAccount()
		const members = strangers(80)
		// a pass has 2 ms, and 80 handshakes take a fast machine 25
		expect(await passesDuring(() => setUp(me, members))).toBeGreaterThanOrEqual(5)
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
		stopClock()
		const connection = {}
		const take = (left: number) => takeHandshakeTurn(left, { connection })
		const order: number[] = []
		const all = [40, 3, 40, 7, 1, 30].map(left => take(left).then(() => order.push(left)))
		// the first four begin at once, nobody else is there yet
		await Promise.all(all)
		expect(order).toEqual([40, 3, 40, 7, 1, 30])

		await pass()
		order.length = 0
		const free = Array.from({ length: 4 }, () => takeHandshakeTurn())
		await Promise.all([
			...free,
			...[40, 3, 41, 7, 1, 30, 3].map((left, i) => take(left).then(() => order.push(left + i / 10)))
		])
		// the fourth turn is for the one that came first
		expect(order).toEqual([1.4, 3.1, 3.6, 40, 7.3, 30.5, 41.2])
		// they never finish, and the next test must not count them
		endHandshakeTurns(connection)
	})

	it.each([8, 64, 200])('goes on with a large group while %i smaller ones keep coming', async count => {
		await pass()
		let isBusy = true
		const sendAll = async (count: number) => {
			const handshakes: Handshakes = {}
			await takeKeysTurn(count, handshakes)
			for (let left = count; left; left--) await takeHandshakeTurn(left, handshakes)
		}

		const others = Array.from({ length: count }, async () => {
			while (isBusy) await sendAll(10)
		})
		const done: number[] = []
		const large = [100, 90].map(count => sendAll(count).then(() => done.push(count)))
		for (let i = 0; i < 2_000 && done.length < 2; i++) await pass()
		const doneMeanwhile = [...done]
		isBusy = false
		await Promise.all([...others, ...large])
		// the first one that came, not the smaller one
		expect(doneMeanwhile).toEqual([100, 90])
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

	it('lets a message go on in the same pass, and something smaller before it', async () => {
		await pass()
		const order: string[] = []
		const takeAll = async (name: string, count: number) => {
			const handshakes: Handshakes = {}
			for (let left = count; left; left--) {
				await takeHandshakeTurn(left, handshakes)
				order.push(name)
			}
		}

		// these use up what may start without waiting
		await Promise.all(Array.from({ length: 4 }, () => takeHandshakeTurn()))
		const all = Promise.all([takeAll('a', 5), takeAll('b', 5)])
		await pass()
		await all
		expect(order.join('')).toBe('aaaaabbbbb')

		await pass()
		order.length = 0
		const big = (async () => {
			const handshakes: Handshakes = {}
			for (let left = 6; left; left--) {
				await takeHandshakeTurn(left, handshakes)
				order.push('big')
				if (left === 5) void takeHandshakeTurn(1).then(() => order.push('small'))
			}
		})()
		await big
		expect(order.join(' ')).toBe('big big small big big big big')
	})

	it('lets the event loop go on when the time of a pass is over', async () => {
		await pass()
		const handshakes: Handshakes = {}
		await takeHandshakeTurn(3, handshakes)
		const start = performance.now()
		while (performance.now() - start < 10);
		let hasTurn = false
		const turn = takeHandshakeTurn(2, handshakes).then(() => (hasTurn = true))
		for (let i = 0; i < 50; i++) await Promise.resolve()
		expect(hasTurn).toBe(false)
		await turn
	})

	it('ends the waiting of one connection only', async () => {
		await pass()
		const [mine, other] = [{}, {}]
		const order: string[] = []
		const take = (name: string, connection: object) => takeHandshakeTurn(9, { connection }).then(() => order.push(name))
		await Promise.all(Array.from({ length: 4 }, () => takeHandshakeTurn()))
		const all = [take('other', other), take('mine', mine), take('mine', mine)]
		endHandshakeTurns(mine)
		await Promise.resolve()
		await Promise.resolve()
		expect(order).toEqual(['mine', 'mine'])
		await Promise.all(all)
		expect(order).toEqual(['mine', 'mine', 'other'])
	})

	it('asks for keys shortly before the turn of a message, and at once for a small one', async () => {
		await pass()
		stopClock()
		const connection = {}
		const asked: number[] = []
		const messages = Array.from({ length: 10 }, () => ({ connection }) as Handshakes)
		const all = messages.map((message, i) => takeKeysTurn(400, message).then(() => asked.push(i)))
		for (let i = 0; i < 5; i++) await pass()
		// 1,200 handshakes are ahead of the fourth one
		expect(asked).toEqual([0, 1, 2])
		await takeKeysTurn(2, {})
		expect(asked).toEqual([0, 1, 2])

		// the first one is nearly done
		await takeHandshakeTurn(1, messages[0])
		for (let i = 0; i < 5; i++) await pass()
		expect(asked).toEqual([0, 1, 2, 3])
		endHandshakeTurns(connection)
		await Promise.all(all)
	})

	it('does not ask for more keys than it can use soon while small messages keep coming', async () => {
		await pass()
		stopClock()
		const connection = {}
		let isBusy = true
		const others = Array.from({ length: 8 }, async () => {
			while (isBusy) await takeHandshakeTurn()
		})
		let asked = 0
		const all = Array.from({ length: 40 }, () => takeKeysTurn(400, { connection }).then(() => asked++))
		for (let i = 0; i < 60; i++) await pass()
		const askedMeanwhile = asked
		isBusy = false
		endHandshakeTurns(connection)
		await Promise.all([...others, ...all])
		// 1,200 handshakes are ahead of the fourth one
		expect(askedMeanwhile).toBe(3)
	})

	it('asks for the keys of others while the server does not answer', async () => {
		await pass()
		const connection = {}
		const started = performance.now()
		await Promise.all(Array.from({ length: 7 }, () => takeKeysTurn(400, { connection })))
		const waited = performance.now() - started
		endHandshakeTurns(connection)
		// two times for the others, and never for the server
		expect(waited).toBeGreaterThan(190)
		expect(waited).toBeLessThan(2_000)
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
			// Bun changes the clock itself
			if (process.versions.bun) return
			// the faked clock stands still, and nobody answers
			const connection = {}
			await Promise.all(Array.from({ length: 4 }, () => takeKeysTurn(400, { connection })))
			endHandshakeTurns(connection)
		} finally {
			jest.useRealTimers()
		}
	})
})
