import type { proto } from 'protococktail'
import type { AccountSettings } from './Auth'
import type { QuickReplyAction } from './Bussines.js'
import type { BufferedEventData } from './Events'
import type { LabelActionBody } from './Label'
import type { ChatLabelAssociationActionBody } from './LabelAssociation'
import type { MessageLabelAssociationActionBody } from './LabelAssociation'
import type { MinimalMessage, WAMessage, WAMessageKey } from './Message'

/** Who can see something: everyone, your contacts, your contacts except some, or nobody. */
export type WAPrivacyValue = 'all' | 'contacts' | 'contact_blacklist' | 'none'

/** Who sees when you are online: everyone, or the people who see your last seen. */
export type WAPrivacyOnlineValue = 'all' | 'match_last_seen'

/** Who can add you to groups. `'contact_blacklist'` means your contacts except the ones you excluded. */
export type WAPrivacyGroupAddValue = 'all' | 'contacts' | 'contact_blacklist'

/**
 * A setting that can leave people out: last seen (`'last'`), profile picture (`'profile'`), About (`'status'`) or
 * who can add you to groups (`'groupadd'`).
 */
export type WAPrivacyExceptionCategory = 'last' | 'profile' | 'status' | 'groupadd'

/** Someone a privacy setting leaves out. */
export type PrivacyExceptionUser = {
	/** The person's LID, or their phone number JID if WhatsApp gave no LID. */
	id: string
	/** The person's LID, if known. */
	lid?: string
	/** The person's phone number JID, if known. */
	phoneNumber?: string
	/** The person's username, if WhatsApp gave it. */
	username?: string
}

/** The people "My contacts except…" leaves out for one privacy setting. */
export type PrivacyExceptions = {
	/** The setting the list belongs to. */
	category: WAPrivacyExceptionCategory
	/** The people it leaves out. */
	users: PrivacyExceptionUser[]
	/** Whether WhatsApp gave the list by LID or by phone number. */
	addressingMode: 'lid' | 'pn'
	/** WhatsApp's name for this version of the list. Missing if the list was never set. */
	dhash?: string
}

/** Whether read receipts (blue ticks) are on. */
export type WAReadReceiptsValue = 'all' | 'none'

/** Who can call you: everyone, or only people you know. */
export type WAPrivacyCallValue = 'all' | 'known'

/** Who can start a chat with you: everyone, or only your contacts. */
export type WAPrivacyMessagesValue = 'all' | 'contacts'

/** What someone is doing in a chat, or whether they are online. */
export type WAPresence = 'unavailable' | 'available' | 'composing' | 'recording' | 'paused'

/**
 * The names of the collections WhatsApp splits synced settings into.
 *
 * @see https://baileys.wiki/concepts/app-state
 */
export const ALL_WA_PATCH_NAMES = [
	'critical_block',
	'critical_unblock_low',
	'regular_high',
	'regular_low',
	'regular'
] as const

/** The name of a collection of synced settings. */
export type WAPatchName = (typeof ALL_WA_PATCH_NAMES)[number]

/** What someone is doing in a chat. */
export interface PresenceData {
	/** Whether the person is online, offline, typing or recording. */
	lastKnownPresence: WAPresence
	/** When the person was last online, in Unix seconds, if they share it. */
	lastSeen?: number
	/** How many members of the group are online. */
	groupOnlineCount?: number
}

/** An AI bot that WhatsApp offers. */
export type BotListInfo = {
	/** The bot's JID. */
	jid: string
	/** The ID of the bot's persona. */
	personaId: string
}

/** One change to the account's synced settings, decrypted. */
export type ChatMutation = {
	/** Whether the setting was set or removed. */
	operation?: proto.SyncdMutation.SyncdOperation
	/** The new value. */
	syncAction: proto.ISyncActionData
	/** What changed: the name of the action, followed by the chat or message it is about. */
	index: string[]
}

/** A change to send to the account's synced settings with `appPatch()`. `chatModify()` builds it for you. */
export type WAPatchCreate = {
	/** The new value. */
	syncAction: proto.ISyncActionValue
	/** What changes: the name of the action, followed by the chat or message it is about. */
	index: string[]
	/** The collection the setting is in. */
	type: WAPatchName
	/** The version of the action. */
	apiVersion: number
	/** Whether to set or remove the setting. */
	operation: proto.SyncdMutation.SyncdOperation
}

/** A chat, with its unread count, mute, pin and other settings. */
export type Chat = proto.IConversation & {
	/** When the last message of the chat arrived, in Unix seconds. */
	lastMessageRecvTimestamp?: number
	/**
	 * For groups: whether to share recent messages by default when adding members,
	 * synced through the `group_history_toggle` app state action
	 */
	groupHistoryToggle?: boolean
}

/** The parts of a chat that changed. */
export type ChatUpdate = Partial<
	Chat & {
		/**
		 * Decides whether the update still applies, once the events around it are known. Baileys uses it for changes that
		 * arrive with the history sync, and you don't get it in your listeners.
		 *
		 * @returns `true` to apply the update, `false` to drop it, `undefined` to wait
		 */
		conditional: (bufferedData: BufferedEventData) => boolean | undefined
		/** When it last changed. */
		timestamp?: number
	}
>

/**
 * The last messages of a chat, newest first. The change covers these messages and everything older than the last one, so
 * don't leave any out in between. The newest message alone is enough.
 */
export type LastMessageList = MinimalMessage[] | proto.SyncActionValue.ISyncActionMessageRange

/**
 * A change to a chat or setting, for `chatModify()`. Use one form at a time.
 *
 * @see https://baileys.wiki/messaging/chat-management
 */
export type ChatModification =
	| {
			/** `true` archives the chat and unpins it, `false` unarchives it. */
			archive: boolean
			/** The chat's last messages, newest first. */
			lastMessages: LastMessageList
	  }
	| {
			/** Your new name, as people who don't have you in their contacts see it. */
			pushNameSetting: string
	  }
	| {
			/** `true` pins the chat and unarchives it, `false` unpins it. */
			pin: boolean
			/** The chat's last messages, newest first. They tell your other devices up to where the unarchive applies. */
			lastMessages?: LastMessageList
	  }
	| {
			/** When the mute ends, in Unix milliseconds. `-1` mutes with no end, `null` unmutes. */
			mute: number | null
	  }
	| {
			/** Removes the chat's messages and keeps the chat. */
			clear: boolean
			/** The chat's last messages, newest first. */
			lastMessages: LastMessageList
			/** Keep starred messages when clearing the chat (default: false). */
			keepStarred?: boolean
	  }
	| {
			/**
			 * Deletes one message on your devices only. `timestamp` is the message's, and `deleteMedia` also deletes the
			 * downloaded file.
			 */
			deleteForMe: {
				/** Also delete the downloaded file. */
				deleteMedia: boolean
				/** The message. */
				key: WAMessageKey
				/** When the message was sent, in Unix seconds. */
				timestamp: number
			}
	  }
	| {
			/** Stars or unstars messages. */
			star: {
				/** `participant` is needed for someone else's message in a group. */
				messages: {
					/** The message's ID. */
					id: string
					/** Whether you sent it. */
					fromMe?: boolean
					/** Who sent it. Needed for someone else's message in a group. */
					participant?: string | null
				}[]

				/** `true` stars the messages, `false` removes the star. */
				star: boolean
			}
	  }
	| {
			/** `true` marks the chat as read, `false` as unread. */
			markRead: boolean
			/** The chat's last messages, newest first. */
			lastMessages: LastMessageList
	  }
	| {
			/** Deletes the chat. */
			delete: true
			/** The chat's last messages, newest first. */
			lastMessages: LastMessageList
	  }
	| {
			/** Saves the contact, or removes it with `null`. */
			contact: proto.SyncActionValue.IContactAction | null
	  }
	| {
			/** Turns link previews off or on for the account. */
			disableLinkPreviews: proto.SyncActionValue.IPrivacySettingDisableLinkPreviewsAction
	  }
	| {
			/** Mutes or unmutes the statuses of this person or group on all devices. */
			statusMute: boolean
	  }
	| {
			/** Replaces who sees the statuses you post, and your custom lists. */
			statusAudience: proto.SyncActionValue.IStatusPrivacyAction
	  }
	| {
			/** Assigns the chat to an agent of the business. An empty `agentId` removes the assignment. */
			chatAssignment: {
				/** The agent's ID, or an empty string for no agent. */
				agentId: string
			}
	  }
	// Label
	| {
			/** Creates, changes or deletes a label. */
			addLabel: LabelActionBody
	  }
	// Label assosiation
	| {
			/** Puts a label on the chat. */
			addChatLabel: ChatLabelAssociationActionBody
	  }
	| {
			/** Takes a label off the chat. */
			removeChatLabel: ChatLabelAssociationActionBody
	  }
	| {
			/** Puts a label on a message. */
			addMessageLabel: MessageLabelAssociationActionBody
	  }
	| {
			/** Takes a label off a message. */
			removeMessageLabel: MessageLabelAssociationActionBody
	  }
	| {
			/** Creates, changes or deletes a quick reply. */
			quickReply: QuickReplyAction
	  }
	/** group only: share recent messages by default when adding members (`group_history_toggle`) */
	| {
			/** Whether to share recent messages by default when you add members. Groups only. */
			groupHistoryToggle: boolean
	  }

/** When each chat last got a message, by JID. */
export type InitialReceivedChatsState = {
	[jid: string]: {
		/** the last message received from the other party */
		lastMsgRecvTimestamp?: number
		/** the absolute last message in the chat */
		lastMsgTimestamp: number
	}
}

/** What the first sync of the account's settings needs to know. */
export type InitialAppStateSyncOptions = {
	/** The account's settings. */
	accountSettings: AccountSettings
}

/** What a report of a chat contains. */
export type ReportChatOptions = {
	/**
	 * The messages to show WhatsApp, up to 210. They must be from the chat, and not your own. WhatsApp can read them
	 * then and open their media, so ask the person who uses your app first. Pass an empty list to report the chat
	 * without any message.
	 */
	messages: WAMessage[]
	/** The name of the group. Baileys looks it up if you leave it out. */
	subject?: string
}

/** WhatsApp's answer to a report. */
export type ReportChatResult = {
	/** WhatsApp's ID of the report. Missing if WhatsApp gave none. */
	reportId?: string
}
