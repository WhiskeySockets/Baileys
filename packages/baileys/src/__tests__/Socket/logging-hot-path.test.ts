import { jest } from '@jest/globals'
import P from 'pino'
import { proto } from 'protococktail'
import { Writable } from 'stream'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { ILogger } from '../../Utils/logger'
import type { BinaryNode } from '../../WABinary'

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
		this.sent.push(typeof data === 'string' ? Buffer.from(data) : Uint8Array.from(data))
		cb?.()
		return true
	}
}

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { initAuthCreds } = await import('../../Utils/auth-utils')
const { writeRandomPadMax16 } = await import('../../Utils/generics')
const { decodeBinaryNode, S_WHATSAPP_NET } = await import('../../WABinary')

const ME_PN_USER = '5511999111222'
const ME_LID_USER = '123456789011111'
const PEER_PN_USER = '5511888333444'
const PEER_LID_USER = '222333444555666'
const GROUP_USER = '120363012345678901'
const ALL_IDS = [ME_PN_USER, ME_LID_USER, PEER_PN_USER, PEER_LID_USER, GROUP_USER]

const ME_PN = `${ME_PN_USER}:4@s.whatsapp.net`
const ME_LID = `${ME_LID_USER}:4@lid`
const PEER_PN = `${PEER_PN_USER}@s.whatsapp.net`
const PEER_LID = `${PEER_LID_USER}@lid`
const PEER_LID_DEVICE = `${PEER_LID_USER}:3@lid`
const GROUP_JID = `${GROUP_USER}@g.us`

const makePinoCapture = (level: string) => {
	const entries: Array<Record<string, unknown>> = []
	const stream = new Writable({
		write(chunk, _enc, cb) {
			entries.push(JSON.parse(chunk.toString('utf8')))
			cb()
		}
	})
	const logger = P({ level }, stream) as unknown as ILogger
	return { logger, entries }
}

const makeStrictProxyLogger = (): { logger: ILogger; calls: string[] } => {
	const calls: string[] = []
	const wrap = (): ILogger => {
		const target: ILogger = {
			level: 'info',
			child: () => wrap(),
			trace: () => void calls.push('trace'),
			debug: () => void calls.push('debug'),
			info: () => void calls.push('info'),
			warn: () => void calls.push('warn'),
			error: () => void calls.push('error')
		}
		return new Proxy(target, {
			get(o, k) {
				if (typeof k === 'string' && !(k in o)) {
					throw new Error(`unknown log property: ${k}`)
				}

				return Reflect.get(o, k)
			}
		})
	}

	return { logger: wrap(), calls }
}

const decodeSentFrame = async (frame: Uint8Array): Promise<BinaryNode> => {
	for (const introSize of [0, 4]) {
		const length = (frame[introSize]! << 16) | (frame[introSize + 1]! << 8) | frame[introSize + 2]!
		if (length === frame.length - introSize - 3) {
			return decodeBinaryNode(Buffer.from(frame.subarray(introSize + 3)))
		}
	}

	throw new Error('unrecognised frame')
}

const createSocket = (logger: ILogger, opts: { failNextDecrypt?: { dm: boolean; group: boolean } } = {}) => {
	const creds = initAuthCreds()
	creds.me = { id: ME_PN, lid: ME_LID, name: 'Me' }

	const rows = new Map<string, unknown>()
	rows.set(`lid-mapping/${PEER_PN_USER}`, PEER_LID_USER)
	rows.set(`lid-mapping/${PEER_LID_USER}_reverse`, PEER_PN_USER)
	rows.set(`lid-mapping/${ME_PN_USER}`, ME_LID_USER)
	rows.set(`lid-mapping/${ME_LID_USER}_reverse`, ME_PN_USER)

	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		logger,
		markOnlineOnConnect: false,
		maxMsgRetryCount: 5,
		enableRecentMessageCache: true,
		enableAutoSessionRecreation: false,
		cachedGroupMetadata: async jid => ({
			id: jid,
			owner: `${ME_LID_USER}@lid`,
			addressingMode: 'lid' as never,
			subject: 'Test Group',
			participants: [
				{ id: `${ME_LID_USER}@lid`, phoneNumber: `${ME_PN_USER}@s.whatsapp.net`, admin: 'admin' },
				{ id: PEER_LID, phoneNumber: PEER_PN, admin: null }
			]
		}),
		getMessage: async () => ({ conversation: 'cached text' }),
		auth: {
			creds,
			keys: {
				get: async (type, ids) =>
					Object.fromEntries(
						ids.filter(id => rows.has(`${type}/${id}`)).map(id => [id, rows.get(`${type}/${id}`)])
					) as never,
				set: async data => {
					for (const [type, entries] of Object.entries(data)) {
						for (const [id, value] of Object.entries(entries)) {
							if (value === null || value === undefined) rows.delete(`${type}/${id}`)
							else rows.set(`${type}/${id}`, value)
						}
					}
				}
			}
		},
		makeSignalRepository: (auth, repoLogger, pnFromLIDUSync) => ({
			...DEFAULT_CONNECTION_CONFIG.makeSignalRepository(auth, repoLogger, pnFromLIDUSync),
			validateSession: async () => ({ exists: true }),
			getSessionInfo: async () => ({ baseKey: new Uint8Array(32).fill(0xab), registrationId: 1000 }),
			injectE2ESession: async () => {},
			deleteSession: async () => {},
			encryptMessage: async () => ({ type: 'msg' as const, ciphertext: new Uint8Array([1, 2, 3]) }),
			encryptGroupMessage: async () => ({
				ciphertext: new Uint8Array([4, 5, 6]),
				senderKeyDistributionMessage: new Uint8Array([7, 8, 9]),
				senderKeyReplaced: false
			}),
			hasSenderKey: async () => true,
			getSenderKeyDistributionMessage: async () => new Uint8Array([7, 8, 9]),
			decryptMessage: async () => {
				if (opts.failNextDecrypt?.dm) {
					opts.failNextDecrypt.dm = false
					throw new Error('bad mac')
				}

				return writeRandomPadMax16(proto.Message.encode({ conversation: 'incoming dm' }).finish())
			},
			decryptGroupMessage: async () => {
				if (opts.failNextDecrypt?.group) {
					opts.failNextDecrypt.group = false
					throw new Error('no sender key')
				}

				return writeRandomPadMax16(proto.Message.encode({ conversation: 'incoming group' }).finish())
			}
		})
	})

	const ws = sock.ws as unknown as FakeSocketClient
	const answered = new Set<string>()
	const answerPending = async () => {
		for (let i = 0; i < ws.sent.length; i++) {
			const frame = ws.sent[i]!
			const node = await decodeSentFrame(frame)
			const id = node.attrs.id
			if (!id || answered.has(id)) continue
			if (node.tag === 'iq' && node.attrs.xmlns === 'usync') {
				answered.add(id)
				sock.ws.emit(`TAG:${id}`, {
					tag: 'iq',
					attrs: { id, type: 'result', from: S_WHATSAPP_NET },
					content: [
						{
							tag: 'usync',
							attrs: {},
							content: [
								{
									tag: 'list',
									attrs: {},
									content: [
										{
											tag: 'user',
											attrs: { jid: PEER_LID },
											content: [
												{
													tag: 'devices',
													attrs: {},
													content: [
														{
															tag: 'device-list',
															attrs: {},
															content: [{ tag: 'device', attrs: { id: '0' } }]
														}
													]
												}
											]
										},
										{
											tag: 'user',
											attrs: { jid: `${ME_LID_USER}@lid` },
											content: [
												{
													tag: 'devices',
													attrs: {},
													content: [
														{
															tag: 'device-list',
															attrs: {},
															content: [{ tag: 'device', attrs: { id: '0' } }]
														}
													]
												}
											]
										}
									]
								}
							]
						}
					]
				})
			} else if (node.tag === 'message') {
				answered.add(id)
				sock.ws.emit(`TAG:${id}`, {
					tag: 'ack',
					attrs: { id, class: 'message', from: node.attrs.to! }
				})
			}
		}
	}

	const poll = setInterval(() => void answerPending().catch(() => {}), 5)
	const cleanup = async () => {
		clearInterval(poll)
		await sock.end(undefined)
	}

	return { sock, ws, cleanup }
}

const waitForUpsertId = (sock: ReturnType<typeof makeWASocket>, targetId: string) =>
	new Promise<void>((resolve, reject) => {
		const deadline = setTimeout(() => {
			sock.ev.off('messages.upsert', h)
			reject(new Error(`timed out waiting for ${targetId}`))
		}, 3_000)
		const h = ({ messages }: { messages: Array<{ key: { id?: string | null } }> }) => {
			if (messages.some(m => m.key.id === targetId)) {
				clearTimeout(deadline)
				sock.ev.off('messages.upsert', h)
				resolve()
			}
		}

		sock.ev.on('messages.upsert', h)
	})

describe('socket hot-path logging', () => {
	it('emits structured fields across send, receive, retry, and decryption failure at info and debug', async () => {
		const { logger, entries } = makePinoCapture('debug')
		const failNextDecrypt = { dm: false, group: false }
		const { sock, cleanup } = createSocket(logger, { failNextDecrypt })

		try {
			// 1. Direct message send (LID and PN)
			const sentDm = await sock.sendMessage(PEER_LID, { text: 'hello dm' })
			expect(sentDm?.key.id).toBeTruthy()
			const sentPnDm = await sock.sendMessage(PEER_PN, { text: 'hello pn dm' })
			expect(sentPnDm?.key.id).toBeTruthy()

			// 2. Group message send (with sender-key distribution)
			const sentGroup = await sock.sendMessage(GROUP_JID, { text: 'hello group' })
			expect(sentGroup?.key.id).toBeTruthy()

			// 3. Direct message receive
			const dmReceived = waitForUpsertId(sock, 'IN-DM-1')
			sock.ws.emit('CB:message', {
				tag: 'message',
				attrs: { id: 'IN-DM-1', from: PEER_LID, type: 'text', t: '1700000000', notify: 'Peer' },
				content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: Buffer.from([1, 2, 3]) }]
			})
			await dmReceived

			// 4. Group message receive
			const groupReceived = waitForUpsertId(sock, 'IN-GRP-1')
			sock.ws.emit('CB:message', {
				tag: 'message',
				attrs: {
					id: 'IN-GRP-1',
					from: GROUP_JID,
					participant: PEER_LID,
					type: 'text',
					t: '1700000001',
					notify: 'Peer'
				},
				content: [{ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: Buffer.from([4, 5, 6]) }]
			})
			await groupReceived

			// 5. Retry receipt handling for the sent direct message
			sock.ws.emit('CB:receipt', {
				tag: 'receipt',
				attrs: { from: PEER_LID_DEVICE, id: sentDm!.key.id!, type: 'retry', t: '1700000002' },
				content: [{ tag: 'retry', attrs: { count: '1', id: sentDm!.key.id!, t: '1700000002', v: '1' } }]
			})
			const retryDeadline = Date.now() + 5_000
			while (!entries.some(e => e.msg === 'prepared session for retry resend')) {
				if (Date.now() > retryDeadline) {
					throw new Error('Timed out waiting for retry resend preparation')
				}

				await new Promise(resolve => setTimeout(resolve, 10))
			}

			const preparedRetry = entries.find(e => e.msg === 'prepared session for retry resend')
			expect(preparedRetry?.msgId).toBe(sentDm!.key.id)
			expect(entries.find(e => e.msg === 'recv retry request')?.msgId).toBe(sentDm!.key.id)

			// A retry receipt without its <retry> node still names the message
			sock.ws.emit('CB:receipt', {
				tag: 'receipt',
				attrs: { from: PEER_LID_DEVICE, id: 'NO-RETRY-NODE', type: 'retry', t: '1700000002' }
			})

			// 6. Failed decryptions (DM and group)
			failNextDecrypt.dm = true
			const failedDm = waitForUpsertId(sock, 'IN-FAIL-DM')
			sock.ws.emit('CB:message', {
				tag: 'message',
				attrs: { id: 'IN-FAIL-DM', from: PEER_PN, type: 'text', t: '1700000003' },
				content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: Buffer.from([9, 9, 9]) }]
			})
			await failedDm

			failNextDecrypt.group = true
			const failedGrp = waitForUpsertId(sock, 'IN-FAIL-GRP')
			sock.ws.emit('CB:message', {
				tag: 'message',
				attrs: { id: 'IN-FAIL-GRP', from: GROUP_JID, participant: PEER_LID, type: 'text', t: '1700000004' },
				content: [{ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: Buffer.from([8, 8, 8]) }]
			})
			await failedGrp

			// Wait briefly for retry request logs on failed decryptions
			await new Promise(resolve => setTimeout(resolve, 100))

			const debugLines = entries.filter(e => e.level === 20)
			const defaultLines = entries.filter(e => Number(e.level) >= 30)
			expect(debugLines.length).toBeGreaterThan(0)
			expect(defaultLines.length).toBeGreaterThan(0)

			const serializedDebug = JSON.stringify(debugLines)
			const serializedDefault = JSON.stringify(defaultLines)
			for (const id of ALL_IDS) {
				expect(serializedDebug).not.toContain(id)
				expect(serializedDefault).not.toContain(id)
			}

			const decryptErrors = defaultLines.filter(e => e.msg === 'failed to decrypt message')
			expect(decryptErrors.map(e => e.msgId)).toEqual(expect.arrayContaining(['IN-FAIL-DM', 'IN-FAIL-GRP']))

			expect(decryptErrors.find(e => e.msgId === 'IN-FAIL-GRP')).toMatchObject({ server: 'lid', device: 0 })
			const noRetryNode = defaultLines.find(e => e.msg === 'recv retry receipt missing <retry> node')
			expect(noRetryNode?.msgId).toBe('NO-RETRY-NODE')

			const sentAck = debugLines.find(e => e.msg === 'sent ack')
			expect(sentAck).toBeDefined()
			expect(sentAck?.tag).toBeDefined()
			expect(sentAck?.id).toBeDefined()
			expect(sentAck?.from).toBeUndefined()
			expect(sentAck?.recv).toBeUndefined()

			const sendingMsg = debugLines.find(e => e.msg === 'sending message')
			expect(sendingMsg?.msgId).toBeDefined()
			expect(typeof sendingMsg?.deviceCount).toBe('number')
		} finally {
			await cleanup()
		}
	})

	it('sends a message with a strict Proxy logger implementing only ILogger', async () => {
		const { logger, calls } = makeStrictProxyLogger()
		const { sock, ws, cleanup } = createSocket(logger)

		try {
			const sent = await sock.sendMessage(PEER_LID, { text: 'strict proxy send' })
			expect(sent?.key.id).toBeTruthy()
			expect(ws.sent.length).toBeGreaterThan(0)
			expect(calls.length).toBeGreaterThan(0)
		} finally {
			await cleanup()
		}
	})
})
