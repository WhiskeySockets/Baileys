import Long from 'long'
import { proto } from 'protococktail'
import {
	type BaileysEventMap,
	type BufferedEventData,
	type ChatUpdate,
	type MessageUpsertType,
	type WAMessage,
	WAMessageStatus
} from '../../Types'
import { sha256 } from '../../Utils/crypto'
import { NO_MESSAGE_FOUND_ERROR_TEXT } from '../../Utils/decode-wa-message'
import { makeEventBuffer } from '../../Utils/event-buffer'
import { toNumber } from '../../Utils/generics'
import type { ILogger } from '../../Utils/logger'
import { applyMessageEdit } from '../../Utils/message-edit'
import { getAggregateVotesInPollMessage, updateMessageWithPollAddOption } from '../../Utils/messages'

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

	describe('messages held back while more arrive', () => {
		const upsertOf = (id: string, type: MessageUpsertType): BaileysEventMap['messages.upsert'] => ({
			messages: [{ key: { remoteJid: '1@s.whatsapp.net', id, fromMe: false }, message: { conversation: id } }],
			type
		})

		/** How often adding one message looks at the messages that are held. */
		const countVisits = (held: number, type: MessageUpsertType) => {
			const ev = makeEventBuffer(makeTestLogger())
			ev.buffer()
			for (let i = 0; i < held; i++) ev.emit('messages.upsert', upsertOf(`HELD${i}`, type))

			let visits = 0
			const count = <T>(value: T, by = 1) => {
				visits += by
				return value
			}

			// the condition of a chat update gets the data of the buffer itself
			const watchHeldMessages = (data: BufferedEventData) => {
				expect(Object.keys(data.messageUpserts)).toHaveLength(held)
				data.messageUpserts = new Proxy(data.messageUpserts, {
					get: (target, key) => count(Reflect.get(target, key)),
					has: (target, key) => count(Reflect.has(target, key)),
					set: (target, key, value) => count(Reflect.set(target, key, value)),
					getOwnPropertyDescriptor: (target, key) => count(Reflect.getOwnPropertyDescriptor(target, key)),
					ownKeys: target => {
						const keys = Reflect.ownKeys(target)
						return count(keys, keys.length)
					}
				})
				return true
			}

			ev.emit('chats.update', [{ id: '1@s.whatsapp.net', conditional: watchHeldMessages }])
			ev.emit('messages.upsert', upsertOf('NEW', type))
			const counted = visits
			const received: BaileysEventMap['messages.upsert'][] = []
			ev.on('messages.upsert', data => received.push(data))
			ev.flush()
			expect(received).toHaveLength(1)
			expect(received[0]!.messages).toHaveLength(held + 1)
			ev.destroy()
			return counted
		}

		it.each(['notify', 'append'] as const)('does not look at all of them for each new %s message', type => {
			const visits = countVisits(1, type)
			expect(visits).toBeGreaterThan(0)
			expect(countVisits(1000, type)).toBe(visits)
		})

		it('sends each message once, with its own type and in order, when the type changes', () => {
			const ev = makeEventBuffer(makeTestLogger())
			const received: string[] = []
			ev.on('messages.upsert', ({ messages, type }) => received.push(`${type}:${messages.map(m => m.key.id)}`))

			ev.buffer()
			ev.emit('messages.upsert', upsertOf('A', 'append'))
			// nothing of the old type is left to send first
			ev.emit('messages.delete', { keys: upsertOf('A', 'append').messages.map(m => m.key) })
			ev.emit('messages.upsert', upsertOf('B', 'notify'))
			ev.emit('messages.upsert', upsertOf('C', 'notify'))
			expect(received).toEqual([])
			ev.emit('messages.upsert', upsertOf('D', 'append'))
			expect(received).toEqual(['notify:B,C'])
			ev.flush()
			expect(received).toEqual(['notify:B,C', 'append:D'])

			ev.buffer()
			ev.emit('messages.upsert', upsertOf('E', 'notify'))
			ev.emit('messages.upsert', upsertOf('F', 'append'))
			ev.emit('messages.upsert', upsertOf('G', 'notify'))
			ev.flush()
			expect(received.slice(2)).toEqual(['notify:E', 'append:F', 'notify:G'])
			ev.destroy()
		})
	})

	it('delivers chats and messages again when recent conversations are asked for', () => {
		const ev = makeEventBuffer(makeTestLogger())
		const received: BaileysEventMap['messaging-history.set'][] = []
		ev.on('messaging-history.set', data => received.push(data))
		const { RECENT, RECENT_CONVERSATIONS_ON_DEMAND } = proto.HistorySync.HistorySyncType
		const deliver = (syncType: proto.HistorySync.HistorySyncType, unreadCount: number) => {
			ev.buffer()
			ev.emit('messaging-history.set', {
				chats: [{ id: '1@lid', unreadCount }],
				contacts: [],
				messages: [{ key: { remoteJid: '1@lid', id: 'M1', fromMe: false } }],
				syncType
			})
			ev.flush()
			const { chats, messages } = received.at(-1)!
			return [chats.map(chat => chat.unreadCount), messages.length]
		}

		expect(deliver(RECENT, 1)).toEqual([[1], 1])
		expect(deliver(RECENT, 2)).toEqual([[], 0])
		expect(deliver(RECENT_CONVERSATIONS_ON_DEMAND, 3)).toEqual([[3], 1])

		const upserts: BaileysEventMap['messages.upsert'][] = []
		ev.on('messages.upsert', upsert => upserts.push(upsert))
		ev.buffer()
		ev.emit('messages.upsert', {
			messages: [{ key: { remoteJid: '1@lid', id: 'M1', fromMe: false } }],
			type: 'notify'
		})
		expect(deliver(RECENT_CONVERSATIONS_ON_DEMAND, 3)).toEqual([[3], 0])
		expect(upserts.map(({ messages }) => messages.length)).toEqual([1])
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

		describe('after their chat was deleted', () => {
			const collectChats = () => {
				const { ev, ...events } = collect()
				const deletes: string[][] = []
				ev.on('chats.delete', ids => deletes.push(ids))
				ev.buffer()
				ev.emit('chats.delete', [CHAT])
				return { ev, ...events, deletes }
			}

			it('do not cancel the deletion while they wait', () => {
				const { ev, history, updates, deletes } = collectChats()
				ev.emit('chats.update', [waitForChat({ id: CHAT, muteEndTime: 7 })])
				ev.flush()
				expect(deletes).toEqual([[CHAT]])
				expect(updates).toEqual([])

				ev.buffer()
				ev.emit('messaging-history.set', historyChat({}))
				ev.flush()
				expect(history[0]!.chats[0]!.muteEndTime).toBe(7)
				expect(deletes).toHaveLength(1)
			})

			it('do not cancel the deletion when they are outdated', () => {
				const { ev, updates, deletes } = collectChats()
				ev.emit('chats.update', [{ id: CHAT, archived: true, conditional: () => false }])
				ev.flush()
				expect(deletes).toEqual([[CHAT]])
				expect(updates).toEqual([])
			})

			it.each(['before', 'after'])('keep a chat that comes again %s them', when => {
				const { ev, history, deletes } = collectChats()
				if (when === 'before') ev.emit('messaging-history.set', historyChat({}))
				ev.emit('chats.update', [waitForChat({ id: CHAT, muteEndTime: 7 })])
				if (when === 'after') ev.emit('messaging-history.set', historyChat({}))
				ev.flush()
				expect(history[0]!.chats[0]!.muteEndTime).toBe(7)
				expect(deletes).toEqual([])
			})

			it('still give way to a live update', () => {
				const { ev, updates, deletes } = collectChats()
				ev.emit('chats.update', [{ id: CHAT, conversationTimestamp: 10 }])
				ev.flush()
				expect(updates).toEqual([[{ id: CHAT, conversationTimestamp: 10 }]])
				expect(deletes).toEqual([])
			})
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

		it('does not drop a later history contact that adds lid, phoneNumber, or username', () => {
			const logger = makeTestLogger()
			const ev = makeEventBuffer(logger)
			const receivedEvents: BaileysEventMap['messaging-history.set'][] = []
			ev.on('messaging-history.set', data => receivedEvents.push(data))

			ev.buffer()
			ev.emit('messaging-history.set', {
				chats: [],
				contacts: [{ id: '111@lid' }],
				messages: [],
				syncType: 0,
				progress: 50,
				isLatest: true
			})
			ev.flush()

			ev.buffer()
			ev.emit('messaging-history.set', {
				chats: [],
				contacts: [{ id: '111@lid', name: undefined, phoneNumber: '5511111@s.whatsapp.net', username: 'alice' }],
				messages: [],
				syncType: 3,
				progress: 100,
				isLatest: false
			})
			ev.flush()

			expect(receivedEvents).toHaveLength(2)
			expect(receivedEvents[1]!.contacts).toEqual([
				{ id: '111@lid', phoneNumber: '5511111@s.whatsapp.net', username: 'alice' }
			])
			// a missing name must not overwrite the one already stored
			expect(receivedEvents[1]!.contacts[0]).not.toHaveProperty('name')
		})

		it('collects lidPnMappings from every buffered messaging-history.set event', () => {
			const ev = makeEventBuffer(makeTestLogger())
			const receivedEvents: BaileysEventMap['messaging-history.set'][] = []
			ev.on('messaging-history.set', event => receivedEvents.push(event))
			const first = { lid: '111@lid', pn: '5511111@s.whatsapp.net' }
			const second = { lid: '222@lid', pn: '5511222@s.whatsapp.net' }
			const chunk = { chats: [], contacts: [], messages: [], syncType: 3, isLatest: true }

			ev.buffer()
			ev.emit('messaging-history.set', { ...chunk, lidPnMappings: [first] })
			ev.emit('messaging-history.set', { ...chunk, lidPnMappings: [second, first] })
			ev.flush()

			expect(receivedEvents).toHaveLength(1)
			// the last pair wins, so a repeated one keeps its latest position
			expect(receivedEvents[0]!.lidPnMappings).toEqual([second, first])
		})

		const { INITIAL_BOOTSTRAP, RECENT, ON_DEMAND } = proto.HistorySync.HistorySyncType
		const answer = { syncType: ON_DEMAND, isLatest: undefined, peerDataRequestSessionId: 'request' }
		const imported = {}
		it.each<[string, Partial<BaileysEventMap['messaging-history.set']>[], (boolean | undefined)[]]>([
			['an on-demand answer', [answer], [undefined]],
			['two chunks of an on-demand answer', [answer, answer], [undefined]],
			['an on-demand answer and imported history', [answer, imported], [undefined]],
			['imported history and an on-demand answer', [imported, answer], [undefined]],
			['imported history', [imported], [false]],
			['a chunk with false', [{ syncType: RECENT, isLatest: false }], [false]],
			[
				'chunks with false, then true',
				[
					{ syncType: INITIAL_BOOTSTRAP, isLatest: false },
					{ syncType: RECENT, isLatest: true }
				],
				[true]
			],
			[
				'a chunk with false and an on-demand answer',
				[{ syncType: RECENT, isLatest: false }, answer],
				[false, undefined]
			],
			[
				'an on-demand answer and a chunk with false',
				[answer, { syncType: RECENT, isLatest: false }],
				[undefined, false]
			],
			['a chunk with true and an on-demand answer', [{ syncType: RECENT, isLatest: true }, answer], [true, undefined]],
			['an on-demand answer and a chunk with true', [answer, { syncType: RECENT, isLatest: true }], [undefined, true]]
		])('gives the right isLatest for %s', (_, chunks, isLatest) => {
			const ev = makeEventBuffer(makeTestLogger())
			const receivedEvents: BaileysEventMap['messaging-history.set'][] = []
			ev.on('messaging-history.set', data => receivedEvents.push(data))

			ev.buffer()
			for (const chunk of chunks) {
				ev.emit('messaging-history.set', { chats: [], contacts: [], messages: [], ...chunk })
			}

			ev.flush()
			ev.destroy()

			expect(receivedEvents.map(event => event.isLatest)).toEqual(isLatest)
		})

		it('preserves isLatest as undefined for buffered ON_DEMAND empty history responses', () => {
			const ev = makeEventBuffer(makeTestLogger())
			const receivedEvents: BaileysEventMap['messaging-history.set'][] = []
			ev.on('messaging-history.set', data => receivedEvents.push(data))

			ev.buffer()
			ev.emit('messaging-history.set', {
				chats: [],
				contacts: [],
				messages: [],
				syncType: 6,
				isLatest: undefined,
				peerDataRequestSessionId: 'req-empty-on-demand'
			})
			ev.flush()

			expect(receivedEvents).toHaveLength(1)
			expect(receivedEvents[0]!.isLatest).toBeUndefined()
			expect(receivedEvents[0]!.syncType).toBe(6)
			expect(receivedEvents[0]!.peerDataRequestSessionId).toBe('req-empty-on-demand')
			ev.destroy()
		})

		it('flushes earlier non-ON_DEMAND history before buffering an ON_DEMAND response so isLatest and requestId do not mix', () => {
			const ev = makeEventBuffer(makeTestLogger())
			const receivedEvents: BaileysEventMap['messaging-history.set'][] = []
			ev.on('messaging-history.set', data => receivedEvents.push(data))

			ev.buffer()
			ev.emit('messaging-history.set', {
				chats: [],
				contacts: [],
				messages: [],
				syncType: 3,
				isLatest: false,
				peerDataRequestSessionId: null
			})
			ev.emit('messaging-history.set', {
				chats: [],
				contacts: [],
				messages: [],
				syncType: 6,
				isLatest: undefined,
				peerDataRequestSessionId: 'req-on-demand-2'
			})
			ev.flush()

			expect(receivedEvents).toHaveLength(2)
			expect(receivedEvents[0]!.isLatest).toBe(false)
			expect(receivedEvents[0]!.peerDataRequestSessionId).toBeNull()
			expect(receivedEvents[1]!.isLatest).toBeUndefined()
			expect(receivedEvents[1]!.peerDataRequestSessionId).toBe('req-on-demand-2')
			ev.destroy()
		})

		it.each([
			// the history cache leaves out a chat that was there before, as after a flush
			[2, 1],
			[0, 1],
			[undefined, 1]
		] as const)(
			'keeps the end marker of held history when an on-demand response supplies %s for the same chat',
			(marker, expected) => {
				const ev = makeEventBuffer(makeTestLogger())
				const chunks: BaileysEventMap['messaging-history.set'][] = []
				const id = 'a@s.whatsapp.net'
				ev.on('messaging-history.set', chunk => chunks.push(chunk))
				ev.buffer()
				ev.emit('messaging-history.set', {
					chats: [{ id, endOfHistoryTransferType: 1 }],
					contacts: [],
					messages: [],
					syncType: 3
				})
				ev.emit('messaging-history.set', {
					chats: [{ id, endOfHistoryTransferType: marker }],
					contacts: [],
					messages: [],
					syncType: 6,
					peerDataRequestSessionId: 'r'
				})
				ev.flush()
				ev.destroy()

				expect(chunks.flatMap(chunk => chunk.chats)).toEqual([{ id, endOfHistoryTransferType: expected }])
				expect(chunks[1]?.peerDataRequestSessionId).toBe('r')
			}
		)

		it('counts a live message once across history requests', () => {
			const ev = makeEventBuffer(makeTestLogger())
			const id = 'a@s.whatsapp.net'
			const counts: number[] = []
			ev.on('messaging-history.set', ({ chats }) => counts.push(...chats.map(chat => chat.unreadCount ?? 0)))
			ev.on('chats.update', changes => counts.push(...changes.map(chat => chat.unreadCount ?? 0)))
			ev.buffer()
			ev.emit('messaging-history.set', { chats: [{ id, unreadCount: 2 }], contacts: [], messages: [], syncType: 3 })
			ev.emit('messaging-history.set', {
				chats: [],
				contacts: [],
				messages: [],
				syncType: 6,
				peerDataRequestSessionId: 'r'
			})
			ev.emit('chats.update', [{ id, unreadCount: 1 }])
			ev.flush()
			ev.destroy()
			expect(counts).toEqual([2, 1])
		})

		it('preserves true when a buffered isLatest=false event is followed by isLatest=true', () => {
			const ev = makeEventBuffer(makeTestLogger())
			const receivedEvents: BaileysEventMap['messaging-history.set'][] = []
			ev.on('messaging-history.set', data => receivedEvents.push(data))

			ev.buffer()
			ev.emit('messaging-history.set', {
				chats: [],
				contacts: [],
				messages: [],
				syncType: 3,
				isLatest: false,
				peerDataRequestSessionId: null
			})
			ev.emit('messaging-history.set', {
				chats: [],
				contacts: [],
				messages: [],
				syncType: 3,
				isLatest: true,
				peerDataRequestSessionId: null
			})
			ev.flush()

			expect(receivedEvents).toHaveLength(1)
			expect(receivedEvents[0]!.isLatest).toBe(true)
			ev.destroy()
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

		it('keeps the scheduled time of a revealed scheduled message that replaces its buffered placeholder', () => {
			const ev = makeEventBuffer(makeTestLogger())
			const received: BaileysEventMap['messages.upsert'][] = []
			ev.on('messages.upsert', data => received.push(data))
			const placeholder = {
				key: msg('S').key,
				message: { conditionalRevealMessage: { revealKeyId: 'rk' } },
				messageTimestamp: 1700000000
			}

			ev.buffer()
			ev.emit('messages.upsert', { messages: [placeholder], type: 'notify' })
			ev.emit('messages.update', [{ key: placeholder.key, update: { status: WAMessageStatus.READ } }])
			ev.emit('messages.upsert', { messages: [msg('S', 1900000000)], type: 'notify' })
			ev.flush()

			expect(
				received.flatMap(r => r.messages.map(m => [m.message?.conversation, m.messageTimestamp, m.status]))
			).toEqual([['S', 1900000000, WAMessageStatus.READ]])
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

	describe.each(['ordinary', 'history'])('a failed copy of a held message (%s)', source => {
		const GROUP_ID = '120363000000000001@g.us'
		const { CIPHERTEXT, REVOKE } = proto.WebMessageInfo.StubType
		const key = { id: 'ONE', remoteJid: GROUP_ID, participant: '123456@lid', fromMe: false }
		const failed: WAMessage = { key, messageStubType: CIPHERTEXT, messageStubParameters: ['bad mac'] }
		const read = [{ key, update: { status: WAMessageStatus.READ } }]

		const start = (first: Partial<WAMessage> = {}) => {
			const ev = makeEventBuffer(makeTestLogger())
			const messages: WAMessage[] = []
			const updates: BaileysEventMap['messages.update'] = []
			const chats: ChatUpdate[] = []
			ev.on('messages.upsert', batch => messages.push(...batch.messages))
			ev.on('messaging-history.set', batch => messages.push(...batch.messages))
			ev.on('messages.update', batch => updates.push(...batch))
			ev.on('chats.update', batch => chats.push(...batch))
			ev.buffer()
			const give = (message: WAMessage, type: MessageUpsertType = 'append') =>
				ev.emit('messages.upsert', { messages: [{ ...message, key: { ...message.key } }], type })
			const held: WAMessage = { key: { ...key }, message: { conversation: 'first' }, messageTimestamp: 100, ...first }
			if (source === 'history') {
				ev.emit('messaging-history.set', { chats: [], contacts: [], messages: [held] })
			} else {
				give(held)
			}

			return {
				ev,
				give,
				messages,
				updates,
				chats,
				/** the message with the ID `ONE`, after everything went out */
				finish: () => {
					ev.flush()
					ev.destroy()
					const found = messages.filter(({ key }) => key.id === 'ONE')
					expect(found).toHaveLength(1)
					return found[0]!
				}
			}
		}

		it.each<[string, WAMessage]>([
			['without content', failed],
			['with only a sender key', { ...failed, message: { senderKeyDistributionMessage: { groupId: GROUP_ID } } }],
			[
				'with only a fast ratchet key',
				{ ...failed, message: { fastRatchetKeySenderKeyDistributionMessage: { groupId: GROUP_ID } } }
			],
			['with an alternate address', { ...failed, key: { ...key, participantAlt: '15550000001@s.whatsapp.net' } }]
		])('keeps the readable one from a copy %s', (_, copy) => {
			const { give, finish } = start()
			give(copy)
			const message = finish()
			expect(message.message).toEqual({ conversation: 'first' })
			expect(message.messageStubType).toBeUndefined()
		})

		it('keeps both when the copy is from another participant', () => {
			// IDs are chosen by the sender, so the same ID from another participant is another message:
			// it neither replaces the readable one nor is dropped as its failed copy
			const { ev, give, messages } = start()
			give({ ...failed, key: { ...key, participant: '987654@lid' } })
			ev.flush()
			ev.destroy()
			const found = messages.filter(({ key }) => key.id === 'ONE')
			expect(found).toHaveLength(2)
			expect(found.find(m => m.key.participant === '123456@lid')?.message).toEqual({ conversation: 'first' })
			expect(found.find(m => m.key.participant === '987654@lid')).toMatchObject({ messageStubType: CIPHERTEXT })
		})

		it('gives way to a view-once marker', () => {
			const { give, finish } = start()
			give({
				key: { ...key, isViewOnce: true },
				messageStubType: CIPHERTEXT,
				messageStubParameters: [NO_MESSAGE_FOUND_ERROR_TEXT, 'view_once']
			})
			expect(finish()).toMatchObject({ key: { isViewOnce: true }, messageStubType: CIPHERTEXT })
		})

		it('gives way to a placeholder of an unavailable message', () => {
			const { give, finish } = start()
			give({ ...failed, messageStubParameters: [NO_MESSAGE_FOUND_ERROR_TEXT] })
			expect(finish().messageStubParameters).toEqual([NO_MESSAGE_FOUND_ERROR_TEXT])
		})

		it('gives way to a copy that was partly read', () => {
			const { give, finish } = start()
			give({ ...failed, message: { conversation: 'opened group body' } })
			expect(finish().message).toEqual({ conversation: 'opened group body' })
		})

		it.each([
			'senderKeyDistributionMessage',
			'fastRatchetKeySenderKeyDistributionMessage',
			'groupRootKeyShare',
			'rootSecretDistributeMessage',
			'messageContextInfo',
			'statusLinkPreviewMetadata'
		])('is kept from a copy with only a %s', field => {
			const { give, finish } = start()
			give({ ...failed, message: { [field]: {} } })
			expect(finish().message).toEqual({ conversation: 'first' })
		})

		it.each(['messageHistoryBundle', 'messageHistoryNotice'])('gives way to a partly read copy with a %s', field => {
			const { give, finish } = start()
			give({ ...failed, message: { [field]: {} } })
			expect(finish()).toMatchObject({ message: { [field]: {} }, messageStubType: CIPHERTEXT })
		})

		it.each(['messageHistoryBundle', 'messageHistoryNotice'])('is kept when it holds a %s', field => {
			const { give, finish } = start({ message: { [field]: {} } })
			give(failed)
			expect(finish().message).toEqual({ [field]: {} })
		})

		it('gives way to a readable copy', () => {
			const { give, finish } = start()
			give(failed)
			give({ key, message: { conversation: 'second' } })
			expect(finish().message).toEqual({ conversation: 'second' })
		})

		it('lowers the unread count once when it is read again after the failed copy', () => {
			const { ev, give, chats, finish } = start()
			ev.emit('chats.update', [{ id: GROUP_ID, unreadCount: 1 }])
			ev.emit('messages.update', read)
			give({ key: { ...key, id: 'TWO' }, message: { conversation: 'second' } })
			ev.emit('chats.update', [{ id: GROUP_ID, unreadCount: 1 }])
			give(failed)
			ev.emit('messages.update', read)
			finish()
			expect(chats).toEqual([expect.objectContaining({ id: GROUP_ID, unreadCount: 1 })])
		})

		it('leaves the unread count of a newer message when it had been read before', () => {
			const { ev, give, chats, finish } = start({ status: WAMessageStatus.READ })
			give({ key: { ...key, id: 'TWO' }, message: { conversation: 'second' } })
			ev.emit('chats.update', [{ id: GROUP_ID, unreadCount: 1 }])
			give(failed)
			ev.emit('messages.update', read)
			finish()
			expect(chats[0]!.unreadCount).toBe(1)
		})

		it('lowers the unread count again for a readable copy', () => {
			const { ev, give, chats, finish } = start()
			ev.emit('chats.update', [{ id: GROUP_ID, unreadCount: 2 }])
			give(failed)
			give({ key, message: { conversation: 'second' } })
			ev.emit('messages.update', read)
			finish()
			expect(chats[0]!.unreadCount).toBe(1)
		})

		it('keeps a revocation, a status and later updates when the type changes', () => {
			const { ev, give, messages, updates, finish } = start()
			ev.emit('messages.update', read)
			ev.emit('messages.update', [{ key, update: { message: null, messageStubType: REVOKE } }])
			give(failed)
			ev.emit('messages.update', [{ key, update: { starred: true } }])
			give({ key: { ...key, id: 'TWO' }, message: { conversation: 'second' } }, 'notify')
			expect(messages).toHaveLength(source === 'history' ? 0 : 1)
			ev.emit('messages.update', [{ key, update: { status: WAMessageStatus.PLAYED } }])

			const message = finish()
			expect(message).toMatchObject({ message: null, messageStubType: REVOKE, starred: true })
			expect(message.status ?? null).toBe(source === 'history' ? WAMessageStatus.PLAYED : WAMessageStatus.READ)
			expect(updates).toEqual(
				source === 'history' ? [] : [{ key, update: expect.objectContaining({ status: WAMessageStatus.PLAYED }) }]
			)
		})

		it('keeps a revealed scheduled message, with its own time', () => {
			const { give, finish } = start({ message: { conditionalRevealMessage: {} } })
			give({ key, message: { conversation: 'revealed' }, messageTimestamp: 200 })
			give({ ...failed, messageTimestamp: 300 })
			expect(finish()).toMatchObject({ message: { conversation: 'revealed' }, messageTimestamp: 200 })
		})

		it('shows that a scheduled message could not be revealed', () => {
			const { give, finish } = start({ message: { conditionalRevealMessage: {} } })
			give({ ...failed, messageTimestamp: 200 })
			expect(finish()).toMatchObject({ messageStubType: CIPHERTEXT, messageTimestamp: 200 })
		})
	})

	it.each(['buffer', 'socket'])('counts a read of the same message object again in the next %s', next => {
		const key = { id: 'ONE', remoteJid: '12345@lid', fromMe: false }
		const message = { key, message: { conversation: 'one' } }
		const counts: (number | null | undefined)[] = []
		const open = () => {
			const ev = makeEventBuffer(makeTestLogger())
			ev.on('chats.update', ([chat]) => counts.push(chat!.unreadCount))
			return ev
		}

		let ev = open()
		for (const isSecond of [false, true]) {
			if (isSecond && next === 'socket') {
				ev.destroy()
				ev = open()
			}

			ev.buffer()
			ev.emit('messages.upsert', { messages: [message], type: 'append' })
			ev.emit('chats.update', [{ id: key.remoteJid, unreadCount: 2 }])
			ev.emit('messages.update', [{ key, update: { status: WAMessageStatus.READ } }])
			ev.flush()
		}

		ev.destroy()
		expect(counts).toEqual([1, 1])
	})

	describe('buffered contact updates', () => {
		const CONTACT = '6281200000001@s.whatsapp.net'

		it('keeps contacts.update fields when a contacts.upsert for the same contact follows', () => {
			const ev = makeEventBuffer(makeTestLogger())
			const upserts: BaileysEventMap['contacts.upsert'] = []
			const updates: BaileysEventMap['contacts.update'] = []
			ev.on('contacts.upsert', contacts => upserts.push(...contacts))
			ev.on('contacts.update', contacts => updates.push(...contacts))

			ev.buffer()
			ev.emit('contacts.update', [
				{ id: CONTACT, name: 'Saved Name', notify: 'Old Notify', imgUrl: 'https://example.invalid/a.jpg' }
			])
			ev.emit('contacts.upsert', [{ id: CONTACT, notify: 'Push Name' }])
			ev.flush()

			expect(updates).toEqual([])
			expect(upserts).toHaveLength(1)
			expect(upserts[0]).toMatchObject({
				id: CONTACT,
				name: 'Saved Name',
				notify: 'Push Name',
				imgUrl: 'https://example.invalid/a.jpg'
			})
		})

		it('does not let an older contacts.update overwrite a history contact absorbed by a later upsert', () => {
			const ev = makeEventBuffer(makeTestLogger())
			const history: BaileysEventMap['messaging-history.set'][] = []
			const updates: BaileysEventMap['contacts.update'] = []
			ev.on('messaging-history.set', data => history.push(data))
			ev.on('contacts.update', contacts => updates.push(...contacts))

			ev.buffer()
			ev.emit('contacts.update', [{ id: CONTACT, notify: 'Old Notify', imgUrl: 'https://example.invalid/old.jpg' }])
			ev.emit('messaging-history.set', {
				chats: [],
				messages: [],
				contacts: [{ id: CONTACT, notify: 'History Notify' }],
				isLatest: true
			})
			ev.emit('contacts.upsert', [{ id: CONTACT, verifiedName: 'Fixture Biz' }])
			ev.flush()

			expect(updates).toEqual([])
			expect(history).toHaveLength(1)
			expect(history[0]!.contacts).toHaveLength(1)
			expect(history[0]!.contacts[0]).toMatchObject({
				id: CONTACT,
				notify: 'History Notify',
				imgUrl: 'https://example.invalid/old.jpg',
				verifiedName: 'Fixture Biz'
			})
		})
	})

	it('delivers a cleared chat after the messages buffered before it', () => {
		const ev = makeEventBuffer(makeTestLogger())
		const events: string[] = []
		ev.on('messages.upsert', () => events.push('messages.upsert'))
		ev.on('chats.clear', () => events.push('chats.clear'))

		const id = '15550000001@s.whatsapp.net'
		ev.buffer()
		ev.emit('messages.upsert', { messages: [{ key: { remoteJid: id, id: 'A' } }], type: 'notify' })
		ev.emit('chats.clear', { id, keepStarred: false, messageRange: { lastMessageTimestamp: 1700000000 } })
		expect(events).toEqual([])
		ev.flush()

		expect(events).toEqual(['messages.upsert', 'chats.clear'])
	})

	it('keeps star changes on their side of a clear', () => {
		const ev = makeEventBuffer(makeTestLogger())
		const events: string[] = []
		ev.on('messages.update', updates => {
			for (const { key, update } of updates) events.push(`${key.id} starred ${update.starred}`)
		})
		ev.on('chats.clear', () => events.push('chats.clear'))

		const id = '15550000001@s.whatsapp.net'
		ev.buffer()
		ev.emit('messages.update', [{ key: { remoteJid: id, id: 'A' }, update: { starred: true } }])
		ev.emit('chats.clear', { id, keepStarred: true, messageRange: { lastMessageTimestamp: 1700000000 } })
		ev.emit('messages.update', [{ key: { remoteJid: id, id: 'B' }, update: { starred: false } }])
		ev.flush()

		expect(events).toEqual(['A starred true', 'chats.clear', 'B starred false'])
	})

	describe('groups.update', () => {
		const GROUP = '120363000000000001@g.us'

		it('merges buffered updates for one group, later values winning', async () => {
			const ev = makeEventBuffer(makeTestLogger())
			const received: BaileysEventMap['groups.update'][] = []
			ev.on('groups.update', data => received.push(data))

			ev.buffer()
			ev.emit('groups.update', [{ id: GROUP, suspended: true }])
			ev.emit('groups.update', [{ id: GROUP, subject: 'New name' }])
			ev.emit('groups.update', [{ id: GROUP, suspended: false }])
			ev.flush()

			expect(received).toEqual([[{ id: GROUP, suspended: false, subject: 'New name' }]])
		})

		it('keeps the actor of the latest update only', async () => {
			const ev = makeEventBuffer(makeTestLogger())
			const received: BaileysEventMap['groups.update'][] = []
			ev.on('groups.update', data => received.push(data))

			ev.buffer()
			ev.emit('groups.update', [{ id: GROUP, announce: true, author: 'a@lid', authorPn: 'a@s.whatsapp.net' }])
			ev.emit('groups.update', [{ id: GROUP, suspended: true }])
			ev.flush()

			expect(received).toHaveLength(1)
			expect(received[0]![0]).toMatchObject({ id: GROUP, announce: true, suspended: true })
			expect(received[0]![0]!.author).toBeUndefined()
			expect(received[0]![0]!.authorPn).toBeUndefined()
		})

		it('keeps an explicit desc removal', async () => {
			const ev = makeEventBuffer(makeTestLogger())
			const received: BaileysEventMap['groups.update'][] = []
			ev.on('groups.update', data => received.push(data))

			ev.buffer()
			ev.emit('groups.update', [{ id: GROUP, desc: undefined }])
			ev.flush()

			expect(received).toHaveLength(1)
			expect('desc' in received[0]![0]!).toBe(true)
		})
	})

	describe('buffered poll updates and event responses', () => {
		const GROUP = '120363000000000001@g.us'
		const ALICE = '100000000000001@lid'
		const BOB = '100000000000002@lid'

		it('merges multiple buffered poll updates and keeps the newest vote per voter', () => {
			const ev = makeEventBuffer(makeTestLogger())
			const updates: BaileysEventMap['messages.update'][] = []
			ev.on('messages.update', data => updates.push(data))

			const pollKey = { remoteJid: GROUP, fromMe: true, id: 'POLL-1' }
			const aliceNew = {
				pollUpdateMessageKey: { remoteJid: GROUP, participant: ALICE, id: 'V2' },
				vote: { selectedOptions: [Buffer.alloc(32, 2)] },
				senderTimestampMs: 2_000
			}
			const aliceOld = {
				pollUpdateMessageKey: { remoteJid: GROUP, participant: ALICE, id: 'V1' },
				vote: { selectedOptions: [Buffer.alloc(32, 1)] },
				senderTimestampMs: 1_000
			}
			const bobVote = {
				pollUpdateMessageKey: { remoteJid: GROUP, participant: BOB, id: 'V3' },
				vote: { selectedOptions: [Buffer.alloc(32, 3)] },
				senderTimestampMs: 1_500
			}

			ev.buffer()
			ev.emit('messages.update', [{ key: pollKey, update: { pollUpdates: [aliceNew] } }])
			ev.emit('messages.update', [{ key: pollKey, update: { pollUpdates: [aliceOld] } }])
			ev.emit('messages.update', [{ key: pollKey, update: { pollUpdates: [bobVote] } }])
			ev.flush()

			expect(updates).toHaveLength(1)
			expect(updates[0]![0]!.update.pollUpdates).toEqual([aliceNew, bobVote])
		})

		it('keeps a vote taken back while its poll is not in the buffer', () => {
			const ev = makeEventBuffer(makeTestLogger())
			const updates: BaileysEventMap['messages.update'][] = []
			ev.on('messages.update', data => updates.push(data))

			const pollKey = { remoteJid: GROUP, fromMe: true, id: 'POLL-1' }
			const vote = (id: string, senderTimestampMs: number, selectedOptions: Buffer[]) => ({
				pollUpdateMessageKey: { remoteJid: GROUP, participant: ALICE, id },
				vote: { selectedOptions },
				senderTimestampMs
			})

			ev.buffer()
			ev.emit('messages.update', [
				{ key: pollKey, update: { pollUpdates: [vote('V1', 1_000, [Buffer.alloc(32, 1)])] } }
			])
			ev.emit('messages.update', [{ key: pollKey, update: { pollUpdates: [vote('V2', 2_000, [])] } }])
			ev.flush()

			expect(updates[0]![0]!.update.pollUpdates).toEqual([vote('V2', 2_000, [])])
		})

		it('merges buffered event responses absorbed into an upserted event by sender timestamp', () => {
			const ev = makeEventBuffer(makeTestLogger())
			const upserts: BaileysEventMap['messages.upsert'][] = []
			ev.on('messages.upsert', data => upserts.push(data))

			const eventKey = { remoteJid: GROUP, fromMe: true, id: 'EVT-1' }
			const aliceNew = {
				eventResponseMessageKey: { remoteJid: GROUP, participant: ALICE, id: 'R2' },
				senderTimestampMs: 2_000,
				response: { response: 2, timestampMs: 2_000 }
			}
			const aliceOld = {
				eventResponseMessageKey: { remoteJid: GROUP, participant: ALICE, id: 'R1' },
				senderTimestampMs: 1_000,
				response: { response: 1, timestampMs: 1_000 }
			}
			const bobRsvp = {
				eventResponseMessageKey: { remoteJid: GROUP, participant: BOB, id: 'R3' },
				senderTimestampMs: 1_500,
				response: { response: 1, timestampMs: 1_500 }
			}

			ev.buffer()
			ev.emit('messages.upsert', {
				messages: [{ key: eventKey, message: { eventMessage: { name: 'Lunch' } } }],
				type: 'notify'
			})
			ev.emit('messages.update', [{ key: eventKey, update: { eventResponses: [aliceNew] } }])
			ev.emit('messages.update', [{ key: eventKey, update: { eventResponses: [aliceOld] } }])
			ev.emit('messages.update', [{ key: eventKey, update: { eventResponses: [bobRsvp] } }])
			ev.flush()

			expect(upserts).toHaveLength(1)
			expect(upserts[0]!.messages[0]!.eventResponses).toEqual([aliceNew, bobRsvp])
		})
	})

	describe('buffered edits', () => {
		const GROUP = '120363000000000001@g.us'
		const keyBy = (participant: string) => ({ remoteJid: GROUP, fromMe: false, id: 'PHOTO', participant })
		const photo: WAMessage = {
			key: keyBy('111@lid'),
			message: { imageMessage: { directPath: '/photo', caption: 'old' } },
			messageTimestamp: 1_000
		}
		const edit = (caption: string, editTimestampMs: number, participant = '111@lid') => ({
			key: keyBy(participant),
			update: {
				message: { editedMessage: { message: { imageMessage: { caption } } } },
				messageTimestamp: Math.floor(editTimestampMs / 1000),
				editTimestampMs
			}
		})
		const start = () => {
			const ev = makeEventBuffer(makeTestLogger())
			const upserts: WAMessage[] = []
			const updates: BaileysEventMap['messages.update'] = []
			ev.on('messages.upsert', ({ messages }) => upserts.push(...messages))
			ev.on('messages.update', batch => updates.push(...batch))
			ev.buffer()
			return { ev, upserts, updates }
		}

		it.each(['before', 'after'])('stay separate from a message that is buffered %s them', order => {
			const { ev, upserts, updates } = start()
			const first = edit('first', 2_000_100)
			const second = edit('second', 2_000_200)
			const upsert = () => ev.emit('messages.upsert', { messages: [photo], type: 'notify' })
			if (order === 'before') upsert()
			ev.emit('messages.update', [first])
			ev.emit('messages.update', [second])
			if (order === 'after') upsert()
			ev.flush()

			expect(upserts).toHaveLength(1)
			expect(upserts[0]!.message?.imageMessage).toEqual({ directPath: '/photo', caption: 'old' })
			expect(updates).toEqual([first, second])
			expect(updates.reduce(applyMessageEdit, upserts[0]!).message?.imageMessage).toMatchObject({
				directPath: '/photo',
				caption: 'second'
			})
		})

		it('keep the key of whoever sent them', () => {
			const { ev, updates } = start()
			const byAuthor = edit('mine', 2_000_200)
			const byOther = edit('theirs', 2_000_100, '222@lid')
			ev.emit('messages.update', [byAuthor, { key: photo.key, update: { starred: true } }])
			ev.emit('messages.update', [byOther])
			ev.flush()

			expect(updates).toEqual([byAuthor, byOther, { key: photo.key, update: { starred: true } }])
			expect(updates.reduce(applyMessageEdit, photo).message?.imageMessage?.caption).toBe('mine')
		})

		it('are dropped with a deleted message', () => {
			const { ev, updates } = start()
			ev.emit('messages.update', [edit('first', 2_000_100)])
			ev.emit('messages.delete', { keys: [photo.key] })
			ev.emit('messages.update', [edit('second', 2_000_200)])
			ev.flush()
			expect(updates).toEqual([])
		})
	})

	describe('buffered poll add-options', () => {
		const GROUP = '120363000000000001@g.us'
		const pollKey = { remoteJid: GROUP, fromMe: true, id: 'POLL_1' }
		const makePoll = (): WAMessage => ({
			key: pollKey,
			message: {
				pollCreationMessageV6: {
					name: 'Lunch?',
					options: [{ optionName: 'Pizza' }, { optionName: 'Sushi' }],
					selectableOptionsCount: 1,
					allowAddOption: true
				}
			}
		})
		const addOption = (optionName: string) => ({
			key: pollKey,
			update: {
				pollAddOption: {
					pollCreationMessageKey: pollKey,
					addOption: { optionName }
				}
			}
		})
		const voteFor = (optionName: string) => ({
			key: pollKey,
			update: {
				pollUpdates: [
					{
						pollUpdateMessageKey: { remoteJid: GROUP, fromMe: false, id: 'VOTE_1', participant: '111@lid' },
						vote: { selectedOptions: [sha256(Buffer.from(optionName))] }
					}
				]
			}
		})

		it('preserves multiple added options for the same poll without coalescing', () => {
			const ev = makeEventBuffer(makeTestLogger())
			const updates: BaileysEventMap['messages.update'] = []
			ev.on('messages.update', batch => updates.push(...batch))

			ev.buffer()
			ev.emit('messages.update', [addOption('Friday')])
			ev.emit('messages.update', [addOption('Saturday')])
			ev.flush()

			expect(updates.map(u => u.update.pollAddOption?.addOption?.optionName)).toEqual(['Friday', 'Saturday'])
		})

		it.each([
			['upsert', 'messages.upsert', { messages: [makePoll()], type: 'notify' }],
			[
				'history',
				'messaging-history.set',
				{ chats: [], contacts: [], messages: [{ ...makePoll(), pollUpdates: [] }], syncType: 3 }
			]
		] as const)(
			'keeps a vote on its buffered %s poll and resolves it once the addition is applied',
			(_, event, data) => {
				const ev = makeEventBuffer(makeTestLogger())
				const batches: Partial<BaileysEventMap>[] = []
				ev.process(events => {
					batches.push(events)
				})

				ev.buffer()
				ev.emit(event, data as never)
				ev.emit('messages.update', [voteFor('Tacos')])
				ev.emit('messages.update', [addOption('Tacos')])
				ev.flush()

				expect(batches).toHaveLength(1)
				const batch = batches[0]!
				expect(Object.keys(batch)).toEqual([event, 'messages.update'])

				const parent = (batch[event] as { messages: WAMessage[] }).messages[0]!
				expect(parent.pollUpdates).toHaveLength(1)
				expect(batch['messages.update']!.map(u => Object.keys(u.update))).toEqual([['pollAddOption']])

				updateMessageWithPollAddOption(parent, batch['messages.update']![0]!.update.pollAddOption!)
				expect(getAggregateVotesInPollMessage(parent)).toEqual([
					{ name: 'Pizza', voters: [] },
					{ name: 'Sushi', voters: [] },
					{ name: 'Tacos', voters: ['111@lid'] }
				])
			}
		)

		it('emits additions before the votes when the poll is not in the buffer', () => {
			const ev = makeEventBuffer(makeTestLogger())
			const updates: BaileysEventMap['messages.update'] = []
			ev.on('messages.update', batch => updates.push(...batch))

			ev.buffer()
			ev.emit('messages.update', [voteFor('Tacos')])
			ev.emit('messages.update', [addOption('Tacos')])
			ev.flush()

			expect(updates.map(u => Object.keys(u.update))).toEqual([['pollAddOption'], ['pollUpdates']])
		})

		it('drops a buffered addition when its poll is deleted', () => {
			const ev = makeEventBuffer(makeTestLogger())
			const updates: BaileysEventMap['messages.update'] = []
			ev.on('messages.update', batch => updates.push(...batch))

			ev.buffer()
			ev.emit('messages.update', [addOption('Tacos')])
			ev.emit('messages.delete', { keys: [pollKey] })
			ev.flush()

			expect(updates).toEqual([])
		})

		it('drops an addition that arrives after its poll is deleted', () => {
			const ev = makeEventBuffer(makeTestLogger())
			const updates: BaileysEventMap['messages.update'] = []
			ev.on('messages.update', batch => updates.push(...batch))

			ev.buffer()
			ev.emit('messages.delete', { keys: [pollKey] })
			ev.emit('messages.update', [addOption('Tacos')])
			ev.flush()

			expect(updates).toEqual([])
		})
	})
})

it('keeps the newest buffered timer while merging unrelated chat changes', () => {
	const ev = makeEventBuffer(makeTestLogger())
	const received: ChatUpdate[] = []
	ev.on('chats.update', updates => received.push(...updates))
	ev.buffer()
	const id = '11@lid'
	ev.emit('chats.update', [
		{ id, ephemeralExpiration: null, ephemeralSettingTimestamp: 200, disappearingMode: { initiatedByMe: false } }
	])
	ev.emit('chats.update', [
		{
			id,
			ephemeralExpiration: 86400,
			ephemeralSettingTimestamp: 100,
			disappearingMode: { initiatedByMe: true },
			unreadCount: 1
		}
	])
	ev.flush()
	expect(received).toEqual([
		{
			id,
			ephemeralExpiration: null,
			ephemeralSettingTimestamp: 200,
			disappearingMode: { initiatedByMe: false },
			unreadCount: 1
		}
	])
})

it('does not give a buffered timer without a setting time the time and mode of another setting', () => {
	const ev = makeEventBuffer(makeTestLogger())
	const received: ChatUpdate[] = []
	ev.on('chats.update', updates => received.push(...updates))
	const id = '11@lid'
	const known = { id, ephemeralExpiration: 86400, ephemeralSettingTimestamp: 200, disappearingMode: {} }
	for (const ephemeralExpiration of [86400, 604800]) {
		ev.buffer()
		ev.emit('chats.update', [{ ...known }])
		ev.emit('chats.update', [{ id, ephemeralExpiration }])
		ev.flush()
	}

	expect(received).toEqual([known, { id, ephemeralExpiration: 604800 }])

	// an older setting still loses, a newer one wins
	for (const ephemeralSettingTimestamp of [100, 300]) {
		ev.buffer()
		ev.emit('chats.update', [{ ...known }])
		ev.emit('chats.update', [{ id, ephemeralExpiration: 604800 }])
		ev.emit('chats.update', [{ ...known, ephemeralSettingTimestamp }])
		ev.flush()
	}

	expect(received.slice(2)).toEqual([
		{ id, ephemeralExpiration: 604800 },
		{ ...known, ephemeralSettingTimestamp: 300 }
	])

	// also after the chat itself arrives, with or without a newer message than the update
	const upserted: BaileysEventMap['chats.upsert'] = []
	ev.on('chats.upsert', chats => upserted.push(...chats))
	for (const conversationTimestamp of [1, 3]) {
		ev.buffer()
		ev.emit('chats.update', [{ ...known, conversationTimestamp: 2 }])
		ev.emit('chats.update', [{ id, ephemeralExpiration: 604800 }])
		ev.emit('chats.upsert', [{ id, conversationTimestamp }])
		ev.emit('chats.update', [{ ...known, ephemeralSettingTimestamp: 100 }])
		ev.flush()
	}

	expect(upserted).toEqual([
		{ id, conversationTimestamp: 2, ephemeralExpiration: 604800 },
		{ id, conversationTimestamp: 3, ephemeralExpiration: 604800 }
	])
})

it('keeps the next history request when a listener fails on the previous one', () => {
	const ev = makeEventBuffer(makeTestLogger())
	const seen: string[] = []
	ev.on('messaging-history.set', batch => {
		seen.push(...batch.messages.map(message => message.key.id!))
		if (seen.length === 1) throw new Error('listener failed')
	})
	ev.buffer()
	for (const id of ['first', 'second']) {
		ev.emit('messaging-history.set', {
			chats: [],
			contacts: [],
			messages: [{ key: { remoteJid: '1@s.whatsapp.net', id } }],
			syncType: proto.HistorySync.HistorySyncType.ON_DEMAND,
			peerDataRequestSessionId: id
		})
	}

	ev.flush()
	expect(seen).toEqual(['first', 'second'])
	ev.destroy()
})

describe('event-buffer composite message identity', () => {
	it('keeps group messages with the same ID from different participants apart', () => {
		const ev = makeEventBuffer(makeTestLogger())
		const received: BaileysEventMap['messages.upsert'][] = []
		ev.on('messages.upsert', data => received.push(data))
		const group = '120363000000001@g.us'
		const from = (participant: string, text: string) => ({
			key: { remoteJid: group, id: 'SAME-ID', fromMe: false, participant },
			message: { conversation: text }
		})

		ev.buffer()
		ev.emit('messages.upsert', { messages: [from('111@s.whatsapp.net', 'first')], type: 'notify' })
		ev.emit('messages.upsert', { messages: [from('222@s.whatsapp.net', 'second')], type: 'notify' })
		// the same message again still merges into its own entry
		ev.emit('messages.upsert', { messages: [from('111@s.whatsapp.net', 'first')], type: 'notify' })
		ev.flush()

		expect(received).toHaveLength(1)
		expect(received[0]!.messages.map(m => m.message?.conversation).sort()).toEqual(['first', 'second'])
		ev.destroy()
	})

	it('does not let a delete for one participant drop another participant message with the same ID', () => {
		const ev = makeEventBuffer(makeTestLogger())
		const received: BaileysEventMap['messages.upsert'][] = []
		ev.on('messages.upsert', data => received.push(data))
		const group = '120363000000001@g.us'

		ev.buffer()
		ev.emit('messages.upsert', {
			messages: [
				{
					key: { remoteJid: group, id: 'SAME-ID', fromMe: false, participant: '111@s.whatsapp.net' },
					message: { conversation: 'kept' }
				}
			],
			type: 'notify'
		})
		ev.emit('messages.delete', {
			keys: [{ remoteJid: group, id: 'SAME-ID', fromMe: false, participant: '222@s.whatsapp.net' }]
		})
		ev.flush()

		expect(received[0]?.messages.map(m => m.message?.conversation)).toEqual(['kept'])
		ev.destroy()
	})
})
