import { LRUCache } from 'lru-cache'
import type { proto } from 'protococktail'
import type { RecentMessageCacheOptions } from '../Types/Socket'
import { isJidGroup } from '../WABinary'
import type { ILogger } from './logger'

/**
 * Default number of sent messages kept in memory for retry receipts. Matches
 * whatsmeow's `recentMessagesSize` ring.
 */
export const DEFAULT_RECENT_MESSAGE_CACHE_SIZE = 256

const MESSAGE_KEY_SEPARATOR = '\u0000'

/** Timeout for session recreation - 1 hour */
const RECREATE_SESSION_TIMEOUT = 60 * 60 * 1000 // 1 hour in milliseconds
const PHONE_REQUEST_DELAY = 3000
export interface RecentMessageKey {
	to: string
	id: string
}

export interface RecentMessage {
	message: proto.IMessage
	timestamp: number
	/** the original send was flagged as a group status; unwrapped addons need it to resend the flag */
	groupStatus?: boolean
}

export interface SessionRecreateHistory {
	[jid: string]: number // timestamp
}

export interface RetryCounter {
	[messageId: string]: number
}

export type PendingPhoneRequest = Record<string, ReturnType<typeof setTimeout>>

export interface RetryStatistics {
	totalRetries: number
	successfulRetries: number
	failedRetries: number
	mediaRetries: number
	sessionRecreations: number
	phoneRequests: number
}

// Retry reason codes matching WhatsApp Web's Signal error codes.
export enum RetryReason {
	UnknownError = 0,
	SignalErrorNoSession = 1,
	SignalErrorInvalidKey = 2,
	SignalErrorInvalidKeyId = 3,
	/** MAC verification failed - most common cause of decryption failures */
	SignalErrorInvalidMessage = 4,
	SignalErrorInvalidSignature = 5,
	SignalErrorFutureMessage = 6,
	/** Explicit MAC failure - session is definitely out of sync */
	SignalErrorBadMac = 7,
	SignalErrorInvalidSession = 8,
	SignalErrorInvalidMsgKey = 9,
	BadBroadcastEphemeralSetting = 10,
	UnknownCompanionNoPrekey = 11,
	AdvFailure = 12,
	StatusRevokeDelay = 13
}

/** Error codes that indicate a MAC failure and require immediate session recreation */
const MAC_ERROR_CODES = new Set([RetryReason.SignalErrorInvalidMessage, RetryReason.SignalErrorBadMac])

type GroupSnapshot = {
	messages: LRUCache<string, RecentMessage>
	status: LRUCache<string, true>
}

type GroupHandoff = { active: MessageRetryManager } | { snapshot: GroupSnapshot }
const groupHandoffs = new WeakMap<object, GroupHandoff>()
const isGroupEntry = ([key]: [string, unknown]) =>
	isJidGroup(key.slice(0, key.lastIndexOf(MESSAGE_KEY_SEPARATOR))) === true

export class MessageRetryManager {
	private readonly groupScope?: object
	private recentMessagesMap: LRUCache<string, RecentMessage>
	private messageKeyIndex = new Map<string, string>()
	private sessionRecreateHistory = new LRUCache<string, number>({
		// M12: bound the cache. Without a max, a server that targets us with a
		// stream of unique-jid identity changes could grow this map without
		// bound. 10k entries × ~32 bytes per jid + timestamp = ~320 KB ceiling.
		max: 10_000,
		ttl: RECREATE_SESSION_TIMEOUT * 2,
		ttlAutopurge: true
	})
	private retryCounters = new LRUCache<string, number>({
		// M12: bound the cache (see sessionRecreateHistory above).
		max: 10_000,
		ttl: 15 * 60 * 1000,
		ttlAutopurge: true,
		updateAgeOnGet: true
	}) // 15 minutes TTL
	private baseKeys = new LRUCache<string, Uint8Array>({
		max: 1024,
		ttl: 15 * 60 * 1000,
		ttlAutopurge: true
	})
	/**
	 * Chat and message IDs of messages sent as group status addons. Kept separately so retries can still
	 * carry `is_group_status` after the cached payload is evicted.
	 */
	private groupStatusIds = new LRUCache<string, true>({
		max: 1024,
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
		this.recentMessagesMap = new LRUCache<string, RecentMessage>({
			max,
			...(ttl ? { ttl, ttlAutopurge: true } : {}),
			dispose: (_value: RecentMessage, key: string) => {
				const separatorIndex = key.lastIndexOf(MESSAGE_KEY_SEPARATOR)
				if (separatorIndex > -1) {
					const messageId = key.slice(separatorIndex + MESSAGE_KEY_SEPARATOR.length)
					this.messageKeyIndex.delete(messageId)
				}
			}
		})
		this.groupScope = recentMessageCache.groupReconnectScope
		if (this.groupScope) {
			const previous = groupHandoffs.get(this.groupScope)
			if (previous) {
				const messages = 'active' in previous ? previous.active.recentMessagesMap : previous.snapshot.messages
				const status = 'active' in previous ? previous.active.groupStatusIds : previous.snapshot.status
				this.recentMessagesMap.load(messages.dump().filter(isGroupEntry))
				this.groupStatusIds.load(status.dump().filter(isGroupEntry))
				for (const key of this.recentMessagesMap.keys()) {
					this.messageKeyIndex.set(key.slice(key.lastIndexOf(MESSAGE_KEY_SEPARATOR) + 1), key)
				}
			}

			groupHandoffs.set(this.groupScope, { active: this })
		}
	}

	private snapshotGroups(): GroupSnapshot {
		// Sends can finish while disconnected. Keep the same bounds without retaining the old socket.
		const messages = new LRUCache<string, RecentMessage>({
			max: this.recentMessagesMap.max,
			ttl: this.recentMessagesMap.ttl
		})
		const status = new LRUCache<string, true>({ max: this.groupStatusIds.max, ttl: this.groupStatusIds.ttl })
		messages.load(this.recentMessagesMap.dump().filter(isGroupEntry))
		status.load(this.groupStatusIds.dump().filter(isGroupEntry))
		return { messages, status }
	}

	/**
	 * Add a recent message to the cache for retry handling
	 */
	addRecentMessage(to: string, id: string, message: proto.IMessage, options?: { groupStatus?: boolean }): void {
		const key: RecentMessageKey = { to, id }
		const keyStr = this.keyToString(key)

		// The sender-key memory write can finish after the sending socket has ended.
		const handoff = this.groupScope && isJidGroup(to) && groupHandoffs.get(this.groupScope)
		if (handoff && 'active' in handoff && handoff.active !== this) {
			handoff.active.addRecentMessage(to, id, message, options)
			return
		}

		const entry = { message, timestamp: Date.now(), ...(options?.groupStatus ? { groupStatus: true } : {}) }
		if (handoff && 'snapshot' in handoff) {
			handoff.snapshot.messages.set(keyStr, entry)
			if (options?.groupStatus) handoff.snapshot.status.set(keyStr, true)
			return
		}

		this.recentMessagesMap.set(keyStr, entry)
		this.messageKeyIndex.set(id, keyStr)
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
		// A revoke started on the previous socket may finish after its replacement took the snapshot.
		const handoff = this.groupScope && groupHandoffs.get(this.groupScope)
		if (handoff && 'snapshot' in handoff) {
			handoff.snapshot.messages.delete(keyStr)
		} else if (handoff && 'active' in handoff && handoff.active !== this) {
			handoff.active.deleteRecentMessage(to, id)
		}

		this.recentMessagesMap.delete(keyStr)
		if (this.messageKeyIndex.get(id) === keyStr) this.messageKeyIndex.delete(id)
	}

	/**
	 * Get a recent message from the cache
	 */
	getRecentMessage(to: string, id: string): RecentMessage | undefined {
		const key: RecentMessageKey = { to, id }
		const keyStr = this.keyToString(key)
		return this.recentMessagesMap.get(keyStr)
	}

	/** True when the message was sent as a group status, even after its cache entry was removed */
	isGroupStatusMessage(to: string, id: string): boolean {
		return this.groupStatusIds.has(this.keyToString({ to, id }))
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
	incrementRetryCount(messageId: string): number {
		this.retryCounters.set(messageId, (this.retryCounters.get(messageId) || 0) + 1)
		this.statistics.totalRetries++
		return this.retryCounters.get(messageId)!
	}

	/**
	 * Get retry count for a message
	 */
	getRetryCount(messageId: string): number {
		return this.retryCounters.get(messageId) || 0
	}

	/** Restore a persisted retry count, without lowering the in-memory one */
	restoreRetryCount(messageId: string, retryCount: number): void {
		if (retryCount > this.getRetryCount(messageId)) {
			this.retryCounters.set(messageId, retryCount)
		}
	}

	/**
	 * Check if message has exceeded maximum retry attempts
	 */
	hasExceededMaxRetries(messageId: string): boolean {
		return this.getRetryCount(messageId) >= this.maxMsgRetryCount
	}

	/**
	 * Atomic check-and-increment: returns `{ proceed: true, count }` if the
	 * retry attempt is allowed (and the counter was incremented), or
	 * `{ proceed: false, count }` if the message is already at or past the
	 * retry limit. JavaScript's single-threaded execution model means the
	 * read+increment happens within one sync block — no external await can
	 * interleave. Prefer this over calling `hasExceededMaxRetries` followed
	 * by `incrementRetryCount` separately (M12 fold).
	 */
	tryIncrement(messageId: string): { proceed: boolean; count: number } {
		const current = this.getRetryCount(messageId)
		if (current >= this.maxMsgRetryCount) {
			return { proceed: false, count: current }
		}

		const next = current + 1
		this.retryCounters.set(messageId, next)
		this.statistics.totalRetries++
		return { proceed: true, count: next }
	}

	/**
	 * Mark retry as successful
	 */
	markRetrySuccess(messageId: string, destination?: string): void {
		this.statistics.successfulRetries++
		// Clean up retry counter for successful message
		this.retryCounters.delete(messageId)
		this.cancelPendingPhoneRequest(messageId)
		// Other devices in a group can request the same message independently.
		if (destination === undefined) this.removeRecentMessage(messageId)
		else if (!isJidGroup(destination)) this.deleteRecentMessage(destination, messageId)
	}

	/**
	 * Mark retry as failed. The counter stays until it expires, so that another delivery
	 * of the same message does not start over.
	 */
	markRetryFailed(messageId: string): void {
		this.statistics.failedRetries++
		this.cancelPendingPhoneRequest(messageId)
		this.removeRecentMessage(messageId)
	}

	/**
	 * Schedule a phone request with delay
	 */
	schedulePhoneRequest(messageId: string, callback: () => void, delay: number = PHONE_REQUEST_DELAY): void {
		// Cancel any existing request for this message
		this.cancelPendingPhoneRequest(messageId)

		this.pendingPhoneRequests[messageId] = setTimeout(() => {
			delete this.pendingPhoneRequests[messageId]
			this.statistics.phoneRequests++
			callback()
		}, delay)

		this.logger.debug(`Scheduled phone request for message ${messageId} with ${delay}ms delay`)
	}

	/**
	 * Cancel pending phone request
	 */
	cancelPendingPhoneRequest(messageId: string): void {
		const timeout = this.pendingPhoneRequests[messageId]
		if (timeout) {
			clearTimeout(timeout)
			delete this.pendingPhoneRequests[messageId]
			this.logger.debug(`Cancelled pending phone request for message ${messageId}`)
		}
	}

	clear(): void {
		const handoff = this.groupScope && groupHandoffs.get(this.groupScope)
		if (this.groupScope && handoff && 'active' in handoff && handoff.active === this) {
			groupHandoffs.set(this.groupScope, { snapshot: this.snapshotGroups() })
		}

		this.recentMessagesMap.clear()
		this.messageKeyIndex.clear()
		this.sessionRecreateHistory.clear()
		this.retryCounters.clear()
		this.baseKeys.clear()
		this.groupStatusIds.clear()
		for (const messageId of Object.keys(this.pendingPhoneRequests)) {
			this.cancelPendingPhoneRequest(messageId)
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

	saveBaseKey(addr: string, msgId: string, baseKey: Uint8Array): void {
		this.baseKeys.set(`${addr}:${msgId}`, baseKey)
	}

	hasSameBaseKey(addr: string, msgId: string, baseKey: Uint8Array): boolean {
		const stored = this.baseKeys.get(`${addr}:${msgId}`)
		if (stored?.length !== baseKey.length) {
			return false
		}

		for (let i = 0; i < stored.length; i++) {
			if (stored[i] !== baseKey[i]) return false
		}

		return true
	}

	deleteBaseKey(addr: string, msgId: string): void {
		this.baseKeys.delete(`${addr}:${msgId}`)
	}

	private keyToString(key: RecentMessageKey): string {
		return `${key.to}${MESSAGE_KEY_SEPARATOR}${key.id}`
	}

	private removeRecentMessage(messageId: string): void {
		const keyStr = this.messageKeyIndex.get(messageId)
		if (!keyStr) {
			return
		}

		this.recentMessagesMap.delete(keyStr)
		this.messageKeyIndex.delete(messageId)
	}
}
