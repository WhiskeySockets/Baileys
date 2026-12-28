import { Boom } from '@hapi/boom'
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals'
import { DisconnectReason } from '../../Types'
import { getKeysUser } from '../../Utils/key-owner'
import { closeMessage, leaveMessage, readText, takeMessage } from '../../Utils/open-messages'
import type { BinaryNode } from '../../WABinary'
import {
	beginMessage,
	connect,
	type Connection,
	introduce,
	makeAccount,
	makeAdvance,
	settle
} from '../TestUtils/reconnect'

const advance = makeAdvance(jest)
const ALICE = '9990001@lid'
const BOB = '9990002@lid'
const GROUP = '9990003@g.us'
const USED = 'Key used already or never filled'

type Encrypted = Awaited<ReturnType<Connection['repository']['encryptMessage']>>

/** Bob, and what Alice sends to him */
const setup = async () => {
	const alice = { connection: connect(makeAccount().state), jid: ALICE }
	const bob = makeAccount()
	const old = connect(bob.state)
	await introduce(alice, { connection: old, jid: BOB, creds: bob.state.creds })
	const encrypt = (text: string) => alice.connection.repository.encryptMessage({ jid: BOB, data: Buffer.from(text) })
	const read = ({ repository }: Connection, node: BinaryNode, message: Encrypted) =>
		readText(node, message.ciphertext, () => repository.decryptMessage({ jid: ALICE, ...message })).then(
			text => Buffer.from(text).toString(),
			(error: Error) => error.message
		)

	const { repository: sender } = alice.connection
	await old.repository.processSenderKeyDistributionMessage({
		authorJid: ALICE,
		item: {
			groupId: GROUP,
			axolotlSenderKeyDistributionMessage: await sender.getSenderKeyDistributionMessage({ group: GROUP, meId: ALICE })
		}
	})
	/** the same in a group */
	const group: { encrypt: typeof encrypt; read: typeof read } = {
		encrypt: async text => {
			const data = Buffer.from(text)
			const { ciphertext } = await sender.encryptGroupMessage({ group: GROUP, meId: ALICE, data })
			return { type: 'msg', ciphertext }
		},
		read: ({ repository }, node, { ciphertext: msg }) =>
			readText(node, msg, () => repository.decryptGroupMessage({ group: GROUP, authorJid: ALICE, msg })).then(
				text => Buffer.from(text).toString(),
				(error: Error) => error.message
			)
	}
	return { ...bob, old, encrypt, read, group }
}

describe('a message that a socket has read, but not given to the app when it is closed', () => {
	it('is given to the app by the next one, whenever its key is saved', async () => {
		const { state, old, encrypt, read, holdSaves, stopHolding, releaseSaves } = await setup()
		const message = await encrypt('one')
		const first = beginMessage(old.keys, 'ONE')
		holdSaves()
		const reading = read(old, first, message)
		await settle()
		stopHolding()
		leaveMessage(first)
		await old.leave(0)

		const next = connect(state)
		const again = beginMessage(next.keys, 'ONE')
		const readingAgain = read(next, again, message)
		await settle()
		releaseSaves()
		expect(await reading).toBe('one')
		expect(takeMessage(first)).toBe(false)
		closeMessage(first)
		expect(await readingAgain).toBe('one')
		expect(takeMessage(again)).toBe(true)
		closeMessage(again)

		// only once
		const third = beginMessage(next.keys, 'ONE')
		expect(await read(next, third, message)).toBe(USED)
		expect(await read(next, beginMessage(next.keys, 'TWO'), await encrypt('two'))).toBe('two')
	})

	it('is given to the app by the next one, also when that got it before the old one could read it', async () => {
		const { state, old, encrypt, read } = await setup()
		const message = await encrypt('one')
		const first = beginMessage(old.keys, 'ONE')
		const next = connect(state)
		const again = beginMessage(next.keys, 'ONE')
		const readingAgain = read(next, again, message)
		await settle()
		expect(await read(old, first, message)).toBe('one')
		leaveMessage(first)
		expect(await readingAgain).toBe('one')
		expect([takeMessage(first), takeMessage(again)]).toEqual([false, true])
	})

	it('is given to the app by a third one, or by the second one if that can still do it', async () => {
		for (const isSecond of [true, false]) {
			const { state, old, encrypt, read } = await setup()
			const message = await encrypt('one')
			const begin = (socket: Connection) => {
				const node = beginMessage(socket.keys, 'ONE')
				return { node, text: read(socket, node, message) }
			}

			const [first, second] = [begin(old), begin(connect(state))]
			await settle()
			leaveMessage(first.node)
			expect(await first.text).toBe('one')
			closeMessage(first.node)
			expect(await second.text).toBe('one')
			const third = begin(connect(state))
			await settle()
			if (isSecond) expect(takeMessage(second.node)).toBe(true)
			closeMessage(second.node)
			await third.text
			expect(takeMessage(third.node)).toBe(!isSecond)
		}
	})

	it('is left to the third one if the second one still waited for its turn', async () => {
		const { state, old, encrypt, read, holdSaves, releaseSaves } = await setup()
		const message = await encrypt('one')
		holdSaves()
		const slow = beginMessage(old.keys, 'TWO')
		void read(old, slow, await encrypt('two')).then(() => closeMessage(slow))
		await settle()
		const second = connect(state)
		const node = beginMessage(second.keys, 'ONE')
		const reading = read(second, node, message)
		const third = connect(state)
		const again = beginMessage(third.keys, 'ONE')
		const readingAgain = read(third, again, message)
		await settle()
		releaseSaves()
		expect(await reading).toBe('Connection Closed')
		expect(await readingAgain).toBe('one')
		expect([takeMessage(node), takeMessage(again)]).toEqual([false, true])
	})

	it('is given to the app by the next one, also if the old one had its login back for a while', async () => {
		const { state, old, encrypt, read, holdSaves, releaseSaves } = await setup()
		const message = await encrypt('one')
		holdSaves()
		const first = beginMessage(old.keys, 'ONE')
		const reading = read(old, first, message)
		await settle()
		leaveMessage(first)
		const second = connect(state)
		await second.leave(0)
		old.takeOver()
		await settle()
		const third = connect(state)
		const again = beginMessage(third.keys, 'ONE')
		const readingAgain = read(third, again, message)
		await settle()
		releaseSaves()
		await reading
		expect(takeMessage(first)).toBe(false)
		expect(await readingAgain).toBe('one')
		expect(takeMessage(again)).toBe(true)
	})

	it('is not given to it again by the next one, if the old one could still do it', async () => {
		const { state, old, encrypt, read } = await setup()
		const message = await encrypt('one')
		const first = beginMessage(old.keys, 'ONE')
		const next = connect(state)
		const again = beginMessage(next.keys, 'ONE')
		const readingAgain = read(next, again, message)
		await read(old, first, message)
		expect(takeMessage(first)).toBe(true)
		closeMessage(first)
		await readingAgain
		expect(takeMessage(again)).toBe(false)
	})

	it('is read by the next one when its key could not be saved', async () => {
		const { state, keys, old, encrypt, read } = await setup()
		const message = await encrypt('one')
		const { set } = keys
		let fail!: () => void
		keys.set = () => new Promise((_, reject) => (fail = () => reject(new Error('no connection'))))
		const first = beginMessage(old.keys, 'ONE')
		const reading = read(old, first, message)
		await settle()
		keys.set = set
		leaveMessage(first)
		await old.leave(0)
		const next = connect(state)
		const again = beginMessage(next.keys, 'ONE')
		const readingAgain = read(next, again, message)
		await settle()
		fail()
		await reading
		closeMessage(first)
		expect(await readingAgain).toBe('one')
		expect([takeMessage(first), takeMessage(again)]).toEqual([false, true])
	})

	it('goes to the app once if the same socket goes on, whoever is first', async () => {
		for (const isOldFirst of [true, false]) {
			const { old, encrypt, read } = await setup()
			const message = await encrypt('one')
			const first = beginMessage(old.keys, 'ONE')
			expect(await read(old, first, message)).toBe('one')
			leaveMessage(first)
			// the server sends it again on the next connection
			const again = beginMessage(old.keys, 'ONE')
			if (isOldFirst) {
				expect(takeMessage(first)).toBe(true)
				expect(await read(old, again, message)).toBe(USED)
			} else {
				expect(await read(old, again, message)).toBe('one')
				expect([takeMessage(again), takeMessage(first)]).toEqual([true, false])
			}
		}
	})

	it('can go to the app from the old one if that has its login back, and nothing waits for it again', async () => {
		const { state, old, encrypt, read } = await setup()
		const message = await encrypt('one')
		const first = beginMessage(old.keys, 'ONE')
		await read(old, first, message)
		connect(state)
		closeMessage(first)
		old.takeOver()
		expect(takeMessage(first)).toBe(true)
		const next = connect(state)
		expect(await read(next, beginMessage(next.keys, 'TWO'), await encrypt('two'))).toBe('two')
	})

	it('can still be reported if it could not be read', async () => {
		const { old, encrypt, read } = await setup()
		const message = await encrypt('one')
		await read(old, beginMessage(old.keys, 'TWO'), message)
		const node = beginMessage(old.keys, 'ONE')
		expect(await read(old, node, message)).toBe(USED)
		closeMessage(node)
		expect(takeMessage(node)).toBe(true)
	})

	it('is not mistaken for another one', async () => {
		const { state, old, encrypt, read } = await setup()
		const message = await encrypt('one')
		const first = beginMessage(old.keys, 'ONE')
		await read(old, first, message)
		leaveMessage(first)
		await old.leave(0)
		closeMessage(first)

		const next = connect(state)
		// the same content with another ID, or the same ID with another content
		expect(await read(next, beginMessage(next.keys, 'TWO'), message)).toBe(USED)
		const broken = { ...message, ciphertext: message.ciphertext.map((byte, i) => (i > 40 ? 0 : byte)) }
		expect(await read(next, beginMessage(next.keys, 'ONE'), broken)).not.toBe('one')
		expect(await read(next, beginMessage(next.keys, 'ONE'), message)).toBe('one')
	})

	it('is left alone by a socket that can not use its keys any more', async () => {
		const { old, encrypt, read } = await setup()
		const message = await encrypt('one')
		const first = beginMessage(old.keys, 'ONE')
		await read(old, first, message)
		leaveMessage(first)
		const refuse = async () => {
			throw new Boom('Connection Closed', { statusCode: DisconnectReason.connectionClosed })
		}

		const again = beginMessage(old.keys, 'ONE')
		await expect(readText(again, message.ciphertext, refuse)).rejects.toThrow('Connection Closed')
	})
})

describe('the text of such a message', () => {
	beforeEach(() => {
		jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] })
	})
	afterEach(() => {
		jest.useRealTimers()
	})

	it('is there if the store does not tell that its key is saved', async () => {
		const { state, old, encrypt, read, holdSaves, stopHolding } = await setup()
		const message = await encrypt('one')
		holdSaves('after')
		void read(old, beginMessage(old.keys, 'ONE'), message)
		await settle()
		stopHolding()
		const next = connect(state)
		const reading = read(next, beginMessage(next.keys, 'ONE'), message)
		await advance(10_000)
		expect(await reading).toBe('one')
	})

	describe.each(['a contact', 'a group'])('from %s', from => {
		it.each([true, false])(
			'is there if the store reports an error after it has saved its key (the next one waits for it: %s)',
			async isWaiting => {
				const { state, keys, old, group, ...direct } = await setup()
				const { encrypt, read } = from === 'a group' ? group : direct
				const message = await encrypt('one')
				const begin = (socket: Connection) => {
					const node = beginMessage(socket.keys, 'ONE')
					return { node, text: read(socket, node, message) }
				}

				const { set } = keys
				let fail!: () => void
				keys.set = async data => {
					keys.set = set
					await set(data)
					await new Promise<void>(resolve => (fail = resolve))
					throw new Error('connection lost')
				}

				const first = begin(old)
				await settle()
				if (!isWaiting) fail()
				if (!isWaiting) expect(await first.text).toBe('connection lost')
				const next = connect(state)
				const again = begin(next)
				await settle()
				if (isWaiting) fail()
				expect(await first.text).toBe('connection lost')
				leaveMessage(first.node)
				closeMessage(first.node)
				expect(await again.text).toBe('one')
				expect([takeMessage(first.node), takeMessage(again.node)]).toEqual([false, true])
			}
		)
	})

	it.each([
		['the next socket', 59, 'one'],
		['the next socket', 61, USED],
		['the same one', 59, 'one']
	] as const)(
		'is there for %s if errors came back for a save that was done, %i minutes later: %s',
		async (reader, minutes, expected) => {
			const { state, keys, old, encrypt, read } = await setup()
			const message = await encrypt('one')
			const { set } = keys
			keys.set = async data => {
				keys.set = set
				await set(data)
				throw new Error('connection lost')
			}

			const first = beginMessage(old.keys, 'ONE')
			expect(await read(old, first, message)).toBe('connection lost')
			// it still owns the login, so the app gets a placeholder from it
			closeMessage(first)
			expect(takeMessage(first)).toBe(true)
			if (reader === 'the next socket') await old.leave(0)
			jest.advanceTimersByTime(minutes * 60_000)

			const socket = reader === 'the next socket' ? connect(state) : old
			const again = beginMessage(socket.keys, 'ONE')
			expect(await read(socket, again, message)).toBe(expected)
			expect(takeMessage(again)).toBe(true)
			closeMessage(again)
			// only once
			expect(await read(socket, beginMessage(socket.keys, 'ONE'), message)).toBe(USED)
		}
	)

	it('is not kept for longer when the save of its key never ends', async () => {
		const { state, holdSaves, stopHolding, old, encrypt, read } = await setup()
		const message = await encrypt('one')
		holdSaves()
		const first = beginMessage(old.keys, 'ONE')
		void read(old, first, message)
		await settle()
		stopHolding()
		const { unread } = getKeysUser(old.keys)!.login
		leaveMessage(first)
		void old.leave(0)
		connect(state)
		jest.advanceTimersByTime(59 * 60_000)
		expect(unread.size).toBe(1)
		jest.advanceTimersByTime(2 * 60_000)
		expect(unread.size).toBe(0)
	})

	it('is kept for an hour', async () => {
		for (const [minutes, expected] of [
			[59, 'one'],
			[61, USED]
		] as const) {
			const { state, old, encrypt, read } = await setup()
			const message = await encrypt('one')
			const first = beginMessage(old.keys, 'ONE')
			await read(old, first, message)
			leaveMessage(first)
			await old.leave(0)
			closeMessage(first)
			jest.advanceTimersByTime(minutes * 60_000)
			const next = connect(state)
			expect(await read(next, beginMessage(next.keys, 'ONE'), message)).toBe(expected)
		}
	})
})
