import { jest } from '@jest/globals'
import { EventEmitter } from 'node:events'
import P from 'pino'
import type { BaileysEventMap } from '../../Types'
import { makeEventBuffer } from '../../Utils/event-buffer'
import type { BinaryNode } from '../../WABinary'

const query = jest.fn<(node: BinaryNode) => Promise<BinaryNode>>()
const registerConnectionEndHandler = jest.fn<(handler: () => void) => void>()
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

const BLOCKED = ['100000000000001@lid', '100000000000002@lid']

const blocklistResult = (jids: string[]): BinaryNode => ({
	tag: 'iq',
	attrs: { type: 'result', id: 'tag-1' },
	content: [{ tag: 'list', attrs: {}, content: jids.map(jid => ({ tag: 'item', attrs: { jid } })) }]
})

describe('fetchBlocklist', () => {
	let sock: ReturnType<typeof makeChatsSocket>

	beforeEach(() => {
		sock = makeChatsSocket({ ...DEFAULT_CONNECTION_CONFIG, logger: P({ level: 'silent' }) })
	})

	afterEach(() => {
		for (const [cleanup] of registerSocketEndHandler.mock.calls) cleanup()
		jest.resetAllMocks()
	})

	it('emits blocklist.set with the full list it fetched', async () => {
		query.mockResolvedValue(blocklistResult(BLOCKED))
		const sets: BaileysEventMap['blocklist.set'][] = []
		const updates: BaileysEventMap['blocklist.update'][] = []
		sock.ev.on('blocklist.set', set => sets.push(set))
		sock.ev.on('blocklist.update', update => updates.push(update))

		await expect(sock.fetchBlocklist()).resolves.toEqual(BLOCKED)

		expect(sets).toEqual([{ blocklist: BLOCKED }])
		expect(updates).toEqual([])
	})

	it('emits an empty blocklist.set when nothing is blocked', async () => {
		query.mockResolvedValue(blocklistResult([]))
		const sets: BaileysEventMap['blocklist.set'][] = []
		sock.ev.on('blocklist.set', set => sets.push(set))

		await sock.fetchBlocklist()

		expect(sets).toEqual([{ blocklist: [] }])
	})
})
