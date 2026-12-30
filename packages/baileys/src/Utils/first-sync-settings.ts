import type { BufferedEventData, Chat, ChatUpdate, CoreEventSink } from '../Types'
import { toNumber } from './generics'

/** Chats beyond this many are not remembered, their settings are left to the event buffer. */
const MAX_CHATS = 10_000

type MessageTimes = { lastReceived: number; lastLive: number }
type KnownChat = MessageTimes & { state: 'expected' | 'there' | 'deleted' }
type FirstSync = {
	/** Call after chats were emitted. What waited for them goes out. */
	addChats(chats: Chat[]): void
	/** Call for a live message or setting. */
	addLive(update: ChatUpdate): void
	/** Call when all settings have come. The ones that wait stay until their chat is there. */
	finish(): void
	/** Call when the socket ends. */
	stop(): void
	/** Takes the events of app state changes in place of the socket's emitter. */
	sink: CoreEventSink
}

const firstSyncs = new WeakMap<CoreEventSink, FirstSync>()

export const getFirstSync = (ev: CoreEventSink) => firstSyncs.get(ev)

/** Whether a setting is at least as new as the last messages of its chat. */
const isDue = (setting: ChatUpdate, { lastReceived, lastLive }: MessageTimes) => {
	// every new message takes a chat out of the archive, but only a received one makes it unread
	const lastMessageRecvTimestamp = setting.archived ? Math.max(lastReceived, lastLive) : lastReceived
	const chats = { [setting.id!]: { id: setting.id!, lastMessageRecvTimestamp } }
	return setting.conditional?.({ historySets: { chats } } as BufferedEventData) !== false
}

const omit = (update: ChatUpdate, ...fields: (keyof ChatUpdate)[]) => {
	const rest = { ...update }
	for (const field of fields) delete rest[field]
	return rest
}

/** When a timer was set. Without a time of its own, the time of its message is kept in `conversationTimestamp`. */
const timerTime = ({ ephemeralSettingTimestamp, conversationTimestamp }: ChatUpdate) =>
	toNumber(ephemeralSettingTimestamp || conversationTimestamp)

const omitOldTimer = (update: ChatUpdate, newerTime: number) =>
	timerTime(update) && timerTime(update) < newerTime
		? omit(update, 'ephemeralExpiration', 'ephemeralSettingTimestamp', 'disappearingMode', 'conversationTimestamp')
		: update

/** Joins two updates, with the same rules for timers as the event buffer. */
const merge = (old: ChatUpdate, added: ChatUpdate): ChatUpdate => {
	const update = omitOldTimer(added, timerTime(old))
	const { ephemeralExpiration: timer, ephemeralSettingTimestamp: time } = update
	// a changed timer without a time is another setting, so it doesn't get the time and mode of the old one
	const isOther = timer !== undefined && !time && (timer || 0) !== (old.ephemeralExpiration || 0)
	return { ...(isOther ? omit(old, 'ephemeralSettingTimestamp', 'disappearingMode') : old), ...update }
}

/**
 * Keeps the chat settings of an account's first sync until their chat was emitted, as WhatsApp Web does with orphan
 * mutations (WAWebSyncdOrphan). Chats come in several history parts, before and after the settings.
 *
 * Settings come in the order they were made, live ones too, because a collection is synced and changed one at a time.
 * Only messages can be newer than a setting that comes after them.
 */
export const startFirstSync = (ev: CoreEventSink, maxChats = MAX_CHATS): FirstSync => {
	const waiting = new Map<string, ChatUpdate[]>()
	// only needed while settings still come
	let chats: Map<string, KnownChat> | undefined = new Map()

	const remember = (id: string, state: KnownChat['state'], lastReceived = 0, lastLive = 0) => {
		const known = chats?.get(id)
		if (!chats || (!known && chats.size >= maxChats)) return
		chats.set(id, {
			state: known && state === 'expected' ? known.state : state,
			lastReceived: Math.max(known?.lastReceived || 0, lastReceived),
			lastLive: Math.max(known?.lastLive || 0, lastLive)
		})
	}

	const send = (update: ChatUpdate) => ev.emit('chats.update', [omit(update, 'conditional')])

	const addSetting = (setting: ChatUpdate) => {
		const known = chats?.get(setting.id!)
		if (known?.state === 'deleted' || (!known && chats && chats.size >= maxChats)) {
			// only the buffer knows whether it holds or sends such a chat
			ev.emit('chats.update', [setting])
			return
		}

		if (known && !isDue(setting, known)) return
		if (known?.state === 'there') {
			send(setting)
		} else {
			remember(setting.id!, 'expected')
			waiting.set(setting.id!, [...(waiting.get(setting.id!) ?? []), setting])
		}
	}

	const addChats = (added: Chat[]) => {
		const updates: ChatUpdate[] = []
		for (const { id, lastMessageRecvTimestamp, ephemeralSettingTimestamp } of added) {
			// the buffer doesn't send a chat again that was deleted
			if (chats?.get(id!)?.state === 'deleted') continue
			const lastReceived = lastMessageRecvTimestamp || 0
			remember(id!, 'there', lastReceived)
			const settings = waiting.get(id!)?.filter(setting => isDue(setting, { lastReceived, lastLive: 0 }))
			waiting.delete(id!)
			if (!settings?.length) continue
			// the chat can have a newer timer than a live message before it
			const update = omitOldTimer(settings.reduce(merge), toNumber(ephemeralSettingTimestamp))
			updates.push(omit(update, 'conditional', 'conversationTimestamp'))
		}

		if (updates.length) ev.emit('chats.update', updates)
	}

	const addLive = (update: ChatUpdate) => {
		const { id, unreadCount, conversationTimestamp } = update
		const lastLive = toNumber(conversationTimestamp)
		const lastReceived = unreadCount ? lastLive : 0
		if (lastLive) remember(id!, 'expected', lastReceived, lastLive)
		if (!waiting.has(id!)) return

		const isRead = !lastLive && 'unreadCount' in update
		const settings = waiting
			.get(id!)!
			.filter(old => isDue(old, { lastReceived, lastLive }) && !(isRead && 'unreadCount' in old))
		// the chat brings older values, so the live ones go out after it too, as one entry
		const values = omit(update, 'id', 'unreadCount', 'messages', 'conversationTimestamp')
		if (Object.keys(values).length) {
			if (values.ephemeralExpiration !== undefined) values.conversationTimestamp = conversationTimestamp
			const live = settings.at(-1)?.conditional ? undefined : settings.pop()
			settings.push(merge(live ?? {}, { ...values, id }))
		}

		if (settings.length) waiting.set(id!, settings)
		else waiting.delete(id!)
	}

	const emit = (event: string, data: unknown) => {
		if (event === 'chats.update') {
			for (const update of data as ChatUpdate[]) {
				if (update.conditional) {
					addSetting(update)
				} else {
					send(update)
					addLive(update)
				}
			}

			return true
		}

		if (event === 'chats.delete') {
			for (const id of data as string[]) {
				remember(id, 'deleted')
				waiting.delete(id)
			}
		}

		return ev.emit(event as 'chats.delete', data as string[])
	}

	const finish = () => {
		chats = undefined
	}

	const stop = () => {
		finish()
		waiting.clear()
	}

	const sync = { addChats, addLive, finish, stop, sink: { emit } }
	firstSyncs.set(ev, sync)
	return sync
}
