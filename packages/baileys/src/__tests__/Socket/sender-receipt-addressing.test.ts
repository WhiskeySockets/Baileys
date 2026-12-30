import { jest } from '@jest/globals'
import { proto } from 'protococktail'
import { AbstractSocketClient } from '../../Socket/Client/types'
import { type BinaryNode, decodeBinaryNode } from '../../WABinary'

let sent: BinaryNode[] = []

class FakeSocketClient extends AbstractSocketClient {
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
		if (typeof data === 'string') cb?.()
		else
			void decodeBinaryNode(Buffer.from(data))
				.then(node => {
					sent.push(node)
					cb?.()
				})
				.catch(error => cb?.(error))
		return true
	}
}

jest.unstable_mockModule('../../Utils/noise-handler', () => ({
	verifyNoiseCertificateChain: () => {},
	makeNoiseHandler: () => ({ encodeFrame: (data: Uint8Array) => data })
}))
jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { unixTimestampSeconds } = await import('../../Utils')
const { makeSession } = await import('../TestUtils/session')

const ME_PN_DEVICE = '15550000001:2@s.whatsapp.net'
const ME_PN_COMPANION = '15550000001:1@s.whatsapp.net'
const ME_LID_DEVICE = '100000000000001:2@lid'
const ME_LID_COMPANION = '100000000000001:1@lid'

const plaintextContent = (): BinaryNode[] => [
	{
		tag: 'plaintext',
		attrs: {},
		content: proto.Message.encode({ conversation: 'hello' }).finish()
	}
]

const deliverMessage = async (attrs: Record<string, string>) => {
	sent = []
	const { state, clear } = await makeSession()
	state.creds.me = { id: ME_PN_COMPANION, lid: ME_LID_COMPANION, name: 'Test User' }
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		logger: DEFAULT_CONNECTION_CONFIG.logger.child({}),
		auth: state,
		markOnlineOnConnect: false,
		defaultQueryTimeoutMs: 200
	})
	try {
		await sock.signalRepository.lidMapping.storeLIDPNMappings([{ lid: ME_LID_COMPANION, pn: ME_PN_COMPANION }])
		const [handle] = sock.ws.listeners('CB:message')
		if (!handle) throw new Error('Missing message handler')
		await handle({
			tag: 'message',
			attrs: { type: 'text', t: String(unixTimestampSeconds()), ...attrs },
			content: plaintextContent()
		})
		return sent.filter(node => node.tag === 'receipt' && node.attrs.id === attrs.id)
	} finally {
		await sock.end(undefined)
		await clear()
	}
}

describe('delivery receipts for fromMe messages sent from another device', () => {
	it('addresses 1:1 PN sender receipts to the sending device with recipient set', async () => {
		const receipts = await deliverMessage({
			id: 'pn-1to1',
			from: ME_PN_DEVICE,
			recipient: '15550000002@s.whatsapp.net'
		})

		expect(receipts).toHaveLength(1)
		expect(receipts[0]!.attrs).toEqual({
			id: 'pn-1to1',
			to: ME_PN_DEVICE,
			recipient: '15550000002@s.whatsapp.net',
			type: 'sender'
		})
	})

	it('addresses 1:1 PN note-to-self sender receipts to the sending device with a normalized recipient', async () => {
		const receipts = await deliverMessage({
			id: 'pn-self',
			from: ME_PN_DEVICE
		})

		expect(receipts).toHaveLength(1)
		expect(receipts[0]!.attrs).toEqual({
			id: 'pn-self',
			to: ME_PN_DEVICE,
			recipient: '15550000001@s.whatsapp.net',
			type: 'sender'
		})
	})

	it('addresses 1:1 hosted PN and hosted LID sender receipts to the sending device with recipient set', async () => {
		const hostedPnReceipts = await deliverMessage({
			id: 'hosted-pn-1to1',
			from: ME_PN_DEVICE,
			recipient: '15550000003@hosted'
		})

		expect(hostedPnReceipts).toHaveLength(1)
		expect(hostedPnReceipts[0]!.attrs).toEqual({
			id: 'hosted-pn-1to1',
			to: ME_PN_DEVICE,
			recipient: '15550000003@hosted',
			type: 'sender'
		})

		const hostedLidReceipts = await deliverMessage({
			id: 'hosted-lid-1to1',
			from: ME_LID_DEVICE,
			recipient: '100000000000003@hosted.lid'
		})

		expect(hostedLidReceipts).toHaveLength(1)
		expect(hostedLidReceipts[0]!.attrs).toEqual({
			id: 'hosted-lid-1to1',
			to: ME_LID_DEVICE,
			recipient: '100000000000003@hosted.lid',
			type: 'sender'
		})
	})

	it('preserves 1:1 LID and group sender receipt addressing', async () => {
		const lidReceipts = await deliverMessage({
			id: 'lid-1to1',
			from: ME_LID_DEVICE,
			recipient: '100000000000002@lid'
		})

		expect(lidReceipts).toHaveLength(1)
		expect(lidReceipts[0]!.attrs).toEqual({
			id: 'lid-1to1',
			to: ME_LID_DEVICE,
			recipient: '100000000000002@lid',
			type: 'sender'
		})

		const groupReceipts = await deliverMessage({
			id: 'group-from-me',
			from: '120363000000000000@g.us',
			participant: ME_LID_DEVICE
		})

		expect(groupReceipts).toHaveLength(1)
		expect(groupReceipts[0]!.attrs).toEqual({
			id: 'group-from-me',
			to: '120363000000000000@g.us',
			participant: ME_LID_DEVICE,
			type: 'sender'
		})
	})
})

it("moves the recipient's session before saving their mapping, without asking the server", async () => {
	sent = []
	const { state, clear } = await makeSession()
	state.creds.me = { id: ME_PN_COMPANION, lid: ME_LID_COMPANION, name: 'Test User' }
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		logger: DEFAULT_CONNECTION_CONFIG.logger.child({}),
		auth: state,
		markOnlineOnConnect: false,
		defaultQueryTimeoutMs: 200
	})
	const contactLid = '200000000000001@lid'
	const contactPn = '15550000002@s.whatsapp.net'
	const { signalRepository } = sock
	const store = jest.spyOn(signalRepository.lidMapping, 'storeLIDPNMappings')
	const migrate = jest.spyOn(signalRepository, 'migrateSession').mockRejectedValueOnce(new Error('interrupted'))
	const deliver = async () => {
		const [handle] = sock.ws.listeners('CB:message')
		if (!handle) throw new Error('Missing message handler')
		await handle({
			tag: 'message',
			attrs: {
				id: 'RECIPIENT-ALT',
				type: 'text',
				t: String(unixTimestampSeconds()),
				from: ME_LID_DEVICE,
				recipient: contactLid,
				recipient_pn: contactPn
			},
			content: plaintextContent()
		})
	}

	try {
		await deliver()
		expect(migrate).toHaveBeenCalledWith(contactPn, contactLid)
		expect(store).not.toHaveBeenCalled()

		// the redelivery finishes what the first attempt could not
		await deliver()
		expect(migrate).toHaveBeenCalledTimes(2)
		expect(store).toHaveBeenCalledWith([{ lid: contactLid, pn: contactPn }], { checkConnection: expect.any(Function) })
		expect(sent.filter(node => node.tag === 'iq' && node.attrs.xmlns === 'usync')).toHaveLength(0)
	} finally {
		jest.restoreAllMocks()
		await sock.end(undefined)
		await clear()
	}
})
