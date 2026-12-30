import { Boom } from '@hapi/boom'
import { jest } from '@jest/globals'
import { readFileSync } from 'fs'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import { proto } from '../../../WAProto/index.js'
import { AbstractSocketClient } from '../../Socket/Client/types'
import { DisconnectReason, type WAMessage, type WAMessageKey } from '../../Types'
import type { BinaryNode } from '../../WABinary'

/** In-memory socket client: never connects, records every frame the socket sends */
class FakeSocketClient extends AbstractSocketClient {
	sent: Uint8Array[] = []
	/** set to keep the callbacks of writes instead of calling them */
	unfinished: Array<(err?: Error) => void> | undefined
	connected = true
	get isOpen() {
		return this.connected
	}
	get isClosed() {
		return !this.connected
	}
	get isClosing() {
		return false
	}
	get isConnecting() {
		return false
	}
	connect() {}
	close() {}
	/** the server accepts the connection and answers the handshake */
	open() {
		this.emit('open')
		this.emit('frame', proto.HandshakeMessage.encode({ serverHello: {} }).finish())
	}
	send(data: Uint8Array | string, cb?: (err?: Error) => void) {
		this.sent.push(typeof data === 'string' ? Buffer.from(data) : data)
		if (this.unfinished) this.unfinished.push(err => cb?.(err))
		else cb?.()
		return true
	}
}

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))
jest.unstable_mockModule('../../Utils/noise-handler', () => ({
	verifyNoiseCertificateChain: () => {},
	makeNoiseHandler: () => ({
		encodeFrame: (data: Uint8Array) => data,
		encrypt: (data: Uint8Array) => data,
		processHandshake: () => new Uint8Array(),
		finishInit: async () => {},
		decodeFrame: async () => {}
	})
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

const PARENT = { conversation: 'hi bot', messageContextInfo: { messageSecret: Buffer.from(vector.secret, 'hex') } }

const watch = (sock: Awaited<ReturnType<typeof setup>>['sock']) => {
	const seen: unknown[] = []
	sock.ev.on('messages.upsert', ({ messages }) => seen.push(messages[0]!.message?.conversation))
	sock.ev.on('connection.update', ({ connection }) => connection === 'close' && seen.push('close'))
	return seen
}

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

	it.each([
		['reach the app before the close when they were answered', undefined, undefined, ['hello from the bot', 'close']],
		['are left to the second copy when the answer failed', new Error('write failed'), undefined, ['close']],
		[
			'reach the app when the answer failed because of a logout',
			new Error('write failed'),
			new Boom('Intentional Logout', { statusCode: DisconnectReason.loggedOut }),
			['hello from the bot', 'close']
		]
	])('%s while the connection ended', async (_, writeError, reason, expected) => {
		const { sock, ws, teardown } = await setup(async () => PARENT)
		const seen = watch(sock)
		try {
			await settle(20)
			ws.open()
			await settle(20)
			const writes: Array<(err?: Error) => void> = (ws.unfinished = [])
			ws.emit('CB:message', botReply())
			await settle()
			expect(writes).toHaveLength(1)

			ws.connected = false
			const ended = sock.end(reason)
			writes[0]!(writeError)
			await ended
			expect(seen).toEqual(expected)
		} finally {
			ws.unfinished = undefined
			await teardown()
		}
	})

	it('are left to the second copy when their turn comes while the connection is closing', async () => {
		const { sock, ws, teardown } = await setup(async () => PARENT)
		const seen = watch(sock)
		try {
			await settle(20)
			ws.open()
			await settle(20)
			ws.connected = false
			ws.emit('CB:message', botReply())
			await settle()
			await sock.end(undefined)
			await settle()
			expect(seen).toEqual(['close'])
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
