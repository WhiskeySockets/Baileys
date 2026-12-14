import { jest } from '@jest/globals'
import { readFileSync } from 'fs'
import { dirname, join } from 'path'
import { proto } from 'protococktail'
import { fileURLToPath } from 'url'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { WAMessageKey } from '../../Types'
import { type BinaryNode, decodeBinaryNode } from '../../WABinary'

let sent: BinaryNode[] = []
let socketOpen = true
let failPredicate: ((node: BinaryNode) => boolean) | undefined

class FakeSocketClient extends AbstractSocketClient {
	get isOpen() {
		return socketOpen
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
		if (typeof data === 'string') {
			cb?.()
		} else {
			void decodeBinaryNode(Buffer.from(data))
				.then(node => {
					if (failPredicate?.(node)) {
						cb?.(new Error('transient receipt send failure'))
						return
					}

					sent.push(node)
					cb?.()
				})
				.catch(error => cb?.(error))
		}

		return true
	}
}

jest.unstable_mockModule('../../Utils/noise-handler', () => ({
	verifyNoiseCertificateChain: () => {},
	makeNoiseHandler: () => ({ encodeFrame: (data: Uint8Array) => data })
}))
jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { unixTimestampSeconds } = await import('../../Utils')
const { makeSession } = await import('../TestUtils/session')

type BotVector = { name: string; msgId: string; targetSender: string; secret: string; envelope: string }
const here = dirname(fileURLToPath(import.meta.url))
const kat: { bot: BotVector[] } = JSON.parse(
	readFileSync(join(here, '../../../../core/test/fixtures/message-secret-kat.json'), 'utf8')
)
const botVector = kat.bot.find(v => v.name === 'bot-reply-pn')!

const ME_PN = '15550000001:1@s.whatsapp.net'
const ME_LID = '100000000000001:1@lid'
const PEER_LID = '100000000000002@lid'
const BOT = '867051314767696@bot'
const OUTBOUND_ID = 'OUTBOUND_TO_BOT_1'

const collectUpserts = (sock: ReturnType<typeof makeWASocket>) => {
	const ids: string[] = []
	sock.ev.on('messages.upsert', ({ messages }) => ids.push(...messages.map(m => m.key.id!)))
	return ids
}

describe('decrypted messages when the delivery receipt fails', () => {
	beforeEach(() => {
		sent = []
		socketOpen = true
		failPredicate = undefined
	})

	it('emits the message and acks it when the delivery receipt fails', async () => {
		failPredicate = node => node.tag === 'receipt'
		const { state, clear } = await makeSession()
		state.creds.me = { id: ME_PN, lid: ME_LID, name: 'Test User' }
		const sock = makeWASocket({
			...DEFAULT_CONNECTION_CONFIG,
			logger: DEFAULT_CONNECTION_CONFIG.logger.child({}),
			auth: state,
			markOnlineOnConnect: false
		})
		const upserted = collectUpserts(sock)
		try {
			const [handle] = sock.ws.listeners('CB:message')
			if (!handle) throw new Error('Missing message handler')
			await handle({
				tag: 'message',
				attrs: { id: 'msg-receipt-fail', from: PEER_LID, type: 'text', t: String(unixTimestampSeconds()) },
				content: [{ tag: 'plaintext', attrs: {}, content: proto.Message.encode({ conversation: 'hi' }).finish() }]
			})

			const acks = sent.filter(node => node.tag === 'ack' && node.attrs.id === 'msg-receipt-fail')
			expect(acks).toHaveLength(1)
			expect(acks[0]!.attrs.class).toBe('message')
			expect(acks[0]!.attrs.error).toBeUndefined()
			expect(upserted).toEqual(['msg-receipt-fail'])
		} finally {
			await sock.end(undefined)
			await clear()
		}
	})

	it('still emits the message when the connection closes before the receipt is sent', async () => {
		const { state, clear } = await makeSession()
		state.creds.me = { id: ME_PN, lid: ME_LID, name: 'Test User' }
		const sock = makeWASocket({
			...DEFAULT_CONNECTION_CONFIG,
			logger: DEFAULT_CONNECTION_CONFIG.logger.child({}),
			auth: state,
			markOnlineOnConnect: false
		})
		const upserted = collectUpserts(sock)
		try {
			const [handle] = sock.ws.listeners('CB:message')
			if (!handle) throw new Error('Missing message handler')
			socketOpen = false
			await handle({
				tag: 'message',
				attrs: { id: 'msg-closed', from: PEER_LID, type: 'text', t: String(unixTimestampSeconds()) },
				content: [{ tag: 'plaintext', attrs: {}, content: proto.Message.encode({ conversation: 'hi' }).finish() }]
			})

			expect(sent.filter(node => node.attrs.id === 'msg-closed')).toHaveLength(0)
			expect(upserted).toEqual(['msg-closed'])
		} finally {
			await sock.end(undefined)
			await clear()
		}
	})

	it('emits a history message without an extra ack when only the hist_sync receipt fails', async () => {
		failPredicate = node => node.tag === 'receipt' && node.attrs.type === 'hist_sync'
		const { state, clear } = await makeSession()
		state.creds.me = { id: ME_PN, lid: ME_LID, name: 'Test User' }
		const sock = makeWASocket({
			...DEFAULT_CONNECTION_CONFIG,
			logger: DEFAULT_CONNECTION_CONFIG.logger.child({}),
			auth: state,
			markOnlineOnConnect: false
		})
		const upserted = collectUpserts(sock)
		try {
			const [handle] = sock.ws.listeners('CB:message')
			if (!handle) throw new Error('Missing message handler')
			await handle({
				tag: 'message',
				attrs: {
					id: 'msg-hist-fail',
					from: ME_LID,
					type: 'text',
					category: 'peer',
					t: String(unixTimestampSeconds())
				},
				content: [
					{
						tag: 'plaintext',
						attrs: {},
						content: proto.Message.encode({
							protocolMessage: {
								type: proto.Message.ProtocolMessage.Type.HISTORY_SYNC_NOTIFICATION,
								historySyncNotification: { syncType: proto.HistorySync.HistorySyncType.RECENT }
							}
						}).finish()
					}
				]
			})

			const peerReceipts = sent.filter(
				node => node.tag === 'receipt' && node.attrs.id === 'msg-hist-fail' && node.attrs.type === 'peer_msg'
			)
			const acks = sent.filter(node => node.tag === 'ack' && node.attrs.id === 'msg-hist-fail')
			expect(peerReceipts).toHaveLength(1)
			expect(acks).toHaveLength(0)
			expect(upserted).toEqual(['msg-hist-fail'])
		} finally {
			await sock.end(undefined)
			await clear()
		}
	})

	it('emits a bot reply and acks it when the delivery receipt fails', async () => {
		failPredicate = node => node.tag === 'receipt'
		const { state, clear } = await makeSession()
		state.creds.me = { id: ME_PN, lid: ME_LID, name: 'Test User' }
		const sock = makeWASocket({
			...DEFAULT_CONNECTION_CONFIG,
			logger: DEFAULT_CONNECTION_CONFIG.logger.child({}),
			auth: state,
			markOnlineOnConnect: false,
			getMessage: async (key: WAMessageKey) =>
				key.id === OUTBOUND_ID && key.remoteJid === BOT && key.fromMe
					? { conversation: 'hi bot', messageContextInfo: { messageSecret: Buffer.from(botVector.secret, 'hex') } }
					: undefined
		})
		const upserted = collectUpserts(sock)
		try {
			const [handle] = sock.ws.listeners('CB:message')
			if (!handle) throw new Error('Missing message handler')
			await handle({
				tag: 'message',
				attrs: { from: BOT, id: botVector.msgId, type: 'text', t: String(unixTimestampSeconds()) },
				content: [
					{ tag: 'meta', attrs: { target_id: OUTBOUND_ID, target_sender_jid: botVector.targetSender } },
					{ tag: 'enc', attrs: { type: 'msmsg', v: '2' }, content: Buffer.from(botVector.envelope, 'hex') }
				]
			})

			const acks = sent.filter(node => node.tag === 'ack' && node.attrs.id === botVector.msgId)
			expect(acks).toHaveLength(1)
			expect(acks[0]!.attrs.class).toBe('message')
			expect(acks[0]!.attrs.error).toBeUndefined()
			expect(upserted).toEqual([botVector.msgId])
		} finally {
			await sock.end(undefined)
			await clear()
		}
	})
})
