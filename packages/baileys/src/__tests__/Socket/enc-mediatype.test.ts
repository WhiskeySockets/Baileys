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

/** mediatype of every <enc> in the stanza, wherever it sits */
const encMediaTypes = (node: BinaryNode): (string | undefined)[] => {
	if (!Array.isArray(node.content)) return []
	return node.content.flatMap(child => (child.tag === 'enc' ? [child.attrs.mediatype] : encMediaTypes(child)))
}

const image = {
	imageMessage: { mimetype: 'image/jpeg', url: 'https://mmg.whatsapp.net/x', mediaKey: new Uint8Array(32) }
}
const video = { videoMessage: { mimetype: 'video/mp4' } }
const document = { documentMessage: { mimetype: 'application/pdf', fileName: 'x.pdf' } }

// mirrors WA Web's mediaTypeFromProtobuf (WAWebBackendJobsCommon), which unwraps before picking the type
describe('<enc mediatype> of wrapped messages', () => {
	it.each([
		['a view once image', { viewOnceMessage: { message: image } }, 'image'],
		['a view once video', { viewOnceMessage: { message: video } }, 'video'],
		['a view once voice note', { viewOnceMessageV2Extension: { message: { audioMessage: { ptt: true } } } }, 'ptt'],
		['a viewOnceMessageV2 image', { viewOnceMessageV2: { message: image } }, 'image'],
		['a disappearing image', { ephemeralMessage: { message: image } }, 'image'],
		[
			'a disappearing view once image',
			{ ephemeralMessage: { message: { viewOnceMessage: { message: image } } } },
			'image'
		],
		['a document with caption', { documentWithCaptionMessage: { message: document } }, 'document'],
		['a group mention around an image', { groupMentionedMessage: { message: image } }, 'image'],
		['an associated child image', { associatedChildMessage: { message: image } }, 'image'],
		['a round video', { ptvMessage: { mimetype: 'video/mp4' } }, 'ptv'],
		['a location', { locationMessage: { degreesLatitude: 1, degreesLongitude: 2 } }, 'location'],
		['a live location shared as a location', { locationMessage: { isLive: true } }, 'livelocation'],
		['a plain image', image, 'image'],
		['a plain document', document, 'document'],
		['a chat theme', { protocolMessage: { type: 34, chatThemeSetting: { colorSchemeId: 'Red' } } }, 'chat_theme']
	])('is set for %s', async (_, message, mediatype) => {
		const types = encMediaTypes(await relay(message))
		expect(types.length).toBeGreaterThan(0)
		expect(new Set(types)).toEqual(new Set([mediatype]))
	})

	it.each([
		['text', { conversation: 'hi' }],
		['a view once wrapper around text', { viewOnceMessage: { message: { conversation: 'hi' } } }],
		['a disappearing text', { ephemeralMessage: { message: { conversation: 'hi' } } }]
	])('is left out for %s', async (_, message) => {
		const types = encMediaTypes(await relay(message))
		expect(types.length).toBeGreaterThan(0)
		expect(types.every(type => type === undefined)).toBe(true)
	})
})

// WA Web: typeAttributeFromProtobuf (WAWebE2EProtoUtils) and mediaTypeFromProtobuf (WAWebBackendJobsCommon)
describe('stanza type', () => {
	it.each<[string, WAMessageContent, string, string | undefined]>([
		['a round video', { ptvMessage: { mimetype: 'video/mp4' } }, 'media', 'ptv'],
		['a location', { locationMessage: { degreesLatitude: 1, degreesLongitude: 2 } }, 'media', 'location'],
		['a live location', { locationMessage: { isLive: true } }, 'media', 'livelocation'],
		['music', { musicMessage: { embeddedMusic: { musicContentMediaId: 'm1' } } }, 'media', 'music'],
		['an event invite', { eventInviteMessage: { eventTitle: 'Meetup' } }, 'media', 'url'],
		[
			'a text with a link preview',
			{ extendedTextMessage: { text: 'see https://example.com', matchedText: 'https://example.com' } },
			'media',
			'url'
		],
		[
			'a disappearing text with a link preview',
			{ ephemeralMessage: { message: { extendedTextMessage: { matchedText: 'https://example.com' } } } },
			'media',
			'url'
		],
		['a text with a blank matched link', { extendedTextMessage: { text: 'hi', matchedText: '  ' } }, 'text', undefined],
		['a text with only a title', { extendedTextMessage: { text: 'hi', title: 'Example' } }, 'text', undefined],
		['a link without a preview', { extendedTextMessage: { text: 'https://example.com' } }, 'text', undefined],
		[
			'an edit to a text with a link preview',
			{
				protocolMessage: {
					type: 14,
					key: { id: 'MSG_0', fromMe: true, remoteJid: CONTACT },
					editedMessage: { extendedTextMessage: { matchedText: 'https://example.com' } }
				}
			},
			'text',
			undefined
		],
		['an instant image', { instantImageMessage: { mimetype: 'image/jpeg' } }, 'media', 'instant_image'],
		['an instant video', { instantVideoMessage: { mimetype: 'video/mp4' } }, 'media', 'instant_video'],
		['an event edit', { secretEncryptedMessage: { secretEncType: 1 } }, 'event', undefined],
		['a poll edit', { secretEncryptedMessage: { secretEncType: 4 } }, 'poll', undefined],
		['text', { conversation: 'hi' }, 'text', undefined]
	])('of %s', async (_, message, type, mediatype) => {
		const stanza = await relay(message)
		expect(stanza.attrs.type).toBe(type)
		expect(new Set(encMediaTypes(stanza))).toEqual(new Set([mediatype]))
	})

	it.each<[string, WAMessageContent, Record<string, string>]>([
		['an event invite', { eventInviteMessage: { eventTitle: 'Meetup' } }, { context_source: 'event_invitation' }],
		['a poll edit', { secretEncryptedMessage: { secretEncType: 4 } }, { polltype: 'edit' }]
	])('marks %s in <meta>', async (_, message, attrs) => {
		const stanza = await relay(message)
		const meta = (stanza.content as BinaryNode[]).filter(child => child.tag === 'meta')
		expect(meta.map(node => ({ ...node.attrs }))).toEqual([attrs])
	})
})

// WA Web: typeAttributeFromProtobuf (WAWebE2EProtoUtils) sends packs as media, mediaTypeFromProtobuf tags them sticker_pack
describe('sticker pack stanza', () => {
	it('is sent as media with <enc mediatype="sticker_pack">', async () => {
		const stanza = await relay({
			stickerPackMessage: {
				stickerPackId: 'pack',
				name: 'Pack',
				publisher: 'Me',
				directPath: '/v/t62.sticker-pack/1.enc',
				mediaKey: new Uint8Array(32),
				stickers: [{ fileName: 'a.webp', mimetype: 'image/webp' }]
			}
		})

		expect(stanza.attrs.type).toBe('media')
		expect(new Set(encMediaTypes(stanza))).toEqual(new Set(['sticker_pack']))
	})
})
