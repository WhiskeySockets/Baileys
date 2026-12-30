import { jest } from '@jest/globals'
import { EventEmitter } from 'node:events'
import P from 'pino'
import { proto } from '../../../WAProto/index.js'
import { makeEventBuffer } from '../../Utils/event-buffer'
import { unpadRandomMax16 } from '../../Utils/generics'
import { type BinaryNode, getBinaryNodeChild, getBinaryNodeChildBuffer, getBinaryNodeChildren } from '../../WABinary'

const ME_PN = '11111111111:1@s.whatsapp.net'
const ME_LID = '100000000001:1@lid'
const POSTER_PN = '22222222222@s.whatsapp.net'
const POSTER_LID = '200000000002@lid'
const UNMAPPED_PN = '33333333333@s.whatsapp.net'

const sendNode = jest.fn<(node: BinaryNode) => Promise<void>>()
const encryptMessage =
	jest.fn<({ jid, data }: { jid: string; data: Uint8Array }) => Promise<{ type: string; ciphertext: Uint8Array }>>()
const encryptGroupMessage =
	jest.fn<
		({ data }: { data: Uint8Array }) => Promise<{ ciphertext: Uint8Array; senderKeyDistributionMessage: Uint8Array }>
	>()
const hasSenderKey = jest.fn<() => Promise<boolean>>()
const getSenderKeyDistributionMessage = jest.fn<() => Promise<Uint8Array>>()
const getLIDForPN = jest.fn<(pn: string) => Promise<string | null>>()
const registerConnectionEndHandler = jest.fn<(handler: () => void) => void>()
const registerSocketEndHandler = jest.fn<(handler: () => void) => void>()

jest.unstable_mockModule('../../Socket/newsletter', () => ({
	makeNewsletterSocket: () => ({
		authState: {
			creds: {
				me: { id: ME_PN, lid: ME_LID },
				account: {
					details: Buffer.from([1]),
					accountSignatureKey: Buffer.from([2]),
					accountSignature: Buffer.from([3]),
					deviceSignature: Buffer.from([4])
				}
			},
			keys: {
				get: async () => ({}),
				set: async () => {},
				transaction: async <T>(work: () => Promise<T>) => work()
			}
		},
		groupMetadata: async () => ({ addressingMode: 'lid', participants: [] }),
		signalRepository: {
			lidMapping: {
				getLIDForPN,
				getLIDsForPNs: async () => [],
				storeLIDPNMappings: async () => {}
			},
			validateSession: async () => ({ exists: true }),
			encryptMessage,
			encryptGroupMessage,
			hasSenderKey,
			getSenderKeyDistributionMessage
		},
		serverProps: {},
		ev: makeEventBuffer(P({ level: 'silent' })),
		ws: new EventEmitter(),
		registerSocketEndHandler,
		registerConnectionEndHandler,
		sendNode,
		query: jest.fn(),
		messageSecretStore: { remember: jest.fn(), get: async () => undefined, forget: jest.fn() }
	})
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { makeMessagesRecvSocket } = await import('../../Socket/messages-recv')

const decodeEncrypted = (enc: BinaryNode | undefined) =>
	proto.Message.decode(unpadRandomMax16(enc?.content as Uint8Array))

describe('status reactions (status@broadcast)', () => {
	let sock: ReturnType<typeof makeMessagesRecvSocket>

	beforeEach(async () => {
		sendNode.mockResolvedValue(undefined)
		encryptMessage.mockImplementation(async ({ data }) => ({ type: 'msg', ciphertext: data }))
		encryptGroupMessage.mockImplementation(async ({ data }) => ({
			ciphertext: data,
			senderKeyDistributionMessage: Buffer.from([9, 9])
		}))
		hasSenderKey.mockResolvedValue(true)
		getSenderKeyDistributionMessage.mockResolvedValue(Buffer.from([9, 9]))
		getLIDForPN.mockImplementation(async pn => (pn === POSTER_PN ? POSTER_LID : null))

		sock = makeMessagesRecvSocket({
			...DEFAULT_CONNECTION_CONFIG,
			emitOwnEvents: false,
			logger: P({ level: 'silent' })
		})

		await sock.userDevicesCache.set('100000000001@lid', [
			{ user: '100000000001', device: 0, server: 'lid' },
			{ user: '100000000001', device: 1, server: 'lid' },
			{ user: '100000000001', device: 2, server: 'lid' }
		])
		await sock.userDevicesCache.set('200000000002@lid', [
			{ user: '200000000002', device: 0, server: 'lid' },
			{ user: '200000000002', device: 3, server: 'lid' },
			{ user: '200000000002', device: 99, server: 'hosted.lid' }
		])
		await sock.userDevicesCache.set('33333333333@s.whatsapp.net', [
			{ user: '33333333333', device: 0, server: 's.whatsapp.net' }
		])
	})

	afterEach(() => {
		for (const [cleanup] of registerSocketEndHandler.mock.calls) cleanup()
		jest.resetAllMocks()
		jest.restoreAllMocks()
	})

	it('sends a status like pairwise to the poster and own other devices with empty skmsg and add_on meta', async () => {
		const statusKey = {
			remoteJid: 'status@broadcast',
			fromMe: false,
			id: 'STATUS_1',
			participant: '200000000002:3@lid'
		}

		await sock.sendMessage('status@broadcast', {
			react: { text: '\u{1F49A}', key: statusKey }
		})

		expect(encryptGroupMessage).not.toHaveBeenCalled()
		expect(sendNode).toHaveBeenCalledTimes(1)

		const stanza = sendNode.mock.calls[0]![0]
		expect(stanza.tag).toBe('message')
		expect(stanza.attrs).toMatchObject({ to: 'status@broadcast', type: 'reaction' })
		expect(stanza.attrs.edit).toBeUndefined()
		expect(stanza.attrs.phash).toBeUndefined()

		// Empty skmsg <enc> matching WAWebSendMsgCreateFanoutStanza / WAWebStatusPublishRequestArgs
		const topEnc = getBinaryNodeChild(stanza, 'enc')
		expect(topEnc).toEqual({ tag: 'enc', attrs: { v: '2', type: 'skmsg' } })
		expect(getBinaryNodeChildBuffer(stanza, 'enc')).toBeUndefined()

		// <meta content_type="add_on"/>
		expect(getBinaryNodeChild(stanza, 'meta')?.attrs).toEqual({ content_type: 'add_on' })

		// Pairwise <participants>: poster non-hosted devices + own other devices (not self device 1, not hosted 99)
		const toNodes = getBinaryNodeChildren(getBinaryNodeChild(stanza, 'participants'), 'to')
		const toJids = toNodes.map(n => n.attrs.jid).sort()
		expect(toJids).toEqual(['100000000001:2@lid', '100000000001@lid', '200000000002:3@lid', '200000000002@lid'])

		// Poster devices receive plain ReactionMessage with normalized participant (no :3 device suffix)
		const posterEnc = getBinaryNodeChild(
			toNodes.find(n => n.attrs.jid === '200000000002@lid'),
			'enc'
		)
		expect(posterEnc?.attrs).toEqual({ v: '2', type: 'msg', 'decrypt-fail': 'hide' })
		const posterPayload = decodeEncrypted(posterEnc)
		expect(posterPayload.senderKeyDistributionMessage).toBeNull()
		expect(posterPayload.deviceSentMessage).toBeNull()
		expect(posterPayload.reactionMessage?.text).toBe('\u{1F49A}')
		expect(posterPayload.reactionMessage?.key).toMatchObject({
			remoteJid: 'status@broadcast',
			fromMe: false,
			id: 'STATUS_1',
			participant: POSTER_LID
		})
		// Caller's key object must not be mutated
		expect(statusKey.participant).toBe('200000000002:3@lid')

		// Own other devices receive DeviceSentMessage targeting status@broadcast
		const ownEnc = getBinaryNodeChild(
			toNodes.find(n => n.attrs.jid === '100000000001@lid'),
			'enc'
		)
		expect(ownEnc?.attrs).toEqual({ v: '2', type: 'msg', 'decrypt-fail': 'hide' })
		const ownPayload = decodeEncrypted(ownEnc)
		expect(ownPayload.deviceSentMessage?.destinationJid).toBe('status@broadcast')
		expect(ownPayload.deviceSentMessage?.message?.reactionMessage?.text).toBe('\u{1F49A}')
	})

	it('resolves a PN participant to its LID for fanout and falls back to PN when unmapped', async () => {
		await sock.sendMessage('status@broadcast', {
			react: {
				text: '\u{1F49A}',
				key: { remoteJid: 'status@broadcast', fromMe: false, id: 'STATUS_PN', participant: POSTER_PN }
			}
		})

		const mappedToJids = getBinaryNodeChildren(getBinaryNodeChild(sendNode.mock.calls[0]![0], 'participants'), 'to')
			.map(n => n.attrs.jid)
			.sort()
		expect(mappedToJids).toEqual(['100000000001:2@lid', '100000000001@lid', '200000000002:3@lid', '200000000002@lid'])

		await sock.sendMessage('status@broadcast', {
			react: {
				text: '',
				key: { remoteJid: 'status@broadcast', fromMe: false, id: 'STATUS_UNMAPPED', participant: UNMAPPED_PN }
			}
		})

		const unmappedStanza = sendNode.mock.calls[1]![0]
		expect(unmappedStanza.attrs.edit).toBe('7')
		const unmappedToJids = getBinaryNodeChildren(getBinaryNodeChild(unmappedStanza, 'participants'), 'to')
			.map(n => n.attrs.jid)
			.sort()
		expect(unmappedToJids).toEqual(['100000000001:2@lid', '100000000001@lid', '33333333333@s.whatsapp.net'])
	})

	it('includes device-identity when any pairwise encryption produces a pkmsg', async () => {
		encryptMessage.mockImplementation(async ({ jid, data }) => ({
			type: jid === '200000000002@lid' ? 'pkmsg' : 'msg',
			ciphertext: data
		}))

		await sock.sendMessage('status@broadcast', {
			react: {
				text: '\u{1F49A}',
				key: { remoteJid: 'status@broadcast', fromMe: false, id: 'STATUS_PK', participant: POSTER_LID }
			}
		})

		expect(getBinaryNodeChild(sendNode.mock.calls[0]![0], 'device-identity')).toBeDefined()
	})

	it('targets only own other devices when reacting to own status', async () => {
		await sock.sendMessage('status@broadcast', {
			react: {
				text: '\u{1F49A}',
				key: { remoteJid: 'status@broadcast', fromMe: true, id: 'MY_STATUS_1' }
			}
		})

		const stanza = sendNode.mock.calls[0]![0]
		const toJids = getBinaryNodeChildren(getBinaryNodeChild(stanza, 'participants'), 'to')
			.map(n => n.attrs.jid)
			.sort()
		expect(toJids).toEqual(['100000000001:2@lid', '100000000001@lid'])
	})

	it('falls back to statusJidList if key.participant is omitted and rejects when no target is available', async () => {
		await sock.sendMessage(
			'status@broadcast',
			{ react: { text: '\u{1F49A}', key: { remoteJid: 'status@broadcast', fromMe: false, id: 'STATUS_2' } } },
			{ statusJidList: [POSTER_PN] }
		)

		const toJids = getBinaryNodeChildren(getBinaryNodeChild(sendNode.mock.calls[0]![0], 'participants'), 'to')
			.map(n => n.attrs.jid)
			.sort()
		expect(toJids).toEqual(['100000000001:2@lid', '100000000001@lid', '200000000002:3@lid', '200000000002@lid'])

		await expect(
			sock.sendMessage('status@broadcast', {
				react: { text: '\u{1F49A}', key: { remoteJid: 'status@broadcast', fromMe: false, id: 'STATUS_3' } }
			})
		).rejects.toMatchObject({ output: { statusCode: 400 } })
	})

	it('resends a status reaction retry directly to status@broadcast with participant and no SKDM', async () => {
		const reactionMsg: proto.IMessage = {
			reactionMessage: {
				key: { remoteJid: 'status@broadcast', fromMe: false, id: 'STATUS_1', participant: POSTER_LID },
				text: '\u{1F49A}',
				senderTimestampMs: 1_700_000_000_000
			}
		}

		await sock.relayMessage('status@broadcast', reactionMsg, {
			messageId: 'REACT_1',
			participant: { jid: '200000000002:0@lid', count: 1 }
		})

		expect(getSenderKeyDistributionMessage).not.toHaveBeenCalled()
		const stanza = sendNode.mock.calls[0]![0]
		expect(stanza.attrs).toMatchObject({
			id: 'REACT_1',
			to: 'status@broadcast',
			participant: '200000000002:0@lid',
			type: 'reaction'
		})
		expect(getBinaryNodeChild(stanza, 'meta')?.attrs).toEqual({ content_type: 'add_on' })
		const enc = getBinaryNodeChild(stanza, 'enc')
		expect(enc?.attrs).toEqual({ v: '2', type: 'msg', count: '1', 'decrypt-fail': 'hide' })
		const payload = decodeEncrypted(enc)
		expect(payload.senderKeyDistributionMessage).toBeNull()
		expect(payload.reactionMessage?.text).toBe('\u{1F49A}')
	})
})
