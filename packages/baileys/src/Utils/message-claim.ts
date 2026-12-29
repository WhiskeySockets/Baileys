import type { AuthenticationCreds, CacheStore, WAMessage } from '../Types'
import { WAMessageStubType } from '../Types'
import { isJidGroup, jidNormalizedUser } from '../WABinary'
import { makeBoundedLRU } from './bounded-lru'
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

/**
 * the (msgId, chat, sender) of a message, the same before and after `cleanMessage`.
 * The chat is part of it because a sender can reuse one message id in more than one.
 */
const claimKey = ({ key }: WAMessage, meId: string | undefined) => {
	const sender = jidNormalizedUser(getKeyAuthor(key, meId ?? 'me'))
	// `cleanMessage` gives a hosted device the address of its user
	const user = sender.replace('@hosted.lid', '@lid').replace('@hosted', '@s.whatsapp.net')
	return `${key.id}:${key.remoteJid}:${user}`
}

/**
 * Only messages whose receipt was lost with the connection come again. With more of them, the app gets some twice.
 * Statuses are counted apart, as some accounts get many
 */
const MAX_GIVEN = 200

/**
 * The claim keys of the last group messages and statuses that the app got, by login.
 * The next socket needs them, as the server repeats a message whose receipt was lost with the connection.
 */
const givenMessages = new TtlCache<Set<string>>({ stdTTL: 60 * 60, updateAgeOnGet: true })

const givenId = ({ key }: WAMessage, { signedIdentityKey, me }: AuthenticationCreds) =>
	`${Buffer.from(signedIdentityKey.public).toString('base64')}:${me?.id}:${isJidGroup(key.remoteJid!) ? 'group' : 'status'}`

type Delivery = {
	givenId: string
	key: string
	/** where the key was claimed */
	claims?: CacheStore
	/** the handlers of the app were called with it, and are not done */
	isHandling?: boolean
	/** they are done */
	isHeard?: boolean
	isDone?: boolean
}

/**
 * The claimed messages that the app doesn't have yet, by login and key. The oldest leave when there are too many, and
 * count as given then
 */
const undelivered = makeBoundedLRU<string, Delivery>(1024)
const undeliveredId = ({ givenId, key }: Pick<Delivery, 'givenId' | 'key'>) => `${givenId}:${key}`

/** Group messages on their way to the app. It has one when its handlers are done and the work on it succeeded */
const onTheirWay = new WeakMap<WAMessage, Delivery>()

/** Call it when a message goes to the app, then {@link noteDelivery} when the work on it is done */
export const startDelivery = (
	message: WAMessage,
	creds: AuthenticationCreds,
	claim?: { key: string; cache: CacheStore }
) => {
	if (!message.key.participant) return
	const key = claim?.key ?? claimKey(message, creds.me?.id)
	const delivery = { givenId: givenId(message, creds), key, claims: claim?.cache }
	onTheirWay.set(message, delivery)
	if (claim) undelivered.set(undeliveredId(delivery), delivery)
}

/** The app gets a decrypted comment in place of its envelope, so both count as one delivery */
export const shareDelivery = (envelope: WAMessage, comment: WAMessage) => {
	const delivery = onTheirWay.get(envelope)
	if (delivery) onTheirWay.set(comment, delivery)
}

/** Does nothing for a message without {@link startDelivery} */
export const noteDelivery = (message: WAMessage, step: 'isHeard' | 'isDone') => {
	const delivery = onTheirWay.get(message)
	if (!delivery) return
	delivery[step] = true
	if (!delivery.isHeard || !delivery.isDone) return

	undelivered.delete(undeliveredId(delivery))
	const given = givenMessages.get(delivery.givenId) ?? new Set<string>()
	given.add(delivery.key)
	if (given.size > MAX_GIVEN) given.delete(given.values().next().value!)
	givenMessages.set(delivery.givenId, given)
}

/** Lets a message go that the app didn't get, so it can come again */
const undoDelivery = async (message: WAMessage) => {
	const delivery = onTheirWay.get(message)
	if (!delivery) return
	onTheirWay.delete(message)
	await delivery.claims?.del(delivery.key)
	const id = undeliveredId(delivery)
	if (undelivered.get(id) === delivery) undelivered.delete(id)
}

/**
 * Call it with what the handlers of the app returned for these messages, a rejected promise for one that threw.
 * The app has the messages once all are done. If one fails, or none was called, they can come again
 */
export const settleDelivery = async (messages: WAMessage[], results: unknown[]) => {
	const deliveries = messages.flatMap(message => onTheirWay.get(message) ?? [])
	for (const delivery of deliveries) delivery.isHandling = true
	const isHeard =
		!!results.length &&
		(await Promise.all(results).then(
			() => true,
			() => false
		))
	if (!isHeard) return void (await Promise.all(messages.map(undoDelivery)))
	for (const delivery of deliveries) delivery.isHandling = false
	for (const message of messages) noteDelivery(message, 'isHeard')
}

/** whether the app got the message from an earlier stanza, also from an older socket */
export const isInboundMessageClaimed = async (
	message: WAMessage,
	processedMessageCache: CacheStore,
	creds: AuthenticationCreds
) => {
	const key = claimKey(message, creds.me?.id)
	const id = givenId(message, creds)
	if (givenMessages.get(id)?.has(key)) return true
	// a handler of the app can still fail, and then the message has to come again
	if (undelivered.has(undeliveredId({ givenId: id, key }))) return false
	return !!(await processedMessageCache.get<boolean>(key))
}

/**
 * claim the (msgId, chat, sender) of a message, a CIPHERTEXT stub stays unclaimed so its resent copy goes through.
 * With `creds`, a message counts as claimed by what the app has of it, see {@link settleDelivery}
 */
export const claimInboundMessage = async (
	message: WAMessage,
	processedMessageCache: CacheStore | undefined,
	meId: string | undefined,
	logger?: ILogger,
	creds?: AuthenticationCreds
): Promise<InboundClaim> => {
	if (!processedMessageCache || !message.key?.id) return { duplicate: false }

	const key = claimKey(message, meId)
	const login = creds && givenId(message, creds)
	const isUnreadable = message.messageStubType === WAMessageStubType.CIPHERTEXT

	// Atomic check-and-set under a per-(msgId, chat, sender) lock so two
	// concurrent duplicates can't both observe an empty cache between
	// their own `get` and `set`, both pass the guard, and both fully
	// process. The lock is held ONLY across the RMW — the body runs
	// outside it, so non-duplicate work still proceeds in parallel.
	return processedMessageLocks.withLock({ namespace: 'process-msg', id: key }, async (): Promise<InboundClaim> => {
		const isClaimed = (!!message.message || !creds) && !!(await processedMessageCache.get<boolean>(key))
		const delivery = login && undelivered.get(undeliveredId({ givenId: login, key }))
		// While a handler works it can still fail, so the app gets a readable copy as well: twice is better than lost.
		// Before that, the copy would only be merged into the same event. An unreadable one could replace the message.
		const isRepeat = isUnreadable ? isClaimed || !!delivery : isClaimed && !(delivery && delivery.isHandling)
		if (isRepeat || (login && givenMessages.get(login)?.has(key))) {
			logger?.debug?.({ key: message.key }, 'processMessage: skipping redelivered message (M8 guard)')
			return { duplicate: true }
		}

		// a decrypt-failure stub is not the message: the sender resends it under the
		// same id after our retry receipt, and that copy must still be processed.
		// Not marking it also means a failure later has no marker to roll back.
		if (isUnreadable) return { duplicate: false }

		await processedMessageCache.set(key, true)

		return { duplicate: false, key }
	})
}
