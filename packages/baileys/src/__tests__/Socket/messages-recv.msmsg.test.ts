import { jest } from '@jest/globals'
import { readFileSync } from 'fs'
import { dirname, join } from 'path'
import type { proto } from 'protococktail'
import { fileURLToPath } from 'url'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { WAMessage, WAMessageKey } from '../../Types'
import type { BinaryNode } from '../../WABinary'

/** In-memory socket client: never connects, records every frame the socket sends */
class FakeSocketClient extends AbstractSocketClient {
	sent: Uint8Array[] = []
	/** set to keep the callbacks of writes instead of calling them */
	unfinished: Array<() => void> | undefined
	failed = false
	connected = true
	override get hasFailed() {
		return this.failed
	}
	get isOpen() {
		return this.connected
	}
	get isClosed() {
		return !this.connected
	}
	get isClosing() {
		return !this.connected
	}
	get isConnecting() {
		return false
	}
	connect() {}
	close() {}
	send(data: Uint8Array | string, cb?: (err?: Error) => void) {
		this.sent.push(typeof data === 'string' ? Buffer.from(data) : data)
		if (this.unfinished) this.unfinished.push(() => cb?.())
		else cb?.()
		return true
	}
}

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { makeSession } = await import('../TestUtils/session')
const { MessageSecretStore } = await import('../../Utils/message-secret-store')

type BotVector = { name: string; msgId: string; targetSender: string; secret: string; envelope: string }
const here = dirname(fileURLToPath(import.meta.url))
const kat: { bot: BotVector[] } = JSON.parse(
	readFileSync(join(here, '../../../../core/test/fixtures/message-secret-kat.json'), 'utf8')
)
const vector = kat.bot.find(v => v.name === 'bot-reply-pn')!

const ME_ID = '15550000001:1@s.whatsapp.net'
const BOT = '867051314767696@bot'
const OUTBOUND_ID = 'OUTBOUND_TO_BOT_1'

const setup = async (
	getMessage: (key: WAMessageKey) => Promise<proto.IMessage | undefined>,
	defaultQueryTimeoutMs = DEFAULT_CONNECTION_CONFIG.defaultQueryTimeoutMs
) => {
	const { state, clear } = await makeSession()
	state.creds.me = { id: ME_ID, name: 'Me' }
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		auth: state,
		markOnlineOnConnect: false,
		getMessage,
		defaultQueryTimeoutMs
	})
	const upserts: WAMessage[] = []
	sock.ev.on('messages.upsert', ({ messages }) => upserts.push(...messages))
	return {
		sock,
		state,
		ws: sock.ws as unknown as FakeSocketClient,
		upserts,
		teardown: async () => {
			await sock.end(undefined)
			await clear()
		}
	}
}

const settle = (ms = 200) => new Promise(resolve => setTimeout(resolve, ms))

const botReply = (): BinaryNode => ({
	tag: 'message',
	attrs: { from: BOT, id: vector.msgId, type: 'text', t: `${Math.floor(Date.now() / 1000)}` },
	content: [
		{ tag: 'meta', attrs: { target_id: OUTBOUND_ID, target_sender_jid: vector.targetSender } },
		{ tag: 'enc', attrs: { type: 'msmsg', v: '2' }, content: Buffer.from(vector.envelope, 'hex') }
	]
})

describe('Meta AI msmsg replies', () => {
	it('are decrypted with the secret of the message we sent the bot and upserted', async () => {
		const getMessage = jest.fn(async (key: WAMessageKey) =>
			key.id === OUTBOUND_ID && key.remoteJid === BOT && key.fromMe
				? { conversation: 'hi bot', messageContextInfo: { messageSecret: Buffer.from(vector.secret, 'hex') } }
				: undefined
		)
		const { ws, upserts, teardown } = await setup(getMessage)
		try {
			ws.emit('CB:message', botReply())
			await settle()

			expect(getMessage).toHaveBeenCalled()
			expect(upserts).toHaveLength(1)
			expect(upserts[0]!.key).toMatchObject({ remoteJid: BOT, id: vector.msgId, fromMe: false })
			expect(upserts[0]!.message?.conversation).toBe('hello from the bot')
		} finally {
			await teardown()
		}
	})

	it('reach the app when the socket is closed while the reply is being answered', async () => {
		const { sock, ws, upserts, teardown } = await setup(async () => ({
			conversation: 'hi bot',
			messageContextInfo: { messageSecret: Buffer.from(vector.secret, 'hex') }
		}))
		try {
			await settle(20)
			const writes: Array<() => void> = (ws.unfinished = [])
			ws.emit('CB:message', botReply())
			await settle()
			expect(writes).toHaveLength(1)
			expect(upserts).toHaveLength(0)

			await sock.end(undefined)
			writes[0]!()
			await settle(50)
			expect(upserts.map(({ message }) => message?.conversation)).toEqual(['hello from the bot'])
		} finally {
			await teardown()
		}
	})

	it('reach the app when the connection fails right after the answer was written', async () => {
		const { ws, upserts, teardown } = await setup(async () => ({
			conversation: 'hi bot',
			messageContextInfo: { messageSecret: Buffer.from(vector.secret, 'hex') }
		}))
		try {
			await settle(20)
			const writes: Array<() => void> = (ws.unfinished = [])
			ws.emit('CB:message', botReply())
			await settle()
			expect(writes).toHaveLength(1)

			// the server may have the answer already, and then won't send the reply again
			ws.failed = true
			writes[0]!()
			await settle(50)
			expect(upserts.map(({ message }) => message?.conversation)).toEqual(['hello from the bot'])
		} finally {
			ws.unfinished = undefined
			await teardown()
		}
	})

	it('reach the app on a socket that never connected', async () => {
		const { ws, upserts, teardown } = await setup(
			async () => ({
				conversation: 'hi bot',
				messageContextInfo: { messageSecret: Buffer.from(vector.secret, 'hex') }
			}),
			50
		)
		try {
			ws.connected = false
			ws.emit('CB:message', botReply())
			await settle()
			expect(upserts.map(({ message }) => message?.conversation)).toEqual(['hello from the bot'])
		} finally {
			await teardown()
		}
	})

	it('are dropped when the message we sent is not available', async () => {
		const { ws, upserts, teardown } = await setup(async () => undefined)
		try {
			const before = ws.sent.length
			ws.emit('CB:message', botReply())
			await settle()

			expect(upserts).toHaveLength(0)
			// a 495 NACK went out instead
			expect(ws.sent.length).toBeGreaterThan(before)
		} finally {
			await teardown()
		}
	})

	it('are decrypted with the secret Baileys stored when we sent the message, without getMessage', async () => {
		const getMessage = jest.fn(async () => undefined)
		const { sock, state, upserts, teardown } = await setup(getMessage, 500)
		try {
			// the relay cannot finish without a server; the secret is stored before it sends
			sock
				.relayMessage(
					BOT,
					{ conversation: 'hi bot', messageContextInfo: { messageSecret: Buffer.from(vector.secret, 'hex') } },
					{ messageId: OUTBOUND_ID }
				)
				.catch(() => {})
			await settle(50)
			const sentKey = { remoteJid: BOT, fromMe: true, id: OUTBOUND_ID }
			expect(await sock.messageSecretStore.get(sentKey)).toMatchObject({
				messageSecret: Buffer.from(vector.secret, 'hex')
			})
			// and it reached the auth key store, not only the in-memory cache
			const persisted = await new MessageSecretStore(state.keys, () => ME_ID).get(sentKey)
			expect(persisted?.messageSecret).toEqual(Buffer.from(vector.secret, 'hex'))

			sock.ws.emit('CB:message', botReply())
			await settle()

			expect(upserts).toHaveLength(1)
			expect(upserts[0]!.message?.conversation).toBe('hello from the bot')
			expect(getMessage).not.toHaveBeenCalled()
		} finally {
			await teardown()
		}
	})
})
