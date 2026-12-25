import { jidNormalizedUser } from '../WABinary'

// Validate before stripping the device. A malformed address must never turn into a different recipient.
export const normalizeUserJid = (jid: unknown) =>
	typeof jid === 'string' && /^[1-9]\d*(?::\d+)?@(?:s\.whatsapp\.net|c\.us|lid)$/.test(jid)
		? jidNormalizedUser(jid)
		: undefined
