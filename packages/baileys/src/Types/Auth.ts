import type { proto } from 'protococktail'
import type { BusinessAgent } from './BusinessAgent'
import type { Contact } from './Contact'
import type { MinimalMessage } from './Message'

/** A Curve25519 key pair. */
export type KeyPair = {
	/** The public key. */
	public: Uint8Array
	/** The private key. Keep it secret. */
	private: Uint8Array
}
/** A key pair whose public key is signed with the identity key. */
export type SignedKeyPair = {
	/** The key pair. */
	keyPair: KeyPair
	/** The signature of the public key. */
	signature: Uint8Array
	/** The key's ID. */
	keyId: number
	/** When the key was made, in Unix seconds. */
	timestampS?: number
}

/** The address of one device in the Signal protocol. */
export type ProtocolAddress = {
	/** The user's JID. */
	name: string // jid
	/** The number of the device. `0` is the phone. */
	deviceId: number
}
/** The identity key of a device. */
export type SignalIdentity = {
	/** The device. */
	identifier: ProtocolAddress
	/** The device's public identity key. */
	identifierKey: Uint8Array
}

/** A phone number JID and the LID of the same account. */
export type LIDMapping = {
	/** The phone number JID, ending in `@s.whatsapp.net`. */
	pn: string
	/** The LID, ending in `@lid`. */
	lid: string
}

/** The version of one collection of synced settings, and the hash that checks it. */
export type LTHashState = {
	/** Only present on regular. Older stores can omit this and rebuild it on demand. */
	chatAssignments?: {
		/** Whether the lists below hold everything, so nothing has to be fetched again. */
		complete: boolean

		/** The agents of the business. */
		agents: Omit<BusinessAgent, 'isMe'>[]

		/** The ID of each chat's agent, by the chat's JID. */
		chats: Record<string, string>
	}
	/** The version of the collection. */
	version: number
	/** The hash of everything in the collection. */
	hash: Buffer
	/** The MAC of each value in the collection, by the MAC of its index. */
	indexValueMap: {
		[indexMacBase64: string]: { valueMac: Uint8Array | Buffer }
	}
}

/** This device's keys for the Signal protocol. */
export type SignalCreds = {
	/** The key that identifies this device. */
	readonly signedIdentityKey: KeyPair
	/** The signed key other people use to start a chat with this device. */
	readonly signedPreKey: SignedKeyPair
	/** The random number this device registered with. */
	readonly registrationId: number
}

/** Settings of the account that affect new messages and chats. */
export type AccountSettings = {
	/** Take a chat out of the archive when a message arrives. */
	unarchiveChats: boolean
	/** The disappearing messages timer for new chats. */
	defaultDisappearingMode?: Pick<proto.IConversation, 'ephemeralExpiration' | 'ephemeralSettingTimestamp'>
}

/** A notification of a history chunk, with what is needed to process the chunk again. */
export type PendingHistoryMessage = MinimalMessage & {
	/** The encoded `HistorySyncNotification`. */
	notification: Uint8Array
	/** How many times the chunk was started. */
	starts: number
}

/**
 * The credentials of a linked device. Save them on every `creds.update`: with them you stay logged in, and anyone
 * who has them can use the account.
 */
export type AuthenticationCreds = SignalCreds & {
	/** The key pair that encrypts the connection. */
	readonly noiseKey: KeyPair
	/** The key pair used while pairing with a code. */
	readonly pairingEphemeralKeyPair: KeyPair
	/** The secret in the QR code that proves who links the device, in base64. */
	advSecretKey: string

	/** Your own account. Missing until the device is paired. */
	me?: Contact
	/** The proof, signed by the phone, that this device belongs to the account. */
	account?: proto.IADVSignedDeviceIdentity
	/** The identity keys of the account. */
	signalIdentities?: SignalIdentity[]
	/** The ID of the newest key for synced settings. */
	myAppStateKeyId?: string
	/** The first one-time key that isn't on the server yet. */
	firstUnuploadedPreKeyId: number
	/** The ID the next one-time key gets. */
	nextPreKeyId: number
	/** Set while an upload of one-time keys isn't confirmed. A later login uploads new ones if needed. */
	pendingPreKeyUpload?:
		| false
		| {
				/** When the first batch without a confirmation was sent, in Unix seconds. */
				since?: number
				/** When the last one was sent. Not set if none was sent yet. */
				sentAt?: number
		  }

	/** When account settings were last synced, in Unix seconds. */
	lastAccountSyncTimestamp?: number
	/** When Baileys last replaced this device's keys on the server because they didn't match, in Unix seconds. */
	lastPreKeyRepairTimestamp?: number
	/**
	 * When all one-time keys on the server were last compared with the saved ones and matched. For 24 hours, a login
	 * then only checks that they are all still saved. An upload removes it.
	 */
	lastPreKeyMatch?: {
		/** The time of the comparison, in Unix seconds. */
		timestamp: number
		/** The highest ID among those keys. */
		newestPreKeyId: number
		/** The ID of the signed key at that time. */
		signedPreKeyId: number
	}
	/** The app on the phone, for example `'android'`, `'iphone'` or `'smba'` (WhatsApp Business on Android). */
	platform?: string

	/** The history chunks that were already handled. */
	processedHistoryMessages: MinimalMessage[]
	/** The history chunks that are not finished. The next login goes on with them. */
	pendingHistoryMessages?: PendingHistoryMessage[]
	/** How many times the history and synced settings were synced. */
	accountSyncCounter: number
	/** Settings of the account that affect new messages and chats. */
	accountSettings: AccountSettings
	/** Whether the device was paired with a pairing code. */
	registered: boolean
	/** The pairing code that was last requested. */
	pairingCode: string | undefined
	/** Account secret used to derive a recipient's fallback privacy token. Empty if the account has none. */
	nctSalt?: Uint8Array
	/** The hash of the server settings this device already has. */
	lastPropHash: string | undefined
	/** The server settings Baileys uses. WhatsApp sends them again only if they changed. */
	serverProps?: {
		/** The hash they came with. */
		hash: string
		/** The value of each setting by its number, or `null` if the server didn't send it. */
		values: { [code: string]: string | null }
	}
	/** Tells WhatsApp which server to connect this device to. */
	routingInfo: Buffer | undefined
	/** A place for your own data. Baileys doesn't read it. */
	additionalData?: any | undefined
}

/**
 * The `messageContextInfo.messageSecret` of one message. Poll votes, event
 * responses, encrypted reactions and comments, edits and bot replies are
 * encrypted with the secret of the message they point at.
 *
 * Baileys writes one record for every message it sends, receives or gets
 * through history sync that carries a secret, except newsletter messages,
 * under the `message-secret` key type, with an id from `getMessageSecretKeyId`
 * (chat, sender and message id).
 * Expect about 100 bytes per message in a JSON-based store, or one small file
 * per message with `useMultiFileAuthState`.
 *
 * Retention follows WhatsApp Web, which keeps the secret on the message itself
 * and has no age limit for it. A record is deleted when the message is revoked
 * or deleted for me, and when its chat is cleared or deleted. Records of
 * disappearing messages and statuses carry `expiresAtS` and are deleted on the
 * first lookup after that time. Deleting records of a cleared or deleted chat
 * needs `listIds` on the key store; without it only records in memory go.
 */
export type MessageSecretRecord = {
	/** The 32-byte secret. */
	secret: Uint8Array
	/** When the message was sent, in seconds; enables the message edit window check. */
	timestampS?: number
	/**
	 * When the message expires, in seconds: send time plus the disappearing
	 * timer, or plus 24 hours for a status. Unset for messages that do not expire
	 */
	expiresAtS?: number
}

/** What a {@link SignalKeyStore} holds, by type of record. */
export type SignalDataTypeMap = {
	/** One-time keys that let people start encrypted chats with this device, by key ID. */
	'pre-key': KeyPair
	/** Encryption sessions, by device. */
	session: Uint8Array
	/** Group encryption keys, by group and sender. */
	'sender-key': Uint8Array
	/** Which devices already have this device's key for a group, by group. */
	'sender-key-memory': { [jid: string]: boolean }
	/** Keys for the account's synced settings, by key ID. */
	'app-state-sync-key': proto.Message.IAppStateSyncKeyData
	/** The version of each collection of synced settings, by collection. */
	'app-state-sync-version': LTHashState
	/** LIDs by phone number, and phone numbers by LID. */
	'lid-mapping': string
	/** The devices of each user, by user. */
	'device-list': string[]
	/** The privacy tokens people sent you, by JID. `timestamp` is when they were issued. */
	tctoken: {
		/** The token. Empty when only `senderTimestamp` is known. */
		token: Buffer
		/** When it was issued, in Unix seconds. */
		timestamp?: string
		/** When you last sent this person your own token, in Unix seconds. */
		senderTimestamp?: number
	}
	/** The identity key of each device, by device. */
	'identity-key': Uint8Array
	/**
	 * Secrets of sent, received and synced messages, see {@link MessageSecretRecord}.
	 * Since 7.2.0. Custom key stores must accept this type.
	 */
	'message-secret': MessageSecretRecord
}

/** Records to write to a {@link SignalKeyStore}. `null` deletes a record. */
export type SignalDataSet = { [T in keyof SignalDataTypeMap]?: { [id: string]: SignalDataTypeMap[T] | null } }

/** Names of the typed records a {@link SignalKeyStore} holds. */
export type SignalDataType = keyof SignalDataTypeMap

/** Identifies one (type, id) record in the key store — the unit of locking. */
export type RecordRef = {
	/** The type of record. */
	type: SignalDataType
	/** The ID of the record. */
	id: string
}

type Awaitable<T> = T | Promise<T>

/**
 * Where Baileys keeps encryption keys and sessions. Write one to keep them in your own database.
 *
 * @see https://baileys.wiki/authentication/custom-auth-store
 */
export type SignalKeyStore = {
	/**
	 * Reads records. Leave out the ones that don't exist.
	 *
	 * @param type - the type of record
	 * @param ids - the records to read
	 * @returns the records found, by ID
	 */
	get<T extends keyof SignalDataTypeMap>(type: T, ids: string[]): Awaitable<{ [id: string]: SignalDataTypeMap[T] }>
	/**
	 * Writes records, and deletes the ones that are `null`. The promise must resolve only when the data is saved.
	 *
	 * @param data - the records, by type and ID
	 */
	set(data: SignalDataSet): Awaitable<void>
	/** Deletes everything in the store. */
	clear?(): Awaitable<void>
	/**
	 * Enumerate every (id, value) pair for a type. Optional so existing user-implemented
	 * stores keep compiling; required by `migrateAuthState` and bulk operations. Adapters
	 * should stream rather than buffer the whole result set into memory.
	 */
	list?<T extends keyof SignalDataTypeMap>(type: T): AsyncIterable<readonly [id: string, value: SignalDataTypeMap[T]]>
	/**
	 * Ids-only fast path for enumeration. Optional. Adapters that can satisfy this
	 * without reading values (e.g. SQL `SELECT id`) should implement it; callers that
	 * need values can still fall back to `list`.
	 */
	listIds?<T extends keyof SignalDataTypeMap>(type: T): AsyncIterable<string>
	/**
	 * Takes the store over for one socket, which calls this once when it is made. For stores that several sockets or
	 * processes can open: two that use the same sessions break them. After the call only the returned store may save. The
	 * one it was called on, and any that was returned earlier, must reject every later `set()` with a `Boom` of the status
	 * `DisconnectReason.connectionReplaced`, which isn't tried again. All of them can still be claimed for the next
	 * socket, and the last call counts.
	 *
	 * @param onReplaced - call it once when the returned store can't save any more, with the error. It closes the socket
	 * @returns the store for this socket
	 */
	claim?(onReplaced: (error: Error) => void): SignalKeyStore
	/**
	 * Set by {@link openSqliteAuthStore} and {@link openPostgresAuthStore}. It makes Baileys keep the records of a contact under one name: the LID once
	 * it is known, also for sender keys and identity keys. Messages and sessions can't be handled inside a transaction of
	 * the key store then.
	 */
	readonly lidLayout?: LidLayout
}

/**
 * Who still has records under a phone number. Baileys moves them when it uses them and knows the LID, whoever saved it:
 * all accounts of a database share the LIDs.
 */
export type LidLayout = {
	/**
	 * The devices with sessions or an identity key there, by phone number. The store adds each one before it saves
	 * something for it, and Baileys before it starts to use one. It removes those that it moved, so some may have nothing.
	 */
	readonly sessions: Map<string, Set<string>>
	/** The devices with sender keys there, as `<phone number>.<device>`. Some may have none any more. */
	readonly senderKeys: Set<string>
	/**
	 * Set by the socket. The store calls it when the LID of a phone number was saved, by any account that is open. The
	 * socket then forgets an earlier LID, and moves the sessions in `sessions` at once, so that another library finds
	 * them even if this process stops.
	 */
	onLid?: (pnUser: string, lidUser: string) => void
	/**
	 * Set by the socket. Whether a member may have our key of a group, or have to lose it, without that being saved yet.
	 * If the account is closed then, the store deletes those keys, and the next message to each group makes a new one.
	 */
	hasUnsavedGroupChanges?: () => boolean
}

/**
 * Scope declaration for {@link SignalKeyStoreWithTransaction.transactWith}.
 *
 * The records list names every (type, id) pair the transaction will read or
 * write. Locks are acquired in a deterministic sorted order via the
 * LockManager, so two transactions with overlapping scope acquired in opposite
 * orders cannot deadlock against each other.
 */
export type TransactionScope = {
	/** The records the transaction reads or writes. */
	records: readonly RecordRef[]
}

/** A key store that can group writes into a transaction. `addTransactionCapability()` makes one from any store. */
export type SignalKeyStoreWithTransaction = SignalKeyStore & {
	/** Tells whether the code that is running is inside a transaction. */
	isInTransaction: () => boolean
	/**
	 * Runs work whose writes are saved together, one at a time per key.
	 *
	 * @param exec - the work
	 * @param key - work with the same key waits for each other
	 * @returns what `exec` returned
	 * @deprecated Use `transactWith` of {@link SignalKeyStoreWithRecordTransaction}, which stores made by
	 * `addTransactionCapability()` have. It locks the records themselves instead of one key you choose. Will be
	 * removed in v8.
	 */
	transaction<T>(exec: () => Promise<T>, key: string): Promise<T>
	/**
	 * Runs work that reads and changes certain records. Another `transactWith` on the same records waits for it, but a
	 * plain `get()` or `set()` and `transaction()` don't. Changes are saved in one `set()` at the end. Inside another
	 * transaction, the locks this one adds are released when its work returns, before the outer one saves. Stores made with `addTransactionCapability()` always have it, see
	 * {@link SignalKeyStoreWithRecordTransaction}.
	 *
	 * @param scope - the records to lock
	 * @param work - the work
	 * @returns what the work returns
	 */
	transactWith?<T>(scope: TransactionScope, work: () => Promise<T>): Promise<T>
}

/**
 * Variant of {@link SignalKeyStoreWithTransaction} that requires
 * `transactWith`. Baileys' own `addTransactionCapability` returns this
 * concrete shape, so internal call sites (`libsignal`, `messages-send`,
 * etc.) get the precise method signature without needing to null-check the
 * optional `transactWith` field on every call.
 *
 * Third-party stores can opt in by implementing this interface explicitly
 * when they're ready for the record-scoped API. Stores that only implement
 * the legacy `transaction()` continue to satisfy
 * {@link SignalKeyStoreWithTransaction} and stay compatible.
 */
export type SignalKeyStoreWithRecordTransaction = SignalKeyStoreWithTransaction & {
	transactWith<T>(scope: TransactionScope, work: () => Promise<T>): Promise<T>
}

/** How often a transaction is saved again when the store fails. */
export type TransactionCapabilityOptions = {
	/** How many times to try saving. There is always one try, also with 0. */
	maxCommitRetries: number
	/** How long to wait between tries, in milliseconds. */
	delayBetweenTriesMs: number
}

/** What the Signal code needs of the auth state. */
export type SignalAuthState = {
	/** This device's keys. */
	creds: SignalCreds
	/** The key store. */
	keys: SignalKeyStore | SignalKeyStoreWithTransaction
}

/**
 * Everything that keeps a device logged in. Helpers such as `useMultiFileAuthState()` load and save it.
 *
 * @see https://baileys.wiki/authentication/session-management
 */
export type AuthenticationState = {
	/** The device's credentials. */
	creds: AuthenticationCreds
	/** Where the encryption keys and sessions are kept. */
	keys: SignalKeyStore
}
