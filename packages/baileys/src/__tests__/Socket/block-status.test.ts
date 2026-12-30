import { jest } from '@jest/globals'
import { EventEmitter } from 'node:events'
import P from 'pino'
import { makeEventBuffer } from '../../Utils/event-buffer'
import { type BinaryNode, S_WHATSAPP_NET } from '../../WABinary'

const query = jest.fn<(node: BinaryNode) => Promise<BinaryNode>>()
const getPNForLID = jest.fn<(lid: string) => Promise<string | null>>()
const getLIDForPN = jest.fn<(pn: string) => Promise<string | null>>()
const registerSocketEndHandler = jest.fn<(handler: () => void) => void>()

jest.unstable_mockModule('../../Socket/socket.js', () => ({
	makeSocket: () => ({
		ev: makeEventBuffer(P({ level: 'silent' })),
		ws: new EventEmitter(),
		authState: {
			creds: { me: { id: '11111111111:1@s.whatsapp.net' } },
			keys: { get: async () => ({}), set: async () => {} }
		},
		generateMessageTag: () => 'tag-1',
		sendNode: jest.fn(),
		query,
		signalRepository: { lidMapping: { getLIDForPN, getPNForLID } },
		onUnexpectedError: jest.fn(),
		sendUnifiedSession: jest.fn(),
		registerSocketEndHandler,
		registerConnectionEndHandler: jest.fn(),
		getMediaHost: () => 'mmg.whatsapp.net'
	})
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { makeChatsSocket } = await import('../../Socket/chats')

const LID = '100000000000001@lid'
const PN = '12345678901@s.whatsapp.net'

const blockIq = (attrs: BinaryNode['attrs']): BinaryNode => ({
	tag: 'iq',
	attrs: { xmlns: 'blocklist', to: S_WHATSAPP_NET, type: 'set' },
	content: [{ tag: 'item', attrs }]
})

describe('updateBlockStatus', () => {
	let sock: ReturnType<typeof makeChatsSocket>

	beforeEach(() => {
		sock = makeChatsSocket({ ...DEFAULT_CONNECTION_CONFIG, logger: P({ level: 'silent' }) })
		query.mockResolvedValue({ tag: 'iq', attrs: { type: 'result' } })
		getPNForLID.mockResolvedValue(null)
		getLIDForPN.mockResolvedValue(null)
	})

	afterEach(() => {
		for (const [cleanup] of registerSocketEndHandler.mock.calls) cleanup()
		jest.resetAllMocks()
	})

	it('blocks a LID with its phone number when it is known', async () => {
		getPNForLID.mockResolvedValue('12345678901:3@s.whatsapp.net')

		await sock.updateBlockStatus('100000000000001:3@lid', 'block')

		expect(query.mock.calls).toEqual([[blockIq({ action: 'block', jid: LID, pn_jid: PN })]])
	})

	it('names the username when only that is known', async () => {
		sock.learnUsernames([{ id: LID, username: 'example.name' }])

		await sock.updateBlockStatus(LID, 'block')

		expect(query.mock.calls).toEqual([[blockIq({ action: 'block', jid: LID, username: 'example.name' })]])
	})

	it('blocks a LID about which nothing else is known', async () => {
		await sock.updateBlockStatus(LID, 'block')

		expect(query.mock.calls).toEqual([[blockIq({ action: 'block', jid: LID, unknown_identifier: 'true' })]])
	})

	it('blocks a phone number through its LID', async () => {
		getLIDForPN.mockResolvedValue('100000000000001:0@lid')

		await sock.updateBlockStatus(PN, 'block')

		expect(query.mock.calls).toEqual([[blockIq({ action: 'block', jid: LID, pn_jid: PN })]])
	})

	it('unblocks a LID without looking anything up', async () => {
		await sock.updateBlockStatus(LID, 'unblock')

		expect(query.mock.calls).toEqual([[blockIq({ action: 'unblock', jid: LID })]])
		expect(getPNForLID).not.toHaveBeenCalled()
	})

	it('sends nothing for a phone number without a LID or a group', async () => {
		await expect(sock.updateBlockStatus(PN, 'block')).rejects.toMatchObject({ output: { statusCode: 400 } })
		await expect(sock.updateBlockStatus('120363000000000000@g.us', 'block')).rejects.toMatchObject({
			output: { statusCode: 400 }
		})
		expect(query).not.toHaveBeenCalled()
	})

	it('passes on a refusal by WhatsApp', async () => {
		query.mockRejectedValue(new Error('not-allowed'))

		await expect(sock.updateBlockStatus(LID, 'block')).rejects.toThrow('not-allowed')
	})
})
