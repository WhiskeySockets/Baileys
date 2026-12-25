import { jest } from '@jest/globals'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { Contact, GroupMetadata, SocketConfig, WAMessage } from '../../Types'
import type { BinaryNode } from '../../WABinary'
import { decodeBinaryNode } from '../../WABinary'
import fixture from '../fixtures/legacy-session-rc9.json'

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
const { makeSession } = await import('../TestUtils/session')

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

	it('moves the sessions of the devices a devices notification names', async () => {
		const { keys } = client.sock.authState
		const [session] = Object.values(fixture.bob.store.session) as any[]
		await keys.set({ session: { '15550000002.3': session, '15550000002.5': session } })
		await client.receive({
			tag: 'notification',
			attrs: { id: 'dev-2', type: 'devices', from: REQUESTER_PN, lid: REQUESTER_LID, t: '1700000000' },
			content: [
				{
					tag: 'add',
					attrs: {},
					content: [3, 5].map(id => ({ tag: 'device', attrs: { jid: REQUESTER_PN.replace('@', `:${id}@`) } }))
				}
			]
		})

		const moved = ['200000000000001_1.3', '200000000000001_1.5']
		expect(Object.keys(await keys.get('session', ['15550000002.3', '15550000002.5', ...moved])).sort()).toEqual(moved)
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
