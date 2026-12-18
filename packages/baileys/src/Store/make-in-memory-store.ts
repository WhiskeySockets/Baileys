import { createHash } from 'crypto'
import { existsSync, readFileSync, writeFileSync } from 'fs'
import { proto } from 'protococktail'
import type { Chat, PresenceData } from '../Types/Chat'
import type { Contact } from '../Types/Contact'
import type { BaileysEventEmitter } from '../Types/Events'
import type { GroupMetadata } from '../Types/GroupMetadata'
import type { Label } from '../Types/Label'
import { type LabelAssociation, LabelAssociationType } from '../Types/LabelAssociation'
import type { WAMessage, WAMessageCursor, WAMessageKey } from '../Types/Message'
import type { ConnectionState, WAConnectionState } from '../Types/State'
import { getKeyAuthor, toNumber } from '../Utils/generics'
import logger, { type ILogger } from '../Utils/logger'
import { updateMessageWithReaction, updateMessageWithReceipt } from '../Utils/messages'
import { jidDecode, jidNormalizedUser } from '../WABinary/jid-utils'
import { KeyedDB, type KeyedDBKeySpec } from './keyed-db'
import { makeOrderedDictionary, type OrderedDictionary } from './make-ordered-dictionary'
import { ObjectRepository } from './object-repository'

/**
 * Sort key for the chat list, most relevant first: pinned chats ahead of the
 * rest (when `pin` is set), archived chats behind, then newest conversation
 * first, with the chat id as a stable tiebreak.
 */
export const waChatKey = (pin: boolean): KeyedDBKeySpec<Chat> => ({
	key: chat =>
		(pin ? (chat.pinned ? '1' : '0') : '') +
		(chat.archived ? '0' : '1') +
		toNumber(chat.conversationTimestamp).toString(16).padStart(8, '0') +
		(chat.id ?? ''),
	compare: (key1, key2) => key2.localeCompare(key1)
})

export const waMessageID = (message: WAMessage): string => message.key.id ?? ''

export const waLabelAssociationKey: KeyedDBKeySpec<LabelAssociation> = {
	key: association =>
		association.type === LabelAssociationType.Chat
			? association.chatId + association.labelId
			: association.chatId + association.messageId + association.labelId,
	compare: (key1, key2) => key2.localeCompare(key1)
}

/** the slice of the socket the store can call back into, when provided */
export type InMemoryStoreSocket = {
	profilePictureUrl: (jid: string) => Promise<string | undefined>
	groupMetadata: (jid: string) => Promise<GroupMetadata | undefined>
}

export type InMemoryStoreConfig = {
	socket?: InMemoryStoreSocket
	chatKey?: KeyedDBKeySpec<Chat>
	labelAssociationKey?: KeyedDBKeySpec<LabelAssociation>
	logger?: ILogger
}

/** newsletter activity accumulated from the newsletter events */
export type NewsletterStoreState = {
	id: string
	/** latest reaction summary per message server id */
	reactions: Record<string, { code?: string; count?: number; removed?: boolean }>
	/** latest view count per message server id */
	views: Record<string, number>
	participants: { author: string; user: string; newRole: string; action: string }[]
	/** last settings payload, kept opaque; its shape is server-defined */
	settings?: unknown
}

export type InMemoryStoreJSON = {
	chats: Chat[]
	contacts: Record<string, Contact>
	messages: Record<string, WAMessage[]>
	/** alternate chat addressing (PN and LID forms) mapped to the message list key */
	messageJidAliases?: Record<string, string>
	labels: Label[]
	labelAssociations: LabelAssociation[]
	groupMetadata?: Record<string, GroupMetadata>
	presences?: Record<string, Record<string, PresenceData>>
	newsletters?: Record<string, NewsletterStoreState>
}

const MAX_LABELS = 20

/** WAMessage fields that live outside the protobuf schema */
const MESSAGE_EXTENSION_FIELDS = ['statusKind', 'isGroupStatus', 'pollAddOption', 'category', 'retryCount'] as const

/**
 * Plain-object form of a message for persistence. Both shapes a message
 * arrives in go through the protobuf conversion: an instance serializes
 * through its schema-only toJSON, but a plain object holding Uint8Array
 * or Buffer fields (a message secret, a media key) would JSON-serialize
 * those bytes as `{"0":1,...}` and lose them on restore. Converting
 * through fromObject and toObject renders bytes as base64 either way.
 * The conversion drops the key's alternate addressing and every
 * extension field, so those are copied over the serialized form
 * explicitly.
 */
const serializeMessage = (message: WAMessage): WAMessage => {
	const plain = proto.WebMessageInfo.toObject(proto.WebMessageInfo.fromObject(message), {
		bytes: String,
		longs: Number,
		enums: Number
	}) as WAMessage
	plain.key = { ...message.key }
	for (const field of MESSAGE_EXTENSION_FIELDS) {
		if (message[field] !== undefined) {
			;(plain as unknown as Record<string, unknown>)[field] = message[field]
		}
	}

	const pollNameHash = message.pollAddOption?.metadata?.pollNameHash
	if (pollNameHash instanceof Uint8Array) {
		plain.pollAddOption = {
			...message.pollAddOption,
			metadata: {
				...message.pollAddOption?.metadata,
				pollNameHash: Buffer.from(pollNameHash).toString('base64') as unknown as Uint8Array
			}
		}
	}

	return plain
}

/** restore the extension fields WebMessageInfo.fromObject drops */
const restoreMessageExtensions = (revived: WAMessage, stored: WAMessage): void => {
	for (const field of MESSAGE_EXTENSION_FIELDS) {
		if (stored[field] !== undefined) {
			;(revived as unknown as Record<string, unknown>)[field] = stored[field]
		}
	}

	const pollNameHash = stored.pollAddOption?.metadata?.pollNameHash
	if (typeof pollNameHash === 'string') {
		revived.pollAddOption = {
			...stored.pollAddOption,
			metadata: { ...stored.pollAddOption?.metadata, pollNameHash: Buffer.from(pollNameHash, 'base64') }
		}
	}
}

/** the fields a copy actually carries; an omitted or null proto field erases nothing */
const carriedFields = <T extends object>(value: T): Partial<T> =>
	Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined && field !== null)) as Partial<T>

/**
 * Fold live receipt and reaction state from a stored message into an
 * incoming history copy of it. The history copy carries the content, but
 * receipts and reactions may only exist on the stored copy, and replacing
 * it whole would drop them. The merge is per recipient and per reaction
 * author, field by field: a field the incoming copy carries wins, and a
 * field it omits keeps the stored value, so a history receipt holding
 * only a delivery timestamp cannot erase a live read timestamp.
 */
const mergeLiveMessageState = (existing: WAMessage, incoming: WAMessage): void => {
	if (existing.userReceipt?.length || incoming.userReceipt?.length) {
		const receipts = new Map<string | null | undefined, proto.IUserReceipt>()
		for (const receipt of [...(existing.userReceipt ?? []), ...(incoming.userReceipt ?? [])]) {
			const prior = receipts.get(receipt.userJid)
			if (!prior) {
				receipts.set(receipt.userJid, receipt)
				continue
			}

			const carried = carriedFields(receipt)
			// A decoded receipt carries empty device lists whether or not
			// the sender meant to clear them, so an empty list is not an
			// update; a non-empty one still replaces the stored list.
			if (!carried.pendingDeviceJid?.length) delete carried.pendingDeviceJid
			if (!carried.deliveredDeviceJid?.length) delete carried.deliveredDeviceJid
			receipts.set(receipt.userJid, { ...prior, ...carried })
		}

		incoming.userReceipt = [...receipts.values()]
	}

	if (existing.reactions?.length || incoming.reactions?.length) {
		const reactions = new Map<string, proto.IReaction>()
		for (const reaction of [...(existing.reactions ?? []), ...(incoming.reactions ?? [])]) {
			const author = getKeyAuthor(reaction.key)
			const prior = reactions.get(author)
			if (!prior) {
				reactions.set(author, reaction)
				continue
			}

			const merged: proto.IReaction = { ...prior, ...carriedFields(reaction) }
			if (prior.key || reaction.key) {
				merged.key = { ...prior.key, ...carriedFields(reaction.key ?? {}) }
			}

			reactions.set(author, merged)
		}

		incoming.reactions = [...reactions.values()]
	}
}

/**
 * An optional in-memory store that follows a socket's events and keeps the
 * chats, contacts, messages, groups, labels and newsletter activity it has
 * seen queryable. Nothing in the socket depends on it; bind it when an
 * application wants that state without maintaining its own listeners:
 *
 * ```ts
 * const store = makeInMemoryStore({ socket: sock })
 * store.bind(sock.ev)
 * ```
 */
export const makeInMemoryStore = (config: InMemoryStoreConfig = {}) => {
	const socket = config.socket
	const storeLogger = config.logger ?? logger.child({ stream: 'in-memory-store' })

	const chats = new KeyedDB<Chat>(config.chatKey ?? waChatKey(true), chat => chat.id ?? '')
	const contacts: Record<string, Contact> = {}
	const messages: Record<string, OrderedDictionary<WAMessage>> = {}
	const groupMetadata: Record<string, GroupMetadata> = {}
	const presences: Record<string, Record<string, PresenceData>> = {}
	const newsletters: Record<string, NewsletterStoreState> = {}
	const labels = new ObjectRepository<Label>()
	const labelAssociationKey = config.labelAssociationKey ?? waLabelAssociationKey
	const labelAssociations = new KeyedDB<LabelAssociation>(labelAssociationKey, labelAssociationKey.key)
	const state: Partial<ConnectionState> & { connection: WAConnectionState } = { connection: 'close' }
	/** alternate chat addressing (PN and LID forms) mapped to the list key */
	const messageJidAliases = new Map<string, string>()
	/** bumped whenever a newer event or fetch supersedes a pending fetch */
	const imgUrlRevisions = new Map<string, number>()
	const groupMetadataRevisions = new Map<string, number>()

	const bumpRevision = (revisions: Map<string, number>, id: string): number => {
		const next = (revisions.get(id) ?? 0) + 1
		revisions.set(id, next)
		return next
	}

	const assertMessageList = (jid: string): OrderedDictionary<WAMessage> => {
		let list = messages[jid]
		if (!list) {
			list = makeOrderedDictionary(waMessageID)
			messages[jid] = list
		}

		return list
	}

	/**
	 * Insert a message keeping the list chronological, the order
	 * loadMessages and mostRecentMessage read from. A repeated id merges
	 * the stored copy's live receipt and reaction state into the incoming
	 * copy before replacing it, the same fold the history path applies,
	 * so a re-delivered message cannot erase them. The common case, a
	 * new message at or after the tail, stays an append; anything that
	 * lands earlier, or a replacement whose timestamp moved, rebuilds
	 * the list in timestamp order.
	 */
	const upsertMessage = (list: OrderedDictionary<WAMessage>, message: WAMessage): void => {
		const existing = message.key.id ? list.get(message.key.id) : undefined
		if (existing && existing !== message) {
			mergeLiveMessageState(existing, message)
		}

		const timestamp = toNumber(message.messageTimestamp)
		const tail = list.array.at(-1)
		const appendsInOrder = !existing && (!tail || toNumber(tail.messageTimestamp) <= timestamp)
		const replacesInPlace = !!existing && toNumber(existing.messageTimestamp) === timestamp
		if (appendsInOrder || replacesInPlace) {
			list.upsert(message, 'append')
			return
		}

		const merged = existing
			? list.array.map(stored => (stored === existing ? message : stored))
			: [...list.array, message]
		merged.sort((a, b) => toNumber(a.messageTimestamp) - toNumber(b.messageTimestamp))
		list.fromJSON(merged)
	}

	/** the list key for a chat jid, resolving a known alternate addressing */
	const resolveMessageJid = (jid: string): string => {
		const normalized = jidNormalizedUser(jid)
		return messageJidAliases.get(normalized) ?? normalized
	}

	/** fold the message list stored under `other` into the canonical list */
	const mergeMessageLists = (canonical: string, other: string): void => {
		if (canonical === other) return
		const otherList = messages[other]
		if (!otherList) return
		const canonicalList = assertMessageList(canonical)
		const keptById = new Map<string, WAMessage>()
		const merged: WAMessage[] = []
		for (const message of [...canonicalList.array, ...otherList.array]) {
			const id = message.key.id
			if (id) {
				const kept = keptById.get(id)
				if (kept) {
					// One row per id, with the selected copy's content: the
					// duplicate may be the only copy carrying a live receipt
					// or reaction, so fold that state in before dropping it.
					mergeLiveMessageState(message, kept)
					continue
				}

				keptById.set(id, message)
			}

			merged.push(message)
		}

		merged.sort((a, b) => toNumber(a.messageTimestamp) - toNumber(b.messageTimestamp))
		canonicalList.fromJSON(merged)
		delete messages[other]
	}

	/**
	 * Record that two jids address the same chat and return the canonical
	 * list key. A list that already exists under either form (or an earlier
	 * alias) wins, so registering an alias never orphans stored messages;
	 * when both forms hold a list, the lists are merged.
	 */
	const registerMessageJidAlias = (jid: string, altJid: string): string => {
		const normalized = jidNormalizedUser(jid)
		const normalizedAlt = jidNormalizedUser(altJid)
		if (!normalized || !normalizedAlt || normalized === normalizedAlt) {
			return resolveMessageJid(normalized || normalizedAlt)
		}

		const previousTargets = new Set(
			[normalized, normalizedAlt, messageJidAliases.get(normalized), messageJidAliases.get(normalizedAlt)].filter(
				(target): target is string => !!target
			)
		)
		const canonical =
			messageJidAliases.get(normalized) ??
			messageJidAliases.get(normalizedAlt) ??
			(messages[normalized] ? normalized : undefined) ??
			(messages[normalizedAlt] ? normalizedAlt : undefined) ??
			normalizedAlt
		// Joining two alias components must move every alias of both, not
		// only the ones pointing at the two jids named here: aliases point
		// at their component's previous canonical target, so those targets
		// are what has to be rewritten.
		for (const [alias, target] of messageJidAliases) {
			if (previousTargets.has(target)) {
				messageJidAliases.set(alias, canonical)
			}
		}

		messageJidAliases.set(normalized, canonical)
		messageJidAliases.set(normalizedAlt, canonical)
		for (const target of previousTargets) mergeMessageLists(canonical, target)
		return canonical
	}

	/** the chat a message key belongs to, preferring the alternate addressing */
	const messageJid = (key: WAMessageKey): string => {
		if (key.remoteJid && key.remoteJidAlt) {
			return registerMessageJidAlias(key.remoteJid, key.remoteJidAlt)
		}

		const only = key.remoteJidAlt ?? key.remoteJid
		return only ? resolveMessageJid(only) : ''
	}

	/** every id addressing the same chat as `jid`, the canonical list key included */
	const chatAliasIds = (jid: string): Set<string> => {
		const canonical = resolveMessageJid(jid)
		const ids = new Set<string>([jid, canonical])
		for (const [alias, target] of messageJidAliases) {
			if (target === canonical) ids.add(alias)
		}

		return ids
	}

	/**
	 * The stored chat for a jid, matched through the alias relation: a chat
	 * recorded under its PN form is the same chat a notification addresses
	 * by LID, and the other way around.
	 */
	const findChat = (jid: string): Chat | undefined => {
		// The stored id itself first: enumerating the alias map for every
		// lookup makes a burst of notifications quadratic in the alias count.
		const direct = chats.get(jid) ?? chats.get(jidNormalizedUser(jid)) ?? chats.get(resolveMessageJid(jid))
		if (direct) return direct
		for (const aliasId of chatAliasIds(jid)) {
			const chat = chats.get(aliasId)
			if (chat) return chat
		}

		const canonical = resolveMessageJid(jid)
		if (!canonical) return undefined
		return chats.all().find(chat => !!chat.id && resolveMessageJid(chat.id) === canonical)
	}

	/**
	 * Find the list holding a message. The key's own addressing, resolved
	 * through a known PN/LID alias, is the only route: message ids repeat
	 * across chats, so scanning unrelated lists by id alone could hand back
	 * another chat's message.
	 */
	const findMessageList = (key: WAMessageKey): OrderedDictionary<WAMessage> | undefined => {
		if (!key.id) return undefined
		const jid = messageJid(key)
		if (!jid) return undefined
		const list = messages[jid]
		return list?.get(key.id) ? list : undefined
	}

	const contactsUpsert = (newContacts: Contact[]): Set<string> => {
		const previousIds = new Set(Object.keys(contacts))
		for (const contact of newContacts) {
			previousIds.delete(contact.id)
			if (contact.imgUrl !== undefined) bumpRevision(imgUrlRevisions, contact.id)
			contacts[contact.id] = Object.assign(contacts[contact.id] ?? {}, contact)
		}

		return previousIds
	}

	const assertNewsletter = (id: string): NewsletterStoreState => {
		let newsletter = newsletters[id]
		if (!newsletter) {
			newsletter = { id, reactions: {}, views: {}, participants: [] }
			newsletters[id] = newsletter
		}

		return newsletter
	}

	/**
	 * Listen to a socket event emitter and build the store state from it.
	 * Handlers cover the chat, contact, message, group, label, presence and
	 * newsletter events of `BaileysEventMap`; connection state is tracked in
	 * `state`.
	 */
	const bind = (ev: BaileysEventEmitter): void => {
		ev.on('connection.update', update => {
			Object.assign(state, update)
		})

		ev.on(
			'messaging-history.set',
			({ chats: newChats, contacts: newContacts, messages: newMessages, isLatest, syncType, lidPnMappings }) => {
				// On-demand history is an older slice of one chat, fetched on
				// request; it merges into the store and never resets it.
				const isLatestSync = isLatest && syncType !== proto.HistorySync.HistorySyncType.ON_DEMAND
				if (isLatestSync) {
					chats.clear()
					for (const jid of Object.keys(messages)) delete messages[jid]
					messageJidAliases.clear()
				}

				for (const mapping of lidPnMappings ?? []) {
					if (mapping.lid && mapping.pn) registerMessageJidAlias(mapping.pn, mapping.lid)
				}

				const chatsAdded = chats.insertIfAbsent(...newChats.filter(chat => chat.id)).length
				storeLogger.debug({ chatsAdded }, 'synced chats')

				const staleContactIds = contactsUpsert(newContacts)
				if (isLatestSync) {
					for (const jid of staleContactIds) delete contacts[jid]
				}

				// History arrives newest first and an on-demand slice can
				// interleave with messages already stored, so merge each chat's
				// slice into its list and restore chronological order instead of
				// prepending, which would strand stored messages between the
				// prepended ones.
				const historyByJid = new Map<string, WAMessage[]>()
				for (const message of newMessages) {
					const jid = messageJid(message.key)
					const slice = historyByJid.get(jid) ?? []
					slice.push(message)
					historyByJid.set(jid, slice)
				}

				for (const [jid, slice] of historyByJid) {
					// An alias registered while grouping may have moved the
					// canonical list key, so resolve it again before merging.
					const list = assertMessageList(resolveMessageJid(jid))
					const merged: WAMessage[] = []
					const indexById = new Map<string, number>()
					// The slice reversed is chronological; an incoming copy of a
					// stored message replaces it, keeping one entry per id.
					for (const message of [...list.array, ...slice.reverse()]) {
						const id = message.key.id
						const existingIndex = id ? indexById.get(id) : undefined
						if (existingIndex !== undefined) {
							mergeLiveMessageState(merged[existingIndex]!, message)
							merged[existingIndex] = message
						} else {
							if (id) indexById.set(id, merged.length)
							merged.push(message)
						}
					}

					merged.sort((a, b) => toNumber(a.messageTimestamp) - toNumber(b.messageTimestamp))
					list.fromJSON(merged)
				}

				storeLogger.debug({ messages: newMessages.length }, 'synced messages')
			}
		)

		ev.on('chats.upsert', newChats => {
			chats.upsert(...newChats.filter(chat => chat.id))
		})

		ev.on('chats.update', updates => {
			for (const update of updates) {
				if (!update.id) continue
				const { conditional, id, ...fields } = update
				void conditional
				// The event may address the chat by its alternate form; apply
				// it to the stored record without copying that id onto it.
				const targetId = findChat(id)?.id ?? id
				const result = chats.update(targetId, chat => {
					if (fields.unreadCount && fields.unreadCount > 0) {
						fields.unreadCount = (chat.unreadCount ?? 0) + fields.unreadCount
					}

					Object.assign(chat, fields)
				})
				if (!result) storeLogger.debug({ update }, 'got update for non-existent chat')
			}
		})

		ev.on('chats.delete', deletions => {
			for (const id of deletions) {
				const canonical = resolveMessageJid(id)
				chats.deleteById(id)
				if (!canonical) {
					delete messages[id]
					continue
				}

				// The chat record may sit under either addressing, so remove
				// every record the alias relation ties to this chat, along with
				// the message lists and the aliases themselves.
				for (const chat of chats.all()) {
					if (chat.id && resolveMessageJid(chat.id) === canonical) chats.deleteById(chat.id)
				}

				for (const aliasId of chatAliasIds(id)) {
					delete messages[aliasId]
					const normalized = jidNormalizedUser(aliasId)
					if (normalized) delete messages[normalized]
				}

				for (const [alias, target] of messageJidAliases) {
					if (target === canonical) messageJidAliases.delete(alias)
				}
			}
		})

		ev.on('chats.lock', ({ id, locked }) => {
			// Chat has no locked field in the protocol type; keep the flag on
			// the stored chat only when the chat itself is known. The event
			// may use the alternate addressing, so resolve the stored record.
			const result = chats.update(findChat(id)?.id ?? id, chat => {
				Object.assign(chat, { locked })
			})
			if (!result) storeLogger.debug({ id, locked }, 'got lock update for non-existent chat')
		})

		ev.on('contacts.upsert', newContacts => {
			contactsUpsert(newContacts)
		})

		ev.on('contacts.update', async updates => {
			// Apply every update and allocate its picture revision in arrival
			// order first, and only then wait on fetches: awaiting inside the
			// loop would let a later batch supersede an update this batch has
			// not applied yet, and the older update would then overwrite it.
			const fetches: { contact: Contact; revision: number }[] = []
			for (const update of updates) {
				if (!update.id) continue
				let contact: Contact | undefined = contacts[update.id]
				if (!contact) {
					// Updates for unsaved contacts identify them by a short hash
					// of the user part instead of by JID.
					contact = Object.values(contacts).find(candidate => {
						const user = jidDecode(candidate.id)?.user
						if (!user) return false
						const hash = createHash('md5')
							.update(user + 'WA_ADD_NOTIF', 'utf8')
							.digest('base64')
							.slice(0, 3)
						return hash === update.id
					})
				}

				if (!contact) {
					storeLogger.debug({ update }, 'got update for non-existent contact')
					continue
				}

				const { id, imgUrl, ...fields } = update
				void id
				Object.assign(contact, fields)
				if (imgUrl === 'changed') {
					fetches.push({ contact, revision: bumpRevision(imgUrlRevisions, contact.id) })
				} else if (imgUrl === 'removed') {
					bumpRevision(imgUrlRevisions, contact.id)
					delete contact.imgUrl
				} else if (imgUrl !== undefined) {
					bumpRevision(imgUrlRevisions, contact.id)
					contact.imgUrl = imgUrl
				}
			}

			for (const { contact, revision } of fetches) {
				const fetched = socket ? await socket.profilePictureUrl(contact.id).catch(() => undefined) : undefined
				if (imgUrlRevisions.get(contact.id) === revision && contacts[contact.id] === contact) {
					contact.imgUrl = fetched
				}
			}
		})

		ev.on('presence.update', ({ id, presences: update }) => {
			presences[id] = Object.assign(presences[id] ?? {}, update)
		})

		ev.on('messages.upsert', ({ messages: newMessages, type }) => {
			for (const message of newMessages) {
				const jid = messageJid(message.key)
				if (!jid) continue
				upsertMessage(assertMessageList(jid), message)
				if (type === 'notify' && !findChat(jid)) {
					ev.emit('chats.upsert', [
						{ id: jid, conversationTimestamp: toNumber(message.messageTimestamp), unreadCount: 1 }
					])
				}
			}
		})

		ev.on('messages.update', updates => {
			for (const { update, key } of updates) {
				const list = findMessageList(key)
				const existing = key.id ? list?.get(key.id) : undefined
				if (!list || !existing || !key.id) {
					storeLogger.debug({ update, key }, 'got update for non-existent message')
					continue
				}

				const fields = { ...update }
				if (fields.status && existing.status && fields.status <= existing.status) {
					// A receipt already moved this message further; do not regress it.
					delete fields.status
				}

				list.updateAssign(key.id, fields)
			}
		})

		ev.on('messages.delete', item => {
			if ('all' in item) {
				messages[resolveMessageJid(item.jid)]?.clear()
				return
			}

			const byJid = new Map<string, Set<string>>()
			for (const key of item.keys) {
				if (!key.id) continue
				const jid = messageJid(key)
				const ids = byJid.get(jid) ?? new Set<string>()
				ids.add(key.id)
				byJid.set(jid, ids)
			}

			for (const [jid, ids] of byJid) {
				// Only the addressed chat's list, resolved through its alias;
				// an id-only match in another chat is not this chat's message.
				// Resolve again here: registering an alias for a later key in
				// the batch may have merged this group key's list into the
				// canonical one and deleted the list it named.
				messages[resolveMessageJid(jid)]?.filter(message => !message.key.id || !ids.has(message.key.id))
			}
		})

		ev.on('messages.reaction', reactions => {
			for (const { key, reaction } of reactions) {
				const message = key.id ? findMessageList(key)?.get(key.id) : undefined
				if (message) updateMessageWithReaction(message, reaction)
			}
		})

		ev.on('message-receipt.update', updates => {
			for (const { key, receipt } of updates) {
				const message = key.id ? findMessageList(key)?.get(key.id) : undefined
				if (message) updateMessageWithReceipt(message, receipt)
			}
		})

		ev.on('groups.upsert', groups => {
			for (const group of groups) {
				bumpRevision(groupMetadataRevisions, group.id)
				groupMetadata[group.id] = group
			}
		})

		ev.on('groups.update', updates => {
			for (const update of updates) {
				if (!update.id) continue
				const existing = groupMetadata[update.id]
				if (existing) {
					bumpRevision(groupMetadataRevisions, update.id)
					Object.assign(existing, update)
				} else {
					storeLogger.debug({ update }, 'got update for non-existent group metadata')
				}
			}
		})

		ev.on('group-participants.update', ({ id, participants, action }) => {
			const metadata = groupMetadata[id]
			if (!metadata) return
			bumpRevision(groupMetadataRevisions, id)
			switch (action) {
				case 'add':
					for (const participant of participants) {
						if (!metadata.participants.some(existing => existing.id === participant.id)) {
							metadata.participants.push({ ...participant })
						}
					}

					break
				case 'remove': {
					const removed = new Set<string>()
					for (const participant of participants) {
						removed.add(participant.id)
						if (participant.phoneNumber) removed.add(participant.phoneNumber)
					}

					metadata.participants = metadata.participants.filter(
						existing => !removed.has(existing.id) && !(existing.phoneNumber && removed.has(existing.phoneNumber))
					)
					break
				}

				case 'promote':
				case 'demote':
				case 'modify':
					for (const participant of participants) {
						const existing = metadata.participants.find(
							candidate =>
								candidate.id === participant.id ||
								(!!participant.phoneNumber && candidate.phoneNumber === participant.phoneNumber)
						)
						if (!existing) continue
						if (action === 'modify') {
							Object.assign(existing, participant)
						} else {
							existing.admin = action === 'promote' ? 'admin' : null
							existing.isAdmin = action === 'promote'
						}
					}

					break
			}
		})

		ev.on('labels.edit', label => {
			if (label.deleted) {
				labels.deleteById(label.id)
				return
			}

			// WhatsApp allows at most 20 labels; edits to known labels still apply.
			if (labels.findById(label.id) || labels.count() < MAX_LABELS) {
				labels.upsertById(label.id, label)
			} else {
				storeLogger.error({ label }, 'label count exceeded')
			}
		})

		ev.on('labels.association', ({ association, type }) => {
			if (type === 'add') {
				labelAssociations.upsert(association)
			} else {
				labelAssociations.delete(association)
			}
		})

		ev.on('newsletter.reaction', ({ id, server_id, reaction }) => {
			assertNewsletter(id).reactions[server_id] = reaction
		})

		ev.on('newsletter.view', ({ id, server_id, count }) => {
			assertNewsletter(id).views[server_id] = count
		})

		ev.on('newsletter-participants.update', ({ id, author, user, new_role, action }) => {
			const participants = assertNewsletter(id).participants
			participants.push({ author, user, newRole: new_role, action })
			if (participants.length > 100) participants.splice(0, participants.length - 100)
		})

		ev.on('newsletter-settings.update', ({ id, update }) => {
			assertNewsletter(id).settings = update as unknown
		})
	}

	const toJSON = (): InMemoryStoreJSON => ({
		chats: chats.all(),
		contacts,
		messages: Object.fromEntries(
			Object.entries(messages).map(([jid, list]) => [jid, list.array.map(serializeMessage)])
		),
		messageJidAliases: Object.fromEntries(messageJidAliases),
		labels: labels.findAll(),
		labelAssociations: labelAssociations.all(),
		groupMetadata,
		presences,
		newsletters
	})

	const fromJSON = (json: InMemoryStoreJSON): void => {
		// Restore the alias relation before the messages so a list stored
		// under one addressing stays reachable by the other. Snapshots from
		// before the field existed have no aliases to restore and rebuild
		// what they can from the message keys, as before.
		for (const [alias, target] of Object.entries(json.messageJidAliases ?? {})) {
			if (typeof target === 'string' && alias && target) registerMessageJidAlias(alias, target)
		}

		chats.upsert(...(json.chats ?? []).filter(chat => chat.id))
		labelAssociations.upsert(...(json.labelAssociations ?? []))
		contactsUpsert(Object.values(json.contacts ?? {}))
		for (const label of json.labels ?? []) {
			labels.upsertById(label.id, label)
		}

		for (const [jid, stored] of Object.entries(json.messages ?? {})) {
			for (const message of stored) {
				const revived = proto.WebMessageInfo.fromObject(message) as unknown as WAMessage
				// fromObject drops fields outside the protobuf, such as the
				// alternate addressing on the key; restore the stored key
				// and the extension fields.
				revived.key = message.key
				restoreMessageExtensions(revived, message)
				const canonical = registerMessageJidAlias(jid, messageJid(message.key) || jid)
				assertMessageList(canonical).upsert(revived, 'append')
			}
		}

		for (const id of Object.keys(json.groupMetadata ?? {})) {
			bumpRevision(groupMetadataRevisions, id)
		}

		Object.assign(groupMetadata, json.groupMetadata ?? {})
		Object.assign(presences, json.presences ?? {})
		Object.assign(newsletters, json.newsletters ?? {})
	}

	return {
		chats,
		contacts,
		messages,
		groupMetadata,
		presences,
		newsletters,
		labels,
		labelAssociations,
		state,
		bind,
		/**
		 * Load stored messages for a chat in chronological order. Without a
		 * cursor the most recent `count` messages are returned; with a
		 * `before` cursor the `count` messages preceding it, and with an
		 * `after` cursor the `count` messages following it. An unknown cursor
		 * yields no messages.
		 */
		loadMessages: async (jid: string, count: number, cursor?: WAMessageCursor): Promise<WAMessage[]> => {
			const list = messages[resolveMessageJid(jid)]
			if (!list || count <= 0) return []
			if (!cursor) return list.array.slice(-count)
			const cursorKey = 'before' in cursor ? cursor.before : cursor.after
			if (!cursorKey?.id) return 'before' in cursor ? list.array.slice(-count) : []
			const index = list.array.findIndex(message => message.key.id === cursorKey.id)
			if (index < 0) return []
			return 'before' in cursor
				? list.array.slice(Math.max(0, index - count), index)
				: list.array.slice(index + 1, index + 1 + count)
		},
		loadMessage: async (jid: string, id: string): Promise<WAMessage | undefined> =>
			messages[resolveMessageJid(jid)]?.get(id),
		mostRecentMessage: async (jid: string): Promise<WAMessage | undefined> =>
			messages[resolveMessageJid(jid)]?.array.at(-1),
		/** all labels seen so far */
		getLabels: (): ObjectRepository<Label> => labels,
		/** label associations for one chat */
		getChatLabels: (chatId: string): LabelAssociation[] =>
			labelAssociations.filter(association => association.chatId === chatId).all(),
		/** ids of the labels attached to one message */
		getMessageLabels: (messageId: string): string[] =>
			labelAssociations
				.filter(association => association.type === LabelAssociationType.Message && association.messageId === messageId)
				.all()
				.map(association => association.labelId),
		/** profile picture URL of a contact, fetching and caching it when unknown */
		fetchImageUrl: async (jid: string, sock: InMemoryStoreSocket | undefined = socket) => {
			const contact = contacts[jid]
			if (!contact) return sock?.profilePictureUrl(jid)
			if (contact.imgUrl === undefined) {
				const revision = bumpRevision(imgUrlRevisions, contact.id)
				const fetched = await sock?.profilePictureUrl(jid)
				// A removal or a newer lookup may have superseded this fetch
				// while it was in flight; only the latest result is cached.
				if (imgUrlRevisions.get(contact.id) === revision && contacts[jid] === contact) {
					contact.imgUrl = fetched
				}
			}

			return contact.imgUrl
		},
		/** group metadata, fetching and caching it when unknown */
		fetchGroupMetadata: async (jid: string, sock: InMemoryStoreSocket | undefined = socket) => {
			if (!groupMetadata[jid] && sock) {
				const revision = bumpRevision(groupMetadataRevisions, jid)
				const metadata = await sock.groupMetadata(jid)
				if (metadata && groupMetadataRevisions.get(jid) === revision) {
					groupMetadata[jid] = metadata
				}
			}

			return groupMetadata[jid]
		},
		fetchMessageReceipts: async (key: WAMessageKey) => {
			const message = key.id ? findMessageList(key)?.get(key.id) : undefined
			return message?.userReceipt
		},
		toJSON,
		fromJSON,
		writeToFile: (path: string): void => {
			writeFileSync(path, JSON.stringify(toJSON()))
		},
		readFromFile: (path: string): void => {
			if (!existsSync(path)) return
			storeLogger.debug({ path }, 'reading store from file')
			const parsed: unknown = JSON.parse(readFileSync(path, { encoding: 'utf-8' }))
			if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
				throw new Error(`store file at ${path} does not contain a JSON object`)
			}

			fromJSON(parsed as InMemoryStoreJSON)
		}
	}
}

export type InMemoryStore = ReturnType<typeof makeInMemoryStore>
