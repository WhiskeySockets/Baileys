import type { BaileysEventMap, Contact } from '../../Types'
import { processSyncAction } from '../../Utils/chat-utils'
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

	describe('initial sync pinAction absorption into messaging-history.set', () => {
		const me: Contact = { id: '15550000000@s.whatsapp.net', name: 'Me' }
		const initialSyncOpts = { accountSettings: { unarchiveChats: true } }

		it('keeps pinned when another conditional update arrives for the same chat before history sync', () => {
			const logger = makeTestLogger()
			const ev = makeEventBuffer(logger)
			const received: BaileysEventMap['messaging-history.set'][] = []
			ev.on('messaging-history.set', data => received.push(data))

			const chatId = '15551112222@s.whatsapp.net'
			ev.buffer()

			processSyncAction(
				{
					syncAction: { value: { pinAction: { pinned: true }, timestamp: 1700000100 } },
					index: ['pin_v1', chatId]
				},
				ev,
				me,
				initialSyncOpts,
				logger
			)

			// A later conditional update (with a stale messageRange) for the same chat
			processSyncAction(
				{
					syncAction: {
						value: {
							archiveChatAction: { archived: true, messageRange: { lastMessageTimestamp: 100 } },
							timestamp: 1700000200
						}
					},
					index: ['archive', chatId]
				},
				ev,
				me,
				initialSyncOpts,
				logger
			)

			ev.emit('messaging-history.set', {
				chats: [{ id: chatId, lastMessageRecvTimestamp: 200 }],
				contacts: [],
				messages: [],
				syncType: 0
			})
			ev.flush()

			expect(received).toHaveLength(1)
			expect(received[0]!.chats).toHaveLength(1)
			expect(received[0]!.chats[0]!.pinned).toBe(1700000100)
			expect(received[0]!.chats[0]!.archived).toBeUndefined()
		})

		const pinAt = (jid: string, pinned: boolean, timestamp: number) => ({
			syncAction: { value: { pinAction: { pinned }, timestamp } },
			index: ['pin_v1', jid]
		})

		it('applies queued updates for PN and LID aliases in the order they arrived', () => {
			const logger = makeTestLogger()
			const ev = makeEventBuffer(logger)
			const received: BaileysEventMap['messaging-history.set'][] = []
			ev.on('messaging-history.set', data => received.push(data))

			const pn = '15551112222@s.whatsapp.net'
			const lid = '123456789012345@lid'
			ev.buffer()

			processSyncAction(pinAt(pn, true, 1700000100), ev, me, initialSyncOpts, logger)
			processSyncAction(pinAt(lid, false, 1700000200), ev, me, initialSyncOpts, logger)

			ev.emit('messaging-history.set', {
				chats: [{ id: lid, pnJid: pn }],
				contacts: [],
				messages: [],
				syncType: 0
			})
			ev.flush()

			expect(received).toHaveLength(1)
			expect(received[0]!.chats[0]!.id).toBe(lid)
			expect(received[0]!.chats[0]!.pinned).toBeNull()
		})

		it('keeps a newer plain update over an older queued update for the same chat', () => {
			const logger = makeTestLogger()
			const ev = makeEventBuffer(logger)
			const received: BaileysEventMap['messaging-history.set'][] = []
			const updates: BaileysEventMap['chats.update'][] = []
			ev.on('messaging-history.set', data => received.push(data))
			ev.on('chats.update', data => updates.push(data))

			const chatId = '15551112222@s.whatsapp.net'
			ev.buffer()

			// queued until the chat arrives in history sync
			processSyncAction(pinAt(chatId, true, 1700000100), ev, me, initialSyncOpts, logger)
			// a later plain update, e.g. from our own app state patch
			processSyncAction(pinAt(chatId, false, 1700000200), ev, me, undefined, logger)
			ev.flush()

			ev.buffer()
			ev.emit('messaging-history.set', {
				chats: [{ id: chatId, muteEndTime: 1800000000 }],
				contacts: [],
				messages: [],
				syncType: 0
			})
			ev.flush()

			expect(updates.flat().find(u => u.id === chatId)?.pinned).toBeNull()
			expect(received).toHaveLength(1)
			expect(received[0]!.chats[0]!.pinned).toBeNull()
			expect(received[0]!.chats[0]!.muteEndTime).toBe(1800000000)
		})

		it('keeps a newer flushed plain update over an older queued update under another alias', () => {
			const logger = makeTestLogger()
			const ev = makeEventBuffer(logger)
			const received: BaileysEventMap['messaging-history.set'][] = []
			ev.on('messaging-history.set', data => received.push(data))

			const pn = '15551112222@s.whatsapp.net'
			const lid = '123456789012345@lid'
			ev.buffer()

			// queued under the PN until the chat arrives
			processSyncAction(pinAt(pn, true, 1700000100), ev, me, initialSyncOpts, logger)
			// a newer plain unpin under the LID, flushed before the chat arrives
			processSyncAction(pinAt(lid, false, 1700000200), ev, me, undefined, logger)
			ev.flush()

			ev.buffer()
			ev.emit('messaging-history.set', {
				chats: [{ id: lid, pnJid: pn }],
				contacts: [],
				messages: [],
				syncType: 0
			})
			ev.flush()

			expect(received).toHaveLength(1)
			expect(received[0]!.chats[0]!.pinned).toBeNull()
		})

		const markReadAt = (jid: string, read: boolean, timestamp: number) => ({
			syncAction: { value: { markChatAsReadAction: { read }, timestamp } },
			index: ['markChatAsRead', jid]
		})

		it('applies a live mark-read after a queued initial mark-unread', () => {
			const logger = makeTestLogger()
			const ev = makeEventBuffer(logger)
			const received: BaileysEventMap['messaging-history.set'][] = []
			ev.on('messaging-history.set', data => received.push(data))

			const chatId = '15551112222@s.whatsapp.net'
			ev.buffer()

			processSyncAction(markReadAt(chatId, false, 1700000100), ev, me, initialSyncOpts, logger)
			processSyncAction(markReadAt(chatId, true, 1700000200), ev, me, undefined, logger)
			ev.emit('messaging-history.set', {
				chats: [{ id: chatId }],
				contacts: [],
				messages: [],
				syncType: 0
			})
			ev.flush()

			expect(received).toHaveLength(1)
			expect(received[0]!.chats[0]!.unreadCount).toBe(0)
		})

		it('applies a live mark-unread after a queued initial mark-read', () => {
			const logger = makeTestLogger()
			const ev = makeEventBuffer(logger)
			const received: BaileysEventMap['messaging-history.set'][] = []
			ev.on('messaging-history.set', data => received.push(data))

			const chatId = '15551112222@s.whatsapp.net'
			ev.buffer()

			processSyncAction(markReadAt(chatId, true, 1700000100), ev, me, initialSyncOpts, logger)
			processSyncAction(markReadAt(chatId, false, 1700000200), ev, me, undefined, logger)
			ev.emit('messaging-history.set', {
				chats: [{ id: chatId }],
				contacts: [],
				messages: [],
				syncType: 0
			})
			ev.flush()

			expect(received).toHaveLength(1)
			expect(received[0]!.chats[0]!.unreadCount).toBe(-1)
		})

		it('applies a flushed live mark-unread after a queued initial mark-read', () => {
			const logger = makeTestLogger()
			const ev = makeEventBuffer(logger)
			const received: BaileysEventMap['messaging-history.set'][] = []
			ev.on('messaging-history.set', data => received.push(data))

			const pn = '15551112222@s.whatsapp.net'
			const lid = '123456789012345@lid'
			ev.buffer()

			processSyncAction(markReadAt(pn, true, 1700000100), ev, me, initialSyncOpts, logger)
			processSyncAction(markReadAt(lid, false, 1700000200), ev, me, undefined, logger)
			ev.flush()

			ev.buffer()
			ev.emit('messaging-history.set', {
				chats: [{ id: lid, pnJid: pn }],
				contacts: [],
				messages: [],
				syncType: 0
			})
			ev.flush()

			expect(received).toHaveLength(1)
			expect(received[0]!.chats[0]!.unreadCount).toBe(-1)
		})

		it('keeps a newer plain update over an older queued update under another alias', () => {
			const logger = makeTestLogger()
			const ev = makeEventBuffer(logger)
			const received: BaileysEventMap['messaging-history.set'][] = []
			ev.on('messaging-history.set', data => received.push(data))

			const pn = '15551112222@s.whatsapp.net'
			const lid = '123456789012345@lid'
			ev.buffer()

			processSyncAction(pinAt(pn, true, 1700000100), ev, me, initialSyncOpts, logger)
			processSyncAction(pinAt(lid, false, 1700000200), ev, me, undefined, logger)
			ev.emit('messaging-history.set', {
				chats: [{ id: lid, pnJid: pn }],
				contacts: [],
				messages: [],
				syncType: 0
			})
			ev.flush()

			expect(received).toHaveLength(1)
			expect(received[0]!.chats[0]!.pinned).toBeNull()
		})

		it('keeps the newer of two plain updates under different aliases', () => {
			const logger = makeTestLogger()
			const ev = makeEventBuffer(logger)
			const received: BaileysEventMap['messaging-history.set'][] = []
			ev.on('messaging-history.set', data => received.push(data))

			const pn = '15551112222@s.whatsapp.net'
			const lid = '123456789012345@lid'
			ev.buffer()

			processSyncAction(pinAt(pn, true, 1700000100), ev, me, undefined, logger)
			processSyncAction(pinAt(lid, false, 1700000200), ev, me, undefined, logger)
			ev.emit('messaging-history.set', {
				chats: [{ id: lid, pnJid: pn }],
				contacts: [],
				messages: [],
				syncType: 0
			})
			ev.flush()

			expect(received).toHaveLength(1)
			expect(received[0]!.chats[0]!.pinned).toBeNull()
		})

		it('does not let history pinned: 0 overwrite a buffered pinAction update', () => {
			const logger = makeTestLogger()
			const ev = makeEventBuffer(logger)
			const received: BaileysEventMap['messaging-history.set'][] = []
			ev.on('messaging-history.set', data => received.push(data))

			const chatId = '15551112222@s.whatsapp.net'
			ev.buffer()

			processSyncAction(
				{
					syncAction: { value: { pinAction: { pinned: true }, timestamp: 1700000300 } },
					index: ['pin_v1', chatId]
				},
				ev,
				me,
				initialSyncOpts,
				logger
			)

			ev.emit('messaging-history.set', {
				chats: [{ id: chatId, pinned: 0 }],
				contacts: [],
				messages: [],
				syncType: 0
			})
			ev.flush()

			expect(received).toHaveLength(1)
			expect(received[0]!.chats[0]!.pinned).toBe(1700000300)
		})

		it.each([
			{
				label: 'history uses LID (with pnJid) and pinAction uses PN, pin first',
				chat: { id: '123456789012345@lid', pnJid: '15551112222@s.whatsapp.net' },
				pinJid: '15551112222@s.whatsapp.net',
				pinFirst: true
			},
			{
				label: 'history uses LID (with pnJid) and pinAction uses PN, history first',
				chat: { id: '123456789012345@lid', pnJid: '15551112222@s.whatsapp.net' },
				pinJid: '15551112222@s.whatsapp.net',
				pinFirst: false
			},
			{
				label: 'history uses PN (with accountLid) and pinAction uses LID, pin first',
				chat: { id: '15551112222@s.whatsapp.net', accountLid: '123456789012345@lid' },
				pinJid: '123456789012345@lid',
				pinFirst: true
			},
			{
				label: 'history uses PN (with lidJid) and pinAction uses LID, history first',
				chat: { id: '15551112222@s.whatsapp.net', lidJid: '123456789012345@lid' },
				pinJid: '123456789012345@lid',
				pinFirst: false
			}
		])('absorbs pinAction across PN/LID mismatch: $label', ({ chat, pinJid, pinFirst }) => {
			const logger = makeTestLogger()
			const ev = makeEventBuffer(logger)
			const received: BaileysEventMap['messaging-history.set'][] = []
			ev.on('messaging-history.set', data => received.push(data))

			ev.buffer()
			const emitPin = () =>
				processSyncAction(
					{
						syncAction: { value: { pinAction: { pinned: true }, timestamp: 1700000400 } },
						index: ['pin_v1', pinJid]
					},
					ev,
					me,
					initialSyncOpts,
					logger
				)
			const emitHistory = () =>
				ev.emit('messaging-history.set', {
					chats: [{ ...chat }],
					contacts: [],
					messages: [],
					syncType: 0
				})

			if (pinFirst) {
				emitPin()
				emitHistory()
			} else {
				emitHistory()
				emitPin()
			}

			ev.flush()

			expect(received).toHaveLength(1)
			expect(received[0]!.chats).toHaveLength(1)
			expect(received[0]!.chats[0]!.id).toBe(chat.id)
			expect(received[0]!.chats[0]!.pinned).toBe(1700000400)
		})

		it('retains multiple deferred conditional updates across flushes until a later history chunk arrives', () => {
			const logger = makeTestLogger()
			const ev = makeEventBuffer(logger)
			const received: BaileysEventMap['messaging-history.set'][] = []
			ev.on('messaging-history.set', data => received.push(data))

			const chatId = '15551112222@s.whatsapp.net'
			ev.buffer()
			processSyncAction(
				{
					syncAction: { value: { pinAction: { pinned: true }, timestamp: 1700000500 } },
					index: ['pin_v1', chatId]
				},
				ev,
				me,
				initialSyncOpts,
				logger
			)
			processSyncAction(
				{
					syncAction: { value: { muteAction: { muted: true, muteEndTimestamp: 1800000000 }, timestamp: 1700000501 } },
					index: ['mute', chatId]
				},
				ev,
				me,
				initialSyncOpts,
				logger
			)
			ev.flush()

			// Later RECENT history chunk arrives in its own buffer window
			ev.buffer()
			ev.emit('messaging-history.set', {
				chats: [{ id: chatId }],
				contacts: [],
				messages: [],
				syncType: 3
			})
			ev.flush()

			expect(received).toHaveLength(1)
			expect(received[0]!.chats[0]!.pinned).toBe(1700000500)
			expect(received[0]!.chats[0]!.muteEndTime).toBe(1800000000)
		})
	})
})
