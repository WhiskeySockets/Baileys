import { jest } from '@jest/globals'
import { EventEmitter } from 'node:events'
import P from 'pino'
import { makeEventBuffer } from '../../Utils/event-buffer'
import { type BinaryNode, getBinaryNodeChild, S_WHATSAPP_NET } from '../../WABinary'
import type { USyncQuery, USyncQueryResult } from '../../WAUSync'

const query = jest.fn<(node: BinaryNode) => Promise<BinaryNode>>()
const executeUSyncQuery = jest.fn<(q: USyncQuery) => Promise<USyncQueryResult | undefined>>()
const keysGet = jest.fn<() => Promise<Record<string, unknown>>>()
const getLIDForPN = jest.fn<(pn: string, options?: { useUSync?: boolean }) => Promise<string | null>>()
const registerConnectionEndHandler = jest.fn<(handler: () => void) => void>()
const registerSocketEndHandler = jest.fn<(handler: () => void) => void>()

jest.unstable_mockModule('../../Socket/socket.js', () => ({
	makeSocket: () => ({
		ev: makeEventBuffer(P({ level: 'silent' })),
		ws: new EventEmitter(),
		authState: {
			creds: { me: { id: '11111111111:1@s.whatsapp.net' } },
			keys: { get: keysGet, set: async () => {} }
		},
		generateMessageTag: () => 'mex-tag-1',
		sendNode: jest.fn(),
		query,
		executeUSyncQuery,
		signalRepository: {
			lidMapping: { getLIDForPN, getPNForLID: async () => null }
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

const makeMexResult = (payload: unknown): BinaryNode => ({
	tag: 'iq',
	attrs: { type: 'result', from: S_WHATSAPP_NET, id: 'mex-tag-1' },
	content: [{ tag: 'result', attrs: {}, content: Buffer.from(JSON.stringify(payload), 'utf-8') }]
})

const A = '22222222222@s.whatsapp.net'
const B = '33333333333@s.whatsapp.net'
const answer = (xwa2_text_status_list: unknown) => makeMexResult({ data: { xwa2_text_status_list } })
const olderAnswer = (id: string, status: string | null) => ({ list: [{ id, status: { status } }], sideList: [] })

describe('fetchStatus', () => {
	let sock: ReturnType<typeof makeChatsSocket>

	beforeEach(() => {
		keysGet.mockResolvedValue({})
		getLIDForPN.mockResolvedValue(null)
		executeUSyncQuery.mockResolvedValue({ list: [], sideList: [] })
		sock = makeChatsSocket({ ...DEFAULT_CONNECTION_CONFIG, logger: P({ level: 'silent' }) })
	})

	afterEach(() => {
		for (const [cleanup] of registerSocketEndHandler.mock.calls) cleanup()
		jest.resetAllMocks()
	})

	it('sends the privacy token and reads the text, emoji, date and duration', async () => {
		const token = Buffer.from([1, 2, 3])
		keysGet.mockResolvedValue({ [A]: { token, timestamp: String(Math.floor(Date.now() / 1000)) } })
		query.mockResolvedValue(
			answer([
				{
					jid: A,
					text: 'At the beach',
					emoji: { content: '🏖️' },
					ephemeral_duration_sec: 86400,
					last_update_time: '1700000000'
				}
			])
		)

		await expect(sock.fetchStatus(A)).resolves.toEqual([
			{
				id: A,
				status: { status: 'At the beach', emoji: '🏖️', duration: 86400, setAt: new Date(1_700_000_000_000) }
			}
		])
		const node = getBinaryNodeChild(query.mock.calls[0]![0], 'query')
		expect(node?.attrs.query_id).toBe('24072923595647473')
		expect(JSON.parse((node?.content as Buffer).toString())).toEqual({
			variables: { input: [{ jid: A, privacy_token: { tctoken: token.toString('base64') } }] }
		})
		expect(getLIDForPN.mock.calls).toEqual([[A, { useUSync: false }]])
		expect(executeUSyncQuery).not.toHaveBeenCalled()
	})

	it('asks the older query only about users without an answer', async () => {
		query.mockResolvedValue(
			answer([
				{ jid: A, text: 'Hi', ephemeral_duration_sec: -1, last_update_time: '1700000000' },
				{ jid: B, text: null, last_update_time: '-2' }
			])
		)
		executeUSyncQuery.mockResolvedValue(olderAnswer(B, 'From the older query'))

		await expect(sock.fetchStatus(A, B)).resolves.toEqual([
			{ id: A, status: { status: 'Hi', setAt: new Date(1_700_000_000_000) } },
			{ id: B, status: { status: 'From the older query' } }
		])
		expect(executeUSyncQuery.mock.calls[0]![0].users.map(user => user.id)).toEqual([B])
	})

	it('keeps an empty answer when the older query has nothing or fails', async () => {
		query.mockResolvedValue(answer([{ jid: B, text: '', last_update_time: '0' }]))
		const empty = [{ id: B, status: { status: null, setAt: new Date(0) } }]

		await expect(sock.fetchStatus(B)).resolves.toEqual(empty)
		executeUSyncQuery.mockRejectedValue(new Error('timed out'))
		await expect(sock.fetchStatus(B)).resolves.toEqual(empty)
	})

	it('fails when a user got no answer and the older query fails', async () => {
		query.mockResolvedValue(answer([{ jid: A, text: 'Hi', last_update_time: '1700000000' }]))
		executeUSyncQuery.mockRejectedValue(new Error('timed out'))
		await expect(sock.fetchStatus(A, B)).rejects.toThrow('timed out')
	})

	it.each([
		['fails', () => query.mockRejectedValue(new Error('refused'))],
		['has no list', () => query.mockResolvedValue(answer(null))]
	])('uses the older query when the new one %s', async (_, setup) => {
		setup()
		executeUSyncQuery.mockResolvedValue(olderAnswer(A, 'Hi'))
		await expect(sock.fetchStatus(A)).resolves.toEqual([{ id: A, status: { status: 'Hi' } }])

		executeUSyncQuery.mockRejectedValue(new Error('timed out'))
		await expect(sock.fetchStatus(A)).rejects.toThrow('timed out')
	})
})
