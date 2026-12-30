import type { LoginFailure, LoginFailureKind } from '../Types'
import type { BinaryNode } from '../WABinary'

/** the reasons WA Web knows (WAWebFailureErrorCodes, WAWebHandleFailure) */
const KINDS: Partial<Record<number, LoginFailureKind>> = {
	400: 'server-error',
	401: 'logged-out',
	402: 'temporarily-banned',
	403: 'locked',
	405: 'client-outdated',
	406: 'banned',
	409: 'bad-client',
	500: 'server-error',
	501: 'server-error',
	503: 'server-error'
}

/**
 * Reads a `<failure>` node, which WhatsApp sends instead of `<success>` (WASmaxLoginFailureRPC). Other nodes use the
 * same numbers with another meaning: a stream error 409 is not a refused client.
 */
export const parseLoginFailure = ({ attrs }: BinaryNode): LoginFailure => {
	const reason = Number(attrs.reason) || 500
	const banSeconds = reason === 402 && attrs.expire ? Number(attrs.expire) : NaN
	return {
		kind: KINDS[reason] ?? 'unknown',
		reason,
		...(attrs.code && { code: attrs.code }),
		...(banSeconds >= 0 && banSeconds < 1e10 && { expiresAt: new Date(Date.now() + banSeconds * 1000) }),
		...(attrs.message && { message: attrs.message }),
		...(attrs.url && { url: attrs.url }),
		...(attrs.logout_message_header && { noticeTitle: attrs.logout_message_header }),
		...(attrs.logout_message_subtext && { noticeText: attrs.logout_message_subtext })
	}
}
