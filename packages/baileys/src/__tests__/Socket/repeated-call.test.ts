import { jest } from '@jest/globals'
import P from 'pino'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { CacheStore, UserFacingSocketConfig, WACallEvent } from '../../Types'
import type { BinaryNode } from '../../WABinary'

class FakeSocketClient extends AbstractSocketClient {
	open = true
	/** call acks sent so far */
	acks = 0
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
	send(data: Uint8Array | string, cb?: (err?: Error) => void) {
		if (Buffer.from(data as Uint8Array).includes('STANZA')) this.acks++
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

const call = (stanzaId: string, tag = 'offer', attrs = {}, childAttrs = {}): BinaryNode => ({
	tag: 'call',
	attrs: { id: stanzaId, from: '9990003@lid', t: '1700000000', ...attrs },
	content: [
		{
			tag,
			attrs: { 'call-id': 'CALL', 'call-creator': '9990003@lid', caller_pn: '9990004@s.whatsapp.net', ...childAttrs }
		}
	]
})

const setup = async (config: Partial<UserFacingSocketConfig> = {}) => {
	const { state, clear } = await makeSession()
	state.creds.me = { id: '15550000001:1@s.whatsapp.net', lid: '9990001:1@lid', name: 'Test' }
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		auth: state,
		logger: P({ level: 'silent' }),
		markOnlineOnConnect: false,
		fireInitQueries: false,
		autoConnect: false,
		reconnect: false,
		...config
	})
	sock.connect().catch(() => {})
	const seen: string[] = []
	sock.ev.on('call', calls => seen.push(...calls.map(({ status }) => status)))
	await sleep(20)
	return {
		sock,
		ws: sock.ws as unknown as FakeSocketClient,
		seen,
		teardown: async () => {
			await sock.end(undefined)
			await clear()
		}
	}
}

describe('a call stanza that the server sends again', () => {
	it('gives one event when the first copy was still queued as the connection ended', async () => {
		const { sock, ws, seen, teardown } = await setup()
		let finish!: () => void
		const finished = new Promise<void>(resolve => (finish = resolve))
		sock.signalRepository.decryptMessage = async () => {
			await finished
			return encodeWAMessage({ conversation: 'hi' }) as Uint8Array
		}

		try {
			const offline = { offline: '1' }
			ws.emit('CB:message', {
				tag: 'message',
				attrs: { id: 'BUSY', from: '9990002@lid', type: 'text', t: '1700000000', ...offline },
				content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: Buffer.from('x') }]
			} satisfies BinaryNode)
			ws.emit('CB:call', call('STANZA-1', 'offer', offline))
			await sleep(20)
			ws.open = false
			ws.emit('close')
			await sleep(50)
			finish()
			await sleep(50)

			sock.connect().catch(() => {})
			await sleep(20)
			ws.emit('CB:call', call('STANZA-1', 'offer', offline))
			ws.emit('CB:call', call('STANZA-2', 'terminate', offline))
			await sleep(100)
			sock.ev.flush()
			expect(seen).toEqual(['offer', 'terminate'])
		} finally {
			finish()
			await teardown()
		}
	})

	it('is acked every time, and other stanzas of the call still arrive', async () => {
		const { sock, ws, seen, teardown } = await setup()
		try {
			ws.emit('CB:call', call('STANZA-1'))
			ws.emit('CB:call', call('STANZA-1'))
			ws.emit('CB:call', call('STANZA-2', 'relaylatency'))
			ws.emit('CB:call', call('STANZA-3', 'relaylatency'))
			ws.emit('CB:call', call('STANZA-4', 'terminate'))
			await sleep(50)
			sock.ev.flush()
			expect(seen).toEqual(['offer', 'relaylatency', 'relaylatency', 'terminate'])
			expect(ws.acks).toBe(5)
		} finally {
			await teardown()
		}
	})

	it('renews the details of the call for its later events', async () => {
		const offers = new Map<string, unknown>()
		const callOfferCache = {
			get: async (id: string) => offers.get(id),
			set: async (id: string, value: unknown) => void offers.set(id, value),
			del: async (id: string) => void offers.delete(id),
			flushAll: async () => offers.clear()
		} as CacheStore
		const { sock, ws, teardown } = await setup({ callOfferCache })
		const calls: WACallEvent[] = []
		sock.ev.on('call', events => calls.push(...events))
		const offer: BinaryNode = {
			tag: 'call',
			attrs: { id: 'STANZA-1', from: '9990003@lid', t: '1700000000' },
			content: [
				{
					tag: 'offer',
					attrs: { 'call-id': 'CALL', 'call-creator': '9990003@lid', 'group-jid': '1203630001@g.us' },
					content: [{ tag: 'video', attrs: {} }]
				}
			]
		}
		try {
			ws.emit('CB:call', offer)
			await sleep(20)
			// the details expire before the server sends the offer again
			offers.clear()
			ws.emit('CB:call', offer)
			ws.emit('CB:call', call('STANZA-2', 'terminate', {}, { reason: 'timeout' }))
			await sleep(50)
			expect(calls.map(({ status }) => status)).toEqual(['offer', 'timeout'])
			expect(calls[1]).toMatchObject({ isVideo: true, isGroup: true, groupJid: '1203630001@g.us' })
		} finally {
			await teardown()
		}
	})

	it('gives an event for every latency update, also with a value that came before', async () => {
		const { sock, ws, teardown } = await setup()
		const latencies: (number | undefined)[] = []
		sock.ev.on('call', calls => latencies.push(...calls.map(({ latencyMs }) => latencyMs)))
		try {
			for (const latency of ['10', '20', '10', '10']) {
				ws.emit('CB:call', call('STANZA-1', 'relaylatency', {}, { latency }))
			}

			await sleep(50)
			expect(latencies).toEqual([10, 20, 10, 10])
		} finally {
			await teardown()
		}
	})
})
