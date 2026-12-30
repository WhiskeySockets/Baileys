/** Stores with `lidLayout` move a session to the LID when it is looked up, but not once the socket has ended. */
import { jest } from '@jest/globals'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { SignalKeyStore, SignalKeyStoreWithRecordTransaction } from '../../Types'
import type { InboundDecryption } from '../../Utils/inbound-decryption'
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
const { baileysSide, openInMemory } = await import('../TestUtils/signal-side')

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
 * the socket has ended. With `isMoved`, one session is under the LID already.
 */
const hold = async (work: (sock: ReturnType<typeof makeWASocket>) => unknown, heldRead?: number, isMoved = false) => {
	const { creds, records, store } = openInMemory(true)
	await store.set({
		session: isMoved ? { '9222_1.0': session } : { '222.0': session, '333.0': session },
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

describe('a lookup that waits for the store until the socket has ended', () => {
	it.each([
		['of a changed identity', receive(identityChange), 1],
		['of a request to send a message again', receive(retryRequest), 1],
		[
			'before a send',
			(sock: ReturnType<typeof makeWASocket>) =>
				sock.assertSessions([PN, '333@s.whatsapp.net']).then(
					() => 'done',
					(error: Error) => error.message
				),
			2
		],
		[
			'of a message to send',
			(sock: ReturnType<typeof makeWASocket>) =>
				sock.relayMessage(PN, { conversation: 'x' }, { messageId: 'S1' }).then(
					() => 'done',
					(error: Error) => error.message
				),
			1
		]
	])('moves no session (%s)', async (_, work, moves) => {
		const { usedBefore, rowsBefore } = await hold(work)
		expect(rowsBefore).toContain('9222_1.0')
		// the reads up to the last move
		const saves = usedBefore.flatMap((use, i) => (use === 'save session' ? [i] : []))
		const count = usedBefore.slice(0, saves[moves - 1]).filter(use => use.startsWith('read')).length
		expect(count).toBeGreaterThan(moves)
		for (let i = 0; i < count; i++) {
			const held = await hold(work, i)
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

it('a send does not use a session that was found after the socket had ended', async () => {
	const work = (sock: ReturnType<typeof makeWASocket>) =>
		sock.relayMessage(PN, { conversation: 'x' }, { messageId: 'S2' }).then(
			() => 'done',
			(error: Error) => error.message
		)
	const { usedBefore } = await hold(work, undefined, true)
	expect(usedBefore).toContain('save session')
	const { usedAfter, result } = await hold(work, usedBefore.indexOf('read session'), true)
	expect(usedAfter.filter(use => use.startsWith('save'))).toEqual([])
	expect(await result).toBe('Connection Closed')
})

it.each([
	['a session to move', '222.0'],
	['a session under the LID', '9222_1.0']
])('a send that gets the devices after the socket has ended leaves %s as it is', async (_, id) => {
	const { creds, records, store } = openInMemory(true)
	await store.set({ session: { [id]: session }, 'lid-mapping': { '222': '9222', '9222_reverse': '222' } })
	const before = Buffer.from(records.session![id] as Uint8Array)
	const onDevices = jest.fn(async () => {
		await sock.end(undefined)
	})
	const sock = makeWASocket({
		auth: { creds, keys: store },
		logger: silent,
		markOnlineOnConnect: false,
		userDevicesCache: {
			get: async <T>(key: string) => {
				if (!key.startsWith('222')) return [] as T
				await onDevices()
				return [{ user: '222', device: 0, server: 's.whatsapp.net' }] as T
			},
			set: async () => {},
			del: async () => {},
			flushAll: async () => {}
		}
	})
	await expect(sock.relayMessage(PN, { conversation: 'x' }, { messageId: 'S3' })).rejects.toThrow('Connection Closed')
	expect(onDevices).toHaveBeenCalled()
	expect(Object.keys(records.session!)).toEqual([id])
	expect(Buffer.from(records.session![id] as Uint8Array).equals(before)).toBe(true)
})

it.each([
	['a session to move', '222.0'],
	['a session under the LID', '9222_1.0']
])('a message sent again after the socket has ended leaves %s as it is', async (_, id) => {
	const { creds, records, store } = openInMemory(true)
	await store.set({ session: { [id]: session }, 'lid-mapping': { '222': '9222', '9222_reverse': '222' } })
	const before = Buffer.from(records.session![id] as Uint8Array)
	const onPatch = jest.fn(async () => {
		await sock.end(undefined)
	})
	const sock = makeWASocket({
		auth: { creds, keys: store },
		logger: silent,
		markOnlineOnConnect: false,
		patchMessageBeforeSending: async message => {
			await onPatch()
			return message
		}
	})
	await expect(
		sock.relayMessage(PN, { conversation: 'x' }, { messageId: 'S4', participant: { jid: PN, count: 1 } })
	).rejects.toThrow('Connection Closed')
	expect(onPatch).toHaveBeenCalled()
	expect(Object.keys(records.session!)).toEqual([id])
	expect(Buffer.from(records.session![id] as Uint8Array).equals(before)).toBe(true)
})

it('moves the session of a new pair once', async () => {
	const { creds, records, store } = openInMemory(true)
	await store.set({ session: { '222.0': session } })
	const sock = makeWASocket({ auth: { creds, keys: store }, logger: silent, markOnlineOnConnect: false })
	const migrate = jest.spyOn(sock.signalRepository, 'migrateSession')
	try {
		await sock.learnLIDMappings([{ pn: PN, lid: '9222@lid' }])
		expect(Object.keys(records.session!)).toEqual(['9222_1.0'])
		expect(migrate).toHaveBeenCalledTimes(1)
	} finally {
		await sock.end(undefined)
	}
})

it('a group key that was never sent does not count as unsaved', async () => {
	const { creds, store } = openInMemory(true)
	const group = '120363000000001@g.us'
	const sock = makeWASocket({
		auth: { creds, keys: store },
		logger: silent,
		markOnlineOnConnect: false,
		userDevicesCache: {
			get: <T>() => [{ user: '9222', device: 2, server: 'lid' }] as T,
			set: async () => {},
			del: async () => {},
			flushAll: async () => {}
		},
		cachedGroupMetadata: async () => ({
			id: group,
			owner: undefined,
			subject: 'Test',
			participants: [{ id: '9222@lid', admin: null }]
		}),
		patchMessageBeforeSending: message => {
			if (message.senderKeyDistributionMessage) throw new Error('not patched')
			return message
		}
	})
	sock.signalRepository.validateSession = async () => ({ exists: true })
	try {
		await expect(sock.relayMessage(group, { conversation: 'x' }, { messageId: 'G1' })).rejects.toThrow('not patched')
		expect(store.lidLayout!.hasUnsavedGroupChanges!()).toBe(false)
	} finally {
		await sock.end(undefined)
	}
})

it('a move does not wait for a transaction that asks for the device list', async () => {
	const { creds, records, store } = openInMemory(true)
	await store.set({ session: { '222.0': session }, 'lid-mapping': { '222': '9222', '9222_reverse': '222' } })
	const sock = makeWASocket({ auth: { creds, keys: store }, logger: silent, markOnlineOnConnect: false })
	const keys = sock.authState.keys as SignalKeyStoreWithRecordTransaction
	store.lidLayout!.sessions.set('222', new Set(['0']))
	try {
		await keys.transactWith({ records: [{ type: 'identity-key', id: '222.0' }] }, async () => {
			// another account found the LID, so this account moves its session as soon as it can
			store.lidLayout!.onLid!('222', '9222')
			await new Promise(resolve => setTimeout(resolve, 20))
			await keys.transactWith({ records: [{ type: 'device-list', id: '222' }] }, async () => {})
		})
		await new Promise(resolve => setTimeout(resolve, 20))
		expect(Object.keys(records.session!)).toEqual(['9222_1.0'])
	} finally {
		await sock.end(undefined)
	}
})

it('a move ends with its socket while another account changes the LID', async () => {
	const { creds, records, store } = openInMemory(true)
	await store.set({ session: { '222.0': session } })
	let isLeft = false
	const keys: SignalKeyStore = {
		...store,
		get: async (type, ids) => {
			// the check of the pair under the locks of the sessions
			if (type === 'lid-mapping' && ids.length === 1 && ids[0] === '222') {
				isLeft = true
				await store.set({ 'lid-mapping': { '222': '8222', '8222_reverse': '222', '9222_reverse': null } })
			}

			return store.get(type, ids)
		}
	}
	const { repository } = baileysSide(creds, keys)
	const inbound: InboundDecryption = { isLeftToNextSocket: () => isLeft }
	const migrate: (pn: string, lid: string, inbound: InboundDecryption) => Promise<unknown> = repository.migrateSession
	await expect(migrate(PN, '9222@lid', inbound)).rejects.toThrow('The socket was destroyed')
	expect(inbound.isStopped).toBe(true)
	expect(records['lid-mapping']).toEqual({ '222': '8222', '8222_reverse': '222' })
	expect(Object.keys(records.session!)).toEqual(['222.0'])
})
