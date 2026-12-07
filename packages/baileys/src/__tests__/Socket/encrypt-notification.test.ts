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

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { decodeBinaryNode, S_WHATSAPP_NET } = await import('../../WABinary')
const { makeSession } = await import('../TestUtils/session')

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

const encryptNotification = (id: string, content: BinaryNode[]): BinaryNode => ({
	tag: 'notification',
	attrs: { from: S_WHATSAPP_NET, type: 'encrypt', id, t: Math.floor(Date.now() / 1000).toString() },
	content
})

describe('encrypt notification from the server', () => {
	let teardown: (() => Promise<void>) | undefined

	afterEach(async () => {
		await teardown?.()
		teardown = undefined
	})

	it('acks an encrypt notification without <count> and does not throw', async () => {
		const { state, clear } = await makeSession()
		state.creds.me = { id: '1234567890:1@s.whatsapp.net', name: 'Test User' }
		const logger = DEFAULT_CONNECTION_CONFIG.logger.child({})
		const errorSpy = jest.spyOn(logger, 'error')

		const sock = makeWASocket({ ...DEFAULT_CONNECTION_CONFIG, logger, auth: state, markOnlineOnConnect: false })
		const ws = sock.ws as unknown as FakeSocketClient
		teardown = async () => {
			try {
				await sock.end(undefined)
			} finally {
				await clear()
			}
		}

		const [handle] = sock.ws.listeners('CB:notification')
		if (!handle) {
			throw new Error('Missing notification handler')
		}

		await handle(encryptNotification('no-count-1', [{ tag: 'other', attrs: { value: '10' } }]))

		const handlerErrors = errorSpy.mock.calls.filter(args =>
			args.some(arg => typeof arg === 'string' && arg.includes('handling notification'))
		)
		expect(handlerErrors).toEqual([])

		const sent = await Promise.all(ws.sent.map(decodeSentFrame))
		expect(sent).toEqual([
			expect.objectContaining({
				tag: 'ack',
				attrs: expect.objectContaining({ id: 'no-count-1', class: 'notification' })
			})
		])
	})
})
