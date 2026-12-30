import { jest } from '@jest/globals'
import { EventEmitter } from 'node:events'
import P from 'pino'
import { proto } from '../../../WAProto/index.js'
import { makeEventBuffer } from '../../Utils/event-buffer'
import { unpadRandomMax16 } from '../../Utils/generics'
import { type BinaryNode, getBinaryNodeChild, getBinaryNodeChildBuffer } from '../../WABinary'

const ME_PN = '11111111111:1@s.whatsapp.net'
const ME_LID = '100000000001:1@lid'
const VIEWER_LID = '200000000002@lid'
const AUTHOR_LID_DEVICE = '300000000003:4@lid'
const AUTHOR_LID = '300000000003@lid'
const GROUP_LID = '120363000000001@g.us'
const GROUP_PN = '120363000000002@g.us'

const sendNode = jest.fn<(node: BinaryNode) => Promise<void>>()
const encryptMessage =
	jest.fn<({ jid, data }: { jid: string; data: Uint8Array }) => Promise<{ type: string; ciphertext: Uint8Array }>>()
const encryptGroupMessage =
	jest.fn<
		({ data }: { data: Uint8Array }) => Promise<{ ciphertext: Uint8Array; senderKeyDistributionMessage: Uint8Array }>
	>()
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
		groupMetadata: async (jid: string) => ({
			addressingMode: jid === GROUP_PN ? 'pn' : 'lid',
			participants: [{ id: jid === GROUP_PN ? '22222222222@s.whatsapp.net' : VIEWER_LID }]
		}),
		signalRepository: {
			lidMapping: {
				getLIDForPN: async () => null,
				getLIDsForPNs: async () => [],
				storeLIDPNMappings: async () => {}
			},
			validateSession: async () => ({ exists: true }),
			encryptMessage,
			encryptGroupMessage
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

const decodeGroupPayload = (node: BinaryNode | undefined) =>
	proto.Message.decode(unpadRandomMax16(getBinaryNodeChildBuffer(node, 'enc')!))

describe('status and group revoke keys & reaction removal edit attr', () => {
	let sock: ReturnType<typeof makeMessagesRecvSocket>

	beforeEach(async () => {
		sendNode.mockResolvedValue(undefined)
		encryptMessage.mockImplementation(async ({ data }) => ({ type: 'msg', ciphertext: data }))
		encryptGroupMessage.mockImplementation(async ({ data }) => ({
			ciphertext: data,
			senderKeyDistributionMessage: Buffer.from([5, 6])
		}))

		sock = makeMessagesRecvSocket({
			...DEFAULT_CONNECTION_CONFIG,
			emitOwnEvents: false,
			logger: P({ level: 'silent' })
		})

		await sock.userDevicesCache.set('100000000001@lid', [
			{ user: '100000000001', device: 0, server: 'lid' },
			{ user: '100000000001', device: 1, server: 'lid' }
		])
		await sock.userDevicesCache.set(VIEWER_LID, [{ user: '200000000002', device: 0, server: 'lid' }])
		await sock.userDevicesCache.set('22222222222@s.whatsapp.net', [
			{ user: '22222222222', device: 0, server: 's.whatsapp.net' }
		])
	})

	afterEach(() => {
		for (const [cleanup] of registerSocketEndHandler.mock.calls) cleanup()
		jest.resetAllMocks()
		jest.restoreAllMocks()
	})

	it('populates normalized own LID participant and remoteJid in status@broadcast revoke key', async () => {
		const posted = await sock.sendMessage('status@broadcast', { text: 'temp status' }, { statusJidList: [VIEWER_LID] })
		const originalParticipant = posted!.key.participant
		sendNode.mockClear()

		await sock.sendMessage('status@broadcast', { delete: posted!.key }, { statusJidList: [VIEWER_LID] })

		const stanza = sendNode.mock.calls[0]![0]
		expect(stanza.attrs).toMatchObject({ to: 'status@broadcast', type: 'text', edit: '7' })

		const payload = decodeGroupPayload(stanza)
		expect(payload.protocolMessage?.type).toBe(proto.Message.ProtocolMessage.Type.REVOKE)
		expect(payload.protocolMessage?.key).toMatchObject({
			remoteJid: 'status@broadcast',
			fromMe: true,
			id: posted!.key.id,
			participant: '100000000001@lid'
		})
		// Caller's key object must not be mutated
		expect(posted!.key.participant).toBe(originalParticipant)
	})

	it('sets edit="8" and normalizes remoteJid/participant on group admin delete when remoteJid is omitted', async () => {
		const targetKey = { fromMe: false, id: 'GS_ADMIN_1', participant: AUTHOR_LID_DEVICE }
		await sock.sendMessage(GROUP_LID, { delete: targetKey }, { groupStatus: true })

		const stanza = sendNode.mock.calls[0]![0]
		expect(stanza.attrs).toMatchObject({ to: GROUP_LID, type: 'text', edit: '8', addressing_mode: 'lid' })
		expect(getBinaryNodeChild(stanza, 'meta')?.attrs).toEqual({ is_group_status: 'true' })

		const payload = decodeGroupPayload(stanza)
		expect(payload.protocolMessage?.key).toMatchObject({
			remoteJid: GROUP_LID,
			fromMe: false,
			id: 'GS_ADMIN_1',
			participant: AUTHOR_LID
		})
		expect(targetKey.participant).toBe(AUTHOR_LID_DEVICE)
	})

	it('populates addressing-mode-matched own participant on own group status delete', async () => {
		const lidKey = { remoteJid: GROUP_LID, fromMe: true, id: 'GS_OWN_LID' }
		await sock.sendMessage(GROUP_LID, { delete: lidKey }, { groupStatus: true })

		const lidStanza = sendNode.mock.calls[0]![0]
		expect(lidStanza.attrs).toMatchObject({ to: GROUP_LID, edit: '7', addressing_mode: 'lid' })
		expect(decodeGroupPayload(lidStanza).protocolMessage?.key).toMatchObject({
			remoteJid: GROUP_LID,
			fromMe: true,
			id: 'GS_OWN_LID',
			participant: '100000000001@lid'
		})

		const pnKey = { remoteJid: GROUP_PN, fromMe: true, id: 'GS_OWN_PN' }
		await sock.sendMessage(GROUP_PN, { delete: pnKey }, { groupStatus: true })

		const pnStanza = sendNode.mock.calls[1]![0]
		expect(pnStanza.attrs).toMatchObject({ to: GROUP_PN, edit: '7', addressing_mode: 'pn' })
		expect(decodeGroupPayload(pnStanza).protocolMessage?.key).toMatchObject({
			remoteJid: GROUP_PN,
			fromMe: true,
			id: 'GS_OWN_PN',
			participant: '11111111111@s.whatsapp.net'
		})
	})

	it('sets edit="7" when removing a status reaction or group status reaction', async () => {
		await sock.sendMessage('status@broadcast', {
			react: {
				text: '',
				key: { remoteJid: 'status@broadcast', fromMe: false, id: 'STATUS_1', participant: VIEWER_LID }
			}
		})
		expect(sendNode.mock.calls[0]![0].attrs).toMatchObject({
			to: 'status@broadcast',
			type: 'reaction',
			edit: '7'
		})

		await sock.sendMessage(
			GROUP_LID,
			{
				react: {
					text: '',
					key: { fromMe: false, id: 'GS_1', participant: AUTHOR_LID_DEVICE }
				}
			},
			{ groupStatus: true }
		)
		const groupUnreact = sendNode.mock.calls[1]![0]
		expect(groupUnreact.attrs).toMatchObject({ to: GROUP_LID, type: 'reaction', edit: '7' })
		expect(decodeGroupPayload(groupUnreact).reactionMessage?.key).toMatchObject({
			remoteJid: GROUP_LID,
			fromMe: false,
			id: 'GS_1',
			participant: AUTHOR_LID
		})
	})
})
