import { jest } from '@jest/globals'
import P from 'pino'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { CacheStore } from '../../Types'
import type { BinaryNode } from '../../WABinary'

class FakeSocketClient extends AbstractSocketClient {
	open = true
	get isOpen() {
		return this.open
	}
	get isClosed() {
		return !this.open
	}
	get isClosing() {
		return false
	}
	get isConnecting() {
		return false
	}
	connect() {
		this.open = true
	}
	async close() {
		this.open = false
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

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { encodeWAMessage } = await import('../../Utils/generics')
const { makeSession } = await import('../TestUtils/session')

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

const offlineMessage = (id: string): BinaryNode => ({
	tag: 'message',
	attrs: { id, from: '9990002@lid', type: 'text', t: '1700000000', offline: '1' },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: Buffer.from(id) }]
})

const offlineCall = (id: string): BinaryNode => ({
	tag: 'call',
	attrs: { id, from: '9990003@lid', t: '1700000000', offline: '1' },
	content: [{ tag: 'offer', attrs: { 'call-id': id, 'call-creator': '9990003@lid' } }]
})

/** A socket whose offline queue is busy with a message until `finish()` is called */
const setup = async ({
	reusable = false,
	callOfferCache
}: { reusable?: boolean; callOfferCache?: CacheStore } = {}) => {
	const { state, clear } = await makeSession()
	state.creds.me = { id: '15550000001:1@s.whatsapp.net', lid: '9990001:1@lid', name: 'Test' }
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		auth: state,
		logger: P({ level: 'silent' }),
		markOnlineOnConnect: false,
		fireInitQueries: false,
		...(callOfferCache ? { callOfferCache } : {}),
		...(reusable ? { autoConnect: false, reconnect: false } : {})
	})
	if (reusable) sock.connect().catch(() => {})
	const ws = sock.ws as unknown as FakeSocketClient
	let finish!: () => void
	const finished = new Promise<void>(resolve => (finish = resolve))
	sock.signalRepository.decryptMessage = async () => {
		await finished
		return encodeWAMessage({ conversation: 'hi' }) as Uint8Array
	}

	const seen: string[] = []
	sock.ev.on('call', calls => seen.push(...calls.map(({ id }) => id)))
	sock.ev.on('connection.update', ({ connection }) => {
		if (connection === 'close') seen.push('close')
	})
	await sleep(20)
	ws.emit('CB:message', offlineMessage('BUSY'))
	return {
		sock,
		ws,
		seen,
		finish,
		cut: async () => {
			ws.open = false
			ws.emit('close')
			await sleep(50)
		},
		teardown: async () => {
			finish()
			await sock.end(undefined)
			await clear()
		}
	}
}

describe('an offline call that is still queued when the connection ends', () => {
	it.each([
		['the socket ends', false],
		['the same socket connects again', true]
	])('is emitted once when the handler has acked it and %s', async (_name, reusable) => {
		const { sock, ws, seen, finish, cut, teardown } = await setup({ reusable })
		try {
			sock.setCallStanzaHandler(() => ({ ack: 'handled' }))
			ws.emit('CB:call', offlineCall('CALL-1'))
			ws.emit('CB:call', offlineCall('CALL-2'))
			await sleep(20)
			expect(seen).toEqual([])

			await cut()
			expect(seen).toEqual(['CALL-1', 'CALL-2', 'close'])

			finish()
			if (reusable) {
				sock.connect().catch(() => {})
				await sleep(20)
				ws.emit('CB:message', offlineMessage('NEXT'))
			}

			await sleep(50)
			expect(seen).toEqual(['CALL-1', 'CALL-2', 'close'])
		} finally {
			await teardown()
		}
	})

	it.each<[string, (() => { ack: 'baileys' }) | undefined]>([
		['there is no handler', undefined],
		['the handler leaves the ack to Baileys', () => ({ ack: 'baileys' })]
	])('is left to the server when %s', async (_name, handler) => {
		const { sock, ws, seen, cut, teardown } = await setup()
		try {
			sock.setCallStanzaHandler(handler)
			ws.emit('CB:call', offlineCall('CALL'))
			await sleep(20)
			await cut()
			expect(seen).toEqual(['close'])
		} finally {
			await teardown()
		}
	})

	it('does not keep the connection from ending when the call cache hangs', async () => {
		const hang = () => new Promise<never>(() => {})
		const { sock, ws, seen, cut, teardown } = await setup({
			callOfferCache: { get: hang, set: hang, del: hang, flushAll: hang }
		})
		try {
			sock.setCallStanzaHandler(() => ({ ack: 'handled' }))
			ws.emit('CB:call', offlineCall('CALL'))
			await sleep(20)
			await cut()
			expect(seen).toEqual([])
			await sleep(1100)
			expect(seen).toEqual(['close'])
		} finally {
			await teardown()
		}
	})
})
