import { jest } from '@jest/globals'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { BaileysEventMap, Chat, ChatUpdate, Contact, GroupMetadata, SocketConfig, WAMessage } from '../../Types'
import type { BinaryNode } from '../../WABinary'
import { decodeBinaryNode } from '../../WABinary'

/** every node the socket sent, decoded */
const sent: BinaryNode[] = []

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
const { WAMessageStubType } = await import('../../Types')
const { default: makeWASocket } = await import('../../Socket')
const { getFirstSync } = await import('../../Utils/first-sync-settings')
const { makeSession } = await import('../TestUtils/session')
const { makeCacheableSignalKeyStore, useSqliteAuthState } = await import('../../Utils')

const settle = (ms = 100) => new Promise(resolve => setTimeout(resolve, ms))

const ME = '15550000001:1@s.whatsapp.net'
const REQUESTER_LID = '200000000000001@lid'
const REQUESTER_PN = '15550000002@s.whatsapp.net'
const ADMIN_LID = '300000000000001@lid'

const GROUP = '120363000000000001@g.us'

const setup = async (config: Partial<SocketConfig> = {}) => {
	const { state, clear } = await makeSession()
	state.creds.me = { id: ME, name: 'Test User' }
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		auth: state,
		markOnlineOnConnect: false,
		fireInitQueries: false,
		...config
	})
	const participantsChanged = jest.fn()
	sock.ev.on('group-participants.update', participantsChanged)
	const updates: Partial<Contact>[] = []
	sock.ev.on('contacts.update', u => updates.push(...u))
	const upserts: WAMessage[] = []
	sock.ev.on('messages.upsert', ({ messages }) => upserts.push(...messages))
	const groupUpdates: Partial<GroupMetadata>[] = []
	sock.ev.on('groups.update', u => groupUpdates.push(...u))

	return {
		sock,
		participantsChanged,
		groupUpdates,
		updates,
		upserts,
		receive: async (node: BinaryNode) => {
			const sentBefore = sent.length
			nextFrames = [node]
			sock.ws.emit('message', Buffer.alloc(0))
			// the ack goes out once the notification is handled
			const deadline = Date.now() + 4_000
			while (!sent.slice(sentBefore).some(reply => reply.attrs.id === node.attrs.id) && Date.now() < deadline) {
				await settle(10)
			}

			sock.ev.flush()
			await settle(10)
		},
		teardown: async () => {
			sent.length = 0
			await sock.end(undefined)
			await clear()
		}
	}
}

const groupNotification = (attrs: Record<string, string>, child: BinaryNode): BinaryNode => ({
	tag: 'notification',
	attrs: { id: 'gp2-1', from: GROUP, type: 'w:gp2', t: '1700000000', ...attrs },
	content: [child]
})

describe('w:gp2 notification push name', () => {
	let client: Awaited<ReturnType<typeof setup>>
	beforeEach(async () => {
		client = await setup()
	})
	afterEach(async () => {
		await client.teardown()
	})

	it('sends the settings that waited for a new group', async () => {
		const chats: Partial<Chat>[] = []
		client.sock.ev.on('chats.upsert', list => chats.push(...list))
		client.sock.ev.on('chats.update', list => chats.push(...list))
		const update: ChatUpdate = { id: GROUP, muteEndTime: 7, conditional: () => undefined }
		getFirstSync(client.sock.ev)!.sink.emit('chats.update', [update])
		const group = { tag: 'group', attrs: { id: GROUP, subject: 'New', creation: '1700000000' }, content: [] }
		await client.receive(groupNotification({ participant: ADMIN_LID }, { tag: 'create', attrs: {}, content: [group] }))
		expect(Object.assign({}, ...chats)).toMatchObject({ id: GROUP, name: 'New', muteEndTime: 7 })
	})

	it('processes all siblings and each applicant in order and acknowledges once', async () => {
		const requests = jest.fn()
		const pending = jest.fn()
		client.sock.ev.on('group.join-request', requests)
		client.sock.ev.on('group.membership-request', pending)
		const attrs = { request_method: 'non_admin_add', parent_group_jid: '9@g.us', suppress_sys_msg: 'true' }
		const actorPn = '3@s.whatsapp.net'
		const node = groupNotification(
			{ participant: ADMIN_LID, participant_pn: actorPn, notify: 'Admin' },
			{ tag: 'unknown', attrs: {} }
		)
		node.content = [
			{ tag: 'subject', attrs: { subject: 'First' } },
			{ tag: 'unknown', attrs: {} },
			{ tag: 'missing_participant_identification', attrs: {} },
			{ tag: 'create', attrs: {} },
			{
				tag: 'created_membership_requests',
				attrs,
				content: [
					{ tag: 'requested_user', attrs: { jid: REQUESTER_LID, phone_number: REQUESTER_PN, username: 'first' } },
					{ tag: 'requested_user', attrs: { jid: '7@lid' } }
				]
			},
			{ tag: 'membership_approval_request', attrs },
			{
				tag: 'revoked_membership_requests',
				attrs: {},
				content: [
					{ tag: 'participant', attrs: { jid: ADMIN_LID } },
					{ tag: 'participant', attrs: { jid: REQUESTER_LID } }
				]
			},
			{ tag: 'suspended', attrs: {} },
			{ tag: 'unsuspended', attrs: {} },
			{ tag: 'announcement', attrs: {} }
		]
		await client.receive(node)
		expect(sent.filter(reply => reply.tag === 'ack' && reply.attrs.id === node.attrs.id)).toHaveLength(1)
		expect(client.upserts.map(message => message.key.id)).toEqual([
			'gp2-1',
			'gp2-1-1',
			'gp2-1-2',
			'gp2-1-3',
			'gp2-1-4',
			'gp2-1-5'
		])
		expect(client.upserts.every(message => message.pushName === 'Admin')).toBe(true)
		expect(requests.mock.calls.map(([request]) => request)).toEqual([
			expect.objectContaining({
				participant: REQUESTER_LID,
				participantPn: REQUESTER_PN,
				participantUsername: 'first',
				authorPn: actorPn,
				action: 'created',
				method: 'non_admin_add',
				parentGroupJid: '9@g.us',
				suppressSystemMessage: true
			}),
			expect.objectContaining({ participant: '7@lid', participantPn: undefined, action: 'created' }),
			expect.objectContaining({ participant: ADMIN_LID, action: 'revoked' }),
			expect.objectContaining({ participant: REQUESTER_LID, action: 'rejected' })
		])
		expect(pending).toHaveBeenCalledWith({
			id: GROUP,
			method: 'non_admin_add',
			parentGroupJid: '9@g.us',
			timestamp: 1700000000
		})
		expect(Object.assign({}, ...client.groupUpdates)).toMatchObject({
			subject: 'First',
			missingParticipantIdentification: true,
			suspended: false,
			announce: true
		})
	})
	it('keeps the known subject owner when a new subject comes without one', async () => {
		const stored = {
			subjectOwner: ADMIN_LID,
			subjectOwnerPn: '15550000003@s.whatsapp.net',
			subjectOwnerUsername: 'admin',
			subjectTime: 1
		}
		await client.receive(
			groupNotification(
				{ participant: REQUESTER_LID },
				{ tag: 'subject', attrs: { subject: 'Without owner', s_t: '2' } }
			)
		)
		expect(Object.assign({}, stored, ...client.groupUpdates)).toMatchObject({
			...stored,
			subject: 'Without owner',
			subjectTime: 2
		})

		await client.receive(
			groupNotification(
				{ id: 'gp2-2', participant: REQUESTER_LID },
				{ tag: 'subject', attrs: { subject: 'With owner', s_o: REQUESTER_LID } }
			)
		)
		expect(Object.assign({}, stored, ...client.groupUpdates)).toMatchObject({
			subject: 'With owner',
			subjectOwner: REQUESTER_LID,
			subjectOwnerPn: undefined,
			subjectOwnerUsername: undefined,
			subjectTime: 2
		})
	})

	it('only falls back to the actor for a childless creation', async () => {
		const node = groupNotification(
			{ participant: REQUESTER_LID, participant_pn: REQUESTER_PN },
			{ tag: 'unknown', attrs: {} }
		)
		node.content = [
			{ tag: 'revoked_membership_requests', attrs: {} },
			{ tag: 'created_membership_requests', attrs: {}, content: [{ tag: 'unknown', attrs: {} }] },
			{ tag: 'created_membership_requests', attrs: { request_method: 'invite_link' } }
		]
		await client.receive(node)
		expect(client.upserts).toHaveLength(1)
		expect(JSON.parse(client.upserts[0]!.messageStubParameters[0]!)).toEqual({ lid: REQUESTER_LID, pn: REQUESTER_PN })
	})
	it('names dirty groups without fetching all groups or creating stubs', async () => {
		const dirty = jest.fn()
		client.sock.ev.on('groups.dirty', dirty)
		await client.receive(
			groupNotification(
				{ from: '@g.us' },
				{
					tag: 'groups_dirty',
					attrs: {},
					content: [GROUP, GROUP, ADMIN_LID, '2@g.us'].map(jid => ({ tag: 'group', attrs: { jid } }))
				}
			)
		)
		expect(dirty).toHaveBeenCalledWith([GROUP, '2@g.us'])
		expect(client.upserts).toHaveLength(0)
		expect(sent.map(node => node.tag)).toEqual(['ack'])
	})

	it('keeps community links and linked roles separate from ordinary group changes', async () => {
		const links = jest.fn()
		const roles = jest.fn()
		client.sock.ev.on('community.groups.update', links)
		client.sock.ev.on('community-participants.update', roles)
		const group = {
			tag: 'group',
			attrs: { jid: '2@g.us', subject: 'Other', s_t: '7' },
			content: [{ tag: 'hidden_group', attrs: {} }]
		}
		const node = groupNotification({ participant: ADMIN_LID }, { tag: 'unknown', attrs: {} })
		node.content = [
			{ tag: 'link', attrs: { link_type: 'parent_group' }, content: [group] },
			{ tag: 'link', attrs: { link_type: 'sibling_group' }, content: [group] },
			{ tag: 'link', attrs: { link_type: 'sub_group' }, content: [group] },
			{ tag: 'link', attrs: { link_type: 'unknown' } },
			...['linked_group_promote', 'linked_group_demote'].map(tag => ({
				tag,
				attrs: { jid: '2@g.us' },
				content: [
					{
						tag: 'participant',
						attrs: { jid: REQUESTER_LID, join_time: '22', group_history_sent_state: 'NOTICE_SENT' }
					}
				]
			})),
			{ tag: 'unlink', attrs: { unlink_type: 'parent_group', unlink_reason: 'delete_parent' }, content: [group] }
		]
		await client.receive(node)
		expect(links).toHaveBeenCalledTimes(4)
		expect(links.mock.calls[1]?.[0]).toMatchObject({
			direction: 'sibling_group',
			groups: [{ id: '2@g.us', subjectTime: 7, hiddenGroup: true }]
		})
		expect(links.mock.calls[3]?.[0]).toMatchObject({
			action: 'unlink',
			direction: 'parent_group',
			reason: 'delete_parent'
		})
		expect(client.groupUpdates.at(-1)).toHaveProperty('linkedParent', undefined)
		expect(roles.mock.calls.map(([role]) => role)).toMatchObject([
			{
				action: 'promote',
				linkedGroupJid: '2@g.us',
				participants: [{ id: REQUESTER_LID, joinTime: 22, historySentState: 'NOTICE_SENT' }]
			},
			{ action: 'demote' }
		])
		expect(client.participantsChanged).not.toHaveBeenCalled()
		expect(client.upserts).toHaveLength(0)
	})

	it('reports deletion, report arrival and revoked invites without synthetic messages', async () => {
		const deleted = jest.fn(),
			reported = jest.fn(),
			revoked = jest.fn()
		client.sock.ev.on('groups.delete', deleted)
		client.sock.ev.on('group.admin-report', reported)
		client.sock.ev.on('group.invite-revoked', revoked)
		const node = groupNotification({ participant: ADMIN_LID }, { tag: 'unknown', attrs: {} })
		node.content = [
			{ tag: 'reports', attrs: {} },
			{ tag: 'revoke', attrs: {}, content: [{ tag: 'participant', attrs: { jid: REQUESTER_LID, expiration: '100' } }] },
			{ tag: 'delete', attrs: { reason: 'integrity_delete_parent' } }
		]
		await client.receive(node)
		expect(deleted).toHaveBeenCalledWith({
			id: GROUP,
			reason: 'integrity_delete_parent',
			timestamp: 1700000000,
			author: ADMIN_LID
		})
		expect(reported).toHaveBeenCalledWith({ id: GROUP, timestamp: 1700000000 })
		expect(revoked).toHaveBeenCalledWith({ id: GROUP, participant: REQUESTER_LID, expiration: 100, author: ADMIN_LID })
		expect(client.upserts).toHaveLength(0)
	})

	it('keeps setting details and clears restrictions and descriptions', async () => {
		const node = groupNotification({ participant: ADMIN_LID }, { tag: 'unknown', attrs: {} })
		node.content = [
			{ tag: 'subject', attrs: { subject: 'New', s_o: ADMIN_LID, s_t: '15' } },
			{ tag: 'description', attrs: { id: 'v2' }, content: [{ tag: 'delete', attrs: {} }] },
			{ tag: 'locked', attrs: { threshold: '8' } },
			{ tag: 'growth_locked', attrs: { type: 'invite', expiration: '400' } },
			{
				tag: 'membership_approval_mode',
				attrs: { triggered: 'policy' },
				content: [{ tag: 'group_join', attrs: { state: 'on' } }]
			},
			...[
				'no_frequently_forwarded',
				'allow_non_admin_sub_group_creation',
				'auto_add_disabled',
				'group_safety_check'
			].map(tag => ({ tag, attrs: {} }))
		]
		await client.receive(node)
		expect(Object.assign({}, ...client.groupUpdates)).toMatchObject({
			subject: 'New',
			subjectOwner: ADMIN_LID,
			subjectTime: 15,
			descId: 'v2',
			desc: undefined,
			restrict: true,
			restrictThreshold: '8',
			growthLock: { type: 'invite', expiration: 400 },
			joinApprovalMode: true,
			joinApprovalTrigger: 'policy',
			noFrequentlyForwarded: true,
			allowNonAdminSubGroupCreation: true,
			autoAddDisabled: true,
			groupSafetyCheck: true
		})
		node.attrs.id = 'change-2'
		node.content = [
			'unlocked',
			'growth_unlocked',
			'frequently_forwarded_ok',
			'not_allow_non_admin_sub_group_creation'
		].map(tag => ({ tag, attrs: {} }))
		await client.receive(node)
		expect(Object.assign({}, ...client.groupUpdates)).toMatchObject({
			restrict: false,
			restrictThreshold: undefined,
			growthLock: null,
			noFrequentlyForwarded: false,
			allowNonAdminSubGroupCreation: false
		})
	})
	it('reads group property pushes, preserves false and accepts only a valid owner change', async () => {
		const owners = jest.fn()
		client.sock.ev.on('community.owner.update', owners)
		let index = 0
		const send = (op_name: string, data: unknown) =>
			client.receive({
				tag: 'notification',
				attrs: { type: 'mex', from: '@s.whatsapp.net', id: String(++index), t: '100' },
				content: [{ tag: 'update', attrs: { op_name }, content: Buffer.from(JSON.stringify({ data })) }]
			})
		const property = (name: string, properties: Record<string, unknown>) =>
			send(name, {
				xwa2_notify_group_on_prop_change: {
					id: GROUP,
					properties,
					update_time: '120000',
					updated_by: { id: ADMIN_LID }
				}
			})
		await property('NotificationGroupPropertyUpdate', { allow_non_admin_sub_group_creation: false })
		await property('NotificationGroupHiddenPropertyUpdate', { hidden_group: false })
		await property('NotificationGroupSafetyCheckPropertyUpdate', { group_safety_check: true })
		await property('NotificationGroupMemberLinkPropertyUpdate', { member_link_mode: 'ALL_MEMBER_LINK' })
		await property('NotificationGroupMemberLinkPropertyUpdate', { member_link_mode: 'UNKNOWN' })
		expect(client.groupUpdates).toHaveLength(4)
		expect(Object.assign({}, ...client.groupUpdates)).toMatchObject({
			author: ADMIN_LID,
			propertyUpdateTime: 120,
			allowNonAdminSubGroupCreation: false,
			hiddenGroup: false,
			groupSafetyCheck: true,
			memberLinkMode: 'all_member_link'
		})
		for (const new_role of ['ADMIN_MEMBER', 'SUPERADMIN_MEMBER']) {
			await send('NotificationCommunityOwnerUpdate', {
				xwa2_notify_group_on_participants_roles_change: {
					id: GROUP,
					update_time: '120000',
					updated_by: { id: ADMIN_LID },
					role_updates: [{ new_role, user: { jid: REQUESTER_LID } }]
				}
			})
		}

		expect(owners).toHaveBeenCalledTimes(1)
		expect(owners).toHaveBeenCalledWith({ id: GROUP, oldOwner: ADMIN_LID, newOwner: REQUESTER_LID, timestamp: 120 })
	})
	it('keeps the legacy pending add observable without making the group writable', async () => {
		const updates = jest.fn()
		client.sock.ev.on('chats.update', updates)
		const add = (pending: boolean) =>
			client.sock.upsertMessage(
				{
					key: { remoteJid: GROUP, id: pending ? 'pending' : 'joined', participant: ADMIN_LID },
					messageStubType: WAMessageStubType.GROUP_PARTICIPANT_ADD,
					messageStubParameters: [JSON.stringify({ id: ME, joinRequestPending: pending })],
					messageTimestamp: 123
				},
				'notify'
			)
		await add(true)
		client.sock.ev.flush()
		expect(client.participantsChanged).toHaveBeenCalledWith(
			expect.objectContaining({
				action: 'add',
				participants: [expect.objectContaining({ joinRequestPending: true })]
			})
		)
		expect(updates).not.toHaveBeenCalledWith([expect.objectContaining({ id: GROUP, readOnly: false })])
		await add(false)
		client.sock.ev.flush()
		expect(updates).toHaveBeenCalledWith([expect.objectContaining({ id: GROUP, readOnly: false })])
	})
	it('recognizes this account by LID, including a childless request and a later removal', async () => {
		const me = client.sock.authState.creds.me!
		me.lid = '8@lid'
		const updates = jest.fn()
		client.sock.ev.on('chats.update', updates)
		const node = groupNotification(
			{ participant: me.lid },
			{ tag: 'created_membership_requests', attrs: { request_method: 'invite_link' } }
		)
		await client.receive(node)
		expect(client.upserts[0]?.key.fromMe).toBe(true)
		await client.receive(
			groupNotification(
				{ id: 'removed', participant: ADMIN_LID },
				{
					tag: 'remove',
					attrs: { reason: 'default_sub_group_demote' },
					content: [{ tag: 'participant', attrs: { jid: me.lid } }]
				}
			)
		)
		expect(client.participantsChanged).toHaveBeenCalledWith(
			expect.objectContaining({
				action: 'remove',
				participants: [expect.objectContaining({ id: me.lid, reason: 'default_sub_group_demote' })]
			})
		)
		expect(updates).toHaveBeenCalledWith([expect.objectContaining({ id: GROUP, readOnly: true })])
	})
	it('keeps the requester push name on a join request stub', async () => {
		await client.receive(
			groupNotification(
				{ participant: REQUESTER_LID, participant_pn: REQUESTER_PN, notify: 'Requester' },
				{
					tag: 'created_membership_requests',
					attrs: { request_method: 'invite_link' },
					content: [{ tag: 'participant', attrs: { jid: REQUESTER_LID, phone_number: REQUESTER_PN } }]
				}
			)
		)

		expect(client.upserts).toHaveLength(1)
		expect(client.upserts[0]!.messageStubType).toBe(
			WAMessageStubType.GROUP_MEMBERSHIP_JOIN_APPROVAL_REQUEST_NON_ADMIN_ADD
		)
		expect(client.upserts[0]!.pushName).toBe('Requester')
		expect(client.updates).toContainEqual(expect.objectContaining({ id: REQUESTER_LID, notify: 'Requester' }))
	})

	it('emits the changed number as a group participant', async () => {
		await client.receive(
			groupNotification(
				{ participant: ADMIN_LID },
				{
					tag: 'modify',
					attrs: {},
					content: [{ tag: 'participant', attrs: { jid: REQUESTER_LID, phone_number: REQUESTER_PN } }]
				}
			)
		)
		expect(client.upserts[0]?.messageStubType).toBe(WAMessageStubType.GROUP_PARTICIPANT_CHANGE_NUMBER)
		expect(client.participantsChanged).toHaveBeenCalledWith(
			expect.objectContaining({
				id: GROUP,
				action: 'modify',
				participants: [{ id: REQUESTER_LID, phoneNumber: REQUESTER_PN }]
			})
		)
	})

	it('keeps the author push name on other group changes', async () => {
		await client.receive(
			groupNotification({ participant: ADMIN_LID, notify: 'Admin' }, { tag: 'subject', attrs: { subject: 'New name' } })
		)

		expect(client.upserts.map(m => [m.messageStubType, m.pushName])).toEqual([
			[WAMessageStubType.GROUP_CHANGE_SUBJECT, 'Admin']
		])
	})

	it('does not upsert a message for an unhandled change just because it has a push name', async () => {
		await client.receive(
			groupNotification({ participant: ADMIN_LID, notify: 'Admin' }, { tag: 'unknown_change', attrs: {} })
		)

		expect(client.upserts).toEqual([])
	})
})

describe('w:gp2 suspension notification', () => {
	let client: Awaited<ReturnType<typeof setup>>
	beforeEach(async () => {
		client = await setup()
	})
	afterEach(async () => {
		await client.teardown()
	})

	it.each([
		['suspended', true],
		['unsuspended', false]
	] as const)('emits groups.update for <%s/> without a message', async (tag, suspended) => {
		await client.receive(groupNotification({}, { tag, attrs: {} }))

		expect(client.groupUpdates).toEqual([{ id: GROUP, suspended }])
		expect(client.upserts).toEqual([])
	})
})

it('keeps both directions of a new group roster across a restart before the first lookup', async () => {
	const dir = await fs.mkdtemp(join(tmpdir(), 'baileys-group-'))
	const dbPath = join(dir, 'auth.db')
	const withSocket = async (work: (client: Awaited<ReturnType<typeof setup>>) => Promise<void>) => {
		const { state, saveCreds, close } = await useSqliteAuthState({ dbPath })
		try {
			if (!state.creds.me) {
				state.creds.me = { id: ME, name: 'Test User' }
				await saveCreds()
			}

			const client = await setup({ auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys) } })
			try {
				await work(client)
			} finally {
				await client.teardown()
			}
		} finally {
			close()
		}
	}

	try {
		await withSocket(async first => {
			const participants = Array.from({ length: 501 }, (_, i) => ({
				tag: 'participant',
				attrs: { jid: `20000000000${1000 + i}@lid`, phone_number: `1555000${1000 + i}@s.whatsapp.net` }
			}))
			await first.receive(
				groupNotification(
					{},
					{
						tag: 'create',
						attrs: {},
						content: [
							{ tag: 'group', attrs: { id: GROUP, subject: 'New', addressing_mode: 'lid' }, content: participants }
						]
					}
				)
			)
			expect(sent.some(node => node.tag === 'ack' && node.attrs.id === 'gp2-1')).toBe(true)
		})

		await withSocket(async again => {
			const { lidMapping } = again.sock.signalRepository
			// A lookup warms both sides, so check different members.
			expect(await lidMapping.getLIDForPN('15550001000@s.whatsapp.net', { useUSync: false })).toBe(
				'200000000001000@lid'
			)
			expect(await lidMapping.getPNForLID('200000000001500@lid')).toBe('15550001500:0@s.whatsapp.net')
			const updates = jest.fn()
			again.sock.ev.on('lid-mapping.update', updates)
			const members = Array.from({ length: 502 }, (_, i) => ({
				lid: `20000000000${1000 + i}@lid`,
				pn: `1555000${1000 + i}@s.whatsapp.net`
			}))
			await again.sock.learnLIDMappings(members)
			expect(updates.mock.calls).toEqual([[members[501]]])
			await again.sock.learnLIDMappings(members)
			expect(updates).toHaveBeenCalledTimes(1)
		})
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

it.each([
	['with the invite link', 'invite', undefined],
	['by accepting a private invite', 'accept', undefined],
	['through the community', 'linked_group_join', undefined],
	['added by an admin', undefined, ADMIN_LID]
])('says how a member joined: %s', async (_, reason, author) => {
	const client = await setup()
	try {
		await client.receive(
			groupNotification(author ? { participant: author } : {}, {
				tag: 'add',
				attrs: reason ? { reason } : {},
				content: [{ tag: 'participant', attrs: { jid: REQUESTER_LID, phone_number: REQUESTER_PN } }]
			})
		)

		expect(client.participantsChanged).toHaveBeenCalledTimes(1)
		const event = client.participantsChanged.mock.calls[0]![0] as BaileysEventMap['group-participants.update']
		expect(event).toMatchObject({ id: GROUP, action: 'add', participants: [{ id: REQUESTER_LID }] })
		expect(event.author).toBe(author)
		expect(event.participants[0]!.reason).toBe(reason)
	} finally {
		await client.teardown()
	}
})

describe('w:gp2 and devices notification LID-PN mapping storage', () => {
	let client: Awaited<ReturnType<typeof setup>>
	beforeEach(async () => {
		client = await setup()
	})
	afterEach(async () => {
		await client.teardown()
	})

	it('stores LID-PN mappings from group participant add notifications', async () => {
		await client.receive(
			groupNotification(
				{ participant: ADMIN_LID, participant_pn: '15550000003@s.whatsapp.net' },
				{
					tag: 'add',
					attrs: {},
					content: [{ tag: 'participant', attrs: { jid: REQUESTER_LID, phone_number: REQUESTER_PN } }]
				}
			)
		)

		expect(await client.sock.signalRepository.lidMapping.getPNForLID(ADMIN_LID)).toBe('15550000003:0@s.whatsapp.net')
		expect(await client.sock.signalRepository.lidMapping.getPNForLID(REQUESTER_LID)).toBe(
			'15550000002:0@s.whatsapp.net'
		)
	})

	it('moves the session of the device a devices notification names', async () => {
		const migrate = jest.spyOn(client.sock.signalRepository, 'migrateSession')
		jest.spyOn(client.sock.signalRepository, 'pnsWithSession').mockImplementation(async pns => pns)
		const device = REQUESTER_PN.replace('@', ':3@')
		await client.receive({
			tag: 'notification',
			attrs: { id: 'dev-2', type: 'devices', from: REQUESTER_PN, lid: REQUESTER_LID, t: '1700000000' },
			content: [{ tag: 'remove', attrs: {}, content: [{ tag: 'device', attrs: { jid: device } }] }]
		})

		expect(migrate).toHaveBeenCalledWith(device, REQUESTER_LID)
	})

	it.each([
		['revoked', { jid: REQUESTER_LID, phone_number: REQUESTER_PN }, { participant_pn: REQUESTER_PN }],
		['revoked', { jid: REQUESTER_PN }, { participant_pn: REQUESTER_PN }],
		['rejected', { jid: REQUESTER_LID }, { participant_pn: '15550000003@s.whatsapp.net' }]
	])('reports a removed join request as %s', async (result, requester, actor) => {
		await client.receive(
			groupNotification(
				{ participant: ADMIN_LID, ...actor },
				{ tag: 'revoked_membership_requests', attrs: {}, content: [{ tag: 'participant', attrs: requester }] }
			)
		)

		expect(client.upserts[0]!.messageStubParameters![1]).toBe(result)
	})

	it('stores LID-PN mapping from devices notification lid attribute', async () => {
		await client.receive({
			tag: 'notification',
			attrs: {
				id: 'dev-1',
				type: 'devices',
				from: REQUESTER_PN,
				lid: REQUESTER_LID,
				t: '1700000000'
			},
			content: [
				{
					tag: 'update',
					attrs: { hash: 'abc' }
				}
			]
		})

		expect(await client.sock.signalRepository.lidMapping.getPNForLID(REQUESTER_LID)).toBe(
			'15550000002:0@s.whatsapp.net'
		)
	})
})
