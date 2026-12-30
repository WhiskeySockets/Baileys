import { jest } from '@jest/globals'
import { randomBytes } from 'crypto'
import { proto } from 'protococktail'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { WAMessage, WAMessageUpdate } from '../../Types'
import { type BinaryNode, decodeBinaryNode } from '../../WABinary'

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
		if (typeof data === 'string') cb?.()
		else
			void decodeBinaryNode(Buffer.from(data))
				.then(() => cb?.())
				.catch(error => cb?.(error))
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
const { aesEncryptGCM } = await import('../../Utils')
const { makeSession } = await import('../TestUtils/session')

const ME = { id: '15550000001:1@s.whatsapp.net', lid: '100000000000001:1@lid', name: 'Test User' }
const SENDER = '100000000000002@lid'
const SENDER_PN = '15550000002@s.whatsapp.net'
const OTHER = '100000000000003@lid'
const SCHEDULED_AT = 1_900_000_000

const toUrlSafe = (key: Uint8Array) =>
	Buffer.from(key).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

const makeScheduled = (text: string, revealKeyId: string) => {
	const revealKey = randomBytes(32)
	const encIv = randomBytes(12)
	const encPayload = aesEncryptGCM(
		proto.Message.encode({ conversation: text }).finish(),
		revealKey,
		encIv,
		new Uint8Array(0)
	)
	const outerSecret = randomBytes(32)
	const outer: proto.IMessage = {
		conditionalRevealMessage: {
			encIv,
			encPayload,
			revealKeyId,
			conditionalRevealMessageType:
				proto.Message.ConditionalRevealMessage.ConditionalRevealMessageType.SCHEDULED_MESSAGE
		},
		messageContextInfo: { messageSecret: outerSecret }
	}
	return { revealKey, outer, outerSecret }
}

const messageStanza = (id: string, from: string, message: proto.IMessage, extra: Partial<BinaryNode['attrs']> = {}) =>
	({
		tag: 'message',
		attrs: { id, from, type: 'text', t: '1700000000', ...extra },
		content: [{ tag: 'plaintext', attrs: {}, content: proto.Message.encode(message).finish() }]
	}) as BinaryNode

const mexNotification = (opName: string, data: unknown): BinaryNode => ({
	tag: 'notification',
	attrs: { from: 's.whatsapp.net', type: 'mex', id: `n-${opName}-${Math.random()}`, t: '1700000000' },
	content: [{ tag: 'update', attrs: { op_name: opName }, content: Buffer.from(JSON.stringify({ data })) }]
})

const setup = async () => {
	const { state, clear } = await makeSession()
	state.creds.me = ME
	const sock = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		logger: DEFAULT_CONNECTION_CONFIG.logger.child({ level: 'silent' }),
		auth: state,
		markOnlineOnConnect: false
	})
	const upserts: WAMessage[] = []
	const updates: WAMessageUpdate[] = []
	sock.ev.on('messages.upsert', ({ messages }) => upserts.push(...messages))
	sock.ev.on('messages.update', items => updates.push(...items))
	const [handleMessage] = sock.ws.listeners('CB:message')
	const [handleNotification] = sock.ws.listeners('CB:notification')
	if (!handleMessage || !handleNotification) throw new Error('missing handlers')
	const settle = async () => {
		sock.ev.flush()
		for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve))
		sock.ev.flush()
	}

	const receive = async (node: BinaryNode) => {
		await handleMessage(node)
		await settle()
	}

	const notify = async (node: BinaryNode) => {
		await handleNotification(node)
		await settle()
	}

	return {
		sock,
		upserts,
		updates,
		receive,
		notify,
		end: async () => {
			await sock.end(undefined)
			await clear()
		}
	}
}

describe('scheduled messages', () => {
	it('reveals a scheduled message when its key arrives', async () => {
		const t = await setup()
		try {
			const { revealKey, outer, outerSecret } = makeScheduled('see you at 9', 'rkid-1')
			await t.receive(messageStanza('sched-1', SENDER, outer))
			expect(t.upserts).toHaveLength(1)
			expect(t.upserts[0]!.message?.conditionalRevealMessage?.revealKeyId).toBe('rkid-1')

			await t.notify(
				mexNotification('NotificationScheduledMessageReveal', {
					xwa2_notify_scheduled_message_reveal: {
						chat_jid: SENDER,
						rk: toUrlSafe(revealKey),
						rkid: 'rkid-1',
						st: String(SCHEDULED_AT)
					}
				})
			)

			expect(t.upserts).toHaveLength(2)
			const revealed = t.upserts[1]!
			expect(revealed.key.id).toBe('sched-1')
			expect(revealed.key.remoteJid).toBe(SENDER)
			expect(revealed.message?.conversation).toBe('see you at 9')
			expect(Buffer.from(revealed.message!.messageContextInfo!.messageSecret!)).toEqual(outerSecret)
			expect(Number(revealed.messageTimestamp)).toBe(SCHEDULED_AT)
		} finally {
			await t.end()
		}
	})

	it('reveals right away when the key arrived before the message', async () => {
		const t = await setup()
		try {
			const { revealKey, outer } = makeScheduled('early key', 'rkid-2')
			await t.notify(
				mexNotification('NotificationScheduledMessageReveal', {
					xwa2_notify_scheduled_message_reveal: { chat_jid: SENDER, rk: toUrlSafe(revealKey), rkid: 'rkid-2' }
				})
			)
			await t.receive(messageStanza('sched-2', SENDER, outer))

			expect(t.upserts).toHaveLength(1)
			expect(t.upserts[0]!.key.id).toBe('sched-2')
			expect(t.upserts[0]!.message?.conversation).toBe('early key')
			expect(t.upserts[0]!.message?.conditionalRevealMessage).toBeFalsy()
		} finally {
			await t.end()
		}
	})

	it('matches the chat by LID when the reveal names the phone number', async () => {
		const t = await setup()
		try {
			await t.sock.signalRepository.lidMapping.storeLIDPNMappings([{ lid: SENDER, pn: SENDER_PN }])
			const { revealKey, outer } = makeScheduled('pn chat', 'rkid-3')
			await t.receive(messageStanza('sched-3', SENDER, outer))
			await t.notify(
				mexNotification('NotificationScheduledMessageReveal', {
					xwa2_notify_scheduled_message_reveal: { chat_jid: SENDER_PN, rk: toUrlSafe(revealKey), rkid: 'rkid-3' }
				})
			)

			expect(t.upserts.map(m => m.message?.conversation || undefined)).toEqual([undefined, 'pn chat'])
		} finally {
			await t.end()
		}
	})

	it('ignores a reveal issued for another chat', async () => {
		const t = await setup()
		try {
			const { revealKey, outer } = makeScheduled('wrong chat', 'rkid-4')
			await t.receive(messageStanza('sched-4', SENDER, outer))
			await t.notify(
				mexNotification('NotificationScheduledMessageReveal', {
					xwa2_notify_scheduled_message_reveal: { chat_jid: OTHER, rk: toUrlSafe(revealKey), rkid: 'rkid-4' }
				})
			)

			expect(t.upserts).toHaveLength(1)
		} finally {
			await t.end()
		}
	})

	it('shows a message you scheduled from your phone once it is posted, and marks a failed one', async () => {
		const t = await setup()
		try {
			const own = makeScheduled('from my phone', 'rkid-5')
			const meta = (rkid: string, key: Uint8Array): BinaryNode => ({
				tag: 'meta',
				attrs: { type: 'scheduled_message', st: String(SCHEDULED_AT) },
				content: [{ tag: 'key', attrs: { rkid }, content: key }]
			})
			const ownStanza = (id: string, rkid: string, scheduled: ReturnType<typeof makeScheduled>) => {
				const node = messageStanza(
					id,
					'100000000000001:2@lid',
					{ deviceSentMessage: { destinationJid: SENDER, message: scheduled.outer } },
					{ recipient: SENDER }
				)
				;(node.content as BinaryNode[]).push(meta(rkid, scheduled.revealKey))
				return node
			}

			await t.receive(ownStanza('sched-5', 'rkid-5', own))
			expect(t.upserts).toHaveLength(1)
			expect(t.upserts[0]!.key.fromMe).toBe(true)

			// the reveal notification is for recipients; your own message waits for the post
			await t.notify(
				mexNotification('NotificationScheduledMessageReveal', {
					xwa2_notify_scheduled_message_reveal: { chat_jid: SENDER, rk: toUrlSafe(own.revealKey), rkid: 'rkid-5' }
				})
			)
			expect(t.upserts).toHaveLength(1)

			await t.notify(
				mexNotification('NotificationScheduledMessagePost', {
					xwa2_notify_scheduled_message_post: { rkid: 'rkid-5', status: 'SUCCESS' }
				})
			)
			expect(t.upserts).toHaveLength(2)
			expect(t.upserts[1]!.key).toMatchObject({ id: 'sched-5', fromMe: true, remoteJid: SENDER })
			expect(t.upserts[1]!.message?.conversation).toBe('from my phone')
			expect(t.upserts[1]!.sentFrom).toBe('other-device')
			expect(Number(t.upserts[1]!.messageTimestamp)).toBe(SCHEDULED_AT)

			const failed = makeScheduled('never sent', 'rkid-6')
			await t.receive(ownStanza('sched-6', 'rkid-6', failed))
			await t.notify(
				mexNotification('NotificationScheduledMessagePost', {
					xwa2_notify_scheduled_message_post: { rkid: 'rkid-6', status: 'FAILED' }
				})
			)
			expect(t.upserts).toHaveLength(3)
			expect(t.updates).toContainEqual({
				key: expect.objectContaining({ id: 'sched-6' }),
				update: { status: proto.WebMessageInfo.Status.ERROR }
			})
		} finally {
			await t.end()
		}
	})
	it('removes a scheduled message the sender unscheduled, and does not reveal it later', async () => {
		const t = await setup()
		try {
			const { revealKey, outer } = makeScheduled('cancelled', 'rkid-7')
			await t.receive(messageStanza('sched-7', SENDER, outer))
			const unschedule = messageStanza(
				'unsched-7',
				SENDER,
				{
					protocolMessage: {
						key: { remoteJid: SENDER, fromMe: true, id: 'sched-7' },
						type: proto.Message.ProtocolMessage.Type.MESSAGE_UNSCHEDULE
					}
				},
				{ edit: '7' }
			)
			;(unschedule.content as BinaryNode[]).push({
				tag: 'meta',
				attrs: { type: 'scheduled_message' },
				content: [{ tag: 'key', attrs: { rkid: 'rkid-7' } }]
			})
			await t.receive(unschedule)
			expect(t.updates).toContainEqual(
				expect.objectContaining({
					key: expect.objectContaining({ id: 'sched-7' }),
					update: expect.objectContaining({ messageStubType: proto.WebMessageInfo.StubType.REVOKE })
				})
			)

			await t.notify(
				mexNotification('NotificationScheduledMessageReveal', {
					xwa2_notify_scheduled_message_reveal: { chat_jid: SENDER, rk: toUrlSafe(revealKey), rkid: 'rkid-7' }
				})
			)
			expect(t.upserts.filter(m => m.message?.conversation === 'cancelled')).toHaveLength(0)
		} finally {
			await t.end()
		}
	})
})
