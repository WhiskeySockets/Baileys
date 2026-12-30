/** WhatsApp's own names for how far a notice got, as numbers. Other values are possible. */
export enum AccountNoticeStage {
	/** The person accepted it. */
	ACCEPTED = 5,
	/** It was shown. */
	SHOWN = 105,
	/** The person closed it. */
	DISMISSED = 145,
	/** The person answered OK. */
	OK = 155,
	/** The person agreed for now and can still change it. */
	SOFT_OPT_IN = 160
}

/** A notice from WhatsApp to the account, such as new terms, whose state changed on another device. */
export type AccountNotice = {
	/** WhatsApp's ID of the notice. */
	id: string
	/**
	 * Whether the account accepted it. Terms of service count as accepted unless WhatsApp says otherwise.
	 * For other notices it comes from `stage`, and is missing without one.
	 */
	accepted?: boolean
	/** How far it got. See {@link AccountNoticeStage}. */
	stage?: number
	/** The version of the notice. */
	version?: string
	/** When the state changed, in Unix seconds. */
	timestamp?: number
}

/** A notice that applies to the account, from `fetchAccountDisclosures()`. */
export type AccountDisclosure = {
	/** WhatsApp's ID of the notice. */
	id: string
	/** WhatsApp's name for the kind of notice. */
	type?: string
	/** How far it got. See {@link AccountNoticeStage}. */
	stage?: number
	/** The version of the notice. */
	version?: string
	/** When the state last changed, in Unix seconds. */
	timestamp?: number
}
