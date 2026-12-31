import { jest } from '@jest/globals'
import { EventEmitter } from 'node:events'
import type { BinaryNode } from '../../WABinary'

const query = jest.fn<(node: BinaryNode) => Promise<BinaryNode>>()
const GROUP = '120363000000000000@g.us'
const LID = '200000000002@lid'
const PN = '100000000002@s.whatsapp.net'

jest.unstable_mockModule('../../Socket/chats', () => ({
	makeChatsSocket: () => ({
		serverProps: {},
		authState: { creds: { me: { id: '1:1@s.whatsapp.net' } } },
		ev: Object.assign(new EventEmitter(), { createBufferedFunction: <T>(fn: T) => fn }),
		ws: new EventEmitter(),
		query,
		generateMessageTag: () => 'tag-1',
		upsertMessage: async () => {},
		learnUsernames: () => {},
		learnLIDMappings: async () => {},
		cleanDirtyBits: async () => {}
	})
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { makeGroupsSocket } = await import('../../Socket/groups')

const actionResult = (action: string, participants: BinaryNode['attrs'][]): BinaryNode => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [{ tag: action, attrs: {}, content: participants.map(attrs => ({ tag: 'participant', attrs })) }]
})

describe('groupParticipantsUpdate', () => {
	const sock = makeGroupsSocket(DEFAULT_CONNECTION_CONFIG)

	afterEach(() => query.mockReset())

	it.each(['add', 'remove', 'promote', 'demote'] as const)(
		'returns the phone number the server sends for a LID participant on %s',
		async action => {
			query.mockResolvedValue(actionResult(action, [{ jid: LID, phone_number: PN }]))

			const [result] = await sock.groupParticipantsUpdate(GROUP, [LID], action)

			expect(result).toMatchObject({ status: '200', jid: LID, phoneNumber: PN })
		}
	)

	it('leaves phoneNumber unset when the server sends none', async () => {
		query.mockResolvedValue(actionResult('add', [{ jid: PN, error: '403' }]))

		const [result] = await sock.groupParticipantsUpdate(GROUP, [PN], 'add')

		expect(result).toMatchObject({ status: '403', jid: PN })
		expect(result?.phoneNumber).toBeUndefined()
	})
})
