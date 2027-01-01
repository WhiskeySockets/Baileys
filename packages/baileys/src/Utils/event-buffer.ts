import EventEmitter from 'events'
import { proto } from 'protococktail'
import { STATUS_EXPIRY_SECONDS } from '../Defaults'
import type {
	BaileysEvent,
	BaileysEventEmitter,
	BaileysEventMap,
	BufferedEventData,
	Chat,
	ChatUpdate,
	Contact,
	MessageUpsertType,
	WAMessage,
	WAMessageKey
} from '../Types'
import { WAMessageStatus } from '../Types'
import { isJidBroadcast, isJidGroup } from '../WABinary'
import { NO_MESSAGE_FOUND_ERROR_TEXT } from './decode-wa-message'
import { describeError } from './describe-error'
import { registerDueEvents } from './due-events'
import { flushEvents } from './flush-events'
import { getKeyAuthor, toNumber, trimUndefined, unixTimestampSeconds } from './generics'
import type { ILogger } from './logger'
import { hasContent } from './message-fields'
import {
	updateMessageWithEventResponse,
	updateMessageWithPollUpdate,
	updateMessageWithReaction,
	updateMessageWithReceipt
} from './messages'
import { isRealMessage, shouldIncrementChatUnread } from './process-message'

const applyMessageUpdate = (target: Partial<WAMessage>, update: Partial<WAMessage>) => {
	const { pollUpdates, eventResponses, ...rest } = update
	Object.assign(target, rest)
	if (pollUpdates) {
		for (const pollUpdate of pollUpdates) {
			updateMessageWithPollUpdate(target, pollUpdate)
		}
	}

	if (eventResponses) {
		for (const eventResponse of eventResponses) {
			updateMessageWithEventResponse(target, eventResponse)
		}
	}
}

/**
 * Merge an update into another one still waiting for its message. Unlike on the message itself, an empty
 * vote stays: it is how the listener learns that the voter took the vote back.
 */
const mergePendingMessageUpdate = (target: Partial<WAMessage>, update: Partial<WAMessage>) => {
	const { pollUpdates, ...rest } = update
	applyMessageUpdate(target, rest)
	for (const vote of pollUpdates || []) {
		const voter = getKeyAuthor(vote.pollUpdateMessageKey)
		const isSameVoter = (other: proto.IPollUpdate) => getKeyAuthor(other.pollUpdateMessageKey) === voter
		const previous = target.pollUpdates?.find(isSameVoter)
		if (toNumber(previous?.senderTimestampMs) > toNumber(vote.senderTimestampMs) && vote.senderTimestampMs) {
			continue
		}

		target.pollUpdates = [...(target.pollUpdates || []).filter(other => !isSameVoter(other)), vote]
	}
}

/** Whether `copy` only says that a message could not be decrypted, while the held one was read or revoked. */
const isFailedCopyOf = (held: WAMessage, copy: WAMessage) => {
	const { remoteJid, participant, isViewOnce } = copy.key
	const error = copy.messageStubParameters?.[0]
	const hasSenders = isJidGroup(remoteJid || '') || isJidBroadcast(remoteJid || '')
	return (
		copy.messageStubType === proto.WebMessageInfo.StubType.CIPHERTEXT &&
		!!error &&
		error !== NO_MESSAGE_FOUND_ERROR_TEXT &&
		!isViewOnce &&
		!hasContent(copy.message) &&
		(hasContent(held.message) || held.messageStubType === proto.WebMessageInfo.StubType.REVOKE) &&
		(!hasSenders || held.key.participant === participant)
	)
}

type Listener = Parameters<EventEmitter['on']>[1]

/**
 * A map that contains a list of all events that have been triggered
 *
 * Note, this can contain different type of events
 * this can make processing events extremely efficient -- since everything
 * can be done in a single transaction
 */
type BaileysEventData = Partial<BaileysEventMap>

/** The chats that were read while the buffer is on, with the keys of the messages that were counted after the read */
type ReadChats = Map<string, Set<string>>

/** conditional chat updates waiting for their chat, per chat ID in arrival order */
type PendingChatUpdates = Map<string, ChatUpdate[]>

/** updates, reactions and receipts merged into a buffered message, so a recovered copy of it can keep them */
type AbsorbedMessageChanges = Map<
	string,
	{
		update: Partial<WAMessage>
		reactions: proto.IReaction[]
		receipts: proto.IUserReceipt[]
		/** a read receipt took the message off the unread count, which must happen only once */
		isOffCount?: boolean
		/** the held message, if it was kept from a copy that failed to decrypt */
		keptMessage?: WAMessage
	}
>

/** past participants held for one group, and the keys of those people once the group came a second time */
type HeldPastParticipants = { entry: proto.IPastParticipants; seen?: Set<string> }

/** The groups in the past participants of held history, so adding a chunk doesn't go through all of them. */
const pastParticipantGroups = new WeakMap<BufferedEventData['historySets'], Map<string, HeldPastParticipants>>()

/** events a buffer holds back without merging them */
const SINGLE_EVENTS = new Set<BaileysEvent>(['agent.update', 'chat-assignment.update', 'chats.clear'])

const DIRTY_HISTORY = 1 << 0
const DIRTY_CHAT_UPSERTS = 1 << 1
const DIRTY_CHAT_UPDATES = 1 << 2
const DIRTY_CHAT_DELETES = 1 << 3
const DIRTY_CONTACT_UPSERTS = 1 << 4
const DIRTY_CONTACT_UPDATES = 1 << 5
const DIRTY_MESSAGE_UPSERTS = 1 << 6
const DIRTY_MESSAGE_UPDATES = 1 << 7
const DIRTY_MESSAGE_REACTIONS = 1 << 8
const DIRTY_MESSAGE_DELETES = 1 << 9
const DIRTY_MESSAGE_RECEIPTS = 1 << 10
const DIRTY_GROUP_UPDATES = 1 << 11
const DIRTY_ALL = (1 << 12) - 1

/** The events that are merged, and the part of the buffer that each is held in */
const BUFFERABLE_EVENTS = {
	'messaging-history.set': DIRTY_HISTORY,
	'chats.upsert': DIRTY_CHAT_UPSERTS,
	'chats.update': DIRTY_CHAT_UPDATES,
	'chats.delete': DIRTY_CHAT_DELETES,
	'contacts.upsert': DIRTY_CONTACT_UPSERTS,
	'contacts.update': DIRTY_CONTACT_UPDATES,
	'messages.upsert': DIRTY_MESSAGE_UPSERTS,
	'messages.update': DIRTY_MESSAGE_UPDATES,
	'messages.delete': DIRTY_MESSAGE_DELETES,
	'messages.reaction': DIRTY_MESSAGE_REACTIONS,
	'message-receipt.update': DIRTY_MESSAGE_RECEIPTS,
	'groups.update': DIRTY_GROUP_UPDATES
}

type BufferableEvent = keyof typeof BUFFERABLE_EVENTS

const DIRTY_BITS = new Map<BaileysEvent, number>(Object.entries(BUFFERABLE_EVENTS) as [BufferableEvent, number][])

/** Buffers that a `conditional` callback got. It can change any part of them. */
const shownData = new WeakSet<BufferedEventData>()

/** Held history whose sync chunks all came without `isLatest`, as the answers to a request for history do */
const historyWithoutIsLatest = new WeakSet<BufferedEventData['historySets']>()

type BaileysBufferableEventEmitter = BaileysEventEmitter & {
	/** Calls your handler with all events that happened together, in one object. */
	process(handler: (events: BaileysEventData) => void | Promise<void>): () => void
	/** Holds events back until `flush()` is called. */
	buffer(): void
	/** Wraps a function so its events are sent together when it is done. */
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	createBufferedFunction<A extends any[], T>(work: (...args: A) => Promise<T>): (...args: A) => Promise<T>
	/**
	 * Sends the events that were held back.
	 *
	 * @returns `true` if the buffer was on, even when it held no events
	 */
	flush(): boolean
	/** Whether events are being held back. */
	isBuffering(): boolean
	/** Drops the events that are waiting and frees the memory. */
	destroy(): void
}

/**
 * Makes an event emitter that can hold back events and merge them, so your app gets fewer, larger ones.
 *
 * @param logger - gets debug messages
 * @returns the event emitter
 */
// one parameter only, so that apps can go on passing it to `map()`
export const makeEventBuffer = (logger: ILogger): BaileysBufferableEventEmitter => makeEventBufferWith(logger)

/**
 * An event buffer that decides how listeners run.
 *
 * @param logger - gets debug messages
 * @param runListeners - calls the function it gets, which runs the listeners of an event
 * @returns the event emitter
 * @internal
 */
export const makeEventBufferWith = (
	logger: ILogger,
	runListeners?: (run: () => boolean) => boolean
): BaileysBufferableEventEmitter => {
	// rejections are handled here, also in an app that turned on `EventEmitter.captureRejections`
	const ev = new EventEmitter({ captureRejections: false })
	const historyCache = new Set<string>()

	let data = makeBufferData()
	// the parts of `data` that may hold something, so a flush only looks at those
	let dirtyMask = 0
	// Initial-sync app state updates (pin, mute, archive, read) for chats history sync hasn't delivered yet.
	// Kept per chat in arrival order and across flushes, and applied on top of the chat once it arrives.
	const pendingChatUpdates: PendingChatUpdates = new Map()
	let absorbedMessageChanges: AbsorbedMessageChanges = new Map()
	let readChats: ReadChats = new Map()
	// recovered messages that replaced a buffered one, by key, until the buffer is flushed
	let recoveredMessages = new Map<string, WAMessage>()
	// These are single updates, delivered in order after the buffered ones: every transfer counts,
	// and a cleared chat may still have messages in the buffer.
	let singleEvents: BaileysEventData[] = []
	// A poll add-option is a single-option delta, not replaceable message state:
	// coalescing two additions for the same poll would drop the first, and absorbing
	// one into a buffered parent poll would hide it. An edit names its own author and time,
	// and absorbing it would replace the original content. Keep each one, in order, and
	// prepend them to consolidated `messages.update` (after parent upserts/history, before votes).
	let separateUpdates: BaileysEventMap['messages.update'] = []
	// The type of the last `messages.upsert`. Buffered messages have it too, because another type sends them out first
	// and nothing in the library changes the type of a buffered message. Comparing with it saves looking through
	// everything that is held for every new message.
	let lastUpsertType: MessageUpsertType | undefined
	// whether buffered messages go out right now because one of another type came
	let isSendingHeldMessages = false
	// whether `singleEvents` has a cleared chat
	let isClearHeld = false
	let isBuffering = false
	let bufferTimeout: NodeJS.Timeout | null = null
	let flushPendingTimeout: NodeJS.Timeout | null = null // Add a specific timer for the debounced flush to prevent leak
	let bufferCount = 0
	// changes with every flush, so a function that is still running then doesn't end a buffer that starts after it
	let bufferGeneration = 0
	// whether `buffer()` was called from outside, so only a flush from outside or the time limit ends the buffer
	let isHeld = false
	let lastSent = 0
	/** who waits for the events that are held right now */
	let sentWaiters: (() => void)[] | undefined
	const MAX_HISTORY_CACHE_SIZE = 10000 // Limit the history cache size to prevent memory bloat
	const BUFFER_TIMEOUT_MS = 30000 // 30 seconds
	const FLUSH_INTERVAL_MS = 100 // how often buffered functions send their events at most

	/** What listeners threw during `send`. Only allocated when a listener throws. */
	let inSend = false
	let errors: unknown[] | undefined
	// the listeners set it during `emit`, which TypeScript doesn't see in `send`
	const getErrors = () => errors
	/**
	 * Nobody waits for listeners, so the error of an async one would be an unhandled rejection, which ends the process.
	 * As with `EventEmitter.captureRejections`, an app that listens to `error` gets it instead, and can throw it.
	 */
	const reportRejection = (error: unknown, events: string[]) =>
		// outside of the promise, so what an `error` listener throws is an ordinary uncaught error
		process.nextTick(() => {
			if (ev.listenerCount('error')) {
				ev.emit('error', error)
				return
			}

			logger.error(
				{ err: describeError(error), event: events.join() },
				events.includes('creds.update')
					? 'a listener of creds.update failed, the credentials may not be saved'
					: 'an async listener failed'
			)
		})

	/** `emit` calls the listeners as usual, but one that throws doesn't keep the event from the others. */
	const protect = (name: string | symbol, listener: Listener, beforeCall?: () => boolean) => {
		const onRejected = (error: unknown) => reportRejection(error, [String(name)])
		function protectedListener(this: unknown, ...args: unknown[]) {
			if (beforeCall && !beforeCall()) return
			try {
				const result = Reflect.apply(listener, this, args) as PromiseLike<unknown> | undefined
				if (typeof result?.then === 'function') result.then(undefined, onRejected)
			} catch (error) {
				if (!inSend) throw error
				;(errors ??= []).push(error)
			}
		}

		// `off` and `listeners` know the listener by this, as for `once`
		return Object.assign(protectedListener, { listener })
	}

	const { on, once } = ev
	const isPlain = (name: string | symbol, listener: Listener) => name === 'error' || typeof listener !== 'function'
	ev.on = ev.addListener = (name, listener: Listener) =>
		on.call(ev, name, isPlain(name, listener) ? listener : protect(name, listener))
	// `on` returns the emitter, so apps can get here
	ev.once = (name, listener: Listener) => {
		if (isPlain(name, listener)) return once.call(ev, name, listener)
		let isCalled = false
		const protectedListener = protect(name, listener, () => {
			if (isCalled) return false
			ev.off(name, protectedListener)
			return (isCalled = true)
		})
		return on.call(ev, name, protectedListener)
	}

	// take the generic event and fire it as a baileys event
	ev.on('event', (map: BaileysEventData) => {
		for (const event in map) {
			ev.emit(event, map[event as keyof BaileysEventMap])
		}
	})

	/** Everything that goes to the app goes through here. The first error is thrown at the end, the others are logged. */
	const send = (batches: object[]) => {
		const outerInSend = inSend
		const outerErrors = errors
		inSend = true
		errors = undefined
		let isHeard = false
		let mine: unknown[] | undefined
		try {
			if (runListeners) {
				for (const batch of batches) isHeard = runListeners(() => ev.emit('event', batch))
			} else {
				for (const batch of batches) isHeard = ev.emit('event', batch)
			}
		} finally {
			mine = getErrors()
			inSend = outerInSend
			errors = outerErrors
		}

		if (mine) {
			for (const err of mine.slice(1)) logger.error({ err }, 'another listener failed too')
			throw mine[0]
		}

		return isHeard
	}

	const isHolding = () => dirtyMask !== 0 || singleEvents.length > 0 || separateUpdates.length > 0

	const flushAndLog = () => flushEvents({ flush }, logger)

	function buffer() {
		if (!isBuffering) {
			logger.debug('Event buffer activated')
			isBuffering = true
			bufferCount = 0

			if (bufferTimeout) {
				clearTimeout(bufferTimeout)
			}

			bufferTimeout = setTimeout(() => {
				if (isBuffering) {
					logger.warn('Buffer timeout reached, auto-flushing')
					flushAndLog()
				}
			}, BUFFER_TIMEOUT_MS)
		}

		// Always increment count when requested
		bufferCount++
	}

	/** Sends what is held and empties the buffer */
	function sendHeld() {
		// Clear history cache if it exceeds the max size
		if (historyCache.size > MAX_HISTORY_CACHE_SIZE) {
			logger.debug({ cacheSize: historyCache.size }, 'Clearing history cache')
			historyCache.clear()
		}

		// Fast path: nothing was buffered during this window
		if (!isHolding()) return

		const pendingSingleEvents = singleEvents
		singleEvents = []
		isClearHeld = false
		const pendingSeparateUpdates = separateUpdates
		separateUpdates = []

		// a listener of these messages called this, so they are on their way already
		if (isSendingHeldMessages) data.messageUpserts = {}

		// A count above 0 adds to the one the app has, so a read goes out before the messages that came after it
		const reads: ChatUpdate[] = []
		for (const id of readChats.keys()) {
			if ((data.chatUpdates[id]?.unreadCount ?? 0) > 0) reads.push({ id, unreadCount: 0 })
		}

		if (shownData.has(data)) dirtyMask = DIRTY_ALL
		const consolidatedData = consolidateEvents(data, pendingSeparateUpdates, dirtyMask)
		// a flush without events is no reason for the next ones to wait
		if (consolidatedData || pendingSingleEvents.length) lastSent = Date.now()

		// Swap `data` to the new (empty) buffer BEFORE invoking the
		// synchronous `ev.emit`. EventEmitter listeners run synchronously
		// inside `emit`; if a listener re-enters `buffer() + emit(...)`, the
		// re-entrant event must land in the NEW buffer instead of the
		// about-to-be-overwritten old one. Previously this swap happened
		// AFTER the emit, opening a silent lost-event window.
		// Nothing is emptied in place, because a `conditional` callback can still have the old one.
		if (dirtyMask) {
			dirtyMask = 0
			data = makeBufferData()
			absorbedMessageChanges = new Map()
			readChats = new Map()
			recoveredMessages = new Map()
		}

		if (consolidatedData) pendingSingleEvents.unshift(consolidatedData)
		if (reads.length) pendingSingleEvents.unshift({ 'chats.update': reads })
		const waiters = sentWaiters
		sentWaiters = undefined
		try {
			send(pendingSingleEvents)
		} finally {
			waiters?.forEach(onSent => onSent())
		}
	}

	/** History of different requests can't be joined, so what is held goes out first, as with a flush. */
	function sendOtherHistory({ syncType, peerDataRequestSessionId }: BaileysEventMap['messaging-history.set']) {
		// Imported history has no syncType and can join any other. A listener can add other history again.
		while (
			isBuffering &&
			typeof syncType === 'number' &&
			typeof data.historySets.syncType === 'number' &&
			(data.historySets.peerDataRequestSessionId || undefined) !== (peerDataRequestSessionId || undefined)
		) {
			const held = data
			try {
				sendHeld()
			} catch (err) {
				// nothing was sent, so this would never end
				if (data === held) throw err
				// a listener failed, the new history has nothing to do with it
				logger.error({ err }, 'a listener failed on held events')
			}
		}
	}

	function flush() {
		if (!isBuffering) {
			return false
		}

		logger.debug({ bufferCount }, 'Flushing event buffer')
		isBuffering = false
		bufferCount = 0
		bufferGeneration++
		isHeld = false

		// Clear timeout
		if (bufferTimeout) {
			clearTimeout(bufferTimeout)
			bufferTimeout = null
		}

		if (flushPendingTimeout) {
			clearTimeout(flushPendingTimeout)
			flushPendingTimeout = null
		}

		let conditionalChatUpdatesLeft = 0
		for (const updates of pendingChatUpdates.values()) {
			conditionalChatUpdatesLeft += updates.length
		}

		sendHeld()
		logger.trace({ conditionalChatUpdatesLeft }, 'released buffered events')

		return true
	}

	const emitter: BaileysBufferableEventEmitter = {
		process(handler) {
			const listener = async (map: BaileysEventData) => {
				// before the handler, which may change the map
				const events = Object.keys(map)
				try {
					await handler(map)
				} catch (error) {
					reportRejection(error, events)
				}
			}

			ev.on('event', listener)
			return () => {
				ev.off('event', listener)
			}
		},
		emit<T extends BaileysEvent>(event: BaileysEvent, evData: BaileysEventMap[T]) {
			if (event === 'messaging-history.set') sendOtherHistory(evData as BaileysEventMap['messaging-history.set'])

			// Messages the phone sent back for a request (placeholder resend) carry its requestId. They go out
			// at once as their own event, so they keep the requestId and never mix with buffered messages.
			// They never added to the unread count, so nothing buffered needs them later.
			// What a listener of held messages emits goes out at once too, as it would leave the buffer unsent with them.
			if (
				event === 'messages.upsert' &&
				(isSendingHeldMessages || (evData as BaileysEventMap['messages.upsert']).requestId)
			) {
				const { messages, requestId } = evData as BaileysEventMap['messages.upsert']
				for (const message of messages) {
					const key = stringifyMessageKey(message.key)
					// keep what reached the buffered placeholder after it, but not its own content
					const absorbed = requestId ? absorbedMessageChanges.get(key) : undefined
					if (absorbed) {
						applyMessageUpdate(message, absorbed.update)
						for (const reaction of absorbed.reactions) updateMessageWithReaction(message, reaction)
						for (const receipt of absorbed.receipts) updateMessageWithReceipt(message, receipt)
						absorbedMessageChanges.delete(key)
					}

					// an update still waiting for the message (e.g. a revoke) is newer, so it goes last
					const pendingUpdate = data.messageUpdates[key]
					if (pendingUpdate) {
						applyMessageUpdate(message, pendingUpdate.update)
						delete data.messageUpdates[key]
					}

					// the buffered placeholder is superseded, don't deliver it after the recovered message.
					// Its unread increment stays, now for the recovered message, so a read of it must still undo that, once.
					if (data.messageUpserts[key]) {
						if (!absorbed?.isOffCount) recoveredMessages.set(key, message)
						delete data.messageUpserts[key]
					}

					delete data.historySets.messages[key]
				}

				return send([{ [event]: evData }])
			}

			// Check if this is a messages.upsert with a different type than what's buffered
			// If so, flush the buffered messages first to avoid type overshadowing
			if (event === 'messages.upsert') {
				const { type } = evData as BaileysEventMap['messages.upsert']
				if (type !== lastUpsertType) {
					const existingUpserts = Object.values(data.messageUpserts)
					if (existingUpserts.length > 0) {
						const bufferedType = existingUpserts[0]!.type
						logger.debug({ bufferedType, newType: type }, 'messages.upsert type mismatch, emitting buffered messages')
						isSendingHeldMessages = true
						try {
							// Emit the buffered messages with their correct type
							send([{ 'messages.upsert': { messages: existingUpserts.map(m => m.message), type: bufferedType } }])
						} catch (err) {
							// the new message has nothing to do with it
							logger.error({ err }, 'a listener failed on held messages')
						} finally {
							isSendingHeldMessages = false
						}

						// Clear the message upserts from the buffer
						data.messageUpserts = {}
					}

					lastUpsertType = type
				}
			}

			// A clear can keep starred messages, so a star changed after it must not be delivered before it.
			const isStarAfterClear =
				event === 'messages.update' &&
				isClearHeld &&
				(evData as BaileysEventMap['messages.update']).some(({ update }) => typeof update.starred === 'boolean')
			const dirtyBit = isBuffering ? DIRTY_BITS.get(event) : undefined
			if (isBuffering && (isStarAfterClear || (!dirtyBit && SINGLE_EVENTS.has(event)))) {
				singleEvents.push({ [event]: evData })
				isClearHeld ||= event === 'chats.clear'
				return true
			}

			if (dirtyBit === DIRTY_MESSAGE_DELETES && 'keys' in (evData as BaileysEventMap['messages.delete'])) {
				const { keys } = evData as { keys: WAMessageKey[] }
				const deleted = new Set(keys.map(stringifyMessageKey))
				separateUpdates = separateUpdates.filter(({ key }) => !deleted.has(stringifyMessageKey(key)))
			}

			if (dirtyBit === DIRTY_MESSAGE_UPDATES && !isOnePlainUpdate(evData as BaileysEventMap['messages.update'])) {
				// split out poll add-options and edits (see separateUpdates); the rest of
				// the update batch still coalesces as usual
				const updates = evData as BaileysEventMap['messages.update']
				const rest: BaileysEventMap['messages.update'] = []
				for (const entry of updates) {
					if (entry.update.pollAddOption) {
						const { pollAddOption, ...other } = entry.update
						// the poll may be deleted already in this buffer window
						if (!data.messageDeletes[stringifyMessageKey(entry.key)]) {
							separateUpdates.push({ key: entry.key, update: { pollAddOption } })
						}

						if (Object.keys(other).length) {
							rest.push({ key: entry.key, update: other })
						}
					} else if (entry.update.message?.editedMessage) {
						if (!data.messageDeletes[stringifyMessageKey(entry.key)]) {
							separateUpdates.push(entry)
						}
					} else {
						rest.push(entry)
					}
				}

				if (!rest.length) {
					return true
				}

				dirtyMask |= DIRTY_MESSAGE_UPDATES
				append(
					data,
					historyCache,
					pendingChatUpdates,
					absorbedMessageChanges,
					readChats,
					recoveredMessages,
					'messages.update',
					rest,
					logger
				)
				return true
			}

			if (dirtyBit) {
				// before `append`: what it added before an error still goes out, and a callback can flush
				dirtyMask |= dirtyBit
				append(
					data,
					historyCache,
					pendingChatUpdates,
					absorbedMessageChanges,
					readChats,
					recoveredMessages,
					event as BufferableEvent,
					evData,
					logger
				)
				return true
			}

			return send([{ [event]: evData }])
		},
		isBuffering() {
			// a listener of held messages can't have its own held back, as when `flush()` sends them
			return isBuffering && !isSendingHeldMessages
		},
		buffer() {
			// what only waits for the delay after a function goes out now, or its timer would end this buffer too
			if (flushPendingTimeout) flushAndLog()
			buffer()
			isHeld = true
		},
		flush,
		createBufferedFunction(work) {
			return async (...args) => {
				buffer()
				const generation = bufferGeneration
				try {
					return await work(...args)
				} finally {
					const isCounted = generation === bufferGeneration
					if (isCounted) bufferCount = Math.max(0, bufferCount - 1)
					// A flush came while this function ran, and others are running now. Theirs are due too, or functions
					// that always overlap would hold the events back until the time limit
					const isDue = isCounted ? bufferCount === 0 : isBuffering && !isHeld
					// Only schedule ONE timeout, not 10,000
					if (isDue && !flushPendingTimeout) {
						// at once after a quiet time, or together with what else comes when events were sent just before
						const wait = lastSent + FLUSH_INTERVAL_MS - Date.now()
						// the clock can be set back
						flushPendingTimeout = setTimeout(flushAndLog, Math.min(Math.max(wait, 0), FLUSH_INTERVAL_MS))
					}
				}
			}
		},
		on: (...args) => ev.on(...args),
		off: (...args) => ev.off(...args),
		removeAllListeners: (...args) => ev.removeAllListeners(...args),
		destroy() {
			// Clear buffer timeout
			if (bufferTimeout) {
				clearTimeout(bufferTimeout)
				bufferTimeout = null
			}

			if (flushPendingTimeout) {
				clearTimeout(flushPendingTimeout)
				flushPendingTimeout = null
			}

			// Clear history cache
			historyCache.clear()
			pendingChatUpdates.clear()
			singleEvents = []
			isClearHeld = false
			// Reset buffer data
			data = makeBufferData()
			dirtyMask = 0
			separateUpdates = []
			absorbedMessageChanges = new Map()
			readChats = new Map()
			recoveredMessages = new Map()
			isBuffering = false
			bufferCount = 0
			bufferGeneration++
			isHeld = false
			sentWaiters = undefined
			// Remove all listeners
			ev.removeAllListeners()
			logger.debug('Event buffer destroyed')
		}
	}

	registerDueEvents(
		emitter,
		() => {
			if (flushPendingTimeout && bufferCount === 0) flushAndLog()
		},
		() => (isHolding() ? new Promise(resolve => (sentWaiters ??= []).push(resolve)) : undefined)
	)
	return emitter
}

const pastParticipantKey = (p: proto.IPastParticipant) => `${p.userJid || ''}:${p.leaveTs || ''}:${p.leaveReason || ''}`

/** Adds the past participants of a history chunk to the held ones. */
function mergePastParticipants(history: BufferedEventData['historySets'], added: proto.IPastParticipants[]) {
	const held = history.pastParticipants ?? []
	const knownGroups = pastParticipantGroups.get(history)
	const groups = knownGroups ?? new Map<string, HeldPastParticipants>()
	const list = knownGroups ? held : []
	let allHaveGroup = true
	const ingest = (entry: proto.IPastParticipants) => {
		const key = entry.groupJid ?? JSON.stringify(entry)
		const existing = groups.get(key)
		if (!existing) {
			const copy = { ...entry, pastParticipants: [...(entry.pastParticipants || [])] }
			groups.set(key, { entry: copy })
			list.push(copy)
			allHaveGroup &&= typeof copy.groupJid === 'string'
			return
		}

		const participants = existing.entry.pastParticipants!
		existing.seen ??= new Set(participants.map(pastParticipantKey))
		for (const p of entry.pastParticipants || []) {
			const participantKey = pastParticipantKey(p)
			if (!existing.seen.has(participantKey)) {
				participants.push(p)
				existing.seen.add(participantKey)
			}
		}
	}

	if (!knownGroups) held.forEach(ingest)
	added.forEach(ingest)
	history.pastParticipants = list

	// An entry without a group is known by its content, which can change here. The next chunk then has to start over.
	if (allHaveGroup) pastParticipantGroups.set(history, groups)
	else pastParticipantGroups.delete(history)
}

const makeBufferData = (): BufferedEventData => {
	return {
		historySets: {
			chats: {},
			messages: {},
			contacts: {},
			isLatest: false,
			empty: true
		},
		chatUpserts: {},
		chatUpdates: {},
		chatDeletes: new Set(),
		contactUpserts: {},
		contactUpdates: {},
		messageUpserts: {},
		messageUpdates: {},
		messageReactions: {},
		messageDeletes: {},
		messageReceipts: {},
		groupUpdates: {}
	}
}

function absorbedChanges(absorbedMessageChanges: AbsorbedMessageChanges, key: string) {
	let changes = absorbedMessageChanges.get(key)
	if (!changes) {
		changes = { update: {}, reactions: [], receipts: [] }
		absorbedMessageChanges.set(key, changes)
	}

	return changes
}

// A newer update for a chat is carried into its queued initial-sync updates, so when the chat
// arrives after a flush, the replay ends on the newest value instead of an older or history one.
// Only settings, the unread count adds up and the last message is handled when the chat arrives.
function supersedePendingChatUpdates(pendingChatUpdates: PendingChatUpdates, chatId: string, update: ChatUpdate) {
	const pending = pendingChatUpdates.get(chatId)
	if (!pending?.length) return

	const latest = pending[pending.length - 1] as Record<string, unknown>
	for (const [field, value] of Object.entries(update)) {
		if (['id', 'unreadCount', 'messages', 'conversationTimestamp', 'conditional'].includes(field)) continue
		for (const queued of pending as Record<string, unknown>[]) {
			if (field in queued) queued[field] = value
		}

		latest[field] = value
	}
}

/** Whether there is nothing to split, as for most statuses */
function isOnePlainUpdate(updates: BaileysEventMap['messages.update']) {
	if (updates.length !== 1) return false
	const { update } = updates[0]!
	return !update.pollAddOption && !update.message?.editedMessage
}

/** Asks whether a chat update still applies, and remembers that its condition got the buffer. */
function isConditionMet(update: ChatUpdate, data: BufferedEventData) {
	shownData.add(data)
	return update.conditional!(data)
}

function append<E extends BufferableEvent>(
	data: BufferedEventData,
	historyCache: Set<string>,
	pendingChatUpdates: PendingChatUpdates,
	absorbedMessageChanges: AbsorbedMessageChanges,
	readChats: ReadChats,
	recoveredMessages: Map<string, WAMessage>,
	event: E,
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	eventData: any,
	logger: ILogger
) {
	switch (event) {
		case 'messaging-history.set':
			// asked for to get the current state, so chats and messages from an earlier sync are sent again
			const isRecentSnapshot = eventData.syncType === proto.HistorySync.HistorySyncType.RECENT_CONVERSATIONS_ON_DEMAND
			for (const chat of eventData.chats as Chat[]) {
				const id = chat.id || ''
				const existingChat = data.historySets.chats[id]
				if (existingChat) {
					existingChat.endOfHistoryTransferType = chat.endOfHistoryTransferType
				}

				if (!existingChat && (isRecentSnapshot || !historyCache.has(id))) {
					data.historySets.chats[id] = chat
					historyCache.add(id)

					absorbingChatUpdate(chat)
				}
			}

			for (const contact of eventData.contacts as Contact[]) {
				const existingContact = data.historySets.contacts[contact.id]
				if (existingContact) {
					Object.assign(existingContact, trimUndefined(contact))
				} else {
					const historyContactId = `c:${contact.id}`
					const hasAnyInfo =
						contact.notify ||
						contact.name ||
						contact.verifiedName ||
						contact.username ||
						contact.lid ||
						contact.phoneNumber
					if (!historyCache.has(historyContactId) || hasAnyInfo) {
						// a contact seen before only adds to what was sent, so don't let `name: undefined` erase a name
						data.historySets.contacts[contact.id] = historyCache.has(historyContactId)
							? (trimUndefined(contact) as Contact)
							: contact
						historyCache.add(historyContactId)
					}
				}

				// A history contact is a newer snapshot than a contact update
				// buffered before it. Absorb that update underneath the
				// snapshot, keeping update-only fields, so a later upsert
				// cannot reapply the older values over the snapshot.
				const historyContact = data.historySets.contacts[contact.id]
				const priorUpdate = data.contactUpdates[contact.id]
				if (historyContact && priorUpdate) {
					delete data.contactUpdates[contact.id]
					Object.assign(historyContact, trimUndefined(priorUpdate), { ...trimUndefined(historyContact) })
				}
			}

			for (const message of eventData.messages as WAMessage[]) {
				const key = stringifyMessageKey(message.key)
				const existingMsg = data.historySets.messages[key]
				// one waiting in messages.upsert goes out there, a second copy would miss its later updates
				const isSeen = isRecentSnapshot ? !!data.messageUpserts[key] : historyCache.has(key)
				if (!existingMsg && !isSeen) {
					data.historySets.messages[key] = message
					historyCache.add(key)
				}
			}

			if (eventData.statuses) {
				for (const post of eventData.statuses as WAMessage[]) {
					const key = `status:${post.key.fromMe ? 'me' : post.key.participant}:${post.key.id}`
					if (historyCache.has(key)) continue
					historyCache.add(key)
					;(data.historySets.statuses ??= []).push(post)
				}
			}

			data.historySets.empty = false
			// a set without a syncType (an imported group history bundle) must not reset the sync state
			const isSyncChunk = eventData.syncType !== undefined && eventData.syncType !== null
			if (isSyncChunk) {
				if (eventData.isLatest !== undefined) historyWithoutIsLatest.delete(data.historySets)
				else if ((data.historySets.syncType ?? null) === null) historyWithoutIsLatest.add(data.historySets)
				data.historySets.syncType = eventData.syncType
			}

			if (eventData.pastParticipants?.length) {
				mergePastParticipants(data.historySets, eventData.pastParticipants)
			}

			if (eventData.lidPnMappings?.length) {
				const merged = (data.historySets.lidPnMappings ??= new Map())
				for (const mapping of eventData.lidPnMappings) {
					const key = `${mapping.lid}:${mapping.pn}`
					// a repeated pair moves to the end, as the last pair of a contact is the current one
					merged.delete(key)
					merged.set(key, mapping)
				}
			}

			if (isSyncChunk) {
				data.historySets.progress = eventData.progress
				data.historySets.chunkOrder = eventData.chunkOrder
				data.historySets.peerDataRequestSessionId = eventData.peerDataRequestSessionId
			}

			data.historySets.isLatest = eventData.isLatest || data.historySets.isLatest

			break
		case 'chats.upsert':
			for (const chat of eventData as Chat[]) {
				const id = chat.id || ''
				let upsert = data.chatUpserts[id]
				if (id && !upsert) {
					upsert = data.historySets.chats[id]
					if (upsert) {
						logger.debug({ chatId: id }, 'absorbed chat upsert in chat set')
					}
				}

				if (upsert) {
					upsert = concatChats(upsert, chat)
				} else {
					upsert = chat
					data.chatUpserts[id] = upsert
				}

				absorbingChatUpdate(upsert)

				if (data.chatDeletes.has(id)) {
					data.chatDeletes.delete(id)
				}
			}

			break
		case 'chats.update':
			for (const update of eventData as ChatUpdate[]) {
				const chatId = update.id!
				const conditionMatches = update.conditional ? isConditionMet(update, data) : true
				if (conditionMatches) {
					delete update.conditional
					supersedePendingChatUpdates(pendingChatUpdates, chatId, update)
					// the chat has been updated, so ignore any existing chat delete
					data.chatDeletes.delete(chatId)

					// if there is an existing upsert, merge the update into it
					const upsert = data.historySets.chats[chatId] || data.chatUpserts[chatId]
					if (upsert) {
						applyChatUpdate(chatId, upsert, update)
					} else {
						// merge the update into the existing update
						const chatUpdate = data.chatUpdates[chatId] || {}
						data.chatUpdates[chatId] = applyChatUpdate(chatId, chatUpdate, update)
					}
				} else if (conditionMatches === undefined) {
					// condition yet to be fulfilled, queue it so later updates for the same chat don't replace it
					const pending = pendingChatUpdates.get(chatId)
					if (pending) {
						pending.push(update)
					} else {
						pendingChatUpdates.set(chatId, [update])
					}
				}
				// otherwise -- condition not met, update is invalid
			}

			break
		case 'chats.delete':
			for (const chatId of eventData as string[]) {
				if (!data.chatDeletes.has(chatId)) {
					data.chatDeletes.add(chatId)
				}

				// remove any prior updates & upserts
				if (data.chatUpdates[chatId]) {
					delete data.chatUpdates[chatId]
				}

				pendingChatUpdates.delete(chatId)
				readChats.delete(chatId)

				if (data.chatUpserts[chatId]) {
					delete data.chatUpserts[chatId]
				}

				if (data.historySets.chats[chatId]) {
					delete data.historySets.chats[chatId]
				}
			}

			break
		case 'contacts.upsert':
			for (const contact of eventData as Contact[]) {
				let upsert = data.contactUpserts[contact.id]
				if (!upsert) {
					upsert = data.historySets.contacts[contact.id]
					if (upsert) {
						logger.debug({ contactId: contact.id }, 'absorbed contact upsert in contact set')
					}
				}

				if (upsert) {
					upsert = Object.assign(upsert, trimUndefined(contact))
				} else {
					upsert = contact
					data.contactUpserts[contact.id] = upsert
				}

				if (data.contactUpdates[contact.id]) {
					// Merge the earlier update into the stored upsert object.
					// Assigning into the update object and discarding it lost
					// update-only fields (for example a saved name). Snapshot
					// the upsert fields first: a fresh upsert is the contact
					// object itself, so reapplying it after the older update
					// would read back the overwritten values.
					const priorUpdate = data.contactUpdates[contact.id]!
					delete data.contactUpdates[contact.id]
					Object.assign(upsert, trimUndefined(priorUpdate), trimUndefined({ ...contact }))
				}
			}

			break
		case 'contacts.update':
			const contactUpdates = eventData as BaileysEventMap['contacts.update']
			for (const update of contactUpdates) {
				const id = update.id!
				// merge into prior upsert
				const upsert = data.historySets.contacts[id] || data.contactUpserts[id]
				if (upsert) {
					Object.assign(upsert, update)
				} else {
					// merge into prior update
					const contactUpdate = data.contactUpdates[id] || {}
					data.contactUpdates[id] = Object.assign(contactUpdate, update)
				}
			}

			break
		case 'messages.upsert':
			const { messages, type } = eventData as BaileysEventMap['messages.upsert']
			for (let message of messages) {
				const key = stringifyMessageKey(message.key)
				let existing = data.messageUpserts[key]?.message
				if (!existing) {
					existing = data.historySets.messages[key]
					if (existing) {
						logger.debug({ messageId: key }, 'absorbed message upsert in message set')
					}
				}

				// a revealed scheduled message carries its scheduled time, not the placeholder's
				const isScheduledReveal =
					!!existing?.message?.conditionalRevealMessage && !message.message?.conditionalRevealMessage
				if (existing && !isScheduledReveal && isFailedCopyOf(existing, message)) {
					message = existing
					absorbedChanges(absorbedMessageChanges, key).keptMessage = existing
				}

				if (existing && !isScheduledReveal) {
					message.messageTimestamp = existing.messageTimestamp
				}

				if (isScheduledReveal) {
					// keep what happened to the placeholder meanwhile, such as a read status
					const changes = { ...absorbedMessageChanges.get(key)?.update }
					delete changes.message
					delete changes.key
					delete changes.messageTimestamp
					applyMessageUpdate(message, changes)
				}

				if (data.messageUpdates[key]) {
					logger.debug('absorbed prior message update in message upsert')
					applyMessageUpdate(message, data.messageUpdates[key].update)
					mergePendingMessageUpdate(
						absorbedChanges(absorbedMessageChanges, key).update,
						data.messageUpdates[key].update
					)
					delete data.messageUpdates[key]
				}

				if (data.historySets.messages[key]) {
					data.historySets.messages[key] = message
				} else {
					data.messageUpserts[key] = {
						message,
						type: type === 'notify' || data.messageUpserts[key]?.type === 'notify' ? 'notify' : type
					}
				}
			}

			break
		case 'messages.update':
			const msgUpdates = eventData as BaileysEventMap['messages.update']
			for (const { key, update } of msgUpdates) {
				const keyStr = stringifyMessageKey(key)
				const existing = data.historySets.messages[keyStr] || data.messageUpserts[keyStr]?.message
				if (existing) {
					applyMessageUpdate(existing, update)
					const changes = absorbedChanges(absorbedMessageChanges, keyStr)
					mergePendingMessageUpdate(changes.update, update)
					// if the message was received & read by us
					// the chat counter must have been incremented
					// so we need to decrement it
					// unless a failed copy came: whether the message was counted, or read before, is not known then
					const isKept = changes.keptMessage === existing
					if (update.status === WAMessageStatus.READ && !key.fromMe && !isKept && !changes.isOffCount) {
						changes.isOffCount = decrementChatReadCounterIfMsgDidUnread(existing)
					}
				} else {
					const recovered = recoveredMessages.get(keyStr)
					// its unread increment can be undone once
					if (
						recovered &&
						update.status === WAMessageStatus.READ &&
						!key.fromMe &&
						decrementChatReadCounterIfMsgDidUnread(recovered)
					) {
						recoveredMessages.delete(keyStr)
					}

					const msgUpdate = data.messageUpdates[keyStr] || { key, update: {} }
					mergePendingMessageUpdate(msgUpdate.update, update)
					data.messageUpdates[keyStr] = msgUpdate
				}
			}

			break
		case 'messages.delete':
			const deleteData = eventData as BaileysEventMap['messages.delete']
			if ('keys' in deleteData) {
				const { keys } = deleteData
				for (const key of keys) {
					const keyStr = stringifyMessageKey(key)
					if (!data.messageDeletes[keyStr]) {
						data.messageDeletes[keyStr] = key
					}

					if (data.messageUpserts[keyStr]) {
						delete data.messageUpserts[keyStr]
					}

					if (data.messageUpdates[keyStr]) {
						delete data.messageUpdates[keyStr]
					}

					absorbedMessageChanges.delete(keyStr)
				}
			} else {
				// TODO: add support
			}

			break
		case 'messages.reaction':
			const reactions = eventData as BaileysEventMap['messages.reaction']
			for (const { key, reaction } of reactions) {
				const keyStr = stringifyMessageKey(key)
				const existing = data.messageUpserts[keyStr]
				if (existing) {
					updateMessageWithReaction(existing.message, reaction)
					absorbedChanges(absorbedMessageChanges, keyStr).reactions.push(reaction)
				} else {
					data.messageReactions[keyStr] = data.messageReactions[keyStr] || { key, reactions: [] }
					updateMessageWithReaction(data.messageReactions[keyStr], reaction)
				}
			}

			break
		case 'message-receipt.update':
			const receipts = eventData as BaileysEventMap['message-receipt.update']
			for (const { key, receipt } of receipts) {
				const keyStr = stringifyMessageKey(key)
				const existing = data.messageUpserts[keyStr]
				if (existing) {
					updateMessageWithReceipt(existing.message, receipt)
					absorbedChanges(absorbedMessageChanges, keyStr).receipts.push(receipt)
				} else {
					data.messageReceipts[keyStr] = data.messageReceipts[keyStr] || { key, userReceipt: [] }
					updateMessageWithReceipt(data.messageReceipts[keyStr], receipt)
				}
			}

			break
		case 'groups.update':
			const groupUpdates = eventData as BaileysEventMap['groups.update']
			for (const update of groupUpdates) {
				const id = update.id!
				const existing = data.groupUpdates[id]
				// later updates win (a buffered suspend then unsuspend ends unsuspended, `desc: undefined`
				// still clears a description); the actor always comes from the latest update, so an
				// earlier author is never attributed to a later change
				data.groupUpdates[id] = existing
					? { ...existing, author: undefined, authorPn: undefined, authorUsername: undefined, ...update }
					: { ...update }
			}

			break
		default:
			throw new Error(`"${event}" cannot be buffered`)
	}

	// App state is the source of truth for a chat's settings, so its updates go on top of what
	// history sync says about the chat: the queued initial-sync ones first, in the order they
	// arrived, then the live ones
	function absorbingChatUpdate(existing: Chat) {
		const chatId = existing.id || ''
		const pending = pendingChatUpdates.get(chatId)
		if (pending) {
			const remaining: ChatUpdate[] = []
			for (const update of pending) {
				const conditionMatches = update.conditional ? isConditionMet(update, data) : true
				if (conditionMatches) {
					delete update.conditional
					logger.debug({ chatId }, 'absorbed chat update in existing chat')
					concatChats(existing, update)
					data.chatDeletes.delete(chatId)
				} else if (conditionMatches === false) {
					logger.debug({ chatId }, 'chat update condition fail, removing')
				} else {
					remaining.push(update)
				}
			}

			if (remaining.length) {
				pendingChatUpdates.set(chatId, remaining)
			} else {
				pendingChatUpdates.delete(chatId)
			}
		}

		const update = data.chatUpdates[chatId]
		if (update) {
			logger.debug({ chatId }, 'absorbed chat update in existing chat')
			if (readChats.has(chatId)) existing.unreadCount = 0
			// history may already have a newer last message than the buffered one
			const olderMessage =
				!!update.conversationTimestamp &&
				!!existing.conversationTimestamp &&
				toNumber(update.conversationTimestamp) < toNumber(existing.conversationTimestamp)
			if (olderMessage) {
				const rest = { ...update }
				delete rest.messages
				delete rest.conversationTimestamp
				keepTimerWatermark(update, rest)
				concatChats(existing, rest)
			} else {
				concatChats(existing, update)
			}

			delete data.chatUpdates[chatId]
		}
	}

	/** Messages add to the unread count of a chat, but a read (0) starts it again */
	function applyChatUpdate<C extends Partial<Chat>>(chatId: string, chat: C, update: ChatUpdate) {
		if (update.unreadCount === 0) {
			chat.unreadCount = 0
			readChats.set(chatId, new Set())
		} else if (update.unreadCount! > 0) {
			// a revealed scheduled message isn't in here, as it was counted when its placeholder came
			for (const { message } of update.messages ?? []) {
				if (message?.key) readChats.get(chatId)?.add(stringifyMessageKey(message.key))
			}
		}

		return concatChats(chat, update)
	}

	function decrementChatReadCounterIfMsgDidUnread(message: WAMessage): boolean {
		// decrement chat unread counter
		// if the message has already been marked read by us
		const chatId = message.key.remoteJid!
		const chat = data.chatUpdates[chatId] || data.chatUpserts[chatId]
		const sinceRead = readChats.get(chatId)
		// the read of the chat already took this message off the count
		if (sinceRead && !sinceRead.has(stringifyMessageKey(message.key))) return false

		if (
			isRealMessage(message) &&
			shouldIncrementChatUnread(message) &&
			typeof chat?.unreadCount === 'number' &&
			chat.unreadCount > 0
		) {
			logger.debug({ chatId: chat.id }, 'decrementing chat counter')
			chat.unreadCount -= 1
			if (chat.unreadCount === 0 && !sinceRead) {
				delete chat.unreadCount
			}

			return true
		}

		return false
	}
}

function consolidateEvents(
	data: BufferedEventData,
	separateUpdates: BaileysEventMap['messages.update'],
	dirtyMask: number
): BaileysEventData | undefined {
	const map: BaileysEventData = {}
	let hasAny = false

	if (dirtyMask & DIRTY_HISTORY && !data.historySets.empty) {
		hasAny = true
		map['messaging-history.set'] = {
			chats: Object.values(data.historySets.chats),
			messages: Object.values(data.historySets.messages),
			contacts: Object.values(data.historySets.contacts),
			...(data.historySets.statuses
				? {
						// some may have expired while the buffer was held
						statuses: data.historySets.statuses
							.filter(post => toNumber(post.messageTimestamp) > unixTimestampSeconds() - STATUS_EXPIRY_SECONDS)
							.sort((a, b) => toNumber(a.messageTimestamp) - toNumber(b.messageTimestamp))
					}
				: {}),
			...(data.historySets.lidPnMappings ? { lidPnMappings: [...data.historySets.lidPnMappings.values()] } : {}),
			pastParticipants: data.historySets.pastParticipants,
			syncType: data.historySets.syncType,
			progress: data.historySets.progress,
			isLatest: historyWithoutIsLatest.has(data.historySets) ? undefined : data.historySets.isLatest,
			chunkOrder: data.historySets.chunkOrder,
			peerDataRequestSessionId: data.historySets.peerDataRequestSessionId
		}
	}

	if (dirtyMask & DIRTY_CHAT_UPSERTS) {
		const chatUpsertList = Object.values(data.chatUpserts)
		if (chatUpsertList.length) {
			hasAny = true
			map['chats.upsert'] = chatUpsertList
		}
	}

	if (dirtyMask & DIRTY_CHAT_UPDATES) {
		const chatUpdateList = Object.values(data.chatUpdates)
		if (chatUpdateList.length) {
			hasAny = true
			map['chats.update'] = chatUpdateList
		}
	}

	if (dirtyMask & DIRTY_CHAT_DELETES && data.chatDeletes.size > 0) {
		hasAny = true
		map['chats.delete'] = Array.from(data.chatDeletes)
	}

	if (dirtyMask & DIRTY_MESSAGE_UPSERTS) {
		const messageUpsertList = Object.values(data.messageUpserts)
		if (messageUpsertList.length) {
			hasAny = true
			map['messages.upsert'] = {
				messages: messageUpsertList.map(m => m.message),
				type: messageUpsertList[0]!.type
			}
		}
	}

	if (separateUpdates.length || dirtyMask & DIRTY_MESSAGE_UPDATES) {
		const messageUpdateList = [...separateUpdates, ...Object.values(data.messageUpdates)]
		if (messageUpdateList.length) {
			hasAny = true
			map['messages.update'] = messageUpdateList
		}
	}

	if (dirtyMask & DIRTY_MESSAGE_DELETES) {
		const messageDeleteList = Object.values(data.messageDeletes)
		if (messageDeleteList.length) {
			hasAny = true
			map['messages.delete'] = { keys: messageDeleteList }
		}
	}

	if (dirtyMask & DIRTY_MESSAGE_REACTIONS) {
		const messageReactionList = Object.values(data.messageReactions).flatMap(({ key, reactions }) =>
			reactions.map(reaction => ({ key, reaction }))
		)
		if (messageReactionList.length) {
			hasAny = true
			map['messages.reaction'] = messageReactionList
		}
	}

	if (dirtyMask & DIRTY_MESSAGE_RECEIPTS) {
		const messageReceiptList = Object.values(data.messageReceipts).flatMap(({ key, userReceipt }) =>
			userReceipt.map(receipt => ({ key, receipt }))
		)
		if (messageReceiptList.length) {
			hasAny = true
			map['message-receipt.update'] = messageReceiptList
		}
	}

	if (dirtyMask & DIRTY_CONTACT_UPSERTS) {
		const contactUpsertList = Object.values(data.contactUpserts)
		if (contactUpsertList.length) {
			hasAny = true
			map['contacts.upsert'] = contactUpsertList
		}
	}

	if (dirtyMask & DIRTY_CONTACT_UPDATES) {
		const contactUpdateList = Object.values(data.contactUpdates)
		if (contactUpdateList.length) {
			hasAny = true
			map['contacts.update'] = contactUpdateList
		}
	}

	if (dirtyMask & DIRTY_GROUP_UPDATES) {
		const groupUpdateList = Object.values(data.groupUpdates)
		if (groupUpdateList.length) {
			hasAny = true
			map['groups.update'] = groupUpdateList
		}
	}

	return hasAny ? map : undefined
}

/** Setting times taken off a buffered chat, kept only to turn away older settings. */
const timerWatermarks = new WeakMap<Partial<Chat>, number>()

function keepTimerWatermark(from: Partial<Chat>, to: Partial<Chat>) {
	const watermark = timerWatermarks.get(from)
	if (watermark) timerWatermarks.set(to, Math.max(watermark, timerWatermarks.get(to) ?? 0))
}

function concatChats<C extends Partial<Chat>>(a: C, b: Partial<Chat>) {
	const source = b
	// Backlog messages may carry older timer settings alongside independent chat updates.
	if (
		b.ephemeralSettingTimestamp !== undefined &&
		b.ephemeralSettingTimestamp !== null &&
		toNumber(b.ephemeralSettingTimestamp) < (toNumber(a.ephemeralSettingTimestamp) || timerWatermarks.get(a) || 0)
	) {
		b = { ...b }
		delete b.ephemeralSettingTimestamp
		delete b.ephemeralExpiration
		delete b.disappearingMode
	}

	// a duration without a setting time belongs to another setting, so it must not inherit this one's time and mode
	if (
		b.ephemeralExpiration !== undefined &&
		(b.ephemeralSettingTimestamp === undefined || b.ephemeralSettingTimestamp === null) &&
		(b.ephemeralExpiration ?? 0) !== (a.ephemeralExpiration ?? 0)
	) {
		if (a.ephemeralSettingTimestamp) timerWatermarks.set(a, toNumber(a.ephemeralSettingTimestamp))
		delete a.ephemeralSettingTimestamp
		delete a.disappearingMode
	}

	if (
		b.unreadCount === null && // neutralize unread counter
		a.unreadCount! < 0
	) {
		a.unreadCount = undefined
		b.unreadCount = undefined
	}

	if (typeof a.unreadCount === 'number' && typeof b.unreadCount === 'number') {
		b = { ...b }
		if (b.unreadCount! >= 0) {
			b.unreadCount = Math.max(b.unreadCount!, 0) + Math.max(a.unreadCount, 0)
		}
	}

	keepTimerWatermark(source, a)
	return Object.assign(a, b)
}

const stringifyMessageKey = (key: WAMessageKey) => `${key.remoteJid},${key.id},${key.fromMe ? '1' : '0'}`
