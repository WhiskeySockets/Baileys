import { jest } from '@jest/globals'
import { EventEmitter } from 'node:events'
import { setImmediate } from 'node:timers/promises'
import P from 'pino'
import { proto } from 'protococktail'
import type { WAMessage, WAMessageKey, WAMessageUpdate } from '../../Types'
import { unpadRandomMax16 } from '../../Utils/generics'
import { type BinaryNode, getBinaryNodeChild, getBinaryNodeChildren } from '../../WABinary'

const me = '11111:1@s.whatsapp.net'
const peer = '22222@s.whatsapp.net'
const group = '33333@g.us'
const sendNode = jest.fn<(node: BinaryNode) => Promise<void>>()
const upsertMessage = jest.fn<(msg: WAMessage, type: string) => Promise<void>>()
const registerSocketEndHandler = jest.fn<(handler: () => void) => void>()
const ev = Object.assign(new EventEmitter(), {
	createBufferedFunction: <T>(fn: T) => fn,
	buffer: () => {},
	flush: () => {}
})

jest.unstable_mockModule('../../Socket/newsletter', () => ({
	makeNewsletterSocket: () => ({
		authState: {
			creds: { me: { id: me } },
			keys: { get: async () => ({}), set: async () => {} }
		},
		groupMetadata: async () => ({ addressingMode: 'pn', participants: [] }),
		signalRepository: {
			lidMapping: { getLIDForPN: async () => null },
			validateSession: async () => ({ exists: true }),
			encryptMessage: async ({ data }: { data: Uint8Array }) => ({ type: 'msg', ciphertext: data }),
			encryptGroupMessage: async ({ data }: { data: Uint8Array }) => ({ ciphertext: data })
		},
		serverProps: {},
		ev,
		ws: new EventEmitter(),
		registerSocketEndHandler,
		registerConnectionEndHandler: () => {},
		sendNode,
		upsertMessage,
		messageMutex: { mutex: <T>(_key: string, fn: () => Promise<T>) => fn() },
		notificationMutex: { mutex: <T>(fn: () => Promise<T>) => fn() },
		messageSecretStore: {
			remember: jest.fn(),
			rememberMessages: jest.fn(),
			get: async () => undefined,
			forget: async () => {}
		},
		onUnexpectedError: (err: Error) => console.error('UNEXPECTED', err)
	})
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { makeMessagesRecvSocket } = await import('../../Socket/messages-recv')
const { decryptConditionalRevealMessage } = await import('../../Utils/scheduled-messages')

const FUTURE = Math.floor(Date.now() / 1000) + 3600

describe('sending scheduled messages', () => {
	let sock: ReturnType<typeof makeMessagesRecvSocket>
	let updates: WAMessageUpdate[]
	const onUpdate = (items: WAMessageUpdate[]) => updates.push(...items)

	const acknowledge = (from: string, id: string, attrs: BinaryNode['attrs'] = {}) =>
		sock.ws.emit('CB:ack,class:message', { tag: 'ack', attrs: { from, id, class: 'message', ...attrs } })

	/** sends, then acks the stanza the socket wrote */
	const send = async (
		jid: string,
		...args: Parameters<typeof sock.sendMessage> extends [string, ...infer R] ? R : never
	) => {
		const calls = sendNode.mock.calls.length
		const sending = sock.sendMessage(jid, ...args)
		for (let i = 0; i < 50 && sendNode.mock.calls.length === calls; i++) await setImmediate()
		const stanza = sendNode.mock.calls[calls]?.[0]
		if (stanza) acknowledge(jid, stanza.attrs.id!)
		return { sent: await sending, stanza: stanza! }
	}

	const encOf = (stanza: BinaryNode) => {
		const container = getBinaryNodeChild(stanza, 'participants') ? getBinaryNodeChild(stanza, 'participants') : stanza
		return getBinaryNodeChildren(container, 'to').length
			? getBinaryNodeChild(getBinaryNodeChildren(container, 'to')[0], 'enc')!
			: getBinaryNodeChild(stanza, 'enc')!
	}

	beforeEach(async () => {
		sendNode.mockResolvedValue(undefined)
		upsertMessage.mockResolvedValue(undefined)
		updates = []
		ev.on('messages.update', onUpdate)
		sock = makeMessagesRecvSocket({
			...DEFAULT_CONNECTION_CONFIG,
			emitOwnEvents: false,
			logger: P({ level: 'silent' })
		})
		await sock.userDevicesCache.set('22222@s.whatsapp.net', [
			{ user: '22222', device: 0, server: 's.whatsapp.net' }
		] as never)
		await sock.userDevicesCache.set('11111@s.whatsapp.net', [])
	})

	afterEach(() => {
		ev.off('messages.update', onUpdate)
		for (const [cleanup] of registerSocketEndHandler.mock.calls) cleanup()
		jest.resetAllMocks()
	})

	it('keeps the schedule key when adding metadata to a raw message', async () => {
		const { stanza } = await send(
			peer,
			{ raw: { conversation: 'Later' } },
			{
				scheduledTimestamp: FUTURE,
				additionalNodes: [{ tag: 'meta', attrs: { custom: '1' } }]
			}
		)
		const meta = getBinaryNodeChild(stanza, 'meta')
		expect(meta?.attrs).toMatchObject({ type: 'scheduled_message', custom: '1' })
		expect(getBinaryNodeChild(meta, 'key')?.content).toHaveLength(32)
	})

	it('sends the message encrypted with its key in the stanza meta, keeping the inner type', async () => {
		const text = await send(peer, { text: 'see you at 9' }, { scheduledTimestamp: new Date(FUTURE * 1000) })
		expect(text.stanza.attrs.type).toBe('text')
		expect(encOf(text.stanza).attrs['decrypt-fail']).toBe('hide')
		const meta = getBinaryNodeChildren(text.stanza, 'meta').find(node => node.attrs.type === 'scheduled_message')!
		expect(meta.attrs.st).toBe(String(FUTURE))
		const key = getBinaryNodeChild(meta, 'key')!
		expect(key.attrs.rkid).toMatch(/^[0-9a-f-]{36}$/)
		expect((key.content as Uint8Array).length).toBe(32)

		const wire = proto.Message.decode(unpadRandomMax16(encOf(text.stanza).content as Uint8Array))
		const scheduled = wire.conditionalRevealMessage!
		expect(scheduled.revealKeyId).toBe(key.attrs.rkid)
		expect(scheduled.conditionalRevealMessageType).toBe(
			proto.Message.ConditionalRevealMessage.ConditionalRevealMessageType.SCHEDULED_MESSAGE
		)
		const inner = decryptConditionalRevealMessage(scheduled, key.content as Uint8Array)
		expect(inner.extendedTextMessage?.text ?? inner.conversation).toBe('see you at 9')
		// the outer message carries the inner one's secret
		expect(Buffer.from(wire.messageContextInfo!.messageSecret!)).toEqual(
			Buffer.from(inner.messageContextInfo!.messageSecret!)
		)
		expect(text.sent?.message?.conditionalRevealMessage?.revealKeyId).toBe(key.attrs.rkid)
	})

	const post = (rkid: string, status = 'SUCCESS') =>
		sock.ws.emit('CB:notification', {
			tag: 'notification',
			attrs: { from: 's.whatsapp.net', type: 'mex', id: 'n1', t: '1700000000' },
			content: [
				{
					tag: 'update',
					attrs: { op_name: 'NotificationScheduledMessagePost' },
					content: Buffer.from(JSON.stringify({ data: { xwa2_notify_scheduled_message_post: { rkid, status } } }))
				}
			]
		})

	it('shows the sent message once the post notification reports success', async () => {
		const upserts: WAMessage[] = []
		const chats: unknown[] = []
		const onUpsert = ({ messages }: { messages: WAMessage[] }) => upserts.push(...messages)
		const onChats = (items: unknown[]) => chats.push(...items)
		ev.on('messages.upsert', onUpsert)
		ev.on('chats.update', onChats)
		const { sent } = await send(peer, { text: 'posted later' }, { scheduledTimestamp: FUTURE })
		const rkid = sent!.message!.conditionalRevealMessage!.revealKeyId!
		post(rkid)
		for (let i = 0; i < 50 && !upserts.length; i++) await setImmediate()
		ev.off('messages.upsert', onUpsert)
		ev.off('chats.update', onChats)

		const [posted] = upserts
		expect(upsertMessage).not.toHaveBeenCalled()
		expect(posted!.key).toMatchObject({ remoteJid: peer, fromMe: true, id: sent!.key.id })
		expect(sent!.key.device).toBe(1)
		expect(posted!.key.device).toBe(1)
		expect(posted!.message?.extendedTextMessage?.text ?? posted!.message?.conversation).toBe('posted later')
		expect(posted!.status).not.toBe(proto.WebMessageInfo.Status.DELIVERY_ACK)
		expect(Number(posted!.messageTimestamp)).toBe(FUTURE)
		expect(chats).toContainEqual(expect.objectContaining({ id: peer, conversationTimestamp: FUTURE }))

		// once posted it can no longer be unscheduled
		await expect(sock.unscheduleMessage(peer, sent!.key)).rejects.toMatchObject({ output: { statusCode: 404 } })
	})

	it('keeps scheduled messages with the same ID in different chats apart', async () => {
		const a = await send(peer, { text: 'a' }, { scheduledTimestamp: FUTURE, messageId: 'SAMEID' })
		await send(group, { text: 'b' }, { scheduledTimestamp: FUTURE, messageId: 'SAMEID' })
		const calls = sendNode.mock.calls.length
		await sock.unscheduleMessage(peer, a.sent!.key)
		const meta = getBinaryNodeChildren(sendNode.mock.calls[calls]![0], 'meta').find(
			node => node.attrs.type === 'scheduled_message'
		)!
		expect(getBinaryNodeChild(meta, 'key')!.attrs.rkid).toBe(a.sent!.message!.conditionalRevealMessage!.revealKeyId)
	})

	it('rejects a scheduled group setting change', async () => {
		await expect(
			sock.sendMessage(group, { disappearingMessagesInChat: true }, { scheduledTimestamp: FUTURE })
		).rejects.toMatchObject({ output: { statusCode: 400 } })
		expect(sendNode).not.toHaveBeenCalled()
	})

	it('unschedules a message with a MESSAGE_UNSCHEDULE protocol message', async () => {
		const { sent } = await send(group, { text: 'never mind' }, { scheduledTimestamp: FUTURE })
		const rkid = sent!.message!.conditionalRevealMessage!.revealKeyId!
		const calls = sendNode.mock.calls.length
		await sock.unscheduleMessage(group, sent!.key)

		const stanza = sendNode.mock.calls[calls]![0]
		expect(stanza.attrs.edit).toBe('7')
		expect(encOf(stanza).attrs['decrypt-fail']).toBe('hide')
		const meta = getBinaryNodeChildren(stanza, 'meta').find(node => node.attrs.type === 'scheduled_message')!
		expect(meta.attrs.st).toBeUndefined()
		const key = getBinaryNodeChild(meta, 'key')!
		expect(key.attrs.rkid).toBe(rkid)
		expect(key.content).toBeUndefined()
		const wire = proto.Message.decode(unpadRandomMax16(encOf(stanza).content as Uint8Array))
		expect(wire.protocolMessage?.type).toBe(proto.Message.ProtocolMessage.Type.MESSAGE_UNSCHEDULE)
		expect(wire.protocolMessage?.key?.id).toBe(sent!.key.id)
		expect(updates).toContainEqual({
			key: expect.objectContaining({ id: sent!.key.id }) as WAMessageKey,
			update: { message: null, messageStubType: proto.WebMessageInfo.StubType.REVOKE }
		})

		await expect(sock.unscheduleMessage(group, sent!.key)).rejects.toMatchObject({ output: { statusCode: 404 } })
	})

	it('maps the 419 NACK to a clear error', async () => {
		const calls = sendNode.mock.calls.length
		const sending = sock.sendMessage(peer, { text: 'too many' }, { scheduledTimestamp: FUTURE })
		for (let i = 0; i < 50 && sendNode.mock.calls.length === calls; i++) await setImmediate()
		acknowledge(peer, sendNode.mock.calls[calls]![0].attrs.id!, { error: '419' })
		await expect(sending).rejects.toMatchObject({
			message: expect.stringContaining('scheduled messages'),
			output: { statusCode: 419 }
		})
	})

	it.each([
		['a past time', { text: 'late' }, { scheduledTimestamp: Math.floor(Date.now() / 1000) - 60 }, 'future'],
		['an invalid time', { text: 'x' }, { scheduledTimestamp: Number.NaN }, 'unix seconds'],
		[
			'a raw document',
			{ raw: { documentMessage: { upload: Buffer.from('file') } } },
			{ scheduledTimestamp: FUTURE },
			'cannot be scheduled'
		],
		['a poll', { poll: { name: 'q', values: ['a', 'b'] } }, { scheduledTimestamp: FUTURE }, 'cannot be scheduled'],
		['a status', { text: 'x' }, { scheduledTimestamp: FUTURE, jid: 'status@broadcast' }, 'individual chats'],
		['a channel', { text: 'x' }, { scheduledTimestamp: FUTURE, jid: '123@newsletter' }, 'individual chats']
	] as [string, object, { scheduledTimestamp: number; jid?: string }, string][])(
		'rejects %s before sending',
		async (_label, content, { jid, ...options }, message) => {
			await expect(sock.sendMessage(jid ?? peer, content as never, options)).rejects.toMatchObject({
				message: expect.stringContaining(message),
				output: { statusCode: 400 }
			})
			expect(sendNode).not.toHaveBeenCalled()
		}
	)
})
