import { jest } from '@jest/globals'
import { EventEmitter } from 'node:events'
import { operations } from 'protococktail/mex'
import type { BinaryNode } from '../../WABinary'

const query = jest.fn<(node: BinaryNode) => Promise<BinaryNode>>()
const GROUP = '120363000000000000@g.us'

jest.unstable_mockModule('../../Socket/chats', () => ({
	makeChatsSocket: () => ({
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
const { QueryIds } = await import('../../Types')
const { makeGroupsSocket } = await import('../../Socket/groups')
const { getBinaryNodeChild, getBinaryNodeChildren } = await import('../../WABinary')

const groupResult = (children: BinaryNode[] = []): BinaryNode => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [
		{
			tag: 'group',
			attrs: { id: '120363000000000000', creation: '1700000000', s_t: '1700000000', subject: 'G' },
			content: children
		}
	]
})

const mexResult = (data: unknown): BinaryNode => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [{ tag: 'result', attrs: {}, content: Buffer.from(JSON.stringify({ data })) }]
})

describe('group history share mode', () => {
	const sock = makeGroupsSocket(DEFAULT_CONNECTION_CONFIG)

	afterEach(() => query.mockReset())

	it('groupCreate sends <member_share_group_history_mode> only when asked', async () => {
		query.mockResolvedValue(
			groupResult([{ tag: 'member_share_group_history_mode', attrs: {}, content: Buffer.from('all_member_share') }])
		)
		const meta = await sock.groupCreate('G', ['2@s.whatsapp.net'], { memberShareGroupHistoryMode: 'all_member_share' })
		expect(meta.memberShareGroupHistoryMode).toBe('all_member_share')

		const create = getBinaryNodeChild(query.mock.calls[0]![0], 'create')!
		expect(getBinaryNodeChildren(create, 'participant').map(p => p.attrs.jid)).toEqual(['2@s.whatsapp.net'])
		expect(getBinaryNodeChild(create, 'member_share_group_history_mode')?.content).toBe('all_member_share')

		await sock.groupCreate('G', ['2@s.whatsapp.net'])
		const plain = getBinaryNodeChild(query.mock.calls[1]![0], 'create')!
		expect(getBinaryNodeChild(plain, 'member_share_group_history_mode')).toBeUndefined()
	})

	it('groupMemberShareHistoryMode sends the WA Web group property mutation', async () => {
		query.mockResolvedValue(mexResult({ xwa2_group_update_property: { id: GROUP, state: 'ACTIVE' } }))
		await sock.groupMemberShareHistoryMode(GROUP, 'all_member_share')

		const iq = query.mock.calls[0]![0]
		expect(iq.attrs).toMatchObject({ type: 'get', xmlns: 'w:mex', to: '@s.whatsapp.net' })
		const q = getBinaryNodeChild(iq, 'query')!
		expect(q.attrs.query_id).toBe(QueryIds.GROUP_UPDATE_PROPERTY)
		expect(JSON.parse(Buffer.from(q.content as Uint8Array).toString())).toEqual({
			variables: { group_id: GROUP, update: { member_share_group_history_mode: 'ALL_MEMBER_SHARE' } }
		})

		await sock.groupMemberShareHistoryMode(GROUP, 'admin_share')
		const q2 = getBinaryNodeChild(query.mock.calls[1]![0], 'query')!
		expect(JSON.parse(Buffer.from(q2.content as Uint8Array).toString()).variables.update).toEqual({
			member_share_group_history_mode: 'ADMIN_SHARE'
		})
	})

	it.each([true, false])('updates link and suggestion permissions independently for %s', async enabled => {
		query.mockResolvedValue(mexResult({ xwa2_group_update_property: { state: 'ACTIVE' } }))
		await sock.groupMemberLinkMode(GROUP, enabled ? 'all_member_link' : 'admin_link')
		await sock.communityAllowGroupSuggestions(GROUP, enabled)
		expect(
			query.mock.calls.map(([iq]) => {
				const node = getBinaryNodeChild(iq, 'query')!
				expect(node.attrs.query_id).toBe(QueryIds.GROUP_UPDATE_PROPERTY)
				return JSON.parse(node.content!.toString()).variables
			})
		).toEqual([
			{ group_id: GROUP, update: { member_link_mode: enabled ? 'ALL_MEMBER_LINK' : 'ADMIN_LINK' } },
			{ group_id: GROUP, update: { allow_non_admin_sub_group_creation: enabled } }
		])
		query.mockResolvedValue(mexResult({ xwa2_group_update_property: { state: 'SUSPENDED' } }))
		await expect(sock.groupMemberLinkMode(GROUP, 'admin_link')).rejects.toMatchObject({ output: { statusCode: 405 } })
	})
	it('rejects when the group is not ACTIVE', async () => {
		query.mockResolvedValue(mexResult({ xwa2_group_update_property: { id: GROUP, state: 'SUSPENDED' } }))
		await expect(sock.groupMemberShareHistoryMode(GROUP, 'admin_share')).rejects.toThrow(/SUSPENDED/)
	})

	it('uses the query id WA Web persists for the mutation', () => {
		expect(QueryIds.GROUP_UPDATE_PROPERTY).toBe(operations.WAWebMexUpdateGroupPropertyJobMutation!.id)
	})
})
