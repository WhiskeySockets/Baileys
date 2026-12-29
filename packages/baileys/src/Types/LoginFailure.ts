/**
 * Why WhatsApp refused a login:
 * - `'logged-out'`: the device was unlinked. Pair it again
 * - `'temporarily-banned'`: the account can't log in until `expiresAt`
 * - `'locked'`: WhatsApp locked the account. Its owner has to unlock it in WhatsApp on the phone
 * - `'banned'`: WhatsApp banned the account
 * - `'client-outdated'`: the WhatsApp Web version of the socket is too old. Update Baileys or the `version` option
 * - `'bad-client'`: WhatsApp doesn't accept how the client describes itself
 * - `'server-error'`: a problem at WhatsApp. Trying again later can work
 * - `'unknown'`: a reason Baileys doesn't know
 */
export type LoginFailureKind =
	| 'logged-out'
	| 'temporarily-banned'
	| 'locked'
	| 'banned'
	| 'client-outdated'
	| 'bad-client'
	| 'server-error'
	| 'unknown'

/** What WhatsApp said when it refused a login. */
export type LoginFailure = {
	/** Why the login was refused. */
	kind: LoginFailureKind
	/** WhatsApp's number for the reason, for example 402 for a temporary ban. */
	reason: number
	/** WhatsApp's code for why the account was temporarily banned. */
	code?: string
	/** When a temporary ban ends, counted from when this arrived. */
	expiresAt?: Date
	/** WhatsApp's message. */
	message?: string
	/** A page of WhatsApp about the problem. */
	url?: string
	/** The title of the notice WhatsApp shows the owner of the account. */
	noticeTitle?: string
	/** The text of that notice. */
	noticeText?: string
}
