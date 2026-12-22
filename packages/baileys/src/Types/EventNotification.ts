export type SharableEventStatus = 'active' | 'canceled' | 'suspended' | 'unknown'

export type SharableEventRsvpStatus = 'going' | 'maybe' | 'notGoing' | 'noResponse'

export type SharableEventDeleteReason = 'deletedByHost' | 'expired'

export type SharableEventReminderType = 'eventStarted' | 'eventStartingSoon'

export type SharableEventLocation = {
	name?: string
	address?: string
	webUrl?: string
	latitude?: number
	longitude?: number
}

export type SharableEventCallLink = {
	token?: string
	mediaType?: 'audio' | 'video'
	waitingRoomEnabled?: boolean
}

export type SharableEventCoverImage = {
	handle?: string
	url?: string
	isPreset?: boolean
}

/** Shared metadata carried by `NotificationEventInvite` and `NotificationEventUpdate` */
export type SharableEventMetadata = {
	eventId: string
	name?: string
	description?: string
	status?: SharableEventStatus
	/** Event start time in unix seconds */
	startTimestamp?: number
	/** Event end time in unix seconds */
	endTimestamp?: number
	/** Reminder time in unix seconds */
	reminderTimestamp?: number
	/** Creation time in unix seconds */
	createdTimestamp?: number
	/** Last update time in unix microseconds */
	updatedTimestampUsec?: number
	maxAdditionalGuests?: number
	creatorLid?: string
	location?: SharableEventLocation
	callLink?: SharableEventCallLink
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
			eventId: string
			name?: string
			creatorLid?: string
			inviteeLid?: string
			rsvpStatus?: SharableEventRsvpStatus
	  }
	| {
			type: 'delete'
			eventId: string
			name?: string
			creatorLid?: string
			deleteReason?: SharableEventDeleteReason
	  }
	| {
			type: 'reminder'
			eventId: string
			name?: string
			status?: SharableEventStatus
			/** Event start time in unix seconds */
			startTimestamp?: number
			reminderType?: SharableEventReminderType
	  }
	| {
			type: 'invite-remove'
			eventId: string
			name?: string
			removedLid?: string
			actorLid?: string
	  }
