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
import { getKeyAuthor, toNumber, trimUndefined, unixTimestampSeconds } from './generics'
import type { ILogger } from './logger'
import {
	updateMessageWithEventResponse,
	updateMessageWithPollUpdate,
	updateMessageWithReaction,
	updateMessageWithReceipt
} from './messages'
import { isRealMessage, shouldIncrementChatUnread } from './process-message'

const BUFFERABLE_EVENT = [
	'messaging-history.set',
	'chats.upsert',
	'chats.update',
	'chats.delete',
	'contacts.upsert',
	'contacts.update',
	'messages.upsert',
	'messages.update',
	'messages.delete',
	'messages.reaction',
	'message-receipt.update',
	'groups.update'
] as const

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

type BufferableEvent = (typeof BUFFERABLE_EVENT)[number]

/**
 * A map that contains a list of all events that have been triggered
 *
 * Note, this can contain different type of events
 * this can make processing events extremely efficient -- since everything
 * can be done in a single transaction
 */
type BaileysEventData = Partial<BaileysEventMap>

/** conditional chat updates waiting for their chat, per chat ID in arrival order */
type PendingChatUpdates = Map<string, ChatUpdate[]>

/** updates, reactions and receipts merged into a buffered message, so a recovered copy of it can keep them */
type AbsorbedMessageChanges = Map<string, AbsorbedChanges>
type AbsorbedChanges = { update: Partial<WAMessage>; reactions: proto.IReaction[]; receipts: proto.IUserReceipt[] }

type ReleasedMessages = Map<string, boolean>

/** past participants held for one group, and the keys of those people once the group came a second time */
type HeldPastParticipants = { entry: proto.IPastParticipants; seen?: Set<string> }

/** The groups in the past participants of held history, so adding a chunk doesn't go through all of them. */
const pastParticipantGroups = new WeakMap<BufferedEventData['historySets'], Map<string, HeldPastParticipants>>()

/** events a buffer holds back without merging them */
const SINGLE_EVENTS = new Set<BaileysEvent>(['agent.update', 'chat-assignment.update', 'chats.clear'])

const BUFFERABLE_EVENT_SET = new Set<BaileysEvent>(BUFFERABLE_EVENT)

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
	/**
	 * Sends the held messages, with the changes of all messages sent so far, and goes on holding everything else. A
	 * change of a message that is not known yet still finds it, and arrives after it, as with one `flush()`.
	 *
	 * @returns `true` if the buffer was on, even when it held no messages
	 */
	release(): boolean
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
export const makeEventBuffer = (logger: ILogger): BaileysBufferableEventEmitter => {
	const ev = new EventEmitter()
	const historyCache = new Set<string>()

	let data = makeBufferData()
	// Initial-sync app state updates (pin, mute, archive, read) for chats history sync hasn't delivered yet.
	// Kept per chat in arrival order and across flushes, and applied on top of the chat once it arrives.
	const pendingChatUpdates: PendingChatUpdates = new Map()
	let absorbedMessageChanges: AbsorbedMessageChanges = new Map()
	// messages that added to the unread counts held here, by key. Reading one takes that back, once
	const unreadMessages = new Set<string>()
	// messages that `release()` handed over, by key, and whether each was a scheduled one that is not revealed yet
	const releasedMessages: ReleasedMessages = new Map()
	// their changes that `release()` handed over too. If the message comes again, they have to follow it again
	let sentChanges = makeBufferData()
	let sentSeparateUpdates: BaileysEventMap['messages.update'] = []
	// Whether `release()` sends messages right now. Those have left the buffer already, what is in it was not sent yet.
	let isReleasing = false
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
	// Whether buffered messages go out right now because one of another type came. They leave the buffer only after that,
	// so if a listener throws, the others still get them with the next flush.
	let isSendingHeldMessages = false
	// whether `singleEvents` has a cleared chat
	let isClearHeld = false
	let isBuffering = false
	let bufferTimeout: NodeJS.Timeout | null = null
	let flushPendingTimeout: NodeJS.Timeout | null = null // Add a specific timer for the debounced flush to prevent leak
	let bufferCount = 0
	const MAX_HISTORY_CACHE_SIZE = 10000 // Limit the history cache size to prevent memory bloat
	const BUFFER_TIMEOUT_MS = 30000 // 30 seconds

	// take the generic event and fire it as a baileys event
	ev.on('event', (map: BaileysEventData) => {
		for (const event in map) {
			ev.emit(event, map[event as keyof BaileysEventMap])
		}
	})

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
					flush()
				}
			}, BUFFER_TIMEOUT_MS)
		}

		// Always increment count when requested
		bufferCount++
	}

	function flush() {
		if (!isBuffering) {
			return false
		}

		logger.debug({ bufferCount }, 'Flushing event buffer')
		isBuffering = false
		bufferCount = 0

		// Clear timeout
		if (bufferTimeout) {
			clearTimeout(bufferTimeout)
			bufferTimeout = null
		}

		if (flushPendingTimeout) {
			clearTimeout(flushPendingTimeout)
			flushPendingTimeout = null
		}

		// Clear history cache if it exceeds the max size
		if (historyCache.size > MAX_HISTORY_CACHE_SIZE) {
			logger.debug({ cacheSize: historyCache.size }, 'Clearing history cache')
			historyCache.clear()
		}

		const newData = makeBufferData()
		let conditionalChatUpdatesLeft = 0
		for (const updates of pendingChatUpdates.values()) {
			conditionalChatUpdatesLeft += updates.length
		}

		const pendingSingleEvents = singleEvents
		singleEvents = []
		isClearHeld = false
		const pendingSeparateUpdates = separateUpdates
		separateUpdates = []

		const consolidatedData = consolidateEvents(data, pendingSeparateUpdates)

		// Swap `data` to the new (empty) buffer BEFORE invoking the
		// synchronous `ev.emit`. EventEmitter listeners run synchronously
		// inside `emit`; if a listener re-enters `buffer() + emit(...)`, the
		// re-entrant event must land in the NEW buffer instead of the
		// about-to-be-overwritten old one. Previously this swap happened
		// AFTER the emit, opening a silent lost-event window.
		data = newData
		absorbedMessageChanges = new Map()
		unreadMessages.clear()
		releasedMessages.clear()
		sentChanges = makeBufferData()
		sentSeparateUpdates = []

		if (Object.keys(consolidatedData).length) {
			ev.emit('event', consolidatedData)
		}

		for (const update of pendingSingleEvents) ev.emit('event', update)

		logger.trace({ conditionalChatUpdatesLeft }, 'released buffered events')

		return true
	}

	function release() {
		if (!isBuffering) {
			return false
		}

		// A listener of these messages called this. They are on their way already, and what came since goes out after them
		if (isSendingHeldMessages || isReleasing) return true

		const part = makeBufferData()
		for (const [key, held] of Object.entries(data.messageUpserts)) {
			// `flush()` deletes chats before it adds messages, so what came after a held delete isn't deleted with the chat.
			// All that came after it waits too: messages keep their order
			if (data.chatDeletes.has(held.message.key.remoteJid!)) break
			part.messageUpserts[key] = held
			releasedMessages.set(key, !!held.message.message?.conditionalRevealMessage)
			delete data.messageUpserts[key]
		}

		// not while another copy of the message is held, they have to come after it
		const isDue = (key: string) =>
			releasedMessages.has(key) && !data.messageUpserts[key] && !data.historySets.messages[key]
		for (const key of new Set(MESSAGE_CHANGES.flatMap(kind => Object.keys(data[kind])))) {
			if (!isDue(key)) continue
			addMessageChanges(part, data, key)
			addMessageChanges(sentChanges, data, key)
			dropMessageChanges(data, key)
		}

		const separate = separateUpdates.filter(({ key }) => isDue(stringifyMessageKey(key)))
		separateUpdates = separateUpdates.filter(update => !separate.includes(update))
		sentSeparateUpdates.push(...separate)

		const events = consolidateEvents(part, separate)
		if (Object.keys(events).length) {
			isReleasing = true
			try {
				ev.emit('event', events)
			} finally {
				isReleasing = false
			}
		}

		return true
	}

	/** Holds the changes of a message again that were sent, as another copy of it is on its way to the app */
	function takeBackChanges(key: string) {
		if (!releasedMessages.has(key)) return
		addMessageChanges(sentChanges, data, key)
		dropMessageChanges(data, key)
		addMessageChanges(data, sentChanges, key)
		dropMessageChanges(sentChanges, key)
		const isOfMessage = (update: { key: WAMessageKey }) => stringifyMessageKey(update.key) === key
		separateUpdates = [...sentSeparateUpdates.filter(isOfMessage), ...separateUpdates]
		sentSeparateUpdates = sentSeparateUpdates.filter(update => !isOfMessage(update))
	}

	return {
		process(handler) {
			const listener = async (map: BaileysEventData) => {
				await handler(map)
			}

			ev.on('event', listener)
			return () => {
				ev.off('event', listener)
			}
		},
		emit<T extends BaileysEvent>(event: BaileysEvent, evData: BaileysEventMap[T]) {
			if (event === 'messages.upsert' || event === 'messaging-history.set') {
				const { messages } = evData as BaileysEventMap['messages.upsert' | 'messaging-history.set']
				for (const { key } of releasedMessages.size ? messages : []) takeBackChanges(stringifyMessageKey(key))
			}

			// Messages the phone sent back for a request (placeholder resend) carry its requestId. They go out
			// at once as their own event, so they keep the requestId and never mix with buffered messages.
			// They never added to the unread count, so nothing buffered needs them later.
			if (event === 'messages.upsert' && (evData as BaileysEventMap['messages.upsert']).requestId) {
				for (const message of (evData as BaileysEventMap['messages.upsert']).messages) {
					const key = stringifyMessageKey(message.key)
					// keep what reached the buffered placeholder after it, but not its own content
					const absorbed = absorbedMessageChanges.get(key)
					if (absorbed) {
						applyAbsorbedChanges(message, absorbed)
						absorbedMessageChanges.delete(key)
					}

					// an update still waiting for the message (e.g. a revoke) is newer, so it goes last
					const pendingUpdate = data.messageUpdates[key]
					if (pendingUpdate) {
						applyMessageUpdate(message, pendingUpdate.update)
						delete data.messageUpdates[key]
					}

					// the buffered placeholder is superseded, don't deliver it after the recovered message.
					// Its unread increment stays, now for the recovered message, so a read of it must still undo that.
					if (data.messageUpserts[key]) {
						if (countsAsUnread(message)) unreadMessages.add(key)
						delete data.messageUpserts[key]
					}

					delete data.historySets.messages[key]
				}

				return ev.emit('event', { [event]: evData })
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
							ev.emit('event', {
								'messages.upsert': {
									messages: existingUpserts.map(m => m.message),
									type: bufferedType
								}
							})
						} finally {
							isSendingHeldMessages = false
						}

						// Clear the message upserts from the buffer
						data.messageUpserts = {}
						// the app has them now, as after `release()`. Not if a listener flushed: then nothing is held any more
						for (const { message } of isBuffering ? existingUpserts : []) {
							releasedMessages.set(stringifyMessageKey(message.key), !!message.message?.conditionalRevealMessage)
						}
					}

					lastUpsertType = type
				}
			}

			// A clear can keep starred messages, so a star changed after it must not be delivered before it.
			const isStarAfterClear =
				event === 'messages.update' &&
				isClearHeld &&
				(evData as BaileysEventMap['messages.update']).some(({ update }) => typeof update.starred === 'boolean')
			if (isBuffering && (SINGLE_EVENTS.has(event) || isStarAfterClear)) {
				singleEvents.push({ [event]: evData })
				isClearHeld ||= event === 'chats.clear'
				return true
			}

			if (isBuffering && event === 'messages.delete' && 'keys' in (evData as BaileysEventMap['messages.delete'])) {
				const { keys } = evData as { keys: WAMessageKey[] }
				const deleted = new Set(keys.map(stringifyMessageKey))
				separateUpdates = separateUpdates.filter(({ key }) => !deleted.has(stringifyMessageKey(key)))
			}

			if (isBuffering && event === 'messages.update') {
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

				append(
					data,
					historyCache,
					pendingChatUpdates,
					absorbedMessageChanges,
					unreadMessages,
					releasedMessages,
					'messages.update',
					rest,
					logger
				)
				return true
			}

			if (isBuffering && BUFFERABLE_EVENT_SET.has(event)) {
				append(
					data,
					historyCache,
					pendingChatUpdates,
					absorbedMessageChanges,
					unreadMessages,
					releasedMessages,
					event as BufferableEvent,
					evData,
					logger
				)
				return true
			}

			return ev.emit('event', { [event]: evData })
		},
		isBuffering() {
			return isBuffering
		},
		buffer,
		flush,
		release,
		createBufferedFunction(work) {
			return async (...args) => {
				buffer()
				try {
					const result = await work(...args)
					// If this is the only buffer, flush after a small delay
					if (bufferCount === 1) {
						setTimeout(() => {
							if (isBuffering && bufferCount === 1) {
								flush()
							}
						}, 100) // Small delay to allow nested buffers
					}

					return result
				} catch (error) {
					throw error
				} finally {
					bufferCount = Math.max(0, bufferCount - 1)
					if (bufferCount === 0) {
						// Only schedule ONE timeout, not 10,000
						if (!flushPendingTimeout) {
							flushPendingTimeout = setTimeout(flush, 100)
						}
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
			separateUpdates = []
			absorbedMessageChanges = new Map()
			unreadMessages.clear()
			releasedMessages.clear()
			isBuffering = false
			bufferCount = 0
			// Remove all listeners
			ev.removeAllListeners()
			logger.debug('Event buffer destroyed')
		}
	}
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

function append<E extends BufferableEvent>(
	data: BufferedEventData,
	historyCache: Set<string>,
	pendingChatUpdates: PendingChatUpdates,
	absorbedMessageChanges: AbsorbedMessageChanges,
	unreadMessages: Set<string>,
	releasedMessages: ReleasedMessages,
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
					// the app was sent the message with these changes, so this copy must not undo them
					if (releasedMessages.has(key)) applyAbsorbedChanges(message, absorbedMessageChanges.get(key))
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
				const conditionMatches = update.conditional ? update.conditional(data) : true
				if (conditionMatches) {
					delete update.conditional
					supersedePendingChatUpdates(chatId, update)

					// if there is an existing upsert, merge the update into it
					const upsert = data.historySets.chats[chatId] || data.chatUpserts[chatId]
					if (upsert) {
						concatChats(upsert, update)
					} else {
						// merge the update into the existing update
						const chatUpdate = data.chatUpdates[chatId] || {}
						data.chatUpdates[chatId] = concatChats(chatUpdate, update)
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

				// if the chat has been updated
				// ignore any existing chat delete
				if (data.chatDeletes.has(chatId)) {
					data.chatDeletes.delete(chatId)
				}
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
			for (const message of messages) {
				const key = stringifyMessageKey(message.key)
				let existing = data.messageUpserts[key]?.message
				if (!existing) {
					existing = data.historySets.messages[key]
					if (existing) {
						logger.debug({ messageId: key }, 'absorbed message upsert in message set')
					}
				}

				if (countsAsUnread(message)) unreadMessages.add(key)

				// a revealed scheduled message carries its scheduled time, not the placeholder's
				const isScheduledReveal =
					(!!existing?.message?.conditionalRevealMessage || !!releasedMessages.get(key)) &&
					!message.message?.conditionalRevealMessage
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
					mergePendingMessageUpdate(absorbedChanges(key).update, data.messageUpdates[key].update)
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
				if (update.status === WAMessageStatus.READ && !key.fromMe && unreadMessages.delete(keyStr)) {
					decrementChatReadCounter(key.remoteJid!)
				}

				const existing = data.historySets.messages[keyStr] || data.messageUpserts[keyStr]?.message
				if (existing) {
					applyMessageUpdate(existing, update)
					mergePendingMessageUpdate(absorbedChanges(keyStr).update, update)
				}

				// an app that was sent the message already may skip the copy in the history
				if (!existing || (releasedMessages.has(keyStr) && !data.messageUpserts[keyStr])) {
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
					absorbedChanges(keyStr).reactions.push(reaction)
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
					absorbedChanges(keyStr).receipts.push(receipt)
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

	function absorbedChanges(key: string) {
		let changes = absorbedMessageChanges.get(key)
		if (!changes) {
			changes = { update: {}, reactions: [], receipts: [] }
			absorbedMessageChanges.set(key, changes)
		}

		return changes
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
				const conditionMatches = update.conditional ? update.conditional(data) : true
				if (conditionMatches) {
					delete update.conditional
					logger.debug({ chatId }, 'absorbed chat update in existing chat')
					concatChats(existing, update)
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

	// A newer update for a chat is carried into its queued initial-sync updates, so when the chat
	// arrives after a flush, the replay ends on the newest value instead of an older or history one.
	// Only settings, the unread count adds up and the last message is handled when the chat arrives.
	function supersedePendingChatUpdates(chatId: string, update: ChatUpdate) {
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

	function decrementChatReadCounter(chatId: string) {
		const chat = data.chatUpdates[chatId] || data.chatUpserts[chatId]
		if (typeof chat?.unreadCount === 'number' && chat.unreadCount > 0) {
			logger.debug({ chatId: chat.id }, 'decrementing chat counter')
			chat.unreadCount -= 1
			if (chat.unreadCount === 0) {
				delete chat.unreadCount
			}
		}
	}
}

/** what changes a message that isn't held any more */
const MESSAGE_CHANGES = ['messageUpdates', 'messageDeletes', 'messageReactions', 'messageReceipts'] as const

/** Adds the changes of one message in `later` to the older ones in `data`. */
function addMessageChanges(data: BufferedEventData, later: BufferedEventData, id: string) {
	const { [id]: change } = later.messageUpdates
	if (change) {
		const update = { ...data.messageUpdates[id]?.update }
		mergePendingMessageUpdate(update, change.update)
		data.messageUpdates[id] = { key: change.key, update }
	}

	const { [id]: deleted } = later.messageDeletes
	if (deleted) data.messageDeletes[id] = deleted
	const { [id]: reacted } = later.messageReactions
	if (reacted) {
		const reactions = [...(data.messageReactions[id]?.reactions || []), ...reacted.reactions]
		data.messageReactions[id] = { key: reacted.key, reactions }
	}

	const { [id]: received } = later.messageReceipts
	if (received) {
		const userReceipt = [...(data.messageReceipts[id]?.userReceipt || []), ...received.userReceipt]
		data.messageReceipts[id] = { key: received.key, userReceipt }
	}
}

function applyAbsorbedChanges(message: WAMessage, absorbed?: AbsorbedChanges) {
	if (!absorbed) return
	applyMessageUpdate(message, absorbed.update)
	for (const reaction of absorbed.reactions) updateMessageWithReaction(message, reaction)
	for (const receipt of absorbed.receipts) updateMessageWithReceipt(message, receipt)
}

function dropMessageChanges(data: BufferedEventData, id: string) {
	for (const kind of MESSAGE_CHANGES) delete data[kind][id]
}

function consolidateEvents(data: BufferedEventData, separateUpdates: BaileysEventMap['messages.update'] = []) {
	const map: BaileysEventData = {}

	if (!data.historySets.empty) {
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
			isLatest: data.historySets.isLatest,
			chunkOrder: data.historySets.chunkOrder,
			peerDataRequestSessionId: data.historySets.peerDataRequestSessionId
		}
	}

	const chatUpsertList = Object.values(data.chatUpserts)
	if (chatUpsertList.length) {
		map['chats.upsert'] = chatUpsertList
	}

	const chatUpdateList = Object.values(data.chatUpdates)
	if (chatUpdateList.length) {
		map['chats.update'] = chatUpdateList
	}

	const chatDeleteList = Array.from(data.chatDeletes)
	if (chatDeleteList.length) {
		map['chats.delete'] = chatDeleteList
	}

	const messageUpsertList = Object.values(data.messageUpserts)
	if (messageUpsertList.length) {
		const type = messageUpsertList[0]!.type
		map['messages.upsert'] = {
			messages: messageUpsertList.map(m => m.message),
			type
		}
	}

	const messageUpdateList = [...separateUpdates, ...Object.values(data.messageUpdates)]
	if (messageUpdateList.length) {
		map['messages.update'] = messageUpdateList
	}

	const messageDeleteList = Object.values(data.messageDeletes)
	if (messageDeleteList.length) {
		map['messages.delete'] = { keys: messageDeleteList }
	}

	const messageReactionList = Object.values(data.messageReactions).flatMap(({ key, reactions }) =>
		reactions.flatMap(reaction => ({ key, reaction }))
	)
	if (messageReactionList.length) {
		map['messages.reaction'] = messageReactionList
	}

	const messageReceiptList = Object.values(data.messageReceipts).flatMap(({ key, userReceipt }) =>
		userReceipt.flatMap(receipt => ({ key, receipt }))
	)
	if (messageReceiptList.length) {
		map['message-receipt.update'] = messageReceiptList
	}

	const contactUpsertList = Object.values(data.contactUpserts)
	if (contactUpsertList.length) {
		map['contacts.upsert'] = contactUpsertList
	}

	const contactUpdateList = Object.values(data.contactUpdates)
	if (contactUpdateList.length) {
		map['contacts.update'] = contactUpdateList
	}

	const groupUpdateList = Object.values(data.groupUpdates)
	if (groupUpdateList.length) {
		map['groups.update'] = groupUpdateList
	}

	return map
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

const countsAsUnread = (message: WAMessage) => isRealMessage(message) && shouldIncrementChatUnread(message)

const stringifyMessageKey = (key: WAMessageKey) => `${key.remoteJid},${key.id},${key.fromMe ? '1' : '0'}`
