import { jest } from '@jest/globals'
import { EventEmitter } from 'node:events'
import P from 'pino'
import { proto } from '../../../WAProto/index.js'
import { makeEventBuffer } from '../../Utils/event-buffer'
import { type BinaryNode } from '../../WABinary'

const ME_PN = '11111111111:1@s.whatsapp.net'
const ME_LID = '100000000001:1@lid'
const POSTER_LID = '200000000002@lid'
const POSTER_PN = '22222222222@s.whatsapp.net'
const UNMAPPED_LID = '300000000003@lid'
const UNMAPPED_PN = '33333333333@s.whatsapp.net'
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

describe('status and group status read receipts', () => {
	let sock: ReturnType<typeof makeMessagesRecvSocket>

	beforeEach(() => {
		sendNode.mockResolvedValue(undefined)
		fetchPrivacySettings.mockResolvedValue({ readreceipts: 'all' })
		getPNForLID.mockImplementation(async lid => (lid === POSTER_LID ? POSTER_PN : null))

		sock = makeMessagesRecvSocket({
			...DEFAULT_CONNECTION_CONFIG,
			emitOwnEvents: false,
			logger: P({ level: 'silent' })
		})
	})

	afterEach(() => {
		for (const [cleanup] of registerSocketEndHandler.mock.calls) cleanup()
		jest.resetAllMocks()
		jest.restoreAllMocks()
	})

	it('sends status@broadcast read receipt with class="status" and peer_participant_pn for LID authors', async () => {
		await sock.readMessages([{ remoteJid: 'status@broadcast', fromMe: false, id: 'ST_1', participant: POSTER_LID }])

		expect(sendNode).toHaveBeenCalledTimes(1)
		const stanza = sendNode.mock.calls[0]![0]
		expect(stanza.tag).toBe('receipt')
		expect(stanza.attrs).toMatchObject({
			id: 'ST_1',
			to: 'status@broadcast',
			type: 'read',
			class: 'status',
			participant: POSTER_LID,
			peer_participant_pn: POSTER_PN
		})
		expect(stanza.attrs.t).toBeDefined()
	})

	it('falls back to key.participantAlt for peer_participant_pn when LID mapping is absent', async () => {
		await sock.readMessages([
			{
				remoteJid: 'status@broadcast',
				fromMe: false,
				id: 'ST_ALT',
				participant: UNMAPPED_LID,
				participantAlt: `${UNMAPPED_PN.split('@')[0]}:2@s.whatsapp.net`
			}
		])

		const stanza = sendNode.mock.calls[0]![0]
		expect(stanza.attrs).toMatchObject({
			id: 'ST_ALT',
			to: 'status@broadcast',
			type: 'read',
			class: 'status',
			participant: UNMAPPED_LID,
			peer_participant_pn: UNMAPPED_PN
		})
	})

	it('sets class="status" without peer_participant_pn on read-self when read receipts are disabled', async () => {
		fetchPrivacySettings.mockResolvedValueOnce({ readreceipts: 'none' })

		await sock.readMessages([{ remoteJid: 'status@broadcast', fromMe: false, id: 'ST_NONE', participant: POSTER_LID }])

		const stanza = sendNode.mock.calls[0]![0]
		expect(stanza.attrs).toMatchObject({
			id: 'ST_NONE',
			to: 'status@broadcast',
			type: 'read-self',
			class: 'status',
			participant: POSTER_LID
		})
		expect(stanza.attrs.peer_participant_pn).toBeUndefined()
	})

	it('forces read-self with class="status" for WhatsApp PSA statuses (0@s.whatsapp.net)', async () => {
		await sock.readMessages([
			{ remoteJid: 'status@broadcast', fromMe: false, id: 'ST_PSA', participant: '0@s.whatsapp.net' }
		])

		const stanza = sendNode.mock.calls[0]![0]
		expect(stanza.attrs).toMatchObject({
			id: 'ST_PSA',
			to: 'status@broadcast',
			type: 'read-self',
			class: 'status',
			participant: '0@s.whatsapp.net'
		})
		expect(stanza.attrs.peer_participant_pn).toBeUndefined()
	})

	it('sets class="status" when reading a received group status, and omits class on ordinary group messages', async () => {
		sock.ws.emit('CB:status', {
			tag: 'status',
			attrs: {
				from: GROUP_JID,
				participant: POSTER_LID,
				id: 'GS_READ_1',
				type: 'text',
				t: Math.floor(Date.now() / 1000).toString()
			},
			content: [
				{
					tag: 'plaintext',
					attrs: {},
					content: proto.Message.encode({
						groupStatusMessageV2: { message: { extendedTextMessage: { text: 'group story' } } }
					}).finish()
				}
			]
		})
		await new Promise(resolve => setTimeout(resolve, 50))
		sendNode.mockClear()

		await sock.readMessages([
			{ remoteJid: GROUP_JID, fromMe: false, id: 'GS_READ_1', participant: POSTER_LID },
			{ remoteJid: GROUP_JID, fromMe: false, id: 'NORMAL_MSG_1', participant: POSTER_LID }
		])

		const receipts = sendNode.mock.calls.map(([node]) => node).filter(node => node.tag === 'receipt')
		const gsReceipt = receipts.find(r => r.attrs.id === 'GS_READ_1')
		const normalReceipt = receipts.find(r => r.attrs.id === 'NORMAL_MSG_1')

		expect(gsReceipt?.attrs).toMatchObject({
			id: 'GS_READ_1',
			to: GROUP_JID,
			type: 'read',
			class: 'status',
			participant: POSTER_LID
		})
		expect(normalReceipt?.attrs).toMatchObject({
			id: 'NORMAL_MSG_1',
			to: GROUP_JID,
			type: 'read',
			participant: POSTER_LID
		})
		expect(normalReceipt?.attrs.class).toBeUndefined()
	})

	it('applies mixed receipts to message_id, skipping malformed users, and acknowledges the envelope once', async () => {
		const receipts: unknown[] = []
		sock.ev.on('message-receipt.update', updates => receipts.push(...updates))
		const receive = sock.ws.listeners('CB:receipt')[0] as (node: BinaryNode) => Promise<void>
		await receive({
			tag: 'receipt',
			attrs: { id: 'batch', from: GROUP_JID, type: 'read' },
			content: [
				{
					tag: 'participants',
					attrs: { key: 'wrong', message_id: 'parent' },
					content: [
						{ tag: 'user', attrs: { jid: '42:2@lid', t: '10' } },
						{ tag: 'user', attrs: { jid: GROUP_JID, t: '11' } },
						{ tag: 'user', attrs: { jid: POSTER_LID, t: 'bad' } },
						{ tag: 'user', attrs: { jid: '42@lid', t: '12', type: 'played-self' } },
						{ tag: 'user', attrs: { jid: POSTER_PN, t: '13', type: 'read' } }
					]
				}
			]
		})
		const key = { remoteJid: GROUP_JID, id: 'parent', fromMe: true }
		expect(receipts).toEqual([
			{ key, receipt: { userJid: '42@lid', receiptTimestamp: 10, playedTimestamp: 12 } },
			{ key, receipt: { userJid: POSTER_PN, readTimestamp: 13 } }
		])
		expect(sendNode.mock.calls).toEqual([
			[{ tag: 'ack', attrs: { id: 'batch', class: 'receipt', to: GROUP_JID, type: 'read' } }]
		])
	})

	it('inherits the outer type for participants.key and finds list items after unrelated children', async () => {
		const receipts: unknown[] = []
		sock.ev.on('message-receipt.update', updates => receipts.push(...updates))
		const receive = sock.ws.listeners('CB:receipt')[0] as (node: BinaryNode) => Promise<void>
		await receive({
			tag: 'receipt',
			attrs: { from: GROUP_JID, id: 'batch', type: 'played' },
			content: [
				{
					tag: 'participants',
					attrs: { key: 'parent' },
					content: [{ tag: 'user', attrs: { jid: POSTER_LID, t: '14', type: 'read' } }]
				}
			]
		})
		await receive({
			tag: 'receipt',
			attrs: { from: GROUP_JID, participant: POSTER_LID, id: 'first', type: 'played', t: '15' },
			content: [
				{ tag: 'biz', attrs: {} },
				{ tag: 'list', attrs: {}, content: [{ tag: 'item', attrs: { id: 'second' } }] }
			]
		})
		await receive({ tag: 'receipt', attrs: { from: '123@newsletter', id: 'ignored', type: 'view', t: '16' } })
		expect(receipts).toMatchObject(
			['parent', 'first', 'second'].map((id, i) => ({
				key: { id },
				receipt: { userJid: POSTER_LID, playedTimestamp: i ? 15 : 14 }
			}))
		)
	})

	it.each(['all', 'none'] as const)('selects trusted chat read types with privacy %s', async readreceipts => {
		fetchPrivacySettings.mockResolvedValue({ readreceipts })
		const keys = [GROUP_JID, '12@newsletter', '0@s.whatsapp.net', POSTER_PN].map(remoteJid => ({ remoteJid, id: 'm' }))
		await sock.readMessages(keys, { perChat: true })
		expect(fetchPrivacySettings).toHaveBeenCalledTimes(1)
		expect(sendNode.mock.calls.map(([node]) => node.attrs.type)).toEqual([
			'read',
			'read-self',
			'read-self',
			readreceipts === 'all' ? 'read' : 'read-self'
		])
		await sock.readMessages([{ remoteJid: GROUP_JID, id: 'legacy' }])
		expect(sendNode.mock.calls.at(-1)?.[0].attrs.type).toBe(readreceipts === 'all' ? 'read' : 'read-self')
	})

	it.each(['all', 'none'] as const)('uses millisecond playback receipts with privacy %s', async readreceipts => {
		fetchPrivacySettings.mockResolvedValue({ readreceipts })
		jest.spyOn(Date, 'now').mockReturnValue(1700000000123)
		for (const remoteJid of [GROUP_JID, '12@newsletter', POSTER_PN]) {
			await sock.markPlayed({ remoteJid, participant: POSTER_LID, id: 'm' })
		}

		await sock.markPlayed({ remoteJid: POSTER_PN, id: 'own', fromMe: true })
		await sock.markPlayed({ remoteJid: POSTER_PN })
		expect(fetchPrivacySettings).toHaveBeenCalledTimes(1)
		const attrs = { id: 'm', t: '1700000000123' }
		expect(sendNode.mock.calls).toEqual([
			[{ tag: 'receipt', attrs: { ...attrs, to: GROUP_JID, participant: POSTER_LID, type: 'played' } }],
			[{ tag: 'receipt', attrs: { ...attrs, to: '12@newsletter', participant: POSTER_LID, type: 'played-self' } }],
			[{ tag: 'receipt', attrs: { ...attrs, to: POSTER_PN, type: readreceipts === 'all' ? 'played' : 'played-self' } }]
		])
	})

	it('sends nothing when the playback privacy check fails', async () => {
		fetchPrivacySettings.mockRejectedValueOnce(new Error('offline'))
		await expect(sock.markPlayed({ remoteJid: POSTER_PN, id: 'm' })).rejects.toThrow('offline')
		expect(sendNode).not.toHaveBeenCalled()
	})
})
