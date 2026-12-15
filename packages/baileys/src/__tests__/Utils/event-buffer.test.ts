import { type BaileysEventMap, WAMessageStatus } from '../../Types'
import { makeEventBuffer } from '../../Utils/event-buffer'
import type { ILogger } from '../../Utils/logger'

const makeTestLogger = (): ILogger =>
	({
		level: 'silent',
		child: () => makeTestLogger(),
		trace: () => {},
		debug: () => {},
		info: () => {},
		warn: () => {},
		error: () => {},
		fatal: () => {}
	}) as unknown as ILogger

describe('event-buffer', () => {
	describe('messaging-history.set without a syncType (group history import)', () => {
		it.each([
			['absent', undefined],
			['null', null]
		])('keeps the sync state of a buffered history chunk (syncType %s)', async (_, syncType) => {
			const ev = makeEventBuffer(makeTestLogger())
			const receivedEvents: BaileysEventMap['messaging-history.set'][] = []
			ev.on('messaging-history.set', data => receivedEvents.push(data))

			ev.buffer()
			ev.emit('messaging-history.set', {
				chats: [],
				contacts: [],
				messages: [{ key: { remoteJid: '1@g.us', id: 'SYNC', fromMe: false } }],
				syncType: 3,
				progress: 40,
				chunkOrder: 2,
				peerDataRequestSessionId: 'pdo'
			})
			ev.emit('messaging-history.set', {
				chats: [],
				contacts: [],
				messages: [{ key: { remoteJid: '2@g.us', id: 'BUNDLED', fromMe: false } }],
				...(syncType === null ? { syncType } : {})
			})
			ev.flush()
			await new Promise(resolve => setTimeout(resolve, 50))

			expect(receivedEvents).toHaveLength(1)
			expect(receivedEvents[0]).toMatchObject({
				syncType: 3,
				progress: 40,
				chunkOrder: 2,
				peerDataRequestSessionId: 'pdo'
			})
			expect(receivedEvents[0]!.messages.map(m => m.key.id).sort()).toEqual(['BUNDLED', 'SYNC'])
		})
	})

	describe('messaging-history.set pastParticipants buffering', () => {
		it('should include pastParticipants in flushed event', async () => {
			const logger = makeTestLogger()
			const ev = makeEventBuffer(logger)

			const pastParticipants = [
				{
					groupJid: '123456789012345678@g.us',
					pastParticipants: [{ userJid: '1234567890123@s.whatsapp.net', leaveReason: 1, leaveTs: 1700000000 }]
				}
			]

			const receivedEvents: BaileysEventMap['messaging-history.set'][] = []
			ev.on('messaging-history.set', (data: BaileysEventMap['messaging-history.set']) => {
				receivedEvents.push(data)
			})

			ev.buffer()
			ev.emit('messaging-history.set', {
				chats: [],
				contacts: [],
				messages: [],
				pastParticipants,
				syncType: 0,
				progress: 50,
				isLatest: false,
				peerDataRequestSessionId: null
			})
			ev.flush()

			// wait for event emission
			await new Promise(resolve => setTimeout(resolve, 100))

			expect(receivedEvents).toHaveLength(1)
			expect(receivedEvents[0]!.pastParticipants).toEqual(pastParticipants)
		})

		it('should accumulate pastParticipants across multiple buffered events', async () => {
			const logger = makeTestLogger()
			const ev = makeEventBuffer(logger)

			const batch1 = [
				{
					groupJid: '111111111111111111@g.us',
					pastParticipants: [{ userJid: '1111111111111@s.whatsapp.net', leaveReason: 1, leaveTs: 1700000000 }]
				}
			]

			const batch2 = [
				{
					groupJid: '222222222222222222@g.us',
					pastParticipants: [{ userJid: '2222222222222@s.whatsapp.net', leaveReason: 2, leaveTs: 1700000001 }]
				}
			]

			const receivedEvents: BaileysEventMap['messaging-history.set'][] = []
			ev.on('messaging-history.set', (data: BaileysEventMap['messaging-history.set']) => {
				receivedEvents.push(data)
			})

			ev.buffer()
			ev.emit('messaging-history.set', {
				chats: [],
				contacts: [],
				messages: [],
				pastParticipants: batch1,
				syncType: 0,
				progress: 25,
				isLatest: false,
				peerDataRequestSessionId: null
			})
			ev.emit('messaging-history.set', {
				chats: [],
				contacts: [],
				messages: [],
				pastParticipants: batch2,
				syncType: 0,
				progress: 50,
				isLatest: false,
				peerDataRequestSessionId: null
			})
			ev.flush()

			await new Promise(resolve => setTimeout(resolve, 100))

			expect(receivedEvents).toHaveLength(1)
			expect(receivedEvents[0]!.pastParticipants).toHaveLength(2)
			expect(receivedEvents[0]!.pastParticipants).toContainEqual(batch1[0])
			expect(receivedEvents[0]!.pastParticipants).toContainEqual(batch2[0])
		})

		it('should not lose pastParticipants when later event has none', async () => {
			const logger = makeTestLogger()
			const ev = makeEventBuffer(logger)

			const batch1 = [
				{
					groupJid: '111111111111111111@g.us',
					pastParticipants: [{ userJid: '1111111111111@s.whatsapp.net', leaveReason: 1, leaveTs: 1700000000 }]
				}
			]

			const receivedEvents: BaileysEventMap['messaging-history.set'][] = []
			ev.on('messaging-history.set', (data: BaileysEventMap['messaging-history.set']) => {
				receivedEvents.push(data)
			})

			ev.buffer()
			ev.emit('messaging-history.set', {
				chats: [],
				contacts: [],
				messages: [],
				pastParticipants: batch1,
				syncType: 0,
				progress: 25,
				isLatest: false,
				peerDataRequestSessionId: null
			})
			// Second event has no pastParticipants
			ev.emit('messaging-history.set', {
				chats: [],
				contacts: [],
				messages: [],
				syncType: 0,
				progress: 50,
				isLatest: false,
				peerDataRequestSessionId: null
			})
			ev.flush()

			await new Promise(resolve => setTimeout(resolve, 100))

			expect(receivedEvents).toHaveLength(1)
			expect(receivedEvents[0]!.pastParticipants).toEqual(batch1)
		})
	})

	describe('messages.upsert requestId preservation (placeholder resend PDO)', () => {
		const chatId = '1073892823124@lid'
		const msg = (id: string, ts = 1700000000) => ({
			key: { remoteJid: chatId, fromMe: false, id },
			message: { conversation: id },
			messageTimestamp: ts
		})

		it('emits a placeholder resend upsert at once with its requestId', () => {
			const ev = makeEventBuffer(makeTestLogger())
			const received: BaileysEventMap['messages.upsert'][] = []
			ev.on('messages.upsert', data => received.push(data))

			const pdoMsg = {
				key: { remoteJid: '15550000000@s.whatsapp.net', fromMe: true, id: 'PDO-WRAPPER' },
				message: { protocolMessage: { type: 17 } }
			}

			ev.buffer()
			ev.emit('messages.upsert', { messages: [pdoMsg], type: 'notify' })
			ev.emit('messages.upsert', { messages: [msg('RECOVERED')], type: 'notify', requestId: 'PDO-REQ-1' })
			expect(received).toEqual([{ messages: [msg('RECOVERED')], type: 'notify', requestId: 'PDO-REQ-1' }])

			ev.flush()
			expect(received).toHaveLength(2)
			expect(received[1]).toEqual({ messages: [pdoMsg], type: 'notify' })
		})

		it('keeps ordinary upserts around a placeholder resend in one batch', () => {
			const ev = makeEventBuffer(makeTestLogger())
			const received: BaileysEventMap['messages.upsert'][] = []
			ev.on('messages.upsert', data => received.push(data))

			ev.buffer()
			ev.emit('messages.upsert', { messages: [msg('BEFORE')], type: 'notify' })
			ev.emit('messages.upsert', { messages: [msg('RECOVERED')], type: 'notify', requestId: 'PDO-REQ-2' })
			ev.emit('messages.upsert', { messages: [msg('AFTER', 1700000001)], type: 'notify' })
			ev.flush()

			expect(received.map(r => [r.messages.map(m => m.key.id), r.requestId])).toEqual([
				[['RECOVERED'], 'PDO-REQ-2'],
				[['BEFORE', 'AFTER'], undefined]
			])
		})

		it('still undoes the unread count of a buffered message read after a placeholder resend arrived', () => {
			const ev = makeEventBuffer(makeTestLogger())
			const chatUpdates: BaileysEventMap['chats.update'] = []
			ev.on('chats.update', updates => chatUpdates.push(...updates))
			const incoming = msg('INCOMING')

			ev.buffer()
			ev.emit('chats.update', [{ id: chatId, unreadCount: 1 }])
			ev.emit('messages.upsert', { messages: [incoming], type: 'notify' })
			ev.emit('messages.upsert', { messages: [msg('RECOVERED')], type: 'notify', requestId: 'REQ-READ' })
			ev.emit('messages.update', [{ key: incoming.key, update: { status: WAMessageStatus.READ } }])
			ev.flush()

			expect(chatUpdates.filter(c => c.id === chatId).map(c => c.unreadCount)).not.toContain(1)
		})

		it('does not deliver a buffered placeholder after its recovered message', () => {
			const ev = makeEventBuffer(makeTestLogger())
			const received: BaileysEventMap['messages.upsert'][] = []
			ev.on('messages.upsert', data => received.push(data))
			const placeholder = { key: msg('K').key, messageStubType: 2, messageTimestamp: 1700000000 }

			ev.buffer()
			ev.emit('messages.upsert', { messages: [placeholder], type: 'notify' })
			ev.emit('messages.upsert', { messages: [msg('OTHER', 1700000001)], type: 'notify' })
			ev.emit('messages.upsert', { messages: [msg('K')], type: 'notify', requestId: 'REQ-K' })
			ev.flush()

			expect(received.map(r => [r.messages.map(m => [m.key.id, m.message?.conversation]), r.requestId])).toEqual([
				[[['K', 'K']], 'REQ-K'],
				[[['OTHER', 'OTHER']], undefined]
			])
		})

		it('applies a buffered update, such as a revoke, to the recovered message', () => {
			const ev = makeEventBuffer(makeTestLogger())
			const received: BaileysEventMap['messages.upsert'][] = []
			const updates: BaileysEventMap['messages.update'] = []
			ev.on('messages.upsert', data => received.push(data))
			ev.on('messages.update', data => updates.push(...data))

			ev.buffer()
			ev.emit('messages.update', [{ key: msg('K').key, update: { message: null, messageStubType: 1 } }])
			ev.emit('messages.upsert', { messages: [msg('K')], type: 'notify', requestId: 'REQ-K' })

			expect(received[0]!.messages[0]).toMatchObject({ message: null, messageStubType: 1 })
			ev.flush()
			expect(updates).toHaveLength(0)
		})

		it('keeps changes that reached the buffered placeholder, but not its content', () => {
			const ev = makeEventBuffer(makeTestLogger())
			const received: BaileysEventMap['messages.upsert'][] = []
			const updates: BaileysEventMap['messages.update'] = []
			const reactions: BaileysEventMap['messages.reaction'] = []
			ev.on('messages.upsert', data => received.push(data))
			ev.on('messages.update', data => updates.push(...data))
			ev.on('messages.reaction', data => reactions.push(...data))
			const key = msg('K').key
			const placeholder = { key, messageStubType: 2, messageStubParameters: ['placeholder'] }
			const reaction = { key, text: '👍', senderTimestampMs: 1700000000000 }

			ev.buffer()
			ev.emit('messages.upsert', { messages: [placeholder], type: 'notify' })
			ev.emit('messages.update', [{ key, update: { starred: true } }])
			ev.emit('messages.reaction', [{ key, reaction }])
			ev.emit('messages.upsert', { messages: [msg('K')], type: 'notify', requestId: 'REQ-K' })
			ev.flush()

			expect(received).toHaveLength(1)
			const recovered = received[0]!.messages[0]!
			expect(recovered).toMatchObject({ message: { conversation: 'K' }, starred: true })
			expect(recovered.messageStubType).toBeUndefined()
			expect(recovered.reactions).toEqual([reaction])
			expect(updates).toHaveLength(0)
			expect(reactions).toHaveLength(0)
		})

		it('keeps a revoke that reached the buffered placeholder', () => {
			const ev = makeEventBuffer(makeTestLogger())
			const received: BaileysEventMap['messages.upsert'][] = []
			ev.on('messages.upsert', data => received.push(data))
			const key = msg('K').key

			ev.buffer()
			ev.emit('messages.upsert', { messages: [{ key, messageStubType: 2 }], type: 'notify' })
			ev.emit('messages.update', [{ key, update: { message: null, messageStubType: 1 } }])
			ev.emit('messages.upsert', { messages: [msg('K')], type: 'notify', requestId: 'REQ-K' })
			ev.flush()

			expect(received).toHaveLength(1)
			expect(received[0]!.messages[0]).toMatchObject({ message: null, messageStubType: 1 })
		})

		it('keeps an update that arrived after the placeholder left the buffer over one it absorbed', () => {
			const ev = makeEventBuffer(makeTestLogger())
			const received: BaileysEventMap['messages.upsert'][] = []
			ev.on('messages.upsert', data => received.push(data))
			const key = msg('K').key

			ev.buffer()
			ev.emit('messages.upsert', { messages: [{ key, messageStubType: 2 }], type: 'append' })
			ev.emit('messages.update', [{ key, update: { starred: true } }])
			// a different upsert type releases the placeholder, so the next update waits on its own
			ev.emit('messages.upsert', { messages: [msg('X')], type: 'notify' })
			ev.emit('messages.update', [{ key, update: { starred: false } }])
			ev.emit('messages.upsert', { messages: [msg('K')], type: 'notify', requestId: 'REQ-K' })
			ev.flush()

			const recovered = received.find(r => r.requestId === 'REQ-K')!.messages[0]!
			expect(recovered.starred).toBe(false)
		})

		it('undoes the unread count of a recovered message that replaced a buffered one when it is read', () => {
			const ev = makeEventBuffer(makeTestLogger())
			const chatUpdates: BaileysEventMap['chats.update'] = []
			ev.on('chats.update', updates => chatUpdates.push(...updates))
			const key = msg('K').key

			ev.buffer()
			ev.emit('messages.upsert', {
				messages: [{ key, messageStubType: 2, messageTimestamp: 1700000000 }],
				type: 'notify'
			})
			ev.emit('messages.upsert', { messages: [msg('B', 1700000001)], type: 'notify' })
			// K and B both count as unread
			ev.emit('chats.update', [{ id: chatId, unreadCount: 2 }])
			ev.emit('messages.upsert', { messages: [msg('K')], type: 'notify', requestId: 'REQ-K' })
			// a repeated read of K undoes its increment only once
			ev.emit('messages.update', [{ key, update: { status: WAMessageStatus.READ } }])
			ev.emit('messages.update', [{ key, update: { status: WAMessageStatus.READ } }])
			ev.flush()

			expect(chatUpdates.filter(c => c.id === chatId).map(c => c.unreadCount)).toEqual([1])
		})

		it('does not let a read of a recovered message undo another message unread count', () => {
			const ev = makeEventBuffer(makeTestLogger())
			const chatUpdates: BaileysEventMap['chats.update'] = []
			ev.on('chats.update', updates => chatUpdates.push(...updates))
			const recovered = msg('RECOVERED')

			ev.buffer()
			ev.emit('messages.upsert', { messages: [recovered], type: 'notify', requestId: 'REQ-R' })
			ev.emit('messages.upsert', { messages: [msg('INCOMING', 1700000001)], type: 'notify' })
			ev.emit('chats.update', [{ id: chatId, unreadCount: 1 }])
			ev.emit('messages.update', [{ key: recovered.key, update: { status: WAMessageStatus.READ } }])
			ev.flush()

			expect(chatUpdates.filter(c => c.id === chatId).map(c => c.unreadCount)).toContain(1)
		})
	})
})
