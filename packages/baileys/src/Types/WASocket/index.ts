import type { WASocketAccount } from './account'
import type { WASocketAdvanced } from './advanced'
import type { WASocketBusiness } from './business'
import type { WASocketCalls } from './calls'
import type { WASocketChats } from './chats'
import type { WASocketCommunities } from './communities'
import type { WASocketConnection } from './connection'
import type { WASocketGroups } from './groups'
import type { WASocketMessages } from './messages'
import type { WASocketNewsletters } from './newsletters'

export * from './account'
export * from './advanced'
export * from './business'
export * from './calls'
export * from './communities'
export * from './connection'
export * from './chats'
export * from './groups'
export * from './messages'
export * from './newsletters'

/**
 * A connection to WhatsApp, made with `makeWASocket()`. Its methods are grouped by what they are for:
 *
 * - {@link WASocketConnection}: connecting, logging in, and events
 * - {@link WASocketMessages}: messages, receipts, media and history
 * - {@link WASocketChats}: chat settings, presence, and looking people up
 * - {@link WASocketGroups}, {@link WASocketCommunities} and {@link WASocketNewsletters} (channels)
 * - {@link WASocketAccount}: your profile, username and privacy
 * - {@link WASocketBusiness}: catalog, labels, quick replies and chat assignments
 * - {@link WASocketCalls}: call links and incoming calls
 * - {@link WASocketAdvanced}: the low-level parts
 *
 * Use the groups to say what your own code needs, for example
 * `function greet(sock: Pick<WASocket, 'sendMessage'>, jid: string)`.
 */
export interface WASocket
	extends
		WASocketConnection,
		WASocketMessages,
		WASocketChats,
		WASocketGroups,
		WASocketCommunities,
		WASocketNewsletters,
		WASocketAccount,
		WASocketBusiness,
		WASocketCalls,
		WASocketAdvanced {}
