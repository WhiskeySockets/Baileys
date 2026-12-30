/** `state` of your own username: `RESERVED` usernames are held for the account but not yet active (WAWebUserPrefsUsername). */
export type UsernameState = 'ACTIVE' | 'RESERVED'

/** Your own username, from `getUsername()`. */
export type UsernameInfo = {
	/** The username without `@`, or `null` if you have none. */
	username: string | null
	/** Whether the username is active or only reserved, or `null` if you have none. */
	state: UsernameState | null
	/** The username key (PIN) people need to start a chat with you by username. */
	key: string | null
}

/** Whether a username is free, from `checkUsernameAvailability()`. */
export type UsernameAvailability = {
	/** Whether you can take it. */
	available: boolean
	/** Similar usernames that are free. */
	suggestions: string[]
}

/**
 * Codes WhatsApp sends when a username or username key request fails (WAWebUsernameErrorUtils).
 * Baileys puts them on the thrown `Boom` as `output.statusCode`.
 */
export enum UsernameErrorCode {
	/** Someone else has the username, or it isn't allowed. */
	NOT_AVAILABLE = 40601,
	/** You changed your username too often. */
	SET_OVER_LIMIT = 40602,
	/** You can't change your username right now. */
	CHANGE_BLOCKED = 40603,
	/** You tried too many username keys. */
	KEY_REQUESTOR_RATE_LIMITED = 42901,
	/** People tried too many keys for this username. */
	KEY_REQUESTEE_RATE_LIMITED = 42902
}

/**
 * A username learned for a user. `username: null` means the user removed it;
 * `undefined` or an empty `id` means there is nothing to learn
 */
export type UsernameUpdate = {
	/** The JID of the person. */
	id: string | null | undefined
	/** The username without `@`. */
	username: string | null | undefined
}

/**
 * Result of `resolveUsername`: the LID behind a username, `keyRequired` when the
 * account has a username key and none or a wrong one was given, or `null` when
 * no account has the username
 */
export type ResolvedUsername =
	| {
			/** The LID of the account. */
			lid: string
			/** The username without `@`. */
			username: string
	  }
	| {
			/** The account has a username key, and it was missing or wrong. */
			keyRequired: true
	  }
	| null
