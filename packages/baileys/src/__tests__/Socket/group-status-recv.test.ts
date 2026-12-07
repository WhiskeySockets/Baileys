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

/** handlers run asynchronously off the emitted event; offline nodes also wait for the queue */
const settle = () => new Promise(resolve => setTimeout(resolve, 50))

const receiptFor = async (sent: () => Promise<BinaryNode[]>, id: string) =>
	(await sent()).find(node => node.tag === 'receipt' && node.attrs.id === id)

describe('receiving group statuses', () => {
	it('handles a <status> stanza from a group as a group status', async () => {
		const { ws, sent, upserts, teardown } = await setup()

		ws.emit('CB:status', groupStanza('status', { id: 'GS_STATUS' }, [plaintext(groupStatusPost('hello group'))]))
		await settle()

		const receipt = await receiptFor(sent, 'GS_STATUS')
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
		await settle()

		expect((await receiptFor(sent, 'GS_REACTION'))?.attrs.class).toBe('status')
		expect(upserts().find(u => u.message.key.id === 'GS_REACTION')?.message.isGroupStatus).toBe(true)
		await teardown()
	})

	it('flags a wrapped post that arrives as a plain group <message> without the receipt class', async () => {
		const { ws, sent, upserts, teardown } = await setup()

		ws.emit('CB:message', groupStanza('message', { id: 'GS_WRAPPED' }, [plaintext(groupStatusPost('wrapped'))]))
		await settle()

		expect((await receiptFor(sent, 'GS_WRAPPED'))?.attrs.class).toBeUndefined()
		expect(upserts().find(u => u.message.key.id === 'GS_WRAPPED')?.message.isGroupStatus).toBe(true)
		await teardown()
	})

	it('leaves ordinary group messages unflagged', async () => {
		const { ws, sent, upserts, teardown } = await setup()

		ws.emit(
			'CB:message',
			groupStanza('message', { id: 'GROUP_TEXT' }, [plaintext({ extendedTextMessage: { text: 'plain' } })])
		)
		await settle()

		expect((await receiptFor(sent, 'GROUP_TEXT'))?.attrs.class).toBeUndefined()
		expect(upserts().find(u => u.message.key.id === 'GROUP_TEXT')?.message.isGroupStatus).toBeUndefined()
		await teardown()
	})
})
