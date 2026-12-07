import { jest } from '@jest/globals'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { MessageUpsertType, WAMessage } from '../../Types'
import type { BinaryNode } from '../../WABinary'

/** In-memory socket client: never connects, records every frame the socket sends */
class FakeSocketClient extends AbstractSocketClient {
	sent: Uint8Array[] = []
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
		this.sent.push(typeof data === 'string' ? Buffer.from(data) : data)
		cb?.()
		return true
	}
}

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const { proto } = await import('protococktail')
const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { decodeBinaryNode } = await import('../../WABinary')
const { makeSession } = await import('../TestUtils/session')

const ME_ID = '1234567890:1@s.whatsapp.net'
const AUTHOR = '100000000000000@lid'
const GROUP = '120363000000000000@g.us'

const groupStanza = (tag: 'status' | 'message', attrs: Record<string, string>, content: BinaryNode[]): BinaryNode => ({
	tag,
	attrs: {
		from: GROUP,
		participant: AUTHOR,
		type: 'text',
		t: Math.floor(Date.now() / 1000).toString(),
		...attrs
	},
	content
})

const plaintext = (
	message: InstanceType<typeof proto.Message> | Parameters<typeof proto.Message.encode>[0]
): BinaryNode => ({
	tag: 'plaintext',
	attrs: {},
	content: proto.Message.encode(message).finish()
})

const groupStatusPost = (text: string) => ({
	groupStatusMessageV2: { message: { extendedTextMessage: { text, contextInfo: { isGroupStatus: true } } } }
})

/** The Noise handshake never runs, so outgoing frames are unencrypted: [intro][3-byte length][node] */
const decodeSentFrame = async (frame: Uint8Array) => {
	for (const introSize of [0, 4]) {
		const length = (frame[introSize]! << 16) | (frame[introSize + 1]! << 8) | frame[introSize + 2]!
		if (length === frame.length - introSize - 3) {
			return decodeBinaryNode(Buffer.from(frame.subarray(introSize + 3)))
		}
	}

	throw new Error('unrecognised frame')
}

const setup = async () => {
	const { state, clear } = await makeSession()
	state.creds.me = { id: ME_ID, name: 'Test User' }

	const sock = makeWASocket({ ...DEFAULT_CONNECTION_CONFIG, auth: state, markOnlineOnConnect: false })
	const ws = sock.ws as unknown as FakeSocketClient

	const upserts: { type: MessageUpsertType; message: WAMessage }[] = []
	sock.ev.on('messages.upsert', ({ messages, type }) => {
		upserts.push(...messages.map(message => ({ type, message })))
	})

	return {
		ws,
		sent: () => Promise.all(ws.sent.map(decodeSentFrame)),
		/** the socket buffers events until offline delivery completes; release them */
		upserts: () => {
			sock.ev.flush()
			return upserts
		},
		teardown: async () => {
			await sock.end(undefined)
			await clear()
		}
	}
}

/** handlers run asynchronously off the emitted event; poll until the result shows up */
const waitFor = async <T>(read: () => T | Promise<T>, timeoutMs = 2000): Promise<T> => {
	const deadline = Date.now() + timeoutMs
	for (;;) {
		const value = await read()
		if (value !== undefined || Date.now() > deadline) {
			return value
		}

		await new Promise(resolve => setTimeout(resolve, 10))
	}
}

const receiptFor = (sent: () => Promise<BinaryNode[]>, id: string) =>
	waitFor(async () => (await sent()).find(node => node.tag === 'receipt' && node.attrs.id === id))

const upsertFor = (upserts: () => { message: WAMessage }[], id: string) =>
	waitFor(() => upserts().find(u => u.message.key.id === id)?.message)

describe('receiving group statuses', () => {
	it('handles a <status> stanza from a group as a group status', async () => {
		const { ws, sent, upserts, teardown } = await setup()

		ws.emit('CB:status', groupStanza('status', { id: 'GS_STATUS' }, [plaintext(groupStatusPost('hello group'))]))

		const receipt = await receiptFor(sent, 'GS_STATUS')
		await upsertFor(upserts, 'GS_STATUS')
		expect(receipt?.attrs).toMatchObject({ to: GROUP, participant: AUTHOR, class: 'status' })
		expect(upserts()).toContainEqual({
			type: 'notify',
			message: expect.objectContaining({
				key: expect.objectContaining({ remoteJid: GROUP, participant: AUTHOR, id: 'GS_STATUS', fromMe: false }),
				isGroupStatus: true,
				message: expect.objectContaining({
					groupStatusMessageV2: expect.objectContaining({
						message: expect.objectContaining({
							extendedTextMessage: expect.objectContaining({ text: 'hello group' })
						})
					})
				})
			})
		})
		await teardown()
	})

	it('flags an addon carrying <meta is_group_status="true"> and receipts it with class status', async () => {
		const { ws, sent, upserts, teardown } = await setup()

		const reaction = plaintext({
			reactionMessage: {
				key: { remoteJid: GROUP, fromMe: true, id: 'MY_STATUS' },
				text: '\u{1F49A}',
				senderTimestampMs: Date.now()
			}
		})
		ws.emit(
			'CB:message',
			groupStanza('message', { id: 'GS_REACTION', type: 'reaction' }, [
				{ tag: 'meta', attrs: { is_group_status: 'true' } },
				reaction
			])
		)

		expect((await receiptFor(sent, 'GS_REACTION'))?.attrs.class).toBe('status')
		expect((await upsertFor(upserts, 'GS_REACTION'))?.isGroupStatus).toBe(true)
		await teardown()
	})

	it('flags a wrapped post that arrives as a plain group <message> without the receipt class', async () => {
		const { ws, sent, upserts, teardown } = await setup()

		ws.emit('CB:message', groupStanza('message', { id: 'GS_WRAPPED' }, [plaintext(groupStatusPost('wrapped'))]))

		const receipt = await receiptFor(sent, 'GS_WRAPPED')
		expect(receipt).toBeDefined()
		expect(receipt?.attrs.class).toBeUndefined()
		const upsert = await upsertFor(upserts, 'GS_WRAPPED')
		expect(upsert).toBeDefined()
		expect(upsert?.isGroupStatus).toBe(true)
		await teardown()
	})

	it('leaves ordinary group messages unflagged', async () => {
		const { ws, sent, upserts, teardown } = await setup()

		ws.emit(
			'CB:message',
			groupStanza('message', { id: 'GROUP_TEXT' }, [plaintext({ extendedTextMessage: { text: 'plain' } })])
		)

		const receipt = await receiptFor(sent, 'GROUP_TEXT')
		expect(receipt).toBeDefined()
		expect(receipt?.attrs.class).toBeUndefined()
		const upsert = await upsertFor(upserts, 'GROUP_TEXT')
		expect(upsert).toBeDefined()
		expect(upsert?.isGroupStatus).toBeUndefined()
		await teardown()
	})
})
