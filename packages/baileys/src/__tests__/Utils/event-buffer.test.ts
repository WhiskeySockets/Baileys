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
		it('separates a placeholder resend upsert from the enclosing PDO protocol message and preserves requestId', () => {
			const ev = makeEventBuffer(makeTestLogger())
			const received: BaileysEventMap['messages.upsert'][] = []
			ev.on('messages.upsert', data => received.push(data))

			const pdoMsg = {
				key: { remoteJid: '15550000000@s.whatsapp.net', fromMe: true, id: 'PDO-WRAPPER' },
				message: { protocolMessage: { type: 17 } }
			}
			const recoveredMsg = {
				key: { remoteJid: '1073892823124@lid', fromMe: false, id: 'AD-FIRST-MSG' },
				message: { conversation: 'Hi from ad' }
			}

			ev.buffer()
			ev.emit('messages.upsert', { messages: [pdoMsg], type: 'notify' })
			ev.emit('messages.upsert', { messages: [recoveredMsg], type: 'notify', requestId: 'PDO-REQ-1' })
			ev.flush()

			expect(received).toHaveLength(2)
			expect(received[0]).toEqual({ messages: [pdoMsg], type: 'notify' })
			expect(received[1]).toEqual({ messages: [recoveredMsg], type: 'notify', requestId: 'PDO-REQ-1' })
		})

		it('keeps requestId batches apart when a listener emits an upsert during the flush', () => {
			const ev = makeEventBuffer(makeTestLogger())
			const received: BaileysEventMap['messages.upsert'][] = []
			const msg = (id: string) => ({
				key: { remoteJid: '1073892823124@lid', fromMe: false, id },
				message: { conversation: id }
			})
			const fromListener = msg('FROM-LISTENER')
			ev.on('messages.upsert', data => {
				received.push(data)
				if (data.messages[0]!.key.id === 'FIRST') {
					ev.emit('messages.upsert', { messages: [fromListener], type: 'notify', requestId: 'REQ-LISTENER' })
				}
			})

			ev.buffer()
			ev.emit('messages.upsert', { messages: [msg('FIRST')], type: 'notify' })
			ev.emit('messages.upsert', { messages: [msg('RECOVERED')], type: 'notify', requestId: 'REQ-1' })
			ev.flush()

			expect(received.map(r => [r.messages.map(m => m.key.id), r.requestId])).toEqual([
				[['FIRST'], undefined],
				[['FROM-LISTENER'], 'REQ-LISTENER'],
				[['RECOVERED'], 'REQ-1']
			])
		})

		it('undoes the unread count of an early released upsert when it is read before the flush', () => {
			const ev = makeEventBuffer(makeTestLogger())
			const chatUpdates: BaileysEventMap['chats.update'] = []
			ev.on('chats.update', updates => chatUpdates.push(...updates))

			const chatId = '1073892823124@lid'
			const incoming = {
				key: { remoteJid: chatId, fromMe: false, id: 'INCOMING' },
				message: { conversation: 'hello' },
				messageTimestamp: 1700000000
			}
			const recovered = {
				key: { remoteJid: chatId, fromMe: false, id: 'RECOVERED' },
				message: { conversation: 'from the phone' },
				messageTimestamp: 1700000001
			}

			ev.buffer()
			ev.emit('chats.update', [{ id: chatId, unreadCount: 1 }])
			ev.emit('messages.upsert', { messages: [incoming], type: 'notify' })
			ev.emit('messages.upsert', { messages: [recovered], type: 'notify', requestId: 'REQ-READ' })
			ev.emit('messages.update', [{ key: incoming.key, update: { status: WAMessageStatus.READ } }])
			ev.flush()

			const unread = chatUpdates.filter(c => c.id === chatId).map(c => c.unreadCount)
			expect(unread).not.toContain(1)
		})

		it('does not let a read of a released recovered message undo another message unread count', () => {
			const ev = makeEventBuffer(makeTestLogger())
			const chatUpdates: BaileysEventMap['chats.update'] = []
			ev.on('chats.update', updates => chatUpdates.push(...updates))

			const chatId = '1073892823124@lid'
			const recovered = {
				key: { remoteJid: chatId, fromMe: false, id: 'RECOVERED' },
				message: { conversation: 'from the phone' },
				messageTimestamp: 1700000000
			}
			const incoming = {
				key: { remoteJid: chatId, fromMe: false, id: 'INCOMING' },
				message: { conversation: 'hello' },
				messageTimestamp: 1700000001
			}

			ev.buffer()
			ev.emit('messages.upsert', { messages: [recovered], type: 'notify', requestId: 'REQ-R' })
			ev.emit('messages.upsert', { messages: [incoming], type: 'notify' })
			ev.emit('chats.update', [{ id: chatId, unreadCount: 1 }])
			ev.emit('messages.update', [{ key: recovered.key, update: { status: WAMessageStatus.READ } }])
			ev.flush()

			const unread = chatUpdates.filter(c => c.id === chatId).map(c => c.unreadCount)
			expect(unread).toContain(1)
		})

		it('flushes a buffered requestId upsert before a subsequent regular upsert', () => {
			const ev = makeEventBuffer(makeTestLogger())
			const received: BaileysEventMap['messages.upsert'][] = []
			ev.on('messages.upsert', data => received.push(data))

			const recoveredMsg = {
				key: { remoteJid: '1073892823124@lid', fromMe: false, id: 'AD-FIRST-MSG' },
				message: { conversation: 'Hi from ad' }
			}
			const regularMsg = {
				key: { remoteJid: '1073892823124@lid', fromMe: false, id: 'NEXT-MSG' },
				message: { conversation: 'Follow up' }
			}

			ev.buffer()
			ev.emit('messages.upsert', { messages: [recoveredMsg], type: 'notify', requestId: 'PDO-REQ-2' })
			ev.emit('messages.upsert', { messages: [regularMsg], type: 'notify' })
			ev.flush()

			expect(received).toHaveLength(2)
			expect(received[0]).toEqual({ messages: [recoveredMsg], type: 'notify', requestId: 'PDO-REQ-2' })
			expect(received[1]).toEqual({ messages: [regularMsg], type: 'notify' })
		})
	})
})
