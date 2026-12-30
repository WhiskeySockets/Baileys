import { jest } from '@jest/globals'
import P from 'pino'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { WAMessageContent } from '../../Types'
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

const { proto } = await import('../../../WAProto/index.js')
const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { initAuthCreds } = await import('../../Utils/auth-utils')
const { decodeBinaryNode, getBinaryNodeChildren } = await import('../../WABinary')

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

/** Relays `message` to CONTACT, whose only device is known, and returns the message stanza */
const relay = async (message: WAMessageContent, participant?: { jid: string; count: number }, jid = CONTACT) => {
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
			encryptMessage: async () => ({ type: 'msg' as const, ciphertext: new Uint8Array([1, 2, 3]) })
		})
	})
	const ws = sock.ws as unknown as FakeSocketClient
	await sock.signalRepository.lidMapping.storeLIDPNMappings([{ lid: CONTACT_LID, pn: CONTACT }])

	try {
		await sock.relayMessage(jid, message, { messageId: 'MSG_1', participant })
		const nodes = await Promise.all(ws.sent.map(decodeSentFrame))
		const stanza = nodes.find(node => node.tag === 'message' && node.attrs.id === 'MSG_1')
		expect(stanza).toBeDefined()
		return stanza!
	} finally {
		await new Promise(resolve => setTimeout(resolve, 50))
		await sock.end(undefined)
	}
}

/** attributes of every <enc> node in the stanza, fanned out or sent directly */
const encAttrsOf = (stanza: BinaryNode): Record<string, string>[] => {
	const found: Record<string, string>[] = []
	const walk = (node: BinaryNode) => {
		if (node.tag === 'enc') found.push(node.attrs)
		if (Array.isArray(node.content)) node.content.forEach(walk)
	}

	walk(stanza)
	return found
}

const key = { remoteJid: CONTACT, fromMe: true, id: 'TARGET_1' }
const RETRY = { jid: '5550001111@s.whatsapp.net', count: 1 }

describe('decrypt-fail="hide"', () => {
	it.each([
		['an edit', { protocolMessage: { key, type: 14, editedMessage: { conversation: 'edited' } } }],
		[
			'a poll vote',
			{
				pollUpdateMessage: {
					pollCreationMessageKey: key,
					vote: { encPayload: new Uint8Array(8), encIv: new Uint8Array(12) }
				}
			}
		],
		[
			'an encrypted reaction',
			{ encReactionMessage: { targetMessageKey: key, encPayload: new Uint8Array(8), encIv: new Uint8Array(12) } }
		],
		['a keep in chat', { keepInChatMessage: { key, keepType: 1 } }],
		['a reaction', { reactionMessage: { key, text: 'x' } }],
		[
			'an edit inside a disappearing message',
			{
				ephemeralMessage: { message: { protocolMessage: { key, type: 14, editedMessage: { conversation: 'edited' } } } }
			}
		],
		['a new poll option', { secretEncryptedMessage: { targetMessageKey: key, secretEncType: 5 } }],
		['a poll edit', { secretEncryptedMessage: { targetMessageKey: key, secretEncType: 4 } }]
	])('is set on %s', async (_, message) => {
		const encs = encAttrsOf(await relay(message))
		expect(encs.length).toBeGreaterThan(0)
		for (const attrs of encs) expect(attrs['decrypt-fail']).toBe('hide')
	})

	it.each([
		['text', { conversation: 'hi' }],
		['a revoke', { protocolMessage: { key, type: 0 } }]
	])('is not set on %s', async (_, message) => {
		const encs = encAttrsOf(await relay(message))
		expect(encs.length).toBeGreaterThan(0)
		for (const attrs of encs) {
			expect(attrs['decrypt-fail']).toBeUndefined()
		}
	})

	it('is kept on a retry resend', async () => {
		const encs = encAttrsOf(await relay({ reactionMessage: { key, text: 'x' } }, RETRY))
		expect(encs.length).toBeGreaterThan(0)
		for (const attrs of encs) expect(attrs['decrypt-fail']).toBe('hide')
	})
})

describe('retry resend', () => {
	it.each<[WAMessageContent, string | undefined]>([
		[
			{
				ephemeralMessage: {
					message: { protocolMessage: { key, type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT } }
				}
			},
			'1'
		],
		[{ pinInChatMessage: { key, type: 1 } }, '2'],
		[{ keepInChatMessage: { key, keepType: proto.KeepType.UNDO_KEEP_FOR_ALL } }, '7'],
		[{ keepInChatMessage: { key: { ...key, fromMe: false }, keepType: proto.KeepType.UNDO_KEEP_FOR_ALL } }, undefined],
		[{ protocolMessage: { key, type: proto.Message.ProtocolMessage.Type.REVOKE } }, '7']
	])('restores edit metadata from %j', async (message, edit) => {
		const stanza = await relay(message, RETRY)
		expect(stanza.attrs.to).toBe(RETRY.jid)
		expect(stanza.attrs.edit).toBe(edit)
	})

	it('addresses the admin revoke only to the requesting group device', async () => {
		const remoteJid = '123@g.us'
		const stanza = await relay(
			{
				protocolMessage: {
					key: { remoteJid, fromMe: false, participant: '123@lid', id: 'target' },
					type: proto.Message.ProtocolMessage.Type.REVOKE
				}
			},
			RETRY,
			remoteJid
		)
		expect(stanza.attrs).toMatchObject({ to: remoteJid, participant: RETRY.jid, edit: '8' })
	})

	it('restores one poll creation marker', async () => {
		const stanza = await relay({ pollCreationMessageV3: { name: 'test' } }, RETRY)
		expect(getBinaryNodeChildren(stanza, 'meta').map(node => node.attrs)).toEqual([{ polltype: 'creation' }])
	})

	it('keeps the mediatype attribute', async () => {
		const image = {
			imageMessage: { mimetype: 'image/jpeg', url: 'https://mmg.whatsapp.net/x', mediaKey: new Uint8Array(32) }
		}
		const [fanout] = encAttrsOf(await relay(image))
		const retries = encAttrsOf(await relay(image, RETRY))
		expect(fanout?.mediatype).toBe('image')
		expect(retries.length).toBeGreaterThan(0)
		for (const attrs of retries) {
			expect(attrs.mediatype).toBe('image')
			expect(attrs.phash).toBeUndefined()
		}
	})
})
