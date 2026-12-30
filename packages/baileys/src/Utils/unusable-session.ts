import { type BinaryNode, isJidBroadcast, isJidGroup } from '../WABinary'
import { RetryReason } from './message-retry-manager'

/** Error codes of a device that can't read anything we send on the session we have */
const UNUSABLE_SESSION_CODES = new Set([
	RetryReason.SignalErrorNoSession,
	RetryReason.SignalErrorInvalidMessage,
	RetryReason.SignalErrorBadMac,
	RetryReason.SignalErrorInvalidSession
])

/** Whether the `<retry>` of a retry receipt says that the device can't use its session with us. */
export const isSessionUnusable = (chatJid: string, { attrs }: BinaryNode) => {
	if (isJidBroadcast(chatJid)) return false
	if (attrs.session === 'new') return true
	// in a group the code can be about the sender key instead
	return !isJidGroup(chatJid) && UNUSABLE_SESSION_CODES.has(Number(attrs.error))
}
