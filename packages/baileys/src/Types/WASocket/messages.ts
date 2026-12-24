import type Long from 'long'
import type { proto } from 'protococktail'
import type { Transform } from 'stream'
import type { MediaType } from '../../Defaults'
import type { DownloadMediaMessageContext } from '../../Utils/messages'
import type { MediaDownloadOptions } from '../../Utils/messages-media'
import type {
	AnyMessageContent,
	DownloadableMessage,
	MediaConnInfo,
	MessageReceiptType,
	MessageRelayOptions,
	MiscMessageGenerationOptions,
	SendGroupHistoryOptions,
	SendGroupHistoryResult,
	WAMediaUploadFunction,
	WAMessage,
	WAMessageKey
} from '../Message'
import type { AccountSticker, GetRecentStickersOptions } from '../Sticker'

/** A message to star or unstar. */
export type StarredMessageKey = {
	/** The message ID. */
	id: string
	/** Whether you sent the message. */
	fromMe?: boolean
	/** Who sent the message, in groups. */
	participant?: string | null
}

/**
 * Sending messages, receipts and media, and asking the phone for messages.
 *
 * @see https://baileys.wiki/messaging/sending-messages
 */
export type WASocketMessages = {
	/**
	 * Sends any kind of message: text, media, polls, reactions, edits, deletes and more. See
	 * {@link AnyMessageContent} for every kind.
	 *
	 * @param jid - the chat to send to: a user, group, channel or `status@broadcast`
	 * @param content - what to send
	 * @param options - quoting, disappearing messages, scheduling and other send options
	 * @returns the sent message, or `undefined` when `content` only changes the chat's disappearing messages.
	 * Keep it if you want to quote, edit or delete it later
	 * @throws `Boom` 400 for content that can't be sent to this chat
	 *
	 * @example
	 * ```ts
	 * await sock.sendMessage(jid, { text: 'Hello!' })
	 * await sock.sendMessage(jid, { text: 'A reply' }, { quoted: message })
	 * await sock.sendMessage(jid, { image: { url: './photo.jpg' }, caption: 'A photo' })
	 * ```
	 * @see https://baileys.wiki/messaging/sending-messages
	 */
	sendMessage: (
		jid: string,
		content: AnyMessageContent,
		options?: MiscMessageGenerationOptions
	) => Promise<WAMessage | undefined>

	/**
	 * Sends a message you built as protobuf. Unlike {@link WASocketMessages.sendMessage | sendMessage()},
	 * it does not build the content, and does not emit the message in `messages.upsert`.
	 *
	 * @param jid - the chat to send to
	 * @param message - the message content
	 * @param options - the message ID, extra stanza attributes and nodes, and device options
	 * @returns the ID of the sent message
	 */
	relayMessage: (jid: string, message: proto.IMessage, options: MessageRelayOptions) => Promise<string>

	/**
	 * Cancels a message you scheduled with this socket, before it is posted.
	 *
	 * @param jid - the chat the message was scheduled in
	 * @param key - the key `sendMessage()` returned for it
	 * @throws `Boom` 404 if this socket didn't schedule the message, or it was already posted or cancelled
	 */
	unscheduleMessage: (jid: string, key: WAMessageKey) => Promise<void>

	/**
	 * Stars or unstars messages.
	 *
	 * @param jid - the chat the messages are in
	 * @param messages - the messages to change
	 * @param star - `true` to star them, `false` to remove the star
	 */
	star: (jid: string, messages: StarredMessageKey[], star: boolean) => Promise<void>

	/**
	 * Marks messages as read. The sender only sees blue ticks if your read receipts are turned on.
	 *
	 * @param keys - the keys of the messages; they can come from different chats
	 *
	 * @example
	 * ```ts
	 * await sock.readMessages([message.key])
	 * ```
	 * @see https://baileys.wiki/messaging/receipts
	 */
	readMessages: (keys: WAMessageKey[]) => Promise<void>

	/**
	 * Sends receipts for messages in any number of chats, grouped the way WhatsApp expects. Your own
	 * messages are skipped.
	 *
	 * @param keys - the keys of the messages
	 * @param type - the kind of receipt; `undefined` means delivered
	 */
	sendReceipts: (keys: WAMessageKey[], type: MessageReceiptType) => Promise<void>

	/**
	 * Sends one receipt. Prefer {@link WASocketMessages.sendReceipts | sendReceipts()}, which works
	 * out the arguments from the message keys.
	 *
	 * @param jid - the chat the messages are in
	 * @param participant - who sent the messages, in groups and statuses
	 * @param messageIds - the IDs of the messages
	 * @param type - the kind of receipt; `undefined` means delivered
	 * @param receiptClass - `'status'` for receipts of statuses
	 */
	sendReceipt: (
		jid: string,
		participant: string | undefined,
		messageIds: string[],
		type: MessageReceiptType,
		receiptClass?: 'status'
	) => Promise<void>

	/**
	 * Downloads and decrypts the media of a message, using the media server WhatsApp picked for this
	 * connection.
	 *
	 * @param message - the message with the media
	 * @param type - `'buffer'` for the whole file in memory, `'stream'` for large files
	 * @param options - a byte range, and request options
	 * @param ctx - pass a `reuploadRequest` to have the phone upload expired media again
	 * @returns the file, as a `Buffer` or a readable stream
	 *
	 * @example
	 * ```ts
	 * const image = await sock.downloadMediaMessage(message, 'buffer', {})
	 * ```
	 * @see https://baileys.wiki/messaging/media-messages
	 */
	downloadMediaMessage: <Type extends 'buffer' | 'stream'>(
		message: WAMessage,
		type: Type,
		options: MediaDownloadOptions,
		ctx?: DownloadMediaMessageContext
	) => Promise<Type extends 'buffer' ? Buffer : Transform>

	/**
	 * Downloads and decrypts media from its keys, for example those of a quoted message.
	 *
	 * @param message - the media key and where to download from
	 * @param type - the kind of media, which decides how it is decrypted
	 * @param opts - a byte range, and request options
	 * @returns a stream of the file
	 */
	downloadContentFromMessage: (
		message: DownloadableMessage,
		type: MediaType,
		opts?: MediaDownloadOptions
	) => Promise<Transform>

	/**
	 * Asks the phone to upload expired media again. Changes the message's media URL in place and
	 * emits it in `messages.update`.
	 *
	 * @param message - the message whose media can't be downloaded any more
	 * @returns the same message, with the new URL
	 * @throws `Boom` if the phone no longer has the media
	 */
	updateMediaMessage: (message: WAMessage) => Promise<WAMessage>

	/**
	 * Uploads an encrypted file to WhatsApp's media servers. `sendMessage()` does this for you.
	 *
	 * @param encFilePath - the path of the encrypted file
	 * @param opts - its base64 SHA-256, the kind of media and a timeout
	 * @returns where the file can be downloaded from
	 * @throws `Boom` 500 when no server accepts the upload
	 */
	waUploadToServer: WAMediaUploadFunction

	/**
	 * Gets the media servers and the token to upload with. The answer is reused until it expires.
	 *
	 * @param forceGet - ask WhatsApp again even if the last answer is still valid
	 * @returns the servers, the token and how long both last
	 */
	refreshMediaConn: (forceGet?: boolean) => Promise<MediaConnInfo>

	/**
	 * The media server WhatsApp picked for this connection.
	 *
	 * @returns the host name
	 */
	getMediaHost: () => string

	/**
	 * Builds a download URL on this connection's media server.
	 *
	 * @param directPath - the `directPath` of a media message
	 * @returns the full URL; the file behind it is still encrypted
	 */
	getMediaUrl: (directPath: string) => string

	/**
	 * Asks the phone for older messages of a chat. They arrive later in `messaging-history.set`, with
	 * the sync type `ON_DEMAND`.
	 *
	 * @param count - how many messages to ask for; WhatsApp Web asks for 50
	 * @param oldestMsgKey - the key of the oldest message you have in the chat
	 * @param oldestMsgTimestamp - when that message was sent, in **milliseconds**
	 * @returns the ID of the request
	 * @see https://baileys.wiki/advanced/history-sync
	 */
	fetchMessageHistory: (count: number, oldestMsgKey: WAMessageKey, oldestMsgTimestamp: number | Long) => Promise<string>

	/**
	 * Asks the phone for its most recent chats and their latest messages. They arrive later in
	 * `messaging-history.set`, with the sync type `RECENT_CONVERSATIONS_ON_DEMAND`.
	 *
	 * @param conversationCount - how many chats; 10 by default
	 * @param messagesPerConversation - how many messages of each chat; 10 by default
	 * @returns the ID of the request
	 * @throws `Boom` 400 if a count isn't above 0
	 */
	fetchRecentConversations: (conversationCount?: number, messagesPerConversation?: number) => Promise<string>

	/**
	 * Lists the account's recent (sent) stickers. They arrive in history sync at pairing;
	 * with no list yet, or with `{ refresh: true }`, the phone is asked for a fresh one
	 * and this waits up to `timeoutMs` (15000 by default) for its answer. The phone has
	 * to be online, and on an established session it may not answer, so the list is most
	 * reliable from a fresh pairing. Stickers removed from recents are left out, and
	 * installed sticker packs are not synced to linked devices.
	 *
	 * @param options - `refresh` and `timeoutMs`
	 * @returns the recent stickers
	 * @throws `Boom` 400 if `timeoutMs` isn't above 0
	 *
	 * @example
	 * ```ts
	 * const recents = await sock.getRecentStickers()
	 * const fresh = await sock.getRecentStickers({ refresh: true, timeoutMs: 15000 })
	 * ```
	 */
	getRecentStickers: (options?: GetRecentStickersOptions) => Promise<AccountSticker[]>

	/**
	 * Asks the phone to send a message this device couldn't decrypt. Baileys does this on its own
	 * unless `enableAutoPlaceholderResend` is off. The message arrives in `messages.upsert`, with the
	 * request's ID as `requestId`.
	 *
	 * @param messageKey - the key of the missing message
	 * @param msgData - what is already known about the message, merged into the answer
	 * @returns the ID of the request, `'RESOLVED'` if the message arrived before it was sent, or `undefined`
	 * if one is already pending
	 */
	requestPlaceholderResend: (messageKey: WAMessageKey, msgData?: Partial<WAMessage>) => Promise<string | undefined>

	/**
	 * Sends recent group messages to new members, like "Send message history" in WhatsApp. Pass the
	 * messages you have: Baileys keeps none. It picks the ones WhatsApp shares (at most 100, from the
	 * last 30 days) and tells the group.
	 *
	 * Only admins can send history, unless the group allows every member to
	 * (`memberShareGroupHistoryMode`). Baileys doesn't remember who already got it.
	 *
	 * @param groupJid - the group
	 * @param receivers - the members to send the history to
	 * @param messages - the group's messages
	 * @param options - limits, pinned messages and whether to tell the group
	 * @returns the messages sent for the history and the notice
	 */
	sendGroupHistory: (
		groupJid: string,
		receivers: string[],
		messages: WAMessage[],
		options?: SendGroupHistoryOptions
	) => Promise<SendGroupHistoryResult>

	/**
	 * Downloads a group history someone sent you and emits its messages in `messaging-history.set`.
	 * Needed only when `autoImportGroupHistory` is off.
	 *
	 * @param message - the message with the `messageHistoryBundle`
	 * @returns the imported messages
	 * @throws `Boom` 400 if it isn't a bundle someone else sent to a group, 403 if it isn't for you, and
	 * 410 if it is older than 14 days
	 */
	importGroupHistoryBundle: (message: WAMessage) => Promise<WAMessage[]>
}
