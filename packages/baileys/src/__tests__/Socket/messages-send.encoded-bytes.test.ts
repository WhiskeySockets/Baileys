import { jest } from '@jest/globals'
import P from 'pino'
import { proto } from 'protococktail'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { GroupMetadata, MessageRelayOptions, SignalKeyStore, SocketConfig } from '../../Types'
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
const { unpadRandomMax16 } = await import('../../Utils/generics')
const { toWireContent } = await import('../../Utils/wire-content')
const { decodeBinaryNode, getBinaryNodeChildBuffer } = await import('../../WABinary')

type Hook = SocketConfig['patchMessageBeforeSending']

const ME = '5511999999999'
const PEER = '5511888888888'
const CHAT = `${PEER}@s.whatsapp.net`
const GROUP = '120363000000000000@g.us'
const NEWSLETTER = '120363111111111111@newsletter'
/** device 4 is this socket, which gets no copy */
const OWN_DEVICES = [`${ME}@s.whatsapp.net`, `${ME}:7@s.whatsapp.net`]
const PEER_DEVICES = [CHAT, `${PEER}:1@s.whatsapp.net`, `${PEER}:2@s.whatsapp.net`]

const messageContextInfo = { messageSecret: new Uint8Array(32).fill(7) }
const ownCopy = (message: proto.IMessage, destinationJid = CHAT): proto.IMessage => ({
	deviceSentMessage: { destinationJid, message },
	messageContextInfo: message.messageContextInfo
})
/** The bytes of a message encoded by itself. */
const bytesOf = (message: proto.IMessage) => Buffer.from(proto.Message.encode(toWireContent(message)).finish())
const copiesFor = (jids: string[], message: proto.IMessage) => jids.map(jid => [jid, bytesOf(message)] as const)
const sorted = (copies: (readonly [string, Buffer])[]) =>
	copies.map(([jid, bytes]) => `${jid} ${bytes.toString('hex')}`).sort()

/** The first frame starts with a 4-byte intro; each has a 3-byte length before the node. */
const decodeSentFrame = async (frame: Uint8Array): Promise<BinaryNode> => {
	for (const introSize of [0, 4]) {
		const length = (frame[introSize]! << 16) | (frame[introSize + 1]! << 8) | frame[introSize + 2]!
		if (length === frame.length - introSize - 3) {
			return decodeBinaryNode(Buffer.from(frame.subarray(introSize + 3)))
		}
	}

	throw new Error('unrecognised frame')
}

/** Sends a message and returns the bytes that were encrypted for each device and for the group. */
const send = async (
	jid: string,
	message: proto.IMessage,
	{ patch, ...options }: MessageRelayOptions & { patch?: Hook } = {}
) => {
	const devices = new Map<string, unknown>(
		[ME, PEER].map(user => [
			`${user}@s.whatsapp.net`,
			(user === ME ? [0, 7] : [0, 1, 2]).map(device => ({ user, server: 's.whatsapp.net', device }))
		])
	)
	const pairwise: [string, Buffer][] = []
	const group: Buffer[] = []
	const creds = initAuthCreds()
	creds.me = { id: `${ME}:4@s.whatsapp.net`, name: 'Me' }
	// every device already has our group key
	const memory = Object.fromEntries([...OWN_DEVICES, ...PEER_DEVICES].map(device => [device, true]))
	const keys: SignalKeyStore = {
		get: async (type, ids) =>
			(type === 'sender-key-memory' ? Object.fromEntries(ids.map(id => [id, memory])) : {}) as never,
		set: async () => {}
	}
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		...(patch ? { patchMessageBeforeSending: patch } : {}),
		logger: P({ level: 'silent' }),
		markOnlineOnConnect: false,
		auth: { creds, keys },
		cachedGroupMetadata: async () =>
			({
				id: GROUP,
				subject: 'group',
				owner: undefined,
				addressingMode: 'pn',
				participants: [{ id: `${ME}@s.whatsapp.net` }, { id: CHAT }]
			}) as unknown as GroupMetadata,
		userDevicesCache: {
			get: <T>(key: string) => devices.get(key) as T | undefined,
			set: async (key: string, value: unknown) => void devices.set(key, value),
			del: async (key: string) => void devices.delete(key),
			flushAll: async () => devices.clear()
		},
		makeSignalRepository: (auth, logger) => ({
			// no server answers here, so the LID lookup must not wait for one
			...DEFAULT_CONNECTION_CONFIG.makeSignalRepository(auth, logger, async () => []),
			validateSession: async () => ({ exists: true }),
			hasSenderKey: async () => false,
			encryptMessage: async ({ jid, data }) => {
				pairwise.push([jid, Buffer.from(unpadRandomMax16(data))])
				return { type: 'msg' as const, ciphertext: new Uint8Array([1]) }
			},
			encryptGroupMessage: async ({ data }) => {
				group.push(Buffer.from(unpadRandomMax16(data)))
				return { ciphertext: new Uint8Array([1]), senderKeyDistributionMessage: new Uint8Array([9]) }
			}
		})
	})
	const ws = sock.ws as unknown as FakeSocketClient

	try {
		const sending = sock.relayMessage(jid, message, { messageId: 'MSG_1', ...options })
		if (jid !== NEWSLETTER) {
			await sending
			return { pairwise, group, plaintext: undefined }
		}

		// a channel message waits for an ack, which no server sends here
		sending.catch(() => {})
		for (let attempt = 0; attempt < 100; attempt++) {
			const nodes = await Promise.all(ws.sent.map(decodeSentFrame))
			const node = nodes.find(({ tag, attrs }) => tag === 'message' && attrs.id === 'MSG_1')
			if (node) return { pairwise, group, plaintext: Buffer.from(getBinaryNodeChildBuffer(node, 'plaintext')!) }
			await new Promise(resolve => setTimeout(resolve, 10))
		}

		throw new Error('the channel message was not sent')
	} finally {
		await sock.end(undefined)
	}
}

const contents: Record<string, proto.IMessage> = {
	text: { conversation: 'hello', messageContextInfo },
	'an image': { imageMessage: { mediaKey: new Uint8Array(32), jpegThumbnail: Buffer.alloc(3000, 5) } },
	'a document with a caption': { documentMessage: { fileName: 'a.pdf', caption: 'report' }, messageContextInfo },
	'a voice note that plays once': { viewOnceMessage: { message: { audioMessage: { ptt: true, viewOnce: true } } } },
	'a reply to a document with a caption': {
		extendedTextMessage: {
			text: 'yes',
			contextInfo: { stanzaId: 'A1', quotedMessage: { documentMessage: { caption: 'report' } } }
		}
	},
	'an edit': {
		protocolMessage: {
			type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
			key: { remoteJid: CHAT, fromMe: true, id: 'A1' },
			editedMessage: { conversation: 'changed' }
		}
	}
}

jest.setTimeout(60_000)

describe('bytes that are encrypted for each device', () => {
	describe.each(Object.entries(contents))('for %s', (_, message) => {
		const original = structuredClone(message)

		it('are those of each copy encoded by itself in a chat', async () => {
			const { pairwise } = await send(CHAT, message)
			expect(sorted(pairwise)).toEqual(
				sorted([...copiesFor(OWN_DEVICES, ownCopy(original)), ...copiesFor(PEER_DEVICES, original)])
			)
		})

		it('are those of the message in a group and a status', async () => {
			for (const [jid, options] of [
				[GROUP, {}],
				['status@broadcast', { statusJidList: [CHAT] }]
			] as const) {
				const { group } = await send(jid, message, options)
				expect(group.map(bytes => bytes.toString('hex'))).toEqual([bytesOf(original).toString('hex')])
			}
		})

		it.each([
			['another device', PEER_DEVICES[1]!],
			['our own device', OWN_DEVICES[1]!]
		])('are those of its copy in a retry of %s', async (_, jid) => {
			for (const chat of [CHAT, GROUP]) {
				const { pairwise } = await send(chat, message, { participant: { jid, count: 1 } })
				const copy = jid === OWN_DEVICES[1] ? ownCopy(original, chat) : original
				expect(sorted(pairwise)).toEqual(sorted(copiesFor([jid], copy)))
			}
		})
	})

	it('are those of the message in a channel', async () => {
		const message = { conversation: 'hello' }
		const { plaintext } = await send(NEWSLETTER, message)
		expect(plaintext?.toString('hex')).toBe(bytesOf(message).toString('hex'))
	})

	it('are those of the message the hook picked for each device', async () => {
		const pick = (message: proto.IMessage, jid: string): proto.IMessage =>
			message.deviceSentMessage ? ownCopy({ conversation: `own ${jid}` }) : { conversation: `for ${jid}` }
		const { pairwise } = await send(CHAT, contents.text!, {
			patch: (message, jids) =>
				jids ? jids.map(recipientJid => ({ ...pick(message, recipientJid), recipientJid })) : message
		})
		expect(sorted(pairwise)).toEqual(
			sorted([
				...OWN_DEVICES.map(jid => [jid, bytesOf(ownCopy({ conversation: `own ${jid}` }))] as const),
				...PEER_DEVICES.map(jid => [jid, bytesOf({ conversation: `for ${jid}` })] as const)
			])
		)
	})

	it('have what a slow hook changed in the message after our own copy was encoded', async () => {
		const { pairwise } = await send(
			CHAT,
			{ conversation: 'hello' },
			{
				patch: async message => {
					const own = message.deviceSentMessage?.message
					if (!own) await new Promise(resolve => setTimeout(resolve, 50))
					const content = own ?? message
					content.conversation = own ? 'own' : 'other'
					return message
				}
			}
		)
		expect(sorted(pairwise)).toEqual(
			sorted([
				...copiesFor(OWN_DEVICES, ownCopy({ conversation: 'own' })),
				...copiesFor(PEER_DEVICES, { conversation: 'other' })
			])
		)
	})
})
