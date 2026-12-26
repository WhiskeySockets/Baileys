import type { proto } from 'protococktail'

export type DayOfWeekBussines = 'sun' | 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat'

export type HoursDay =
	| { day: DayOfWeekBussines; mode: 'specific_hours'; openTimeInMinutes: string; closeTimeInMinutes: string }
	| { day: DayOfWeekBussines; mode: 'open_24h' | 'appointment_only' }

/** An area served by a business, measured from a geographic center. */
export type BusinessServiceArea = {
	/** Description shown to customers. */
	areaDescription: string
	/** Radius in meters. */
	radius: number
	/** Latitude of the center in degrees. */
	latitude: number
	/** Longitude of the center in degrees. */
	longitude: number
}

/** Fields to change on your own business profile. */
export type UpdateBussinesProfileProps = {
	/** Category IDs. An empty list clears them. */
	categories?: readonly string[]
	/** Business latitude in degrees. */
	latitude?: number
	/** Business longitude in degrees. */
	longitude?: number
	/** Service areas. An empty list clears them. */
	serviceAreas?: readonly BusinessServiceArea[]
	/** An eligible account's price tier. Pass null to clear it. */
	priceTier?: {
		/** Price tier ID supplied by WhatsApp. */
		id: string
		/** Currency symbols for this tier. */
		symbol: string
		/** Localized description of the tier. */
		description: string
	} | null
	/** Business address. */
	address?: string
	/** Website URLs. An empty list clears them. */
	websites?: string[]
	/** Business email address. */
	email?: string
	/** Business description. */
	description?: string
	/** Opening hours and time zone. */
	hours?: {
		/** Note displayed alongside the hours. */
		note?: string
		/** Time zone of the business. */
		timezone: string
		/** Opening hours for each day. */
		days: HoursDay[]
	}
}

export type QuickReplyAction = proto.SyncActionValue.IQuickReplyAction & { timestamp?: string }

/** A quick reply saved on the account, as `getQuickReplies()` returns it. */
export type QuickReply = {
	/** The shortcut typed after `/` to insert the reply. */
	shortcut: string
	/** The saved message text. */
	message: string
	/** The ID of the quick reply, used to edit or remove it. */
	timestamp: string
	/** Words that suggest this reply while typing. */
	keywords: string[]
	/** How many times the reply was used. */
	count: number
	/** The labels linked to this reply. */
	associatedLabelIds: string[]
	/** Whether the reply was deleted. Only returned with `includeDeleted`. */
	deleted: boolean
}

/** A private text note for one business chat. */
export type ChatNoteInput = {
	/** The note text, up to 5,000 characters. */
	content: string
	/** The synced ID for an edit. New notes use an ID derived from the chat. */
	id?: string
	/** Original creation time in milliseconds. Defaults to now. */
	createdAt?: number
}
