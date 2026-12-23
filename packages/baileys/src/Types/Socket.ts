import type { Agent } from 'https'
import { proto } from 'protococktail'
import type { URL } from 'url'
import type { ILogger } from '../Utils/logger'
import type { AuthenticationState, LIDMapping, SignalAuthState, TransactionCapabilityOptions } from './Auth'
import type { GroupMetadata } from './GroupMetadata'
import { type MediaConnInfo, type WAMessageKey } from './Message'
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
	/** get a cached key and change the stats */
	get<T>(key: string): Promise<T> | T | undefined
	/** set a key in the cache */
	set<T>(key: string, value: T): Promise<void> | void | number | boolean
	/** delete a key from the cache */
	del(key: string): void | Promise<void> | number | boolean
	/** flush all data */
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
	/** 32-byte Curve25519 public key that signs the intermediate certificate */
	publicKey: Uint8Array
	/** serial of the root, which the intermediate names as its issuer. Defaults to 0 */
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

/** Options for the HTTP requests Baileys makes */
export type HttpRequestOptions = RequestInit & {
	/** undici dispatcher, for example a ProxyAgent. Bun's built-in undici cannot use one; pass `agent` there. */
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
	/** Served status_infra_1_1_session_split: disabled, receiver, sender, forced.
	 * Without a callback, only explicit status session metadata is honored. */
	getStatusSessionMode?: () => 0 | 1 | 2 | 3
	/** the WS url to connect to WA */
	waWebSocketUrl: string | URL
	/**
	 * Root key the server's Noise certificate chain must lead back to.
	 * Leave unset to trust only WhatsApp's own root. Set it only for a mock or test server.
	 */
	noiseCertificateRoot?: NoiseCertificateRoot
	/** Fails the connection if the socket times out in this interval */
	connectTimeoutMs: number
	/** Default timeout for queries, undefined for no timeout */
	defaultQueryTimeoutMs: number | undefined
	/** ping-pong interval for WS connection */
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
	/** should baileys use the mobile api instead of the multi device api
	 * @deprecated This feature has been removed
	 */
	mobile?: boolean
	/** proxy agent */
	agent?: Agent
	/** logger */
	logger: ILogger
	/** version to connect with */
	version: WAVersion
	/** override browser config */
	browser: WABrowserDescription
	/** Initial pushName carried in the registration ClientPayload (used by mock servers for deterministic phone assignment). */
	pushName?: string
	/** agent used for fetch requests -- uploading/downloading media */
	fetchAgent?: Agent
	/** should the QR be printed in the terminal
	 * @deprecated This feature has been removed
	 */
	printQRInTerminal?: boolean
	/** should events be emitted for actions done by this socket connection */
	emitOwnEvents: boolean
	/**
	 * download group message history bundles sent to this account (when it joins a group)
	 * and emit their messages with `messaging-history.set`. Off by default;
	 * `sock.importGroupHistoryBundle(msg)` does the same on demand.
	 */
	autoImportGroupHistory?: boolean
	/** custom upload hosts to upload media to */
	customUploadHosts: MediaConnInfo['hosts']
	/** time to wait between sending new retry requests */
	retryRequestDelayMs: number
	/** max retry count */
	maxMsgRetryCount: number
	/** time to wait for the generation of the next QR in ms */
	qrTimeout?: number
	/** provide an auth state object to maintain the auth state */
	auth: AuthenticationState
	/** manage history processing with this control; by default will sync up everything */
	shouldSyncHistoryMessage: (msg: proto.Message.IHistorySyncNotification) => boolean
	/** transaction capability options for SignalKeyStore */
	transactionOpts: TransactionCapabilityOptions
	/** marks the client as online whenever the socket successfully connects */
	markOnlineOnConnect: boolean
	/** alphanumeric country code (USA -> US) for the number used */
	countryCode: string
	/** provide a cache to store media, so does not have to be re-uploaded */
	mediaCache?: CacheStore
	/**
	 * map to store the retry counts for failed messages;
	 * used to determine whether to retry a message or not */
	msgRetryCounterCache?: CacheStore
	/** Device lists keyed by account JID without a device suffix. Hosted devices use their PN or LID account key. */
	userDevicesCache?: PossiblyExtendedCacheStore
	/** cache to store call offers */
	callOfferCache?: CacheStore
	/** cache to track placeholder resends */
	placeholderResendCache?: CacheStore
	/**
	 * cache for scheduled messages that arrived before their reveal key, and for reveal keys that
	 * arrived before their message. Entries are kept for 30 days by default, like WA Web.
	 * Use a persistent store to reveal scheduled messages across restarts
	 */
	scheduledMessageCache?: CacheStore
	/** width for link preview images */
	linkPreviewImageThumbnailWidth: number
	/** Should Baileys ask the phone for full history, will be received async */
	syncFullHistory: boolean
	/** Should baileys fire init queries automatically, default true */
	fireInitQueries: boolean
	/**
	 * generate a high quality link preview,
	 * entails uploading the jpegThumbnail to WA
	 * */
	generateHighQualityLinkPreview: boolean

	/** Enable automatic session recreation for failed messages */
	enableAutoSessionRecreation: boolean

	/**
	 * Ask the phone for messages that can't be decrypted or that the server says are only on the phone.
	 *
	 * An iPhone can show a "Finished syncing" notification for each request. With `false`, senders are still
	 * asked to send again, and `sock.requestPlaceholderResend(key, { key })` asks the phone for one message.
	 * @default true
	 */
	enableAutoPlaceholderResend?: boolean

	/** Enable recent message caching for retry handling */
	enableRecentMessageCache: boolean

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
	 * Returns if a jid should be ignored,
	 * no event for that jid will be triggered.
	 * Messages from that jid will also not be decrypted
	 * */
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
	 * Optionally patch the message before sending out
	 * */
	patchMessageBeforeSending: (
		msg: proto.IMessage,
		recipientJids?: string[]
	) =>
		| Promise<PatchedMessageWithRecipientJID[] | PatchedMessageWithRecipientJID>
		| PatchedMessageWithRecipientJID[]
		| PatchedMessageWithRecipientJID

	/** verify app state MACs */
	appStateMacVerification: {
		patch: boolean
		snapshot: boolean
	}

	/**
	 * options for HTTP fetch requests. `options.agent` is a Node http(s) Agent for every request, including
	 * link previews, media sent by URL and group invite pictures. `fetchAgent` wins where both apply.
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

	/** cached group metadata, use to prevent redundant requests to WA & speed up msg sending */
	cachedGroupMetadata: (jid: string) => Promise<GroupMetadata | undefined>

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
	/** the error that closed the connection */
	error: Error | undefined
	/** the Boom status code of `error`, if any (see `DisconnectReason`) */
	statusCode: number | undefined
	/** who ended the connection */
	initiatedBy: DisconnectInitiator
	/** 1 for the first reconnect after a connection opened or `connect()` was called */
	attempt: number
	/** whether the account is paired (`creds.me` is set) */
	isLoggedIn: boolean
}

/** Returns the delay in ms before reconnecting, or `false` to stay disconnected. */
export type ReconnectPolicy = (context: ReconnectContext) => number | false
