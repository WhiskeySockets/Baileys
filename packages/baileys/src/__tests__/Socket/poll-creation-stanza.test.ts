import { jest } from '@jest/globals'
import P from 'pino'
import { proto } from 'protococktail'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { AnyMessageContent, WAMessageContent } from '../../Types'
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
const { decodeBinaryNode } = await import('../../WABinary')

const ME_PN = '5511999999999:4@s.whatsapp.net'
const CONTACT = '5550001111@s.whatsapp.net'
const CONTACT_LID = '100000000000001@lid'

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

/** Relays or sends to CONTACT, whose only device is known, and returns the message stanza and decoded payload */
const runSend = async (action: (sock: ReturnType<typeof makeWASocket>) => Promise<unknown>) => {
	const creds = initAuthCreds()
	creds.me = { id: ME_PN, name: 'Me' }
	// a token issued this bucket, so the send does not start a privacy token query nobody answers
	const store = new Map<string, unknown>([
		[`tctoken:${CONTACT_LID}`, { token: Buffer.alloc(0), senderTimestamp: Math.floor(Date.now() / 1000) }]
	])
	const devices = new Map<string, unknown>([
		['5550001111@s.whatsapp.net', [{ user: '5550001111', server: 's.whatsapp.net', device: 0 }]],
		['5511999999999@s.whatsapp.net', []]
	])
	const plaintexts: Uint8Array[] = []
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		logger: P({ level: 'silent' }),
		markOnlineOnConnect: false,
		auth: {
			creds,
			keys: {
				get: async (type: string, ids: string[]) =>
					Object.fromEntries(ids.filter(id => store.has(`${type}:${id}`)).map(id => [id, store.get(`${type}:${id}`)])),
				set: async (data: Record<string, Record<string, unknown>>) => {
					for (const [type, entries] of Object.entries(data)) {
						for (const [id, value] of Object.entries(entries)) store.set(`${type}:${id}`, value)
					}
				}
			} as never
		},
		userDevicesCache: {
			get: <T>(key: string) => devices.get(key) as T | undefined,
			set: async (key: string, value: unknown) => void devices.set(key, value),
			del: async (key: string) => void devices.delete(key),
			flushAll: async () => devices.clear()
		},
		// a session exists for every device; encryption itself is not under test
		makeSignalRepository: (auth, logger, pnFromLIDUSync) => ({
			...DEFAULT_CONNECTION_CONFIG.makeSignalRepository(auth, logger, pnFromLIDUSync),
			validateSession: async () => ({ exists: true }),
			encryptMessage: async ({ data }: { data: Uint8Array }) => {
				plaintexts.push(data)
				return { type: 'msg' as const, ciphertext: new Uint8Array([1, 2, 3]) }
			}
		})
	})
	const ws = sock.ws as unknown as FakeSocketClient
	await sock.signalRepository.lidMapping.storeLIDPNMappings([{ lid: CONTACT_LID, pn: CONTACT }])

	try {
		await action(sock)
		const nodes = await Promise.all(ws.sent.map(decodeSentFrame))
		const stanza = nodes.find(node => node.tag === 'message' && node.attrs.id === 'MSG_1')
		expect(stanza).toBeDefined()
		const message = proto.Message.decode(unpadRandomMax16(plaintexts.at(-1)!))
		return { stanza: stanza!, message }
	} finally {
		await new Promise(resolve => setTimeout(resolve, 50))
		await sock.end(undefined)
	}
}

const relay = async (message: WAMessageContent) =>
	(await runSend(sock => sock.relayMessage(CONTACT, message, { messageId: 'MSG_1' }))).stanza

const sendPoll = (content: AnyMessageContent) =>
	runSend(sock => sock.sendMessage(CONTACT, content, { messageId: 'MSG_1' }))

const poll = { name: 'Lunch?', options: [{ optionName: 'Pizza' }, { optionName: 'Sushi' }], selectableOptionsCount: 1 }

describe('poll creation sends', () => {
	it.each([
		'pollCreationMessage',
		'pollCreationMessageV2',
		'pollCreationMessageV3',
		'pollCreationMessageV5',
		'pollCreationMessageV6'
	])('type a %s stanza as a poll', async field => {
		const stanza = await relay({ [field]: poll, messageContextInfo: { messageSecret: new Uint8Array(32) } })
		expect(stanza.attrs.type).toBe('poll')
	})

	it('sends pollCreationMessageV6 with poll creation meta when allowAddOption or hideParticipantName is enabled', async () => {
		const { stanza, message } = await sendPoll({
			poll: {
				name: 'Lunch?',
				values: ['Pizza', 'Sushi'],
				selectableCount: 1,
				allowAddOption: true,
				hideParticipantName: true
			}
		})
		expect(stanza.attrs.type).toBe('poll')
		const metaNodes = Array.isArray(stanza.content) ? stanza.content.filter(node => node.tag === 'meta') : []
		expect(metaNodes.map(node => node.attrs)).toContainEqual({ polltype: 'creation' })
		expect(message.pollCreationMessageV6).toMatchObject({
			name: 'Lunch?',
			selectableOptionsCount: 1,
			allowAddOption: true,
			hideParticipantName: true
		})
	})
})
