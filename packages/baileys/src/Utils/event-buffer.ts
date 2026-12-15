import EventEmitter from 'events'
import type { proto } from 'protococktail'
import type {
	BaileysEvent,
	BaileysEventEmitter,
	BaileysEventMap,
	BufferedEventData,
	Chat,
	ChatUpdate,
	Contact,
	WAMessage,
	WAMessageKey
} from '../Types'
import { WAMessageStatus } from '../Types'
import { jidNormalizedUser } from '../WABinary'
import { trimUndefined } from './generics'
import type { ILogger } from './logger'
import { updateMessageWithReaction, updateMessageWithReceipt } from './messages'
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

type BufferableEvent = (typeof BUFFERABLE_EVENT)[number]

/**
 * A map that contains a list of all events that have been triggered
 *
 * Note, this can contain different type of events
 * this can make processing events extremely efficient -- since everything
 * can be done in a single transaction
 */
type BaileysEventData = Partial<BaileysEventMap>

const BUFFERABLE_EVENT_SET = new Set<BaileysEvent>(BUFFERABLE_EVENT)

type BaileysBufferableEventEmitter = BaileysEventEmitter & {
	/** Use to process events in a batch */
	process(handler: (events: BaileysEventData) => void | Promise<void>): () => void
	/**
	 * starts buffering events, call flush() to release them
	 * */
	buffer(): void
	/** buffers all events till the promise completes */
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	createBufferedFunction<A extends any[], T>(work: (...args: A) => Promise<T>): (...args: A) => Promise<T>
	/**
	 * flushes all buffered events
	 * @returns returns true if the flush actually happened, otherwise false
	 */
	flush(): boolean
	/** is there an ongoing buffer */
	isBuffering(): boolean
	/** destroy the event buffer, clearing all resources */
	destroy(): void
}

/**
 * The event buffer logically consolidates different events into a single event
 * making the data processing more efficient.
 */
export const makeEventBuffer = (logger: ILogger): BaileysBufferableEventEmitter => {
	const ev = new EventEmitter()
	const historyCache = new Set<string>()

	let data = makeBufferData()
	// Chat updates in arrival order, so a chat that arrives later (e.g. in history sync) gets them
	// replayed in that order, whichever JID (PN or LID) each one used.
	const chatUpdateState = makeChatUpdateState()
	const pendingConditionalChatUpdates = chatUpdateState.pending
	// These are single updates. Preserve every transfer in order across a buffered sync.
	let assignmentEvents: BaileysEventData[] = []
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
		const chatUpdates = Object.values(data.chatUpdates)
		let conditionalChatUpdatesLeft = 0
		for (const update of chatUpdates) {
			if (update.conditional) {
				conditionalChatUpdatesLeft += 1
				newData.chatUpdates[update.id!] = update
				delete data.chatUpdates[update.id!]
			}
		}

		for (const updates of pendingConditionalChatUpdates.values()) {
			conditionalChatUpdatesLeft += updates.length
		}

		carryFlushedChatUpdates(chatUpdateState)

		const consolidatedData = consolidateEvents(data)
		const pendingAssignments = assignmentEvents
		assignmentEvents = []

		// M6 fix: swap `data` to the new (empty) buffer BEFORE invoking the
		// synchronous `ev.emit`. EventEmitter listeners run synchronously
		// inside `emit`; if a listener re-enters `buffer() + emit(...)`, the
		// re-entrant event must land in the NEW buffer instead of the
		// about-to-be-overwritten old one. Previously this swap happened
		// AFTER the emit, opening a silent lost-event window.
		data = newData

		if (Object.keys(consolidatedData).length) {
			ev.emit('event', consolidatedData)
		}

		for (const update of pendingAssignments) ev.emit('event', update)

		logger.trace({ conditionalChatUpdatesLeft }, 'released buffered events')

		return true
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
			// Check if this is a messages.upsert with a different type than what's buffered
			// If so, flush the buffered messages first to avoid type overshadowing
			if (event === 'messages.upsert') {
				const { type } = evData as BaileysEventMap['messages.upsert']
				const existingUpserts = Object.values(data.messageUpserts)
				if (existingUpserts.length > 0) {
					const bufferedType = existingUpserts[0]!.type
					if (bufferedType !== type) {
						logger.debug({ bufferedType, newType: type }, 'messages.upsert type mismatch, emitting buffered messages')
						// Emit the buffered messages with their correct type
						ev.emit('event', {
							'messages.upsert': {
								messages: existingUpserts.map(m => m.message),
								type: bufferedType
							}
						})
						// Clear the message upserts from the buffer
						data.messageUpserts = {}
					}
				}
			}

			if (isBuffering && (event === 'agent.update' || event === 'chat-assignment.update')) {
				assignmentEvents.push({ [event]: evData })
				return true
			}

			if (isBuffering && BUFFERABLE_EVENT_SET.has(event)) {
				append(data, historyCache, chatUpdateState, event as BufferableEvent, evData, logger)
				return true
			}

			return ev.emit('event', { [event]: evData })
		},
		isBuffering() {
			return isBuffering
		},
		buffer,
		flush,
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
			pendingConditionalChatUpdates.clear()
			chatUpdateState.log.clear()
			chatUpdateState.flushed.clear()
			assignmentEvents = []
			// Reset buffer data
			data = makeBufferData()
			isBuffering = false
			bufferCount = 0
			// Remove all listeners
			ev.removeAllListeners()
			logger.debug('Event buffer destroyed')
		}
	}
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
	chatUpdateState: ChatUpdateState,
	event: E,
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	eventData: any,
	logger: ILogger
) {
	switch (event) {
		case 'messaging-history.set':
			for (const chat of eventData.chats as Chat[]) {
				const id = chat.id || ''
				const existingChat = data.historySets.chats[id]
				if (existingChat) {
					existingChat.endOfHistoryTransferType = chat.endOfHistoryTransferType
				}

				if (!existingChat && !historyCache.has(id)) {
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
					const hasAnyName = contact.notify || contact.name || contact.verifiedName
					if (!historyCache.has(historyContactId) || hasAnyName) {
						data.historySets.contacts[contact.id] = contact
						historyCache.add(historyContactId)
					}
				}
			}

			for (const message of eventData.messages as WAMessage[]) {
				const key = stringifyMessageKey(message.key)
				const existingMsg = data.historySets.messages[key]
				if (!existingMsg && !historyCache.has(key)) {
					data.historySets.messages[key] = message
					historyCache.add(key)
				}
			}

			data.historySets.empty = false
			// a set without a syncType (an imported group history bundle) must not reset the sync state
			const isSyncChunk = eventData.syncType !== undefined && eventData.syncType !== null
			if (isSyncChunk) {
				data.historySets.syncType = eventData.syncType
			}

			if (eventData.pastParticipants?.length) {
				const merged = new Map<string, proto.IPastParticipants>()
				const sigOf = (p: proto.IPastParticipant) => `${p.userJid || ''}:${p.leaveTs || ''}:${p.leaveReason || ''}`
				const ingest = (entry: proto.IPastParticipants) => {
					const key = entry.groupJid ?? JSON.stringify(entry)
					const existing = merged.get(key)
					if (!existing) {
						merged.set(key, { ...entry, pastParticipants: [...(entry.pastParticipants || [])] })
						return
					}

					const seen = new Set((existing.pastParticipants || []).map(sigOf))
					for (const p of entry.pastParticipants || []) {
						const sig = sigOf(p)
						if (!seen.has(sig)) {
							existing.pastParticipants!.push(p)
							seen.add(sig)
						}
					}
				}

				for (const entry of data.historySets.pastParticipants || []) ingest(entry)
				for (const entry of eventData.pastParticipants) ingest(entry)

				data.historySets.pastParticipants = [...merged.values()]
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
				const seq = chatUpdateState.nextSeq++
				const conditionMatches = update.conditional ? update.conditional(data) : true
				if (conditionMatches) {
					delete update.conditional

					// if there is an existing upsert, merge the update into it
					const upsert = findBufferedChat(data, chatId)
					if (upsert) {
						applyChatUpdate(upsert, { ...update })
					} else {
						// merge the update into the existing update, and keep it to replay if the chat arrives later
						logChatUpdate(chatUpdateState, chatId, { seq, update: { ...update } })
						const chatUpdate = data.chatUpdates[chatId] || {}
						data.chatUpdates[chatId] = concatChats(chatUpdate, update)
					}
				} else if (conditionMatches === undefined) {
					// condition yet to be fulfilled — queue so multiple actions for the same chat do not overwrite each other
					const key = jidNormalizedUser(chatId) || chatId
					const pending = chatUpdateState.pending.get(key)
					if (pending) {
						pending.push({ update, seq })
					} else {
						chatUpdateState.pending.set(key, [{ update, seq }])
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

				chatUpdateState.log.delete(chatId)
				chatUpdateState.pending.delete(jidNormalizedUser(chatId) || chatId)
				chatUpdateState.flushed.delete(jidNormalizedUser(chatId) || chatId)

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
					upsert = Object.assign(data.contactUpdates[contact.id]!, trimUndefined(contact)) as Contact
					delete data.contactUpdates[contact.id]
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

				if (existing) {
					message.messageTimestamp = existing.messageTimestamp
				}

				if (data.messageUpdates[key]) {
					logger.debug('absorbed prior message update in message upsert')
					Object.assign(message, data.messageUpdates[key].update)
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
					Object.assign(existing, update)
					// if the message was received & read by us
					// the chat counter must have been incremented
					// so we need to decrement it
					if (update.status === WAMessageStatus.READ && !key.fromMe) {
						decrementChatReadCounterIfMsgDidUnread(existing)
					}
				} else {
					const msgUpdate = data.messageUpdates[keyStr] || { key, update: {} }
					Object.assign(msgUpdate.update, update)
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
				const groupUpdate = data.groupUpdates[id] || {}
				if (!data.groupUpdates[id]) {
					data.groupUpdates[id] = Object.assign(groupUpdate, update)
				}
			}

			break
		default:
			throw new Error(`"${event}" cannot be buffered`)
	}

	function absorbingChatUpdate(existing: Chat) {
		const chatId = existing.id || ''
		const keys = new Set<string>(chatId ? [chatId, ...getChatAliases(existing)] : getChatAliases(existing))
		const replay: ChatUpdateEntry[] = []

		for (const key of keys) {
			// plain updates of this buffer, kept in arrival order next to their merged record
			if (data.chatUpdates[key]) {
				const logged = chatUpdateState.log.get(key)
				replay.push(...(logged?.length ? logged : [{ seq: -1, update: data.chatUpdates[key]! }]))
				delete data.chatUpdates[key]
				chatUpdateState.log.delete(key)
			}

			// plain updates already flushed while conditional ones were still waiting
			const flushed = chatUpdateState.flushed.get(key)
			if (flushed) {
				for (const [field, { value, seq }] of flushed) {
					replay.push({ seq, update: { id: key, [field]: value } })
				}

				chatUpdateState.flushed.delete(key)
			}

			const pending = chatUpdateState.pending.get(key)
			if (pending?.length) {
				const remaining: ChatUpdateEntry[] = []
				for (const entry of pending) {
					const conditionMatches = entry.update!.conditional ? entry.update!.conditional(data) : true
					if (conditionMatches) {
						delete entry.update!.conditional
						replay.push(entry)
					} else if (conditionMatches === false) {
						logger.debug({ chatId }, 'chat update condition fail, removing')
					} else {
						remaining.push(entry)
					}
				}

				if (remaining.length) {
					chatUpdateState.pending.set(key, remaining)
				} else {
					chatUpdateState.pending.delete(key)
				}
			}
		}

		if (!chatUpdateState.pending.size) {
			chatUpdateState.flushed.clear()
		}

		// replay in the order they arrived, across PN and LID, with the usual merge rules
		replay.sort((a, b) => a.seq - b.seq)
		for (const entry of replay) {
			logger.debug({ chatId }, 'absorbed chat update in existing chat')
			if (entry.decrement) {
				decrementUnread(existing)
			} else {
				applyChatUpdate(existing, { ...entry.update! })
			}
		}
	}

	function decrementChatReadCounterIfMsgDidUnread(message: WAMessage) {
		// decrement chat unread counter
		// if the message has already been marked read by us
		const chatId = message.key.remoteJid!
		const chat = data.chatUpdates[chatId] || data.chatUpserts[chatId]
		if (isRealMessage(message) && shouldIncrementChatUnread(message) && decrementUnread(chat)) {
			logger.debug({ chatId: chat!.id }, 'decrementing chat counter')
			if (chat === data.chatUpdates[chatId]) {
				// replayed with the other updates if the chat arrives later in this buffer
				logChatUpdate(chatUpdateState, chatId, { seq: chatUpdateState.nextSeq++, decrement: true })
			}
		}
	}
}

function consolidateEvents(data: BufferedEventData) {
	const map: BaileysEventData = {}

	if (!data.historySets.empty) {
		map['messaging-history.set'] = {
			chats: Object.values(data.historySets.chats),
			messages: Object.values(data.historySets.messages),
			contacts: Object.values(data.historySets.contacts),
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

	const messageUpdateList = Object.values(data.messageUpdates)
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

type ChatUpdateEntry = {
	seq: number
	update?: ChatUpdate
	/** a read receipt took one off the unread count */
	decrement?: true
}

type ChatUpdateState = {
	/** arrival order of chat updates */
	nextSeq: number
	/** conditional updates waiting for their chat, keyed by normalized JID */
	pending: Map<string, ChatUpdateEntry[]>
	/** plain updates merged into this buffer's chatUpdates, by chat ID */
	log: Map<string, ChatUpdateEntry[]>
	/**
	 * the newest value of each field from plain updates already flushed, by normalized JID.
	 * Kept only while conditional updates still wait, so an older one can't undo a newer flushed one.
	 */
	flushed: Map<string, Map<string, { value: unknown; seq: number }>>
}

const makeChatUpdateState = (): ChatUpdateState => ({
	nextSeq: 0,
	pending: new Map(),
	log: new Map(),
	flushed: new Map()
})

function logChatUpdate(state: ChatUpdateState, chatId: string, entry: ChatUpdateEntry) {
	const logged = state.log.get(chatId)
	if (logged) {
		logged.push(entry)
	} else {
		state.log.set(chatId, [entry])
	}
}

function carryFlushedChatUpdates(state: ChatUpdateState) {
	if (state.pending.size) {
		for (const [chatId, entries] of state.log) {
			const key = jidNormalizedUser(chatId) || chatId
			const fields = state.flushed.get(key) || new Map<string, { value: unknown; seq: number }>()
			for (const entry of entries) {
				carryFlushedFields(fields, entry)
			}

			if (fields.size) {
				state.flushed.set(key, fields)
			}
		}
	} else {
		state.flushed.clear()
	}

	state.log.clear()
}

function carryFlushedFields(fields: Map<string, { value: unknown; seq: number }>, { seq, update }: ChatUpdateEntry) {
	for (const [field, value] of Object.entries(update || {})) {
		if (field === 'id' || field === 'conditional') {
			continue
		}

		// a positive unread count adds to the chat's own count and was already emitted,
		// it also supersedes an earlier read/unread marker; markers (-1, 0, null) replace it
		if (field === 'unreadCount' && typeof value === 'number' && value > 0) {
			fields.delete(field)
		} else {
			fields.set(field, { value, seq })
		}
	}
}

function decrementUnread(chat: Partial<Chat> | undefined) {
	if (typeof chat?.unreadCount !== 'number' || chat.unreadCount <= 0) {
		return false
	}

	chat.unreadCount -= 1
	if (chat.unreadCount === 0) {
		delete chat.unreadCount
	}

	return true
}

function getChatAliases(chat: Chat): string[] {
	const aliases: string[] = []
	for (const candidate of [chat.id, chat.pnJid, chat.lidJid, chat.accountLid]) {
		if (!candidate) continue
		const normalized = jidNormalizedUser(candidate)
		if (normalized && !aliases.includes(normalized)) {
			aliases.push(normalized)
		}
	}

	return aliases
}

function findBufferedChat(data: BufferedEventData, chatId: string): Chat | undefined {
	const direct = data.historySets.chats[chatId] || data.chatUpserts[chatId]
	if (direct) {
		return direct
	}

	const normalized = jidNormalizedUser(chatId)
	if (!normalized) {
		return undefined
	}

	for (const chat of Object.values(data.historySets.chats)) {
		if (getChatAliases(chat).includes(normalized)) {
			return chat
		}
	}

	for (const chat of Object.values(data.chatUpserts)) {
		if (getChatAliases(chat).includes(normalized)) {
			return chat
		}
	}

	return undefined
}

function applyChatUpdate(existing: Chat, update: ChatUpdate) {
	// Keep the buffered chat's canonical id when absorbing an update addressed by its PN/LID alias.
	const patch = existing.id && update.id && existing.id !== update.id ? { ...update, id: existing.id } : update
	concatChats(existing, patch)
}

function concatChats<C extends Partial<Chat>>(a: C, b: Partial<Chat>) {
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

	return Object.assign(a, b)
}

const stringifyMessageKey = (key: WAMessageKey) => `${key.remoteJid},${key.id},${key.fromMe ? '1' : '0'}`
