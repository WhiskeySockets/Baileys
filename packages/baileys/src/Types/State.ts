import { Boom } from '@hapi/boom'
import type { Contact } from './Contact'
import type { LoginFailure } from './LoginFailure'

/** How far the socket is with catching up after it connects. */
export enum SyncState {
	/** The socket is connecting, but we haven't received pending notifications yet. */
	Connecting,
	/** Pending notifications received. Buffering events until we decide whether to sync or not. */
	AwaitingInitialSync,
	/** The initial app state sync (history, etc.) is in progress. Buffering continues. */
	Syncing,
	/** Initial sync is complete, or was skipped. The socket is fully operational and events are processed in real-time. */
	Online
}

/** Whether the connection is open, being made or closed. */
export type WAConnectionState = 'open' | 'connecting' | 'close'

/**
 * Where the socket is in its life, as returned by `sock.status`.
 * - `idle`: created with `autoConnect: false` and not connected yet
 * - `connecting`: a connection attempt is running
 * - `open`: logged in and connected
 * - `closing`: the connection is being closed
 * - `reconnecting`: the connection closed and a reconnect is scheduled
 * - `closed`: not connected; `connect()` starts a new connection
 * - `destroyed`: released for good; it cannot connect again
 */
export type SocketStatus = 'idle' | 'connecting' | 'open' | 'closing' | 'reconnecting' | 'closed' | 'destroyed'

/** Who ended a connection: this process, the WhatsApp server, or the network/WebSocket. */
export type DisconnectInitiator = 'local' | 'server' | 'transport'

/** The state of the connection. `connection.update` carries the parts that changed. */
export type ConnectionState = {
	/** Whether the connection is open, connecting or closed. */
	connection: WAConnectionState

	/** The error that caused the connection to close. */
	lastDisconnect?: {
		// TODO: refactor and gain independence from Boom

		/** Why it closed. A `Boom` has the code in `output.statusCode`; compare it with `DisconnectReason`. */
		error: Boom | Error | undefined

		/** When it closed. */
		date: Date
		/** Who ended the connection. Set by sockets created with `autoConnect: false` and by `disconnect()`. */
		initiatedBy?: DisconnectInitiator
	}
	/**
	 * Set when WhatsApp refuses the login, in an update of its own right before the one that says the connection closed.
	 * It explains the numeric code of `lastDisconnect.error`.
	 */
	loginFailure?: LoginFailure
	/** `true` right after the device was paired. WhatsApp then closes the connection, and you connect again. */
	isNewLogin?: boolean
	/** A new QR code to scan. Each one replaces the last. */
	qr?: string
	/** `true` once everything that happened while you were offline has arrived. */
	receivedPendingNotifications?: boolean
	/** State of the old, single-device protocol. Not used anymore. */
	legacy?: {
		/** Whether the phone was connected. */
		phoneConnected: boolean

		/** The account. */
		user?: Contact
	}
	/** Whether this device shows you as online. While it does, the phone gets no notifications. */
	isOnline?: boolean

	/**
	 * When you are in this state, WhatsApp prevents outgoing messages and calls.
	 */
	reachoutTimeLock?: ReachoutTimelockState

	/**
	 * Set to `true` when WhatsApp asks for passkey verification during pairing
	 * (`passkey_prologue_request`). Baileys cannot complete the passkey handshake yet.
	 */
	passkeyRequired?: boolean
}

/** A restriction that stops the account from messaging people it hasn't chatted with. */
export type ReachoutTimelockState = {
	/** Whether the restriction is on. */
	isActive?: boolean
	/** When the restriction ends. */
	timeEnforcementEnds?: Date
	/** Why the account was restricted. */
	enforcementType?: ReachoutTimelockEnforcementType
}

/** Why WhatsApp restricted an account. */
export enum ReachoutTimelockEnforcementType {
	/** The business sells alcohol. */
	BIZ_COMMERCE_VIOLATION_ALCOHOL = 'BIZ_COMMERCE_VIOLATION_ALCOHOL',
	/** The business sells adult products or services. */
	BIZ_COMMERCE_VIOLATION_ADULT = 'BIZ_COMMERCE_VIOLATION_ADULT',
	/** The business sells animals. */
	BIZ_COMMERCE_VIOLATION_ANIMALS = 'BIZ_COMMERCE_VIOLATION_ANIMALS',
	/** The business sells body parts or fluids. */
	BIZ_COMMERCE_VIOLATION_BODY_PARTS_FLUIDS = 'BIZ_COMMERCE_VIOLATION_BODY_PARTS_FLUIDS',
	/** The business offers dating services. */
	BIZ_COMMERCE_VIOLATION_DATING = 'BIZ_COMMERCE_VIOLATION_DATING',
	/** The business sells digital services or products that aren't allowed. */
	BIZ_COMMERCE_VIOLATION_DIGITAL_SERVICES_PRODUCTS = 'BIZ_COMMERCE_VIOLATION_DIGITAL_SERVICES_PRODUCTS',
	/** The business sells drugs. */
	BIZ_COMMERCE_VIOLATION_DRUGS = 'BIZ_COMMERCE_VIOLATION_DRUGS',
	/** The business sells over-the-counter drugs. */
	BIZ_COMMERCE_VIOLATION_DRUGS_ONLY_OTC = 'BIZ_COMMERCE_VIOLATION_DRUGS_ONLY_OTC',
	/** The business offers gambling. */
	BIZ_COMMERCE_VIOLATION_GAMBLING = 'BIZ_COMMERCE_VIOLATION_GAMBLING',
	/** The business sells healthcare products that aren't allowed. */
	BIZ_COMMERCE_VIOLATION_HEALTHCARE = 'BIZ_COMMERCE_VIOLATION_HEALTHCARE',
	/** The business sells real, virtual or fake currency. */
	BIZ_COMMERCE_VIOLATION_REAL_FAKE_CURRENCY = 'BIZ_COMMERCE_VIOLATION_REAL_FAKE_CURRENCY',
	/** The business sells supplements that aren't allowed. */
	BIZ_COMMERCE_VIOLATION_SUPPLEMENTS = 'BIZ_COMMERCE_VIOLATION_SUPPLEMENTS',
	/** The business sells tobacco. */
	BIZ_COMMERCE_VIOLATION_TOBACCO = 'BIZ_COMMERCE_VIOLATION_TOBACCO',
	/** The business sells violent content. */
	BIZ_COMMERCE_VIOLATION_VIOLENT_CONTENT = 'BIZ_COMMERCE_VIOLATION_VIOLENT_CONTENT',
	/** The business sells weapons. */
	BIZ_COMMERCE_VIOLATION_WEAPONS = 'BIZ_COMMERCE_VIOLATION_WEAPONS',
	/** The quality of the business's messages is too low. */
	BIZ_QUALITY = 'BIZ_QUALITY',
	/** No specific reason. Also the value when there is no restriction. */
	DEFAULT = 'DEFAULT',
	/** Only linked devices are restricted. The phone isn't. */
	WEB_COMPANION_ONLY = 'WEB_COMPANION_ONLY'
}

/** How close the account is to its limit of messages in new chats. */
export enum NewChatMessageCappingStatusType {
	/** No warning. */
	NONE = 'NONE',
	/** WhatsApp gave the first warning. */
	FIRST_WARNING = 'FIRST_WARNING',
	/** WhatsApp gave the second warning. */
	SECOND_WARNING = 'SECOND_WARNING',
	/** The limit is reached. New chats have to wait for the next cycle. */
	CAPPED = 'CAPPED'
}

/** The status of what WhatsApp calls the `MV` upgrade, which can raise the limit. */
export enum NewChatMessageCappingMVStatusType {
	/** The account can't get the upgrade. */
	NOT_ELIGIBLE = 'NOT_ELIGIBLE',
	/** The account doesn't have the upgrade. */
	NOT_ACTIVE = 'NOT_ACTIVE',
	/** The account has the upgrade. */
	ACTIVE = 'ACTIVE',
	/** The account has the upgrade, and a higher one is available. */
	ACTIVE_UPGRADE_AVAILABLE = 'ACTIVE_UPGRADE_AVAILABLE'
}

/** Whether the account can ask WhatsApp for more messages in this cycle. WhatsApp calls it `OTE`. */
export enum NewChatMessageCappingOTEStatusType {
	/** The account can't ask for more. */
	NOT_ELIGIBLE = 'NOT_ELIGIBLE',
	/** The account can ask for more. */
	ELIGIBLE = 'ELIGIBLE',
	/** The account got more messages for this cycle. */
	ACTIVE_IN_CURRENT_CYCLE = 'ACTIVE_IN_CURRENT_CYCLE',
	/** The account has used the extra messages. */
	EXHAUSTED = 'EXHAUSTED'
}

/**
 * How many messages the account may send to new chats, and how many it has sent.
 * The numbers come from WhatsApp unchanged and can be negative. Use `getNewChatQuota` to read them.
 */
export type NewChatMessageCapInfo = {
	/** How many messages the account may send to new chats in this cycle. `-1` with the status `NONE` means there is no limit. */
	total_quota?: number
	/** How many of them it has sent. */
	used_quota?: number
	/** When the cycle started, in Unix seconds. */
	cycle_start_timestamp?: string
	/** When the cycle ends and the count starts again, in Unix seconds. */
	cycle_end_timestamp?: string
	/** When WhatsApp sent this, in Unix seconds. */
	server_sent_timestamp?: string
	/** Whether the account can ask for more messages in this cycle. */
	ote_status?: NewChatMessageCappingOTEStatusType
	/** The status of the `MV` upgrade. */
	mv_status?: NewChatMessageCappingMVStatusType
	/** How close the account is to the limit. */
	capping_status?: NewChatMessageCappingStatusType
}

/** How many new chats the account may start, and how many it has started. */
export type NewChatThreadCapInfo = NewChatMessageCapInfo & {
	/** The subscription that raises the limit, if there is one. */
	subscription_status?: {
		/** Its state, in WhatsApp's words. */
		status?: string | null
		/** Its name, in WhatsApp's words. */
		name?: string | null
	} | null
}

/** A limit for new chats, ready to use. `getNewChatQuota` returns it, and counts in the unit of the limit you pass. */
export type NewChatQuota = {
	/**
	 * What the numbers mean:
	 * - `unlimited`: the account has no limit now.
	 * - `limited`: the account has a limit. The other fields say how much is left.
	 * - `expired`: the cycle is over. Fetch the limit again.
	 * - `unknown`: WhatsApp did not send enough to tell.
	 */
	state: 'unlimited' | 'limited' | 'expired' | 'unknown'
	/** How much the account may use in this cycle. Only set when `state` is `limited`. */
	total?: number
	/** How much it has used. Only set when `state` is `limited`. */
	used?: number
	/** How much is left. Never below 0. Only set when `state` is `limited`. */
	remaining?: number
	/** When the cycle ends. */
	cycleEndsAt?: Date
}
