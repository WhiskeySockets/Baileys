import type { CacheStore, WAMessage } from '../Types'
import { WAMessageStubType } from '../Types'
import { getKeyAuthor } from './generics'
import { makeLockManager } from './lock-manager'
import type { ILogger } from './logger'
import { TtlCache } from './ttl-cache'

/**
 * Module-level lock used to atomically serialize the idempotency
 * read-modify-write across concurrent duplicate stanzas. Keyed by the
 * `(msgId, chat, sender)` key, so different messages don't contend with each
 * other and different sockets sharing this module don't accidentally
 * collide (the key carries the full (msgId, chat, sender) tuple — msgIds are
 * server-assigned + sender-qualified, so cross-socket overlap is
 * implausible in practice).
 *
 * Without this lock, two concurrent duplicates could each `get` the
 * cache, see no entry, both pass the guard, both `set(true)`, and both
 * fully process — the exact failure this lock prevents.
 */
const processedMessageLocks = makeLockManager()

/** result of {@link claimInboundMessage}, `key` is set only when this call marked the message */
export type InboundClaim = {
	/** true when an earlier stanza already claimed the message */
	duplicate: boolean
	/** cache key to release when the work on the message fails */
	key?: string
}

/** Only socket-owned caches may change key format. An app can prefill or share its own cache. */
const ownCaches = new WeakSet<CacheStore>()

/**
 * A cache for the messages one socket handled, which takes less memory for each than others do.
 *
 * @param stdTTL - how long a message is remembered, in seconds
 */
export const makeHandledMessageCache = (stdTTL: number): CacheStore => {
	const cache = new TtlCache<boolean>({ stdTTL })
	ownCaches.add(cache)
	return cache
}

const makeClaimKey = (cache: CacheStore, { id, remoteJid }: WAMessage['key'], sender: string) => {
	if (!ownCaches.has(cache)) return `${id}:${remoteJid}:${sender}`

	// JIDs have no line breaks. The ID can contain anything, so it comes last. A different
	// separator distinguishes an omitted copy of the chat from a sender that is empty.
	return sender === remoteJid ? [remoteJid, id].join('\r') : [remoteJid, sender, id].join('\n')
}

/** claim the (msgId, chat, sender) of a message, a CIPHERTEXT stub stays unclaimed so its resent copy goes through */
export const claimInboundMessage = async (
	message: WAMessage,
	processedMessageCache: CacheStore | undefined,
	meId: string | undefined,
	logger?: ILogger
): Promise<InboundClaim> => {
	if (!processedMessageCache || !message.key?.id) return { duplicate: false }

	const sender = getKeyAuthor(message.key, meId ?? 'me')
	const key = makeClaimKey(processedMessageCache, message.key, sender)

	// Atomic check-and-set under a per-(msgId, chat, sender) lock so two
	// concurrent duplicates can't both observe an empty cache between
	// their own `get` and `set`, both pass the guard, and both fully
	// process. The lock is held ONLY across the RMW — the body runs
	// outside it, so non-duplicate work still proceeds in parallel.
	return processedMessageLocks.withLock({ namespace: 'process-msg', id: key }, async (): Promise<InboundClaim> => {
		if (await processedMessageCache.get<boolean>(key)) {
			logger?.debug?.({ msgId: message.key.id, sender }, 'processMessage: skipping redelivered message (M8 guard)')
			return { duplicate: true }
		}

		// a decrypt-failure stub is not the message: the sender resends it under the
		// same id after our retry receipt, and that copy must still be processed.
		// Not marking it also means a failure later has no marker to roll back.
		if (message.messageStubType === WAMessageStubType.CIPHERTEXT) return { duplicate: false }

		await processedMessageCache.set(key, true)

		return { duplicate: false, key }
	})
}
