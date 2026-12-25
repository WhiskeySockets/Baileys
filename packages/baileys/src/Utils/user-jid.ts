import { isJidGroup, jidNormalizedUser } from '../WABinary'

// Validate before stripping the device. A malformed address must never turn into a different recipient.
export const normalizeUserJid = (jid: unknown) =>
	typeof jid === 'string' && /^[1-9]\d*(?::\d+)?@(?:s\.whatsapp\.net|c\.us|lid)$/.test(jid)
		? jidNormalizedUser(jid)
		: undefined

/** WhatsApp mutes the statuses of a person, or those posted in a group (WAWebUserStatusMuteSync). */
export const normalizeStatusPoster = (jid: unknown) =>
	normalizeUserJid(jid) ?? (typeof jid === 'string' && isJidGroup(jid) ? jid : undefined)
