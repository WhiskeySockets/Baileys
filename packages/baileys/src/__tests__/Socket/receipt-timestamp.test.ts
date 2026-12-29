import { jest } from '@jest/globals'
import { AbstractSocketClient } from '../../Socket/Client/types'

/** In-memory socket client: never connects */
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
	send(_data: Uint8Array | string, cb?: (err?: Error) => void) {
		cb?.()
		return true
	}
}

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const { proto } = await import('../../../WAProto/index.js')
const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { makeSession } = await import('../TestUtils/session')

const ME_ID = '1234567890:1@s.whatsapp.net'
const CONTACT = '5550001111@s.whatsapp.net'
const SENT_AT = 1_700_000_000
const READ_AT = 1_700_000_095

const setup = async () => {
	const { state, clear } = await makeSession()
	state.creds.me = { id: ME_ID, name: 'Me' }
	const sock = makeWASocket({ ...DEFAULT_CONNECTION_CONFIG, auth: state, markOnlineOnConnect: false })
	const ws = sock.ws as unknown as FakeSocketClient
	return {
		sock,
		ws,
		teardown: async () => {
			await sock.end(undefined)
			await clear()
		}
	}
}

const settle = (ms = 100) => new Promise(resolve => setTimeout(resolve, ms))

const readReceipt = (id: string) => ({
	tag: 'receipt',
	attrs: { from: CONTACT, id, type: 'read', t: `${READ_AT}` }
})

describe('direct chat receipts', () => {
	it('do not overwrite the message timestamp with the receipt time', async () => {
		const { sock, ws, teardown } = await setup()
		const updates: unknown[] = []
		const receipts: unknown[] = []
		sock.ev.on('messages.update', u => updates.push(...u))
		sock.ev.on('message-receipt.update', r => receipts.push(...r))
		try {
			ws.emit('CB:receipt', readReceipt('MSG_1'))
			await settle()

			expect(updates).toEqual([
				{
					key: { remoteJid: CONTACT, id: 'MSG_1', fromMe: true, participant: undefined },
					update: { status: proto.WebMessageInfo.Status.READ }
				}
			])
			// the receipt time is still reported, as a receipt
			expect(receipts).toEqual([
				{
					key: { remoteJid: CONTACT, id: 'MSG_1', fromMe: true, participant: undefined },
					receipt: { userJid: CONTACT, readTimestamp: READ_AT }
				}
			])
		} finally {
			await teardown()
		}
	})

	it('keep the send time of a message buffered with its receipt', async () => {
		const { sock, ws, teardown } = await setup()
		const upserts: { messageTimestamp?: unknown; status?: unknown }[] = []
		sock.ev.on('messages.upsert', ({ messages }) => upserts.push(...messages))
		try {
			// an offline catch-up delivers our sent message and its read receipt in one buffer
			sock.ev.buffer()
			sock.ev.emit('messages.upsert', {
				type: 'append',
				messages: [
					{
						key: { remoteJid: CONTACT, id: 'MSG_2', fromMe: true },
						message: { conversation: 'hi' },
						messageTimestamp: SENT_AT
					}
				]
			})
			ws.emit('CB:receipt', readReceipt('MSG_2'))
			await settle()
			await sock.ev.flush()
			await settle()

			expect(upserts).toHaveLength(1)
			expect(upserts[0]!.messageTimestamp).toBe(SENT_AT)
			expect(upserts[0]!.status).toBe(proto.WebMessageInfo.Status.READ)
		} finally {
			await teardown()
		}
	})
})

it('is done with a stanza also when a listener fails on it', async () => {
	const { sock, ws, teardown } = await setup()
	const failing = jest.fn(() => {
		throw new Error('listener failed')
	})
	const receipts = jest.fn()
	sock.ev.on('messages.update', failing)
	sock.ev.on('message-receipt.update', receipts)
	try {
		const handling = ws.listeners('CB:receipt').map(async listener => listener(readReceipt('MSG_3')))
		await expect(Promise.all(handling)).resolves.toBeDefined()
		expect(failing).toHaveBeenCalledTimes(1)
		expect(receipts).toHaveBeenCalledTimes(1)
	} finally {
		await teardown()
	}
})
