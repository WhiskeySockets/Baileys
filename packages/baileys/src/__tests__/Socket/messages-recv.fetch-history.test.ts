import { jest } from '@jest/globals'
import Long from 'long'
import { EventEmitter } from 'node:events'
import P from 'pino'
import { proto } from 'protococktail'
import type { WAMessage, WAMessageKey } from '../../Types'
import { toNumber, unpadRandomMax16 } from '../../Utils/generics'
import { type BinaryNode, getBinaryNodeChild } from '../../WABinary'

const me = '11111:1@s.whatsapp.net'
const chatJid = '22222@s.whatsapp.net'
const sendNode = jest.fn<(node: BinaryNode) => Promise<void>>()
const upsertMessage = jest.fn<(msg: WAMessage, type: string) => Promise<void>>()
const registerSocketEndHandler = jest.fn<(handler: () => void) => void>()
const ev = Object.assign(new EventEmitter(), {
	createBufferedFunction: <T>(fn: T) => fn,
	buffer: () => {},
	flush: () => {}
})

jest.unstable_mockModule('../../Socket/newsletter', () => ({
	makeNewsletterSocket: () => ({
		authState: {
			creds: { me: { id: me } },
			keys: { get: async () => ({}), set: async () => {} }
		},
		groupMetadata: async () => ({ addressingMode: 'pn', participants: [] }),
		signalRepository: {
			lidMapping: { getLIDForPN: async () => null },
			validateSession: async () => ({ exists: true }),
			encryptMessage: async ({ data }: { data: Uint8Array }) => ({ type: 'msg', ciphertext: data }),
			encryptGroupMessage: async ({ data }: { data: Uint8Array }) => ({ ciphertext: data })
		},
		serverProps: {},
		ev,
		ws: new EventEmitter(),
		registerSocketEndHandler,
		registerConnectionEndHandler: () => {},
		sendNode,
		upsertMessage,
		messageMutex: { mutex: <T>(_key: string, fn: () => Promise<T>) => fn() },
		notificationMutex: { mutex: <T>(fn: () => Promise<T>) => fn() },
		messageSecretStore: {
			remember: jest.fn(),
			rememberMessages: jest.fn(),
			get: async () => undefined,
			forget: async () => {}
		},
		onUnexpectedError: (err: Error) => console.error('UNEXPECTED', err)
	})
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { makeMessagesRecvSocket } = await import('../../Socket/messages-recv')

const decodePeerPayload = (stanza: BinaryNode) => {
	const enc = getBinaryNodeChild(stanza, 'enc')!
	const decoded = proto.Message.decode(unpadRandomMax16(enc.content as Uint8Array))
	return decoded.deviceSentMessage?.message ?? decoded
}

describe('fetchMessageHistory & peer data operation stanzas', () => {
	let sock: ReturnType<typeof makeMessagesRecvSocket>

	const oldestKey: WAMessageKey = {
		remoteJid: chatJid,
		id: 'OLDEST_MSG_1',
		fromMe: false
	}

	beforeEach(() => {
		sendNode.mockResolvedValue(undefined)
		upsertMessage.mockResolvedValue(undefined)
		sock = makeMessagesRecvSocket({
			...DEFAULT_CONNECTION_CONFIG,
			emitOwnEvents: false,
			logger: P({ level: 'silent' })
		})
	})

	afterEach(() => {
		ev.removeAllListeners()
		for (const [cleanup] of registerSocketEndHandler.mock.calls) cleanup()
		jest.resetAllMocks()
	})

	it('attaches privacy_sensitive="1" and peer metadata for HISTORY_SYNC_ON_DEMAND', async () => {
		await sock.fetchMessageHistory(50, oldestKey, 1700000000)

		expect(sendNode).toHaveBeenCalledTimes(1)
		const stanza = sendNode.mock.calls[0]![0]
		expect(stanza.tag).toBe('message')
		expect(stanza.attrs.category).toBe('peer')
		expect(stanza.attrs.push_priority).toBe('high_force')
		expect(stanza.attrs.privacy_sensitive).toBe('1')

		const meta = getBinaryNodeChild(stanza, 'meta')
		expect(meta?.attrs.appdata).toBe('default')

		const decoded = decodePeerPayload(stanza)
		const req = decoded.protocolMessage?.peerDataOperationRequestMessage?.historySyncOnDemandRequest
		expect(req?.chatJid).toBe(chatJid)
		expect(req?.oldestMsgId).toBe('OLDEST_MSG_1')
		expect(req?.oldestMsgFromMe).toBe(false)
		expect(req?.onDemandMsgCount).toBe(50)
		expect(toNumber(req?.oldestMsgTimestampMs)).toBe(1700000000)
	})

	it('omits privacy_sensitive for non-history peer data operations', async () => {
		await sock.sendPeerDataOperationMessage({
			peerDataOperationRequestType: proto.Message.PeerDataOperationRequestType.PLACEHOLDER_MESSAGE_RESEND,
			placeholderMessageResendRequest: [{ messageKey: oldestKey }]
		})

		await sock.sendPeerDataOperationMessage({
			peerDataOperationRequestType: proto.Message.PeerDataOperationRequestType.GENERATE_LINK_PREVIEW,
			requestUrlPreview: [{ url: 'https://example.com' }]
		})

		expect(sendNode).toHaveBeenCalledTimes(2)
		for (const [stanza] of sendNode.mock.calls) {
			expect(stanza.attrs.category).toBe('peer')
			expect(stanza.attrs.push_priority).toBe('high_force')
			expect(stanza.attrs.privacy_sensitive).toBeUndefined()
		}
	})

	it.each([
		['epoch seconds number', 1700000000, 1700000000],
		['fractional seconds number', 1700000000.75, 1700000000],
		['epoch milliseconds number', 1700000000999, 1700000000],
		['epoch milliseconds Long', Long.fromNumber(1700000000000), 1700000000],
		['epoch seconds Long', Long.fromNumber(1700000000), 1700000000],
		[
			'JSON-deserialized milliseconds Long-like object',
			JSON.parse(JSON.stringify(Long.fromNumber(1700000000000))) as Long,
			1700000000
		],
		[
			'JSON-deserialized seconds Long-like object',
			JSON.parse(JSON.stringify(Long.fromNumber(1700000000, true))) as Long,
			1700000000
		],
		['zero timestamp', 0, 0]
	])('normalizes %s to Unix epoch seconds', async (_label, input, expected) => {
		await sock.fetchMessageHistory(25, oldestKey, input)

		const stanza = sendNode.mock.calls[0]![0]
		const decoded = decodePeerPayload(stanza)
		const req = decoded.protocolMessage?.peerDataOperationRequestMessage?.historySyncOnDemandRequest
		expect(toNumber(req?.oldestMsgTimestampMs)).toBe(expected)
	})

	it('does not throw when oldestMsgTimestamp is null or undefined at runtime', async () => {
		await expect(sock.fetchMessageHistory(25, oldestKey, null as unknown as number)).resolves.toBeDefined()
		await expect(sock.fetchMessageHistory(25, oldestKey, undefined as unknown as number)).resolves.toBeDefined()
	})
})
