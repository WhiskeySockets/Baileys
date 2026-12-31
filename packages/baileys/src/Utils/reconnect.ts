import type { ReconnectContext } from '../Types'
import { DisconnectReason } from '../Types'

/** Status codes after which reconnecting cannot help: the session is gone or another client took over. */
const FATAL_STATUS_CODES = new Set<number>([
	DisconnectReason.loggedOut,
	DisconnectReason.forbidden,
	DisconnectReason.connectionReplaced,
	DisconnectReason.multideviceMismatch
])

const MAX_BACKOFF_MS = 30_000

/** Spreads backoff delays by +/-25% (capped at MAX_BACKOFF_MS) so concurrent reconnects don't fire in lockstep waves */
const JITTER_RATIO = 0.25

/** Small random offset kept for immediate reconnects after a stable connection */
const IMMEDIATE_JITTER_MS = 250

/** A connection that was open this long worked, so there is no reason to wait (WhatsApp Web uses the same time) */
const STABLE_AFTER_MS = 10_000

/** Status codes of a connection that was lost, or that the server ended without naming an error */
const LOST_STATUS_CODES = new Set<number>([DisconnectReason.connectionClosed, DisconnectReason.connectionLost])

/**
 * The reconnect policy sockets created with `autoConnect: false` use by default.
 * - closed by `disconnect()` or `logout()`: stop
 * - logged out, forbidden, replaced by another client, multi-device mismatch: stop
 * - restart required (515, sent after pairing): reconnect at once on the first attempt in a row; repeated 515s without
 *   a successful open in between fall through to the normal backoff (or stop if not paired yet)
 * - not paired yet (for example the QR codes ran out): stop, so a QR loop does not run forever
 * - anything else: back off 1 s, 2 s, 4 s ... up to 30 s, jittered by +/-25% around the backoff and capped at 30 s.
 *   The first attempt doesn't wait that 1 s if the connection was lost (408, 428) after it was open for 10 s (0-249 ms)
 *
 * @param context - why the connection closed, and how often it was tried
 * @returns how long to wait in milliseconds, or `false` to stop
 */
export const defaultReconnectPolicy = ({
	statusCode,
	initiatedBy,
	attempt,
	isLoggedIn,
	openForMs = 0
}: ReconnectContext) => {
	if (initiatedBy === 'local' || (statusCode !== undefined && FATAL_STATUS_CODES.has(statusCode))) {
		return false
	}

	if (statusCode === DisconnectReason.restartRequired && attempt <= 1) {
		return 0
	}

	if (!isLoggedIn) {
		return false
	}

	const isLost = statusCode !== undefined && LOST_STATUS_CODES.has(statusCode)
	if (isLost && attempt === 1 && openForMs >= STABLE_AFTER_MS) {
		return Math.floor(Math.random() * IMMEDIATE_JITTER_MS)
	}

	const backoff = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** Math.min(Math.max(attempt - 1, 0), 5))
	const min = Math.round(backoff * (1 - JITTER_RATIO))
	const max = Math.min(MAX_BACKOFF_MS, Math.round(backoff * (1 + JITTER_RATIO)))
	return min + Math.floor(Math.random() * (max - min))
}
