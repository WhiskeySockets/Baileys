import type { LRUCache } from 'lru-cache'
import type { proto } from 'protococktail'
import type { MessageSendOverrides } from '../Types/Message'
import type { RecentMessageCacheOptions } from '../Types/Socket'
import { isJidGroup } from '../WABinary'
import { makeBoundedLRU, OnDemandLRU } from './bounded-lru'
import type { ILogger } from './logger'
import { stringifyMessageIdentity } from './message-identity'

/**
 * Default number of sent messages kept in memory for retry receipts. Matches
 * whatsmeow's `recentMessagesSize` ring.
 */
export const DEFAULT_RECENT_MESSAGE_CACHE_SIZE = 256

const MESSAGE_KEY_SEPARATOR = '\u0000'

/** Timeout for session recreation - 1 hour */
const RECREATE_SESSION_TIMEOUT = 60 * 60 * 1000 // 1 hour in milliseconds
const PHONE_REQUEST_DELAY = 3000
/** Which sent message it is. */
export interface RecentMessageKey {
	/** The chat. */
	to: string
	/** The message's ID. */
	id: string
}

/** A sent message, kept so it can be sent again. */
export interface RecentMessage {
	/** Its content. */
	message: proto.IMessage
	/** When it was stored, in milliseconds. */
	timestamp: number
	/** The original send was flagged as a group status; unwrapped addons need it to resend the flag. */
	groupStatus?: boolean
	/** The per-send hook and stanza overrides to use when another device requests the message. */
	sendOverrides?: MessageSendOverrides
}

/** When each device's session was last made anew, in milliseconds, by JID. */
export interface SessionRecreateHistory {
	[jid: string]: number // timestamp
}

/**
 * Which message a retry count or phone request is about. IDs are chosen by the sender, so the same ID
 * from another author or in another chat is a different message and needs its own count.
 */
export interface RetryMessageKey {
	/** The chat. */
	remoteJid?: string | null
	/** The message's ID. */
	id: string
	/** Whether you sent it. */
	fromMe?: boolean | null
	/** The sender in a group or broadcast. */
	participant?: string | null
}

/** A message named by its full identity, or by ID alone as older callers did. A bare ID is its own bucket. */
export type RetryMessageRef = string | RetryMessageKey

/** How often each message was tried again, by message identity. */
export interface RetryCounter {
	[messageKey: string]: number
}

/** The timers of requests to your phone, by message identity. */
export type PendingPhoneRequest = Record<string, ReturnType<typeof setTimeout>>

/** How many retries there were. */
export interface RetryStatistics {
	/** All of them. */
	totalRetries: number
	/** The ones that worked. */
	successfulRetries: number
	/** The ones that failed. */
	failedRetries: number
	/** The ones for files. */
	mediaRetries: number
	/** How often a session was made anew. */
	sessionRecreations: number
	/** How often your phone was asked for a message. */
	phoneRequests: number
}

// Retry reason codes matching WhatsApp Web's Signal error codes.
/** Why a device asks for a message again. The codes are WhatsApp Web's. */
export enum RetryReason {
	/** Anything else. */
	UnknownError = 0,
	/** There is no session with the sender. */
	SignalErrorNoSession = 1,
	/** A key is invalid. */
	SignalErrorInvalidKey = 2,
	/** A pre-key wasn't found. */
	SignalErrorInvalidKeyId = 3,
	/** MAC verification failed - most common cause of decryption failures. */
	SignalErrorInvalidMessage = 4,
	/** A signature is wrong. */
	SignalErrorInvalidSignature = 5,
	/** The message is too far ahead of the session. */
	SignalErrorFutureMessage = 6,
	/** Explicit MAC failure - session is definitely out of sync. */
	SignalErrorBadMac = 7,
	/** The session is invalid. */
	SignalErrorInvalidSession = 8,
	/** The message's key is invalid. */
	SignalErrorInvalidMsgKey = 9,
	/** The disappearing timer of a broadcast is wrong. */
	BadBroadcastEphemeralSetting = 10,
	/** The message is from an unknown linked device and has no pre-key. */
	UnknownCompanionNoPrekey = 11,
	/** The linked device's identity couldn't be checked. */
	AdvFailure = 12,
	/** WhatsApp Web's code for a delayed status deletion. */
	StatusRevokeDelay = 13
}

/** Error codes that indicate a MAC failure and require immediate session recreation */
const MAC_ERROR_CODES = new Set([RetryReason.SignalErrorInvalidMessage, RetryReason.SignalErrorBadMac])

type GroupScopeCache = {
	messages: LRUCache<string, RecentMessage>
	status: LRUCache<string, true>
	revoked: LRUCache<string, true>
}

const groupScopeCaches = new WeakMap<object, GroupScopeCache>()

const createRecentMessagesCache = (
	max: number,
	ttl: number | undefined,
	keyIndex?: Map<string, Set<string>>
): LRUCache<string, RecentMessage> =>
	makeBoundedLRU<string, RecentMessage>(max, {
		...(ttl ? { ttl, ttlAutopurge: true } : {}),
		dispose: (_value: RecentMessage, key: string) => {
			const separatorIndex = key.lastIndexOf(MESSAGE_KEY_SEPARATOR)
			if (separatorIndex > -1) {
				const messageId = key.slice(separatorIndex + MESSAGE_KEY_SEPARATOR.length)
				const keys = keyIndex?.get(messageId)
				keys?.delete(key)
				if (keys && !keys.size) keyIndex?.delete(messageId)
			}
		}
	})

const getGroupScopeCache = (scope: object, max: number, ttl: number | undefined): GroupScopeCache => {
	const existing = groupScopeCaches.get(scope)
	if (existing) {
		if (existing.messages.maxSize !== max || existing.messages.ttl !== (ttl ?? 0)) {
			const resized = createRecentMessagesCache(max, ttl)
			const now = Date.now()
			// carried entries keep their age, but follow the new time limit instead of the one they were stored with
			resized.load(
				existing.messages
					.dump()
					.filter(([, { value }]) => !ttl || now - value.timestamp < ttl)
					// load() schedules the purge for the full ttl from now, so pass the time that is left
					.map(([key, { value }]) => [key, ttl ? { value, ttl: ttl - (now - value.timestamp), start: now } : { value }])
			)
			existing.messages.clear()
			existing.messages = resized
		}

		return existing
	}

	const created: GroupScopeCache = {
		messages: createRecentMessagesCache(max, ttl),
		status: makeBoundedLRU<string, true>(1024, {
			ttl: 15 * 60 * 1000,
			ttlAutopurge: true
		}),
		// no time limit: a send from the previous socket can stay pending longer than any fixed one
		revoked: makeBoundedLRU<string, true>(10_000)
	}
	groupScopeCaches.set(scope, created)
	return created
}

/**
 * Keeps the messages you sent for a while, so they can be sent again when a device asks. The socket makes one when
 * `enableRecentMessageCache` is on.
 */
export class MessageRetryManager {
	private readonly groupCache?: GroupScopeCache
	private cleared = false
	private recentMessagesMap: LRUCache<string, RecentMessage>
	private messageKeyIndex = new Map<string, Set<string>>()
	private sessionRecreateHistory = new OnDemandLRU<string, number>(10_000, {
		// Bound the cache. Without a limit, a server that targets us with a
		// stream of unique-jid identity changes could grow this map without
		// bound. A full cache takes a few MB, an empty one next to nothing.
		ttl: RECREATE_SESSION_TIMEOUT * 2,
		ttlAutopurge: true
	})
	private retryCounters = new OnDemandLRU<string, number>(10_000, {
		// Bound the cache (see sessionRecreateHistory above).
		ttl: 15 * 60 * 1000,
		ttlAutopurge: true,
		updateAgeOnGet: true
	}) // 15 minutes TTL
	private baseKeys = new OnDemandLRU<string, Uint8Array>(1024, {
		ttl: 15 * 60 * 1000,
		ttlAutopurge: true
	})
	/**
	 * Chat and message IDs of messages sent as group status addons. Kept separately so retries can still
	 * carry `is_group_status` after the cached payload is evicted.
	 */
	private groupStatusIds = new OnDemandLRU<string, true>(1024, {
		ttl: 15 * 60 * 1000,
		ttlAutopurge: true
	})
	private pendingPhoneRequests: PendingPhoneRequest = {}
	private readonly maxMsgRetryCount: number = 5
	private statistics: RetryStatistics = {
		totalRetries: 0,
		successfulRetries: 0,
		failedRetries: 0,
		mediaRetries: 0,
		sessionRecreations: 0,
		phoneRequests: 0
	}

	constructor(
		private logger: ILogger,
		maxMsgRetryCount: number,
		recentMessageCache: RecentMessageCacheOptions = {}
	) {
		this.maxMsgRetryCount = maxMsgRetryCount

		let max = DEFAULT_RECENT_MESSAGE_CACHE_SIZE
		const { maxMessages, ttlMs } = recentMessageCache
		if (maxMessages !== undefined) {
			if (Number.isFinite(maxMessages) && maxMessages >= 1) {
				max = Math.floor(maxMessages)
			} else {
				logger.warn({ maxMessages }, 'invalid recentMessageCache.maxMessages, using the default')
			}
		}

		const ttl = ttlMs !== undefined && Number.isFinite(ttlMs) && ttlMs > 0 ? Math.ceil(ttlMs) : undefined
		this.recentMessagesMap = createRecentMessagesCache(max, ttl, this.messageKeyIndex)
		const rawScope = recentMessageCache.groupReconnectScope
		if (rawScope !== undefined) {
			if (typeof rawScope === 'object' && rawScope !== null) {
				this.groupCache = getGroupScopeCache(rawScope, max, ttl)
			} else {
				logger.warn('invalid recentMessageCache.groupReconnectScope, ignoring')
			}
		}
	}

	/**
	 * Add a recent message to the cache for retry handling
	 */
	addRecentMessage(
		to: string,
		id: string,
		message: proto.IMessage,
		options?: Pick<RecentMessage, 'groupStatus' | 'sendOverrides'>
	): void {
		const keyStr = this.keyToString({ to, id })
		const entry: RecentMessage = {
			message,
			timestamp: Date.now(),
			...(options?.groupStatus ? { groupStatus: true } : {}),
			...(options?.sendOverrides && { sendOverrides: options.sendOverrides })
		}

		if (this.groupCache && isJidGroup(to)) {
			// A revoke on a replacement socket can finish before a delayed send from the previous socket commits.
			if (this.groupCache.revoked.has(keyStr)) {
				return
			}

			this.groupCache.messages.set(keyStr, entry)
			if (options?.groupStatus) {
				this.groupCache.status.set(keyStr, true)
			}

			this.logger.debug(`Added message to retry cache: ${to}/${id}`)
			return
		}

		this.recentMessagesMap.set(keyStr, entry)
		const keys = this.messageKeyIndex.get(id) ?? new Set<string>()
		keys.add(keyStr)
		this.messageKeyIndex.set(id, keys)
		if (options?.groupStatus) {
			this.groupStatusIds.set(keyStr, true)
		}

		this.logger.debug(`Added message to retry cache: ${to}/${id}`)
	}

	/**
	 * Drop a message from the cache, e.g. once it is revoked, so a later retry
	 * receipt cannot resend its content
	 */
	deleteRecentMessage(to: string, id: string): void {
		const keyStr = this.keyToString({ to, id })
		if (this.groupCache && isJidGroup(to)) {
			this.groupCache.revoked.set(keyStr, true)
			this.groupCache.messages.delete(keyStr)
			this.groupCache.status.delete(keyStr)
			return
		}

		this.recentMessagesMap.delete(keyStr)
		const keys = this.messageKeyIndex.get(id)
		keys?.delete(keyStr)
		if (keys && !keys.size) this.messageKeyIndex.delete(id)
	}

	/**
	 * Get a recent message from the cache
	 */
	getRecentMessage(to: string, id: string): RecentMessage | undefined {
		const keyStr = this.keyToString({ to, id })
		if (this.groupCache && isJidGroup(to)) {
			return this.cleared ? undefined : this.groupCache.messages.get(keyStr)
		}

		return this.recentMessagesMap.get(keyStr)
	}

	/** True when the message was sent as a group status, even after its cache entry was removed. */
	isGroupStatusMessage(to: string, id: string): boolean {
		const keyStr = this.keyToString({ to, id })
		if (this.groupCache && isJidGroup(to)) {
			return this.cleared ? false : this.groupCache.status.has(keyStr)
		}

		return this.groupStatusIds.has(keyStr)
	}

	/**
	 * Check if a session should be recreated based on retry count, history, and error code.
	 * MAC errors (codes 4 and 7) trigger immediate session recreation regardless of timeout.
	 */
	shouldRecreateSession(
		jid: string,
		hasSession: boolean,
		errorCode?: RetryReason
	): { reason: string; recreate: boolean } {
		// If we don't have a session, always recreate
		if (!hasSession) {
			this.sessionRecreateHistory.set(jid, Date.now())
			this.statistics.sessionRecreations++
			return {
				reason: "we don't have a Signal session with them",
				recreate: true
			}
		}

		// IMMEDIATE recreation for MAC errors - session is definitely out of sync
		if (errorCode !== undefined && MAC_ERROR_CODES.has(errorCode)) {
			this.sessionRecreateHistory.set(jid, Date.now())
			this.statistics.sessionRecreations++
			this.logger.warn(
				{ jid, errorCode: RetryReason[errorCode] },
				'MAC error detected, forcing immediate session recreation'
			)
			return {
				reason: `MAC error (code ${errorCode}: ${RetryReason[errorCode]}), immediate session recreation`,
				recreate: true
			}
		}

		const now = Date.now()
		const prevTime = this.sessionRecreateHistory.get(jid)

		// If no previous recreation or it's been more than an hour
		if (!prevTime || now - prevTime > RECREATE_SESSION_TIMEOUT) {
			this.sessionRecreateHistory.set(jid, now)
			this.statistics.sessionRecreations++
			return {
				reason: 'retry count > 1 and over an hour since last recreation',
				recreate: true
			}
		}

		return { reason: '', recreate: false }
	}

	/**
	 * Parse error code from retry receipt's retry node.
	 * Returns undefined if no error code is present.
	 */
	parseRetryErrorCode(errorAttr: string | undefined): RetryReason | undefined {
		if (errorAttr === undefined || errorAttr === '') {
			return undefined
		}

		const code = parseInt(errorAttr, 10)
		if (Number.isNaN(code)) {
			return undefined
		}

		// Validate it's a known RetryReason
		if (code >= RetryReason.UnknownError && code <= RetryReason.StatusRevokeDelay) {
			return code
		}

		return RetryReason.UnknownError
	}

	/**
	 * Check if an error code indicates a MAC failure
	 */
	isMacError(errorCode: RetryReason | undefined): boolean {
		return errorCode !== undefined && MAC_ERROR_CODES.has(errorCode)
	}

	/**
	 * Increment retry counter for a message
	 */
	incrementRetryCount(message: RetryMessageRef): number {
		const key = this.retryKey(message)
		const next = (this.retryCounters.get(key) || 0) + 1
		this.retryCounters.set(key, next)
		this.statistics.totalRetries++
		return next
	}

	/**
	 * Get retry count for a message
	 */
	getRetryCount(message: RetryMessageRef): number {
		return this.retryCounters.get(this.retryKey(message)) || 0
	}

	/** Restore a persisted retry count, without lowering the in-memory one. */
	restoreRetryCount(message: RetryMessageRef, retryCount: number): void {
		if (retryCount > this.getRetryCount(message)) {
			this.retryCounters.set(this.retryKey(message), retryCount)
		}
	}

	/**
	 * Check if message has exceeded maximum retry attempts
	 */
	hasExceededMaxRetries(message: RetryMessageRef): boolean {
		return this.getRetryCount(message) >= this.maxMsgRetryCount
	}

	/**
	 * Atomic check-and-increment: returns `{ proceed: true, count }` if the
	 * retry attempt is allowed (and the counter was incremented), or
	 * `{ proceed: false, count }` if the message is already at or past the
	 * retry limit. JavaScript's single-threaded execution model means the
	 * read+increment happens within one sync block — no external await can
	 * interleave. Prefer this over calling `hasExceededMaxRetries` followed
	 * by `incrementRetryCount` separately.
	 */
	tryIncrement(message: RetryMessageRef): { proceed: boolean; count: number } {
		const current = this.getRetryCount(message)
		if (current >= this.maxMsgRetryCount) {
			return { proceed: false, count: current }
		}

		const next = current + 1
		this.retryCounters.set(this.retryKey(message), next)
		this.statistics.totalRetries++
		return { proceed: true, count: next }
	}

	/**
	 * Mark retry as successful. `keep` leaves the message in the cache for the other devices of a direct chat.
	 */
	markRetrySuccess(message: RetryMessageRef, destination?: string, keep = false): void {
		this.statistics.successfulRetries++
		// Clean up retry counter for successful message
		this.retryCounters.delete(this.retryKey(message))
		this.cancelPendingPhoneRequest(message)
		const messageId = typeof message === 'string' ? message : message.id
		// Other devices in a group can request the same message independently.
		if (destination === undefined) {
			if (typeof message !== 'string' && message.remoteJid) this.deleteRecentMessage(message.remoteJid, messageId)
			else this.removeRecentMessage(messageId)
		} else if (!keep && !isJidGroup(destination)) this.deleteRecentMessage(destination, messageId)
	}

	/**
	 * Mark retry as failed. The counter stays until it expires, so that another delivery
	 * of the same message does not start over. A pending phone request stays too: the phone
	 * can still have a message its sender no longer resends.
	 */
	markRetryFailed(message: RetryMessageRef): void {
		this.statistics.failedRetries++
		// An incoming message that could not be read is not a sent message in the cache:
		// the same ID there belongs to a message you sent, in this chat or another one.
		if (typeof message !== 'string' && message.fromMe === false) return
		if (typeof message !== 'string' && message.remoteJid) {
			this.deleteRecentMessage(message.remoteJid, message.id)
		} else {
			this.removeRecentMessage(typeof message === 'string' ? message : message.id)
		}
	}

	/**
	 * Schedule a phone request with delay
	 */
	schedulePhoneRequest(message: RetryMessageRef, callback: () => void, delay: number = PHONE_REQUEST_DELAY): void {
		// Cancel any existing request for this message
		this.cancelPendingPhoneRequest(message)

		const key = this.retryKey(message)
		this.pendingPhoneRequests[key] = setTimeout(() => {
			delete this.pendingPhoneRequests[key]
			this.statistics.phoneRequests++
			callback()
		}, delay)

		this.logger.debug(
			`Scheduled phone request for message ${typeof message === 'string' ? message : message.id} with ${delay}ms delay`
		)
	}

	/**
	 * Cancel pending phone request
	 */
	cancelPendingPhoneRequest(message: RetryMessageRef): void {
		this.cancelPendingPhoneRequestByKey(this.retryKey(message))
	}

	private cancelPendingPhoneRequestByKey(key: string): void {
		const timeout = this.pendingPhoneRequests[key]
		if (timeout) {
			clearTimeout(timeout)
			delete this.pendingPhoneRequests[key]
			this.logger.debug(`Cancelled pending phone request for message ${key}`)
		}
	}

	private retryKey(message: RetryMessageRef): string {
		return stringifyMessageIdentity(typeof message === 'string' ? { id: message } : message)
	}

	/**
	 * Forgets this socket's messages and counters, and cancels waiting requests to the phone. Group messages shared
	 * through `groupReconnectScope` stay for the next socket. This is the end of this manager: it no longer reads
	 * the shared group cache back, so a socket that ended cannot resend from it, while a late send still adds to it
	 * for the replacement socket. A new socket makes a new manager.
	 */
	clear(): void {
		this.cleared = true
		this.recentMessagesMap.clear()
		this.messageKeyIndex.clear()
		this.sessionRecreateHistory.clear()
		this.retryCounters.clear()
		this.baseKeys.clear()
		this.groupStatusIds.clear()
		for (const key of Object.keys(this.pendingPhoneRequests)) {
			this.cancelPendingPhoneRequestByKey(key)
		}

		this.statistics = {
			totalRetries: 0,
			successfulRetries: 0,
			failedRetries: 0,
			mediaRetries: 0,
			sessionRecreations: 0,
			phoneRequests: 0
		}
	}

	/**
	 * Remembers the key of a device's session when it asks for a message again.
	 *
	 * @param addr - the device's Signal address
	 * @param msgId - the message's ID
	 * @param baseKey - the session's base key
	 */
	saveBaseKey(addr: string, msgId: string, baseKey: Uint8Array): void {
		this.baseKeys.set(JSON.stringify([addr, msgId]), baseKey)
	}

	/**
	 * Tells whether a device still has the session it had when it last asked for the message.
	 *
	 * @param addr - the device's Signal address
	 * @param msgId - the message's ID
	 * @param baseKey - the session's base key
	 * @returns whether it is the same
	 */
	hasSameBaseKey(addr: string, msgId: string, baseKey: Uint8Array): boolean {
		const stored = this.baseKeys.get(JSON.stringify([addr, msgId]))
		if (stored?.length !== baseKey.length) {
			return false
		}

		for (let i = 0; i < stored.length; i++) {
			if (stored[i] !== baseKey[i]) return false
		}

		return true
	}

	/**
	 * Forgets the key saved with `saveBaseKey()`.
	 *
	 * @param addr - the device's Signal address
	 * @param msgId - the message's ID
	 */
	deleteBaseKey(addr: string, msgId: string): void {
		this.baseKeys.delete(JSON.stringify([addr, msgId]))
	}

	private keyToString(key: RecentMessageKey): string {
		return `${key.to}${MESSAGE_KEY_SEPARATOR}${key.id}`
	}

	/**
	 * Shared group messages are left alone: a bare ID does not say which chat or direction it belongs to.
	 * When the same ID was sent to more than one chat, a bare ID does not say which one either, so none is removed.
	 */
	private removeRecentMessage(messageId: string): void {
		const keys = this.messageKeyIndex.get(messageId)
		if (keys?.size === 1) {
			const [keyStr] = keys
			this.recentMessagesMap.delete(keyStr!)
			this.messageKeyIndex.delete(messageId)
		}
	}
}
