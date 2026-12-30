import { jest } from '@jest/globals'
import { proto } from 'protococktail'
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

	it.each<{
		label: string
		content: BinaryNode[]
		expectedReason: string
		expectViewOnce?: boolean
		age?: number
	}>([
		{
			label: 'view_once_unavailable_fanout (recent)',
			content: [{ tag: 'unavailable', attrs: { type: 'view_once_unavailable_fanout' } }],
			expectedReason: 'view_once_unavailable_fanout',
			expectViewOnce: true
		},
		{
			label: 'view_once_unavailable_fanout (old)',
			content: [{ tag: 'unavailable', attrs: { type: 'view_once_unavailable_fanout' } }],
			expectedReason: 'view_once_unavailable_fanout',
			expectViewOnce: true,
			age: 30 * 24 * 60 * 60
		},
		{
			label: 'view_once',
			content: [{ tag: 'unavailable', attrs: { type: 'view_once' } }],
			expectedReason: 'view_once',
			expectViewOnce: true
		},
		{
			label: 'bot_unavailable_fanout',
			content: [{ tag: 'unavailable', attrs: { type: 'bot_unavailable_fanout' } }],
			expectedReason: 'bot_unavailable_fanout'
		},
		{
			label: 'bot child with plain unavailable',
			content: [
				{ tag: 'bot', attrs: {} },
				{ tag: 'unavailable', attrs: {} }
			],
			expectedReason: 'bot_unavailable_fanout'
		},
		{
			label: 'hosted_unavailable_fanout',
			content: [{ tag: 'unavailable', attrs: { type: 'hosted_unavailable_fanout' } }],
			expectedReason: 'hosted_unavailable_fanout'
		},
		{
			label: 'hosted type attribute',
			content: [{ tag: 'unavailable', attrs: { type: 'hosted' } }],
			expectedReason: 'hosted'
		},
		{
			label: 'acp_unavailable_fanout',
			content: [{ tag: 'unavailable', attrs: { type: 'acp_unavailable_fanout' } }],
			expectedReason: 'acp_unavailable_fanout'
		}
	])(
		'emits a CIPHERTEXT stub with reason for $label without asking the phone for it',
		async ({ content, expectedReason, expectViewOnce, age = 0 }) => {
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
					attrs: {
						id: `unavail-${expectedReason}`,
						from: SENDER,
						type: 'text',
						t: String(unixTimestampSeconds() - age)
					},
					content
				})
				sock.ev.flush()
				await new Promise(resolve => setImmediate(resolve))

				expect(upserts).toHaveLength(1)
				expect(upserts[0]!.messageStubType).toBe(proto.WebMessageInfo.StubType.CIPHERTEXT)
				expect(upserts[0]!.messageStubParameters).toEqual([NO_MESSAGE_FOUND_ERROR_TEXT, expectedReason])
				if (expectViewOnce) {
					expect(upserts[0]!.key.isViewOnce).toBe(true)
				}

				expect(set).not.toHaveBeenCalled()
				expect(sent.filter(node => node.tag === 'message' && node.attrs.category === 'peer')).toHaveLength(0)
				const acks = sent.filter(node => node.tag === 'ack' && node.attrs.id === `unavail-${expectedReason}`)
				expect(acks).toHaveLength(1)
				expect(acks[0]!.attrs.error).toBeUndefined()
			} finally {
				await sock.end(undefined)
				await clear()
			}
		}
	)
})
