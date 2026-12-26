/** Someone you know on WhatsApp, or a member of a group. */
export interface Contact {
	/** The person's JID or LID. Use this one to send messages. */
	id: string
	/** The person's LID, ending in `@lid`. */
	lid?: string
	/** The person's phone number JID, ending in `@s.whatsapp.net`. */
	phoneNumber?: string
	/** The name you saved for them. */
	name?: string
	/** The name they chose for themselves. */
	notify?: string
	/**
	 * Username associated with this contact, when provided by WA. When the contact removes it,
	 * `contacts.update` carries `username` as an explicit `undefined` property
	 */
	username?: string
	/** The name WhatsApp verified, for a business. */
	verifiedName?: string
	/**
	 * The person's profile picture: a link, `'changed'` when there is a new one, or `null` when there is none.
	 */
	imgUrl?: string | null
	/** The contact's About text. */
	status?: string
}

/** Someone changed their phone number. */
export type ContactNumberChange = {
	/** Their old phone number JID. */
	oldJid: string
	/** Their new phone number JID. */
	newJid: string
	/** The LID that belonged to the old number, if WhatsApp gave it. */
	oldLid?: string
	/** The LID that belongs to the new number, if WhatsApp gave it. It can be the same as `oldLid`. */
	newLid?: string
	/** When WhatsApp sent this, in Unix seconds. */
	timestamp?: number
}

/** Someone got a new LID. */
export type ContactLidChange = {
	/** The LID they had. */
	oldLid: string
	/** The LID they have now. */
	newLid: string
}
