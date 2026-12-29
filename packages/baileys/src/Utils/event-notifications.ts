import type {
	SharableEventCallLink,
	SharableEventCoverImage,
	SharableEventDeleteReason,
	SharableEventLocation,
	SharableEventMetadata,
	SharableEventNotification,
	SharableEventReminderType,
	SharableEventRsvpStatus,
	SharableEventStatus
} from '../Types'
import { jidEncode, jidNormalizedUser } from '../WABinary'

type RecordLike = Record<string, unknown>

const asRecord = (value: unknown): RecordLike | undefined =>
	typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as RecordLike) : undefined

const asNonEmptyString = (value: unknown): string | undefined =>
	typeof value === 'string' && value.length > 0 ? value : undefined

const asOptionalNumber = (value: unknown): number | undefined => {
	if (typeof value === 'number') {
		return Number.isFinite(value) ? value : undefined
	}

	if (typeof value === 'string' && value !== '') {
		const parsed = Number(value)
		return Number.isFinite(parsed) ? parsed : undefined
	}

	return undefined
}

// WAWebSharableEventResolveSender / WAWebSharableEventServerRows: server sends bare LID users or full @lid JIDs
const normalizeEventLid = (value: unknown): string | undefined => {
	const raw = asNonEmptyString(value)
	if (!raw) return undefined
	return raw.includes('@') ? jidNormalizedUser(raw) : jidEncode(raw, 'lid')
}

const parseStatus = (value: unknown): SharableEventStatus | undefined => {
	if (typeof value !== 'string' || !value) return undefined
	switch (value) {
		case 'ACTIVE':
			return 'active'
		case 'CANCELED':
			return 'canceled'
		case 'SUSPENDED':
			return 'suspended'
		default:
			return 'unknown'
	}
}

const parseRsvpStatus = (value: unknown): SharableEventRsvpStatus | undefined => {
	if (typeof value !== 'string' || !value) return undefined
	switch (value) {
		case 'GOING':
			return 'going'
		case 'MAYBE':
			return 'maybe'
		case 'NOT_GOING':
			return 'notGoing'
		default:
			return 'noResponse'
	}
}

const parseDeleteReason = (value: unknown): SharableEventDeleteReason | undefined => {
	if (value === 'DELETED_BY_HOST') return 'deletedByHost'
	if (value === 'EXPIRED') return 'expired'
	return undefined
}

const parseReminderType = (value: unknown): SharableEventReminderType | undefined => {
	if (value === 'EVENT_STARTED') return 'eventStarted'
	if (value === 'EVENT_STARTING_SOON') return 'eventStartingSoon'
	return undefined
}

const parseLocation = (value: unknown): SharableEventLocation | undefined => {
	const loc = asRecord(value)
	if (!loc) return undefined
	const coords = asRecord(loc.coordinates)
	const parsed: SharableEventLocation = {
		...(asNonEmptyString(loc.name) ? { name: asNonEmptyString(loc.name) } : {}),
		...(asNonEmptyString(loc.address) ? { address: asNonEmptyString(loc.address) } : {}),
		...(asNonEmptyString(loc.web_url) ? { webUrl: asNonEmptyString(loc.web_url) } : {}),
		...(asOptionalNumber(coords?.latitude) !== undefined ? { latitude: asOptionalNumber(coords?.latitude) } : {}),
		...(asOptionalNumber(coords?.longitude) !== undefined ? { longitude: asOptionalNumber(coords?.longitude) } : {})
	}
	return Object.keys(parsed).length ? parsed : undefined
}

const parseCallLink = (value: unknown): SharableEventCallLink | undefined => {
	const link = asRecord(value)
	if (!link) return undefined
	const mediaType = link.media_type === 'VIDEO' ? 'video' : link.media_type === 'AUDIO' ? 'audio' : undefined
	const parsed: SharableEventCallLink = {
		...(asNonEmptyString(link.token) ? { token: asNonEmptyString(link.token) } : {}),
		...(mediaType ? { mediaType } : {}),
		...(typeof link.is_waiting_room_enabled === 'boolean' ? { waitingRoomEnabled: link.is_waiting_room_enabled } : {})
	}
	return Object.keys(parsed).length ? parsed : undefined
}

const parseCoverImage = (value: unknown): SharableEventCoverImage | undefined => {
	const cover = asRecord(value)
	if (!cover) return undefined
	const parsed: SharableEventCoverImage = {
		...(asNonEmptyString(cover.handle) ? { handle: asNonEmptyString(cover.handle) } : {}),
		...(asNonEmptyString(cover.uri) ? { url: asNonEmptyString(cover.uri) } : {}),
		...(typeof cover.is_preset_image === 'boolean' ? { isPreset: cover.is_preset_image } : {})
	}
	return Object.keys(parsed).length ? parsed : undefined
}

const parseEventMetadata = (payload: RecordLike): SharableEventMetadata | undefined => {
	const eventId = asNonEmptyString(payload.event_id)
	if (!eventId) return undefined

	const name = asNonEmptyString(payload.event_name)
	const description = typeof payload.description === 'string' ? payload.description : undefined
	const status = parseStatus(payload.event_status)
	const startTimestamp = asOptionalNumber(payload.start_ts_sec)
	const endTimestamp = asOptionalNumber(payload.end_ts_sec)
	const reminderTimestamp = asOptionalNumber(payload.reminder_ts_sec)
	const createdTimestamp = asOptionalNumber(payload.created_ts_sec)
	const updatedTimestampUsec = asOptionalNumber(payload.event_updated_ts_usec)
	const maxAdditionalGuests = asOptionalNumber(payload.max_additional_guests)
	const creatorLid = normalizeEventLid(payload.creator_lid)
	const location = parseLocation(payload.location)
	const callLink = parseCallLink(payload.call_link)
	const coverImage = parseCoverImage(payload.cover_image)

	return {
		eventId,
		...(name !== undefined ? { name } : {}),
		...(description !== undefined ? { description } : {}),
		...(status !== undefined ? { status } : {}),
		...(startTimestamp !== undefined ? { startTimestamp } : {}),
		...(endTimestamp !== undefined ? { endTimestamp } : {}),
		...(reminderTimestamp !== undefined ? { reminderTimestamp } : {}),
		...(createdTimestamp !== undefined ? { createdTimestamp } : {}),
		...(updatedTimestampUsec !== undefined ? { updatedTimestampUsec } : {}),
		...(maxAdditionalGuests !== undefined ? { maxAdditionalGuests } : {}),
		...(creatorLid !== undefined ? { creatorLid } : {}),
		...(location !== undefined ? { location } : {}),
		...(callLink !== undefined ? { callLink } : {}),
		...(coverImage !== undefined ? { coverImage } : {})
	}
}

/**
 * Parses a sharable event MEX notification payload into a typed `SharableEventNotification`,
 * matching `WAWebSharableEventNotificationHandler` and `WAWebSharableEventNotificationRows`.
 * Returns `undefined` when the operation is unknown or required fields are missing.
 *
 * @param opName - the operation in the notification
 * @param data - its data
 * @returns the notification, or `undefined`
 */
export const parseSharableEventNotification = (
	opName: string,
	data: Record<string, unknown>
): SharableEventNotification | undefined => {
	switch (opName) {
		case 'NotificationEventInvite': {
			const payload = asRecord(data.xwa2_notify_event_on_invite)
			const meta = payload ? parseEventMetadata(payload) : undefined
			return meta ? { type: 'invite', ...meta } : undefined
		}

		case 'NotificationEventUpdate': {
			const payload = asRecord(data.xwa2_notify_event_on_update)
			const meta = payload ? parseEventMetadata(payload) : undefined
			return meta ? { type: 'update', ...meta } : undefined
		}

		case 'NotificationEventRsvp': {
			const payload = asRecord(data.xwa2_notify_event_on_rsvp)
			const eventId = asNonEmptyString(payload?.event_id)
			if (!payload || !eventId) return undefined
			const name = asNonEmptyString(payload.event_name)
			const creatorLid = normalizeEventLid(payload.creator_lid)
			const inviteeLid = normalizeEventLid(payload.invitee_lid)
			const rsvpStatus = parseRsvpStatus(payload.rsvp_status)
			return {
				type: 'rsvp',
				eventId,
				...(name !== undefined ? { name } : {}),
				...(creatorLid !== undefined ? { creatorLid } : {}),
				...(inviteeLid !== undefined ? { inviteeLid } : {}),
				...(rsvpStatus !== undefined ? { rsvpStatus } : {})
			}
		}

		case 'NotificationEventDelete': {
			const payload = asRecord(data.xwa2_notify_event_on_delete)
			const eventId = asNonEmptyString(payload?.event_id)
			if (!payload || !eventId) return undefined
			const name = asNonEmptyString(payload.event_name)
			const creatorLid = normalizeEventLid(payload.creator_lid)
			const deleteReason = parseDeleteReason(payload.delete_reason)
			return {
				type: 'delete',
				eventId,
				...(name !== undefined ? { name } : {}),
				...(creatorLid !== undefined ? { creatorLid } : {}),
				...(deleteReason !== undefined ? { deleteReason } : {})
			}
		}

		case 'NotificationEventReminder': {
			const payload = asRecord(data.xwa2_notify_event_on_reminder)
			const eventId = asNonEmptyString(payload?.event_id)
			if (!payload || !eventId) return undefined
			const name = asNonEmptyString(payload.event_name)
			const status = parseStatus(payload.event_status)
			const startTimestamp = asOptionalNumber(payload.start_ts_sec)
			const reminderType = parseReminderType(payload.reminder_type)
			return {
				type: 'reminder',
				eventId,
				...(name !== undefined ? { name } : {}),
				...(status !== undefined ? { status } : {}),
				...(startTimestamp !== undefined ? { startTimestamp } : {}),
				...(reminderType !== undefined ? { reminderType } : {})
			}
		}

		case 'NotificationEventInviteRemove': {
			const payload = asRecord(data.xwa2_notify_event_on_invite_remove)
			const eventId = asNonEmptyString(payload?.event_id)
			if (!payload || !eventId) return undefined
			const name = asNonEmptyString(payload.event_name)
			const removedLid = normalizeEventLid(payload.removed_lid)
			const actorLid = normalizeEventLid(payload.actor_lid)
			return {
				type: 'invite-remove',
				eventId,
				...(name !== undefined ? { name } : {}),
				...(removedLid !== undefined ? { removedLid } : {}),
				...(actorLid !== undefined ? { actorLid } : {})
			}
		}

		default:
			return undefined
	}
}
