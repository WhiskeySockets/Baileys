import { jest } from '@jest/globals'
import { EventEmitter } from 'node:events'
import P from 'pino'
import type { Contact } from '../../Types'
import { makeEventBuffer } from '../../Utils/event-buffer'
import { type BinaryNode, getBinaryNodeChild, S_WHATSAPP_NET } from '../../WABinary'
import type { USyncQuery } from '../../WAUSync'

const query = jest.fn<(node: BinaryNode) => Promise<BinaryNode>>()
const registerConnectionEndHandler = jest.fn<(handler: () => void) => void>()
const registerSocketEndHandler = jest.fn<(handler: () => void) => void>()
const ev = makeEventBuffer(P({ level: 'silent' }))

jest.unstable_mockModule('../../Socket/socket.js', () => ({
	makeSocket: () => ({
		ev,
		ws: new EventEmitter(),
		authState: {
			creds: { me: { id: '11111111111:1@s.whatsapp.net' } },
			keys: { get: async () => ({}), set: async () => {} }
		},
		generateMessageTag: () => 'tag-1',
		sendNode: jest.fn(),
		query,
		executeUSyncQuery: async (usyncQuery: USyncQuery) =>
			usyncQuery.parseUSyncQueryResult(await query({ tag: 'iq', attrs: {} })),
		signalRepository: {
			lidMapping: { getLIDForPN: async () => null, getPNForLID: async () => null }
		},
		onUnexpectedError: jest.fn(),
		sendUnifiedSession: jest.fn(),
		registerSocketEndHandler,
		registerConnectionEndHandler,
		getMediaHost: () => 'mmg.whatsapp.net'
	})
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { makeChatsSocket } = await import('../../Socket/chats')

const usyncResult = (users: BinaryNode[]): BinaryNode => ({
	tag: 'iq',
	attrs: { type: 'result', from: S_WHATSAPP_NET, id: 'tag-1' },
	content: [
		{
			tag: 'usync',
			attrs: {},
			content: [{ tag: 'list', attrs: {}, content: users }]
		}
	]
})

const LID = '200000000000001@lid'

describe('username lookup and learning', () => {
	let sock: ReturnType<typeof makeChatsSocket>
	let updates: Partial<Contact>[]
	let upserts: Contact[]

	beforeEach(() => {
		sock = makeChatsSocket({ ...DEFAULT_CONNECTION_CONFIG, logger: P({ level: 'silent' }) })
		updates = []
		upserts = []
		ev.on('contacts.update', u => updates.push(...u))
		ev.on('contacts.upsert', u => upserts.push(...u))
	})

	afterEach(() => {
		for (const [cleanup] of registerSocketEndHandler.mock.calls) cleanup()
		ev.removeAllListeners('contacts.update')
		ev.removeAllListeners('contacts.upsert')
		jest.resetAllMocks()
	})

	it('resolveUsername asks for the LID of a username and key, and upserts the contact', async () => {
		query.mockResolvedValue(
			usyncResult([
				{ tag: 'user', attrs: { jid: LID }, content: [{ tag: 'contact', attrs: { type: 'in', username: 'john' } }] }
			])
		)

		await expect(sock.resolveUsername('@john', { key: '1234' })).resolves.toEqual({ lid: LID, username: 'john' })
		expect(upserts).toEqual([{ id: LID, username: 'john' }])

		const usync = getBinaryNodeChild(query.mock.calls[0]![0], 'usync')
		expect(getBinaryNodeChild(getBinaryNodeChild(usync, 'query'), 'contact')?.attrs).toEqual({ addressing_mode: 'lid' })
		const user = getBinaryNodeChild(getBinaryNodeChild(usync, 'list'), 'user')
		expect(user?.attrs).toEqual({})
		expect(getBinaryNodeChild(user, 'contact')?.attrs).toEqual({ username: 'john', pin: '1234' })
	})

	it('resolveUsername reports a required key when the reply has no jid', async () => {
		query.mockResolvedValue(
			usyncResult([{ tag: 'user', attrs: {}, content: [{ tag: 'contact', attrs: { type: 'in', username: 'john' } }] }])
		)

		await expect(sock.resolveUsername('john')).resolves.toEqual({ keyRequired: true })
		expect(upserts).toEqual([])
	})

	it('resolveUsername returns null when no account has the username', async () => {
		query.mockResolvedValue(
			usyncResult([{ tag: 'user', attrs: {}, content: [{ tag: 'contact', attrs: { type: 'out' } }] }])
		)

		await expect(sock.resolveUsername('nobody')).resolves.toBeNull()
	})

	it('resolveUsername does not cache an overlong username from the reply', async () => {
		query.mockResolvedValue(
			usyncResult([
				{
					tag: 'user',
					attrs: { jid: LID },
					content: [{ tag: 'contact', attrs: { type: 'in', username: 'a'.repeat(50_000) } }]
				}
			])
		)

		await sock.resolveUsername('john')
		expect(sock.getKnownUsername(LID)).toBeUndefined()
		expect(upserts).toEqual([{ id: LID }])
	})

	it('does not refill the username cache after the socket ends', async () => {
		query.mockResolvedValue(
			usyncResult([
				{ tag: 'user', attrs: { jid: LID }, content: [{ tag: 'contact', attrs: { type: 'in', username: 'john' } }] }
			])
		)
		for (const [cleanup] of registerSocketEndHandler.mock.calls) cleanup()

		await sock.resolveUsername('john')
		sock.learnUsernames([{ id: LID, username: 'john' }])
		expect(sock.getKnownUsername(LID)).toBeUndefined()
	})

	it('fetchUsernames returns usernames and emits them, with null for no username', async () => {
		query.mockResolvedValue(
			usyncResult([
				{ tag: 'user', attrs: { jid: LID }, content: [{ tag: 'username', attrs: {}, content: Buffer.from('john') }] },
				{ tag: 'user', attrs: { jid: '300000000000001@lid' }, content: [{ tag: 'username', attrs: {} }] }
			])
		)

		await expect(sock.fetchUsernames(LID, '300000000000001@lid')).resolves.toEqual([
			{ id: LID, username: 'john' },
			{ id: '300000000000001@lid', username: null }
		])
		ev.flush()
		// a removed username is an explicit undefined key, so Object.assign and spreads clear it
		expect(updates).toStrictEqual([
			{ id: LID, username: 'john' },
			{ id: '300000000000001@lid', username: undefined }
		])
	})

	it('fetchBlocklist emits the usernames of blocked accounts', async () => {
		query.mockResolvedValue({
			tag: 'iq',
			attrs: { type: 'result' },
			content: [
				{
					tag: 'list',
					attrs: {},
					content: [
						{ tag: 'item', attrs: { jid: LID, username: 'spammer' } },
						{ tag: 'item', attrs: { jid: '15550000002@s.whatsapp.net' } }
					]
				}
			]
		})

		await expect(sock.fetchBlocklist()).resolves.toEqual([LID, '15550000002@s.whatsapp.net'])
		expect(updates).toEqual([{ id: LID, username: 'spammer' }])
	})

	it('learnUsernames emits a username once until it changes', () => {
		sock.learnUsernames([{ id: `${LID.replace('@', ':3@')}`, username: '@john' }])
		sock.learnUsernames([{ id: LID, username: 'john' }])
		sock.learnUsernames([{ id: LID, username: '' }])
		sock.learnUsernames([{ id: LID, username: null }])

		expect(updates).toStrictEqual([
			{ id: LID, username: 'john' },
			{ id: LID, username: undefined }
		])
	})
})
