import { describe, expect, it, jest } from '@jest/globals'
import { mkdir, mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import P from 'pino'
import { proto } from 'protococktail'
import { makeGroupSenderKeys } from '../../Socket/group-sender-keys'
import type { SignalKeyStore } from '../../Types'
import { getNextPreKeys } from '../../Utils/signal'
import { commitTcTokenWithIndex, readTcTokenIndex } from '../../Utils/tc-token-utils'
import { useMultiFileAuthState } from '../../Utils/use-multi-file-auth-state'
import { openSqliteAuthStore, useSqliteAuthState } from '../../Utils/use-sqlite-auth-state'
import { connect, type Connection, introduce, makeAccount, makeAdvance, settle } from '../TestUtils/reconnect'

/**
 * A bot makes a new socket as soon as the old one reports its close. The old one can still be saving keys then, and the
 * new one must go on from what it saves.
 */
const ALICE = '90000000001@lid'
const BOB = '90000000002@lid'
const GROUP = '120363000000000001@g.us'
const logger = P({ level: 'silent' })
const advance = makeAdvance(jest)

const counterOf = (ciphertext: Uint8Array) => proto.SignalMessage.decode(ciphertext.subarray(1, -8)).counter!
const keyOf = (ciphertext: Uint8Array) => {
	const { ratchetKey, counter } = proto.SignalMessage.decode(ciphertext.subarray(1, -8))
	return `${Buffer.from(ratchetKey!).toString('hex')} ${counter}`
}

const iterationOf = (ciphertext: Uint8Array) => proto.SenderKeyMessage.decode(ciphertext.subarray(1, -64)).iteration!

const send = (from: Connection, text: string) =>
	from.repository.encryptMessage({ jid: BOB, data: Buffer.from(text) }).then(message => ({ ...message, text }))
const read = async (by: Connection, message: { type: 'pkmsg' | 'msg'; ciphertext: Uint8Array }, jid = ALICE) =>
	Buffer.from(await by.repository.decryptMessage({ jid, ...message })).toString()
const sendToGroup = (from: Connection, text: string) =>
	from.repository.encryptGroupMessage({ group: GROUP, meId: ALICE, data: Buffer.from(text) })
const readInGroup = async (by: Connection, msg: Uint8Array) =>
	Buffer.from(await by.repository.decryptGroupMessage({ group: GROUP, authorJid: ALICE, msg })).toString()

/** Alice, whose socket is replaced, and Bob, who stays connected */
const setup = async () => {
	const alice = makeAccount()
	const bob = makeAccount()
	const old = connect(alice.state)
	const peer = connect(bob.state)
	await introduce({ connection: old, jid: ALICE }, { connection: peer, jid: BOB, creds: bob.state.creds })
	return { ...alice, old, peer }
}

describe('a socket that replaces one that is still saving', () => {
	it('encrypts to a chat with the next key', async () => {
		const account = await setup()
		const { old, peer, state, releaseSaves } = account
		const first = await send(old, 'first')
		account.holdSaves()
		const unsent = send(old, 'unsent')
		await settle()
		account.stopHolding()

		const next = connect(state)
		const sending = [send(next, 'one'), send(next, 'two')]
		await settle()
		releaseSaves()

		const messages = [first, ...(await Promise.all(sending)), await send(connect(state), 'after a restart')]
		const counters = [await unsent, ...messages].map(({ ciphertext }) => counterOf(ciphertext))
		expect(new Set(counters).size).toBe(5)
		for (const message of messages) expect(await read(peer, message)).toBe(message.text)
	})

	it('decrypts from a chat with the state after the last message', async () => {
		const account = await setup()
		const { old, peer, state, holdSaves, stopHolding, releaseSaves } = account
		const reply = (text: string) => peer.repository.encryptMessage({ jid: ALICE, data: Buffer.from(text) })
		const [first, second] = [await reply('first'), await reply('second')]
		holdSaves()
		const reading = read(old, first, BOB)
		await settle()
		stopHolding()

		const next = connect(state)
		const id = next.repository.jidToSignalProtocolAddress(BOB)
		// the server sends it again, because the old socket could not answer
		const again = read(next, first, BOB).catch(() => 'read before')
		const readingSecond = read(next, second, BOB)
		await settle()
		releaseSaves()

		expect(await reading).toBe('first')
		expect(await again).toBe('read before')
		expect(await readingSecond).toBe('second')
		expect(await next.keys.get('session', [id])).toEqual(await connect(state).keys.get('session', [id]))
	})

	it('encrypts to a group with the next key', async () => {
		const { old, peer, state, holdSaves, stopHolding, releaseSaves } = await setup()
		const { senderKeyDistributionMessage, ciphertext } = await sendToGroup(old, 'first')
		await peer.repository.processSenderKeyDistributionMessage({
			authorJid: ALICE,
			item: { groupId: GROUP, axolotlSenderKeyDistributionMessage: senderKeyDistributionMessage }
		})
		holdSaves()
		const unsent = sendToGroup(old, 'unsent')
		await settle()
		stopHolding()

		const next = connect(state)
		const sending = [sendToGroup(next, 'one'), sendToGroup(next, 'two')]
		await settle()
		releaseSaves()

		const messages = [ciphertext, ...(await Promise.all(sending)).map(message => message.ciphertext)]
		messages.push((await sendToGroup(connect(state), 'after a restart')).ciphertext)
		const all = [(await unsent).ciphertext, ...messages].map(iterationOf)
		expect(new Set(all).size).toBe(5)
		const texts: string[] = []
		for (const message of messages) texts.push(await readInGroup(peer, message))
		expect(texts).toEqual(['first', 'one', 'two', 'after a restart'])
	})

	it.each(['before', 'after'] as const)(
		'has a new group key when the old one was being replaced, held %s it',
		async when => {
			const { old, peer, state, holdSaves, stopHolding, releaseSaves } = await setup()
			const { senderKeyDistributionMessage } = await sendToGroup(old, 'first')
			await peer.repository.processSenderKeyDistributionMessage({
				authorJid: ALICE,
				item: { groupId: GROUP, axolotlSenderKeyDistributionMessage: senderKeyDistributionMessage }
			})
			await old.keys.set({ 'sender-key-memory': { [GROUP]: { [BOB]: true } } })
			const groupSenderKeys = makeGroupSenderKeys({
				keys: old.keys,
				signalRepository: old.repository,
				logger,
				getOwnJids: () => [ALICE],
				runForGroup: (_, work) => work()
			})
			holdSaves(when)
			const replacing = groupSenderKeys.rotateGroup(GROUP)
			await settle()
			stopHolding()
			const next = connect(state)
			const sending = sendToGroup(next, 'second')
			await settle()
			releaseSaves()
			await replacing

			await expect(readInGroup(peer, (await sending).ciphertext)).rejects.toThrow()
			expect(await next.keys.get('sender-key-memory', [GROUP])).toEqual({})
		}
	)

	it('makes one-time keys with other IDs, and the store has all of them', async () => {
		const { old, state, rows, holdSaves, stopHolding, releaseSaves } = await setup()
		// the app can have read its login data again
		const copy = { ...state.creds }
		const allocate = ({ keys }: Connection, creds: typeof copy) =>
			keys.transaction(() => getNextPreKeys({ creds, keys }, 5), 'me')
		holdSaves()
		const first = allocate(old, state.creds)
		await settle()
		stopHolding()
		const second = allocate(connect(state), copy)
		await settle()
		releaseSaves()

		const made = [await first, await second].flatMap(({ preKeys }) => Object.entries(preKeys))
		expect(new Set(made.map(([id]) => id)).size).toBe(10)
		for (const [id, { public: publicKey }] of made) {
			expect((rows['pre-key']![id] as { public: Uint8Array }).public).toEqual(publicKey)
		}
	})

	it('keeps the tokens of both in the list', async () => {
		const { old, state, holdSaves, stopHolding, releaseSaves } = await setup()
		holdSaves()
		const first = commitTcTokenWithIndex(old.keys, ['1@lid'])
		await settle()
		stopHolding()
		const next = connect(state)
		const second = commitTcTokenWithIndex(next.keys, ['2@lid'])
		await settle()
		releaseSaves()
		await Promise.all([first, second])
		expect([...(await readTcTokenIndex(connect(state).keys))].sort()).toEqual(['1@lid', '2@lid'])
	})

	it.each([
		['app-state-sync-version', { version: 1 }, { version: 2 }],
		['app-state-sync-key', { timestamp: 1 }, { timestamp: 2 }],
		['identity-key', Buffer.from([1]), Buffer.from([2])],
		['device-list', ['0'], ['0', '5']],
		['tctoken', { token: Buffer.from([1]) }, { token: Buffer.from([2]) }],
		['message-secret', { secret: Buffer.from([1]) }, { secret: Buffer.from([2]) }]
	])('reads the saved %s', async (type, before, after) => {
		const { old, state, holdSaves, stopHolding, releaseSaves } = await setup()
		const save = (value: unknown) => old.keys.set({ [type]: { record: value } })
		await save(before)
		holdSaves()
		const saving = save(after)
		await settle()
		stopHolding()
		const next = connect(state)
		const reading = next.keys.get(type as 'device-list', ['record'])
		await settle()
		releaseSaves()
		await saving
		expect((await reading).record).toEqual(after)
	})

	it('finds the saved LID of a phone number, and the other way round', async () => {
		const { old, state, holdSaves, stopHolding, releaseSaves } = await setup()
		const pn = '1555@s.whatsapp.net'
		await old.repository.lidMapping.storeLIDPNMappings([{ pn, lid: '111@lid' }])
		holdSaves()
		const saving = old.repository.lidMapping.storeLIDPNMappings([{ pn, lid: '222@lid' }])
		await settle()
		stopHolding()
		const { lidMapping } = connect(state).repository
		const lid = lidMapping.getLIDForPN(pn)
		await settle()
		releaseSaves()
		await saving
		expect(await lid).toBe('222@lid')
		expect(await lidMapping.getPNForLID('222@lid')).toBe('1555:0@s.whatsapp.net')
		expect(await lidMapping.getPNForLID('111@lid')).toBeNull()
	})
})

/** numbers between 0 and 1 that are the same in every run */
const makeRandom = (seed: number) => () => {
	seed = (seed + 0x6d2b79f5) | 0
	let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
	t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
	return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32
}

/** A store in memory. Every call takes a random time, and a share of the saves fails */
const makeSlowStore = (random: () => number, failures: number): SignalKeyStore => {
	const { keys } = makeAccount()
	const wait = () => settle(Math.floor(random() * 6))
	return {
		get: async (type, ids) => {
			await wait()
			const found = await keys.get(type, ids)
			await wait()
			return found
		},
		set: async data => {
			await wait()
			if (random() < failures) throw new Error('disk full')
			await keys.set(data)
			await wait()
		}
	}
}

describe('sockets that are replaced at any moment', () => {
	type Message = { text: string; type: 'pkmsg' | 'msg'; ciphertext: Uint8Array }

	/** @param open - gives the keys the app has after a reconnect */
	const run = async (random: () => number, open: () => Promise<SignalKeyStore>) => {
		const { creds } = makeAccount().state
		const bob = makeAccount()
		const peer = connect(bob.state)
		const reconnect = async () => connect({ creds, keys: await open() })
		let current = await reconnect()
		for (let isReady = false; !isReady; ) {
			isReady = await introduce(
				{ connection: current, jid: ALICE },
				{ connection: peer, jid: BOB, creds: bob.state.creds }
			).then(
				() => true,
				() => false
			)
		}

		const sent: Message[] = []
		const usedKeys: string[] = []
		const incoming: Message[] = []
		const received: string[] = []
		const running: Promise<unknown>[] = []
		const receive = (socket: Connection, message: Message) =>
			read(socket, message, BOB).then(
				text => received.push(text),
				() => {}
			)
		const encrypt = async (socket: Connection, text: string) => {
			const message = await send(socket, text)
			usedKeys.push(keyOf(message.ciphertext))
			// nothing leaves once the socket is closed
			if (socket === current) sent.push(message)
		}

		for (let i = 0; i < 40; i++) {
			if (random() < 0.5) {
				running.push(encrypt(current, `out ${i}`).catch(() => {}))
			} else {
				const data = Buffer.from(`in ${i}`)
				const message = { text: `in ${i}`, ...(await peer.repository.encryptMessage({ jid: ALICE, data })) }
				incoming.push(message)
				running.push(receive(current, message))
			}

			await settle(Math.floor(random() * 5))
			if (random() < 0.1) {
				current = await reconnect()
				// the server sends again what the old one did not answer
				for (const message of incoming) running.push(receive(current, message))
			}
		}

		await Promise.all(running)
		current = await reconnect()
		for (const message of incoming) {
			for (let i = 0; i < 20 && !received.includes(message.text); i++) await receive(current, message)
		}

		expect(new Set(usedKeys).size).toBe(usedKeys.length)
		expect([...received].sort()).toEqual(incoming.map(({ text }) => text).sort())
		for (const message of sent) expect(await read(peer, message)).toBe(message.text)
		return sent.length
	}

	it.each([
		['with a slow store', 0],
		['when some saves fail', 0.2]
	])(
		'use no message key twice, and read every message once, %s',
		async (_, failures) => {
			let sent = 0
			for (let seed = 1; seed <= 25; seed++) {
				const random = makeRandom(seed)
				const keys = makeSlowStore(random, failures)
				sent += await run(random, async () => keys)
			}

			expect(sent).toBeGreaterThan(50)
		},
		60_000
	)

	it.each([
		['a folder', async (dir: string) => (await useMultiFileAuthState(dir)).state.keys],
		['SQLite', async (dir: string) => (await useSqliteAuthState({ dbPath: join(dir, 'keys.db') })).state.keys],
		[
			'SQLite with many accounts',
			async (dir: string) => {
				const store = await openSqliteAuthStore({ dbPath: join(dir, 'accounts.db') })
				return (await store.account('alice')).state.keys
			}
		]
	])(
		'do so when the app opens %s again every time',
		async (_, open) => {
			const dir = await mkdtemp(join(tmpdir(), 'baileys-reconnect-'))
			try {
				let sent = 0
				for (let seed = 1; seed <= 4; seed++) {
					await mkdir(join(dir, `${seed}`))
					sent += await run(makeRandom(seed), () => open(join(dir, `${seed}`)))
				}

				expect(sent).toBeGreaterThan(5)
			} finally {
				await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
			}
		},
		60_000
	)

	it('use no message key twice, and read no message twice, when saves hang and old sockets are never ended', async () => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] })
		let [sent, late, stuck] = [0, 0, 0]
		try {
			for (let seed = 1; seed <= 40; seed++) {
				const random = makeRandom(seed)
				const bob = makeAccount()
				const { state } = makeAccount()
				const { set } = state.keys
				const [peer, first] = [connect(bob.state), connect(state)]
				await introduce({ connection: first, jid: ALICE }, { connection: peer, jid: BOB, creds: bob.state.creds })
				let hangs = true
				state.keys.set = async data => {
					const copy = Object.fromEntries(Object.entries(data).map(([type, bucket]) => [type, { ...bucket }]))
					if (hangs && random() < 0.1) {
						late++
						await new Promise(resolve => setTimeout(resolve, random() * 9_000))
					}

					await set(copy)
				}

				let current = first
				const messages: Message[] = []
				const received: string[] = []
				const running: Promise<unknown>[] = []
				const encrypt = async (socket: Connection, text: string) => {
					const message = await send(socket, text)
					messages.push(message)
				}

				const incoming: Message[] = []
				const receive = (socket: Connection, message: Message) =>
					read(socket, message, BOB).then(
						text => received.push(text),
						() => {}
					)
				for (let i = 0; i < 25; i++) {
					const socket = current
					const chance = random()
					if (chance < 0.45) {
						running.push(encrypt(socket, `out ${i}`).catch(() => {}))
					} else if (chance < 0.55) {
						stuck++
						const id = socket.repository.jidToSignalProtocolAddress(BOB)
						socket.keys
							.transactWith({ records: [{ type: 'session', id }] }, async () => {
								await socket.keys.get('session', [id])
								await new Promise(() => {})
							})
							.catch(() => {})
					} else {
						const data = Buffer.from(`in ${i}`)
						const message = { text: `in ${i}`, ...(await peer.repository.encryptMessage({ jid: ALICE, data })) }
						incoming.push(message)
						running.push(receive(socket, message))
					}

					await advance(Math.floor(random() * 6_000))
					if (random() < 0.2) {
						if (random() < 0.5) void socket.leave(0)
						current = connect(state)
						for (const message of incoming) running.push(receive(current, message))
					}
				}

				// the last one gets going in any case
				current = connect(state)
				let isDone = false
				const last = encrypt(current, 'last').then(() => (isDone = true))
				last.catch(() => {})
				for (let i = 0; i < 40 && !isDone; i++) await advance(10_000)
				expect(isDone).toBe(true)
				await advance(120_000)
				hangs = false
				await encrypt(connect(state), 'after a restart')

				expect(new Set(messages.map(({ ciphertext }) => keyOf(ciphertext))).size).toBe(messages.length)
				expect(new Set(received).size).toBe(received.length)
				for (const message of messages) expect(await read(peer, message)).toBe(message.text)
				sent += messages.length
			}
		} finally {
			jest.useRealTimers()
		}

		expect(Math.min(sent, late, stuck)).toBeGreaterThan(20)
	}, 60_000)
})
