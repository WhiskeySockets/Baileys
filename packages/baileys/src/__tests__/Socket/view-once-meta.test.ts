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

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { initAuthCreds } = await import('../../Utils/auth-utils')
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

/** Relays `message` to CONTACT, whose only device is known, and returns the message stanza */
const relay = async (message: WAMessageContent, participant?: { jid: string; count: number }) => {
	const creds = initAuthCreds()
	creds.me = { id: ME_PN, name: 'Me' }
	// a token issued this bucket, so the send does not start a privacy token query nobody answers
	const store = new Map<string, unknown>([
		[`tctoken:${CONTACT_LID}`, { token: Buffer.alloc(0), senderTimestamp: Math.floor(Date.now() / 1000) }]
	])
	const devices = new Map<string, unknown>([
		['5550001111', [{ user: '5550001111', server: 's.whatsapp.net', device: 0 }]],
		['5511999999999', []]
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
		await sock.relayMessage(CONTACT, message, { messageId: 'MSG_1', participant })
		const nodes = await Promise.all(ws.sent.map(decodeSentFrame))
		const stanza = nodes.find(node => node.tag === 'message' && node.attrs.id === 'MSG_1')
		expect(stanza).toBeDefined()
		return stanza!
	} finally {
		await new Promise(resolve => setTimeout(resolve, 50))
		await sock.end(undefined)
	}
}

const metaOf = (stanza: BinaryNode) =>
	Array.isArray(stanza.content) ? stanza.content.filter(node => node.tag === 'meta').map(node => node.attrs) : []

const image = {
	imageMessage: { mimetype: 'image/jpeg', url: 'https://mmg.whatsapp.net/x', mediaKey: new Uint8Array(32) }
}

describe('view once sends', () => {
	it.each([
		['viewOnceMessage', { viewOnceMessage: { message: image } }],
		['viewOnceMessageV2', { viewOnceMessageV2: { message: image } }],
		['viewOnceMessageV2Extension', { viewOnceMessageV2Extension: { message: { audioMessage: { ptt: true } } } }],
		['a view once video', { viewOnceMessage: { message: { videoMessage: { mimetype: 'video/mp4' } } } }],
		['a view once round video', { viewOnceMessageV2: { message: { ptvMessage: { mimetype: 'video/mp4' } } } }],
		['a disappearing view once', { ephemeralMessage: { message: { viewOnceMessage: { message: image } } } }],
		// the envelope order generation produces: view once outside ephemeral outside spoiler
		['a spoiler view once image', { viewOnceMessageV2: { message: { spoilerMessage: { message: image } } } }],
		[
			'a disappearing spoiler view once video',
			{
				viewOnceMessage: {
					message: {
						ephemeralMessage: {
							message: { spoilerMessage: { message: { videoMessage: { mimetype: 'video/mp4' } } } }
						}
					}
				}
			}
		],
		[
			'an ephemeral spoiler view once audio',
			{
				ephemeralMessage: {
					message: {
						viewOnceMessageV2Extension: {
							message: { spoilerMessage: { message: { audioMessage: { ptt: true } } } }
						}
					}
				}
			}
		],
		[
			'a group status spoiler view once image',
			{
				groupStatusMessageV2: {
					message: {
						viewOnceMessageV2: {
							message: { ephemeralMessage: { message: { spoilerMessage: { message: image } } } }
						}
					}
				}
			}
		]
	])('tag the stanza with <meta view_once="true"> for %s', async (_, message) => {
		expect(metaOf(await relay(message))).toEqual([{ view_once: 'true' }])
	})

	it('tag a retry resend too', async () => {
		const stanza = await relay({ viewOnceMessage: { message: image } }, { jid: '5550001111@s.whatsapp.net', count: 1 })
		expect(metaOf(stanza)).toEqual([{ view_once: 'true' }])
	})

	it.each([
		['a regular image', image],
		['text', { conversation: 'hi' }],
		['a view once wrapper around non-media content', { viewOnceMessage: { message: { conversation: 'hi' } } }],
		['a spoiler image without view once', { spoilerMessage: { message: image } }],
		[
			'a disappearing spoiler image without view once',
			{ ephemeralMessage: { message: { spoilerMessage: { message: image } } } }
		],
		[
			'a view once spoiler wrapper around non-media content',
			{ viewOnceMessageV2: { message: { spoilerMessage: { message: { conversation: 'hi' } } } } }
		],
		[
			'a view once spoiler sticker',
			{ viewOnceMessageV2: { message: { spoilerMessage: { message: { stickerMessage: {} } } } } }
		]
	])('leave %s untagged', async (_, message) => {
		expect(metaOf(await relay(message))).toEqual([])
	})
})
