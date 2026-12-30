import { jest } from '@jest/globals'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { BinaryNode } from '../../WABinary'
import { decodeBinaryNode, getBinaryNodeChild } from '../../WABinary'

/** every node the socket sent, decoded */
const sent: BinaryNode[] = []
/** answers an IQ the socket sent; undefined leaves it unanswered */
let reply: ((request: BinaryNode) => BinaryNode | undefined) | undefined
let deliver: ((frames: BinaryNode[]) => void) | undefined

class FakeSocketClient extends AbstractSocketClient {
	get isOpen() {
		return true
	}
	get isClosed() {
		return false
	}
	get isClosing() {
		return false
	}
	get isConnecting() {
		return false
	}
	connect() {}
	close() {}
	send(data: Uint8Array | string, cb?: (err?: Error) => void) {
		cb?.()
		if (typeof data !== 'string') {
			void decodeBinaryNode(Buffer.from(data))
				.then(node => {
					sent.push(node)
					const response = reply?.(node)
					if (response) {
						setImmediate(() => deliver?.([response]))
					}
				})
				.catch(() => {})
		}

		return true
	}
}

let nextFrames: BinaryNode[] = []

jest.unstable_mockModule('../../Utils/noise-handler', () => ({
	verifyNoiseCertificateChain: () => {},
	makeNoiseHandler: () => ({
		encodeFrame: (data: Uint8Array) => data,
		encrypt: (data: Uint8Array) => data,
		processHandshake: async () => new Uint8Array(),
		finishInit: async () => {},
		decodeFrame: async (_data: Uint8Array, onFrame: (frame: BinaryNode) => void) => {
			const frames = nextFrames
			nextFrames = []
			for (const frame of frames) {
				onFrame(frame)
			}
		}
	})
}))

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { extractCommunityMetadata } = await import('../../Socket/communities')
const { makeSession } = await import('../TestUtils/session')

const setup = async () => {
	const { state, clear } = await makeSession()
	state.creds.me = { id: '15550000001:1@s.whatsapp.net', name: 'Test User' }
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		auth: state,
		markOnlineOnConnect: false,
		fireInitQueries: false,
		defaultQueryTimeoutMs: 5_000
	})
	deliver = frames => {
		nextFrames = frames
		sock.ws.emit('message', Buffer.alloc(0))
	}

	return {
		sock,
		teardown: async () => {
			reply = undefined
			deliver = undefined
			sent.length = 0
			await sock.end(undefined)
			await clear()
		}
	}
}

/** what the server sends for a community (parent group): a <group> carrying <parent/>, not a <community> */
const parentGroupNode = (id: string, subject: string): BinaryNode => ({
	tag: 'group',
	attrs: { id, subject, creation: '1700000000', s_t: '1700000000', creator: '15550000002@s.whatsapp.net' },
	content: [
		{ tag: 'parent', attrs: { default_membership_approval_mode: 'request_required' } },
		{ tag: 'participant', attrs: { jid: '15550000001@s.whatsapp.net', type: 'superadmin' } },
		{
			tag: 'description',
			attrs: { id: 'desc-1' },
			content: [{ tag: 'body', attrs: {}, content: Buffer.from('About') }]
		}
	]
})

const plainGroupNode = (id: string, subject: string): BinaryNode => ({
	tag: 'group',
	attrs: { id, subject, creation: '1700000000', s_t: '1700000000' },
	content: [{ tag: 'participant', attrs: { jid: '15550000001@s.whatsapp.net' } }]
})

const iqResult = (request: BinaryNode, content: BinaryNode[]): BinaryNode => ({
	tag: 'iq',
	attrs: { id: request.attrs.id!, type: 'result', from: 'g.us' },
	content
})

describe('extractCommunityMetadata', () => {
	it('parses a community returned as <group> with <parent/>', () => {
		const meta = extractCommunityMetadata({
			tag: 'iq',
			attrs: { type: 'result' },
			content: [parentGroupNode('120363000000000001', 'My Community')]
		})

		expect(meta.id).toBe('120363000000000001@g.us')
		expect(meta.subject).toBe('My Community')
		expect(meta.isCommunity).toBe(true)
		expect(meta.desc).toBe('About')
		expect(meta.participants).toEqual([
			expect.objectContaining({ id: '15550000001@s.whatsapp.net', admin: 'superadmin' })
		])
	})

	it('still parses a <community> node', () => {
		const meta = extractCommunityMetadata({
			tag: 'iq',
			attrs: { type: 'result' },
			content: [{ ...parentGroupNode('120363000000000001', 'My Community'), tag: 'community' }]
		})

		expect(meta.id).toBe('120363000000000001@g.us')
		expect(meta.subject).toBe('My Community')
	})

	it('throws a Boom with the server error when there is no metadata node', () => {
		expect(() =>
			extractCommunityMetadata({
				tag: 'iq',
				attrs: { type: 'error' },
				content: [{ tag: 'error', attrs: { code: '404', text: 'item-not-found' } }]
			})
		).toThrow('item-not-found')
	})
})

describe('community queries', () => {
	it('communityMetadata reads the <group><parent/> response', async () => {
		reply = request =>
			request.tag === 'iq' && request.attrs.xmlns === 'w:g2'
				? iqResult(request, [parentGroupNode('120363000000000001', 'My Community')])
				: undefined
		const { sock, teardown } = await setup()
		try {
			const meta = await sock.communityMetadata('120363000000000001@g.us')
			expect(meta.subject).toBe('My Community')
			expect(meta.isCommunity).toBe(true)
		} finally {
			await teardown()
		}
	})

	it.each(['communityMetadata', 'communityFetchAllParticipating', 'communityGetInviteInfo'] as const)(
		'%s learns the usernames it returns',
		async method => {
			const community = parentGroupNode('120363000000000001', 'My Community')
			community.attrs.creator = '200000000000001@lid'
			community.attrs.creator_username = 'jane'
			reply = request =>
				request.tag !== 'iq' || request.attrs.xmlns !== 'w:g2'
					? undefined
					: iqResult(
							request,
							method === 'communityFetchAllParticipating'
								? [{ tag: 'groups', attrs: {}, content: [community] }]
								: [community]
						)
			const { sock, teardown } = await setup()
			try {
				await sock[method](method === 'communityGetInviteInfo' ? 'INVITE123' : '120363000000000001@g.us')
				expect(sock.getKnownUsername('200000000000001@lid')).toBe('jane')
			} finally {
				await teardown()
			}
		}
	)

	it('communityGroupInfo, join requests, and participant updates learn usernames', async () => {
		const PARENT = '120363000000000001@g.us'
		const CHILD = '120363000000000002@g.us'
		const subgroup = plainGroupNode('120363000000000002', 'Subgroup')
		subgroup.attrs.creator = '200000000000001@lid'
		subgroup.attrs.creator_username = 'sub.owner'
		const participant: BinaryNode = {
			tag: 'participant',
			attrs: { jid: '200000000000004@lid', username: 'member.name' }
		}
		reply = request => {
			if (request.tag !== 'iq' || request.attrs.xmlns !== 'w:g2') return undefined
			const first = Array.isArray(request.content) ? request.content[0] : undefined
			if (first?.tag === 'query_linked') {
				return iqResult(request, [{ tag: 'linked_group', attrs: { jid: CHILD }, content: [subgroup] }])
			}

			if (first?.tag === 'membership_approval_requests') {
				return iqResult(request, [
					{
						tag: 'membership_approval_requests',
						attrs: {},
						content: [
							{
								tag: 'membership_approval_request',
								attrs: {
									jid: '200000000000002@lid',
									username: 'applicant',
									requestor: '200000000000003@lid',
									requestor_username: 'inviter'
								}
							}
						]
					}
				])
			}

			if (first?.tag === 'membership_requests_action') {
				return iqResult(request, [
					{
						tag: 'membership_requests_action',
						attrs: {},
						content: [{ tag: 'approve', attrs: {}, content: [participant] }]
					}
				])
			}

			if (first?.tag === 'admin') {
				return iqResult(request, [
					{
						tag: 'admin',
						attrs: {},
						content: [{ tag: 'participant', attrs: { jid: '200000000000005@lid', username: 'new.admin' } }]
					}
				])
			}

			return undefined
		}

		const { sock, teardown } = await setup()
		try {
			await sock.communityGroupInfo(PARENT, CHILD)
			await sock.communityRequestParticipantsList(PARENT)
			await sock.communityRequestParticipantsUpdate(PARENT, ['200000000000004@lid'], 'approve')
			await sock.communityParticipantsUpdate(PARENT, ['200000000000005@lid'], 'promote')
			expect(sock.getKnownUsername('200000000000001@lid')).toBe('sub.owner')
			expect(sock.getKnownUsername('200000000000002@lid')).toBe('applicant')
			expect(sock.getKnownUsername('200000000000003@lid')).toBe('inviter')
			expect(sock.getKnownUsername('200000000000004@lid')).toBe('member.name')
			expect(sock.getKnownUsername('200000000000005@lid')).toBe('new.admin')
		} finally {
			await teardown()
		}
	})

	it('communityFetchAllParticipating returns the parent groups from <groups>', async () => {
		reply = request =>
			request.tag === 'iq' && request.attrs.xmlns === 'w:g2'
				? iqResult(request, [
						{
							tag: 'groups',
							attrs: {},
							content: [
								parentGroupNode('120363000000000001', 'My Community'),
								plainGroupNode('120363000000000002', 'Plain group')
							]
						}
					])
				: undefined
		const { sock, teardown } = await setup()
		try {
			const all = await sock.communityFetchAllParticipating()
			expect(Object.keys(all)).toEqual(['120363000000000001@g.us'])
			expect(all['120363000000000001@g.us']?.subject).toBe('My Community')
			expect(all['120363000000000001@g.us']?.isCommunity).toBe(true)
		} finally {
			await teardown()
		}
	})

	it('communityLeave sends <linked_groups parent_group_jid> inside <leave>', async () => {
		const COMMUNITY = '120363000000000001@g.us'
		reply = request => (request.tag === 'iq' && request.attrs.xmlns === 'w:g2' ? iqResult(request, []) : undefined)
		const { sock, teardown } = await setup()
		try {
			await sock.communityLeave(COMMUNITY)
			const req = sent.find(n => n.tag === 'iq' && n.attrs.xmlns === 'w:g2')
			expect(req?.attrs).toMatchObject({ to: '@g.us', type: 'set', xmlns: 'w:g2' })
			expect(req?.content).toEqual([
				{
					tag: 'leave',
					attrs: {},
					content: [{ tag: 'linked_groups', attrs: { parent_group_jid: COMMUNITY } }]
				}
			])
		} finally {
			await teardown()
		}
	})

	it('communityJoinApprovalMode sends <group_join> inside <membership_approval_mode>', async () => {
		const COMMUNITY = '120363000000000001@g.us'
		reply = request => (request.tag === 'iq' && request.attrs.xmlns === 'w:g2' ? iqResult(request, []) : undefined)
		const { sock, teardown } = await setup()
		try {
			await sock.communityJoinApprovalMode(COMMUNITY, 'on')
			const req = sent.find(n => n.tag === 'iq' && n.attrs.xmlns === 'w:g2')
			expect(req?.attrs).toMatchObject({ to: COMMUNITY, type: 'set', xmlns: 'w:g2' })
			expect(req?.content).toEqual([
				{
					tag: 'membership_approval_mode',
					attrs: {},
					content: [{ tag: 'group_join', attrs: { state: 'on' } }]
				}
			])
		} finally {
			await teardown()
		}
	})

	it.each(['group', 'membership_approval_request'] as const)(
		'communityAcceptInvite reads jid from <%s> response',
		async responseTag => {
			const COMMUNITY = '120363000000000001@g.us'
			reply = request =>
				request.tag === 'iq' && request.attrs.xmlns === 'w:g2'
					? iqResult(request, [{ tag: responseTag, attrs: { jid: COMMUNITY } }])
					: undefined
			const { sock, teardown } = await setup()
			try {
				const jid = await sock.communityAcceptInvite('INVITE_CODE')
				expect(jid).toBe(COMMUNITY)
			} finally {
				await teardown()
			}
		}
	)

	it.each(['promote', 'demote'] as const)(
		'communityParticipantsUpdate wraps %s in <admin> and parses <admin> response with phoneNumber',
		async action => {
			const COMMUNITY = '120363000000000001@g.us'
			const LID = '200000000000002@lid'
			const PN = '15550000002@s.whatsapp.net'
			reply = request =>
				request.tag === 'iq' && request.attrs.xmlns === 'w:g2'
					? iqResult(request, [
							{
								tag: 'admin',
								attrs: {},
								content: [{ tag: 'participant', attrs: { jid: LID, phone_number: PN, type: 'admin' } }]
							}
						])
					: undefined
			const { sock, teardown } = await setup()
			try {
				const res = await sock.communityParticipantsUpdate(COMMUNITY, [LID], action)
				const req = sent.find(n => n.tag === 'iq' && n.attrs.xmlns === 'w:g2')
				expect(req?.content).toEqual([
					{
						tag: 'admin',
						attrs: {},
						content: [{ tag: action, attrs: {}, content: [{ tag: 'participant', attrs: { jid: LID } }] }]
					}
				])
				expect(res).toEqual([expect.objectContaining({ status: '200', jid: LID, phoneNumber: PN })])
			} finally {
				await teardown()
			}
		}
	)

	it('communityCreate handles <group id="...@g.us"> without double-appending @g.us', async () => {
		const COMMUNITY = '120363000000000001@g.us'
		reply = request => {
			if (request.tag !== 'iq' || request.attrs.xmlns !== 'w:g2') return undefined
			if (request.attrs.type === 'set') {
				return iqResult(request, [parentGroupNode(COMMUNITY, 'My Community')])
			}

			return iqResult(request, [parentGroupNode('120363000000000001', 'My Community')])
		}

		const { sock, teardown } = await setup()
		try {
			const meta = await sock.communityCreate('My Community', 'Desc')
			expect(meta?.id).toBe(COMMUNITY)
			const metadataQuery = sent.find(n => n.tag === 'iq' && n.attrs.type === 'get')
			expect(metadataQuery?.attrs.to).toBe(COMMUNITY)
		} finally {
			await teardown()
		}
	})

	it('extractCommunityMetadata parses <community> addressing_mode attr, default_sub_group, and participant phoneNumber', () => {
		const meta = extractCommunityMetadata({
			tag: 'iq',
			attrs: { type: 'result' },
			content: [
				{
					tag: 'community',
					attrs: {
						id: '120363000000000001',
						subject: 'Announce',
						addressing_mode: 'lid',
						creation: '1700000000',
						s_t: '1700000000'
					},
					content: [
						{ tag: 'default_sub_group', attrs: {} },
						{
							tag: 'participant',
							attrs: {
								jid: '200000000000002@lid',
								phone_number: '15550000002@s.whatsapp.net',
								username: 'alice',
								type: 'admin'
							}
						}
					]
				}
			]
		})
		expect(meta.addressingMode).toBe('lid')
		expect(meta.isCommunityAnnounce).toBe(true)
		expect(meta.participants).toEqual([
			{
				id: '200000000000002@lid',
				phoneNumber: '15550000002@s.whatsapp.net',
				lid: undefined,
				username: 'alice',
				admin: 'admin'
			}
		])
	})
})

const parent = '100@g.us'
const group = '101@g.us'
const hint = '102@g.us'

const mexReply = (data: unknown) => (request: BinaryNode) =>
	iqResult(request, [{ tag: 'result', attrs: {}, content: Buffer.from(JSON.stringify({ data })) }])

const expectMex = (queryId: string, variables: unknown) => {
	const request = sent.at(-1)
	expect(request?.attrs).toMatchObject({ type: 'get', xmlns: 'w:mex', to: '@s.whatsapp.net' })
	const q = getBinaryNodeChild(request, 'query')
	expect(q?.attrs.query_id).toBe(queryId)
	expect(JSON.parse(Buffer.from(q?.content as Uint8Array).toString())).toEqual({ variables })
}

describe('community directory', () => {
	it('lists the announcements group first and reads subgroup counts separately', async () => {
		const { sock, teardown } = await setup()
		try {
			const node = {
				id: group,
				subject: { value: 'General', creation_time: '123' },
				properties: { general_chat: true, hidden_group: true, membership_approval_mode_enabled: true },
				membership_approval_requests: { total_count: 1 }
			}
			reply = mexReply({
				xwa2_group_query_by_id: {
					default_sub_group: { id: hint, subject: { value: 'News', creation_time: '100' } },
					sub_groups: { edges: [{ node }] }
				}
			})
			expect(await sock.communitySubgroups(parent, hint)).toMatchObject([
				{ id: hint, defaultSubgroup: true, subject: 'News' },
				{
					id: group,
					defaultSubgroup: false,
					parentGroupId: parent,
					subject: 'General',
					subjectTime: 123,
					generalSubgroup: true,
					hiddenSubgroup: true,
					membershipApprovalMode: true,
					membershipApprovalRequest: true
				}
			])
			expectMex('9935467776504344', { group_id: parent, query_context: 'INTERACTIVE', sub_group_hint_id: hint })
			reply = mexReply({
				xwa2_group_query_by_id: { sub_groups: { edges: [{ node: { id: group, total_participants_count: 12 } }] } }
			})
			expect(await sock.communitySubgroupCounts(parent, hint)).toEqual([{ id: group, participantCount: 12 }])
			expectMex('24079399904996141', {
				input: { group_jid: parent, query_context: 'INTERACTIVE', sub_group_jid_hint: hint }
			})
		} finally {
			await teardown()
		}
	})

	it('rejects missing announcements, incomplete edges and invalid hints', async () => {
		const { sock, teardown } = await setup()
		try {
			await expect(sock.communitySubgroups(parent, '7@lid')).rejects.toMatchObject({ output: { statusCode: 400 } })
			expect(sent).toHaveLength(0)
			reply = mexReply({ xwa2_group_query_by_id: { sub_groups: { edges: [{ node: null }] } } })
			await expect(sock.communitySubgroups(parent)).rejects.toMatchObject({ output: { statusCode: 502 } })
			await expect(sock.communitySubgroupCounts(parent)).rejects.toMatchObject({ output: { statusCode: 502 } })
		} finally {
			await teardown()
		}
	})
})

describe('linked subgroup membership', () => {
	it('previews the requested group and distinguishes a 304 from a pending request', async () => {
		const { sock, teardown } = await setup()
		try {
			const preview = (jid: string, attrs: Record<string, string>) => (request: BinaryNode) =>
				iqResult(request, [
					{
						tag: 'linked_group',
						attrs: { jid },
						content: [
							{
								tag: 'group',
								attrs: { id: '101', subject: 'General', size: '12' },
								content: [
									{
										tag: 'membership_approval_mode',
										attrs: {},
										content: [{ tag: 'group_join', attrs: { state: 'on' } }]
									},
									{ tag: 'membership_approval_request', attrs },
									{ tag: 'admin_request_required', attrs: {} },
									{ tag: 'hidden_group', attrs: {} },
									{ tag: 'suspended', attrs: {} }
								]
							}
						]
					}
				])
			reply = preview(group, { error: '304' })
			expect(await sock.communityGroupInfo(parent, group, hint)).toMatchObject({
				id: group,
				linkedParent: parent,
				subject: 'General',
				size: 12,
				joinApprovalMode: true,
				membershipApprovalRequest: false,
				adminRequestRequired: true,
				hiddenSubgroup: true,
				suspended: true
			})
			expect(sent.at(-1)).toMatchObject({
				attrs: { to: parent, xmlns: 'w:g2', type: 'get' },
				content: [{ tag: 'query_linked', attrs: { type: 'sub_group', jid: group, sub_group_jid: hint } }]
			})
			reply = preview(group, {})
			expect((await sock.communityGroupInfo(parent, group)).membershipApprovalRequest).toBe(true)
			reply = preview(hint, {})
			await expect(sock.communityGroupInfo(parent, group)).rejects.toMatchObject({ output: { statusCode: 502 } })
		} finally {
			await teardown()
		}
	})

	it('distinguishes a pending request from joining the announcements group and propagates refusals', async () => {
		const { sock, teardown } = await setup()
		try {
			reply = request => iqResult(request, [{ tag: 'membership_approval_request', attrs: {} }])
			expect(await sock.communityJoinGroup(parent, group)).toEqual({ jid: group, outcome: 'pending' })
			expect(sent.at(-1)).toMatchObject({
				attrs: { to: parent, xmlns: 'w:g2', type: 'set' },
				content: [{ tag: 'join_linked_group', attrs: { type: 'sub_group', jid: group } }]
			})
			reply = request => iqResult(request, [])
			expect(await sock.communityJoinGroup(parent, hint, 'default_sub_group')).toEqual({ jid: hint, outcome: 'joined' })
			expect(sent.at(-1)?.content).toMatchObject([
				{ tag: 'join_linked_group', attrs: { type: 'default_sub_group', jid: hint } }
			])
			reply = request => ({
				tag: 'iq',
				attrs: { id: request.attrs.id ?? '', type: 'error' },
				content: [{ tag: 'error', attrs: { code: '403', text: 'forbidden' } }]
			})
			await expect(sock.communityJoinGroup(parent, group)).rejects.toThrow('forbidden')
		} finally {
			await teardown()
		}
	})
})

it('transfers ownership to one admin and checks the community in the response', async () => {
	const { sock, teardown } = await setup()
	try {
		await expect(sock.communityTransferOwnership(parent, group)).rejects.toMatchObject({ output: { statusCode: 400 } })
		expect(sent).toHaveLength(0)
		reply = mexReply({ xwa2_group_update_users_role: { group_id: parent } })
		await sock.communityTransferOwnership(parent, '7:1@lid')
		expectMex('29643783178598899', {
			input: { group_id: parent, role_updates: [{ new_role: 'SUPERADMIN_MEMBER', user_jid: '7@lid' }] }
		})
		reply = mexReply({ xwa2_group_update_users_role: { group_id: group } })
		await expect(sock.communityTransferOwnership(parent, '7@lid')).rejects.toMatchObject({
			output: { statusCode: 502 }
		})
		expect(sent).toHaveLength(2)
	} finally {
		await teardown()
	}
})

describe('subgroup suggestions', () => {
	const owner = '7@lid'
	const proposal = { subject: 'Gardening', description: 'Plants' }
	it('lists proposals with their owners and rejects incomplete responses', async () => {
		const { sock, teardown } = await setup()
		try {
			const node = {
				id: group,
				creator: { id: owner },
				creation_time: '123',
				subject: { value: proposal.subject },
				description: { value: proposal.description },
				is_existing_group: false,
				hidden_group: false,
				total_participants_count: 0
			}
			reply = mexReply({ xwa2_group_query_by_id: { sub_group_suggestions: { edges: [{ node }] } } })
			expect(await sock.communitySuggestions(parent, hint)).toEqual([
				{
					id: group,
					parentGroupId: parent,
					owner,
					creation: 123,
					subject: proposal.subject,
					desc: proposal.description,
					isExistingGroup: false,
					hiddenSubgroup: false,
					participantCount: 0
				}
			])
			expectMex('23972005349071865', { group_id: parent, sub_group_hint_id: hint, query_context: 'INTERACTIVE' })
			reply = mexReply({
				xwa2_group_query_by_id: { sub_group_suggestions: { edges: [{ node: { ...node, creator: null } }] } }
			})
			await expect(sock.communitySuggestions(parent, hint)).rejects.toMatchObject({ output: { statusCode: 502 } })
		} finally {
			await teardown()
		}
	})

	it('sends the proposed settings and omits a description WhatsApp refused', async () => {
		const { sock, teardown } = await setup()
		try {
			reply = request =>
				iqResult(request, [
					{
						tag: 'sub_group_suggestion',
						attrs: { jid: group, creator: owner, creation: '123' },
						content: [{ tag: 'description', attrs: { error: '400' } }]
					}
				])
			const suggestion = await sock.communitySuggestGroup(parent, {
				...proposal,
				restrict: true,
				announce: true,
				memberAddMode: 'admin_add',
				joinApprovalMode: false,
				memberShareGroupHistoryMode: 'all_member_share'
			})
			expect(suggestion).toEqual({
				id: group,
				parentGroupId: parent,
				owner,
				creation: 123,
				subject: proposal.subject,
				isExistingGroup: false
			})
			expect(sent.at(-1)).toMatchObject({
				attrs: { to: parent, xmlns: 'w:g2', type: 'set' },
				content: [
					{
						tag: 'sub_group_suggestion',
						attrs: {},
						content: [
							{ tag: 'subject', content: Buffer.from(proposal.subject) },
							{ tag: 'description', content: [{ tag: 'body', content: Buffer.from(proposal.description) }] },
							{ tag: 'locked' },
							{ tag: 'announcement' },
							{ tag: 'membership_approval_mode', content: [{ tag: 'group_join', attrs: { state: 'off' } }] },
							{ tag: 'member_add_mode', content: Buffer.from('admin_add') },
							{ tag: 'member_share_group_history_mode', content: Buffer.from('all_member_share') }
						]
					}
				]
			})
			reply = request => iqResult(request, [])
			await expect(sock.communitySuggestGroup(parent, proposal)).rejects.toMatchObject({ output: { statusCode: 502 } })
			expect(getBinaryNodeChild(sent.at(-1), 'sub_group_suggestion')?.content).toMatchObject([
				{ tag: 'subject' },
				{ tag: 'description' },
				{ tag: 'membership_approval_mode', content: [{ tag: 'group_join', attrs: { state: 'on' } }] },
				{ tag: 'member_add_mode', content: Buffer.from('all_member_add') },
				{ tag: 'member_share_group_history_mode', content: Buffer.from('admin_share') }
			])
			await expect(sock.communitySuggestGroup(parent, { subject: ' ' })).rejects.toMatchObject({
				output: { statusCode: 400 }
			})
		} finally {
			await teardown()
		}
	})

	it.each(['approve', 'reject', 'cancel'] as const)(
		'reports mixed results for %s without assuming a missing result succeeded',
		async action => {
			const { sock, teardown } = await setup()
			try {
				const targets = [
					{ id: group, owner },
					{ id: hint, owner }
				]
				const entries = targets.map(
					({ id }): BinaryNode => ({
						tag: 'sub_group_suggestion',
						attrs: action === 'cancel' ? { jid: id } : { jid: id, creator: owner }
					})
				)
				const wrapper = (content: BinaryNode[]) => ({
					tag: 'sub_group_suggestions_action',
					attrs: {},
					content: [{ tag: action, attrs: {}, content }]
				})
				reply = request =>
					iqResult(request, [
						wrapper(entries.map((item, i) => (i ? { ...item, attrs: { ...item.attrs, error: '404' } } : item)))
					])
				expect(await sock.communityReviewSuggestions(parent, targets, action)).toEqual(
					targets.map(({ id }, i) => ({ id, ...(action === 'cancel' ? {} : { owner }), status: i ? '404' : '200' }))
				)
				expect(sent.at(-1)).toMatchObject({
					attrs: { to: parent, xmlns: 'w:g2', type: 'set' },
					content: [wrapper(entries)]
				})
				// the owner can come back in the other address form after the action went through
				reply = request =>
					iqResult(request, [
						wrapper([
							{ tag: 'sub_group_suggestion', attrs: { jid: targets[0]!.id, creator: '15550000009@s.whatsapp.net' } }
						])
					])
				expect(await sock.communityReviewSuggestions(parent, targets, action)).toEqual([
					{
						id: targets[0]!.id,
						...(action === 'cancel' ? {} : { owner: '15550000009@s.whatsapp.net' }),
						status: '200'
					},
					...targets.slice(1).map(({ id }) => ({ id, ...(action === 'cancel' ? {} : { owner }), status: 'unknown' }))
				])
				reply = request => iqResult(request, [wrapper([])])
				await expect(sock.communityReviewSuggestions(parent, targets, action)).rejects.toMatchObject({
					output: { statusCode: 502 }
				})
				if (action !== 'cancel')
					await expect(sock.communityReviewSuggestions(parent, [{ id: group }], action)).rejects.toMatchObject({
						output: { statusCode: 400 }
					})
			} finally {
				await teardown()
			}
		}
	)
})

it('sets direct group creation permission and rejects changes to inactive communities', async () => {
	const { sock, teardown } = await setup()
	try {
		reply = mexReply({ xwa2_group_update_property: { id: parent, state: 'ACTIVE' } })
		await sock.communityAllowMemberGroupCreation(parent, false)
		expectMex('9418211574894172', { group_id: parent, update: { allow_non_admin_sub_group_creation: false } })
		reply = mexReply({ xwa2_group_update_property: { id: parent, state: 'INACTIVE' } })
		await expect(sock.communityAllowMemberGroupCreation(parent, true)).rejects.toMatchObject({
			output: { statusCode: 405 }
		})
	} finally {
		await teardown()
	}
})
