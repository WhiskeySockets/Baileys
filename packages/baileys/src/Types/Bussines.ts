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
	priceTier?: { id: string; symbol: string; description: string } | null
	address?: string
	websites?: string[]
	email?: string
	description?: string
	hours?: {
		/** Note displayed alongside the hours. */
		note?: string
		timezone: string
		days: HoursDay[]
	}
}

export type QuickReplyAction = proto.SyncActionValue.IQuickReplyAction & { timestamp?: string }

/** A private text note for one business chat. */
export type ChatNoteInput = {
	/** The note text, up to 5,000 characters. */
	content: string
	/** The synced ID for an edit. New notes use an ID derived from the chat. */
	id?: string
	/** Original creation time in milliseconds. Defaults to now. */
	createdAt?: number
}
