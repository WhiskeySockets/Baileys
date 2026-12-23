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

/**
 * The reconnect policy sockets created with `autoConnect: false` use by default.
 * - restart required (515, sent after pairing): reconnect at once
 * - logged out, forbidden, replaced by another client, multi-device mismatch: stop
 * - closed by `disconnect()` or `logout()`: stop
 * - not paired yet (for example the QR codes ran out): stop, so a QR loop does not run forever
 * - anything else: back off 1 s, 2 s, 4 s ... up to 30 s, plus up to 250 ms of jitter
 *
 * @param context - why the connection closed, and how often it was tried
 * @returns how long to wait in milliseconds, or `false` to stop
 */
export const defaultReconnectPolicy = ({ statusCode, initiatedBy, attempt, isLoggedIn }: ReconnectContext) => {
	if (statusCode === DisconnectReason.restartRequired) {
		return 0
	}

	if (initiatedBy === 'local' || (statusCode !== undefined && FATAL_STATUS_CODES.has(statusCode))) {
		return false
	}

	if (!isLoggedIn) {
		return false
	}

	const backoff = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** Math.min(Math.max(attempt - 1, 0), 5))
	return backoff + Math.floor(Math.random() * 250)
}
