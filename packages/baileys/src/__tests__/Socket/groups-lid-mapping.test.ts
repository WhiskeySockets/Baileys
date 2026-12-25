import { beforeEach, describe, expect, it, jest } from '@jest/globals'
import P from 'pino'
import type { LIDMapping } from '../../Types'
import type { BinaryNode } from '../../WABinary'

const query = jest.fn<(node: BinaryNode) => Promise<BinaryNode>>()
const learnLIDMappings = jest.fn<(pairs: LIDMapping[], options?: object) => Promise<void>>()
const emit = jest.fn()

jest.unstable_mockModule('../../Socket/chats', () => ({
	makeChatsSocket: () => ({
		authState: { creds: { me: { id: '15550000001:1@s.whatsapp.net' } } },
		ev: { emit, createBufferedFunction: <T>(fn: T) => fn },
		ws: { on: jest.fn() },
		query,
		upsertMessage: jest.fn(),
		learnUsernames: jest.fn(),
		cleanDirtyBits: jest.fn(),
		learnLIDMappings
	})
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { makeGroupsSocket } = await import('../../Socket/groups')

describe('groups LID-PN mapping storage', () => {
	let sock: ReturnType<typeof makeGroupsSocket>

	const groupNode: BinaryNode = {
		tag: 'group',
		attrs: {
			id: '120363000000000001',
			addressing_mode: 'lid',
			subject: 'LID Group',
			creation: '1700000000',
			s_t: '1700000001',
			creator: '100001@lid',
			creator_pn: '5511100001@s.whatsapp.net',
			s_o: '100002@lid',
			s_o_pn: '5511100002@s.whatsapp.net'
		},
		content: [
			{
				tag: 'description',
				attrs: { id: 'd1', t: '1700000002', participant: '100003@lid', participant_pn: '5511100003@s.whatsapp.net' },
				content: [{ tag: 'body', attrs: {}, content: Buffer.from('desc') }]
			},
			{
				tag: 'participant',
				attrs: { jid: '100004@lid', phone_number: '5511100004@s.whatsapp.net', type: 'admin' }
			},
			{
				tag: 'participant',
				attrs: { jid: '5511100005@s.whatsapp.net', lid: '100005@lid' }
			}
		]
	}

	beforeEach(() => {
		jest.clearAllMocks()
		learnLIDMappings.mockResolvedValue(undefined)
		sock = makeGroupsSocket({
			...DEFAULT_CONNECTION_CONFIG,
			logger: P({ level: 'silent' })
		})
	})

	it('stores LID-PN mappings from groupMetadata (participants, owner, subjectOwner, descOwner)', async () => {
		query.mockResolvedValueOnce({ tag: 'iq', attrs: { type: 'result' }, content: [groupNode] })

		await sock.groupMetadata('120363000000000001@g.us')

		expect(learnLIDMappings).toHaveBeenCalledTimes(1)
		expect(learnLIDMappings.mock.calls[0]![0]).toEqual(
			expect.arrayContaining([
				{ lid: '100001@lid', pn: '5511100001@s.whatsapp.net' },
				{ lid: '100002@lid', pn: '5511100002@s.whatsapp.net' },
				{ lid: '100003@lid', pn: '5511100003@s.whatsapp.net' },
				{ lid: '100004@lid', pn: '5511100004@s.whatsapp.net' },
				{ lid: '100005@lid', pn: '5511100005@s.whatsapp.net' }
			])
		)
	})

	it('stores LID-PN mappings in one batch from groupFetchAllParticipating', async () => {
		query.mockResolvedValueOnce({
			tag: 'iq',
			attrs: { type: 'result' },
			content: [{ tag: 'groups', attrs: {}, content: [groupNode] }]
		})

		await sock.groupFetchAllParticipating()

		expect(learnLIDMappings).toHaveBeenCalledTimes(1)
		expect(learnLIDMappings.mock.calls[0]![0]).toHaveLength(5)
	})

	it('stores LID-PN mappings from groupParticipantsUpdate results', async () => {
		query.mockResolvedValueOnce({
			tag: 'iq',
			attrs: { type: 'result' },
			content: [
				{
					tag: 'add',
					attrs: {},
					content: [{ tag: 'participant', attrs: { jid: '100006@lid', phone_number: '5511100006@s.whatsapp.net' } }]
				}
			]
		})

		await sock.groupParticipantsUpdate('120363000000000001@g.us', ['100006@lid'], 'add')

		expect(learnLIDMappings).toHaveBeenCalledWith([{ lid: '100006@lid', pn: '5511100006@s.whatsapp.net' }], {
			memberLists: 'urgent',
			sizes: [1]
		})
	})
})
