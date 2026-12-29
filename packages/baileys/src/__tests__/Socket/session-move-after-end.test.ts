/** Stores with `lidLayout` move a session to the LID when it is looked up, but not once the socket has ended. */
import { jest } from '@jest/globals'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { SignalKeyStore } from '../../Types'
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
const { sessionFromGo } = await import('../../Utils/auth-store/records')
const { fixtureRows, silent } = await import('../TestUtils/auth-database')
const { openInMemory } = await import('../TestUtils/signal-side')

const PN = '222@s.whatsapp.net'
const session = sessionFromGo(fixtureRows('whatsmeow_sessions')[0]!.session)

const identityChange: BinaryNode = {
	tag: 'notification',
	attrs: { id: 'N1', type: 'encrypt', from: PN, t: '1700000000' },
	content: [{ tag: 'identity', attrs: {} }]
}
const retryRequest: BinaryNode = {
	tag: 'receipt',
	attrs: { id: 'M1', type: 'retry', from: PN, t: '1700000000' },
	content: [{ tag: 'retry', attrs: { count: '1', id: 'M1', t: '1700000000', v: '1' } }]
}

/** Handles `node` with a session under the phone number. The app runs `work` in the middle of it. */
const handle = async (node: BinaryNode, work: (sock: ReturnType<typeof makeWASocket>) => Promise<void> | void) => {
	const { creds, records, store } = openInMemory(true)
	await store.set({ session: { '222.0': session }, 'lid-mapping': { '222': '9222', '9222_reverse': '222' } })
	let used: string[] = []
	const keys: SignalKeyStore = {
		...store,
		get: async (type, ids) => {
			used.push(`read ${type}`)
			return store.get(type, ids)
		},
		set: async data => {
			used.push(...Object.keys(data).map(type => `save ${type}`))
			await store.set(data)
		}
	}
	const onWork = jest.fn(async () => {
		await work(sock)
		used = []
	})
	const sock = makeWASocket({
		auth: { creds, keys },
		logger: silent,
		markOnlineOnConnect: false,
		getMessage: async () => {
			await onWork()
			return { conversation: 'hello' }
		},
		userDevicesCache: { get: () => undefined, set: async () => {}, del: onWork, flushAll: async () => {} }
	})
	sock.ws.emit(`CB:${node.tag}`, node)
	await new Promise(resolve => setTimeout(resolve, 300))
	const usedAfter = used.filter(use => use.endsWith(' session'))
	await sock.end(undefined)
	expect(onWork).toHaveBeenCalled()
	return { usedAfter, rows: Object.keys(records.session!) }
}

describe.each([
	['a changed identity', identityChange],
	['a request to send a message again', retryRequest]
])('%s', (_, node) => {
	it('reads and moves no session once the socket has ended', async () => {
		expect(await handle(node, sock => sock.end(undefined))).toEqual({ usedAfter: [], rows: ['222.0'] })
	})

	it('moves the session while the socket is connected', async () => {
		const { usedAfter, rows } = await handle(node, () => {})
		expect(usedAfter).toContain('save session')
		expect(rows).toEqual(['9222_1.0'])
	})
})

/**
 * Starts `work` with sessions under two phone numbers that have a LID. The read of number `heldRead` answers only after
 * the socket has ended.
 */
const hold = async (
	work: (sock: ReturnType<typeof makeWASocket>) => unknown,
	heldRead?: number,
	readsLidsTogether = true
) => {
	const { creds, records, store } = openInMemory(true)
	await store.set({
		session: { '222.0': session, '333.0': session },
		'lid-mapping': { '222': '9222', '9222_reverse': '222', '333': '9333', '9333_reverse': '333' }
	})
	const used: string[] = []
	let isStarted = false
	let reads = 0
	let release!: () => void
	const released = new Promise<void>(resolve => (release = resolve))
	const keys: SignalKeyStore = {
		...store,
		get: async (type, ids) => {
			const found = await store.get(type, ids)
			if (!isStarted) return found
			if (!readsLidsTogether && type === 'lid-mapping' && ids.length > 1) throw new Error('too many at once')
			used.push(`read ${type}`)
			if (reads++ === heldRead) await released
			return found
		},
		set: async data => {
			if (isStarted) used.push(...Object.keys(data).map(type => `save ${type}`))
			await store.set(data)
		}
	}
	const sock = makeWASocket({
		auth: { creds, keys },
		logger: silent,
		markOnlineOnConnect: false,
		getMessage: async () => ({ conversation: 'hello' }),
		userDevicesCache: {
			// a message goes to one device
			get: <T>(key: string) =>
				(key.startsWith('222') ? [{ user: '222', device: 0, server: 's.whatsapp.net' }] : []) as T,
			set: async () => {},
			del: async () => {},
			flushAll: async () => {}
		}
	})
	await new Promise(resolve => setTimeout(resolve, 5))
	isStarted = true
	const result = work(sock)
	await new Promise(resolve => setTimeout(resolve, 50))
	const usedBefore = used.splice(0)
	const rowsBefore = Object.keys(records.session!)
	await sock.end(undefined)
	release()
	await new Promise(resolve => setTimeout(resolve, 50))
	return { usedBefore, usedAfter: used, rowsBefore, rowsAfter: Object.keys(records.session!), result }
}

const receive = (node: BinaryNode) => (sock: ReturnType<typeof makeWASocket>) =>
	void sock.ws.emit(`CB:${node.tag}`, node)

const checkTwo = (sock: ReturnType<typeof makeWASocket>) =>
	sock.assertSessions([PN, '333@s.whatsapp.net']).then(
		() => 'done',
		(error: Error) => error.message
	)

const relay = (sock: ReturnType<typeof makeWASocket>) =>
	sock.relayMessage(PN, { conversation: 'x' }, { messageId: 'S1' }).then(
		() => 'done',
		(error: Error) => error.message
	)

describe('a lookup that waits for the store until the socket has ended', () => {
	it.each<[string, (sock: ReturnType<typeof makeWASocket>) => unknown, number, boolean?]>([
		['of a changed identity', receive(identityChange), 1],
		['of a request to send a message again', receive(retryRequest), 1],
		['before a send', checkTwo, 2],
		['before a send, one by one', checkTwo, 2, false],
		['of a message to send', relay, 1]
	])('moves no session (%s)', async (_, work, moves, readsLidsTogether = true) => {
		const { usedBefore, rowsBefore } = await hold(work, undefined, readsLidsTogether)
		expect(rowsBefore).toContain('9222_1.0')
		// the reads up to the last move
		const saves = usedBefore.flatMap((use, i) => (use === 'save session' ? [i] : []))
		const count = usedBefore.slice(0, saves[moves - 1]).filter(use => use.startsWith('read')).length
		expect(count).toBeGreaterThan(moves)
		for (let i = 0; i < count; i++) {
			const held = await hold(work, i, readsLidsTogether)
			expect([i, held.usedAfter.filter(use => use.startsWith('save'))]).toEqual([i, []])
			expect([i, held.rowsAfter]).toEqual([i, held.rowsBefore])
			if (held.result) expect(await held.result).toBe('Connection Closed')
		}
	})
})

it('a session can be checked, and moves, before the socket has connected', async () => {
	const { creds, records, store } = openInMemory(true)
	await store.set({ session: { '222.0': session }, 'lid-mapping': { '222': '9222', '9222_reverse': '222' } })
	const sock = makeWASocket({ auth: { creds, keys: store }, logger: silent, markOnlineOnConnect: false })
	Object.assign(sock.ws, { isOpen: false })
	expect(await sock.assertSessions([PN])).toBe(false)
	expect(Object.keys(records.session!)).toEqual(['9222_1.0'])
	await sock.end(undefined)
})
