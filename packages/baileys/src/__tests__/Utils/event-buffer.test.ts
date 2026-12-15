import Long from 'long'
import type { BaileysEventMap, ChatUpdate } from '../../Types'
import { makeEventBuffer } from '../../Utils/event-buffer'
import { toNumber } from '../../Utils/generics'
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

	describe('initial-sync chat updates waiting for history', () => {
		const CHAT = '123@s.whatsapp.net'
		// same shape as the initial-sync condition in chat-utils: wait until history has the chat
		const waitForChat = (update: ChatUpdate): ChatUpdate => ({
			...update,
			conditional: data => (data.historySets.chats[update.id!] || data.chatUpserts[update.id!] ? true : undefined)
		})
		const historyChat = (chat: Record<string, unknown>) => ({
			chats: [{ id: CHAT, ...chat }],
			contacts: [],
			messages: [],
			syncType: 3
		})
		const collect = () => {
			const ev = makeEventBuffer(makeTestLogger())
			const history: BaileysEventMap['messaging-history.set'][] = []
			const updates: BaileysEventMap['chats.update'][] = []
			ev.on('messaging-history.set', data => history.push(data))
			ev.on('chats.update', data => updates.push(data))
			return { ev, history, updates }
		}

		it('keeps every queued update for a chat, not just the last one', async () => {
			const { ev, history } = collect()
			ev.buffer()
			ev.emit('chats.update', [waitForChat({ id: CHAT, pinned: 1700000000 })])
			ev.emit('chats.update', [waitForChat({ id: CHAT, archived: true })])
			ev.emit('chats.update', [waitForChat({ id: CHAT, muteEndTime: 1800000000 })])
			ev.emit('messaging-history.set', historyChat({}))
			ev.flush()
			await new Promise(resolve => setTimeout(resolve, 10))

			expect(history[0]!.chats[0]).toMatchObject({
				id: CHAT,
				pinned: 1700000000,
				archived: true,
				muteEndTime: 1800000000
			})
		})

		it('applies queued updates in the order they arrived', async () => {
			const { ev, history } = collect()
			ev.buffer()
			ev.emit('chats.update', [waitForChat({ id: CHAT, pinned: 1700000000 })])
			ev.emit('chats.update', [waitForChat({ id: CHAT, pinned: null })])
			ev.emit('messaging-history.set', historyChat({}))
			ev.flush()
			await new Promise(resolve => setTimeout(resolve, 10))

			expect(history[0]!.chats[0]!.pinned).toBeNull()
		})

		it('does not let history sync override the app state pin', async () => {
			const { ev, history } = collect()
			ev.buffer()
			ev.emit('chats.update', [waitForChat({ id: CHAT, pinned: 1700000000 })])
			ev.emit('messaging-history.set', historyChat({ pinned: 0, archived: false }))
			ev.flush()
			await new Promise(resolve => setTimeout(resolve, 10))

			expect(history[0]!.chats[0]).toMatchObject({ pinned: 1700000000, archived: false })
		})

		it('keeps queued updates across a flush until the chat arrives', async () => {
			const { ev, history, updates } = collect()
			ev.buffer()
			ev.emit('chats.update', [waitForChat({ id: CHAT, pinned: 1700000000 })])
			ev.emit('chats.update', [waitForChat({ id: CHAT, archived: true })])
			ev.flush()

			ev.buffer()
			ev.emit('messaging-history.set', historyChat({ pinned: 0 }))
			ev.flush()
			await new Promise(resolve => setTimeout(resolve, 10))

			expect(updates).toHaveLength(0)
			expect(history[0]!.chats[0]).toMatchObject({ pinned: 1700000000, archived: true })
		})

		it('applies a live update after the queued initial-sync ones', async () => {
			const { ev, history } = collect()
			ev.buffer()
			ev.emit('chats.update', [waitForChat({ id: CHAT, archived: true })])
			ev.emit('chats.update', [{ id: CHAT, archived: false }])
			ev.emit('messaging-history.set', historyChat({}))
			ev.flush()
			await new Promise(resolve => setTimeout(resolve, 10))

			expect(history[0]!.chats[0]!.archived).toBe(false)
		})

		it('does not let a queued pin undo a newer unpin flushed before the chat arrived', async () => {
			const { ev, history, updates } = collect()
			ev.buffer()
			ev.emit('chats.update', [waitForChat({ id: CHAT, pinned: 1700000000, archived: true })])
			ev.emit('chats.update', [{ id: CHAT, pinned: null }])
			ev.flush()

			ev.buffer()
			ev.emit('messaging-history.set', historyChat({}))
			ev.flush()
			await new Promise(resolve => setTimeout(resolve, 10))

			expect(updates.flat().filter(u => u.id === CHAT)).toEqual([{ id: CHAT, pinned: null }])
			expect(history[0]!.chats[0]!.pinned).toBeNull()
			expect(history[0]!.chats[0]!.archived).toBe(true)
		})

		it('does not let history undo a newer pin flushed before the chat arrived', async () => {
			const { ev, history } = collect()
			ev.buffer()
			ev.emit('chats.update', [waitForChat({ id: CHAT, archived: true })])
			ev.emit('chats.update', [{ id: CHAT, pinned: 1700000001 }])
			ev.flush()

			ev.buffer()
			ev.emit('messaging-history.set', historyChat({ pinned: 0 }))
			ev.flush()
			await new Promise(resolve => setTimeout(resolve, 10))

			expect(history[0]!.chats[0]).toMatchObject({ pinned: 1700000001, archived: true })
		})

		it('compares Long timestamps when keeping the newer last message', async () => {
			const { ev, history } = collect()
			const older = { key: { remoteJid: CHAT, id: 'OLD', fromMe: false }, messageTimestamp: 10 }
			ev.buffer()
			ev.emit('chats.update', [{ id: CHAT, messages: [{ message: older }], conversationTimestamp: 10 }])
			ev.emit('messaging-history.set', historyChat({ conversationTimestamp: Long.fromNumber(20, true) }))
			ev.flush()
			await new Promise(resolve => setTimeout(resolve, 10))

			expect(toNumber(history[0]!.chats[0]!.conversationTimestamp)).toBe(20)
			expect(history[0]!.chats[0]!.messages).toBeUndefined()
		})

		it('keeps the newer last message history has for the chat', async () => {
			const { ev, history } = collect()
			const older = { key: { remoteJid: CHAT, id: 'OLD', fromMe: false }, messageTimestamp: 10 }
			ev.buffer()
			ev.emit('chats.update', [{ id: CHAT, messages: [{ message: older }], conversationTimestamp: 10, unreadCount: 1 }])
			ev.emit('messaging-history.set', historyChat({ conversationTimestamp: 20, unreadCount: 2 }))
			ev.flush()
			await new Promise(resolve => setTimeout(resolve, 10))

			expect(history[0]!.chats[0]).toMatchObject({ conversationTimestamp: 20, unreadCount: 3 })
			expect(history[0]!.chats[0]!.messages).toBeUndefined()
		})

		it('drops queued updates for a deleted chat', async () => {
			const { ev, history } = collect()
			ev.buffer()
			ev.emit('chats.update', [waitForChat({ id: CHAT, pinned: 1700000000 })])
			ev.emit('chats.delete', [CHAT])
			ev.flush()

			ev.buffer()
			ev.emit('messaging-history.set', historyChat({}))
			ev.flush()
			await new Promise(resolve => setTimeout(resolve, 10))

			expect(history[0]!.chats[0]!.pinned).toBeUndefined()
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
})
