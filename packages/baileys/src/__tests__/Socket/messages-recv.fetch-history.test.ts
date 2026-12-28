import { jest } from '@jest/globals'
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
		ws: Object.assign(new EventEmitter(), { isOpen: true }),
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

	it('uses push_priority="high" for PDO types WA Web sends without high_force and privacy_sensitive="1" for on-demand recent conversations', async () => {
		await sock.sendPeerDataOperationMessage({
			peerDataOperationRequestType: proto.Message.PeerDataOperationRequestType.UPLOAD_STICKER,
			requestStickerReupload: [{ fileSha256: 'abc' }]
		})

		await sock.sendPeerDataOperationMessage({
			peerDataOperationRequestType: proto.Message.PeerDataOperationRequestType.SEND_RECENT_STICKER_BOOTSTRAP
		})

		await sock.sendPeerDataOperationMessage({
			peerDataOperationRequestType: proto.Message.PeerDataOperationRequestType.COMPANION_SYNCD_SNAPSHOT_FATAL_RECOVERY
		})

		await sock.sendPeerDataOperationMessage({
			peerDataOperationRequestType: proto.Message.PeerDataOperationRequestType.RECENT_CONVERSATIONS_ON_DEMAND_REQUEST
		})

		expect(sendNode).toHaveBeenCalledTimes(4)
		for (const call of sendNode.mock.calls.slice(0, 3)) {
			expect(call[0].attrs.category).toBe('peer')
			expect(call[0].attrs.push_priority).toBe('high')
			expect(call[0].attrs.privacy_sensitive).toBeUndefined()
		}

		const recentConvStanza = sendNode.mock.calls[3]![0]
		expect(recentConvStanza.attrs.category).toBe('peer')
		expect(recentConvStanza.attrs.push_priority).toBe('high_force')
		expect(recentConvStanza.attrs.privacy_sensitive).toBe('1')
	})

	it('asks for recent conversations with the counts WhatsApp Web uses unless told otherwise', async () => {
		await sock.fetchRecentConversations()
		await sock.fetchRecentConversations(25, 15)

		const requests = sendNode.mock.calls.map(
			([stanza]) => decodePeerPayload(stanza).protocolMessage?.peerDataOperationRequestMessage
		)
		expect(requests).toMatchObject([
			{ recentConversationsOnDemandRequest: { conversationCount: 10, messagesPerConversation: 10 } },
			{ recentConversationsOnDemandRequest: { conversationCount: 25, messagesPerConversation: 15 } }
		])
		for (const request of requests) {
			expect(request?.peerDataOperationRequestType).toBe(
				proto.Message.PeerDataOperationRequestType.RECENT_CONVERSATIONS_ON_DEMAND_REQUEST
			)
		}
	})

	it('refuses to ask for no conversations or no messages', async () => {
		await expect(sock.fetchRecentConversations(0)).rejects.toThrow('greater than 0')
		await expect(sock.fetchRecentConversations(10, -1)).rejects.toThrow('greater than 0')
		expect(sendNode).not.toHaveBeenCalled()
	})
})
