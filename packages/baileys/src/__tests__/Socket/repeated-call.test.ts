import { jest } from '@jest/globals'
import P from 'pino'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { CacheStore, UserFacingSocketConfig, WACallEvent } from '../../Types'
import type { BinaryNode } from '../../WABinary'

class FakeSocketClient extends AbstractSocketClient {
	open = true
	/** call acks sent so far */
	acks = 0
	connects = 0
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
		this.connects++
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

const until = async (isDone: () => boolean) => {
	while (!isDone()) await new Promise(resolve => setTimeout(resolve, 1))
}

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
	const ws = sock.ws as unknown as FakeSocketClient
	sock.connect().catch(() => {})
	const seen: string[] = []
	sock.ev.on('call', calls => seen.push(...calls.map(({ status }) => status)))
	await until(() => ws.connects === 1)
	return {
		sock,
		ws,
		seen,
		/** delivers live call stanzas at once, and resolves when the socket is done with them */
		receive: async (...nodes: BinaryNode[]) => {
			const [handle] = ws.listeners('CB:call')
			await Promise.all(nodes.map(node => handle!(node)))
			sock.ev.flush()
		},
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
		let isDecrypting = false
		sock.signalRepository.decryptMessage = async () => {
			isDecrypting = true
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
			await until(() => isDecrypting)
			const isClosed = new Promise<void>(resolve =>
				sock.ev.on('connection.update', ({ connection }) => connection === 'close' && resolve())
			)
			ws.open = false
			ws.emit('close')
			await isClosed
			const isUpserted = new Promise<void>(resolve => sock.ev.on('messages.upsert', () => resolve()))
			finish()
			await isUpserted

			sock.connect().catch(() => {})
			await until(() => ws.connects === 2)
			ws.emit('CB:call', call('STANZA-1', 'offer', offline))
			ws.emit('CB:call', call('STANZA-2', 'terminate', offline))
			// the queued copy, the one sent again, and the end of the call
			await until(() => ws.acks === 3)
			sock.ev.flush()
			expect(seen).toEqual(['offer', 'terminate'])
		} finally {
			finish()
			await teardown()
		}
	})

	it('is acked every time, and other stanzas of the call still arrive', async () => {
		const { ws, seen, receive, teardown } = await setup()
		try {
			await receive(
				call('STANZA-1'),
				call('STANZA-1'),
				call('STANZA-2', 'relaylatency'),
				call('STANZA-3', 'relaylatency'),
				call('STANZA-4', 'terminate')
			)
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
		const { sock, receive, teardown } = await setup({ callOfferCache })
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
			await receive(offer)
			// the details expire before the server sends the offer again
			offers.clear()
			await receive(offer, call('STANZA-2', 'terminate', {}, { reason: 'timeout' }))
			expect(calls.map(({ status }) => status)).toEqual(['offer', 'timeout'])
			expect(calls[1]).toMatchObject({ isVideo: true, isGroup: true, groupJid: '1203630001@g.us' })
		} finally {
			await teardown()
		}
	})

	it('gives an event for every latency update, also with a value that came before', async () => {
		const { sock, receive, teardown } = await setup()
		const latencies: (number | undefined)[] = []
		sock.ev.on('call', calls => latencies.push(...calls.map(({ latencyMs }) => latencyMs)))
		try {
			await receive(...['10', '20', '10', '10'].map(latency => call('STANZA-1', 'relaylatency', {}, { latency })))
			expect(latencies).toEqual([10, 20, 10, 10])
		} finally {
			await teardown()
		}
	})

	it('gives its event again when a listener threw the first time', async () => {
		const { sock, seen, receive, teardown } = await setup()
		let fail = true
		sock.ev.on('call', () => {
			if (fail) throw new Error('listener failed')
		})
		const later: string[] = []
		sock.ev.on('call', calls => later.push(...calls.map(({ status }) => status)))
		try {
			await receive(call('STANZA-1'))
			expect(later).toEqual([])
			fail = false
			await receive(call('STANZA-1'))
			expect(later).toEqual(['offer'])
			await receive(call('STANZA-1'))
			expect(later).toEqual(['offer'])
			expect(seen).toEqual(['offer', 'offer'])
		} finally {
			await teardown()
		}
	})

	it('is told apart from the same stanza of another person in a group call', async () => {
		const { sock, receive, teardown } = await setup()
		const from: string[] = []
		sock.ev.on('call', calls => from.push(...calls.map(event => event.from)))
		const accept = (person: string) => call('STANZA-1', 'accept', { from: '1203630001@g.us' }, { from: person })
		try {
			await receive(accept('9990005@lid'), accept('9990006@lid'), accept('9990005@lid'))
			expect(from).toEqual(['9990005@lid', '9990006@lid'])
		} finally {
			await teardown()
		}
	})
})
