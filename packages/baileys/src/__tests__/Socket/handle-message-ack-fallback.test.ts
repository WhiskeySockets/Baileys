import { jest } from '@jest/globals'
import { readFileSync } from 'fs'
import { dirname, join } from 'path'
import { proto } from 'protococktail'
import { fileURLToPath } from 'url'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { WAMessageKey } from '../../Types'
import { type BinaryNode, decodeBinaryNode } from '../../WABinary'

let sent: BinaryNode[] = []
let failPredicate: ((node: BinaryNode) => boolean) | undefined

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
const { NACK_REASONS, unixTimestampSeconds } = await import('../../Utils')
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

describe('handleMessage fallback NACK when sendReceipt throws', () => {
	beforeEach(() => {
		sent = []
		failPredicate = undefined
	})

	it('sends a fallback NACK when sending the delivery receipt throws in handleMessage', async () => {
		failPredicate = node => node.tag === 'receipt'
		const { state, clear } = await makeSession()
		state.creds.me = { id: ME_PN, lid: ME_LID, name: 'Test User' }
		const sock = makeWASocket({
			...DEFAULT_CONNECTION_CONFIG,
			logger: DEFAULT_CONNECTION_CONFIG.logger.child({}),
			auth: state,
			markOnlineOnConnect: false
		})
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
			expect(acks[0]!.attrs.error).toBe(String(NACK_REASONS.UnhandledError))
		} finally {
			await sock.end(undefined)
			await clear()
		}
	})

	it('does not send a fallback NACK if the delivery receipt already succeeded and a later step throws', async () => {
		failPredicate = node => node.tag === 'receipt' && node.attrs.type === 'hist_sync'
		const { state, clear } = await makeSession()
		state.creds.me = { id: ME_PN, lid: ME_LID, name: 'Test User' }
		const sock = makeWASocket({
			...DEFAULT_CONNECTION_CONFIG,
			logger: DEFAULT_CONNECTION_CONFIG.logger.child({}),
			auth: state,
			markOnlineOnConnect: false
		})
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
		} finally {
			await sock.end(undefined)
			await clear()
		}
	})

	it('sends a fallback NACK when sending the delivery receipt throws in handleBotMessage', async () => {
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
			expect(acks[0]!.attrs.error).toBe(String(NACK_REASONS.MissingMessageSecret))
		} finally {
			await sock.end(undefined)
			await clear()
		}
	})
})
