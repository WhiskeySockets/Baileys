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

export type * from './account'
export type * from './advanced'
export type * from './business'
export type * from './calls'
export type * from './communities'
export type * from './connection'
export type * from './chats'
export type * from './groups'
export type * from './messages'
export type * from './newsletters'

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
export type WASocket = WASocketConnection &
	WASocketMessages &
	WASocketChats &
	WASocketGroups &
	WASocketCommunities &
	WASocketNewsletters &
	WASocketAccount &
	WASocketBusiness &
	WASocketCalls &
	WASocketAdvanced
