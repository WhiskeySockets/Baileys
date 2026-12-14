import { jest } from '@jest/globals'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { CacheStore, WAMessage } from '../../Types'
import { type BinaryNode, decodeBinaryNode } from '../../WABinary'

let sent: BinaryNode[] = []

class FakeSocketClient extends AbstractSocketClient {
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
		if (typeof data === 'string') cb?.()
		else
			void decodeBinaryNode(Buffer.from(data))
				.then(node => {
					sent.push(node)
					cb?.()
				})
				.catch(error => cb?.(error))
		return true
	}
}

jest.unstable_mockModule('../../Utils/noise-handler', () => ({
	verifyNoiseCertificateChain: () => {},
	makeNoiseHandler: () => ({ encodeFrame: (data: Uint8Array) => data })
}))
jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { NO_MESSAGE_FOUND_ERROR_TEXT, unixTimestampSeconds } = await import('../../Utils')
const { makeSession } = await import('../TestUtils/session')

const SENDER = '100000000000000@lid'

describe('messages the server marks unavailable', () => {
	it.each([
		{ label: 'recent', age: 0 },
		{ label: 'old', age: 30 * 24 * 60 * 60 }
	])('emits a $label Restricted chat message with its reason, without asking the phone for it', async ({ age }) => {
		sent = []
		const { state, clear } = await makeSession()
		state.creds.me = { id: '15550000001:1@s.whatsapp.net', lid: '100000000000001:1@lid', name: 'Test User' }
		const set = jest.fn<(key: string, value: unknown) => void>()
		const placeholderResendCache: CacheStore = { get: () => undefined, set, del: () => {}, flushAll: () => {} }
		const sock = makeWASocket({
			...DEFAULT_CONNECTION_CONFIG,
			logger: DEFAULT_CONNECTION_CONFIG.logger.child({}),
			auth: state,
			markOnlineOnConnect: false,
			placeholderResendCache
		})
		const upserts: WAMessage[] = []
		sock.ev.on('messages.upsert', ({ messages }) => upserts.push(...messages))
		try {
			const [handle] = sock.ws.listeners('CB:message')
			if (!handle) throw new Error('Missing message handler')
			await handle({
				tag: 'message',
				attrs: { id: 'restricted', from: SENDER, type: 'text', t: String(unixTimestampSeconds() - age) },
				content: [{ tag: 'unavailable', attrs: { type: 'sender_drop' } }]
			})
			sock.ev.flush()
			await new Promise(resolve => setImmediate(resolve))

			expect(upserts).toHaveLength(1)
			expect(upserts[0]!.messageStubParameters).toEqual([NO_MESSAGE_FOUND_ERROR_TEXT, 'sender_drop'])
			expect(set).not.toHaveBeenCalled()
			const acks = sent.filter(node => node.tag === 'ack' && node.attrs.id === 'restricted')
			expect(acks).toHaveLength(1)
			expect(acks[0]!.attrs.error).toBeUndefined()
		} finally {
			await sock.end(undefined)
			await clear()
		}
	})
})
