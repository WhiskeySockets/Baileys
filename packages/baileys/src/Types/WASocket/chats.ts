import type { proto } from 'protococktail'
import type { USyncQueryResultList } from '../../WAUSync'
import type { BotListInfo, ChatModification, ReportChatOptions, ReportChatResult, WAPresence } from '../Chat'
import type { ResolvedUsername } from '../Username'

/** An account found on WhatsApp. */
export type OnWhatsAppResult = {
	/** The account's phone number JID, when WhatsApp gives it, otherwise the JID you asked about. */
	jid: string
	/** `true` for every result; accounts that don't exist are left out. */
	exists: boolean
	/** The account's LID, when WhatsApp gives it. */
	lid?: string
}

/**
 * Chat settings, presence, and looking people up.
 *
 * @see https://baileys.wiki/messaging/chat-management
 */
export type WASocketChats = {
	/**
	 * Changes a chat on all your devices: archive, mute, pin, mark read or unread, clear, delete and
	 * more. See {@link ChatModification} for every change.
	 *
	 * Archiving, clearing, deleting and marking as read or unread need the chat's last messages. A wrong
	 * list can make WhatsApp log out your linked devices.
	 *
	 * @param mod - what to change
	 * @param jid - the chat; an empty string for changes that aren't about a chat
	 * @throws `Boom` 409 if another device archives or pins the chat while you do. Nothing is changed then
	 *
	 * @example
	 * ```ts
	 * // mute for 8 hours: `mute` is the time it ends, in milliseconds
	 * await sock.chatModify({ mute: Date.now() + 8 * 60 * 60 * 1000 }, jid)
	 * ```
	 * @see https://baileys.wiki/messaging/chat-management
	 */
	chatModify: (mod: ChatModification, jid: string) => Promise<void>

	/**
	 * Replaces the ordered list of favorite chats. An empty list clears it.
	 * Save the last `favorites.update` event next to your session and build the list from it. The event is not
	 * sent again after a restart, and whatever you leave out is removed. If you never received one, change the
	 * favorites in the app once: every change sends the full list. This call overwrites
	 * changes already synced before it began without reporting a conflict.
	 * @param orderedJids - Up to 100 distinct users or groups. The first occurrence wins.
	 * @throws Boom 409 if another device changed the list during sync. Retry with the last `favorites.update` list.
	 */
	setFavorites: (orderedJids: readonly string[]) => Promise<void>

	/**
	 * Shows you as online or offline, or as typing or recording in a chat.
	 *
	 * @param type - `'available'` or `'unavailable'` for the whole account; `'composing'`, `'recording'` or
	 * `'paused'` for one chat
	 * @param toJid - the chat; required for `'composing'`, `'recording'` and `'paused'`
	 *
	 * @example
	 * ```ts
	 * await sock.sendPresenceUpdate('composing', jid)
	 * ```
	 * @see https://baileys.wiki/features/presence
	 */
	sendPresenceUpdate: (type: WAPresence, toJid?: string) => Promise<void>

	/**
	 * Asks to be told when someone is online or typing. The changes arrive in `presence.update`. Ask again
	 * after a reconnect.
	 *
	 * @param toJid - the person or group
	 */
	presenceSubscribe: (toJid: string) => Promise<void>

	/**
	 * Checks which phone numbers have WhatsApp. Numbers that don't are left out of the answer.
	 *
	 * @param phoneNumber - phone numbers in international format, phone number JIDs or LIDs
	 * @returns the accounts found, or `undefined` if WhatsApp didn't answer
	 *
	 * @example
	 * ```ts
	 * const [account] = (await sock.onWhatsApp('15551234567')) ?? []
	 * if (account) await sock.sendMessage(account.jid, { text: 'Hello!' })
	 * ```
	 */
	onWhatsApp: (...phoneNumber: string[]) => Promise<OnWhatsAppResult[] | undefined>

	/**
	 * Gets the link of someone's profile picture, or of a group's. The link expires.
	 *
	 * @param jid - the person or group
	 * @param type - `'preview'` for a small picture (the default), `'image'` for the full one
	 * @param timeoutMs - how long to wait for the answer
	 * @returns the link, or `undefined` if there is none
	 * @throws `Boom` when there is no picture or you may not see it
	 */
	profilePictureUrl: (jid: string, type?: 'preview' | 'image', timeoutMs?: number) => Promise<string | undefined>

	/**
	 * Reads people's About text.
	 *
	 * @param jids - the people
	 * @returns one entry per person, with a {@link StatusData} in `status`, or `undefined` if WhatsApp didn't answer
	 */
	fetchStatus: (...jids: string[]) => Promise<USyncQueryResultList[] | undefined>

	/**
	 * Reads how long messages last by default in new chats people start. This isn't the timer of a chat
	 * you already have: that comes in `chats.update`, and in `ephemeralDuration` of `groupMetadata()`.
	 *
	 * @param jids - the people
	 * @returns one entry per person, with a {@link DisappearingModeData} in `disappearing_mode`
	 */
	fetchDisappearingDuration: (...jids: string[]) => Promise<USyncQueryResultList[] | undefined>

	/**
	 * Reads people's usernames. Also emits them in `contacts.update`.
	 *
	 * @param jids - the people
	 * @returns one entry per person; `username` is `null` if they have none
	 * @see https://baileys.wiki/features/usernames
	 */
	fetchUsernames: (...jids: string[]) => Promise<{ id: string; username: string | null }[]>

	/**
	 * Finds the account with a username.
	 *
	 * @param username - the username, with or without `@`
	 * @param options - the account's username key as `key`, if it has one
	 * @returns the account's LID, `{ keyRequired: true }` if the key is missing or wrong, or `null` if nobody has
	 * the username
	 */
	resolveUsername: (username: string, options?: { key?: string }) => Promise<ResolvedUsername>

	/**
	 * Gives someone's username if this socket has already seen it, without asking WhatsApp.
	 *
	 * @param jid - the person
	 * @returns the username without `@`, or `undefined` if it isn't known
	 */
	getKnownUsername: (jid: string) => string | undefined

	/**
	 * Saves someone to your contacts, or changes their name there.
	 *
	 * @param jid - the person
	 * @param contact - the name to save, and whether to save it to the phone's address book
	 */
	addOrEditContact: (jid: string, contact: proto.SyncActionValue.IContactAction) => Promise<void>

	/**
	 * Removes someone from your contacts.
	 *
	 * @param jid - the person
	 */
	removeContact: (jid: string) => Promise<void>

	/**
	 * Lists the people you blocked. Also emits them in `blocklist.set`.
	 *
	 * @returns their JIDs
	 */
	fetchBlocklist: () => Promise<(string | undefined)[]>

	/**
	 * Blocks or unblocks someone. A LID is enough, also for people whose phone number you don't know.
	 *
	 * @param jid - the person's phone number JID or LID
	 * @param action - `'block'` or `'unblock'`
	 * @throws `Boom` 400 if Baileys doesn't know the LID of the phone number. Look the number up with
	 * `onWhatsApp()` first
	 */
	updateBlockStatus: (jid: string, action: 'block' | 'unblock') => Promise<void>

	/**
	 * Reports a person or a group to WhatsApp. Only the messages you pass go with the report, without the messages
	 * they quote and without the secrets of the chat. Media goes with its own key, as in WhatsApp Web, so WhatsApp can
	 * open it. It doesn't block the person, leave the group or delete the chat.
	 *
	 * @param jid - the person or group
	 * @param options - the messages to show WhatsApp
	 * @returns the ID of the report, if WhatsApp gave one
	 * @throws `Boom` 400 if a message is your own, is from another chat or has no content, or if the chat isn't a
	 * person or a group. Nothing is sent then
	 *
	 * @example
	 * ```ts
	 * const { reportId } = await sock.reportChat(message.key.remoteJid!, { messages: [message] })
	 * ```
	 */
	reportChat: (jid: string, options: ReportChatOptions) => Promise<ReportChatResult>

	/**
	 * Lists the AI bots WhatsApp offers.
	 *
	 * @returns their JIDs and persona IDs
	 */
	getBotListV2: () => Promise<BotListInfo[]>
}
