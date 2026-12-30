import { jest } from '@jest/globals'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { Contact, SocketConfig, WAMessage } from '../../Types'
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
const { makeSession } = await import('../TestUtils/session')

const settle = (ms = 100) => new Promise(resolve => setTimeout(resolve, ms))

const ME = '15550000001:1@s.whatsapp.net'
const CONTACT_LID = '200000000000001@lid'
const OTHER_LID = '300000000000001@lid'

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
	const updates: Partial<Contact>[] = []
	sock.ev.on('contacts.update', u => updates.push(...u))
	const upserts: WAMessage[] = []
	sock.ev.on('messages.upsert', ({ messages }) => upserts.push(...messages))

	return {
		updates,
		upserts,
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

const picture = (from: string, child: BinaryNode): BinaryNode => ({
	tag: 'notification',
	attrs: { id: 'pic-1', from, type: 'picture', t: '1700000000' },
	content: [child]
})

describe('picture notification', () => {
	let client: Awaited<ReturnType<typeof setup>>
	beforeEach(async () => {
		client = await setup()
	})
	afterEach(async () => {
		await client.teardown()
	})

	it('reports the contact named by the set child, not the sender', async () => {
		await client.receive(picture(OTHER_LID, { tag: 'set', attrs: { jid: CONTACT_LID, id: '123' } }))
		expect(client.updates).toEqual([{ id: CONTACT_LID, imgUrl: 'changed' }])
	})

	it('reports the contact named by the delete child', async () => {
		await client.receive(picture(OTHER_LID, { tag: 'delete', attrs: { jid: CONTACT_LID } }))
		expect(client.updates).toEqual([{ id: CONTACT_LID, imgUrl: 'removed' }])
	})

	it('does not attribute a hash-only picture change to the sender', async () => {
		await client.receive(picture(CONTACT_LID, { tag: 'set', attrs: { hash: 'RdSV', id: '123' } }))
		expect(client.updates).toEqual([])

		await client.receive(picture(OTHER_LID, { tag: 'delete', attrs: { hash: 'RdSV' } }))
		expect(client.updates).toEqual([])
	})

	it('keeps using the sender when the child has neither jid nor hash', async () => {
		await client.receive(picture(CONTACT_LID, { tag: 'set', attrs: { id: '123' } }))
		expect(client.updates).toEqual([{ id: CONTACT_LID, imgUrl: 'changed' }])
	})

	it('does not report a removed picture for a request notification', async () => {
		await client.receive(picture('s.whatsapp.net', { tag: 'request', attrs: { jid: ME } }))
		expect(client.updates).toEqual([])
	})

	it('does not report a removed picture for a set_avatar notification', async () => {
		await client.receive(picture(OTHER_LID, { tag: 'set_avatar', attrs: { jid: CONTACT_LID } }))
		expect(client.updates).toEqual([])
	})

	it('adds a group icon stub for a group set, but not for a group request', async () => {
		await client.receive(picture(GROUP, { tag: 'request', attrs: { jid: GROUP } }))
		expect(client.upserts).toEqual([])

		await client.receive(picture(GROUP, { tag: 'set', attrs: { jid: GROUP, id: '123', author: OTHER_LID } }))
		expect(client.upserts.map(m => m.messageStubType)).toEqual([WAMessageStubType.GROUP_CHANGE_ICON])
	})

	it.each(['set', 'delete'])('keeps the author of a group icon %s in the message key', async tag => {
		await client.receive(
			picture(GROUP, { tag, attrs: { jid: GROUP, ...(tag === 'set' ? { id: '123' } : {}), author: OTHER_LID } })
		)
		expect(
			client.upserts.map(m => ({
				stub: m.messageStubType,
				participant: m.participant,
				keyParticipant: m.key.participant
			}))
		).toEqual([
			{
				stub: WAMessageStubType.GROUP_CHANGE_ICON,
				participant: OTHER_LID,
				keyParticipant: OTHER_LID
			}
		])
	})
})

describe('picture notification with an ignored target', () => {
	it('emits no contact update when shouldIgnoreJid rejects the named contact', async () => {
		const client = await setup({ shouldIgnoreJid: jid => jid === CONTACT_LID })
		try {
			await client.receive(picture(OTHER_LID, { tag: 'set', attrs: { jid: CONTACT_LID, id: '123' } }))
			expect(client.updates).toEqual([])
		} finally {
			await client.teardown()
		}
	})
})
