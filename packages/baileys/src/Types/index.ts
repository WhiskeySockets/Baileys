import type { BusinessServiceArea } from './Bussines'
export type {
	BusinessServiceArea,
	ChatNoteInput,
	QuickReply,
	UpdateBussinesProfileProps as UpdateBusinessProfileProps
} from './Bussines'
export type * from './Auth'
export type * from './BusinessAgent'
export type * from './GroupMetadata'
export * from './Chat'
export type * from './ChatTheme'
export type * from './Contact'
export type * from './LoginFailure'
export * from './AccountNotice'
export * from './State'
export * from './Message'
export type * from './Interactive'
export type * from './Payment'
export type * from './Socket'
export type * from './EventNotification'
export type * from './Events'
export type * from './Product'
export type * from './Call'
export type * from './Signal'
export * from './Mex'
export * from './Label'
export * from './LabelAssociation'
export * from './Username'
export type * from './WASocket'

import type { AuthenticationState } from './Auth'
import type { SocketConfig } from './Socket'

/** What you pass to `makeWASocket()`: `auth`, plus any option of {@link SocketConfig}. */
export type UserFacingSocketConfig = Partial<SocketConfig> & { auth: AuthenticationState }

/**
 * Ready-made values for the `browser` option, which sets how this device looks in WhatsApp's list of linked
 * devices. Each takes the browser's name, such as `'Chrome'`.
 */
export type BrowsersMap = {
	/** Shows up as Ubuntu. */
	ubuntu(browser: string): [string, string, string]
	/** Shows up as macOS. */
	macOS(browser: string): [string, string, string]
	/** Shows up as Baileys. */
	baileys(browser: string): [string, string, string]
	/** Shows up as Windows. */
	windows(browser: string): [string, string, string]
	/** Shows up as an Android device. */
	android(browser: string): [string, string, string]
	/** Shows up as the operating system this process runs on. */
	appropriate(browser: string): [string, string, string]
}

/**
 * Status codes Baileys puts on the `Boom` error in `lastDisconnect` when the connection closes.
 *
 * For a `<stream:error>` from the server, Baileys follows WhatsApp Web (see `getErrorCodeFromStreamError`):
 * a `<conflict type="replaced">` child is `connectionReplaced` and any other `<conflict>` is `loggedOut`,
 * whatever the `code` attribute says. Otherwise a `code` attribute is passed through, except 516, which is
 * reported as `loggedOut`. Without a `code`, anything else is `connectionLost`.
 */
export enum DisconnectReason {
	/** The connection was already closed, for example by `disconnect()`, or while a query was waiting. */
	connectionClosed = 428,
	/**
	 * The connection dropped and can be reopened; the credentials are still valid.
	 * Also used for a stream error without a `code` that is not a `<conflict>` (for example `<ack>` or
	 * `<xml-not-well-formed>`), where WhatsApp Web closes the socket and reconnects.
	 */
	connectionLost = 408,
	/** Another client opened a session with the same credentials (`<conflict type="replaced">`, with or without a `code`). Do not reconnect. */
	connectionReplaced = 440,
	/** A query, or the wait for the connection, took too long. The same code as `connectionLost`. */
	timedOut = 408,
	/**
	 * The device was logged out: by `logout()`, by a `<failure reason="401">`, by a stream error with code 401
	 * or 516, or by a `<conflict>` stream error other than `replaced`, with or without a `code`
	 * (WhatsApp Web treats those as `device_removed`).
	 * Reconnecting with the same credentials will not work; pair again.
	 */
	loggedOut = 401,
	/**
	 * The server reported an internal error (a stream error or `<failure>` with code 500).
	 * Despite the name, the session is not known to be bad: WhatsApp Web reconnects with backoff
	 * and keeps the credentials. Stream errors without a `code` are no longer reported with this value.
	 */
	badSession = 500,
	/**
	 * WhatsApp wants a new connection. It always asks for one right after pairing. Connect again with the same
	 * credentials.
	 */
	restartRequired = 515,
	/** WhatsApp refused the session because of a multi-device mismatch. Reconnecting doesn't help. */
	multideviceMismatch = 411,
	/** WhatsApp refused the account, for example because it is banned. Reconnecting doesn't help. */
	forbidden = 403,
	/** WhatsApp is temporarily unavailable. Try again later. */
	unavailableService = 503
}

/** The answer to WhatsApp's old pairing request. Baileys doesn't use it. */
export type WAInitResponse = {
	/** The reference that goes into the QR code. */
	ref: string
	/** How long the reference works. */
	ttl: number
	/** The status code. */
	status: 200
}

/** The opening hours of a business on one day. */
export type WABusinessHoursConfig = {
	/** The day, for example `'mon'`. */
	day_of_week: string
	/** `'specific_hours'`, `'open_24h'` or `'appointment_only'`. */
	mode: string
	/** When it opens, in minutes after midnight. */
	open_time?: number
	/** When it closes, in minutes after midnight. */
	close_time?: number
}

/** A business's profile, from `getBusinessProfile()`. */
export type WABusinessProfile = {
	/** All returned category IDs and display names. */
	categories?: {
		/** Category ID. */
		id: string
		/** Localized display name. */
		name: string
	}[]
	/** Business latitude in degrees. */
	latitude?: number
	/** Business longitude in degrees. */
	longitude?: number
	/** Areas served by the business. */
	serviceAreas?: BusinessServiceArea[]
	/** Price tier ID, if provided. */
	priceTier?: string
	/** Whether the business accepts shopping carts. */
	cartEnabled?: boolean
	/** What the business does. */
	description: string
	/** The business's email address. */
	email: string | undefined
	/** The opening hours by day, and their time zone. Baileys fills `business_config`. */
	business_hours: {
		/** Extra information about opening hours, if supplied. */
		note?: string
		/** The time zone, for example `'America/Sao_Paulo'`. */
		timezone?: string

		/** The hours of each day. Not filled by Baileys; read `business_config`. */
		config?: WABusinessHoursConfig[]

		/** The hours of each day. */
		business_config?: WABusinessHoursConfig[]
	}
	/** The business's websites. */
	website: string[]
	/** The kind of business. */
	category?: string
	/** The business's JID. */
	wid?: string
	/** The business's address. */
	address?: string
}

/** A Curve25519 key pair. */
export type CurveKeyPair = {
	/** The private key. */
	private: Uint8Array
	/** The public key. */
	public: Uint8Array
}
