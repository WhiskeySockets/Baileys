import type { Agent } from 'https'
import type { proto } from 'protococktail'
import type { URL } from 'url'
import type { ILogger } from '../Utils/logger'
import type { AuthenticationState, LIDMapping, SignalAuthState, TransactionCapabilityOptions } from './Auth'
import type { GroupMetadata } from './GroupMetadata'
import type { MediaConnInfo, WAMessageKey } from './Message'
import type { SignalRepositoryWithLIDStore } from './Signal'
import type { DisconnectInitiator } from './State'

/** A version of WhatsApp Web, for example `[2, 3000, 1023223821]`. */
export type WAVersion = [number, number, number]
/**
 * How this device looks in the list of linked devices: operating system, browser and version. {@link BrowsersMap}
 * has ready-made values.
 */
export type WABrowserDescription = [string, string, string]

/** A cache Baileys can use. `NodeCache` from `@cacheable/node-cache` fits, and so does a wrapper around Redis. */
export type CacheStore = {
	/** Get a cached key and change the stats. */
	get<T>(key: string): Promise<T> | T | undefined
	/** Set a key in the cache. */
	set<T>(key: string, value: T): Promise<void> | void | number | boolean
	/** Delete a key from the cache. */
	del(key: string): void | Promise<void> | number | boolean
	/** Flush all data. */
	flushAll(): void | Promise<void>
	/** Stops the cache's timers and connections. */
	close?: () => void
}

/** A cache that may also read and write several keys at once, which is faster over a network. */
export type PossiblyExtendedCacheStore = CacheStore & {
	/** Reads several keys. Leaves out the ones that aren't cached. */
	mget?: <T>(keys: string[]) => Promise<Record<string, T | undefined>>
	/** Writes several keys. */
	mset?: <T>(entries: { key: string; value: T }[]) => Promise<void> | void | number | boolean
	/** Deletes several keys. */
	mdel?: (keys: string[]) => void | Promise<void> | number | boolean
}

/** A message changed for one device by `patchMessageBeforeSending`. */
export type PatchedMessageWithRecipientJID = proto.IMessage & {
	/**
	 * The device that gets this version of the message. Needed in each entry of an array; a single message without it goes
	 * to every device.
	 */
	recipientJid?: string
}

/** A key that certificates of WhatsApp's servers must be signed with. */
export type NoiseCertificateRoot = {
	/** 32-byte Curve25519 public key that signs the intermediate certificate. */
	publicKey: Uint8Array
	/** Serial of the root, which the intermediate names as its issuer. Defaults to 0. */
	serial?: number
}

/**
 * Sizing for the in-memory cache of sent messages that answers retry receipts.
 * See `SocketConfig.recentMessageCache`.
 */
export type RecentMessageCacheOptions = {
	/**
	 * Optional object reused across reconnects of one linked account to retain
	 * recent group messages and group-status markers. Use a separate object per
	 * account and discard it on logout or re-pairing.
	 */
	groupReconnectScope?: object
	/**
	 * Most messages to keep. When full, the least recently used message is
	 * dropped. Defaults to 256.
	 */
	maxMessages?: number
	/**
	 * How long a message stays in the cache, in milliseconds. `0`, `Infinity`
	 * or leaving it unset means no time limit: messages only leave when newer
	 * ones push them out.
	 */
	ttlMs?: number
}

/** Options for the HTTP requests Baileys makes. */
export type HttpRequestOptions = RequestInit & {
	/** Undici dispatcher, for example a ProxyAgent. Bun's built-in undici cannot use one; pass `agent` there. */
	dispatcher?: any
	/** Node http(s) Agent, for example an HttpsProxyAgent or SocksProxyAgent. Works on every runtime. */
	agent?: Agent
}

/**
 * Every option of `makeWASocket()`. All of them have a default except `auth`.
 *
 * @see https://baileys.wiki/concepts/socket-config
 */
export type SocketConfig = {
	/**
	 * Which encryption sessions statuses use: 0 disabled, 1 receiver, 2 sender, 3 forced. It is the value of WhatsApp's
	 * `status_infra_1_1_session_split` setting. Without it, Baileys only follows the mode a status says it uses.
	 */
	getStatusSessionMode?: () => 0 | 1 | 2 | 3
	/**
	 * The WebSocket URL to connect to. Change it only for a mock server.
	 * @default 'wss://web.whatsapp.com/ws/chat'
	 */
	waWebSocketUrl: string | URL
	/**
	 * Root key the server's Noise certificate chain must lead back to.
	 * Leave unset to trust only WhatsApp's own root. Set it only for a mock or test server.
	 */
	noiseCertificateRoot?: NoiseCertificateRoot
	/**
	 * How long to wait for the WebSocket to open before the connection fails, in milliseconds.
	 * @default 20000
	 */
	connectTimeoutMs: number
	/**
	 * How long to wait for the answer to a query, in milliseconds. `undefined` waits forever.
	 * @default 60000
	 */
	defaultQueryTimeoutMs: number | undefined
	/**
	 * How often to ping WhatsApp, in milliseconds. The connection closes when nothing arrives within this time plus 5
	 * seconds. If the process was blocked or asleep in between for more than about 2 seconds, it sends another ping first
	 * and waits about 10 seconds more.
	 * @default 30000
	 */
	keepAliveIntervalMs: number
	/**
	 * Connect as soon as the socket is created. Defaults to `true`, which is the
	 * behavior of every release so far.
	 *
	 * Set it to `false` to create the socket without connecting and call
	 * `await sock.connect()` yourself. Such a socket also manages its own
	 * connection: after a disconnect it stays usable, `connect()` can be called
	 * again, and it reconnects by itself according to `reconnect`. With `true`, a
	 * closed socket is destroyed and a new one must be created, as before.
	 */
	autoConnect?: boolean
	/**
	 * Reconnect policy for sockets created with `autoConnect: false`. Ignored otherwise.
	 * - `true` or omitted: use `defaultReconnectPolicy`
	 * - `false`: never reconnect by itself
	 * - a function: return the delay in ms before the next attempt, or `false` to stop
	 */
	reconnect?: boolean | ReconnectPolicy
	/**
	 * Used the mobile API instead of WhatsApp Web's.
	 * @deprecated This feature has been removed.
	 */
	mobile?: boolean
	/**
	 * A proxy for the WebSocket connection, for example a `SocksProxyAgent`.
	 * @see https://baileys.wiki/concepts/socket-config#agent-and-fetchagent
	 */
	agent?: Agent
	/**
	 * Where to log. Any logger with the methods of pino works. `trace` logs every stanza, with private data in it.
	 */
	logger: ILogger
	/** The WhatsApp Web version to connect as. Keep the default: it was tested with this version of Baileys. */
	version: WAVersion
	/**
	 * The system and browser WhatsApp shows in the list of linked devices, made with {@link Browsers}. A desktop app gets
	 * more history than a browser.
	 * @default Browsers.macOS('Chrome')
	 */
	browser: WABrowserDescription
	/** A display name to send when registering a new device. Mock servers use it to pick a phone number. */
	pushName?: string
	/**
	 * A proxy for media uploads and downloads, history sync and app state downloads.
	 * @see https://baileys.wiki/concepts/socket-config#agent-and-fetchagent
	 */
	fetchAgent?: Agent
	/**
	 * Printed the QR code in the terminal.
	 * @deprecated This feature has been removed. Read `qr` from the `connection.update` event and show it yourself.
	 */
	printQRInTerminal?: boolean
	/**
	 * Emit events for what this socket does itself, such as `messages.upsert` for a message you send.
	 * @default true
	 */
	emitOwnEvents: boolean
	/**
	 * Download the message history an admin shares when you join a group, and emit it as `messaging-history.set`.
	 * `sock.importGroupHistoryBundle(msg)` does it for one group.
	 * @default false
	 */
	autoImportGroupHistory?: boolean
	/**
	 * Media servers to try before the ones WhatsApp assigns.
	 * @default []
	 */
	customUploadHosts: MediaConnInfo['hosts']
	/**
	 * How long to wait before asking a sender to send a message again, in milliseconds.
	 * @default 250
	 */
	retryRequestDelayMs: number
	/**
	 * How many times to ask for a message that can't be decrypted.
	 * @default 5
	 */
	maxMsgRetryCount: number
	/**
	 * How long each QR code is valid, in milliseconds. By default the first lasts 60 seconds and the others 20.
	 */
	qrTimeout?: number
	/**
	 * The credentials and keys of the linked device, from `useSqliteAuthState()`, `useMultiFileAuthState()` or your own
	 * store. The only required option.
	 * @see https://baileys.wiki/authentication/session-management
	 */
	auth: AuthenticationState
	/**
	 * Says whether to download a part of the chat history. By default everything except the `FULL` parts.
	 * @see https://baileys.wiki/concepts/history-sync
	 */
	shouldSyncHistoryMessage: (msg: proto.Message.IHistorySyncNotification) => boolean
	/**
	 * How saving to the key store is retried when it fails.
	 * @default { maxCommitRetries: 10, delayBetweenTriesMs: 3000 }
	 */
	transactionOpts: TransactionCapabilityOptions
	/**
	 * Show you as online when the socket connects. The phone gets no notifications while you are online; set it to `false`
	 * to keep them.
	 * @default true
	 */
	markOnlineOnConnect: boolean
	/**
	 * Your country as two letters, for example `'BR'`. Sent to WhatsApp as part of the locale.
	 * @default 'US'
	 */
	countryCode: string
	/**
	 * Remembers uploaded files, so sending the same `{ url }` again skips the upload. The values are binary. None by default.
	 */
	mediaCache?: CacheStore
	/**
	 * Uploads a file once and points to that upload in later messages with the same file, for up to two days, as WhatsApp
	 * Web does. Only the location, the keys and the thumbnail of the last 32 files are kept in memory. View-once media,
	 * channels, bots, businesses hosted by Meta, documents with a `previewImage` and your own `upload` function always
	 * upload.
	 * @default true
	 */
	reuseUploads?: boolean
	/**
	 * Counts how often each message was retried. Pass your own to keep the counts when you create a new socket. In memory by
	 * default.
	 */
	msgRetryCounterCache?: CacheStore
	/** Device lists keyed by account JID without a device suffix. Hosted devices use their PN or LID account key. */
	userDevicesCache?: PossiblyExtendedCacheStore
	/** Remembers incoming calls until they end. In memory for 5 minutes by default. */
	callOfferCache?: CacheStore
	/** Remembers which messages the phone was asked for. In memory for 1 hour by default. */
	placeholderResendCache?: CacheStore
	/**
	 * Cache for scheduled messages that arrived before their reveal key, and for reveal keys that
	 * arrived before their message. Entries are kept for 30 days by default, like WA Web.
	 * Use a persistent store to reveal scheduled messages across restarts
	 */
	scheduledMessageCache?: CacheStore
	/**
	 * The width of link preview images, in pixels.
	 * @default 192
	 */
	linkPreviewImageThumbnailWidth: number
	/**
	 * Ask the phone for the full chat history when you link the device. To receive all of it, `browser` and
	 * `shouldSyncHistoryMessage` have to change too.
	 * @default true
	 * @see https://baileys.wiki/concepts/history-sync#get-the-full-history
	 */
	syncFullHistory: boolean
	/**
	 * Fetch the server settings, block list and privacy settings on connect.
	 * @default true
	 */
	fireInitQueries: boolean
	/**
	 * Upload the image of a link preview, so WhatsApp shows it large.
	 * @default false
	 */
	generateHighQualityLinkPreview: boolean

	/**
	 * Make a new encryption session with someone whose messages keep failing to decrypt.
	 * @default true
	 */
	enableAutoSessionRecreation: boolean

	/**
	 * Ask the phone for messages that can't be decrypted or that the server says are only on the phone.
	 *
	 * An iPhone can show a "Finished syncing" notification for each request. With `false`, senders are still
	 * asked to send again, and `sock.requestPlaceholderResend(key, { key })` asks the phone for one message.
	 * @default true
	 */
	enableAutoPlaceholderResend?: boolean

	/**
	 * Keep the messages you sent in memory, to send them again when someone can't decrypt one. See `recentMessageCache`.
	 * @default true
	 */
	enableRecentMessageCache: boolean

	/**
	 * Save the `messageSecret` of every message in the auth key store, so the encrypted messages that point at it (its
	 * addons) can be decrypted later.
	 *
	 * With `false`, Baileys only saves the secrets of polls, events and prompts for Meta AI or another bot. That means
	 * fewer database writes. Encrypted edits, reactions and comments on other messages then need `getMessage`.
	 * @default true
	 * @see https://baileys.wiki/concepts/message-delivery#message-secrets
	 */
	persistAllMessageSecrets?: boolean

	/**
	 * Size and reconnect retention of the in-memory cache of sent messages that
	 * answers retry receipts. Used only while `enableRecentMessageCache` is `true`.
	 *
	 * When a recipient cannot decrypt a message you sent, Baileys resends it
	 * from this cache and asks `getMessage` only on a miss.
	 *
	 * - `maxMessages`: most messages to keep, least recently used dropped first.
	 *   Defaults to 256, like whatsmeow.
	 * - `ttlMs`: how long a message stays, in milliseconds. Defaults to no time
	 *   limit: `0`, `Infinity` or unset keeps messages until newer ones push
	 *   them out.
	 * - `groupReconnectScope`: optional object reused across reconnects of one
	 *   linked account so recent group messages and group-status markers stay
	 *   available after recreating the socket. Use one object per account and
	 *   discard it on logout or re-pairing. Direct messages and retry counters
	 *   stay per socket. `maxMessages` then applies to the shared group
	 *   messages and to the direct messages separately.
	 *
	 * Memory cost: each entry holds the full `proto.IMessage` you sent. Text
	 * messages take a few hundred bytes; media messages hold their keys, hashes
	 * and thumbnails, usually a few KB to tens of KB. 256 entries normally stay
	 * within a few MB. The cache is in memory and is not persisted.
	 */
	recentMessageCache?: RecentMessageCacheOptions

	/**
	 * Says whether to ignore a chat. Its messages aren't decrypted and cause no events. By default nothing is ignored.
	 */
	shouldIgnoreJid: (jid: string) => boolean | undefined

	/**
	 * Drop messages from members who aren't admins in groups where only admins can send messages.
	 *
	 * The group setting and the admins come from `cachedGroupMetadata`, and Baileys never asks WhatsApp for them,
	 * so keep that cache up to date. A message stays when the group isn't in the cache.
	 * Reactions, votes, event responses and deletions stay too.
	 * @default false
	 */
	dropNonAdminMessages?: boolean

	/**
	 * Changes a message before it is encrypted, for everyone or for each recipient. By default nothing changes.
	 * @see https://baileys.wiki/concepts/socket-config#patchmessagebeforesending
	 */
	patchMessageBeforeSending: (
		msg: proto.IMessage,
		recipientJids?: string[]
	) =>
		| Promise<PatchedMessageWithRecipientJID[] | PatchedMessageWithRecipientJID>
		| PatchedMessageWithRecipientJID[]
		| PatchedMessageWithRecipientJID

	/** Whether to check that synced settings weren't tampered with. */
	appStateMacVerification: {
		/**
		 * Check each patch, a set of changes.
		 * @default false
		 */
		patch: boolean

		/**
		 * Check each snapshot, the full state.
		 * @default false
		 */
		snapshot: boolean
	}

	/**
	 * Options for HTTP requests. `options.agent` is a Node http(s) Agent for every request, including link previews, media
	 * sent by URL and group invite pictures. `fetchAgent` wins where both apply.
	 * @default {}
	 */
	options: HttpRequestOptions
	/**
	 * Fetch a message from your store. Return `undefined` when you don't have it.
	 *
	 * Baileys calls it for two things:
	 *
	 * - Retry resends. When a recipient cannot decrypt a message you sent and the
	 *   message is no longer in the recent message cache (`recentMessageCache`),
	 *   Baileys asks for it here and sends it again. These keys always have
	 *   `fromMe: true`.
	 * - Message secrets, as a fallback. Poll votes, event responses, encrypted
	 *   reactions and comments, edits and bot replies are encrypted with the
	 *   `messageSecret` of the message they point at. Since 7.2.0 Baileys keeps
	 *   those secrets in the auth key store (`message-secret` key type) and asks
	 *   here when neither key form yields a stored secret: messages from before
	 *   the upgrade, and records that expired, were deleted or could not be
	 *   read. These keys can have `fromMe: false`, for example for a poll
	 *   someone else created.
	 *
	 * Return a stored message only when its `fromMe` matches the key you were
	 * given. Don't filter out `fromMe: false` keys, or addons to other people's
	 * messages from before 7.2.0 will not decrypt.
	 */
	getMessage: (key: WAMessageKey) => Promise<proto.IMessage | undefined>

	/**
	 * Returns a group's metadata from your cache, so Baileys doesn't have to ask WhatsApp each time you send to the group.
	 * Return `undefined` when you don't have it, which is the default.
	 * @see https://baileys.wiki/concepts/message-delivery#cachedgroupmetadata
	 */
	cachedGroupMetadata: (jid: string) => Promise<GroupMetadata | undefined>

	/**
	 * Check the device list on ordinary group sends with a local LID. A mismatch emits
	 * `messages.distribution-mismatch` and bypasses cached membership and devices on the next group send.
	 * Baileys never resends the message automatically. Off by default.
	 */
	detectGroupDistributionMismatch?: boolean

	/** Makes the part that encrypts and decrypts messages. Replace it only if you write your own Signal code. */
	makeSignalRepository: (
		auth: SignalAuthState,
		logger: ILogger,
		pnToLIDFunc?: (jids: string[]) => Promise<LIDMapping[] | undefined>,
		onMappingUpdate?: (mapping: LIDMapping) => void
	) => SignalRepositoryWithLIDStore
}

/** What a {@link ReconnectPolicy} knows about the connection that closed. */
export type ReconnectContext = {
	/** The error that closed the connection. */
	error: Error | undefined
	/** The Boom status code of `error`, if any (see `DisconnectReason`). */
	statusCode: number | undefined
	/** Who ended the connection. */
	initiatedBy: DisconnectInitiator
	/**
	 * 1 for the first reconnect after `connect()` was called or a connection opened. A connection that ended before its
	 * `active` request settled doesn't start the count again, even if it opened; once `active` settles (answered,
	 * refused, or timed out) while the connection is still open, the count restarts.
	 */
	attempt: number
	/** Whether the account is paired (`creds.me` is set). */
	isLoggedIn: boolean
	/** How long the connection was open in ms. Not set if it closed before it opened. */
	openForMs?: number
}

/** Returns the delay in ms before reconnecting, or `false` to stay disconnected. */
export type ReconnectPolicy = (context: ReconnectContext) => number | false
