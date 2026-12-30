import { jest } from '@jest/globals'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { MessageUpsertType, WAMessage } from '../../Types'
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

const { proto } = await import('protococktail')
const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { decodeBinaryNode } = await import('../../WABinary')
const { makeSession } = await import('../TestUtils/session')

const ME_ID = '1234567890:1@s.whatsapp.net'
const AUTHOR = '100000000000001@lid'
const STATUS_BROADCAST = 'status@broadcast'

const plaintext = (
	message: InstanceType<typeof proto.Message> | Parameters<typeof proto.Message.encode>[0]
): BinaryNode => ({
	tag: 'plaintext',
	attrs: {},
	content: proto.Message.encode(message).finish()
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

	const upserts: { type: MessageUpsertType; message: WAMessage }[] = []
	sock.ev.on('messages.upsert', ({ messages, type }) => {
		upserts.push(...messages.map(message => ({ type, message })))
	})

	return {
		ws,
		sent: () => Promise.all(ws.sent.map(decodeSentFrame)),
		/** the socket buffers events until offline delivery completes; release them */
		upserts: () => {
			sock.ev.flush()
			return upserts
		},
		teardown: async () => {
			await sock.end(undefined)
			await clear()
		}
	}
}

/** handlers run asynchronously off the emitted event; poll until the result shows up */
const waitFor = async <T>(read: () => T | Promise<T>, timeoutMs = 2000): Promise<T> => {
	const deadline = Date.now() + timeoutMs
	for (;;) {
		const value = await read()
		if (value !== undefined || Date.now() > deadline) {
			return value
		}

		await new Promise(resolve => setTimeout(resolve, 10))
	}
}

const receiptFor = (sent: () => Promise<BinaryNode[]>, id: string) =>
	waitFor(async () => (await sent()).find(node => node.tag === 'receipt' && node.attrs.id === id))

const upsertFor = (upserts: () => { message: WAMessage }[], id: string) =>
	waitFor(() => upserts().find(u => u.message.key.id === id)?.message)

const statusStanza = (id: string, text: string): BinaryNode => ({
	tag: 'status',
	attrs: {
		from: STATUS_BROADCAST,
		participant: AUTHOR,
		id,
		type: 'text',
		t: Math.floor(Date.now() / 1000).toString()
	},
	content: [plaintext({ extendedTextMessage: { text } })]
})

describe('receiving contact status stanzas', () => {
	// Regression: WhatsApp delivers contacts' status updates as top-level
	// <status> stanzas. On 7.0.0-rc13, which has no CB:status listener, they
	// were never acked and the stream errored with `ack class="status"`
	// (code 500) about every 50 minutes.
	it('acks a <status> stanza from status@broadcast with class status', async () => {
		const { ws, sent, upserts, teardown } = await setup()
		try {
			ws.emit('CB:status', statusStanza('STATUS_1', 'hello status'))

			const receipt = await receiptFor(sent, 'STATUS_1')
			expect(receipt?.attrs).toMatchObject({
				to: STATUS_BROADCAST,
				participant: AUTHOR,
				class: 'status'
			})

			const upsert = await upsertFor(upserts, 'STATUS_1')
			expect(upsert?.key).toMatchObject({
				remoteJid: STATUS_BROADCAST,
				participant: AUTHOR,
				id: 'STATUS_1',
				fromMe: false
			})
		} finally {
			await teardown()
		}
	})
})
