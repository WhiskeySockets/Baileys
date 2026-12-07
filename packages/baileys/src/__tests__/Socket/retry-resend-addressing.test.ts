import { jest } from '@jest/globals'
import P from 'pino'
import { proto } from 'protococktail'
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
		this.sent.push(typeof data === 'string' ? Buffer.from(data) : Uint8Array.from(data))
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
const { initAuthCreds } = await import('../../Utils/auth-utils')
const { decodeBinaryNode } = await import('../../WABinary')
const { unpadRandomMax16 } = await import('../../Utils/generics')

const ME_PN = '5511999999999:4@s.whatsapp.net'
const ME_LID = '123456789012345:4@lid'
const CHAT = '222222222222222@lid'

/** The Noise handshake never runs, so a frame is [intro on the first frame][3-byte length][node] */
const decodeSentFrame = async (frame: Uint8Array): Promise<BinaryNode> => {
	for (const introSize of [0, 4]) {
		const length = (frame[introSize]! << 16) | (frame[introSize + 1]! << 8) | frame[introSize + 2]!
		if (length === frame.length - introSize - 3) {
			return decodeBinaryNode(Buffer.from(frame.subarray(introSize + 3)))
		}
	}

	throw new Error('unrecognised frame')
}

/** Resends a message to one device, as a retry does, and returns the stanza and every encrypted payload */
const relayRetry = async (participantJid: string) => {
	const encrypted: { jid: string; message: proto.IMessage }[] = []
	const creds = initAuthCreds()
	creds.me = { id: ME_PN, lid: ME_LID, name: 'Me' }
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		logger: P({ level: 'silent' }),
		markOnlineOnConnect: false,
		auth: { creds, keys: { get: async () => ({}), set: async () => {} } },
		// a session exists for every device; encryption itself is not under test
		makeSignalRepository: (auth, logger, pnFromLIDUSync) => ({
			...DEFAULT_CONNECTION_CONFIG.makeSignalRepository(auth, logger, pnFromLIDUSync),
			validateSession: async () => ({ exists: true }),
			encryptMessage: async ({ jid, data }) => {
				encrypted.push({ jid, message: proto.Message.decode(unpadRandomMax16(data)) })
				return { type: 'msg' as const, ciphertext: new Uint8Array([1, 2, 3]) }
			}
		})
	})
	const ws = sock.ws as unknown as FakeSocketClient

	try {
		await sock.relayMessage(
			CHAT,
			{ conversation: 'hello' },
			{ messageId: 'RETRY_1', participant: { jid: participantJid, count: 1 } }
		)
		const nodes = await Promise.all(ws.sent.map(decodeSentFrame))
		const stanza = nodes.find(node => node.tag === 'message' && node.attrs.id === 'RETRY_1')
		expect(stanza).toBeDefined()
		return { attrs: stanza!.attrs, stanza: stanza!, encrypted }
	} finally {
		await new Promise(resolve => setTimeout(resolve, 50))
		await sock.end(undefined)
	}
}

describe('retry resend to a single device', () => {
	it.each([
		['one of our own PN devices', '5511999999999:7@s.whatsapp.net'],
		['one of our own LID devices', '123456789012345:7@lid']
	])('wraps every copy for %s in a deviceSentMessage', async (_, jid) => {
		const { encrypted } = await relayRetry(jid)
		expect(encrypted.length).toBeGreaterThan(0)
		for (const { message } of encrypted) {
			expect(message.deviceSentMessage?.destinationJid).toBe(CHAT)
			expect(message.deviceSentMessage?.message?.conversation).toBe('hello')
		}
	})

	it.each([
		['another user device', '222222222222222:3@lid'],
		['a LID that shares digits with our PN', '5511999999999:7@lid']
	])('does not wrap any copy for %s in a deviceSentMessage', async (_, jid) => {
		const { encrypted } = await relayRetry(jid)
		expect(encrypted.length).toBeGreaterThan(0)
		for (const { message } of encrypted) {
			expect(message.deviceSentMessage).toBeFalsy()
			expect(message.conversation).toBe('hello')
		}
	})

	it('names the chat as recipient for one of our own PN devices', async () => {
		const { attrs } = await relayRetry('5511999999999:7@s.whatsapp.net')
		expect(attrs.to).toBe('5511999999999:7@s.whatsapp.net')
		expect(attrs.recipient).toBe(CHAT)
	})

	it('names the chat as recipient for one of our own LID devices', async () => {
		const { attrs } = await relayRetry('123456789012345:7@lid')
		expect(attrs.to).toBe('123456789012345:7@lid')
		expect(attrs.recipient).toBe(CHAT)
	})

	it('sends to another user device without a recipient', async () => {
		const { attrs } = await relayRetry('222222222222222:3@lid')
		expect(attrs.to).toBe('222222222222222:3@lid')
		expect(attrs.recipient).toBeUndefined()
	})

	it('does not take a LID that shares digits with our PN for one of ours', async () => {
		const { attrs } = await relayRetry('5511999999999:7@lid')
		expect(attrs.recipient).toBeUndefined()
	})
})
