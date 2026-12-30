import { jest } from '@jest/globals'
import { deflateSync } from 'node:zlib'
import { proto } from 'protococktail'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { AuthenticationCreds, Contact } from '../../Types'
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
const { default: makeWASocket } = await import('../../Socket')
const { makeSession } = await import('../TestUtils/session')

const settle = (ms = 100) => new Promise(resolve => setTimeout(resolve, ms))

const ME = '15550000001:1@s.whatsapp.net'
const ME_LID = '100000000000001:1@lid'
const CONTACT_LID = '200000000000001@lid'
const GROUP = '120363000000000001@g.us'

const setup = async (shouldIgnoreJid?: (jid: string) => boolean) => {
	const { state, clear } = await makeSession()
	state.creds.me = { id: ME, lid: ME_LID, name: 'Test User' }
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		...(shouldIgnoreJid ? { shouldIgnoreJid } : {}),
		auth: state,
		markOnlineOnConnect: false,
		fireInitQueries: false
	})
	const updates: Partial<Contact>[] = []
	sock.ev.on('contacts.update', u => updates.push(...u))
	const creds: Partial<AuthenticationCreds>[] = []
	sock.ev.on('creds.update', u => creds.push(u))

	return {
		sock,
		updates,
		creds,
		receive: async (node: BinaryNode) => {
			nextFrames = [node]
			sock.ws.emit('message', Buffer.alloc(0))
			await settle()
			sock.ev.flush()
			await settle(10)
		},
		/** a history sync with one chat */
		syncHistory: (conversation: proto.IConversation) => {
			const payload = proto.HistorySync.encode({
				syncType: proto.HistorySync.HistorySyncType.RECENT,
				conversations: [conversation]
			}).finish()
			const historySyncNotification = {
				syncType: proto.Message.HistorySyncType.RECENT,
				initialHistBootstrapInlinePayload: deflateSync(payload)
			}
			return sock.upsertMessage(
				{
					key: { id: 'history-1', fromMe: true, remoteJid: ME.replace(':1', '') },
					messageTimestamp: 1700000000,
					message: {
						protocolMessage: {
							type: proto.Message.ProtocolMessage.Type.HISTORY_SYNC_NOTIFICATION,
							historySyncNotification
						}
					}
				},
				'append'
			)
		},
		teardown: async () => {
			sent.length = 0
			await sock.end(undefined)
			await clear()
		}
	}
}

const message = (attrs: Record<string, string>, content: BinaryNode[] = []): BinaryNode => ({
	tag: 'message',
	attrs: { id: 'msg-1', type: 'text', t: '1700000000', ...attrs },
	content: [...content, { tag: 'enc', attrs: { v: '2', type: 'msg' }, content: Buffer.alloc(1) }]
})

const CONTACT_PN = '15550000002@s.whatsapp.net'
/** updates about a username, without the ones about push names */
const usernames = (updates: Partial<Contact>[]) => updates.filter(update => 'username' in update)

const mex = (opName: string, data: unknown, t: string | null = '1700000000'): BinaryNode => ({
	tag: 'notification',
	attrs: { id: 'mex-1', from: 's.whatsapp.net', type: 'mex', ...(t !== null ? { t } : {}) },
	content: [{ tag: 'update', attrs: { op_name: opName }, content: Buffer.from(JSON.stringify({ data })) }]
})

describe('learning usernames from WhatsApp', () => {
	let client: Awaited<ReturnType<typeof setup>>
	beforeEach(async () => {
		client = await setup()
	})
	afterEach(async () => {
		await client.teardown()
	})

	it('emits a username set by a contact', async () => {
		await client.receive(
			mex('UsernameSetNotification', { xwa2_notify_username_on_change: { username: 'john', lid: CONTACT_LID } })
		)
		expect(client.updates).toEqual([{ id: CONTACT_LID, username: 'john' }])
	})

	it('does not emit the username of a jid shouldIgnoreJid ignores', async () => {
		await client.teardown()
		client = await setup(jid => jid === CONTACT_LID)
		await client.receive(
			mex('UsernameSetNotification', { xwa2_notify_username_on_change: { username: 'john', lid: CONTACT_LID } })
		)
		expect(client.updates).toEqual([])
	})

	it('emits an undefined username when a contact removes it', async () => {
		client.sock.ev.flush()
		client.sock.learnUsernames([{ id: CONTACT_LID, username: 'john' }])
		await client.receive(mex('UsernameDeleteNotification', { xwa2_notify_username_delete: { lid: CONTACT_LID } }))
		expect(client.updates).toStrictEqual([
			{ id: CONTACT_LID, username: 'john' },
			{ id: CONTACT_LID, username: undefined }
		])
		expect(client.sock.getKnownUsername(CONTACT_LID)).toBeUndefined()
	})

	it('updates creds.me when your own username changes on another device', async () => {
		await client.receive(
			mex('AccountSyncUsernameNotification', {
				xwa2_notify_wa_user: { lid_jid: '100000000000001@lid', username_info: { username: 'me.now', state: 'ACTIVE' } }
			})
		)
		expect(client.creds.map(c => c.me?.username)).toContain('me.now')
	})

	it.each<[string, string, string, string | undefined]>([
		['change', 'current', 'older', 'current'],
		['removal', '', 'older', undefined],
		['stale removal after change', 'current', '', 'current']
	])('ignores a stale AccountSyncUsernameNotification for credentials too (%s)', async (_, first, second, expected) => {
		const meLid = '100000000000001@lid'
		const accountSync = (username: string, t?: string) =>
			mex(
				'AccountSyncUsernameNotification',
				{ xwa2_notify_wa_user: { lid_jid: meLid, username_info: { username } } },
				t
			)

		if (!first) {
			client.sock.authState.creds.me!.username = 'before'
		}

		await client.receive(accountSync(first, '1700000200'))
		client.updates.length = 0
		client.creds.length = 0

		await client.receive(accountSync(second, '1700000150'))
		expect(usernames(client.updates)).toEqual([])
		expect(client.creds.filter(c => 'me' in c)).toEqual([])
		expect(client.sock.getKnownUsername(meLid)).toBe(expected)
	})

	it('updates credentials for same-name or missing/invalid-t AccountSyncUsernameNotification (change and removal)', async () => {
		const meLid = '100000000000001@lid'
		const accountSync = (username: string, t: string | null = '1700000000') =>
			mex(
				'AccountSyncUsernameNotification',
				{ xwa2_notify_wa_user: { lid_jid: meLid, username_info: { username } } },
				t
			)

		// same-name change when creds differ
		client.sock.learnUsernames([{ id: meLid, username: 'same.name' }])
		client.creds.length = 0
		await client.receive(accountSync('same.name', '1700000200'))
		expect(client.creds.map(c => c.me?.username)).toContain('same.name')
		expect(client.sock.getKnownUsername(meLid)).toBe('same.name')

		// same-name removal when creds differ
		client.sock.learnUsernames([{ id: meLid, username: null }])
		client.creds.length = 0
		await client.receive(accountSync('', '1700000210'))
		expect(client.creds.some(c => c.me && c.me.username === undefined)).toBe(true)
		expect(client.sock.getKnownUsername(meLid)).toBeUndefined()

		// missing and invalid t behave as on master
		await client.receive(accountSync('no.ts', null))
		expect(client.sock.getKnownUsername(meLid)).toBe('no.ts')
		await client.receive(accountSync('', 'bad'))
		expect(client.sock.getKnownUsername(meLid)).toBeUndefined()
	})

	it('ignores an account sync for another LID', async () => {
		await client.receive(
			mex('AccountSyncUsernameNotification', {
				xwa2_notify_wa_user: { lid_jid: CONTACT_LID, username_info: { username: 'someone' } }
			})
		)
		expect(client.creds.map(c => c.me?.username)).not.toContain('someone')
		expect(client.updates).toEqual([])
	})

	it('emits the username a group receipt carries for its reader', async () => {
		await client.receive({
			tag: 'receipt',
			attrs: {
				id: 'msg-1',
				from: GROUP,
				participant: CONTACT_LID,
				participant_username: 'john',
				type: 'read',
				t: '1700000000'
			}
		})
		expect(client.updates).toEqual([{ id: CONTACT_LID, username: 'john' }])
	})

	it('emits the usernames of the acting admin and added participants of a group notification', async () => {
		await client.receive({
			tag: 'notification',
			attrs: {
				id: 'gp-1',
				from: GROUP,
				type: 'w:gp2',
				participant: '300000000000001@lid',
				participant_username: 'admin',
				t: '1700000000'
			},
			content: [
				{
					tag: 'add',
					attrs: {},
					content: [{ tag: 'participant', attrs: { jid: CONTACT_LID, username: 'john' } }]
				}
			]
		})
		expect(client.updates).toEqual(
			expect.arrayContaining([
				{ id: CONTACT_LID, username: 'john' },
				{ id: '300000000000001@lid', username: 'admin' }
			])
		)
	})

	it.each([
		['1:1', { from: CONTACT_LID, sender_pn: CONTACT_PN }],
		['status', { from: 'status@broadcast', participant: CONTACT_LID, sender_pn: CONTACT_PN }]
	])('keeps a known username when a %s message arrives without one', async (_, attrs) => {
		await client.receive(message({ ...attrs, username: 'john' }))
		await client.receive(message({ ...attrs, id: 'msg-2' }))

		expect(usernames(client.updates)).toStrictEqual([{ id: CONTACT_LID, username: 'john' }])
		expect(client.sock.getKnownUsername(CONTACT_LID)).toBe('john')
	})

	it('emits the username from incoming group, other-broadcast, and peer-sent 1:1 messages', async () => {
		await client.receive(message({ from: GROUP, participant: CONTACT_LID, participant_username: 'group.user' }))
		await client.receive(
			message({
				id: 'msg-2',
				from: '1700000000@broadcast',
				participant: '300000000000001@lid',
				participant_username: 'bcast.user'
			})
		)
		await client.receive(
			message({
				id: 'msg-3',
				from: ME_LID,
				recipient: '400000000000001@lid',
				peer_recipient_username: 'peer.user'
			})
		)
		expect(usernames(client.updates)).toEqual([
			{ id: CONTACT_LID, username: 'group.user' },
			{ id: '300000000000001@lid', username: 'bcast.user' },
			{ id: '400000000000001@lid', username: 'peer.user' }
		])
	})

	it('keeps an explicit removal when older offline or live messages carry the old username', async () => {
		await client.receive(message({ from: CONTACT_LID, username: 'john', t: '1700000100' }))
		await client.receive(
			mex('UsernameDeleteNotification', { xwa2_notify_username_delete: { lid: CONTACT_LID } }, '1700000200')
		)
		client.updates.length = 0

		await client.receive(
			message({ id: 'msg-old-off', from: CONTACT_LID, username: 'john', t: '1700000150', offline: '1' })
		)
		await client.receive(message({ id: 'msg-old-live', from: CONTACT_LID, username: 'john', t: '1700000180' }))
		expect(client.sock.getKnownUsername(CONTACT_LID)).toBeUndefined()
		expect(usernames(client.updates)).toEqual([])

		await client.receive(message({ id: 'msg-new', from: CONTACT_LID, username: 'john.again', t: '1700000250' }))
		expect(client.sock.getKnownUsername(CONTACT_LID)).toBe('john.again')
		expect(usernames(client.updates)).toEqual([{ id: CONTACT_LID, username: 'john.again' }])
	})

	it('keeps an explicit rename when an older message carries the old username, and accepts newer or untimestamped updates', async () => {
		await client.receive(
			mex(
				'UsernameSetNotification',
				{ xwa2_notify_username_on_change: { username: 'new.name', lid: CONTACT_LID } },
				'1700000200'
			)
		)
		client.updates.length = 0

		await client.receive(message({ id: 'msg-old', from: CONTACT_LID, username: 'old.name', t: '1700000150' }))
		expect(client.sock.getKnownUsername(CONTACT_LID)).toBe('new.name')
		expect(usernames(client.updates)).toEqual([])

		await client.receive(message({ id: 'msg-new', from: CONTACT_LID, username: 'newer.name', t: '1700000250' }))
		expect(client.sock.getKnownUsername(CONTACT_LID)).toBe('newer.name')
		expect(usernames(client.updates)).toEqual([{ id: CONTACT_LID, username: 'newer.name' }])

		// missing or invalid stanza t behaves as on master
		await client.receive(message({ id: 'msg-bad-t', from: CONTACT_LID, username: 'no.ts', t: 'not-a-number' }))
		expect(client.sock.getKnownUsername(CONTACT_LID)).toBe('no.ts')
	})

	it('releases known usernames on socket end and does not refill caches afterwards', async () => {
		await client.receive(
			mex(
				'UsernameSetNotification',
				{ xwa2_notify_username_on_change: { username: 'john', lid: CONTACT_LID } },
				'1700000200'
			)
		)
		expect(client.sock.getKnownUsername(CONTACT_LID)).toBe('john')
		await client.sock.end(undefined)
		expect(client.sock.getKnownUsername(CONTACT_LID)).toBeUndefined()

		client.sock.learnUsernames([{ id: CONTACT_LID, username: 'after.end' }])
		await client.syncHistory({ id: CONTACT_LID, username: 'after.history' })
		expect(client.sock.getKnownUsername(CONTACT_LID)).toBeUndefined()
	})

	it('caches up to 5,000 usernames with LRU eviction and re-emits evicted entries', () => {
		client.sock.ev.flush()
		for (let pass = 0; pass < 2; pass++) {
			for (let i = 0; i < 1_001; i++) {
				client.sock.learnUsernames([{ id: `${200000000000000 + i}@lid`, username: `user.${i}` }])
			}
		}

		expect(usernames(client.updates)).toHaveLength(1_001)

		for (let i = 1_001; i < 5_000; i++) {
			client.sock.learnUsernames([{ id: `${200000000000000 + i}@lid`, username: `user.${i}` }])
		}

		// touch entry 0 so entry 1 becomes least recently used
		expect(client.sock.getKnownUsername('200000000000000@lid')).toBe('user.0')
		client.sock.learnUsernames([{ id: '200000000005000@lid', username: 'user.5000' }])

		expect(client.sock.getKnownUsername('200000000000000@lid')).toBe('user.0')
		expect(client.sock.getKnownUsername('200000000000001@lid')).toBeUndefined()
		expect(client.sock.getKnownUsername('200000000005000@lid')).toBe('user.5000')

		// an evicted entry can be reported again
		client.updates.length = 0
		client.sock.learnUsernames([{ id: '200000000000001@lid', username: 'user.1' }])
		expect(usernames(client.updates)).toEqual([{ id: '200000000000001@lid', username: 'user.1' }])
	})

	it('ignores overlong, empty, or non-string usernames without throwing or clearing a known name', async () => {
		client.sock.ev.flush()
		const maxName = 'a'.repeat(35)
		client.sock.learnUsernames([{ id: CONTACT_LID, username: `@${maxName}` }])
		expect(client.sock.getKnownUsername(CONTACT_LID)).toBe(maxName)

		client.updates.length = 0
		client.sock.learnUsernames([
			{ id: CONTACT_LID, username: 'a'.repeat(50_000) },
			{ id: CONTACT_LID, username: `@${'a'.repeat(36)}` },
			{ id: CONTACT_LID, username: '@' },
			{ id: CONTACT_LID, username: '' },
			{ id: CONTACT_LID, username: 123 as unknown as string }
		])
		await client.syncHistory({ id: '300000000000001@lid', username: 'b'.repeat(50_000) })
		client.sock.ev.flush()

		expect(client.sock.getKnownUsername(CONTACT_LID)).toBe(maxName)
		expect(client.sock.getKnownUsername('300000000000001@lid')).toBeUndefined()
		expect(usernames(client.updates)).toEqual([])
	})

	it('knows a username from the history while events are buffered', async () => {
		client.sock.ev.buffer()
		await client.syncHistory({ id: CONTACT_LID, username: 'john' })
		expect(client.sock.ev.isBuffering()).toBe(true)
		expect(client.sock.getKnownUsername(CONTACT_LID)).toBe('john')
	})

	it.each<[string, string, proto.IConversation]>([
		['LID', CONTACT_LID, { id: CONTACT_LID, username: 'john' }],
		['PN with LID', CONTACT_PN, { id: CONTACT_PN, lidJid: CONTACT_LID, username: 'john' }]
	])('does not cache history usernames for a jid shouldIgnoreJid excludes (%s)', async (_, ignored, conversation) => {
		await client.teardown()
		client = await setup(jid => jid === ignored)
		await client.syncHistory(conversation)
		expect(client.sock.getKnownUsername(CONTACT_LID)).toBeUndefined()
	})

	it.each<[string, proto.IConversation, boolean]>([
		['LID, buffered', { id: CONTACT_LID, username: 'new.name' }, true],
		['LID, unbuffered', { id: CONTACT_LID, username: 'new.name' }, false],
		['PN with LID, buffered', { id: CONTACT_PN, lidJid: CONTACT_LID, username: 'new.name' }, true],
		['PN with LID, unbuffered', { id: CONTACT_PN, lidJid: CONTACT_LID, username: 'new.name' }, false]
	])(
		'lets history sync update the cache with a newer username without corrective updates (%s)',
		async (_, conv, buffered) => {
			const historyContacts: Contact[] = []
			client.sock.ev.on('messaging-history.set', ({ contacts }) => historyContacts.push(...contacts))
			await settle(10)
			client.sock.ev.flush()
			client.sock.learnUsernames([{ id: CONTACT_LID, username: 'old.name' }])
			client.updates.length = 0

			if (buffered) client.sock.ev.buffer()
			await client.syncHistory(conv)
			if (buffered) {
				expect(historyContacts).toEqual([])
				client.sock.ev.flush()
			} else {
				await settle(150)
			}

			expect(historyContacts).toEqual([expect.objectContaining({ id: conv.id, username: 'new.name' })])
			expect(usernames(client.updates)).toEqual([])
			expect(client.sock.getKnownUsername(CONTACT_LID)).toBe('new.name')

			// later live message with the synced name does not re-emit; a different name does
			await client.receive(message({ id: 'msg-same', from: CONTACT_LID, username: 'new.name' }))
			expect(usernames(client.updates)).toEqual([])
			await client.receive(message({ id: 'msg-next', from: CONTACT_LID, username: 'newer.name' }))
			expect(usernames(client.updates)).toEqual([{ id: CONTACT_LID, username: 'newer.name' }])
		}
	)

	it.each<[string, proto.IConversation]>([
		['LID', { id: CONTACT_LID }],
		['PN with LID', { id: CONTACT_PN, lidJid: CONTACT_LID }]
	])('reports a username again after the history brought the contact without it (%s)', async (_, conversation) => {
		client.sock.learnUsernames([{ id: CONTACT_LID, username: 'john' }])
		await client.syncHistory(conversation)
		client.updates.length = 0
		await client.receive(message({ from: CONTACT_LID, username: 'john' }))
		expect(usernames(client.updates)).toEqual([{ id: CONTACT_LID, username: 'john' }])
	})

	it('keys the username of a hosted device by the plain LID', async () => {
		const attrs = { from: '200000000000001:99@hosted.lid', sender_pn: CONTACT_PN }
		await client.receive(message({ ...attrs, username: 'shop' }))
		expect(client.sock.getKnownUsername(CONTACT_LID)).toBe('shop')
		await client.receive(message({ ...attrs, id: 'msg-2', username: 'shop' }))

		expect(usernames(client.updates)).toStrictEqual([{ id: CONTACT_LID, username: 'shop' }])
	})

	it('emits the usernames of the recipients of our own broadcast', async () => {
		await client.receive(
			message({ from: '1700000000@broadcast', participant: ME_LID }, [
				{
					tag: 'participants',
					attrs: {},
					content: [
						{
							tag: 'to',
							attrs: { jid: CONTACT_PN, peer_recipient_lid: CONTACT_LID, peer_recipient_username: 'john' }
						},
						{ tag: 'to', attrs: { jid: '300000000000001@lid' } }
					]
				}
			])
		)
		expect(usernames(client.updates)).toEqual([{ id: CONTACT_LID, username: 'john' }])
	})

	it('emits the username a status receipt carries for its viewer', async () => {
		await client.receive({
			tag: 'receipt',
			attrs: {
				id: 'msg-1',
				from: 'status@broadcast',
				participant: CONTACT_LID,
				participant_username: 'john',
				type: 'read',
				t: '1700000000'
			}
		})
		expect(client.updates).toEqual([{ id: CONTACT_LID, username: 'john' }])
	})

	it.each<[string, Record<string, string>, Record<string, string>]>([
		['by type', { key: 'msg-1' }, {}],
		['by message', { message_id: 'msg-1' }, { type: 'read' }]
	])('emits the username of every reader in an aggregated receipt (%s)', async (_, participantsAttrs, userAttrs) => {
		await client.receive({
			tag: 'receipt',
			attrs: { id: 'msg-1', from: GROUP, ...(participantsAttrs.key ? { type: 'read' } : {}) },
			content: [
				{
					tag: 'participants',
					attrs: participantsAttrs,
					content: [
						{ tag: 'user', attrs: { jid: CONTACT_LID, t: '1700000000', participant_username: 'john', ...userAttrs } },
						{
							tag: 'user',
							attrs: { jid: '300000000000001@lid', t: '1700000000', participant_username: 'jane', ...userAttrs }
						}
					]
				}
			]
		})
		expect(client.updates).toEqual([
			{ id: CONTACT_LID, username: 'john' },
			{ id: '300000000000001@lid', username: 'jane' }
		])
	})

	it("keeps an explicit removal when an aggregated receipt was sent before it, by each reader's time", async () => {
		await client.receive(message({ from: CONTACT_LID, username: 'john', t: '1700000100' }))
		await client.receive(
			mex('UsernameDeleteNotification', { xwa2_notify_username_delete: { lid: CONTACT_LID } }, '1700000200')
		)
		client.updates.length = 0
		const receipt = (id: string, t: string): BinaryNode => ({
			tag: 'receipt',
			attrs: { id, from: GROUP, type: 'read' },
			content: [
				{
					tag: 'participants',
					attrs: { key: id },
					content: [
						{ tag: 'user', attrs: { jid: CONTACT_LID, t, participant_username: 'john' } },
						{ tag: 'user', attrs: { jid: '300000000000001@lid', t: '1700000150', participant_username: 'jane' } }
					]
				}
			]
		})

		await client.receive(receipt('msg-1', '1700000150'))
		expect(client.updates).toEqual([{ id: '300000000000001@lid', username: 'jane' }])
		await client.receive(receipt('msg-2', '1700000250'))
		expect(client.updates).toEqual([
			{ id: '300000000000001@lid', username: 'jane' },
			{ id: CONTACT_LID, username: 'john' }
		])
	})

	it.each<[string, BinaryNode]>([
		['subject owner', { tag: 'subject', attrs: { subject: 'hi', s_o: CONTACT_LID, s_o_username: 'john' } }],
		[
			'person asking to join',
			{
				tag: 'created_membership_requests',
				attrs: { request_method: 'invite_link' },
				content: [{ tag: 'requested_user', attrs: { jid: CONTACT_LID, username: 'john' } }]
			}
		],
		[
			'participant who changed number',
			{
				tag: 'modify',
				attrs: {},
				content: [{ tag: 'participant', attrs: { jid: CONTACT_LID, username: 'john' } }]
			}
		]
	])('emits the username of the %s in a group notification', async (_, child) => {
		await client.receive({
			tag: 'notification',
			attrs: { id: 'gp-1', from: GROUP, type: 'w:gp2', participant: '300000000000001@lid', t: '1700000000' },
			content: [child]
		})
		expect(usernames(client.updates)).toEqual([{ id: CONTACT_LID, username: 'john' }])
	})

	it('emits the usernames of a blocklist notification', async () => {
		await client.receive({
			tag: 'notification',
			attrs: { id: 'as-1', from: ME.replace(':1', ''), type: 'account_sync', t: '1700000000' },
			content: [
				{
					tag: 'blocklist',
					attrs: {},
					content: [{ tag: 'item', attrs: { action: 'block', jid: CONTACT_LID, username: 'john' } }]
				}
			]
		})
		expect(client.updates).toEqual([{ id: CONTACT_LID, username: 'john' }])
	})

	it('emits the usernames of the caller and of the people in a group call', async () => {
		await client.receive({
			tag: 'call',
			attrs: { id: 'call-1', from: '200000000000001:99@hosted.lid', t: '1700000000' },
			content: [
				{
					tag: 'offer',
					attrs: { 'call-id': 'C1', 'call-creator': CONTACT_LID, username: 'john' },
					content: [
						{
							tag: 'group_info',
							attrs: {},
							content: [{ tag: 'user', attrs: { jid: '300000000000001@lid', username: 'jane' } }]
						}
					]
				}
			]
		})
		expect(client.updates).toEqual([
			{ id: CONTACT_LID, username: 'john' },
			{ id: '300000000000001@lid', username: 'jane' }
		])
	})
})
