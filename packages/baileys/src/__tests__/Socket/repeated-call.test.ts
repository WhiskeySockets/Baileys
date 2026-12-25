import { jest } from '@jest/globals'
import P from 'pino'
import { AbstractSocketClient } from '../../Socket/Client/types'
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

const call = (stanzaId: string, tag = 'offer', attrs = {}): BinaryNode => ({
	tag: 'call',
	attrs: { id: stanzaId, from: '9990003@lid', t: '1700000000', ...attrs },
	content: [{ tag, attrs: { 'call-id': 'CALL', 'call-creator': '9990003@lid', caller_pn: '9990004@s.whatsapp.net' } }]
})

const setup = async () => {
	const { state, clear } = await makeSession()
	state.creds.me = { id: '15550000001:1@s.whatsapp.net', lid: '9990001:1@lid', name: 'Test' }
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		auth: state,
		logger: P({ level: 'silent' }),
		markOnlineOnConnect: false,
		fireInitQueries: false,
		autoConnect: false,
		reconnect: false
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
})
