/** A message brings the LID of its sender, and the socket ends while the pair and the sessions move in the database. */
import { jest } from '@jest/globals'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { SignalDataSet, SignalKeyStore, SignalKeyStoreWithTransaction } from '../../Types'
import type { BinaryNode } from '../../WABinary'

/** Connects to nothing. */
class FakeSocketClient extends AbstractSocketClient {
	isOpen = true
	isClosed = false
	isClosing = false
	isConnecting = false
	connect() {}
	close() {
		this.isOpen = false
		this.isClosed = true
	}
	send(_data: Uint8Array | string, cb?: (err?: Error) => void) {
		cb?.()
		return true
	}
}

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const { default: makeWASocket } = await import('../../Socket')
const { encodeWAMessage } = await import('../../Utils/generics')
const { DATABASES, silent } = await import('../TestUtils/auth-database')
const { baileysSide, openInMemory, pair } = await import('../TestUtils/signal-side')

const BOB = '111:5@s.whatsapp.net'
const ALICE = '222@s.whatsapp.net'
const ALICE_LID = '9222@lid'

/** What the store is asked for. A test can keep the answer to a read, or a save, waiting. */
type Hook = (use: string) => Promise<void> | void

const withHook = (keys: SignalKeyStore, hook: Hook): SignalKeyStore => ({
	...keys,
	get: async (type, ids) => {
		const found = await keys.get(type, ids)
		await hook(`read ${type}`)
		return found
	},
	set: async (data: SignalDataSet) => {
		for (const type of Object.keys(data)) await hook(`save ${type}`)
		await keys.set(data)
	},
	claim: onReplaced => withHook(keys.claim!(onReplaced), hook)
})

const prepare = async (makeDatabase: (typeof DATABASES)[number][1]) => {
	const database = await makeDatabase()
	const store = await database.openStore()
	const { state, saveCreds, close } = await store.account('bob')
	pair(state.creds, BOB, '9111:5@lid')
	await saveCreds()
	const bob = baileysSide(state.creds, state.keys)
	const alice = openInMemory(false, ALICE, ALICE_LID)
	await bob.decrypt(ALICE, await alice.encrypt(BOB, 'first', await bob.bundle()))
	await saveCreds()

	const node = async (id: string, text: string): Promise<BinaryNode> => {
		const { type, ciphertext } = await alice.repository.encryptMessage({
			jid: BOB,
			data: encodeWAMessage({ conversation: text })
		})
		return {
			tag: 'message',
			attrs: { id, type: 'text', t: '1700000000', from: ALICE, sender_lid: ALICE_LID },
			content: [{ tag: 'enc', attrs: { type, v: '2' }, content: ciphertext }]
		}
	}

	const open = (hook: Hook = () => {}) => {
		const visible: string[] = []
		const problems: string[] = []
		const logger = silent.child({})
		logger.child = () => logger as never
		logger.warn = logger.error = ((_: unknown, text: string) => void problems.push(text)) as never
		const sock = makeWASocket({
			auth: { creds: state.creds, keys: withHook(state.keys, hook) },
			logger,
			markOnlineOnConnect: false,
			getMessage: async () => undefined
		})
		sock.ev.on('messages.upsert', ({ messages }) => {
			for (const { message } of messages) if (message?.conversation) visible.push(message.conversation)
		})
		return {
			sock,
			visible,
			problems,
			receive: async (message: BinaryNode) => {
				await sock.ws.listeners('CB:message')[0]!(message)
				sock.ev.flush()
			}
		}
	}

	const rows = async () => {
		const sessions = await database.query<{ their_id: string; session: Uint8Array }>(
			'SELECT their_id, session FROM whatsmeow_sessions ORDER BY their_id'
		)
		return {
			pairs: (await database.query('SELECT lid, pn FROM whatsmeow_lid_map WHERE pn = $1', ['222'])).length,
			sessions: sessions.map(({ their_id, session }) => [their_id, Buffer.from(session).toString('base64')])
		}
	}

	return {
		node,
		open,
		rows,
		drop: async () => {
			await close()
			await store.close()
			await database.drop()
		}
	}
}

type Test = Awaited<ReturnType<typeof prepare>>

/** Ends the socket while the use number `at` of the store waits, and lets it go on after `meanwhile`. */
const endDuring = async (
	test: Test,
	message: BinaryNode,
	at: number,
	meanwhile: () => Promise<void> = async () => {}
) => {
	let uses = 0
	let reach!: () => void
	let resume!: () => void
	const reached = new Promise<void>(resolve => (reach = resolve))
	const resumed = new Promise<void>(resolve => (resume = resolve))
	const old = test.open(async () => {
		if (uses++ !== at) return
		reach()
		await resumed
	})
	const work = old.receive(message)
	await reached
	await old.sock.end(undefined)
	await meanwhile()
	resume()
	await work
	expect(old.visible).toEqual([])
}

describe.each(DATABASES)('%s', (_, makeDatabase) => {
	/** what a message uses the store for, until its sender has moved */
	const usesOfMove = async () => {
		const test = await prepare(makeDatabase)
		const uses: string[] = []
		const live = test.open(use => void uses.push(use))
		await live.receive(await test.node('A', 'text'))
		expect(live.visible).toEqual(['text'])
		await live.sock.end(undefined)
		await test.drop()
		const end = uses.indexOf('save session')
		expect(uses.indexOf('save lid-mapping')).toBeGreaterThan(0)
		expect(end).toBeGreaterThan(uses.indexOf('save lid-mapping'))
		return uses.slice(0, end + 1)
	}

	it('saves nothing after a read that outlasts the socket, and the next socket reads the message', async () => {
		const uses = await usesOfMove()
		const pairSaved = uses.indexOf('save lid-mapping')
		for (const [at, use] of uses.entries()) {
			if (use.startsWith('save')) continue
			const test = await prepare(makeDatabase)
			try {
				const message = await test.node('A', 'text')
				const before = await test.rows()
				expect(before.pairs).toBe(0)
				await endDuring(test, message, at)
				const after = await test.rows()
				expect([at, use, after]).toEqual([at, use, { ...before, pairs: at > pairSaved ? 1 : 0 }])

				const next = test.open()
				await next.receive(message)
				await next.receive(await test.node('B', 'second'))
				expect([at, use, next.visible]).toEqual([at, use, ['text', 'second']])
				expect((await test.rows()).sessions.map(([id]) => id)).toEqual(['9222_1:0'])
				await next.sock.end(undefined)
			} finally {
				await test.drop()
			}
		}
		// one run for each read, which can take longer on a busy machine
	}, 30_000)

	it('stops without an error while it waits for another save of pairs', async () => {
		const test = await prepare(makeDatabase)
		const old = test.open()
		const keys = old.sock.authState.keys as SignalKeyStoreWithTransaction
		const { transaction } = keys
		let release!: () => void
		const locked = transaction(() => new Promise<void>(resolve => (release = resolve)), 'lid-mapping')
		const waits = new Promise<void>(resolve => {
			keys.transaction = (work, key) => {
				if (key === 'lid-mapping') resolve()
				return transaction(work, key)
			}
		})
		try {
			const work = old.receive(await test.node('A', 'text'))
			await waits
			await old.sock.end(undefined)
			release()
			await Promise.all([locked, work])
			expect(old.problems).toEqual([])
			expect((await test.rows()).pairs).toBe(0)
		} finally {
			release()
			await test.drop()
		}
	})

	it('refuses a save of the old socket once the next one has the account', async () => {
		const uses = await usesOfMove()
		for (const [at, use] of uses.entries()) {
			if (!use.startsWith('save')) continue
			const test = await prepare(makeDatabase)
			try {
				const message = await test.node('A', 'text')
				let next: ReturnType<Test['open']> | undefined
				let saved: Awaited<ReturnType<Test['rows']>> | undefined
				await endDuring(test, message, at, async () => {
					next = test.open()
					await next.receive(message)
					saved = await test.rows()
				})
				expect([use, await test.rows()]).toEqual([use, saved])
				await next!.receive(await test.node('B', 'second'))
				expect([use, next!.visible]).toEqual([use, ['text', 'second']])
				await next!.sock.end(undefined)
			} finally {
				await test.drop()
			}
		}
	})
})
