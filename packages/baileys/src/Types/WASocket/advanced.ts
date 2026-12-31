import type NodeCache from '@cacheable/node-cache'
import type { proto } from 'protococktail'
import type { makeGroupSenderKeys } from '../../Socket/group-sender-keys'
import type { ILogger } from '../../Utils/logger'
import type { KeyedMutex, Mutex } from '../../Utils/make-mutex'
import type { MessageRetryManager } from '../../Utils/message-retry-manager'
import type { MessageSecretStore } from '../../Utils/message-secret-store'
import type { BinaryNode, FullJid, JidWithDevice } from '../../WABinary'
import type { BinaryInfo } from '../../WAM/BinaryInfo'
import type { USyncQuery, USyncQueryResult } from '../../WAUSync'
import type { LIDMapping } from '../Auth'
import type { WAPatchCreate, WAPatchName } from '../Chat'
import type { MessageUpsertType, WAMessage } from '../Message'
import type { SignalRepositoryWithLIDStore } from '../Signal'
import type { CacheStore, PossiblyExtendedCacheStore } from '../Socket'
import type { UsernameUpdate } from '../Username'

/** How long a privacy token counts. */
export type TcTokenLifetime = {
	/** The length of one period, in seconds. */
	duration: number
	/** How many periods a token counts, with the one it was made in. */
	buckets: number
}

/** Settings WhatsApp's server sends that change how Baileys behaves. */
export type ServerProps = {
	/** Send a fallback token (`cstoken`) to people who gave you no privacy token. */
	nctTokenSendEnabled?: boolean
	/** Send a privacy token with messages in one-to-one chats. */
	privacyTokenOn1to1: boolean
	/** Send a privacy token when asking for someone's profile picture. */
	profilePicPrivacyToken: boolean
	/** Issue privacy tokens to the LID instead of the phone number. */
	lidTrustedTokenIssueToLid: boolean
	/** How many days back the phone is asked to send a message again. */
	placeholderMessageResendMaxDays: number
	/** Whether usernames are shown and sent. */
	usernameContactDisplay: boolean
	/** Send privacy tokens when creating a group. */
	privacyTokenOnGroupCreate?: boolean
	/** Send privacy tokens when adding someone to a group. */
	privacyTokenOnGroupAdd?: boolean
	/** Send privacy tokens when checking who is on WhatsApp. */
	privacyTokenOnLookup?: boolean
	/** How long a token from a contact counts. Missing until the server sent its settings. */
	tcTokenLifetime?: TcTokenLifetime
	/** How long a token sent to a contact counts. Missing until the server sent its settings. */
	tcTokenSentLifetime?: TcTokenLifetime
}

/** A device of a person, with its full JID. */
export type DeviceWithJid = JidWithDevice & {
	/** The device's JID. */
	jid: string
}

/** Stanza nodes with a message encrypted for each device. */
export type ParticipantNodes = {
	/** One `<to>` node per device. */
	nodes: BinaryNode[]
	/** Whether the stanza needs this device's identity, because a device gets its first message from it. */
	shouldIncludeDeviceIdentity: boolean
	/** The devices the message couldn't be encrypted for, if any. */
	failures?: {
		/** The device. */
		jid: string
		/** The error. */
		cause: unknown
	}[]
}

/**
 * The low-level parts Baileys is built from: raw stanzas, encryption sessions, app state and caches. Most
 * apps never need them, and wrong use can log the account out.
 *
 * @see https://baileys.wiki/advanced/custom-functionality
 */
export type WASocketAdvanced = {
	/** The logger from the socket's config. */
	logger: ILogger

	/**
	 * Sends a stanza and waits for its answer. Adds an `id` if the stanza has none.
	 *
	 * @param node - the stanza
	 * @param timeoutMs - how long to wait; `defaultQueryTimeoutMs` from the config by default
	 * @returns the answer
	 * @throws `Boom` with WhatsApp's error code if the answer is an error, 408 on a timeout, or the error that
	 * closed the connection
	 *
	 * @example
	 * ```ts
	 * const answer = await sock.query({
	 * 	tag: 'iq',
	 * 	attrs: { to: S_WHATSAPP_NET, type: 'get', xmlns: 'blocklist' }
	 * })
	 * ```
	 */
	query: (node: BinaryNode, timeoutMs?: number) => Promise<BinaryNode>

	/**
	 * Sends a stanza without waiting for an answer.
	 *
	 * @param frame - the stanza
	 * @throws `Boom` 428 if the connection isn't open
	 */
	sendNode: (frame: BinaryNode) => Promise<void>

	/**
	 * Encrypts bytes and sends them as one frame. Use {@link WASocketAdvanced.sendNode | sendNode()} for stanzas.
	 *
	 * @param data - the encoded bytes
	 * @throws `Boom` 428 if the connection isn't open
	 */
	sendRawMessage: (data: Uint8Array | Buffer) => Promise<void>

	/**
	 * Waits for the stanza that answers one you sent.
	 *
	 * @param msgId - the `id` of the stanza you sent
	 * @param timeoutMs - how long to wait; `defaultQueryTimeoutMs` from the config by default
	 * @returns the answer
	 * @throws `Boom` 408 on a timeout, or the error that closed the connection
	 */
	waitForMessage: <T>(msgId: string, timeoutMs?: number) => Promise<T>

	/**
	 * Makes a new ID for a stanza. For message IDs, use `generateMessageIDV2()`.
	 *
	 * @returns an ID that is unique on this connection
	 */
	generateMessageTag: () => string

	/**
	 * Runs a USync query, WhatsApp's way of asking several things about several people at once.
	 *
	 * @param usyncQuery - who to ask about, and what
	 * @returns the answers, or `undefined` if WhatsApp's answer wasn't a result
	 * @throws `Boom` if the query asks for nothing
	 *
	 * @example
	 * ```ts
	 * const query = new USyncQuery()
	 * 	.withDeviceProtocol()
	 * 	.withUser(new USyncUser().withId(jid))
	 * const result = await sock.executeUSyncQuery(query)
	 * ```
	 * @see https://baileys.wiki/advanced/usync
	 */
	executeUSyncQuery: (usyncQuery: USyncQuery) => Promise<USyncQueryResult | undefined>

	/** Encrypts and decrypts messages, and holds the map between phone numbers and LIDs. */
	signalRepository: SignalRepositoryWithLIDStore

	/**
	 * Makes sure there is an encryption session with each device, fetching keys for the ones without.
	 *
	 * @param jids - the devices
	 * @param force - fetch keys even for devices that have a session
	 * @returns whether any session was fetched
	 */
	assertSessions: (jids: string[], force?: boolean) => Promise<boolean>

	/**
	 * Lists every device of some people.
	 *
	 * @param jids - the people
	 * @param useCache - use device lists fetched in the last minutes
	 * @param ignoreZeroDevices - leave out the phones, keeping only linked devices
	 * @returns the devices
	 */
	getUSyncDevices: (jids: string[], useCache: boolean, ignoreZeroDevices: boolean) => Promise<DeviceWithJid[]>

	/**
	 * Encrypts a message for each device and builds the stanza nodes that carry it.
	 *
	 * @param recipientJids - the devices
	 * @param message - the message
	 * @param extraAttrs - attributes to add to each `<enc>` node
	 * @param dsmMessage - what your own other devices get instead
	 * @param optional - return no nodes, instead of throwing, when it can't be encrypted for anyone
	 * @param patchInteractive - adapt buttons and lists to each device
	 * @returns the nodes, and the devices that failed
	 */
	createParticipantNodes: (
		recipientJids: string[],
		message: proto.IMessage,
		extraAttrs?: BinaryNode['attrs'],
		dsmMessage?: proto.IMessage,
		optional?: boolean,
		patchInteractive?: boolean
	) => Promise<ParticipantNodes>

	/**
	 * Uploads one-time keys, which let people start encrypted chats with you. Baileys does this when
	 * WhatsApp runs low.
	 *
	 * @param count - how many keys the upload should hold; WhatsApp Web's batch size by default
	 */
	uploadPreKeys: (count?: number) => Promise<void>

	/**
	 * Uploads one-time keys if the server is running low. Errors are logged, not thrown. After an upload that got no
	 * confirmation, it waits ten minutes or more before the next one.
	 */
	uploadPreKeysToServerIfRequired: () => Promise<void>

	/**
	 * Compares the keys the server has for this device with the local ones, and uploads new ones if they differ. It
	 * waits 6 hours after such an upload before the next one, also after a restart. Baileys calls it after each login, once the connection is
	 * open. A call during a check waits for that check.
	 *
	 * @throws `Boom` with status 502 if the reply is incomplete. Nothing is uploaded then.
	 */
	digestKeyBundle: () => Promise<void>

	/** Replaces this device's signed key. Saves the new one through `creds.update`. */
	rotateSignedPreKey: () => Promise<void>

	/**
	 * Saves which phone numbers and LIDs belong together, and moves encryption sessions to the LID.
	 *
	 * @param pairs - the pairs
	 */
	learnLIDMappings: (pairs: LIDMapping[]) => Promise<void>

	/**
	 * Sends privacy tokens, which let people see your profile and answer you.
	 *
	 * @param jids - who to send them to
	 * @param timestamp - when they were issued, in Unix seconds; now by default
	 * @returns WhatsApp's raw answer
	 */
	issuePrivacyTokens: (jids: string[], timestamp?: number) => Promise<BinaryNode>

	/**
	 * Forgets who has this device's group key, so the next message in the group sends it to everyone again.
	 *
	 * @param jid - the group
	 */
	resetGroupSenderKeyMemory: (jid: string) => Promise<void>

	/**
	 * Forgets that one device has this device's group key, so the next message sends it again.
	 *
	 * @param groupJid - the group
	 * @param deviceJid - the device
	 */
	forgetGroupSenderKey: (groupJid: string, deviceJid: string) => Promise<void>

	/** Tracks which devices have this device's group keys, and replaces the keys when members leave. */
	groupSenderKeys: ReturnType<typeof makeGroupSenderKeys>

	/** Recent messages and retry counts, or `null` when `enableRecentMessageCache` is off. */
	messageRetryManager: MessageRetryManager | null

	/** The secrets of messages, needed to read their poll votes, edits, reactions and comments. */
	messageSecretStore: MessageSecretStore

	/**
	 * Acknowledges a stanza. Baileys acknowledges every stanza it handles.
	 *
	 * @param node - the stanza
	 * @param errorCode - why it couldn't be handled, if it couldn't
	 */
	sendMessageAck: (node: BinaryNode, errorCode?: number) => Promise<void>

	/**
	 * Asks the sender to encrypt a message again. Baileys does this when a message can't be decrypted.
	 *
	 * @param node - the stanza of the message
	 * @param forceIncludeKeys - send new keys along even on the first try
	 * @param statusSessionMode - the status privacy mode to report; from `getStatusSessionMode` in the config by
	 * default
	 * @param decodedStatusKind - what kind of status it is, if it is one
	 * @throws `Boom` 428 if there is no connection when the request is ready to be sent, or if a connection
	 * ended in the meantime. At the retry limit there is no request to send, so that is not an error then
	 */
	sendRetryRequest: (
		node: BinaryNode,
		forceIncludeKeys?: boolean,
		statusSessionMode?: 0 | 1 | 2 | 3,
		decodedStatusKind?: WAMessage['statusKind']
	) => Promise<void>

	/**
	 * Sends your phone a request, for example for history or a missing message.
	 *
	 * @param pdoMessage - the request
	 * @returns the ID of the request
	 * @throws `Boom` if you aren't logged in
	 */
	sendPeerDataOperationMessage: (pdoMessage: proto.Message.IPeerDataOperationRequestMessage) => Promise<string>

	/**
	 * Puts a message through Baileys as if it had just arrived, and emits the events it causes.
	 *
	 * @param msg - the message
	 * @param type - `'notify'` for a new message, `'append'` for an older one
	 */
	upsertMessage: (msg: WAMessage, type: MessageUpsertType) => Promise<void>

	/**
	 * Works like {@link WASocketAdvanced.upsertMessage | upsertMessage()}, but skips a message this
	 * socket handled in the last minutes. If you store messages, check for repeats
	 * yourself by chat, sender and message ID. A message with the `messageStubType`
	 * `CIPHERTEXT` couldn't be decrypted fully. When it comes again without it, put the
	 * new content and stub type on your stored copy and keep the rest, such as its status.
	 *
	 * @param msg - the message
	 * @param type - `'notify'` for a new message, `'append'` for an older one
	 */
	upsertInboundMessage: (msg: WAMessage, type: MessageUpsertType) => Promise<void>

	/**
	 * Sends a change to the account's synced settings. Prefer `chatModify()`, which builds the change for you.
	 *
	 * @param patchCreate - the change
	 * @throws `Boom` 400 if the phone hasn't shared its app state key yet
	 * @see https://baileys.wiki/concepts/app-state
	 */
	appPatch: (patchCreate: WAPatchCreate) => Promise<void>

	/**
	 * Fetches changes to the account's synced settings. Baileys does this on its own.
	 *
	 * @param collections - which groups of settings to fetch
	 * @param isInitialSync - pass `false`; `true` applies the changes like a first sync, without touching unread
	 * counts or reporting deleted chats
	 */
	resyncAppState: (collections: readonly WAPatchName[], isInitialSync: boolean) => Promise<void>

	/**
	 * Tells WhatsApp that changes it warned about were fetched.
	 *
	 * @param type - what was fetched
	 * @param fromTimestamp - when it changed, from the warning
	 */
	cleanDirtyBits: (type: 'account_sync' | 'groups', fromTimestamp?: number | string) => Promise<void>

	/**
	 * Emits `contacts.update` for usernames that are new to this socket.
	 *
	 * @param updates - the usernames
	 */
	learnUsernames: (updates: UsernameUpdate[]) => void

	/**
	 * Applies a change to your own username made on another device.
	 *
	 * @param username - the username, or `null` if it was removed
	 */
	applySyncedOwnUsername: (username: string | null) => Promise<void>

	/**
	 * Works out the difference between this computer's clock and WhatsApp's.
	 *
	 * @param node - a stanza with the server's time in `t`
	 */
	updateServerTimeOffset: (node: BinaryNode) => void

	/** Sends the session ID WhatsApp Web sends when it comes online. Errors are logged, not thrown. */
	sendUnifiedSession: () => Promise<void>

	/** A buffer for the usage statistics WhatsApp Web sends. Baileys sends none by itself. */
	wamBuffer: BinaryInfo

	/**
	 * Sends usage statistics.
	 *
	 * @param wamBuffer - the encoded statistics
	 * @returns WhatsApp's raw answer
	 */
	sendWAMBuffer: (wamBuffer: Buffer) => Promise<BinaryNode>

	/** Settings the server sent, or WhatsApp Web's defaults until it does. */
	serverProps: ServerProps

	/** Handles messages of one chat in order. */
	messageMutex: KeyedMutex

	/** Handles receipts of one chat in order. */
	receiptMutex: KeyedMutex

	/** Handles changes to one group of synced settings in order. */
	appStatePatchMutex: KeyedMutex

	/** Handles notifications in order. */
	notificationMutex: Mutex

	/** Keeps updates of `userDevicesCache` in order. */
	devicesMutex: Mutex

	/** People's device lists: `userDevicesCache` from the config, or a cache of its own. */
	userDevicesCache: PossiblyExtendedCacheStore | NodeCache<FullJid[]>

	/** Scheduled messages that weren't posted yet: `scheduledMessageCache` from the config, or a cache of its own. */
	scheduledMessageCache: CacheStore

	/** Messages asked from the phone: `placeholderResendCache` from the config, or a cache of its own. */
	placeholderResendCache: CacheStore
}
