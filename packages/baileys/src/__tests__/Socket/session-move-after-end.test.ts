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
