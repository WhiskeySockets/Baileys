import { jest } from '@jest/globals'
import { createHmac } from 'node:crypto'
import P from 'pino'
import { proto } from 'protococktail'
import { AbstractSocketClient } from '../../Socket/Client/types'
import { type SignalDataTypeMap, WAMessageAddressingMode } from '../../Types'
import type { BinaryNode } from '../../WABinary'

/** In-memory socket client: never connects, records every frame the socket sends */
class FakeSocketClient extends AbstractSocketClient {
	sent: Uint8Array[] = []
	onSend?: () => void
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
		this.onSend?.()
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
const { decodeBinaryNode, getBinaryNodeChildBuffer } = await import('../../WABinary')

const ME_PN = '5511999999999:4@s.whatsapp.net'
const ME_PN_BARE = '5511999999999@s.whatsapp.net'
const ME_LID = '123456789012345:4@lid'
const ME_LID_BARE = '123456789012345@lid'
const OWN_OTHER_LID_DEVICE = '123456789012345:7@lid'
const OWN_OTHER_PN_DEVICE = '5511999999999:7@s.whatsapp.net'

const PEER_LID = '222222222222222@lid'
const PEER_LID_DEVICE = '222222222222222:3@lid'
const PEER_PN = '5511888888888@s.whatsapp.net'
const PEER_PN_DEVICE = '5511888888888:3@s.whatsapp.net'
const GROUP_JID = '120363000000000001@g.us'
const BOT_PN = '13135550002@s.whatsapp.net'
const AI_HUB_LID = '165332417282214@lid'
const PSA_JID = '0@s.whatsapp.net'

const decodeSentFrame = async (frame: Uint8Array): Promise<BinaryNode> => {
	for (const introSize of [0, 4]) {
		const length = (frame[introSize]! << 16) | (frame[introSize + 1]! << 8) | frame[introSize + 2]!
		if (length === frame.length - introSize - 3) {
			return decodeBinaryNode(Buffer.from(frame.subarray(introSize + 3)))
		}
	}

	throw new Error('unrecognised frame')
}

type SetupOptions = {
	lidToPn?: Record<string, string>
	meUsername?: string
	usernameContactDisplay?: boolean
	token?: Buffer
	/** when we last sent the peer a tctoken; `null` for never. By default just now, which prevents the IQ */
	tcTokenSentAt?: number | null
}

const setupSocket = async (opts: SetupOptions = {}) => {
	const lidMappingStore: Record<string, string> = {}
	for (const [lid, pn] of Object.entries(opts.lidToPn ?? {})) {
		const lidUser = lid.split('@')[0]!
		const pnUser = pn.split('@')[0]!
		lidMappingStore[pnUser] = lidUser
		lidMappingStore[`${lidUser}_reverse`] = pnUser
	}

	const creds = initAuthCreds()
	creds.me = { id: ME_PN, lid: ME_LID, name: 'Me', username: opts.meUsername }

	const usyncSpy = jest.fn(async () => undefined)
	const tcTokenReads: string[] = []
	let getLIDForPNSpy:
		| jest.SpiedFunction<(pn: string, options?: { useUSync?: boolean }) => Promise<string | null>>
		| undefined

	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		logger: P({ level: 'silent' }),
		markOnlineOnConnect: false,
		fireInitQueries: false,
		auth: {
			creds,
			keys: {
				get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
					if (type === 'lid-mapping') {
						const out: Record<string, string> = {}
						for (const id of ids) {
							if (lidMappingStore[id]) out[id] = lidMappingStore[id]!
						}

						return out as { [id: string]: SignalDataTypeMap[T] }
					}

					if (type === 'tctoken') {
						tcTokenReads.push(...ids.filter(id => id !== '__index'))
						const { tcTokenSentAt = Math.floor(Date.now() / 1000) } = opts
						if (tcTokenSentAt === null) return {}
						return Object.fromEntries(
							ids.map(id => [
								id,
								{
									token: opts.token ?? Buffer.alloc(0),
									timestamp: String(tcTokenSentAt),
									senderTimestamp: tcTokenSentAt
								}
							])
						) as { [id: string]: SignalDataTypeMap[T] }
					}

					return {}
				},
				set: async () => {}
			}
		},
		cachedGroupMetadata: async () => ({
			id: GROUP_JID,
			owner: undefined,
			addressingMode: WAMessageAddressingMode.LID,
			subject: 'Test',
			participants: [{ id: PEER_LID, admin: null }]
		}),
		makeSignalRepository: (auth, logger) => {
			const repo = DEFAULT_CONNECTION_CONFIG.makeSignalRepository(auth, logger, usyncSpy)
			getLIDForPNSpy = jest.spyOn(repo.lidMapping, 'getLIDForPN')
			return {
				...repo,
				validateSession: async () => ({ exists: true }),
				hasSenderKey: async () => true,
				getSenderKeyDistributionMessage: async () => new Uint8Array([9]),
				encryptMessage: async () => ({ type: 'msg' as const, ciphertext: new Uint8Array([1, 2, 3]) }),
				encryptGroupMessage: async () => ({
					ciphertext: new Uint8Array([1, 2, 3]),
					senderKeyDistributionMessage: new Uint8Array([9])
				})
			}
		}
	})

	if (opts.usernameContactDisplay !== undefined) {
		sock.serverProps.usernameContactDisplay = opts.usernameContactDisplay
	}

	// Pre-populate user device caches so 1:1 fanout does not send a device USync IQ
	await sock.userDevicesCache.set(ME_LID_BARE, [{ user: '123456789012345', server: 'lid', device: 0 }])
	await sock.userDevicesCache.set(ME_PN_BARE, [{ user: '5511999999999', server: 's.whatsapp.net', device: 0 }])
	await sock.userDevicesCache.set(PEER_LID, [{ user: '222222222222222', server: 'lid', device: 0 }])
	await sock.userDevicesCache.set(PEER_PN, [{ user: '5511888888888', server: 's.whatsapp.net', device: 0 }])
	await sock.userDevicesCache.set(BOT_PN, [{ user: '13135550002', server: 's.whatsapp.net', device: 0 }])
	await sock.userDevicesCache.set(AI_HUB_LID, [{ user: '165332417282214', server: 'lid', device: 0 }])
	await sock.userDevicesCache.set(PSA_JID, [{ user: '0', server: 's.whatsapp.net', device: 0 }])

	const ws = sock.ws as unknown as FakeSocketClient

	const relayAndCapture = async (
		jid: string,
		message: proto.IMessage = { conversation: 'hello' },
		relayOpts: Parameters<typeof sock.relayMessage>[2] = {}
	): Promise<BinaryNode> => {
		const msgId = relayOpts.messageId ?? `MSG_${Math.random().toString(36).slice(2, 8)}`
		const before = ws.sent.length
		await sock.relayMessage(jid, message, { ...relayOpts, messageId: msgId })
		const nodes = await Promise.all(ws.sent.slice(before).map(decodeSentFrame))
		const stanza = nodes.find(node => node.tag === 'message' && node.attrs.id === msgId)
		expect(stanza).toBeDefined()
		return stanza!
	}

	const teardown = async () => {
		await new Promise(resolve => setTimeout(resolve, 20))
		await sock.end(undefined)
	}

	return { sock, ws, relayAndCapture, teardown, usyncSpy, tcTokenReads, getLIDForPNSpy: () => getLIDForPNSpy! }
}

describe('cstoken fallback', () => {
	const salt = Buffer.from('test salt')
	const expected = createHmac('sha256', salt).update(PEER_LID).digest()

	it('requires the send prop and salt and uses the same account LID for both addresses', async () => {
		const { sock, relayAndCapture, teardown } = await setupSocket({ lidToPn: { [PEER_LID]: PEER_PN } })
		try {
			sock.authState.creds.nctSalt = salt
			expect(getBinaryNodeChildBuffer(await relayAndCapture(PEER_LID), 'cstoken')).toBeUndefined()
			sock.serverProps.nctTokenSendEnabled = true
			for (const jid of [PEER_LID, PEER_PN]) {
				expect(getBinaryNodeChildBuffer(await relayAndCapture(jid), 'cstoken')).toEqual(expected)
			}

			sock.authState.creds.nctSalt = undefined
			expect(getBinaryNodeChildBuffer(await relayAndCapture(PEER_LID), 'cstoken')).toBeUndefined()
		} finally {
			await teardown()
		}
	})

	it('prefers a valid tctoken and falls back after expiry', async () => {
		const token = Buffer.from('peer token')
		for (const expired of [false, true]) {
			const { sock, relayAndCapture, teardown } = await setupSocket({ token, tcTokenSentAt: expired ? 1 : undefined })
			try {
				sock.authState.creds.nctSalt = salt
				sock.serverProps.nctTokenSendEnabled = true
				const stanza = await relayAndCapture(PEER_LID)
				expect(getBinaryNodeChildBuffer(stanza, 'tctoken')).toEqual(expired ? undefined : token)
				expect(getBinaryNodeChildBuffer(stanza, 'cstoken')).toEqual(expired ? expected : undefined)
			} finally {
				await teardown()
			}
		}
	})

	it('skips unknown LIDs, self, groups, bots and device retries', async () => {
		const { sock, relayAndCapture, teardown } = await setupSocket()
		try {
			sock.authState.creds.nctSalt = salt
			sock.serverProps.nctTokenSendEnabled = true
			for (const jid of [PEER_PN, ME_LID_BARE, GROUP_JID, AI_HUB_LID]) {
				expect(getBinaryNodeChildBuffer(await relayAndCapture(jid), 'cstoken')).toBeUndefined()
			}

			const retry = await relayAndCapture(PEER_LID, undefined, { participant: { jid: PEER_LID_DEVICE, count: 1 } })
			expect(getBinaryNodeChildBuffer(retry, 'cstoken')).toBeUndefined()
		} finally {
			await teardown()
		}
	})
})

describe('1:1 send peer_recipient_* attributes (WAWebSendMsgCreateFanoutStanza / WAWebSendMsgCreateDeviceStanza)', () => {
	describe('initial 1:1 fanout sends to @lid', () => {
		it('sets bare peer_recipient_pn when a PN mapping is stored', async () => {
			const { relayAndCapture, teardown } = await setupSocket({
				lidToPn: { [PEER_LID]: PEER_PN }
			})
			try {
				const stanza = await relayAndCapture(PEER_LID)
				expect(stanza.attrs.to).toBe(PEER_LID)
				expect(stanza.attrs.peer_recipient_pn).toBe(PEER_PN)
				expect(stanza.attrs.peer_recipient_lid).toBeUndefined()
				expect(stanza.attrs.peer_recipient_username).toBeUndefined()
				expect(stanza.attrs.recipient_pn).toBeUndefined()
			} finally {
				await teardown()
			}
		})

		it('omits peer_recipient_pn when no PN mapping is stored and performs no USync lookup', async () => {
			const { relayAndCapture, teardown, usyncSpy } = await setupSocket()
			try {
				const stanza = await relayAndCapture(PEER_LID)
				expect(stanza.attrs.to).toBe(PEER_LID)
				expect(stanza.attrs.peer_recipient_pn).toBeUndefined()
				expect(stanza.attrs.peer_recipient_lid).toBeUndefined()
				expect(stanza.attrs.peer_recipient_username).toBeUndefined()
				expect(usyncSpy).not.toHaveBeenCalled()
			} finally {
				await teardown()
			}
		})

		it('sets peer_recipient_username without @ on username-only @lid chats (no PN known)', async () => {
			const { sock, relayAndCapture, teardown } = await setupSocket()
			try {
				sock.learnUsernames([{ id: PEER_LID, username: '@alice_user' }])
				const stanza = await relayAndCapture(PEER_LID)
				expect(stanza.attrs.peer_recipient_pn).toBeUndefined()
				expect(stanza.attrs.peer_recipient_username).toBe('alice_user')
			} finally {
				await teardown()
			}
		})

		it('sets both peer_recipient_pn and peer_recipient_username when both are known', async () => {
			const { sock, relayAndCapture, teardown } = await setupSocket({
				lidToPn: { [PEER_LID]: PEER_PN }
			})
			try {
				sock.learnUsernames([{ id: PEER_LID, username: 'alice_user' }])
				const stanza = await relayAndCapture(PEER_LID)
				expect(stanza.attrs.peer_recipient_pn).toBe(PEER_PN)
				expect(stanza.attrs.peer_recipient_username).toBe('alice_user')
			} finally {
				await teardown()
			}
		})

		it('omits peer_recipient_username when username_contact_display (AB prop 4746) is false', async () => {
			const { sock, relayAndCapture, teardown } = await setupSocket({
				lidToPn: { [PEER_LID]: PEER_PN },
				usernameContactDisplay: false
			})
			try {
				sock.learnUsernames([{ id: PEER_LID, username: 'alice_user' }])
				const stanza = await relayAndCapture(PEER_LID)
				expect(stanza.attrs.peer_recipient_pn).toBe(PEER_PN)
				expect(stanza.attrs.peer_recipient_username).toBeUndefined()
			} finally {
				await teardown()
			}
		})

		it('omits peer_recipient_username after the username is cleared', async () => {
			const { sock, relayAndCapture, teardown } = await setupSocket()
			try {
				sock.learnUsernames([{ id: PEER_LID, username: 'alice_user' }])
				sock.learnUsernames([{ id: PEER_LID, username: null }])
				const stanza = await relayAndCapture(PEER_LID)
				expect(stanza.attrs.peer_recipient_username).toBeUndefined()
			} finally {
				await teardown()
			}
		})

		it('does not attach peer_recipient_pn when caller explicitly supplies recipient_pn', async () => {
			const { relayAndCapture, teardown } = await setupSocket({
				lidToPn: { [PEER_LID]: PEER_PN }
			})
			try {
				const stanza = await relayAndCapture(
					PEER_LID,
					{ conversation: 'ctwa' },
					{
						additionalAttributes: { recipient_pn: PEER_PN }
					}
				)
				expect(stanza.attrs.recipient_pn).toBe(PEER_PN)
				expect(stanza.attrs.peer_recipient_pn).toBeUndefined()
			} finally {
				await teardown()
			}
		})
	})

	describe('initial 1:1 fanout sends to PN (@s.whatsapp.net)', () => {
		it('sets bare peer_recipient_lid when a LID mapping is stored without USync', async () => {
			const { relayAndCapture, teardown, usyncSpy, getLIDForPNSpy } = await setupSocket({
				lidToPn: { [PEER_LID]: PEER_PN }
			})
			try {
				const stanza = await relayAndCapture(PEER_PN)
				expect(stanza.attrs.to).toBe(PEER_PN)
				expect(stanza.attrs.peer_recipient_lid).toBe(PEER_LID)
				expect(stanza.attrs.peer_recipient_pn).toBeUndefined()
				expect(stanza.attrs.peer_recipient_username).toBeUndefined()
				expect(getLIDForPNSpy()).toHaveBeenCalledWith(PEER_PN, { useUSync: false })
				expect(usyncSpy).not.toHaveBeenCalled()
			} finally {
				await teardown()
			}
		})

		it('sets peer_recipient_lid for the @c.us form of a PN', async () => {
			const { sock, relayAndCapture, teardown } = await setupSocket({ lidToPn: { [PEER_LID]: PEER_PN } })
			const legacyJid = PEER_PN.replace('@s.whatsapp.net', '@c.us')
			try {
				await sock.userDevicesCache.set(legacyJid, [{ user: '5511888888888', server: 's.whatsapp.net', device: 0 }])
				const stanza = await relayAndCapture(legacyJid)
				expect(stanza.attrs.peer_recipient_lid).toBe(PEER_LID)
			} finally {
				await teardown()
			}
		})

		it('omits peer_recipient_lid when no LID mapping is stored and queries with useUSync: false', async () => {
			const { relayAndCapture, teardown, getLIDForPNSpy } = await setupSocket()
			try {
				const stanza = await relayAndCapture(PEER_PN)
				expect(stanza.attrs.to).toBe(PEER_PN)
				expect(stanza.attrs.peer_recipient_lid).toBeUndefined()
				expect(getLIDForPNSpy()).toHaveBeenCalledWith(PEER_PN, { useUSync: false })
			} finally {
				await teardown()
			}
		})
	})

	describe('self-chat 1:1 sends', () => {
		it('resolves own PN and username when sending to own @lid without a stored mapping', async () => {
			const { relayAndCapture, teardown } = await setupSocket({ meUsername: 'my_handle' })
			try {
				const stanza = await relayAndCapture(ME_LID_BARE)
				expect(stanza.attrs.peer_recipient_pn).toBe(ME_PN_BARE)
				expect(stanza.attrs.peer_recipient_username).toBe('my_handle')
			} finally {
				await teardown()
			}
		})

		it('uses the current own username, not one learned earlier', async () => {
			const { sock, relayAndCapture, teardown } = await setupSocket({ meUsername: 'new_handle' })
			try {
				sock.learnUsernames([{ id: ME_LID_BARE, username: 'old_handle' }])
				expect((await relayAndCapture(ME_LID_BARE)).attrs.peer_recipient_username).toBe('new_handle')

				sock.authState.creds.me!.username = undefined
				expect((await relayAndCapture(ME_LID_BARE)).attrs.peer_recipient_username).toBeUndefined()
			} finally {
				await teardown()
			}
		})

		it('resolves own LID when sending to own PN without a stored mapping', async () => {
			const { relayAndCapture, teardown } = await setupSocket()
			try {
				const stanza = await relayAndCapture(ME_PN_BARE)
				expect(stanza.attrs.peer_recipient_lid).toBe(ME_LID_BARE)
				expect(stanza.attrs.peer_recipient_pn).toBeUndefined()
			} finally {
				await teardown()
			}
		})
	})

	describe('1:1 retry resends (WAWebSendMsgCreateDeviceStanza)', () => {
		it.each([
			['own LID device', OWN_OTHER_LID_DEVICE],
			['own PN device', OWN_OTHER_PN_DEVICE]
		])('sets peer_recipient_pn and peer_recipient_username on @lid resend to %s', async (_, deviceJid) => {
			const { sock, relayAndCapture, teardown } = await setupSocket({
				lidToPn: { [PEER_LID]: PEER_PN }
			})
			try {
				sock.learnUsernames([{ id: PEER_LID, username: 'alice_user' }])
				const stanza = await relayAndCapture(
					PEER_LID,
					{ conversation: 'retry' },
					{
						participant: { jid: deviceJid, count: 1 }
					}
				)
				expect(stanza.attrs.to).toBe(deviceJid)
				expect(stanza.attrs.recipient).toBe(PEER_LID)
				expect(stanza.attrs.peer_recipient_pn).toBe(PEER_PN)
				expect(stanza.attrs.peer_recipient_username).toBe('alice_user')
			} finally {
				await teardown()
			}
		})

		it('sets peer_recipient_lid on PN resend to own device without triggering USync', async () => {
			const { relayAndCapture, teardown, usyncSpy } = await setupSocket({
				lidToPn: { [PEER_LID]: PEER_PN }
			})
			try {
				const stanza = await relayAndCapture(
					PEER_PN,
					{ conversation: 'retry' },
					{
						participant: { jid: OWN_OTHER_PN_DEVICE, count: 1 }
					}
				)
				expect(stanza.attrs.to).toBe(OWN_OTHER_PN_DEVICE)
				expect(stanza.attrs.recipient).toBe(PEER_PN)
				expect(stanza.attrs.peer_recipient_lid).toBe(PEER_LID)
				expect(stanza.attrs.peer_recipient_pn).toBeUndefined()
				expect(usyncSpy).not.toHaveBeenCalled()
			} finally {
				await teardown()
			}
		})

		it('omits peer_recipient_lid on PN resend to own device when unmapped and triggers no USync', async () => {
			const { relayAndCapture, teardown, usyncSpy } = await setupSocket()
			try {
				const stanza = await relayAndCapture(
					PEER_PN,
					{ conversation: 'retry' },
					{
						participant: { jid: OWN_OTHER_PN_DEVICE, count: 1 }
					}
				)
				expect(stanza.attrs.peer_recipient_lid).toBeUndefined()
				expect(usyncSpy).not.toHaveBeenCalled()
			} finally {
				await teardown()
			}
		})

		it('omits all peer_recipient_* attributes on resend to the remote peer device', async () => {
			const { sock, relayAndCapture, teardown } = await setupSocket({
				lidToPn: { [PEER_LID]: PEER_PN }
			})
			try {
				sock.learnUsernames([{ id: PEER_LID, username: 'alice_user' }])
				const lidResend = await relayAndCapture(
					PEER_LID,
					{ conversation: 'retry' },
					{
						participant: { jid: PEER_LID_DEVICE, count: 1 }
					}
				)
				expect(lidResend.attrs.to).toBe(PEER_LID_DEVICE)
				expect(lidResend.attrs.peer_recipient_pn).toBeUndefined()
				expect(lidResend.attrs.peer_recipient_lid).toBeUndefined()
				expect(lidResend.attrs.peer_recipient_username).toBeUndefined()

				const pnResend = await relayAndCapture(
					PEER_PN,
					{ conversation: 'retry' },
					{
						participant: { jid: PEER_PN_DEVICE, count: 1 }
					}
				)
				expect(pnResend.attrs.to).toBe(PEER_PN_DEVICE)
				expect(pnResend.attrs.peer_recipient_pn).toBeUndefined()
				expect(pnResend.attrs.peer_recipient_lid).toBeUndefined()
				expect(pnResend.attrs.peer_recipient_username).toBeUndefined()
			} finally {
				await teardown()
			}
		})
	})

	describe('excluded destinations', () => {
		it('omits peer_recipient_* on group sends, peer control messages, bots, AiHub, and PSA', async () => {
			const { sock, relayAndCapture, teardown } = await setupSocket({
				lidToPn: { [PEER_LID]: PEER_PN, [AI_HUB_LID]: '5511000000001@s.whatsapp.net' }
			})
			try {
				sock.learnUsernames([{ id: AI_HUB_LID, username: 'aihub' }])

				const groupStanza = await relayAndCapture(GROUP_JID)
				expect(groupStanza.attrs.peer_recipient_pn).toBeUndefined()
				expect(groupStanza.attrs.peer_recipient_lid).toBeUndefined()
				expect(groupStanza.attrs.peer_recipient_username).toBeUndefined()

				const peerCtrlStanza = await relayAndCapture(
					ME_PN_BARE,
					{ conversation: 'ctrl' },
					{
						additionalAttributes: { category: 'peer' }
					}
				)
				expect(peerCtrlStanza.attrs.peer_recipient_lid).toBeUndefined()
				expect(peerCtrlStanza.attrs.peer_recipient_pn).toBeUndefined()

				const botStanza = await relayAndCapture(BOT_PN)
				expect(botStanza.attrs.peer_recipient_lid).toBeUndefined()

				const aiHubStanza = await relayAndCapture(AI_HUB_LID)
				expect(aiHubStanza.attrs.peer_recipient_pn).toBeUndefined()
				expect(aiHubStanza.attrs.peer_recipient_username).toBeUndefined()

				const psaStanza = await relayAndCapture(PSA_JID)
				expect(psaStanza.attrs.peer_recipient_lid).toBeUndefined()
			} finally {
				await teardown()
			}
		})
	})
})

describe('tctoken issuance after a 1:1 send', () => {
	it('reads the stored entry once when no token is due', async () => {
		const { relayAndCapture, teardown, tcTokenReads } = await setupSocket({ lidToPn: { [PEER_LID]: PEER_PN } })
		try {
			await relayAndCapture(PEER_PN)
			await new Promise(resolve => setTimeout(resolve, 20))
			expect(tcTokenReads).toEqual([PEER_LID])
		} finally {
			await teardown()
		}
	})

	it('looks again when a token becomes due during the lookup', async () => {
		const { ws, relayAndCapture, teardown, tcTokenReads, getLIDForPNSpy } = await setupSocket({
			lidToPn: { [PEER_LID]: PEER_PN }
		})
		const now = Date.now.bind(Date)
		let later = 0
		const clock = jest.spyOn(Date, 'now').mockImplementation(() => now() + later)
		try {
			let sent = false
			getLIDForPNSpy().mockImplementation(async () => {
				if (sent) later = 8 * 24 * 60 * 60 * 1000
				return PEER_LID
			})
			ws.onSend = () => {
				sent = true
			}

			await relayAndCapture(PEER_PN)
			await new Promise(resolve => setTimeout(resolve, 20))
			expect(tcTokenReads).toEqual([PEER_LID, PEER_LID])
		} finally {
			clock.mockRestore()
			await teardown()
		}
	})

	it.each([
		['no token was sent before', null],
		['the entry of the phone number is recent', undefined]
	])('uses the LID learned while the message was sent (%s)', async (_, tcTokenSentAt) => {
		const { ws, relayAndCapture, teardown, tcTokenReads, getLIDForPNSpy } = await setupSocket({ tcTokenSentAt })
		try {
			let known = false
			getLIDForPNSpy().mockImplementation(async () => (known ? PEER_LID : null))
			ws.onSend = () => {
				known = true
			}

			await relayAndCapture(PEER_PN)
			await new Promise(resolve => setTimeout(resolve, 20))
			expect(tcTokenReads).toEqual([PEER_PN, PEER_LID])
		} finally {
			await teardown()
		}
	})
})
