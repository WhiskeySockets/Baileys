import P from 'pino'
import type { proto } from 'protococktail'
import type { BufferedEventData, Chat, ChatUpdate, Contact } from '../../Types'
import { processSyncAction } from '../../Utils/chat-utils'
import { makeEventBuffer } from '../../Utils/event-buffer'

const logger = P({ level: 'silent' })
const me: Contact = { id: '15555550100@s.whatsapp.net' }
const options = { accountSettings: { unarchiveChats: true } }

/** above 0 adds messages, 0 or nothing is read, below 0 is marked as unread */
const addUnread = (count: number, added?: number | null) =>
	(added ?? 0) > 0 ? Math.max(count, 0) + added! : added || 0

/** an app that keeps the chats it gets */
const makeApp = () => {
	const ev = makeEventBuffer(logger)
	const chats: Record<string, Partial<Chat>> = {}
	const strays: string[] = []
	const events: Partial<ChatUpdate>[][] = []
	const put = (list: Partial<ChatUpdate>[]) => {
		events.push(list)
		for (const chat of list) {
			const id = chat.id!
			if (chat.conditional) strays.push(id)
			const old = chats[id]
			const unreadCount = 'unreadCount' in chat ? addUnread(old?.unreadCount || 0, chat.unreadCount) : old?.unreadCount
			chats[id] = { ...old, ...chat, unreadCount }
		}
	}

	ev.on('messaging-history.set', set => put(set.chats))
	ev.on('chats.upsert', list => put(list))
	ev.on('chats.update', list => put(list))

	const setting = (id: string, type: string, value: proto.ISyncActionValue) =>
		processSyncAction({ syncAction: { value }, index: [type, id] }, ev, me, options)
	return {
		ev,
		chats,
		strays,
		events,
		history: (...list: Chat[]) =>
			ev.emit('messaging-history.set', { chats: list, contacts: [], messages: [], isLatest: false }),
		pin: (id: string, pinned: boolean, timestamp: number) =>
			setting(id, 'pin_v1', { pinAction: { pinned }, timestamp }),
		mute: (id: string, muteEndTimestamp: number) =>
			setting(id, 'mute', { muteAction: { muted: true, muteEndTimestamp } }),
		archive: (id: string, archived: boolean, lastMessageTimestamp: number) =>
			setting(id, 'archive', { archiveChatAction: { archived, messageRange: { lastMessageTimestamp } } }),
		read: (id: string, read: boolean, lastMessageTimestamp: number) =>
			setting(id, 'markChatAsRead', { markChatAsReadAction: { read, messageRange: { lastMessageTimestamp } } }),
		// as in process-message
		message: (id: string, time: number, fromMe: boolean) =>
			ev.emit('chats.update', [
				{
					id,
					conversationTimestamp: time,
					archived: false,
					readOnly: false,
					...(fromMe ? {} : { unreadCount: 1 })
				}
			])
	}
}

/** the same numbers for the same seed (mulberry32) */
const makeRandom = (seed: number) => () => {
	seed = (seed + 0x6d2b79f5) | 0
	let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
	t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
	return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

const runRandomSync = (seed: number, isFlushed: boolean) => {
	const random = makeRandom(seed)
	const pick = (n: number) => Math.floor(random() * n)
	const app = makeApp()
	const ids = ['1', '2', '3'].map(n => `1555555020${n}@s.whatsapp.net`)
	const model = ids.map(() => ({
		isThere: false,
		received: 0,
		live: 0,
		pinned: 0,
		mute: 0,
		archived: false,
		unread: 0,
		isReadHeld: false,
		isCountOpen: false
	}))
	let now = 100
	app.ev.buffer()
	app.history({ id: '15555550299@s.whatsapp.net' })
	for (let step = 0; step < 25; step++) {
		now += 10
		const n = pick(ids.length)
		const id = ids[n]!
		const chat = model[n]!
		const range = now - pick(6) * 10
		const kind = pick(8)
		const isFlushDue = random() < 0.4
		const isBufferDue = random() < 0.5
		if (kind === 0 && !chat.isThere) {
			// the phone made its history before the connection opened
			const time = 60 + pick(5) * 10
			app.history({ id, conversationTimestamp: time, lastMessageRecvTimestamp: time, unreadCount: 3 })
			chat.isThere = true
			chat.unread += 3
			chat.received = Math.max(chat.received, time)
		} else if (kind === 1) {
			chat.pinned = pick(2) && now
			app.pin(id, !!chat.pinned, now)
			if (chat.pinned) chat.archived = false
		} else if (kind === 2) {
			chat.mute = now
			app.mute(id, now)
		} else if (kind === 3 && chat.isThere) {
			const archived = !!pick(2)
			app.archive(id, archived, range)
			if (!archived || range >= Math.max(chat.received, chat.live)) chat.archived = archived
		} else if (kind === 4 && chat.isThere) {
			const read = !!pick(2)
			app.read(id, read, range)
			if (range >= chat.received) {
				chat.unread = read ? 0 : -1
				chat.isReadHeld = app.ev.isBuffering()
			}
		} else if (kind === 5) {
			const fromMe = !!pick(2)
			app.message(id, now, fromMe)
			chat.live = now
			chat.archived = false
			if (!fromMe) {
				chat.received = now
				chat.unread = addUnread(chat.unread, 1)
				// a read and a new message sent together are one added message, so the count starts from the old one
				chat.isCountOpen ||= chat.isReadHeld
			}
		}

		if (isFlushed && isFlushDue) {
			app.ev.flush()
			for (const held of model) held.isReadHeld = false
		}

		if (isFlushed && isBufferDue) app.ev.buffer()
	}

	app.ev.flush()
	// the rest of the history
	for (const [n, chat] of model.entries()) {
		if (!chat.isThere) app.history({ id: ids[n]!, conversationTimestamp: 50, lastMessageRecvTimestamp: 50 })
	}

	app.ev.flush()
	app.ev.destroy()
	const wrong = { pinned: 0, muted: 0, archived: 0, unread: 0, strays: app.strays.length }
	for (const [n, chat] of model.entries()) {
		const got = app.chats[ids[n]!]!
		if ((got.pinned || 0) !== chat.pinned) wrong.pinned++
		if ((got.muteEndTime || 0) !== chat.mute) wrong.muted++
		if (!!got.archived !== chat.archived) wrong.archived++
		if (!chat.isCountOpen && (got.unreadCount || 0) !== chat.unread) wrong.unread++
	}

	return wrong
}

const CHAT = '15555550201@s.whatsapp.net'

describe('settings of the first sync', () => {
	let app: ReturnType<typeof makeApp>
	beforeEach(() => {
		app = makeApp()
		app.ev.buffer()
	})

	afterEach(() => app.ev.destroy())

	const sendNow = () => {
		app.ev.flush()
		app.ev.buffer()
	}

	it.each(['held back', 'sent at once'])('reach a chat that was already sent (%s)', how => {
		app.history({ id: CHAT })
		sendNow()
		if (how === 'sent at once') app.ev.flush()
		app.pin(CHAT, true, 5)
		app.mute(CHAT, 7)
		app.ev.flush()

		expect(app.chats[CHAT]).toMatchObject({ pinned: 5, muteEndTime: 7 })
		expect(app.strays).toEqual([])
		expect(app.events).toHaveLength(how === 'sent at once' ? 3 : 2)
	})

	it('reach a chat of a later history part that is not held back', () => {
		app.mute(CHAT, 7)
		app.ev.flush()
		expect(app.events).toEqual([])

		app.history({ id: CHAT, name: 'Peer' })
		expect(app.events).toEqual([[{ id: CHAT, name: 'Peer', muteEndTime: 7 }]])
		expect(app.ev.isBuffering()).toBe(false)
	})

	it('wait for their chat when nothing is held back', () => {
		app.ev.flush()
		app.mute(CHAT, 7)
		expect(app.events).toEqual([])
		app.history({ id: CHAT })
		expect(app.events).toEqual([[{ id: CHAT, muteEndTime: 7 }]])
	})

	it('leave other events alone', () => {
		app.mute(CHAT, 7)
		app.ev.flush()
		const part = [{ id: '15555550202@s.whatsapp.net' }]
		app.history(...part)
		// the same part again goes out as it is, only the buffer drops repeated chats
		app.history(...part)
		expect(app.events).toEqual([part, part])
	})

	it.each([
		['a received message', false],
		['an own message', true]
	])('do not archive a chat again after %s', (_, fromMe) => {
		app.history({ id: CHAT, lastMessageRecvTimestamp: 10 })
		app.message(CHAT, 30, fromMe)
		sendNow()
		app.archive(CHAT, true, 20)
		app.ev.flush()
		expect(app.chats[CHAT]!.archived).toBe(false)

		app.archive(CHAT, true, 30)
		expect(app.chats[CHAT]!.archived).toBe(true)
	})

	it('do not archive a chat that comes after its new message', () => {
		app.history({ id: '15555550202@s.whatsapp.net' })
		app.message(CHAT, 30, true)
		sendNow()
		app.archive(CHAT, true, 20)
		app.history({ id: CHAT, lastMessageRecvTimestamp: 10 })
		app.ev.flush()
		expect(app.chats[CHAT]!.archived).toBeFalsy()
	})

	it('wait for a chat that only had a new message so far', () => {
		app.history({ id: '15555550202@s.whatsapp.net' })
		app.message(CHAT, 15, true)
		sendNow()
		app.mute(CHAT, 7)
		app.archive(CHAT, true, 20)
		sendNow()
		expect(app.events).toHaveLength(2)

		app.history({ id: CHAT, lastMessageRecvTimestamp: 25 })
		sendNow()
		expect(app.events).toHaveLength(3)
		expect(app.events[2]).toEqual([{ id: CHAT, lastMessageRecvTimestamp: 25, muteEndTime: 7 }])
	})

	it('mark a chat as read unless a message came after that', () => {
		app.history({ id: CHAT, lastMessageRecvTimestamp: 10, unreadCount: 3 })
		app.message(CHAT, 30, true)
		sendNow()
		app.read(CHAT, true, 20)
		sendNow()
		expect(app.chats[CHAT]!.unreadCount).toBe(0)

		app.message(CHAT, 40, false)
		sendNow()
		app.read(CHAT, true, 30)
		app.ev.flush()
		expect(app.chats[CHAT]!.unreadCount).toBe(1)
	})

	it.each(['the sync is done', 'the chat is deleted'])('forget the chats once %s', when => {
		app.history({ id: CHAT })
		sendNow()
		if (when === 'the sync is done') app.ev.emit('creds.update', { accountSyncCounter: 1 })
		else app.ev.emit('chats.delete', [CHAT])

		// a later history part must not start it again
		app.history({ id: '15555550202@s.whatsapp.net' })
		const updates: ChatUpdate[] = []
		app.ev.on('chats.update', list => updates.push(...list))
		app.mute(CHAT, 7)
		app.ev.flush()
		expect(updates).toEqual([])
	})

	it('forget the chats once the socket has ended, also without a finished sync', () => {
		app.history({ id: CHAT })
		sendNow()
		app.ev.destroy()
		const known: boolean[] = []
		const conditional = (data: BufferedEventData) => {
			known.push(CHAT in data.chatUpserts)
			return undefined
		}

		app.ev.emit('chats.update', [{ id: CHAT, conditional }])
		expect(known).toEqual([false])
	})

	it('remember 10,000 chats at most, and none without history', () => {
		app.ev.emit('chats.upsert', [{ id: CHAT }])
		app.history(...Array.from({ length: 10_001 }, (_, i) => ({ id: `${i}@lid` })))
		sendNow()
		app.mute(CHAT, 7)
		app.mute('9999@lid', 7)
		app.mute('10000@lid', 7)
		app.ev.flush()
		expect(app.events.at(-1)).toEqual([{ id: '9999@lid', muteEndTime: 7 }])
	})

	it.each([true, false])('end the same in random orders (sent in between: %s)', isFlushed => {
		for (let seed = 1; seed <= 300; seed++) {
			const wrong = runRandomSync(seed, isFlushed)
			expect({ seed, ...wrong }).toEqual({ seed, pinned: 0, muted: 0, archived: 0, unread: 0, strays: 0 })
		}
	})
})
