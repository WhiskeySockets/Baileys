import { jest } from '@jest/globals'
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
		updates,
		creds,
		receive: async (node: BinaryNode) => {
			nextFrames = [node]
			sock.ws.emit('message', Buffer.alloc(0))
			await settle()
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
})
