import { jest } from '@jest/globals'
import { EventEmitter } from 'node:events'
import P from 'pino'
import type { BinaryNode } from '../../WABinary'

const query = jest.fn<(node: BinaryNode) => Promise<BinaryNode>>()
const learnUsernames = jest.fn()
const ev = Object.assign(new EventEmitter(), { createBufferedFunction: <T>(fn: T) => fn })

jest.unstable_mockModule('../../Socket/chats', () => ({
	makeChatsSocket: () => ({
		authState: { creds: { me: { id: '1:1@s.whatsapp.net' } } },
		ev,
		ws: new EventEmitter(),
		query,
		generateMessageTag: () => 'tag-1',
		upsertMessage: async () => {},
		cleanDirtyBits: async () => {},
		learnUsernames,
		learnLIDMappings: async () => {}
	})
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { makeGroupsSocket } = await import('../../Socket/groups')
const { getBinaryNodeChild, getBinaryNodeChildren } = await import('../../WABinary')

const fullGroupNode = (id: string, subject: string): BinaryNode => ({
	tag: 'group',
	attrs: {
		id,
		subject,
		creation: '1700000000',
		s_t: '1700000000',
		addressing_mode: 'lid'
	},
	content: [{ tag: 'participant', attrs: { jid: '200000000000001@lid', phone_number: '15550000001@s.whatsapp.net' } }]
})

describe('group queries', () => {
	const sock = makeGroupsSocket({ ...DEFAULT_CONNECTION_CONFIG, logger: P({ level: 'silent' }) })

	afterEach(() => {
		query.mockReset()
		learnUsernames.mockReset()
	})

	it('groupFetchAllParticipating batch-fetches truncated groups instead of emitting broken stubs', async () => {
		query
			.mockResolvedValueOnce({
				tag: 'iq',
				attrs: { type: 'result' },
				content: [
					{
						tag: 'groups',
						attrs: {},
						content: [
							fullGroupNode('120363000000000001', 'Small Group'),
							{ tag: 'group', attrs: { id: '120363000000000002', truncated: 'true', size: '500' } },
							{ tag: 'group', attrs: { id: '120363000000000003', truncated: 'true', size: '200' } }
						]
					}
				]
			})
			.mockResolvedValueOnce({
				tag: 'iq',
				attrs: { type: 'result' },
				content: [
					{
						tag: 'groups',
						attrs: {},
						content: [
							fullGroupNode('120363000000000002', 'Large Group'),
							{ tag: 'group', attrs: { id: '120363000000000003', error: '403' } }
						]
					}
				]
			})

		const groups = await sock.groupFetchAllParticipating()

		expect(query).toHaveBeenCalledTimes(2)
		const batchIq = query.mock.calls[1]![0]
		expect(batchIq.attrs).toMatchObject({ to: '@g.us', xmlns: 'w:g2', type: 'get' })
		const batchQuery = getBinaryNodeChild(batchIq, 'query')
		expect(batchQuery?.attrs.context).toBe('get_participating_groups_paginated')
		expect(getBinaryNodeChildren(batchQuery, 'group').map(g => g.attrs.jid)).toEqual([
			'120363000000000002@g.us',
			'120363000000000003@g.us'
		])

		expect(Object.keys(groups)).toEqual(['120363000000000001@g.us', '120363000000000002@g.us'])
		expect(groups['120363000000000002@g.us']?.subject).toBe('Large Group')
		expect(groups['120363000000000002@g.us']?.addressingMode).toBe('lid')
		expect(groups['120363000000000002@g.us']?.participants).toHaveLength(1)
	})

	it('groupFetchAllParticipating chunks truncated batches at 50,000 participants', async () => {
		query
			.mockResolvedValueOnce({
				tag: 'iq',
				attrs: { type: 'result' },
				content: [
					{
						tag: 'groups',
						attrs: {},
						content: [
							{ tag: 'group', attrs: { id: '120363000000000010', truncated: 'true', size: '30000' } },
							{ tag: 'group', attrs: { id: '120363000000000011', truncated: 'true', size: '30000' } }
						]
					}
				]
			})
			.mockResolvedValueOnce({
				tag: 'iq',
				attrs: { type: 'result' },
				content: [{ tag: 'groups', attrs: {}, content: [fullGroupNode('120363000000000010', 'Huge 1')] }]
			})
			.mockResolvedValueOnce({
				tag: 'iq',
				attrs: { type: 'result' },
				content: [{ tag: 'groups', attrs: {}, content: [fullGroupNode('120363000000000011', 'Huge 2')] }]
			})

		const groups = await sock.groupFetchAllParticipating()
		expect(query).toHaveBeenCalledTimes(3)
		const requestedJids = (call: number) =>
			getBinaryNodeChildren(getBinaryNodeChild(query.mock.calls[call]![0], 'query'), 'group').map(g => g.attrs.jid)
		expect(requestedJids(1)).toEqual(['120363000000000010@g.us'])
		expect(requestedJids(2)).toEqual(['120363000000000011@g.us'])
		expect(Object.keys(groups)).toEqual(['120363000000000010@g.us', '120363000000000011@g.us'])
	})

	it('learns the usernames in the list of join requests', async () => {
		query.mockResolvedValueOnce({
			tag: 'iq',
			attrs: { type: 'result' },
			content: [
				{
					tag: 'membership_approval_requests',
					attrs: {},
					content: [
						{
							tag: 'membership_approval_request',
							attrs: {
								jid: '200000000000001@lid',
								username: 'john',
								requestor: '200000000000002@lid',
								requestor_username: 'jane'
							}
						}
					]
				}
			]
		})

		await sock.groupRequestParticipantsList('120363000000000001@g.us')
		expect(learnUsernames).toHaveBeenCalledWith([
			{ id: '200000000000001@lid', username: 'john' },
			{ id: '200000000000002@lid', username: 'jane' }
		])
	})

	it('learns the usernames in the answers to join requests and participant changes', async () => {
		const participant: BinaryNode = {
			tag: 'participant',
			attrs: { jid: '15550000001@s.whatsapp.net', lid: '200000000000001@lid', username: 'john' }
		}
		const learned = [{ id: '200000000000001@lid', username: 'john' }]

		query.mockResolvedValueOnce({
			tag: 'iq',
			attrs: { type: 'result' },
			content: [
				{
					tag: 'membership_requests_action',
					attrs: {},
					content: [{ tag: 'approve', attrs: {}, content: [participant] }]
				}
			]
		})
		await sock.groupRequestParticipantsUpdate('120363000000000001@g.us', ['15550000001@s.whatsapp.net'], 'approve')
		expect(learnUsernames).toHaveBeenLastCalledWith(learned)
		learnUsernames.mockReset()

		query.mockResolvedValueOnce({
			tag: 'iq',
			attrs: { type: 'result' },
			content: [{ tag: 'add', attrs: {}, content: [participant] }]
		})
		await sock.groupParticipantsUpdate('120363000000000001@g.us', ['15550000001@s.whatsapp.net'], 'add')
		expect(learnUsernames).toHaveBeenLastCalledWith(learned)
	})

	it('groupAcceptInvite returns group jid from <membership_approval_request> when approval is required', async () => {
		query.mockResolvedValueOnce({
			tag: 'iq',
			attrs: { type: 'result', from: 'g.us' },
			content: [{ tag: 'membership_approval_request', attrs: { jid: '120363000000000009@g.us' } }]
		})

		const jid = await sock.groupAcceptInvite('APPROVAL_CODE')
		expect(jid).toBe('120363000000000009@g.us')
	})

	it('groupRevokeInviteV4 returns false when the server reports a per-participant error', async () => {
		query.mockResolvedValueOnce({
			tag: 'iq',
			attrs: { type: 'result' },
			content: [
				{
					tag: 'revoke',
					attrs: {},
					content: [{ tag: 'participant', attrs: { jid: '200000000000001@lid', error: '404' } }]
				}
			]
		})

		const ok = await sock.groupRevokeInviteV4('120363000000000001@g.us', '200000000000001@lid')
		expect(ok).toBe(false)
	})
})
