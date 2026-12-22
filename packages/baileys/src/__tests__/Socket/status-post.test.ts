import { jest } from '@jest/globals'
import { EventEmitter } from 'node:events'
import P from 'pino'
import { proto } from '../../../WAProto/index.js'
import { type BinaryNode, getBinaryNodeChild, getBinaryNodeChildren } from '../../WABinary'

const ME_PN = '11111111111:1@s.whatsapp.net'
const ME_LID = '100000000001:1@lid'
const VIEWER_PN = '22222222222@s.whatsapp.net'
const VIEWER_LID = '200000000002@lid'
const GROUP_JID = '120363000000001@g.us'

const sendNode = jest.fn<(node: BinaryNode) => Promise<void>>()
const encryptMessage =
	jest.fn<({ jid, data }: { jid: string; data: Uint8Array }) => Promise<{ type: string; ciphertext: Uint8Array }>>()
const encryptGroupMessage =
	jest.fn<
		({
			group,
			data,
			meId
		}: {
			group: string
			data: Uint8Array
			meId: string
		}) => Promise<{ ciphertext: Uint8Array; senderKeyDistributionMessage: Uint8Array }>
	>()
const getLIDForPN = jest.fn<(pn: string, opts?: { useUSync?: boolean }) => Promise<string | null>>()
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
		groupMetadata: async () => ({
			addressingMode: 'lid',
			participants: [{ id: VIEWER_LID }]
		}),
		signalRepository: {
			lidMapping: {
				getLIDForPN,
				getLIDsForPNs: async () => [],
				storeLIDPNMappings: async () => {}
			},
			validateSession: async () => ({ exists: true }),
			encryptMessage,
			encryptGroupMessage
		},
		serverProps: {},
		ev: new EventEmitter(),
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

describe('status posts (status@broadcast)', () => {
	let sock: ReturnType<typeof makeMessagesRecvSocket>

	beforeEach(async () => {
		sendNode.mockResolvedValue(undefined)
		encryptMessage.mockImplementation(async ({ data }) => ({ type: 'msg', ciphertext: data }))
		encryptGroupMessage.mockImplementation(async ({ data }) => ({
			ciphertext: data,
			senderKeyDistributionMessage: Buffer.from([7, 8, 9])
		}))
		getLIDForPN.mockImplementation(async pn => (pn === VIEWER_PN ? VIEWER_LID : null))

		sock = makeMessagesRecvSocket({
			...DEFAULT_CONNECTION_CONFIG,
			emitOwnEvents: false,
			logger: P({ level: 'silent' })
		})

		await sock.userDevicesCache.set('11111111111@s.whatsapp.net', [
			{ user: '11111111111', device: 0, server: 's.whatsapp.net' },
			{ user: '11111111111', device: 1, server: 's.whatsapp.net' },
			{ user: '11111111111', device: 2, server: 's.whatsapp.net' }
		])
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
			{ user: '33333333333', device: 0, server: 's.whatsapp.net' },
			{ user: '33333333333', device: 2, server: 's.whatsapp.net' }
		])
	})

	afterEach(() => {
		for (const [cleanup] of registerSocketEndHandler.mock.calls) cleanup()
		jest.resetAllMocks()
		jest.restoreAllMocks()
	})

	it('normalizes device-suffixed JIDs and resolves mapped PNs to LID without widening the audience', async () => {
		await sock.sendMessage(
			'status@broadcast',
			{ text: 'hello' },
			{ statusJidList: [ME_PN, '100000000001@lid', '22222222222:3@s.whatsapp.net', '33333333333:2@s.whatsapp.net'] }
		)

		expect(sendNode).toHaveBeenCalledTimes(1)
		const stanza = sendNode.mock.calls[0]![0]
		const toJids = getBinaryNodeChildren(getBinaryNodeChild(stanza, 'participants'), 'to')
			.map(node => node.attrs.jid)
			.sort()

		// ME_PN and our LID are the same person -> primary (:0) and other companion (:2), skipping exact sender device (:1)
		// VIEWER_PN resolved to VIEWER_LID -> :0 and :3 (skipping hosted :99)
		// UNMAPPED_PN normalized -> :0 and :2
		expect(toJids).toEqual([
			'100000000001:2@lid',
			'100000000001@lid',
			'200000000002:3@lid',
			'200000000002@lid',
			'33333333333:2@s.whatsapp.net',
			'33333333333@s.whatsapp.net'
		])
		// Sender key is encrypted under own LID identity
		expect(encryptGroupMessage).toHaveBeenCalledWith(
			expect.objectContaining({ group: 'status@broadcast', meId: ME_LID })
		)
	})

	it('does not copy mediatype onto SKDM <enc> nodes for status or group media posts', async () => {
		const imageMsg: proto.IMessage = {
			imageMessage: {
				url: 'https://mmg.whatsapp.net/img',
				mimetype: 'image/jpeg',
				mediaKey: Buffer.alloc(32, 1),
				fileSha256: Buffer.alloc(32, 2),
				fileEncSha256: Buffer.alloc(32, 3),
				directPath: '/v/t62.7118-24/123'
			}
		}

		await sock.relayMessage('status@broadcast', imageMsg, {
			messageId: 'STATUS_IMG_1',
			statusJidList: [VIEWER_LID]
		})

		const statusStanza = sendNode.mock.calls[0]![0]
		expect(statusStanza.attrs).toMatchObject({ to: 'status@broadcast', type: 'media' })
		expect(getBinaryNodeChild(statusStanza, 'enc')?.attrs).toEqual({
			v: '2',
			type: 'skmsg',
			mediatype: 'image'
		})
		const statusSkdmEncs = getBinaryNodeChildren(getBinaryNodeChild(statusStanza, 'participants'), 'to').map(
			to => getBinaryNodeChild(to, 'enc')?.attrs
		)
		expect(statusSkdmEncs.length).toBeGreaterThan(0)
		for (const attrs of statusSkdmEncs) {
			expect(attrs).toEqual({ v: '2', type: 'msg' })
		}

		await sock.relayMessage(GROUP_JID, imageMsg, { messageId: 'GROUP_IMG_1' })

		const groupStanza = sendNode.mock.calls[1]![0]
		expect(getBinaryNodeChild(groupStanza, 'enc')?.attrs).toEqual({
			v: '2',
			type: 'skmsg',
			mediatype: 'image'
		})
		const groupSkdmEncs = getBinaryNodeChildren(getBinaryNodeChild(groupStanza, 'participants'), 'to').map(
			to => getBinaryNodeChild(to, 'enc')?.attrs
		)
		expect(groupSkdmEncs.length).toBeGreaterThan(0)
		for (const attrs of groupSkdmEncs) {
			expect(attrs).toEqual({ v: '2', type: 'msg' })
		}
	})
})
