import { jest } from '@jest/globals'
import P from 'pino'
import { proto } from 'protococktail'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { SignalKeyStore, SocketConfig } from '../../Types'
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
const relayRetry = async (
	participantJid: string,
	chat = CHAT,
	patch: SocketConfig['patchMessageBeforeSending'] = DEFAULT_CONNECTION_CONFIG.patchMessageBeforeSending,
	content: proto.IMessage = { conversation: 'hello' }
) => {
	const encrypted: { jid: string; message: proto.IMessage }[] = []
	const validated: string[] = []
	const creds = initAuthCreds()
	creds.me = { id: ME_PN, lid: ME_LID, name: 'Me' }
	const keys: SignalKeyStore = {
		// the device got our group key with the first send
		get: async (type, ids) =>
			(type === 'sender-key-memory'
				? Object.fromEntries(ids.map(id => [id, { [participantJid]: true }]))
				: {}) as never,
		set: async () => {}
	}
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		logger: P({ level: 'silent' }),
		markOnlineOnConnect: false,
		patchMessageBeforeSending: patch,
		auth: { creds, keys },
		// a session exists for every device; encryption itself is not under test
		makeSignalRepository: (auth, logger, pnFromLIDUSync) => ({
			...DEFAULT_CONNECTION_CONFIG.makeSignalRepository(auth, logger, pnFromLIDUSync),
			validateSession: async jid => {
				validated.push(jid)
				return { exists: true }
			},
			hasSenderKey: async () => true,
			getSenderKeyDistributionMessage: async () => new Uint8Array([9]),
			encryptMessage: async ({ jid, data }) => {
				encrypted.push({ jid, message: proto.Message.decode(unpadRandomMax16(data)) })
				return { type: 'msg' as const, ciphertext: new Uint8Array([1, 2, 3]) }
			}
		})
	})
	const ws = sock.ws as unknown as FakeSocketClient

	try {
		await sock.relayMessage(chat, content, { messageId: 'RETRY_1', participant: { jid: participantJid, count: 1 } })
		const nodes = await Promise.all(ws.sent.map(decodeSentFrame))
		const stanza = nodes.find(node => node.tag === 'message' && node.attrs.id === 'RETRY_1')
		expect(stanza).toBeDefined()
		return { attrs: stanza!.attrs, stanza: stanza!, encrypted, validated }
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

	it.each([
		['a group', '120363000000000000@g.us', '222222222222222:3@lid'],
		['a group, for a primary phone', '120363000000000000@g.us', '222222222222222@lid'],
		['a status', 'status@broadcast', '222222222222222:3@lid'],
		['a status, for a primary phone', 'status@broadcast', '222222222222222@lid']
	])('sends to the chat and names the device as participant in %s', async (_, chat, jid) => {
		const { attrs, encrypted } = await relayRetry(jid, chat)
		expect(attrs.to).toBe(chat)
		expect(attrs.participant).toBe(jid)
		expect(encrypted.map(e => e.jid)).toEqual([jid])
	})

	it('does not take a LID that shares digits with our PN for one of ours', async () => {
		const { attrs } = await relayRetry('5511999999999:7@lid')
		expect(attrs.recipient).toBeUndefined()
	})
})

describe('retry resend and patchMessageBeforeSending', () => {
	const GROUP = '120363000000000000@g.us'
	const patchText = (msg: proto.IMessage): proto.IMessage =>
		msg.deviceSentMessage
			? { deviceSentMessage: { ...msg.deviceSentMessage, message: { conversation: 'patched' } } }
			: { ...msg, conversation: 'patched' }
	const single: SocketConfig['patchMessageBeforeSending'] = msg => patchText(msg)
	// groups get no recipients, as on the first send
	const perRecipient: SocketConfig['patchMessageBeforeSending'] = (msg, jids) =>
		jids ? jids.map(recipientJid => ({ ...patchText(msg), recipientJid })) : patchText(msg)

	describe.each([
		['one message', single],
		['one message per recipient', perRecipient]
	])('when the hook returns %s', (_, patch) => {
		it.each([
			['a primary phone', '222222222222222@lid', CHAT],
			['a companion', '222222222222222:3@lid', CHAT],
			['a group participant', '222222222222222:3@lid', GROUP]
		])('resends the patched message to %s', async (_, jid, chat) => {
			const { encrypted } = await relayRetry(jid, chat, patch)
			expect(encrypted.map(e => e.message.conversation)).toEqual(['patched'])
		})

		it.each([
			['a 1:1 chat', CHAT],
			['a group', GROUP]
		])('wraps the patched message once for our own device in %s', async (_, chat) => {
			const { encrypted } = await relayRetry('123456789012345:7@lid', chat, patch)
			expect(encrypted).toHaveLength(1)
			expect(encrypted[0]!.message.deviceSentMessage?.destinationJid).toBe(chat)
			expect(encrypted[0]!.message.deviceSentMessage?.message?.conversation).toBe('patched')
		})
	})

	it('calls the hook without recipients for a group and adds the sender key', async () => {
		const seen: unknown[] = []
		const { encrypted } = await relayRetry('222222222222222:3@lid', GROUP, (msg, jids) => {
			seen.push(jids)
			return msg
		})
		expect(seen).toEqual([undefined])
		expect(encrypted[0]!.message.senderKeyDistributionMessage?.groupId).toBe(GROUP)
	})

	it.each<[string, string, proto.IMessage]>([
		[
			'a status reaction',
			'status@broadcast',
			{ reactionMessage: { key: { remoteJid: 'status@broadcast', id: 'S1', participant: CHAT }, text: '👍' } }
		],
		['a history bundle', GROUP, { messageHistoryBundle: { mimetype: 'application/octet-stream' } }],
		['a 1:1 message', CHAT, { conversation: 'hello' }]
	])('hands the hook our own copy of %s wrapped, as on the first send', async (_, chat, content) => {
		const seen: [boolean, string[] | undefined][] = []
		const me = '123456789012345:7@lid'
		const messageSecret = new Uint8Array(32).fill(7)
		const { encrypted } = await relayRetry(
			me,
			chat,
			(msg, jids) => {
				seen.push([!!msg.deviceSentMessage, jids])
				expect(msg.messageContextInfo?.messageSecret).toEqual(messageSecret)
				return msg
			},
			{ ...content, messageContextInfo: { messageSecret } }
		)
		expect(seen).toEqual([[true, [me]]])
		expect(encrypted).toHaveLength(1)
		expect(encrypted[0]!.message.deviceSentMessage?.destinationJid).toBe(chat)
		expect(encrypted[0]!.message.deviceSentMessage?.message?.deviceSentMessage).toBeFalsy()
		expect(encrypted[0]!.message.senderKeyDistributionMessage).toBeFalsy()
		expect(encrypted[0]!.message.deviceSentMessage?.message?.senderKeyDistributionMessage).toBeFalsy()
	})

	it('does not send the unpatched message when the hook leaves the device out', async () => {
		await expect(relayRetry('222222222222222:3@lid', CHAT, () => [])).rejects.toThrow('returned no message')
	})
})

describe('retry resend encryption', () => {
	const GROUP = '120363000000000000@g.us'
	const encNodes = (stanza: BinaryNode) =>
		(Array.isArray(stanza.content) ? stanza.content : []).filter(node => node.tag === 'enc')
	const hasParticipants = (stanza: BinaryNode) =>
		Array.isArray(stanza.content) && stanza.content.some(node => node.tag === 'participants')

	it.each([
		['another user device in a 1:1 chat', '222222222222222:3@lid', CHAT],
		['one of our own devices in a 1:1 chat', '123456789012345:7@lid', CHAT],
		['a participant device in a group', '222222222222222:3@lid', GROUP]
	])('encrypts the resend once for %s', async (_, jid, chat) => {
		const { stanza, encrypted, validated } = await relayRetry(jid, chat)
		expect(validated).toContain(jid)
		expect(encrypted.map(e => e.jid)).toEqual([jid])
		expect(hasParticipants(stanza)).toBe(false)
		const encs = encNodes(stanza)
		expect(encs).toHaveLength(1)
		expect(encs[0]!.attrs.count).toBe('1')
	})
})
