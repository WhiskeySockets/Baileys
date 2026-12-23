/** Whether an event is still on. */
export type SharableEventStatus = 'active' | 'canceled' | 'suspended' | 'unknown'

/** A guest's answer to an invitation. */
export type SharableEventRsvpStatus = 'going' | 'maybe' | 'notGoing' | 'noResponse'

/** Why an event is gone. */
export type SharableEventDeleteReason = 'deletedByHost' | 'expired'

/** What a reminder is about. */
export type SharableEventReminderType = 'eventStarted' | 'eventStartingSoon'

/** Where an event takes place. */
export type SharableEventLocation = {
	/** The name of the place. */
	name?: string
	/** The address. */
	address?: string
	/** A link to the place. */
	webUrl?: string
	/** The latitude, in degrees. */
	latitude?: number
	/** The longitude, in degrees. */
	longitude?: number
}

/** The call that belongs to an event. */
export type SharableEventCallLink = {
	/** The token of the call link. Put it after `CALL_VIDEO_PREFIX` or `CALL_AUDIO_PREFIX`. */
	token?: string
	/** The kind of call. */
	mediaType?: 'audio' | 'video'
	/** Whether guests wait until someone lets them in. */
	waitingRoomEnabled?: boolean
}

/** The picture of an event. */
export type SharableEventCoverImage = {
	/** WhatsApp's handle of the picture. */
	handle?: string
	/** A link to the picture. */
	url?: string
	/** Whether it is one of WhatsApp's own pictures. */
	isPreset?: boolean
}

/** Shared metadata carried by `NotificationEventInvite` and `NotificationEventUpdate`. */
export type SharableEventMetadata = {
	/** The event's ID. */
	eventId: string
	/** The event's name. */
	name?: string
	/** The event's description. */
	description?: string
	/** Whether the event is still on. */
	status?: SharableEventStatus
	/** Event start time in unix seconds. */
	startTimestamp?: number
	/** Event end time in unix seconds. */
	endTimestamp?: number
	/** Reminder time in unix seconds. */
	reminderTimestamp?: number
	/** Creation time in unix seconds. */
	createdTimestamp?: number
	/** Last update time in unix microseconds. */
	updatedTimestampUsec?: number
	/** How many people each guest may bring. */
	maxAdditionalGuests?: number
	/** The LID of the host. */
	creatorLid?: string
	/** Where the event takes place. */
	location?: SharableEventLocation
	/** The call that belongs to the event. */
	callLink?: SharableEventCallLink
	/** The event's picture. */
	coverImage?: SharableEventCoverImage
}

/**
 * Server notifications for sharable events (WAWebSharableEventNotificationHandler,
 * WAWebSharableEventMexNotificationHandlers).
 */
export type SharableEventNotification =
	| ({ type: 'invite' } & SharableEventMetadata)
	| ({ type: 'update' } & SharableEventMetadata)
	| {
			type: 'rsvp'
			/** The event's ID. */
			eventId: string
			/** The event's name. */
			name?: string
			/** The LID of the host. */
			creatorLid?: string
			/** The LID of the guest who answered. */
			inviteeLid?: string
			/** The guest's answer. */
			rsvpStatus?: SharableEventRsvpStatus
	  }
	| {
			type: 'delete'
			/** The event's ID. */
			eventId: string
			/** The event's name. */
			name?: string
			/** The LID of the host. */
			creatorLid?: string
			/** Why the event is gone. */
			deleteReason?: SharableEventDeleteReason
	  }
	| {
			type: 'reminder'
			/** The event's ID. */
			eventId: string
			/** The event's name. */
			name?: string
			/** Whether the event is still on. */
			status?: SharableEventStatus
			/** Event start time in unix seconds. */
			startTimestamp?: number
			/** What the reminder is about. */
			reminderType?: SharableEventReminderType
	  }
	| {
			type: 'invite-remove'
			/** The event's ID. */
			eventId: string
			/** The event's name. */
			name?: string
			/** The LID of the guest who was removed. */
			removedLid?: string
			/** The LID of who removed the guest. */
			actorLid?: string
	  }
