import type { Boom } from '@hapi/boom'
import { proto } from 'protococktail'
import type { AuthenticationCreds, LIDMapping } from './Auth'
import type { BusinessAgentUpdate, ChatAssignmentUpdate } from './BusinessAgent'
import type { WACallEvent } from './Call'
import type { Chat, ChatUpdate, PresenceData } from './Chat'
import type { Contact } from './Contact'
import type { SharableEventNotification } from './EventNotification'
import type {
	GroupMetadata,
	GroupParticipant,
	ParticipantAction,
	RequestJoinAction,
	RequestJoinMethod
} from './GroupMetadata'
import type { Label } from './Label'
import type { LabelAssociation } from './LabelAssociation'
import type { MessageUpsertType, MessageUserReceiptUpdate, WAMessage, WAMessageKey, WAMessageUpdate } from './Message'
import type { ConnectionState, NewChatMessageCapInfo } from './State'

/** Events of WhatsApp Business accounts. */
export type BusinessEventMap = {
	/** An agent was added, changed or removed. */
	'agent.update': BusinessAgentUpdate
	/** A chat was assigned to an agent, or lost its agent. */
	'chat-assignment.update': ChatAssignmentUpdate
}

// TODO: refactor this mess
/**
 * Every event of `sock.ev`, and what its listeners get.
 *
 * @see https://baileys.wiki/concepts/events
 */
export type BaileysEventMap = BusinessEventMap & {
	/** The connection changed: it opened or closed, or there is a new QR code. Only what changed is included. */
	'connection.update': Partial<ConnectionState>
	/** The credentials changed. Save them, or the device may be logged out. */
	'creds.update': Partial<AuthenticationCreds>
	/** A part of the chat history arrived from the phone. Newest first. */
	'messaging-history.set': {
		chats: Chat[]
		contacts: Contact[]
		messages: WAMessage[]
		lidPnMappings?: LIDMapping[]
		isLatest?: boolean
		progress?: number | null
		syncType?: proto.HistorySync.HistorySyncType | null
		pastParticipants?: proto.IPastParticipants[] | null
		chunkOrder?: number | null
		peerDataRequestSessionId?: string | null
	}
	/** One kind of history sync finished, or stopped sending more. */
	'messaging-history.status': {
		/** which sync phase this status refers to */
		syncType: proto.HistorySync.HistorySyncType
		/** the status of this sync phase */
		status: 'complete' | 'paused'
		/**
		 * progress === 100 was received from the server.
		 * when false, completion was inferred via timeout (no more chunks arriving).
		 */
		explicit: boolean
	}
	/** New chats. */
	'chats.upsert': Chat[]
	/** Chats changed. Only what changed is included. */
	'chats.update': ChatUpdate[]
	/** A phone number and a LID turned out to be the same person. */
	'lid-mapping.update': LIDMapping
	/** Chats were deleted. Carries their JIDs. */
	'chats.delete': string[]
	/** Someone you subscribed to went online or offline, or is typing. `id` is the chat. */
	'presence.update': { id: string; presences: { [participant: string]: PresenceData } }

	/** New contacts. */
	'contacts.upsert': Contact[]
	/** Contacts changed. Only what changed is included. */
	'contacts.update': Partial<Contact>[]

	/** Messages were deleted on your devices, or all messages of a chat. */
	'messages.delete': { keys: WAMessageKey[] } | { jid: string; all: true }
	/** Messages changed: their status, an edit, a poll vote, or deletion for everyone. */
	'messages.update': WAMessageUpdate[]
	/** The phone uploaded files again after `updateMediaMessage()` asked for them. */
	'messages.media-update': { key: WAMessageKey; media?: { ciphertext: Uint8Array; iv: Uint8Array }; error?: Boom }[]
	/**
	 * Messages arrived or were sent. `type` is `'notify'` for messages that arrive while you are online, and `'append'`
	 * for the ones this socket sends and the ones that waited while you were offline. `requestId` is set when the phone
	 * sent them because you asked for them.
	 */
	'messages.upsert': { messages: WAMessage[]; type: MessageUpsertType; requestId?: string }
	/** Someone reacted to a message. An empty `reaction.text` means the reaction was removed. */
	'messages.reaction': { key: WAMessageKey; reaction: proto.IReaction }[]

	/** Someone in a group or status received, read or played your message. */
	'message-receipt.update': MessageUserReceiptUpdate[]

	/** New groups, for example when someone adds you. */
	'groups.upsert': GroupMetadata[]
	/** Groups changed. Only what changed is included. */
	'groups.update': Partial<GroupMetadata>[]
	/** Members joined, left, or became admins, or stopped being ones. */
	'group-participants.update': {
		id: string
		author: string
		authorPn?: string
		authorUsername?: string
		participants: GroupParticipant[]
		action: ParticipantAction
	}
	/** Someone asked to join a group, or a request was withdrawn or refused. */
	'group.join-request': {
		id: string
		author: string
		authorPn?: string
		authorUsername?: string
		participant: string
		participantPn?: string
		action: RequestJoinAction
		method: RequestJoinMethod
	}
	/*	update the labels assigned to a group participant */
	/** A member of a group changed their tag. */
	'group.member-tag.update': {
		groupId: string
		participant: string
		participantAlt?: string
		/** the new tag; an empty string when the member removed their tag */
		label: string
		messageTimestamp?: number
	}

	/** The full list of people you blocked. */
	'blocklist.set': { blocklist: string[] }
	/** You blocked or unblocked people. */
	'blocklist.update': { blocklist: string[]; type: 'add' | 'remove' }

	/** A call came in, or its state changed. */
	call: WACallEvent[]
	/** A label was created, changed or deleted. */
	'labels.edit': Label
	/** A label was put on a chat or message, or taken off. */
	'labels.association': { association: LabelAssociation; type: 'add' | 'remove' }

	/** The number of reactions to a channel post changed. */
	'newsletter.reaction': {
		id: string
		server_id: string
		reaction: { code?: string; count?: number; removed?: boolean }
	}
	/** The number of views of a channel post changed. */
	'newsletter.view': { id: string; server_id: string; count: number }
	/** Someone's role in a channel changed. */
	'newsletter-participants.update': { id: string; author: string; user: string; new_role: string; action: string }
	/** A channel's settings changed. */
	'newsletter-settings.update': { id: string; update: any }

	/** The limit of messages to new chats changed. */
	'message-capping.update': NewChatMessageCapInfo
	/** News about an event: an invitation, a change, an answer, a reminder, or that it was deleted. */
	'event.notification': SharableEventNotification

	/** A chat was locked or unlocked. */
	'chats.lock': { id: string; locked: boolean }
	/** The settings of the locked chats folder. The secret code itself isn't included. */
	'chats.lock-settings': { hideLockedChats: boolean; hasSecretCode: boolean }
	/**
	 * A chat was cleared: its messages up to the end of `messageRange` are gone, except starred ones if `keepStarred`
	 * is set.
	 */
	'chats.clear': {
		id: string
		keepStarred: boolean
		messageRange: proto.SyncActionValue.ISyncActionMessageRange
	}
	/** The full list of favorite chats, in order. */
	'favorites.update': { ids: string[] }
	/** A setting of the account changed. `setting` says which. */
	'settings.update':
		| { setting: 'unarchiveChats'; value: boolean }
		| { setting: 'locale'; value: string }
		| { setting: 'disableLinkPreviews'; value: proto.SyncActionValue.IPrivacySettingDisableLinkPreviewsAction }
		| { setting: 'timeFormat'; value: proto.SyncActionValue.ITimeFormatAction }
		| { setting: 'privacySettingRelayAllCalls'; value: proto.SyncActionValue.IPrivacySettingRelayAllCalls }
		| { setting: 'statusPrivacy'; value: proto.SyncActionValue.IStatusPrivacyAction }
		| {
				setting: 'notificationActivitySetting'
				value: proto.SyncActionValue.NotificationActivitySettingAction.NotificationActivitySetting
		  }
		| {
				setting: 'channelsPersonalisedRecommendation'
				value: proto.SyncActionValue.IPrivacySettingChannelsPersonalisedRecommendationAction
		  }
}

/** Events that are waiting to be sent together. */
export type BufferedEventData = {
	/** The history that arrived. */
	historySets: {
		chats: { [jid: string]: Chat }
		contacts: { [jid: string]: Contact }
		messages: { [uqId: string]: WAMessage }
		lidPnMappings?: Map<string, LIDMapping>
		empty: boolean
		isLatest: boolean
		progress?: number | null
		syncType?: proto.HistorySync.HistorySyncType
		pastParticipants?: proto.IPastParticipants[]
		chunkOrder?: number | null
		peerDataRequestSessionId?: string
	}
	/** New chats, by JID. */
	chatUpserts: { [jid: string]: Chat }
	/** Changes to chats, by JID. */
	chatUpdates: { [jid: string]: ChatUpdate }
	/** Deleted chats. */
	chatDeletes: Set<string>
	/** New contacts, by JID. */
	contactUpserts: { [jid: string]: Contact }
	/** Changes to contacts, by JID. */
	contactUpdates: { [jid: string]: Partial<Contact> }
	/** New messages, by key. */
	messageUpserts: { [key: string]: { type: MessageUpsertType; message: WAMessage } }
	/** Changes to messages, by key. */
	messageUpdates: { [key: string]: WAMessageUpdate }
	/** Deleted messages, by key. */
	messageDeletes: { [key: string]: WAMessageKey }
	/** Reactions, by the message they are on. */
	messageReactions: { [key: string]: { key: WAMessageKey; reactions: proto.IReaction[] } }
	/** Receipts, by the message they are about. */
	messageReceipts: { [key: string]: { key: WAMessageKey; userReceipt: proto.IUserReceipt[] } }
	/** Changes to groups, by JID. */
	groupUpdates: { [jid: string]: Partial<GroupMetadata> }
}

/** The name of an event of `sock.ev`. */
export type BaileysEvent = keyof BaileysEventMap

/** Sends events to listeners. `sock.ev` is one. */
export interface BaileysEventEmitter<EventMap = BaileysEventMap> {
	/**
	 * Calls the listener on every event.
	 *
	 * @param event - the event's name
	 * @param listener - gets the event's data
	 */
	on<T extends keyof EventMap>(event: T, listener: (arg: EventMap[T]) => void): void
	/**
	 * Stops calling the listener.
	 *
	 * @param event - the event's name
	 * @param listener - the same function you gave to `on()`
	 */
	off<T extends keyof EventMap>(event: T, listener: (arg: EventMap[T]) => void): void
	/**
	 * Removes every listener of an event.
	 *
	 * @param event - the event's name
	 */
	removeAllListeners<T extends keyof EventMap>(event: T): void
	/**
	 * Sends an event.
	 *
	 * @param event - the event's name
	 * @param arg - the event's data
	 * @returns whether it was sent
	 */
	emit<T extends keyof EventMap>(event: T, arg: EventMap[T]): boolean
}

/**
 * Events that helpers taking an emitter can rely on. Code written for an earlier release
 * may pass an emitter typed without events added in later minor releases.
 */
export type CoreEventMap = Omit<
	BaileysEventMap,
	keyof BusinessEventMap | 'event.notification' | 'chats.lock-settings' | 'chats.clear' | 'favorites.update'
>

/** The part of an emitter that helpers which only send events need */
export type CoreEventSink = Pick<BaileysEventEmitter<CoreEventMap>, 'emit'>
