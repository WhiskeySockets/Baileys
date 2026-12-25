import type { proto } from 'protococktail'

export type DayOfWeekBussines = 'sun' | 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat'

export type HoursDay =
	| { day: DayOfWeekBussines; mode: 'specific_hours'; openTimeInMinutes: string; closeTimeInMinutes: string }
	| { day: DayOfWeekBussines; mode: 'open_24h' | 'appointment_only' }

export type UpdateBussinesProfileProps = {
	address?: string
	websites?: string[]
	email?: string
	description?: string
	hours?: {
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
