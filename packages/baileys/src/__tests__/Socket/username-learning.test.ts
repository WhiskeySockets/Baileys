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
		/** a history sync with one chat of the contact */
		syncHistory: (username: string) => {
			const payload = proto.HistorySync.encode({
				syncType: proto.HistorySync.HistorySyncType.RECENT,
				conversations: [{ id: CONTACT_LID, username }]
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

const rawMessage = (attrs: Record<string, string>, content: BinaryNode[] = []): BinaryNode => ({
	tag: 'message',
	attrs: { id: 'msg-1', type: 'text', t: '1700000000', ...attrs },
	content
})

const CONTACT_PN = '15550000002@s.whatsapp.net'
/** updates about a username, without the ones about push names */
const usernames = (updates: Partial<Contact>[]) => updates.filter(update => 'username' in update)

const mex = (opName: string, data: unknown): BinaryNode => ({
	tag: 'notification',
	attrs: { id: 'mex-1', from: 's.whatsapp.net', type: 'mex', t: '1700000000' },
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
		await client.receive(mex('UsernameDeleteNotification', { xwa2_notify_username_delete: { lid: CONTACT_LID } }))
		expect(client.updates).toStrictEqual([{ id: CONTACT_LID, username: undefined }])
	})

	it('updates creds.me when your own username changes on another device', async () => {
		await client.receive(
			mex('AccountSyncUsernameNotification', {
				xwa2_notify_wa_user: { lid_jid: '100000000000001@lid', username_info: { username: 'me.now', state: 'ACTIVE' } }
			})
		)
		expect(client.creds.map(c => c.me?.username)).toContain('me.now')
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

	describe('a message without a username', () => {
		const direct = { from: CONTACT_LID, sender_pn: CONTACT_PN }
		const status = { from: 'status@broadcast', participant: CONTACT_LID, sender_pn: CONTACT_PN }

		it.each([
			['1:1', direct],
			['status', status]
		])('clears a known username when a %s message leaves it out', async (_, attrs) => {
			await client.receive(message({ ...attrs, username: 'john' }))
			await client.receive(message({ ...attrs, id: 'msg-2' }))
			await client.receive(message({ ...attrs, id: 'msg-3' }))

			expect(usernames(client.updates)).toStrictEqual([
				{ id: CONTACT_LID, username: 'john' },
				{ id: CONTACT_LID, username: undefined }
			])
			expect(client.sock.getKnownUsername(CONTACT_LID)).toBeUndefined()

			await client.receive(message({ ...attrs, id: 'msg-4', username: 'john' }))
			expect(usernames(client.updates).at(-1)).toStrictEqual({ id: CONTACT_LID, username: 'john' })
		})

		it('emits nothing for a sender who never had one', async () => {
			await client.receive(message(direct))
			await client.receive(message({ ...status, id: 'msg-2' }))
			expect(usernames(client.updates)).toEqual([])
		})

		it.each([
			['a 1:1 message without the phone number', { from: CONTACT_LID }],
			['a 1:1 message with a non-PN sender_pn', { from: CONTACT_LID, sender_pn: CONTACT_LID }],
			['a 1:1 message from a phone number', { from: CONTACT_PN, sender_lid: CONTACT_LID }],
			['a group message', { from: GROUP, participant: CONTACT_LID, participant_pn: CONTACT_PN, sender_pn: CONTACT_PN }],
			['a broadcast', { from: '1700000000@broadcast', participant: CONTACT_LID, sender_pn: CONTACT_PN }],
			['a status with participant_username', { ...status, participant_username: 'john' }],
			['an offline 1:1 message (offline=1)', { ...direct, offline: '1' }],
			['an offline 1:1 message (offline=0)', { ...direct, offline: '0' }],
			['an offline 1:1 message (offline="")', { ...direct, offline: '' }],
			['our own copy', { from: ME_LID, recipient: CONTACT_LID, sender_pn: ME.replace(':1', '') }],
			['a stanza-level retry', { ...direct, count: '1' }],
			['a peer category message', { ...direct, category: 'peer' }],
			['an edit message', { ...direct, edit: '1' }],
			['a revoke message', { ...direct, edit: '7' }],
			['a medianotify stanza', { ...direct, type: 'medianotify' }],
			['a pay stanza', { ...direct, type: 'pay' }],
			['a Meta AI trigger with recipient', { ...direct, recipient: '867051314767696@bot' }]
		])('keeps a known username on %s', async (_, attrs) => {
			client.sock.learnUsernames([{ id: CONTACT_LID, username: 'john' }])
			await client.receive(message(attrs))

			expect(usernames(client.updates)).toEqual([{ id: CONTACT_LID, username: 'john' }])
			expect(client.sock.getKnownUsername(CONTACT_LID)).toBe('john')
		})

		it.each<[string, BinaryNode[]]>([
			[
				'an enc retry (count=1)',
				[{ tag: 'enc', attrs: { v: '2', type: 'msg', count: '1' }, content: Buffer.alloc(1) }]
			],
			['a view_once unavailable placeholder', [{ tag: 'unavailable', attrs: { type: 'view_once' } }]],
			['a sender_drop unavailable placeholder', [{ tag: 'unavailable', attrs: { type: 'sender_drop' } }]],
			['a message without enc', []]
		])('keeps a known username on %s', async (_, content) => {
			client.sock.learnUsernames([{ id: CONTACT_LID, username: 'john' }])
			await client.receive(rawMessage(direct, content))

			expect(usernames(client.updates)).toEqual([{ id: CONTACT_LID, username: 'john' }])
			expect(client.sock.getKnownUsername(CONTACT_LID)).toBe('john')
		})

		it('clears a username that came with the history', async () => {
			await client.syncHistory('john')
			// the buffer would merge the removal into the contact that is still waiting
			client.sock.ev.flush()
			await client.receive(message(direct))
			expect(usernames(client.updates)).toStrictEqual([{ id: CONTACT_LID, username: undefined }])
		})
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

	it('releases known usernames when the socket closes', async () => {
		client.sock.learnUsernames([{ id: CONTACT_LID, username: 'john' }])
		expect(client.sock.getKnownUsername(CONTACT_LID)).toBe('john')
		await client.sock.end(undefined)
		expect(client.sock.getKnownUsername(CONTACT_LID)).toBeUndefined()
	})

	it('bounds known usernames to 1,000 entries with LRU eviction', () => {
		for (let i = 0; i < 1_000; i++) {
			client.sock.learnUsernames([{ id: `${200000000000000 + i}@lid`, username: `user.${i}` }])
		}

		// touch entry 0 so entry 1 becomes least recently used
		expect(client.sock.getKnownUsername('200000000000000@lid')).toBe('user.0')
		client.sock.learnUsernames([{ id: '200000000001000@lid', username: 'user.1000' }])

		expect(client.sock.getKnownUsername('200000000000000@lid')).toBe('user.0')
		expect(client.sock.getKnownUsername('200000000000001@lid')).toBeUndefined()
		expect(client.sock.getKnownUsername('200000000001000@lid')).toBe('user.1000')
	})

	it('knows a username from the history while events are buffered', async () => {
		client.sock.ev.buffer()
		await client.syncHistory('john')
		expect(client.sock.ev.isBuffering()).toBe(true)
		expect(client.sock.getKnownUsername(CONTACT_LID)).toBe('john')
	})

	it('does not let a late history sync replace a newer username', async () => {
		client.sock.learnUsernames([{ id: CONTACT_LID, username: 'new.name' }])
		await client.syncHistory('old.name')
		expect(client.sock.getKnownUsername(CONTACT_LID)).toBe('new.name')
	})

	it('corrects an outdated username that a history sync brought', async () => {
		const names: unknown[] = []
		client.sock.ev.on('messaging-history.set', ({ contacts }) => names.push(...contacts.map(c => c.username)))
		client.sock.ev.on('contacts.update', u => names.push(...usernames(u).map(c => c.username)))
		client.sock.ev.flush()
		client.sock.learnUsernames([{ id: CONTACT_LID, username: 'new.name' }])
		await client.syncHistory('old.name')
		client.sock.ev.flush()
		expect(names.at(-1)).toBe('new.name')
	})

	it('keys the username of a hosted device by the plain LID', async () => {
		const attrs = { from: '200000000000001:99@hosted.lid', sender_pn: CONTACT_PN }
		await client.receive(message({ ...attrs, username: 'shop' }))
		expect(client.sock.getKnownUsername(CONTACT_LID)).toBe('shop')
		await client.receive(message({ ...attrs, id: 'msg-2' }))

		expect(usernames(client.updates)).toStrictEqual([
			{ id: CONTACT_LID, username: 'shop' },
			{ id: CONTACT_LID, username: undefined }
		])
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
