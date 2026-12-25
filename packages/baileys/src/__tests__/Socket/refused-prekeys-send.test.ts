import { Boom } from '@hapi/boom'
import { jest } from '@jest/globals'
import P from 'pino'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { SocketConfig } from '../../Types'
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
const { decodeBinaryNode, getBinaryNodeChild, getBinaryNodeChildren, jidNormalizedUser, S_WHATSAPP_NET } =
	await import('../../WABinary')
const { WAMessageAddressingMode } = await import('../../Types')

const ME_PN = '5511999999999:4@s.whatsapp.net'
const CONTACT = '5550001111@s.whatsapp.net'
const CONTACT_LID = '100000000000001@lid'
const PRIMARY = '5550001111@s.whatsapp.net'
const REMOVED_COMPANION = '5550001111:5@s.whatsapp.net'
const OWN_COMPANION = '5511999999999:7@s.whatsapp.net'
const ME_LID = '100000000000002@lid'
const GROUP = '120363000000000001@g.us'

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

/**
 * Sends to CONTACT, whose cached device list still names a companion it removed: that device has no session and
 * WhatsApp answers its pre-key request with `refusal` (a per-user error, or an error on the whole iq)
 */
const sendWithRefusedDevice = async (
	refusal: 'user' | 'iq',
	{
		refused = [REMOVED_COMPANION],
		code = '406',
		to = CONTACT,
		ownDevices = [] as number[],
		patchMessageBeforeSending = undefined as SocketConfig['patchMessageBeforeSending'] | undefined
	} = {}
) => {
	const creds = initAuthCreds()
	creds.me = { id: ME_PN, name: 'Me' }
	// a token issued this bucket, so the send does not start a privacy token query nobody answers
	const store = new Map<string, unknown>([
		[`tctoken:${CONTACT_LID}`, { token: Buffer.alloc(0), senderTimestamp: Math.floor(Date.now() / 1000) }]
	])
	const devices = new Map<string, unknown>([
		[
			'5550001111@s.whatsapp.net',
			[
				{ user: '5550001111', server: 's.whatsapp.net', device: 0 },
				{ user: '5550001111', server: 's.whatsapp.net', device: 5 }
			]
		],
		[
			'5511999999999@s.whatsapp.net',
			ownDevices.map(device => ({ user: '5511999999999', server: 's.whatsapp.net', device }))
		]
	])
	const encryptedFor: string[] = []
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		logger: P({ level: 'silent' }),
		markOnlineOnConnect: false,
		...(patchMessageBeforeSending ? { patchMessageBeforeSending } : {}),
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
		cachedGroupMetadata: async jid =>
			jid === GROUP
				? {
						id: GROUP,
						subject: 'group',
						owner: undefined,
						addressingMode: WAMessageAddressingMode.PN,
						participants: [{ id: CONTACT }, { id: jidNormalizedUser(ME_PN) }]
					}
				: undefined,
		makeSignalRepository: (auth, logger, pnFromLIDUSync) => ({
			...DEFAULT_CONNECTION_CONFIG.makeSignalRepository(auth, logger, pnFromLIDUSync),
			validateSession: async (jid: string) => ({ exists: !refused.includes(jid) }),
			encryptMessage: async ({ jid }) => {
				if (refused.includes(jid)) throw new Error('No session')
				encryptedFor.push(jid)
				return { type: 'msg' as const, ciphertext: new Uint8Array([1, 2, 3]) }
			}
		})
	})
	const ws = sock.ws as unknown as FakeSocketClient
	await sock.signalRepository.lidMapping.storeLIDPNMappings([
		{ lid: CONTACT_LID, pn: CONTACT },
		{ lid: ME_LID, pn: jidNormalizedUser(ME_PN) }
	])

	const answered = new Set<string>()
	const sentNodes: BinaryNode[] = []
	let stopped = false
	const responder = (async () => {
		while (!stopped) {
			while (sentNodes.length < ws.sent.length) {
				sentNodes.push(await decodeSentFrame(ws.sent[sentNodes.length]!))
			}

			for (const node of sentNodes) {
				const id = node.attrs.id
				if (node.tag !== 'iq' || !id || answered.has(id)) continue
				answered.add(id)
				const notAcceptable = { tag: 'error', attrs: { code, text: 'not-acceptable' } }
				const users = getBinaryNodeChildren(getBinaryNodeChild(node, 'key'), 'user')
				const isKeyFetch = node.attrs.xmlns === 'encrypt' && users.length > 0
				sock.ws.emit(`TAG:${id}`, {
					tag: 'iq',
					attrs: { id, type: isKeyFetch && refusal === 'iq' ? 'error' : 'result', from: S_WHATSAPP_NET },
					content: !isKeyFetch
						? [{ tag: 'list', attrs: {} }]
						: refusal === 'iq'
							? [notAcceptable]
							: [
									{
										tag: 'list',
										attrs: {},
										content: users.map(user => ({
											tag: 'user',
											attrs: { jid: user.attrs.jid! },
											content: [notAcceptable]
										}))
									}
								]
				})
			}

			await new Promise(resolve => setTimeout(resolve, 2))
		}
	})()

	try {
		await sock.relayMessage(to, { conversation: 'hello' }, { messageId: 'MSG_1' })
		stopped = true
		await responder
		while (sentNodes.length < ws.sent.length) {
			sentNodes.push(await decodeSentFrame(ws.sent[sentNodes.length]!))
		}

		const stanza = sentNodes.find(node => node.tag === 'message' && node.attrs.id === 'MSG_1')
		const keyFetches = sentNodes.filter(node => node.tag === 'iq' && node.attrs.xmlns === 'encrypt')
		return { stanza, encryptedFor, keyFetches, devices }
	} finally {
		stopped = true
		await responder
		await new Promise(resolve => setTimeout(resolve, 50))
		await sock.end(undefined)
	}
}

describe('a send where WhatsApp refuses the pre-keys of one device', () => {
	it.each(['user', 'iq'] as const)('still reaches the other devices (refused as %s error)', async refusal => {
		const { stanza, encryptedFor, keyFetches, devices } = await sendWithRefusedDevice(refusal)
		expect(devices.has(CONTACT)).toBe(false)
		expect(devices.has(jidNormalizedUser(ME_PN))).toBe(true)
		expect(keyFetches).toHaveLength(1)
		expect(encryptedFor).toEqual([PRIMARY])
		expect(stanza).toBeDefined()
		const to = getBinaryNodeChildren(getBinaryNodeChild(stanza, 'participants'), 'to').map(node => node.attrs.jid)
		expect(to).toEqual([PRIMARY])
	})

	it('keeps the roster for other errors and primary device refusals', async () => {
		const other = await sendWithRefusedDevice('user', { code: '503' })
		expect(other.devices.has(CONTACT)).toBe(true)
		for (const refusal of ['user', 'iq'] as const) {
			const primary = await sendWithRefusedDevice(refusal, { refused: [PRIMARY] })
			expect(primary.devices.has(CONTACT)).toBe(true)
		}
	})

	it('fails with the refusal when no device of the contact can be reached', async () => {
		await expect(sendWithRefusedDevice('user', { refused: [PRIMARY, REMOVED_COMPANION] })).rejects.toThrow(
			'not-acceptable'
		)
	})

	it.each(['user', 'iq'] as const)(
		'still reaches the contact when none of my other devices can be reached (refused as %s error)',
		async refusal => {
			const { stanza, encryptedFor } = await sendWithRefusedDevice(refusal, {
				refused: [REMOVED_COMPANION, OWN_COMPANION],
				ownDevices: [4, 7]
			})
			expect(encryptedFor).toEqual([PRIMARY])
			expect(stanza).toBeDefined()
			const to = getBinaryNodeChildren(getBinaryNodeChild(stanza, 'participants'), 'to').map(node => node.attrs.jid)
			expect(to).toEqual([PRIMARY])
		}
	)

	it.each([
		['an error', new Error('patch failed')],
		['an error with the same message as a failed encryption', new Boom('All encryptions failed')]
	])('still fails when preparing the copy for my other devices throws %s', async (_, error) => {
		await expect(
			sendWithRefusedDevice('user', {
				refused: [],
				ownDevices: [4, 7],
				patchMessageBeforeSending: (message, jids) => {
					if (jids?.includes(OWN_COMPANION)) throw error
					return message
				}
			})
		).rejects.toBe(error)
	})

	it('fails with the refusal when a message to my own number reaches none of my devices', async () => {
		await expect(
			sendWithRefusedDevice('user', { refused: [OWN_COMPANION], ownDevices: [4, 7], to: jidNormalizedUser(ME_PN) })
		).rejects.toThrow('not-acceptable')
	})

	it('still sends a group message and the sender key to the other devices', async () => {
		const { stanza, encryptedFor } = await sendWithRefusedDevice('user', { to: GROUP })
		expect(encryptedFor).toEqual([PRIMARY])
		expect(stanza).toBeDefined()
		expect(getBinaryNodeChildren(stanza, 'enc').map(node => node.attrs.type)).toEqual(['skmsg'])
		const to = getBinaryNodeChildren(getBinaryNodeChild(stanza, 'participants'), 'to').map(node => node.attrs.jid)
		expect(to).toEqual([PRIMARY])
	})
})
