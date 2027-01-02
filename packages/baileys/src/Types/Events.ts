import type { Boom } from '@hapi/boom'
import type { proto } from 'protococktail'
import type { LIDCountryCode } from '../Utils/history-country-codes'
import type { AccountNotice } from './AccountNotice'
import type { AuthenticationCreds, LIDMapping } from './Auth'
import type { BusinessAgentUpdate, ChatAssignmentUpdate } from './BusinessAgent'
import type { WACallEvent } from './Call'
import type { Chat, ChatUpdate, PresenceData } from './Chat'
import type { ChatThemeChange } from './ChatTheme'
import type { Contact, ContactLidChange, ContactNumberChange } from './Contact'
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

/** Events needed by helpers that handle chat assignments. */
export type AssignmentEventMap = {
	/** An agent was added, changed or removed. */
	'agent.update': BusinessAgentUpdate
	/** A chat was assigned to an agent, or lost its agent. */
	'chat-assignment.update': ChatAssignmentUpdate
}

/** Events of WhatsApp Business accounts. */
export type BusinessEventMap = AssignmentEventMap & {
	/** The label IDs in their new display order. */
	'labels.reorder': {
		/** Label IDs from first to last. */
		sortedLabelIds: number[]
	}
	/** A chat joined or left a sublist of a predefined business label. */
	'labels.sublist':
		| {
				type: 'set'
				/** ID of the predefined label. */
				predefinedId: number
				/** Chat whose membership changed. */
				chatId: string
				/** New sublist ID. */
				subListId: number
		  }
		| {
				type: 'remove'
				/** ID of the predefined label. */
				predefinedId: number
				/** Chat whose membership changed. */
				chatId: string
		  }
	/** A private business note changed. A deletion only identifies the note. */
	'chat-notes.update':
		| {
				/** ID of the removed note. */
				id: string
				deleted: true
		  }
		| {
				/** Stable note ID for edits. */
				id: string
				deleted: false
				/** Chat address as supplied by the linked device. */
				chatJid: string
				/** Whether the note is plain text or structured. */
				type: 'unstructured' | 'structured'
				/** Plain text when supplied. */
				content: string
				/** Creation time in milliseconds. */
				createdAt?: number
				/** Last edit time in milliseconds. */
				modifiedAt?: number
		  }
	/** A quick reply was saved or deleted. Upsert by ID even during initial sync. */
	'quick-replies.update': {
		/** Pass this as the timestamp when editing or removing the reply. */
		id: string
		/** True when the reply was removed. */
		deleted: boolean
		/** The synced fields, including any associated label IDs. */
		action: proto.SyncActionValue.IQuickReplyAction
	}
}

// TODO: refactor this mess
/**
 * Every event of `sock.ev`, and what its listeners get.
 *
 * @see https://baileys.wiki/concepts/event-reference
 */
export type BaileysEventMap = BusinessEventMap & {
	/** A sticker entered or left the favorites list. */
	'stickers.favorite': {
		/** File hash from the sync index. */
		fileSha256: string
		/** Whether the sticker is now a favorite. */
		isFavorite: boolean
		/** Synced sticker details. */
		sticker: proto.SyncActionValue.IStickerAction
	}
	/** Remove the sticker from recents unless it was sent again after the supplied timestamp. */
	'stickers.remove-recent': {
		/** File hash from the sync index. */
		fileSha256: string
		/** The most recent send known to the removing device, if supplied. */
		lastStickerSentTs?: number
	}
	/** A call log record arrived in app state, including during initial sync. */
	'call-log.sync': {
		/** Synced details of the call. */
		record: proto.ICallLogRecord
	}
	/** The connection changed: it opened or closed, or there is a new QR code. Only what changed is included. */
	'connection.update': Partial<ConnectionState>
	/** The credentials changed. Save them, or the device may be logged out. */
	'creds.update': Partial<AuthenticationCreds>
	/** A part of the chat history arrived from the phone. Newest first. */
	'messaging-history.set': {
		/** The chats. */
		chats: Chat[]

		/** The names of people in the history. */
		contacts: Contact[]

		/** The messages, newest first. */
		messages: WAMessage[]

		/** Unexpired personal statuses from the phone, oldest first. Hide posts with `ignore` set. */
		statuses?: WAMessage[]

		/** Which LIDs and phone numbers belong together. */
		lidPnMappings?: LIDMapping[]

		/** WhatsApp account country codes in this batch. They do not verify identity or location. */
		lidCountryCodes?: LIDCountryCode[]

		/** `true` for the first chunk with chats that was processed, normally the one with the newest chats. */
		isLatest?: boolean

		/** How far the sync is, from 0 to 100. */
		progress?: number | null

		/** The kind of sync the chunk is part of. */
		syncType?: proto.HistorySync.HistorySyncType | null

		/** People who left your groups. */
		pastParticipants?: proto.IPastParticipants[] | null

		/** The number of the chunk. */
		chunkOrder?: number | null

		/** The ID `fetchMessageHistory()` returned, when this answers such a request. */
		peerDataRequestSessionId?: string | null
	}
	/** A history chunk could not be downloaded or decoded. No partial data was imported. */
	'messaging-history.error': {
		/** Kind of history requested by the phone. */
		syncType?: proto.Message.HistorySyncType | null
		/** Chunk number from the notification. */
		chunkOrder?: number | null
		/** For history you asked for, the ID that `fetchMessageHistory` returned, if the phone included it. */
		peerDataRequestSessionId?: string
		/** Whether the failure looks like a temporary network error. */
		retriable: boolean
		/** Number of attempts, including the original download. */
		attempts: number
	}
	/** One kind of history sync finished, or stopped sending more. */
	'messaging-history.status': {
		/** Which sync phase this status refers to. */
		syncType: proto.HistorySync.HistorySyncType
		/** The status of this sync phase. */
		status: 'complete' | 'paused'
		/**
		 * Progress === 100 was received from the server.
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
	'presence.update': {
		/** The chat. */
		id: string
		/** What each person is doing, by JID. A one-to-one chat has one entry. */
		presences: { [participant: string]: PresenceData }
	}

	/** New contacts. */
	'contacts.upsert': Contact[]
	/** Contacts changed. Only what changed is included. */
	'contacts.update': Partial<Contact>[]
	/**
	 * A contact changed their phone number. Baileys keeps sending to the JID you pass, so replace the old one where you
	 * store it. Members who change their number in a group are in `messages.upsert` as before.
	 */
	'contacts.number-change': ContactNumberChange
	/**
	 * A contact got a new LID. WhatsApp doesn't say that the phone number stayed the same, so Baileys moves nothing
	 * over by itself.
	 */
	'contacts.lid-change': ContactLidChange
	/** WhatsApp asks the account to look its contacts up again, because some of them changed. */
	'contacts.sync-request': {
		/** When to do it, in Unix seconds. Missing if WhatsApp didn't say. */
		after?: number
	}

	/** Messages were deleted on your devices, or all messages of a chat. */
	'messages.delete':
		| {
				/** The deleted messages. */
				keys: WAMessageKey[]
		  }
		| {
				/** The chat that lost all its messages. */
				jid: string
				all: true
		  }
	/** Messages changed: their status, an edit, a poll vote, or deletion for everyone. */
	'messages.update': WAMessageUpdate[]
	/** The server acknowledged a different device list for a group message. Requires `detectGroupDistributionMismatch`. */
	'messages.distribution-mismatch': {
		/** The message whose recipients may have changed. */
		key: WAMessageKey
	}
	/** The phone uploaded files again after `updateMediaMessage()` asked for them. */
	'messages.media-update': {
		/** The message the file belongs to. */
		key: WAMessageKey
		/** The phone's encrypted answer, with the file's new location. `updateMediaMessage()` reads it for you. */
		media?: {
			/** The encrypted answer. */
			ciphertext: Uint8Array
			/** The initialization vector it was encrypted with. */
			iv: Uint8Array
		}
		/** Why the phone couldn't upload the file again. */
		error?: Boom
	}[]
	/**
	 * Messages arrived or were sent. `type` is `'notify'` for messages that arrive while you are online, and `'append'`
	 * for the ones this socket sends and the ones that waited while you were offline. `requestId` is set when the phone
	 * sent them because you asked for them.
	 */
	'messages.upsert': {
		/** The messages. */
		messages: WAMessage[]
		/** `'notify'` for messages that arrive while you are online, `'append'` for your own and those you missed offline. */
		type: MessageUpsertType
		/** The request these messages answer, when you asked the phone for them. */
		requestId?: string
	}
	/** Someone reacted to a message. An empty `reaction.text` means the reaction was removed. */
	'messages.reaction': {
		/** The message that got the reaction. */
		key: WAMessageKey
		/** The reaction. `reaction.key` tells who reacted, and an empty `text` means it was removed. */
		reaction: proto.IReaction
	}[]

	/** Someone in a group or status received, read or played your message. */
	'message-receipt.update': MessageUserReceiptUpdate[]

	/** New groups, for example when someone adds you. */
	'groups.upsert': GroupMetadata[]
	/** Groups changed. Only what changed is included. */
	'groups.update': Partial<GroupMetadata>[]
	/** WhatsApp deleted a group or community. */
	'groups.delete': {
		/** Deleted group. */
		id: string
		/** Why WhatsApp deleted it. */
		reason?: string
		/** Who deleted it. */
		author?: string
		/** Server time in Unix seconds. */
		timestamp: number
	}
	/** A subgroup, sibling or parent link changed. The id identifies the group receiving the change. */
	'community.groups.update': {
		/** Group that received the change. */
		id: string
		/** The kind of change. */
		action: 'link' | 'unlink'
		/** Relationship of the affected groups to this group. */
		direction: 'sub_group' | 'parent_group' | 'sibling_group'
		/** Linked or unlinked groups in notification order. */
		groups: {
			/** Group JID. */
			id: string
			/** Group name. */
			subject?: string
			/** When the name changed, in Unix seconds. */
			subjectTime?: number
			/** Whether the linked group is hidden. */
			hiddenGroup?: boolean
		}[]
		/** Why WhatsApp removed the link. */
		reason?: string
		/** Who changed the link. */
		author?: string
		/** Server time in Unix seconds. */
		timestamp: number
	}
	/** Someone gained or lost a role in a linked group. */
	'community-participants.update': {
		/** Group that received the change. */
		id: string
		/** Linked group named in the change. */
		linkedGroupJid?: string
		/** Who made the change. */
		author?: string
		/** Which role change occurred. */
		action: 'promote' | 'demote'
		/** Affected members. */
		participants: GroupParticipant[]
	}
	/** A private invitation was revoked for a participant. */
	'group.invite-revoked': {
		/** Group JID. */
		id: string
		/** Person whose invitation was revoked. */
		participant: string
		/** Original expiration in Unix seconds. */
		expiration: number
		/** Who revoked the invitation. */
		author?: string
	}
	/** A member reported a message. Fetch the reports with groupFetchAdminReports. */
	'group.admin-report': {
		/** Group JID. */
		id: string
		/** Report time in Unix seconds. */
		timestamp: number
	}
	/** These groups need fresh metadata. Pass their JIDs to groupMetadataBatch when ready. */
	'groups.dirty': string[]
	/** WhatsApp confirmed a change of community owner. */
	'community.owner.update': {
		/** The community JID. */
		id: string
		/** Who transferred the community, when supplied. WhatsApp Web shows them as the former owner. */
		oldOwner?: string
		/** The new owner's JID. */
		newOwner: string
		/** When ownership changed, in Unix seconds. */
		timestamp: number
	}
	/** Members joined, left, or became admins, or stopped being ones. */
	'group-participants.update': {
		/** The group. */
		id: string

		/** Who made the change. Missing if WhatsApp names nobody. How members joined is in their `reason`. */
		author: string

		/** The phone number JID of `author`. */
		authorPn?: string

		/** The username of `author`. */
		authorUsername?: string

		/** The members it is about. */
		participants: GroupParticipant[]

		/** What happened to them. */
		action: ParticipantAction
	}
	/** This account requested admission and is awaiting approval. */
	'group.membership-request': {
		/** The group this account requested to join. */
		id: string
		/** How the request was made. */
		method?: string
		/** Parent community of the requested group. */
		parentGroupJid?: string
		/** Server time in Unix seconds. */
		timestamp: number
	}
	/** Someone asked to join a group, or a request was withdrawn or refused. */
	'group.join-request': {
		/** The group. */
		id: string

		/** Who caused the change: the person who asked, or the admin who refused. */
		author: string

		/** The phone number JID of `author`. */
		authorPn?: string

		/** The username of `author`. */
		authorUsername?: string

		/** The LID of the person who wants to join. */
		participant: string

		/** Their phone number JID. */
		participantPn?: string
		/** The applicant's username. */
		participantUsername?: string
		/** Parent community of the requested group. */
		parentGroupJid?: string
		/** Whether WhatsApp asks clients to hide the system message. */
		suppressSystemMessage?: boolean

		/** What happened to the request. */
		action: RequestJoinAction

		/** How they asked to join. */
		method: RequestJoinMethod
	}
	/*	update the labels assigned to a group participant */
	/** A member of a group changed their tag. */
	'group.member-tag.update': {
		/** The group. */
		groupId: string

		/** The member. */
		participant: string

		/** The member's other address: the phone number JID when `participant` is a LID, or the LID. */
		participantAlt?: string
		/** The new tag; an empty string when the member removed their tag. */
		label: string

		/** Whether the member turned on the "Admin" badge next to their name. Only counts while they are an admin. */
		showAdminBadge?: boolean

		/** When the label was edited, in Unix seconds. Use this to order updates across history and live messages. */
		labelTimestamp?: number
		/** When the message was sent, in Unix seconds. Absent for a history snapshot. */
		messageTimestamp?: number
	}

	/** Someone set or removed the shared theme of a chat. */
	'chat-theme.update': ChatThemeChange

	/** The full list of people you blocked. */
	'blocklist.set': {
		/** The JIDs. */
		blocklist: string[]
	}
	/** You blocked or unblocked people. */
	'blocklist.update': {
		/** The JIDs of the people it is about. */
		blocklist: string[]
		/** `'add'` when you blocked them, `'remove'` when you unblocked them. */
		type: 'add' | 'remove'
	}

	/** A call came in, or its state changed. */
	call: WACallEvent[]
	/** A label was created, changed or deleted. */
	'labels.edit': Label
	/** A label was put on a chat or message, or taken off. */
	'labels.association': {
		/** The label, and what it is on. */
		association: LabelAssociation
		/** `'add'` when it was put on, `'remove'` when it was taken off. */
		type: 'add' | 'remove'
	}

	/** The number of reactions to a channel post changed. */
	'newsletter.reaction': {
		/** The channel. */
		id: string

		/** The post's ID on the server. */
		server_id: string

		/** The reaction that changed. */
		reaction: {
			/** The emoji. */
			code?: string
			/** Always `1`, not the total. `newsletterFetchMessages()` can ask for the totals. */
			count?: number
			/** `true` when a reaction was removed. */
			removed?: boolean
		}
	}
	/** The number of views of a channel post changed. */
	'newsletter.view': {
		/** The channel. */
		id: string
		/** The post's ID on the server. */
		server_id: string
		/** How many views it has now. */
		count: number
	}
	/** Someone's role in a channel changed. */
	'newsletter-participants.update': {
		/** The channel. */
		id: string
		/** Who made the change. */
		author: string
		/** Whose role changed. */
		user: string
		/** Their new role, for example `'ADMIN'`. */
		new_role: string
		/** What happened, for example `'promote'`. */
		action: string
	}
	/** A channel's settings changed. */
	'newsletter-settings.update': {
		/** The channel. */
		id: string
		/** The settings that changed, as WhatsApp sent them. */
		update: any
	}

	/**
	 * The state of WhatsApp's own notices to the account changed on another device, for example because its owner
	 * accepted new terms on the phone. Baileys never accepts a notice.
	 */
	'account.notice': AccountNotice[]

	/** The limit of messages to new chats changed. `getNewChatQuota` tells how much is left. */
	'message-capping.update': NewChatMessageCapInfo
	/** News about an event: an invitation, a change, an answer, a reminder, or that it was deleted. */
	'event.notification': SharableEventNotification

	/** A chat was locked or unlocked. */
	'chats.lock': {
		/** The chat. */
		id: string
		/** Whether it is locked now. */
		locked: boolean
	}
	/** The settings of the locked chats folder. The secret code itself isn't included. */
	'chats.lock-settings': {
		/** Whether the folder is hidden from the chat list. */
		hideLockedChats: boolean
		/** Whether a secret code is set. */
		hasSecretCode: boolean
	}
	/**
	 * A chat was cleared: its messages up to the end of `messageRange` are gone, except starred ones if `keepStarred`
	 * is set.
	 */
	'chats.clear': {
		/** The chat. */
		id: string

		/** Whether starred messages stay. */
		keepStarred: boolean

		/** Which messages are gone: those up to its last timestamp. */
		messageRange: proto.SyncActionValue.ISyncActionMessageRange
	}
	/** The full list of favorite chats, in order. */
	'favorites.update': {
		/** The JIDs of the chats. */
		ids: string[]
	}
	/** You muted or unmuted the statuses of a person or group. */
	'status-mute.update': {
		/** The JID of the person or group. */
		id: string
		/** The corresponding LID or phone number JID, when known locally. */
		idAlt?: string
		/** Whether the statuses are muted. */
		muted: boolean
	}
	/** A setting of the account changed. `setting` says which. */
	'settings.update':
		| {
				setting: 'unarchiveChats'
				/** The new value. */
				value: boolean
		  }
		| {
				setting: 'locale'
				/** The new value. */
				value: string
		  }
		| {
				setting: 'disableLinkPreviews'
				/** The new value. */
				value: proto.SyncActionValue.IPrivacySettingDisableLinkPreviewsAction
		  }
		| {
				setting: 'timeFormat'
				/** The new value. */
				value: proto.SyncActionValue.ITimeFormatAction
		  }
		| {
				setting: 'privacySettingRelayAllCalls'
				/** The new value. */
				value: proto.SyncActionValue.IPrivacySettingRelayAllCalls
		  }
		| {
				setting: 'statusPrivacy'
				/** The new value. */
				value: proto.SyncActionValue.IStatusPrivacyAction
		  }
		| {
				setting: 'notificationActivitySetting'

				/** The new value. */
				value: proto.SyncActionValue.NotificationActivitySettingAction.NotificationActivitySetting
		  }
		| {
				setting: 'channelsPersonalisedRecommendation'

				/** The new value. */
				value: proto.SyncActionValue.IPrivacySettingChannelsPersonalisedRecommendationAction
		  }
}

/** Events that are waiting to be sent together. */
export type BufferedEventData = {
	/** The history that arrived. */
	historySets: {
		/** The chats, by JID. */
		chats: { [jid: string]: Chat }

		/** The contacts, by JID. */
		contacts: { [jid: string]: Contact }

		/** The messages, by key. */
		messages: { [uqId: string]: WAMessage }

		/** Personal statuses from the phone. */
		statuses?: WAMessage[]

		/** Which LIDs and phone numbers belong together. */
		lidPnMappings?: Map<string, LIDMapping>

		/** WhatsApp account country codes by LID for the current batch. */
		lidCountryCodes?: Map<string, LIDCountryCode>

		/** Whether no history is waiting. */
		empty: boolean

		/** Whether one of the chunks was the latest. */
		isLatest: boolean

		/** How far the sync is, from 0 to 100. */
		progress?: number | null

		/** The kind of sync. */
		syncType?: proto.HistorySync.HistorySyncType

		/** People who left your groups. */
		pastParticipants?: proto.IPastParticipants[]

		/** The number of the last chunk. */
		chunkOrder?: number | null

		/** The request this history answers. */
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
	| keyof BusinessEventMap
	| 'stickers.favorite'
	| 'stickers.remove-recent'
	| 'messaging-history.error'
	| 'call-log.sync'
	| 'event.notification'
	| 'chats.lock-settings'
	| 'chats.clear'
	| 'favorites.update'
	| 'status-mute.update'
	| 'community.owner.update'
>

/** The part of an emitter that helpers which only send events need. */
export type CoreEventSink = Pick<BaileysEventEmitter<CoreEventMap>, 'emit'>
