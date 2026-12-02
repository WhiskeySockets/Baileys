import { jest } from '@jest/globals'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { BinaryNode } from '../../WABinary'

/** In-memory socket client: never connects, records every frame the socket sends */
class FakeSocketClient extends AbstractSocketClient {
	sent: Uint8Array[] = []
	get isOpen() {
		return true
	}
	get isClosed() {
		return false
	}
	get isClosing() {
		return false
	}
	get isConnecting() {
		return false
	}
	connect() {}
	close() {}
	send(data: Uint8Array | string, cb?: (err?: Error) => void) {
		this.sent.push(typeof data === 'string' ? Buffer.from(data) : data)
		cb?.()
		return true
	}
}

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const { proto } = await import('../../../WAProto/index.js')
const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { decodeBinaryNode } = await import('../../WABinary')
const { makeSession } = await import('../TestUtils/session')

const ME_ID = '1234567890:1@s.whatsapp.net'
const STATUS_AUTHOR = '100000000000000@lid'

const statusStanza = (attrs: Record<string, string>, content: BinaryNode[]): BinaryNode => ({
	tag: 'status',
	attrs: {
		from: 'status@broadcast',
		participant: STATUS_AUTHOR,
		type: 'text',
		t: Math.floor(Date.now() / 1000).toString(),
		...attrs
	},
	content
})

const plaintext = (text: string): BinaryNode => ({
	tag: 'plaintext',
	attrs: {},
	content: proto.Message.encode({ extendedTextMessage: { text } }).finish()
})

/** The Noise handshake never runs, so outgoing frames are unencrypted: [intro][3-byte length][node] */
const decodeSentFrame = async (frame: Uint8Array) => {
	for (const introSize of [0, 4]) {
		const length = (frame[introSize]! << 16) | (frame[introSize + 1]! << 8) | frame[introSize + 2]!
		if (length === frame.length - introSize - 3) {
			return decodeBinaryNode(Buffer.from(frame.subarray(introSize + 3)))
		}
	}

	throw new Error('unrecognised frame')
}

const setup = async () => {
	const { state, clear } = await makeSession()
	state.creds.me = { id: ME_ID, name: 'Test User' }

	const sock = makeWASocket({ ...DEFAULT_CONNECTION_CONFIG, auth: state, markOnlineOnConnect: false })
	const ws = sock.ws as unknown as FakeSocketClient

	return {
		ws,
		sent: () => Promise.all(ws.sent.map(decodeSentFrame)),
		teardown: async () => {
			await sock.end(undefined)
			await clear()
		}
	}
}

/** handlers run asynchronously off the emitted event; offline nodes also wait for the queue */
const settle = () => new Promise(resolve => setTimeout(resolve, 50))

describe('<status> stanza', () => {
	it('sends a delivery receipt to status@broadcast for a live status', async () => {
		const { ws, sent, teardown } = await setup()

		ws.emit('CB:status', statusStanza({ id: 'STATUS_LIVE' }, [plaintext('live status')]))
		await settle()

		expect(await sent()).toContainEqual(
			expect.objectContaining({
				tag: 'receipt',
				attrs: expect.objectContaining({ id: 'STATUS_LIVE', to: 'status@broadcast', participant: STATUS_AUTHOR })
			})
		)
		await teardown()
	})

	it('routes an offline status through the offline queue and receipts it', async () => {
		const { ws, sent, teardown } = await setup()

		ws.emit('CB:status', statusStanza({ id: 'STATUS_OFFLINE', offline: '1' }, [plaintext('offline status')]))
		await settle()

		expect(await sent()).toContainEqual(
			expect.objectContaining({
				tag: 'receipt',
				attrs: expect.objectContaining({ id: 'STATUS_OFFLINE', to: 'status@broadcast', participant: STATUS_AUTHOR })
			})
		)
		await teardown()
	})

	it('acks with class status when a status carries nothing to decrypt', async () => {
		const { ws, sent, teardown } = await setup()

		// an old status with no payload skips the placeholder resend and is acked directly
		ws.emit('CB:status', statusStanza({ id: 'STATUS_EMPTY', t: '1700000000' }, []))
		await settle()

		expect(await sent()).toContainEqual(
			expect.objectContaining({
				tag: 'ack',
				attrs: expect.objectContaining({
					id: 'STATUS_EMPTY',
					class: 'status',
					to: 'status@broadcast',
					participant: STATUS_AUTHOR
				})
			})
		)
		await teardown()
	})
})
