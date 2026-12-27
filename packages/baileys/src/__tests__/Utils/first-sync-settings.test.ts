import P from 'pino'
import type { proto } from 'protococktail'
import type { Chat, ChatUpdate, Contact } from '../../Types'
import { processSyncAction } from '../../Utils/chat-utils'
import { makeEventBuffer } from '../../Utils/event-buffer'
import { startFirstSync } from '../../Utils/first-sync-settings'

const logger = P({ level: 'silent' })
const me: Contact = { id: '15555550100@s.whatsapp.net' }
const options = { accountSettings: { unarchiveChats: true } }

/** above 0 adds messages, 0 or nothing is read, below 0 is marked as unread */
const addUnread = (count: number, added?: number | null) =>
	(added ?? 0) > 0 ? Math.max(count, 0) + added! : added || 0

/** an app that keeps the chats it gets */
const makeApp = (maxChats?: number) => {
	const ev = makeEventBuffer(logger)
	const sync = startFirstSync(ev, maxChats)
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

	// a change after the first sync, or by the app itself, has no options
	let isLive = false
	const setting = (id: string, type: string, value: proto.ISyncActionValue) =>
		processSyncAction({ syncAction: { value }, index: [type, id] }, sync.sink, me, isLive ? undefined : options)
	return {
		ev,
		sync,
		chats,
		strays,
		events,
		asLive: (work: () => void) => {
			isLive = true
			work()
			isLive = false
		},
		history: (...list: Chat[]) => {
			ev.emit('messaging-history.set', { chats: list, contacts: [], messages: [], isLatest: false })
			sync.addChats(list)
		},
		pin: (id: string, pinned: boolean, timestamp: number) =>
			setting(id, 'pin_v1', { pinAction: { pinned }, timestamp }),
		mute: (id: string, muteEndTimestamp: number) =>
			setting(id, 'mute', { muteAction: { muted: true, muteEndTimestamp } }),
		archive: (id: string, archived: boolean, lastMessageTimestamp: number) =>
			setting(id, 'archive', { archiveChatAction: { archived, messageRange: { lastMessageTimestamp } } }),
		read: (id: string, read: boolean, lastMessageTimestamp: number) =>
			setting(id, 'markChatAsRead', { markChatAsReadAction: { read, messageRange: { lastMessageTimestamp } } }),
		// as in process-message
		message: (id: string, time: number, fromMe: boolean, isUnarchived = true) => {
			const update = {
				id,
				conversationTimestamp: time,
				...(isUnarchived ? { archived: false, readOnly: false } : {}),
				...(fromMe ? {} : { unreadCount: 1 })
			}
			ev.emit('chats.update', [update])
			sync.addLive(update)
		}
	}
}

/** the same numbers for the same seed (mulberry32) */
const makeRandom = (seed: number) => () => {
	seed = (seed + 0x6d2b79f5) | 0
	let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
	t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
	return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

const runRandomSync = (seed: number, isFlushed: boolean, isMixed: boolean) => {
	const random = makeRandom(seed)
	const pick = (n: number) => Math.floor(random() * n)
	const app = makeApp()
	const ids = ['1', '2', '3'].map(n => `1555555020${n}@s.whatsapp.net`)
	// the phone made its history before the connection opened, but parts of it come later
	const model = ids.map(() => {
		const historyTime = 60 + pick(5) * 10
		return {
			historyTime,
			isThere: false,
			received: historyTime,
			live: 0,
			range: 0,
			pinned: 0,
			mute: 0,
			archived: false,
			unread: 3,
			isReadHeld: false,
			isCountOpen: false
		}
	})
	const addHistory = (n: number) => {
		const { historyTime: time } = model[n]!
		app.history({ id: ids[n]!, conversationTimestamp: time, lastMessageRecvTimestamp: time, unreadCount: 3 })
		model[n]!.isThere = true
	}

	let now = 100
	app.ev.buffer()
	for (let step = 0; step < 25; step++) {
		now += 10
		const n = pick(ids.length)
		const id = ids[n]!
		const chat = model[n]!
		// a later setting knows at least the messages of the one before it
		const range = (chat.range = Math.max(chat.range, now - pick(6) * 10))
		const kind = pick(8)
		const isFlushDue = random() < 0.4
		const isBufferDue = random() < 0.5
		// The order in which settings come is the order in which they were made, live or not: a collection is synced and
		// changed one at a time. Only their order against messages is open.
		const isLive = isMixed && random() < 0.3
		const set = (work: () => void) => (isLive ? app.asLive(work) : work())
		if (kind === 0 && !chat.isThere) {
			addHistory(n)
		} else if (kind === 1) {
			chat.pinned = pick(2) && now
			set(() => app.pin(id, !!chat.pinned, now))
			if (chat.pinned) chat.archived = false
		} else if (kind === 2) {
			chat.mute = now
			set(() => app.mute(id, now))
		} else if (kind === 3) {
			const archived = !!pick(2)
			set(() => app.archive(id, archived, range))
			if (isLive || !archived || range >= Math.max(chat.received, chat.live)) chat.archived = archived
		} else if (kind === 4) {
			const read = !!pick(2)
			set(() => app.read(id, read, range))
			if (isLive || range >= chat.received) {
				chat.unread = read ? 0 : -1
				chat.isReadHeld = app.ev.isBuffering()
				// the count of a chat that comes later doesn't say which messages were read, and a live read adds to a held one
				chat.isCountOpen ||= !chat.isThere || isLive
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
	for (const [n, chat] of model.entries()) if (!chat.isThere) addHistory(n)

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
const OTHER = '15555550202@s.whatsapp.net'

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

	it('go out in the chat when it comes in the same buffer', () => {
		app.mute(CHAT, 7)
		app.history({ id: CHAT, name: 'Peer' })
		app.pin(CHAT, true, 5)
		app.ev.flush()
		expect(app.events).toEqual([[{ id: CHAT, name: 'Peer', muteEndTime: 7, pinned: 5, archived: false }]])
	})

	it('go out together after a later history part that is not held back', () => {
		app.mute(CHAT, 7)
		app.pin(CHAT, true, 5)
		app.mute(OTHER, 8)
		app.ev.flush()
		expect(app.events).toEqual([])

		const part = [{ id: CHAT }, { id: OTHER }, { id: '3@lid' }]
		app.history(...part)
		app.history(...part)
		const settings = [
			{ id: CHAT, muteEndTime: 7, pinned: 5, archived: false },
			{ id: OTHER, muteEndTime: 8 }
		]
		expect(app.events).toEqual([part, settings, part])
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

	it.each([true, false])(
		'are compared with the newest message, also when an older one comes later (own: %s)',
		fromMe => {
			app.history({ id: CHAT, lastMessageRecvTimestamp: 10 })
			app.message(CHAT, 30, fromMe)
			app.message(CHAT, 15, fromMe)
			sendNow()
			app.archive(CHAT, true, 20)
			app.ev.flush()
			expect(app.chats[CHAT]!.archived).toBe(false)
		}
	)

	it('are compared with a message received before the last history part', () => {
		app.message(CHAT, 30, false)
		app.history({ id: CHAT, lastMessageRecvTimestamp: 10, unreadCount: 3 })
		app.read(CHAT, true, 20)
		app.ev.flush()
		expect(app.chats[CHAT]!.unreadCount).toBe(4)
	})

	it('do not archive a chat that comes after its new message', () => {
		app.message(CHAT, 30, true)
		sendNow()
		app.archive(CHAT, true, 20)
		app.history({ id: CHAT, lastMessageRecvTimestamp: 10 })
		app.ev.flush()
		expect(app.chats[CHAT]!.archived).toBeFalsy()
	})

	it('wait for a chat that only had a new message so far', () => {
		app.message(CHAT, 15, true)
		sendNow()
		app.mute(CHAT, 7)
		app.archive(CHAT, true, 20)
		sendNow()
		expect(app.events).toHaveLength(1)

		app.history({ id: CHAT, lastMessageRecvTimestamp: 25 })
		app.ev.flush()
		expect(app.events[1]).toEqual([{ id: CHAT, lastMessageRecvTimestamp: 25, muteEndTime: 7 }])
	})

	it('do not wait any longer once their chat has a newer message', () => {
		app.archive(CHAT, true, 20)
		app.read(CHAT, true, 20)
		app.mute(CHAT, 7)
		// the last history part comes long after the sync
		app.sync.finish()
		app.message(CHAT, 30, false, false)
		sendNow()
		app.history({ id: CHAT, lastMessageRecvTimestamp: 10, unreadCount: 3 })
		app.ev.flush()
		expect(app.events[1]).toEqual([{ id: CHAT, lastMessageRecvTimestamp: 10, unreadCount: 3, muteEndTime: 7 }])
	})

	it('go out with the live values their chat does not know yet', () => {
		app.mute(CHAT, 7)
		for (let i = 0; i < 3; i++) app.asLive(() => app.pin(CHAT, true, i))
		app.message(CHAT, 30, true)
		sendNow()
		app.history({ id: CHAT, archived: true, pinned: 0 })
		app.ev.flush()
		expect(app.chats[CHAT]).toMatchObject({ muteEndTime: 7, pinned: 2, archived: false })
	})

	it('leave nothing to send when a newer message was all there is', () => {
		app.read(CHAT, true, 20)
		app.message(CHAT, 30, false, false)
		app.ev.flush()
		app.history({ id: CHAT })
		expect(app.events).toHaveLength(2)

		app.archive(OTHER, true, 20)
		app.history({ id: OTHER, lastMessageRecvTimestamp: 30 })
		expect(app.events).toHaveLength(3)
	})

	it('still wait when the message is an own or an older one', () => {
		app.read(CHAT, true, 20)
		app.archive(OTHER, true, 20)
		app.message(CHAT, 30, true)
		app.message(OTHER, 20, false, false)
		sendNow()
		app.history({ id: CHAT, unreadCount: 3 }, { id: OTHER })
		app.ev.flush()
		expect(app.chats[CHAT]!.unreadCount).toBe(0)
		expect(app.chats[OTHER]!.archived).toBe(true)
	})

	it('still mark a chat as read when the message is older', () => {
		app.read(CHAT, true, 20)
		app.message(CHAT, 15, false)
		sendNow()
		app.history({ id: CHAT, unreadCount: 3 })
		app.ev.flush()
		expect(app.chats[CHAT]!.unreadCount).toBe(0)
	})

	it('do not mark a chat as unread again after it was read', () => {
		app.read(CHAT, false, 20)
		app.asLive(() => app.read(CHAT, true, 20))
		app.ev.flush()
		app.history({ id: CHAT, unreadCount: 3 })
		expect(app.chats[CHAT]!.unreadCount).toBe(3)
	})

	it.each(['sent', 'held back', 'still to come'])('win over a live setting made before them (chat %s)', when => {
		if (when !== 'still to come') app.history({ id: CHAT })
		if (when === 'sent') sendNow()
		app.asLive(() => app.pin(CHAT, true, 2000))
		app.asLive(() => app.mute(CHAT, 7))
		app.pin(CHAT, false, 3000)
		if (when === 'still to come') app.history({ id: CHAT })
		app.ev.flush()
		expect(app.chats[CHAT]).toMatchObject({ pinned: null, muteEndTime: 7 })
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

	it.each([
		['in between', true],
		['before', false]
	])('go out with a live timer without a time, not with the time of an older one (setting %s)', (_, isBetween) => {
		const live = (timer: Partial<Chat>) => {
			app.ev.emit('chats.update', [{ id: CHAT, ...timer }])
			app.sync.addLive({ id: CHAT, ...timer })
		}

		app.mute(CHAT, 7)
		live({ ephemeralExpiration: 20, ephemeralSettingTimestamp: 20, disappearingMode: {} })
		if (isBetween) app.mute(CHAT, 8)
		live({ ephemeralExpiration: 60 })
		app.ev.flush()
		app.history({ id: CHAT, ephemeralExpiration: 30, ephemeralSettingTimestamp: 30 })
		expect(app.events.at(-1)).toEqual([{ id: CHAT, muteEndTime: isBetween ? 8 : 7, ephemeralExpiration: 60 }])
	})

	it.each([
		['newer', 40, 60],
		['older', 20, 30]
	])('compare a live timer without a time by its message (%s one)', (_, conversationTimestamp, expected) => {
		app.mute(CHAT, 7)
		app.sync.addLive({ id: CHAT, conversationTimestamp, ephemeralExpiration: 60 })
		app.sync.addLive({ id: CHAT, conversationTimestamp: 50, archived: false })
		app.ev.flush()
		app.history({ id: CHAT, ephemeralExpiration: 30, ephemeralSettingTimestamp: 30 })
		expect(app.chats[CHAT]).toMatchObject({ muteEndTime: 7, archived: false, ephemeralExpiration: expected })
		expect(app.events.at(-1)![0]).not.toHaveProperty('conversationTimestamp')
	})

	it.each([{ ephemeralSettingTimestamp: 40 }, { conversationTimestamp: 40 }])(
		'go out with the newest live timer, not with the last one (%j)',
		newest => {
			app.mute(CHAT, 7)
			app.sync.addLive({ id: CHAT, ephemeralExpiration: 60, ...newest })
			app.sync.addLive({ id: CHAT, ephemeralExpiration: 20, ephemeralSettingTimestamp: 20 })
			app.ev.flush()
			app.history({ id: CHAT, ephemeralExpiration: 30, ephemeralSettingTimestamp: 30 })
			expect(app.chats[CHAT]).toMatchObject({ muteEndTime: 7, ephemeralExpiration: 60 })
		}
	)

	it('keep the time of a live timer that comes again without one', () => {
		app.mute(CHAT, 7)
		app.sync.addLive({ id: CHAT, ephemeralExpiration: 20, ephemeralSettingTimestamp: 20 })
		app.sync.addLive({ id: CHAT, ephemeralExpiration: 20 })
		app.ev.flush()
		app.history({ id: CHAT, ephemeralExpiration: 30, ephemeralSettingTimestamp: 30 })
		expect(app.events.at(-1)).toEqual([{ id: CHAT, muteEndTime: 7 }])
	})

	it('do not bring back a deleted chat', () => {
		app.mute(CHAT, 7)
		app.history({ id: OTHER })
		app.sync.sink.emit('chats.delete', [CHAT, OTHER])
		sendNow()
		// the buffer leaves out a chat it has sent before
		app.history({ id: OTHER })
		app.mute(OTHER, 7)
		app.ev.flush()
		app.history({ id: CHAT })
		expect(app.events.flat()).toEqual([{ id: CHAT }])
	})

	it('do not wait for a chat that was deleted after them, also after the sync', () => {
		app.mute(OTHER, 7)
		app.sync.finish()
		app.sync.sink.emit('chats.delete', [OTHER])
		app.history({ id: OTHER })
		app.ev.flush()
		expect(app.events).toEqual([[{ id: OTHER }]])
	})

	it('reach a chat that comes again after it was deleted', () => {
		app.history({ id: OTHER })
		sendNow()
		app.sync.sink.emit('chats.delete', [CHAT, OTHER])
		app.history({ id: CHAT })
		app.ev.emit('chats.upsert', [{ id: OTHER }])
		app.mute(CHAT, 7)
		app.mute(OTHER, 8)
		app.ev.flush()
		expect(app.events.slice(1)).toEqual([[{ id: CHAT, muteEndTime: 7 }], [{ id: OTHER, muteEndTime: 8 }]])
	})

	it.each([
		['newer', 40, 40],
		['older', 20, 30]
	])('go out with a live timer only when the chat has no newer one (live one %s)', (_, time, expected) => {
		const live = { id: CHAT, ephemeralExpiration: time, ephemeralSettingTimestamp: time, disappearingMode: {} }
		app.mute(CHAT, 7)
		app.ev.emit('chats.update', [{ ...live }])
		app.sync.addLive(live)
		app.ev.flush()
		// not held back
		app.history({ id: CHAT, ephemeralExpiration: 30, ephemeralSettingTimestamp: 30 })
		expect(app.chats[CHAT]).toMatchObject({
			muteEndTime: 7,
			ephemeralExpiration: expected,
			ephemeralSettingTimestamp: expected
		})
		expect('disappearingMode' in app.events.at(-1)![0]!).toBe(time === expected)
	})

	it('forget the chats once the sync is done, and what waits once the socket ends', () => {
		app.history({ id: CHAT })
		app.mute(OTHER, 7)
		sendNow()
		app.sync.finish()
		app.mute(CHAT, 7)
		app.ev.flush()
		expect(app.events).toHaveLength(1)

		app.sync.stop()
		app.history({ id: OTHER }, { id: CHAT })
		expect(app.events).toHaveLength(2)
	})

	describe('with more chats than are remembered', () => {
		beforeEach(() => {
			app.ev.destroy()
			app = makeApp(1)
			app.ev.buffer()
		})

		it('are left to the event buffer', () => {
			app.history({ id: OTHER }, { id: CHAT, lastMessageRecvTimestamp: 30 })
			app.mute(OTHER, 8)
			app.mute(CHAT, 7)
			app.archive(CHAT, true, 20)
			app.ev.flush()
			expect(app.events).toEqual([
				[
					{ id: OTHER, muteEndTime: 8 },
					{ id: CHAT, lastMessageRecvTimestamp: 30, muteEndTime: 7 }
				]
			])
		})

		it('keep their order and know the messages of a chat they already wait for', () => {
			app.mute(CHAT, 6)
			app.history({ id: OTHER })
			app.message(CHAT, 30, true)
			app.archive(CHAT, true, 20)
			app.mute(CHAT, 7)
			app.history({ id: CHAT })
			app.ev.flush()
			expect(app.chats[CHAT]!.muteEndTime).toBe(7)
			expect(app.chats[CHAT]!.archived).toBeFalsy()
		})
	})

	it('remember 10,000 chats at most', () => {
		app.history(...Array.from({ length: 10_001 }, (_, i) => ({ id: `${i}@lid` })))
		sendNow()
		app.mute('9999@lid', 7)
		app.mute('10000@lid', 7)
		app.ev.flush()
		// the buffer has sent the last chat, so it keeps the setting
		expect(app.events.at(-1)).toEqual([{ id: '9999@lid', muteEndTime: 7 }])
	})

	it.each([
		['held back', false, false],
		['sent in between', true, false],
		['held back, with live changes', false, true],
		['sent in between, with live changes', true, true]
	])('end the same in random orders (%s)', (_, isFlushed, isMixed) => {
		for (let seed = 1; seed <= 200; seed++) {
			const wrong = runRandomSync(seed, isFlushed, isMixed)
			expect({ seed, ...wrong }).toEqual({ seed, pinned: 0, muted: 0, archived: 0, unread: 0, strays: 0 })
		}
	})
})
