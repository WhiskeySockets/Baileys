export * from './Auth'
export * from './BusinessAgent'
export * from './GroupMetadata'
export * from './Chat'
export * from './Contact'
export * from './State'
export * from './Message'
export * from './Interactive'
export * from './Socket'
export * from './EventNotification'
export * from './Events'
export * from './Product'
export * from './Call'
export * from './Signal'
export * from './Mex'
export * from './Label'
export * from './LabelAssociation'
export * from './Username'
export * from './WASocket'

import type { AuthenticationState } from './Auth'
import type { SocketConfig } from './Socket'

export type UserFacingSocketConfig = Partial<SocketConfig> & { auth: AuthenticationState }

export type BrowsersMap = {
	ubuntu(browser: string): [string, string, string]
	macOS(browser: string): [string, string, string]
	baileys(browser: string): [string, string, string]
	windows(browser: string): [string, string, string]
	android(browser: string): [string, string, string]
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
	connectionClosed = 428,
	/**
	 * The connection dropped and can be reopened; the credentials are still valid.
	 * Also used for a stream error without a `code` that is not a `<conflict>` (for example `<ack>` or
	 * `<xml-not-well-formed>`), where WhatsApp Web closes the socket and reconnects.
	 */
	connectionLost = 408,
	/** Another client opened a session with the same credentials (`<conflict type="replaced">`, with or without a `code`). Do not reconnect. */
	connectionReplaced = 440,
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
	restartRequired = 515,
	multideviceMismatch = 411,
	forbidden = 403,
	unavailableService = 503
}

export type WAInitResponse = {
	ref: string
	ttl: number
	status: 200
}

export type WABusinessHoursConfig = {
	day_of_week: string
	mode: string
	open_time?: number
	close_time?: number
}

export type WABusinessProfile = {
	description: string
	email: string | undefined
	business_hours: {
		timezone?: string
		config?: WABusinessHoursConfig[]
		business_config?: WABusinessHoursConfig[]
	}
	website: string[]
	category?: string
	wid?: string
	address?: string
}

export type CurveKeyPair = { private: Uint8Array; public: Uint8Array }
