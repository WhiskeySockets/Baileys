/** `state` of your own username: `RESERVED` usernames are held for the account but not yet active (WAWebUserPrefsUsername) */
export type UsernameState = 'ACTIVE' | 'RESERVED'

export type UsernameInfo = {
	username: string | null
	state: UsernameState | null
	/** the username key (PIN) people need to start a chat with you by username */
	key: string | null
}

export type UsernameAvailability = {
	available: boolean
	suggestions: string[]
}

/**
 * Codes WhatsApp sends when a username or username key request fails (WAWebUsernameErrorUtils).
 * Baileys puts them on the thrown `Boom` as `output.statusCode`.
 */
export enum UsernameErrorCode {
	NOT_AVAILABLE = 40601,
	SET_OVER_LIMIT = 40602,
	CHANGE_BLOCKED = 40603,
	KEY_REQUESTOR_RATE_LIMITED = 42901,
	KEY_REQUESTEE_RATE_LIMITED = 42902
}

/**
 * A username learned for a user. `username: null` means the user removed it;
 * `undefined` or an empty `id` means there is nothing to learn
 */
export type UsernameUpdate = {
	id: string | null | undefined
	username: string | null | undefined
}

/**
 * Result of `resolveUsername`: the LID behind a username, `keyRequired` when the
 * account has a username key and none or a wrong one was given, or `null` when
 * no account has the username
 */
export type ResolvedUsername = { lid: string; username: string } | { keyRequired: true } | null
