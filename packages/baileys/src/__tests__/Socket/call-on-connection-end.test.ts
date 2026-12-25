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

const call = (id: string, tag = 'offer', attrs = {}): BinaryNode => ({
	tag: 'call',
	attrs: { id, from: '9990003@lid', t: '1700000000', ...attrs },
	content: [{ tag, attrs: { 'call-id': id, 'call-creator': '9990003@lid', caller_pn: '9990004@s.whatsapp.net' } }]
})

const offlineCall = (id: string) => call(id, 'offer', { offline: '1' })

type CacheMethod = (id: string) => Promise<void> | undefined
const makeCache = (methods: { get?: CacheMethod; set?: CacheMethod; del?: CacheMethod }) =>
	({
		get: async (id: string) => methods.get?.(id),
		set: async (id: string) => methods.set?.(id),
		del: async (id: string) => methods.del?.(id),
		flushAll: async () => {}
	}) as CacheStore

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

	it('is emitted when its handler answers only while the connection ends', async () => {
		const { sock, ws, seen, cut, teardown } = await setup()
		try {
			sock.setCallStanzaHandler(async () => {
				await sleep(100)
				return { ack: 'handled' }
			})
			ws.emit('CB:call', offlineCall('CALL'))
			await cut()
			await sleep(100)
			expect(seen).toEqual(['CALL', 'close'])
		} finally {
			await teardown()
		}
	})

	it.each([
		['answers late', 100, ['offer', 'terminate', 'close']],
		['never answers', undefined, ['terminate', 'close']]
	])('keeps the order of a call when the handler of its offer %s', async (_name, delay, expected) => {
		const { sock, ws, cut, teardown } = await setup()
		const order: string[] = []
		sock.ev.on('call', calls => order.push(...calls.map(({ status }) => status)))
		sock.ev.on('connection.update', ({ connection }) => {
			if (connection === 'close') order.push('close')
		})
		try {
			sock.setCallStanzaHandler(async node => {
				if ((node.content as BinaryNode[])[0]!.tag === 'offer') {
					await (delay ? sleep(delay) : new Promise(() => {}))
				}

				return { ack: 'handled' }
			})
			ws.emit('CB:call', offlineCall('CALL'))
			ws.emit('CB:call', call('CALL', 'terminate', { offline: '1' }))
			await cut()
			await sleep(1100)
			expect(order).toEqual(expected)
		} finally {
			await teardown()
		}
	})

	it.each([
		['never answers', false],
		['answers after the connection ended', true]
	])('comes before the close with the others when the call cache %s', async (_name, answersLate) => {
		let release!: () => void
		const stalled = new Promise<void>(resolve => (release = resolve))
		const cache = makeCache({ set: id => (id === 'A' ? stalled : undefined) })
		const { sock, ws, seen, finish, cut, teardown } = await setup({ reusable: true, callOfferCache: cache })
		try {
			sock.setCallStanzaHandler(() => ({ ack: 'handled' }))
			for (const id of ['A', 'B', 'C']) ws.emit('CB:call', offlineCall(id))
			await sleep(20)
			await cut()
			// the others don't wait for it
			expect(seen).toEqual(['B', 'C'])
			await sleep(1100)
			expect(seen).toEqual(['B', 'C', 'A', 'close'])

			finish()
			sock.connect().catch(() => {})
			await sleep(20)
			if (answersLate) release()
			ws.emit('CB:message', offlineMessage('NEXT'))
			await sleep(50)
			expect(seen).toEqual(['B', 'C', 'A', 'close'])

			// the stalled one doesn't delay the next end either
			await cut()
			expect(seen).toEqual(['B', 'C', 'A', 'close', 'close'])
		} finally {
			release()
			await teardown()
		}
	})
})

describe('a call event', () => {
	it.each([
		['an offer', 'set', 'offer'],
		['a later event', 'get', 'terminate'],
		['the end of a call', 'del', 'terminate']
	] as const)('for %s does not depend on the call cache', async (_name, method, tag) => {
		const cache = makeCache({ [method]: () => Promise.reject(new Error('cache is down')) })
		const { sock, ws, seen, teardown } = await setup({ callOfferCache: cache })
		try {
			ws.emit('CB:call', call('LIVE', tag))
			await sleep(20)
			sock.ev.flush()
			expect(seen).toEqual(['LIVE'])
		} finally {
			await teardown()
		}
	})

	it('that waits for the call cache comes before the close', async () => {
		const cache = makeCache({ set: () => new Promise(() => {}) })
		const { ws, seen, cut, teardown } = await setup({ callOfferCache: cache })
		try {
			ws.emit('CB:call', call('LIVE'))
			await sleep(20)
			await cut()
			await sleep(1100)
			expect(seen).toEqual(['LIVE', 'close'])
		} finally {
			await teardown()
		}
	})

	it('still says what the offer said', async () => {
		const { sock, ws, teardown } = await setup()
		const calls: unknown[] = []
		sock.ev.on('call', items => calls.push(...items.map(({ status, isVideo }) => [status, isVideo])))
		try {
			const offer = call('LIVE')
			;((offer.content as BinaryNode[])[0]!.content as BinaryNode[]) = [{ tag: 'video', attrs: {} }]
			ws.emit('CB:call', offer)
			ws.emit('CB:call', call('LIVE', 'terminate'))
			await sleep(20)
			sock.ev.flush()
			expect(calls).toEqual([
				['offer', true],
				['terminate', true]
			])
		} finally {
			await teardown()
		}
	})
})
