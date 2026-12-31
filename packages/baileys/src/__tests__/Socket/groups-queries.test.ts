import { Boom } from '@hapi/boom'
import { jest } from '@jest/globals'
import { EventEmitter } from 'node:events'
import P from 'pino'
import type { BinaryNode } from '../../WABinary'

const query = jest.fn<(node: BinaryNode) => Promise<BinaryNode>>()
const learnUsernames = jest.fn()
const upsertMessage = jest.fn<(message: { messageStubParameters: string[] }, type: string) => Promise<void>>(
	async () => {}
)
const ev = Object.assign(new EventEmitter(), { createBufferedFunction: <T>(fn: T) => fn })

jest.unstable_mockModule('../../Socket/chats', () => ({
	makeChatsSocket: () => ({
		serverProps: {},
		authState: { creds: { me: { id: '1:1@s.whatsapp.net' } } },
		ev,
		ws: new EventEmitter(),
		query,
		generateMessageTag: () => 'tag-1',
		upsertMessage,
		cleanDirtyBits: async () => {},
		learnUsernames,
		learnLIDMappings: async () => {}
	})
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { getJoinRequestUsernames, getParticipantUsernames, makeGroupsSocket } = await import('../../Socket/groups')
const { assertNodeErrorFree, getBinaryNodeChild, getBinaryNodeChildren } = await import('../../WABinary')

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
		upsertMessage.mockClear()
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

	const jid = '42@g.us'
	const admin = '55@lid'
	const invite = { groupJid: jid, inviteCode: 'test', inviteExpiration: 1900000000 }
	const attrs = { admin, code: 'test', expiration: '1900000000' }

	it.each(['joined', 'pending'])('distinguishes %s on both invite paths', async outcome => {
		const pending = outcome === 'pending'
		query.mockResolvedValueOnce({
			tag: 'iq',
			attrs: { from: 'g.us' },
			content: [{ tag: pending ? 'membership_approval_request' : 'group', attrs: { jid } }]
		})
		await expect(sock.groupJoinByCode('test')).resolves.toEqual({ jid, outcome })
		expect(query).toHaveBeenCalledWith({
			tag: 'iq',
			attrs: { to: '@g.us', type: 'set', xmlns: 'w:g2' },
			content: [{ tag: 'invite', attrs: { code: 'test' } }]
		})
		query.mockResolvedValue({
			tag: 'iq',
			attrs: { from: jid, type: 'result' },
			content: pending ? [{ tag: 'membership_approval_request', attrs: {} }] : []
		})
		const update = jest.fn()
		ev.once('messages.update', update)
		await expect(sock.groupJoinByInvite(invite, { remoteJid: admin, id: 'i' })).resolves.toEqual({ jid, outcome })
		expect(query).toHaveBeenLastCalledWith({
			tag: 'iq',
			attrs: { to: jid, type: 'set', xmlns: 'w:g2' },
			content: [{ tag: 'accept', attrs }]
		})
		expect(update).toHaveBeenCalledWith([
			expect.objectContaining({
				update: { message: { groupInviteMessage: expect.objectContaining({ inviteExpiration: 0, inviteCode: '' }) } }
			})
		])
		expect(upsertMessage).toHaveBeenCalledTimes(pending ? 0 : 1)
		expect(invite.inviteCode).toBe('test')
		await expect(sock.groupAcceptInviteV4(admin, invite)).resolves.toBe(jid)
		expect(upsertMessage).toHaveBeenCalledTimes(pending ? 1 : 2)
		const parameters = upsertMessage.mock.calls.at(-1)?.[0].messageStubParameters
		expect(JSON.parse(parameters?.[0] ?? '{}').joinRequestPending).toBe(pending ? true : undefined)
	})

	it('previews private invites with their original expiration and parent', async () => {
		query.mockResolvedValueOnce({
			tag: 'iq',
			attrs: {},
			content: [
				{
					tag: 'group',
					attrs: { id: '42' },
					content: [
						{ tag: 'linked_parent', attrs: { jid: '43@g.us', subject: 'Parent' } },
						{ tag: 'membership_approval_request', attrs: {} }
					]
				}
			]
		})
		await expect(sock.groupGetInviteInfoV4(invite, admin)).resolves.toMatchObject({
			id: jid,
			linkedParentSubject: 'Parent',
			joinRequestPending: true
		})
		expect(query).toHaveBeenCalledWith({
			tag: 'iq',
			attrs: { to: jid, type: 'get', xmlns: 'w:g2' },
			content: [{ tag: 'query', attrs: {}, content: [{ tag: 'add_request', attrs }] }]
		})
		expect(upsertMessage).not.toHaveBeenCalled()
	})

	it('uses invite context for both picture queries and propagates preview failures', async () => {
		const url = 'https://example.invalid/picture'
		query.mockResolvedValue({ tag: 'iq', attrs: {}, content: [{ tag: 'picture', attrs: { url } }] })
		await expect(sock.groupInvitePicture({ invite, inviter: admin })).resolves.toBe(url)
		expect(query).toHaveBeenLastCalledWith({
			tag: 'iq',
			attrs: { to: '@s.whatsapp.net', target: jid, type: 'get', xmlns: 'w:profile:picture' },
			content: [{ tag: 'picture', attrs: { type: 'preview', query: 'url' }, content: [{ tag: 'add_request', attrs }] }]
		})
		await expect(sock.groupInvitePicture({ jid, code: 'test' }, 'image')).resolves.toBe(url)
		expect(query).toHaveBeenLastCalledWith({
			tag: 'iq',
			attrs: { to: jid, type: 'get', xmlns: 'w:g2' },
			content: [{ tag: 'picture', attrs: { type: 'image', query: 'url', invite: 'test' } }]
		})
		query
			.mockRejectedValueOnce(new Boom('gone', { data: 410 }))
			.mockRejectedValueOnce(new Boom('forbidden', { data: 403 }))
		await expect(sock.groupGetInviteInfoV4(invite, admin)).rejects.toMatchObject({ output: { statusCode: 410 } })
		await expect(sock.groupInvitePicture({ invite, inviter: admin })).rejects.toMatchObject({
			output: { statusCode: 403 }
		})
		expect(upsertMessage).not.toHaveBeenCalled()
	})

	it('does not manufacture an add for an unexpected group', async () => {
		query.mockResolvedValueOnce({ tag: 'iq', attrs: { type: 'result', from: '9@g.us' } })
		await expect(sock.groupJoinByInvite(invite, admin)).rejects.toMatchObject({ output: { statusCode: 502 } })
		expect(upsertMessage).not.toHaveBeenCalled()
	})
	it('reads community approval and group context from invite previews', async () => {
		query.mockResolvedValueOnce({
			tag: 'iq',
			attrs: {},
			content: [
				{
					tag: 'group',
					attrs: { id: '42' },
					content: [
						{ tag: 'parent', attrs: { num_sub_groups: '5', default_membership_approval_mode: 'request_required' } },
						{ tag: 'group_join_context', attrs: {} },
						{ tag: 'missing_participant_identification', attrs: {} }
					]
				}
			]
		})
		expect(await sock.groupGetInviteInfo('test')).toMatchObject({
			isCommunity: true,
			subgroupCount: 5,
			defaultJoinApproval: true,
			groupJoinContext: true,
			missingParticipantIdentification: true
		})
	})
	it('rejects malformed replies, incomplete invites and unavailable previews', async () => {
		await expect(sock.groupJoinByInvite({}, admin)).rejects.toMatchObject({ output: { statusCode: 400 } })
		expect(query).not.toHaveBeenCalled()
		query.mockResolvedValueOnce({ tag: 'iq', attrs: {} })
		await expect(sock.groupJoinByCode('test')).rejects.toMatchObject({ output: { statusCode: 502 } })
		query.mockResolvedValueOnce({ tag: 'iq', attrs: {}, content: [{ tag: 'error', attrs: { code: '410' } }] })
		await expect(sock.groupGetInviteInfoV4(invite, admin)).rejects.toMatchObject({ output: { statusCode: 410 } })
		query.mockRejectedValueOnce(new Boom('gone', { data: 410 }))
		await expect(sock.groupJoinByInvite(invite, admin)).rejects.toMatchObject({ output: { statusCode: 410 } })
		const limited = new Boom('rate-overlimit', { data: 429 })
		limited.output.payload.rateLimit = { type: 'group', backoff: 60 }
		query.mockRejectedValueOnce(limited)
		await expect(sock.groupJoinByInvite(invite, admin)).rejects.toMatchObject({
			output: { statusCode: 429, payload: { rateLimit: { type: 'group', backoff: 60 } } }
		})
		expect(upsertMessage).not.toHaveBeenCalled()
	})

	it('separates applicants and requestors and preserves the raw list', async () => {
		const attrs = {
			jid: '8@lid',
			phone_number: '8@s.whatsapp.net',
			username: 'applicant',
			requestor: '9@lid',
			requestor_pn: '9@s.whatsapp.net',
			requestor_username: 'adder',
			request_method: 'non_admin_add',
			request_time: '17',
			parent_group_jid: '7@g.us'
		}
		const own = { jid: '6@lid', request_method: 'invite_link', request_time: '18' }
		query.mockResolvedValue({
			tag: 'iq',
			attrs: {},
			content: [
				{
					tag: 'membership_approval_requests',
					attrs: {},
					content: [attrs, own].map(attrs => ({ tag: 'membership_approval_request', attrs }))
				}
			]
		})
		expect(await sock.groupMembershipRequests(jid)).toMatchObject([
			{
				jid: attrs.jid,
				phoneNumber: attrs.phone_number,
				username: 'applicant',
				addedBy: attrs.requestor,
				addedByPn: attrs.requestor_pn,
				addedByUsername: 'adder',
				method: 'non_admin_add',
				requestTime: 17,
				parentGroupJid: '7@g.us'
			},
			{ jid: own.jid, addedBy: own.jid, method: 'invite_link', requestTime: 18 }
		])
		expect(query).toHaveBeenCalledWith({
			tag: 'iq',
			attrs: { to: jid, type: 'get', xmlns: 'w:g2' },
			content: [{ tag: 'membership_approval_requests', attrs: {} }]
		})
		expect(await sock.groupRequestParticipantsList(jid)).toEqual([attrs, own])
		attrs.request_time = 'invalid'
		await expect(sock.groupMembershipRequests(jid)).rejects.toMatchObject({ output: { statusCode: 502 } })
	})

	it('withdraws requests with independent outcomes', async () => {
		const tag = 'cancel_membership_requests'
		const participants = ['8@lid', '9@lid']
		await expect(sock.groupCancelMembershipRequests(jid, [])).rejects.toMatchObject({ output: { statusCode: 400 } })
		expect(query).not.toHaveBeenCalled()
		query.mockResolvedValueOnce({
			tag: 'iq',
			attrs: {},
			content: [
				{
					tag,
					attrs: {},
					content: [
						{ tag: 'participant', attrs: { jid: '8@lid', username: 'first' } },
						{ tag: 'participant', attrs: { jid: '9@lid', error: '404' } }
					]
				}
			]
		})
		expect(await sock.groupCancelMembershipRequests(jid, participants)).toEqual([
			{ jid: '8@lid', username: 'first', status: '200' },
			{ jid: '9@lid', status: '404' }
		])
		expect(query).toHaveBeenCalledWith({
			tag: 'iq',
			attrs: { to: jid, type: 'set', xmlns: 'w:g2' },
			content: [{ tag, attrs: {}, content: participants.map(jid => ({ tag: 'participant', attrs: { jid } })) }]
		})
		query.mockResolvedValueOnce({ tag: 'iq', attrs: {} })
		await expect(sock.groupCancelMembershipRequests(jid, participants)).rejects.toMatchObject({
			output: { statusCode: 502 }
		})
	})

	it('reports omissions, errors and truncated groups without extra queries', async () => {
		expect(await sock.groupMetadataBatch([])).toEqual({ groups: {}, missing: [], errors: [], truncated: [] })
		expect(query).not.toHaveBeenCalled()
		const jids = ['1@g.us', '2@g.us', '3@g.us', '4@g.us']
		query.mockResolvedValueOnce({
			tag: 'iq',
			attrs: {},
			content: [
				{
					tag: 'groups',
					attrs: {},
					content: [
						fullGroupNode('1', 'One'),
						{ tag: 'group', attrs: { id: '2', error: '403' } },
						{ tag: 'group', attrs: { id: '3@g.us', truncated: 'true', size: '80' } },
						fullGroupNode('5', 'Other')
					]
				}
			]
		})
		const result = await sock.groupMetadataBatch([...jids, '1@g.us'])
		expect(result).toEqual({
			groups: { '1@g.us': expect.objectContaining({ subject: 'One' }) },
			errors: [{ jid: '2@g.us', status: '403' }],
			truncated: [{ jid: '3@g.us', size: 80 }],
			missing: ['4@g.us']
		})
		expect(query).toHaveBeenCalledTimes(1)
		expect(query).toHaveBeenCalledWith({
			tag: 'iq',
			attrs: { type: 'get', xmlns: 'w:g2', to: '@g.us' },
			content: [{ tag: 'query', attrs: {}, content: jids.map(jid => ({ tag: 'group', attrs: { jid } })) }]
		})
	})

	it('sends initial settings only when requested and parses permissions and member results', async () => {
		const response = fullGroupNode('42', 'One')
		response.content = [
			{ tag: 'participant', attrs: { jid: '1@lid', join_time: '55', group_history_sent: 'false' } },
			{ tag: 'participant', attrs: { jid: '2@lid', error: '403' } },
			{ tag: 'member_link_mode', attrs: {}, content: Buffer.from('admin_link') },
			{ tag: 'growth_locked', attrs: { type: 'invite', expiration: '500' } },
			...[
				'no_frequently_forwarded',
				'allow_non_admin_sub_group_creation',
				'hidden_group',
				'group_safety_check',
				'general_chat',
				'auto_add_disabled'
			].map(tag => ({ tag, attrs: {} }))
		]
		query.mockResolvedValue({ tag: 'iq', attrs: {}, content: [response] })
		await expect(sock.groupCreate('One', [], { ephemeralDuration: -1 })).rejects.toMatchObject({
			output: { statusCode: 400 }
		})
		expect(query).not.toHaveBeenCalled()
		const result = await sock.groupCreate('One', ['1@lid'], {
			description: 'First',
			restrict: true,
			announce: true,
			joinApprovalMode: false,
			ephemeralDuration: 86400,
			memberAddMode: 'admin_add',
			memberLinkMode: 'admin_link'
		})
		expect(result).toMatchObject({
			memberLinkMode: 'admin_link',
			noFrequentlyForwarded: true,
			allowNonAdminSubGroupCreation: true,
			hiddenGroup: true,
			isGeneralChat: true,
			autoAddDisabled: true,
			groupSafetyCheck: true,
			growthLock: { type: 'invite', expiration: 500 },
			participants: [
				{ id: '1@lid', joinTime: 55, historySentState: 'HISTORY_NOT_SENT' },
				{ id: '2@lid', error: '403' }
			]
		})
		expect(getBinaryNodeChild(query.mock.calls[0]![0], 'create')?.content).toEqual([
			{ tag: 'participant', attrs: { jid: '1@lid' } },
			{
				tag: 'description',
				attrs: { id: expect.any(String) },
				content: [{ tag: 'body', attrs: {}, content: Buffer.from('First') }]
			},
			{ tag: 'locked', attrs: {} },
			{ tag: 'announcement', attrs: {} },
			{ tag: 'ephemeral', attrs: { expiration: '86400' } },
			{ tag: 'membership_approval_mode', attrs: {}, content: [{ tag: 'group_join', attrs: { state: 'off' } }] },
			{ tag: 'member_add_mode', attrs: {}, content: 'admin_add' },
			{ tag: 'member_link_mode', attrs: {}, content: 'admin_link' }
		])
		await sock.groupCreate('One', [])
		expect(getBinaryNodeChild(query.mock.calls[1]![0], 'create')?.content).toEqual([])
	})

	it('preserves per-person invitation, pending and failed approval outcomes', async () => {
		query.mockResolvedValueOnce({
			tag: 'iq',
			attrs: {},
			content: [
				{
					tag: 'add',
					attrs: {},
					content: [
						{ tag: 'participant', attrs: { jid: '1@lid', error: '403' }, content: [{ tag: 'add_request', attrs: {} }] },
						{
							tag: 'participant',
							attrs: { jid: '2@lid', error: '421' },
							content: [{ tag: 'membership_approval_request', attrs: {} }]
						},
						{
							tag: 'participant',
							attrs: { jid: '3@lid', error: '421' },
							content: [{ tag: 'membership_approval_request', attrs: { error: '419' } }]
						}
					]
				}
			]
		})
		const results = await sock.groupParticipantsUpdate(jid, ['1@lid', '2@lid', '3@lid'], 'add')
		expect(results).toMatchObject([
			{ status: '403', addOutcome: 'invite_required' },
			{ status: '421', addOutcome: 'pending' },
			{ status: '421', requestError: '419' }
		])
		expect(results[2]?.addOutcome).toBeUndefined()
	})

	it.each([true, false])('sets the forwarding restriction to %s', async enabled => {
		query.mockResolvedValueOnce({ tag: 'iq', attrs: {} })
		await sock.groupRestrictForwarded(jid, enabled)
		expect(query).toHaveBeenCalledWith({
			tag: 'iq',
			attrs: { to: jid, type: 'set', xmlns: 'w:g2' },
			content: [{ tag: enabled ? 'no_frequently_forwarded' : 'frequently_forwarded_ok', attrs: {} }]
		})
	})

	it.each([
		[
			{ type: 'group', backoff: '120' },
			{ type: 'group', backoff: 120 }
		],
		[{ participant_limit: '20' }, { participantLimit: 20 }]
	] as const)('retains the server limit %j without retrying an add', async (limit, expected) => {
		query.mockImplementationOnce(async () => {
			const result: BinaryNode = {
				tag: 'iq',
				attrs: { type: 'error' },
				content: [
					{
						tag: 'error',
						attrs: { code: '429', text: 'rate-overlimit' },
						content: [{ tag: 'rate_limit', attrs: limit }]
					}
				]
			}
			assertNodeErrorFree(result)
			return result
		})
		await expect(sock.groupParticipantsUpdate(jid, ['8@lid'], 'add')).rejects.toMatchObject({
			data: 429,
			output: { payload: { rateLimit: expected } }
		})
		expect(query).toHaveBeenCalledTimes(1)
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

	it('skips entries without usernames in participant and join-request lists', () => {
		const plain: BinaryNode[] = [{ tag: 'participant', attrs: { jid: '1@lid' } }]
		expect(getParticipantUsernames(plain)).toBe(getJoinRequestUsernames(plain))
		expect(getParticipantUsernames(plain)).toEqual([])
		expect(
			getJoinRequestUsernames([
				...plain,
				{ tag: 'membership_approval_request', attrs: { jid: '2@lid', username: 'alice', requestor: '3@lid' } }
			])
		).toEqual([{ id: '2@lid', username: 'alice' }])
	})
})
