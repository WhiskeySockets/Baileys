import { jest } from '@jest/globals'
import { EventEmitter } from 'node:events'
import P from 'pino'
import { proto } from '../../../WAProto/index.js'
import type { ChatUpdate, MessageUserReceiptUpdate, WAMessageUpdate } from '../../Types'
import { makeEventBuffer } from '../../Utils/event-buffer'
import { type BinaryNode } from '../../WABinary'

const ME_PN = '11111111111:1@s.whatsapp.net'
const ME_LID = '100000000001:1@lid'
const PEER_PN = '22222222222@s.whatsapp.net'
const PEER_LID = '200000000002@lid'
const OTHER_PN = '33333333333@s.whatsapp.net'
const SAME_NUMBER_LID = '11111111111@lid'
const GROUP_JID = '120363000000001@g.us'

const sendNode = jest.fn<(node: BinaryNode) => Promise<void>>()
const fetchPrivacySettings = jest.fn<() => Promise<{ readreceipts: 'all' | 'none' }>>()
const getPNForLID = jest.fn<(lid: string) => Promise<string | null>>()
const registerConnectionEndHandler = jest.fn<(handler: () => void) => void>()
const registerSocketEndHandler = jest.fn<(handler: () => void) => void>()

jest.unstable_mockModule('../../Socket/newsletter', () => ({
	makeNewsletterSocket: () => ({
		authState: {
			creds: { me: { id: ME_PN, lid: ME_LID } },
			keys: {
				get: async () => ({}),
				set: async () => {}
			}
		},
		groupMetadata: async () => ({ addressingMode: 'lid', participants: [] }),
		signalRepository: {
			lidMapping: {
				getLIDForPN: async () => null,
				getPNForLID
			},
			validateSession: async () => ({ exists: true }),
			encryptMessage: async ({ data }: { data: Uint8Array }) => ({ type: 'msg', ciphertext: data }),
			encryptGroupMessage: async ({ data }: { data: Uint8Array }) => ({ ciphertext: data })
		},
		serverProps: {},
		ev: makeEventBuffer(P({ level: 'silent' })),
		ws: new EventEmitter(),
		messageMutex: { mutex: async <T>(_: string, fn: () => Promise<T>) => fn() },
		receiptMutex: { mutex: async <T>(_: string, fn: () => Promise<T>) => fn() },
		upsertMessage: jest.fn(),
		learnUsernames: jest.fn(),
		onUnexpectedError: jest.fn(),
		registerSocketEndHandler,
		registerConnectionEndHandler,
		sendNode,
		fetchPrivacySettings,
		query: jest.fn(),
		messageSecretStore: { remember: jest.fn(), get: async () => undefined, forget: jest.fn() }
	})
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { makeMessagesRecvSocket } = await import('../../Socket/messages-recv')

describe('own-device read receipts', () => {
	let sock: ReturnType<typeof makeMessagesRecvSocket>
	let receiveReceipt: (attrs: BinaryNode['attrs']) => Promise<void>
	let chatUpdates: ChatUpdate[]
	let messageReceipts: MessageUserReceiptUpdate[]
	let messageUpdates: WAMessageUpdate[]

	beforeEach(() => {
		sendNode.mockResolvedValue(undefined)
		fetchPrivacySettings.mockResolvedValue({ readreceipts: 'all' })
		getPNForLID.mockResolvedValue(null)

		sock = makeMessagesRecvSocket({
			...DEFAULT_CONNECTION_CONFIG,
			emitOwnEvents: false,
			logger: P({ level: 'silent' })
		})
		chatUpdates = []
		messageReceipts = []
		messageUpdates = []
		sock.ev.on('chats.update', updates => chatUpdates.push(...updates))
		sock.ev.on('message-receipt.update', updates => messageReceipts.push(...updates))
		sock.ev.on('messages.update', updates => messageUpdates.push(...updates))
		const receive = sock.ws.listeners('CB:receipt')[0] as (node: BinaryNode) => Promise<void>
		receiveReceipt = attrs => receive({ tag: 'receipt', attrs })
	})

	afterEach(() => {
		for (const [cleanup] of registerSocketEndHandler.mock.calls) cleanup()
		jest.resetAllMocks()
		jest.restoreAllMocks()
	})

	it('clears the unread count when another device reads a direct chat', async () => {
		await receiveReceipt({ id: 'MSG-01', from: ME_PN, recipient: PEER_PN, type: 'read', t: '1766000000' })

		expect(chatUpdates).toEqual([{ id: PEER_PN, unreadCount: 0 }])
		expect(messageUpdates).toMatchObject([
			{ key: { remoteJid: PEER_PN, id: 'MSG-01', fromMe: false }, update: { status: proto.WebMessageInfo.Status.READ } }
		])
		expect(messageReceipts).toHaveLength(1)
	})

	it('clears the unread count for a LID direct chat read with read-self', async () => {
		await receiveReceipt({ id: 'MSG-02', from: ME_LID, recipient: PEER_LID, type: 'read-self', t: '1766000000' })

		expect(chatUpdates).toEqual([{ id: PEER_LID, unreadCount: 0 }])
		expect(messageUpdates).toMatchObject([
			{
				key: { remoteJid: PEER_LID, id: 'MSG-02', fromMe: false },
				update: { status: proto.WebMessageInfo.Status.READ }
			}
		])
	})

	it('clears the unread count when another device reads a group with our PN', async () => {
		await receiveReceipt({
			id: 'MSG-03',
			from: GROUP_JID,
			participant: ME_PN,
			recipient: PEER_PN,
			type: 'read',
			t: '1766000000'
		})

		expect(chatUpdates).toEqual([{ id: GROUP_JID, unreadCount: 0 }])
		expect(messageUpdates).toEqual([])
		expect(messageReceipts).toMatchObject([
			{ key: { remoteJid: GROUP_JID, id: 'MSG-03' }, receipt: { userJid: '11111111111@s.whatsapp.net' } }
		])
	})

	it('clears the unread count when another device reads a group with our LID', async () => {
		await receiveReceipt({
			id: 'MSG-04',
			from: GROUP_JID,
			participant: ME_LID,
			recipient: PEER_LID,
			type: 'read',
			t: '1766000000'
		})

		expect(chatUpdates).toEqual([{ id: GROUP_JID, unreadCount: 0 }])
		expect(messageReceipts).toMatchObject([{ receipt: { userJid: '100000000001@lid' } }])
	})

	it('clears the unread count when the unread group message is buffered together with the receipt', async () => {
		// while events are buffered, for example during the offline catch-up after connecting,
		// an unread message and the receipt that reads it can share one batch
		sock.ev.buffer()
		sock.ev.emit('chats.update', [{ id: GROUP_JID, unreadCount: 1 }])
		await receiveReceipt({
			id: 'MSG-BUFFERED',
			from: GROUP_JID,
			participant: ME_PN,
			recipient: PEER_PN,
			type: 'read',
			t: '1766000000'
		})

		expect(chatUpdates).toEqual([{ id: GROUP_JID, unreadCount: 0 }])
	})

	it('normalizes a device-qualified direct chat JID', async () => {
		await receiveReceipt({
			id: 'MSG-05',
			from: ME_PN,
			recipient: '22222222222:2@s.whatsapp.net',
			type: 'read',
			t: '1766000000'
		})

		expect(chatUpdates).toEqual([{ id: PEER_PN, unreadCount: 0 }])
	})

	it('does not emit a chat update for delivery or played receipts from our devices', async () => {
		await receiveReceipt({ id: 'MSG-06', from: ME_PN, recipient: PEER_PN, type: 'delivery', t: '1766000000' })
		await receiveReceipt({ id: 'MSG-07', from: ME_PN, recipient: PEER_PN, type: 'played', t: '1766000000' })

		expect(chatUpdates).toEqual([])
		expect(messageUpdates).toHaveLength(2)
	})

	it('does not emit a chat update when the other person reads our message', async () => {
		await receiveReceipt({ id: 'MSG-08', from: PEER_PN, type: 'read', t: '1766000000' })

		expect(chatUpdates).toEqual([])
		expect(messageUpdates).toMatchObject([{ key: { id: 'MSG-08', fromMe: true }, update: { status: 4 } }])
	})

	it('does not emit a chat update when another group member reads', async () => {
		await receiveReceipt({
			id: 'MSG-09',
			from: GROUP_JID,
			participant: OTHER_PN,
			recipient: PEER_PN,
			type: 'read',
			t: '1766000000'
		})

		expect(chatUpdates).toEqual([])
		expect(messageReceipts).toMatchObject([{ receipt: { userJid: OTHER_PN } }])
	})

	it('does not treat a group member LID with our PN user part as our own read', async () => {
		await receiveReceipt({
			id: 'MSG-10',
			from: GROUP_JID,
			participant: SAME_NUMBER_LID,
			recipient: PEER_PN,
			type: 'read',
			t: '1766000000'
		})

		expect(chatUpdates).toEqual([])
		expect(messageReceipts).toMatchObject([{ receipt: { userJid: SAME_NUMBER_LID } }])
	})

	it('does not emit a chat update for our own status read receipt', async () => {
		await receiveReceipt({
			id: 'STATUS-01',
			from: 'status@broadcast',
			participant: ME_PN,
			type: 'read',
			t: '1766000000'
		})

		expect(chatUpdates).toEqual([])
	})

	it('does not emit a chat update when the target is not a user or group chat', async () => {
		await receiveReceipt({ id: 'MSG-11', from: ME_PN, recipient: '123@broadcast', type: 'read', t: '1766000000' })

		expect(chatUpdates).toEqual([])
	})
})
