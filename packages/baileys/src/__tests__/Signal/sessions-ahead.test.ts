import P from 'pino'
import { makeLibSignalRepository, sessionSetupOf } from '../../Signal/libsignal'
import type { SignalDataSet, SignalKeyStore } from '../../Types'
import { addTransactionCapability, initAuthCreds } from '../../Utils/auth-utils'
import { Curve } from '../../Utils/crypto'
import { encodeBigEndian } from '../../Utils/generics'
import { takeHandshakeTurn } from '../../Utils/handshake-turns'
import { parseAndInjectE2ESessions, xmppPreKey, xmppSignedPreKey } from '../../Utils/signal'
import type { BinaryNode } from '../../WABinary'

const logger = P({ level: 'silent' })
const pass = () => new Promise<void>(resolve => setImmediate(resolve))
const jidOf = (i: number) => `${100000000000 + i}@lid`

/** An account in a store that a database could be behind, or in a simple one */
const makeAccount = (isDatabase = true) => {
	const rows = new Map<string, unknown>()
	const saved: string[] = []
	const read: string[] = []
	/** what every read and every write waits for */
	const disk: { read: () => Promise<void>; write: (data: SignalDataSet) => Promise<void> } = { read: pass, write: pass }
	const store = {
		...(isDatabase ? { lidLayout: { sessions: new Map(), senderKeys: new Set() } } : {}),
		get: async (type: string, ids: string[]) => {
			read.push(...ids.map(id => `${type}:${id}`))
			await disk.read()
			return Object.fromEntries(ids.filter(id => rows.has(`${type}:${id}`)).map(id => [id, rows.get(`${type}:${id}`)]))
		},
		set: async (data: SignalDataSet) => {
			await disk.write(data)
			for (const [type, entries] of Object.entries(data)) {
				for (const [id, value] of Object.entries(entries)) {
					saved.push(`${type}:${id}`)
					rows.set(`${type}:${id}`, value)
				}
			}
		}
	} as unknown as SignalKeyStore
	const creds = initAuthCreds()
	const keys = addTransactionCapability(store, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 0 })
	const repository = makeLibSignalRepository({ creds, keys }, logger)
	const baseKey = async (jid: string) => Buffer.from((await repository.getSessionInfo(jid))!.baseKey).toString('hex')
	const count = (list: Iterable<string>) => [...list].filter(key => key.startsWith('session:')).length
	return {
		rows,
		disk,
		repository,
		baseKey,
		sessions: () => count(rows.keys()),
		saves: () => count(saved),
		reads: () => count(read),
		addressOf: (jid: string) => repository.jidToSignalProtocolAddress(jid)
	}
}

type Account = ReturnType<typeof makeAccount>

const strangers = (count: number): BinaryNode[] =>
	Array.from({ length: count }, (_, i) => {
		const creds = initAuthCreds()
		return {
			tag: 'user',
			attrs: { jid: jidOf(i) },
			content: [
				{ tag: 'registration', attrs: {}, content: encodeBigEndian(creds.registrationId) },
				{ tag: 'identity', attrs: {}, content: creds.signedIdentityKey.public },
				xmppPreKey(Curve.generateKeyPair(), 1),
				xmppSignedPreKey(creds.signedPreKey)
			]
		}
	})
const jidsOf = (users: BinaryNode[]) => users.map(({ attrs }) => attrs.jid!)

type Options = {
	onlyIfMissing?: boolean
	withoutKeys?: Set<string>
	nextTurn?: (left: number) => Promise<void>
	checkConnection?: () => void
}
const setUp = (
	{ repository }: Account,
	users: BinaryNode[],
	{ onlyIfMissing = true, withoutKeys, nextTurn, checkConnection }: Options = {}
) =>
	parseAndInjectE2ESessions(
		{ tag: 'iq', attrs: {}, content: [{ tag: 'list', attrs: {}, content: users }] },
		repository,
		onlyIfMissing,
		withoutKeys,
		nextTurn,
		checkConnection
	)

describe('setting up sessions in a database', () => {
	it('waits for a turn before each one, with the number that is left', async () => {
		const me = makeAccount()
		const remaining: number[] = []
		await setUp(me, strangers(60), {
			nextTurn: async left => {
				remaining.push(left)
				await takeHandshakeTurn(left)
			}
		})
		expect(remaining).toEqual(Array.from({ length: 60 }, (_, i) => 60 - i))
		expect(me.sessions()).toBe(60)
	})

	it('reads the next devices while it waits, and calculates nothing before its turn', async () => {
		const me = makeAccount()
		let start!: () => void
		const mayStart = new Promise<void>(resolve => (start = resolve))
		const all = setUp(me, strangers(60), { nextTurn: () => mayStart })
		for (let i = 0; i < 20; i++) await pass()
		expect(me.reads()).toBe(50)
		expect(me.saves()).toBe(0)
		start()
		await all
		expect(me.sessions()).toBe(60)
		expect(me.reads()).toBe(60)
	})

	it('shares the turns of a pass with other connections', async () => {
		const accounts = [makeAccount(), makeAccount(), makeAccount()]
		const perPass: number[] = []
		let isDone = false
		for (const { disk } of accounts) disk.write = async () => {}

		const all = Promise.all(accounts.map(account => setUp(account, strangers(40)))).then(() => (isDone = true))
		let before = 0
		while (!isDone) {
			await pass()
			const now = accounts.reduce((sum, account) => sum + account.saves(), 0)
			perPass.push(now - before)
			before = now
		}

		await all
		expect(before).toBe(120)
		// a pass of this test can see the end of one and the start of the next
		expect(Math.max(...perPass)).toBeLessThanOrEqual(8)
	})

	it('does not wait for a save before it goes on with the next device', async () => {
		const me = makeAccount()
		let finish!: () => void
		const written = new Promise<void>(resolve => (finish = resolve))
		const remaining: number[] = []
		me.disk.write = () => written
		const all = setUp(me, strangers(20), { nextTurn: async left => void remaining.push(left) })
		for (let i = 0; i < 40; i++) await pass()
		expect(remaining.at(-1)).toBe(1)
		expect(me.sessions()).toBe(0)
		let isDone = false
		void all.then(() => (isDone = true))
		await pass()
		// the message is encrypted only after this
		expect(isDone).toBe(false)
		finish()
		await all
		expect(me.sessions()).toBe(20)
	})

	it('keeps sessions that work without a turn, and replaces them when asked to', async () => {
		const me = makeAccount()
		const users = strangers(6)
		await setUp(me, users.slice(0, 4))
		const first = await me.baseKey(jidOf(0))
		const remaining: number[] = []
		const nextTurn = async (left: number) => void remaining.push(left)
		const withoutKeys = new Set(jidsOf(users))
		await setUp(me, users, { nextTurn, withoutKeys })
		expect(remaining).toHaveLength(2)
		expect(remaining.at(-1)).toBe(1)
		expect(withoutKeys.size).toBe(0)
		expect(await me.baseKey(jidOf(0))).toBe(first)

		remaining.length = 0
		await setUp(me, users, { nextTurn, onlyIfMissing: false })
		expect(remaining).toEqual([6, 5, 4, 3, 2, 1])
		expect(await me.baseKey(jidOf(0))).not.toBe(first)
	})

	it('goes on with the others when the keys of one device cannot be used', async () => {
		const me = makeAccount()
		const users = strangers(12)
		const [other] = strangers(1)
		// signed by someone else
		;(users[5]!.content as BinaryNode[])[1] = (other!.content as BinaryNode[])[1]!
		// incomplete
		;(users[7]!.content as BinaryNode[]).splice(1, 1)
		const withoutKeys = new Set(jidsOf(users))
		await expect(setUp(me, users, { withoutKeys })).rejects.toThrow()
		expect(me.sessions()).toBe(10)
		expect([...withoutKeys]).toEqual([jidOf(5), jidOf(7)])
	})

	it('starts nothing new after a session could not be saved', async () => {
		const me = makeAccount()
		const users = strangers(120)
		const refused = me.addressOf(jidOf(5))
		me.disk.write = async data => {
			await pass()
			if (refused in (data.session ?? {})) throw new Error('disk full')
		}

		let turns = 0
		const nextTurn = async (left: number) => {
			await takeHandshakeTurn(left)
			turns++
		}

		const withoutKeys = new Set(jidsOf(users))
		await expect(setUp(me, users, { withoutKeys, nextTurn })).rejects.toThrow('disk full')
		const [saves, reads] = [me.saves(), me.reads()]
		expect(me.rows.has(`session:${refused}`)).toBe(false)
		expect(me.rows.has(`identity-key:${refused}`)).toBe(false)
		expect(turns).toBeLessThan(30)
		expect(reads).toBeLessThan(90)
		expect(withoutKeys.size).toBe(0)
		for (let i = 0; i < 40; i++) await pass()
		expect([me.saves(), me.reads()]).toEqual([saves, reads])
	})

	it('starts nothing new after the connection has ended, and waits for what is being saved', async () => {
		const me = makeAccount()
		const users = strangers(120)
		const closed = new Error('Connection Closed')
		let isClosed = false
		const checkConnection = () => {
			if (isClosed) throw closed
		}

		let turns = 0
		const nextTurn = async (left: number) => {
			checkConnection()
			await takeHandshakeTurn(left)
			checkConnection()
			if (++turns === 10) isClosed = true
		}

		const withoutKeys = new Set(jidsOf(users))
		await expect(setUp(me, users, { withoutKeys, nextTurn, checkConnection })).rejects.toBe(closed)
		// the store didn't fail
		expect(withoutKeys.size).toBe(110)
		expect(me.sessions()).toBe(10)
		const reads = me.reads()
		expect(reads).toBeLessThanOrEqual(60)
		for (let i = 0; i < 40; i++) await pass()
		expect([me.saves(), me.reads()]).toEqual([10, reads])
	})

	it('reads nothing for a connection that ends while all devices are being saved', async () => {
		const me = makeAccount()
		let isClosed = false
		let finish!: () => void
		const written = new Promise<void>(resolve => (finish = resolve))
		me.disk.write = () => written
		const all = setUp(me, strangers(80), {
			nextTurn: async () => {},
			checkConnection: () => {
				if (isClosed) throw new Error('Connection Closed')
			}
		})
		const result = expect(all).rejects.toThrow('Connection Closed')
		for (let i = 0; i < 80; i++) await pass()
		expect(me.reads()).toBe(50)
		isClosed = true
		finish()
		await result
		expect([me.reads(), me.sessions()]).toEqual([50, 50])
	})

	it('sets up one session with a device that is there twice', async () => {
		const me = makeAccount()
		const [user] = strangers(1)
		await setUp(me, [user!, user!, user!])
		expect(me.saves()).toBe(1)
	})

	it('is not used for other stores, or when the app sets up sessions itself', async () => {
		const other = makeAccount(false)
		expect(sessionSetupOf(other.repository)).toBeUndefined()
		const { repository } = makeAccount()
		expect(sessionSetupOf(repository)).toBeDefined()
		expect(sessionSetupOf({ injectE2ESession: async opts => repository.injectE2ESession(opts) })).toBeUndefined()

		// one after the other, each once the one before is saved
		const remaining: number[] = []
		/** the sessions that began in each pass of the event loop */
		const perPass = [0]
		let isDone = false
		other.disk.read = other.disk.write = async () => {}

		const count = async () => {
			while (!isDone) {
				await pass()
				perPass.push(0)
			}
		}

		await pass()
		// before the first session, so that it sees each pass begin
		const counted = count()
		await setUp(other, strangers(9), {
			nextTurn: async left => {
				remaining.push(left)
				expect(other.reads()).toBe(other.saves())
				await takeHandshakeTurn(left)
				perPass[perPass.length - 1]!++
			}
		}).finally(() => (isDone = true))
		await counted
		expect(remaining).toEqual([9, 8, 7, 6, 5, 4, 3, 2, 1])
		expect(other.sessions()).toBe(9)
		expect(perPass.reduce((sum, count) => sum + count)).toBe(9)
		expect(Math.max(...perPass)).toBeLessThanOrEqual(4)
	})
})
