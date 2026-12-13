import type { CacheStore, WAMessage } from '../Types'
import { WAMessageStubType } from '../Types'
import { getKeyAuthor } from './generics'
import { makeLockManager } from './lock-manager'
import type { ILogger } from './logger'

// one lock for each claim key, so two concurrent duplicates cannot both find an empty cache
const processedMessageLocks = makeLockManager()

/** result of {@link claimInboundMessage}, `key` is set only when this call marked the message */
export type InboundClaim = {
	/** true when an earlier stanza already claimed the message */
	duplicate: boolean
	/** cache key to release when the work on the message fails */
	key?: string
}

/** M8: claim the (msgId, chat, sender) of a message, a CIPHERTEXT stub stays unclaimed so its resent copy goes through */
export const claimInboundMessage = async (
	message: WAMessage,
	processedMessageCache: CacheStore | undefined,
	meId: string | undefined,
	logger?: ILogger
): Promise<InboundClaim> => {
	if (!processedMessageCache || !message.key?.id) return { duplicate: false }

	const sender = getKeyAuthor(message.key, meId ?? 'me')
	// a sender can reuse one message id in more than one chat, so the chat is part of the key
	const key = `${message.key.id}:${message.key.remoteJid}:${sender}`

	return processedMessageLocks.withLock({ namespace: 'process-msg', id: key }, async (): Promise<InboundClaim> => {
		if (await processedMessageCache.get<boolean>(key)) {
			logger?.debug?.({ msgId: message.key.id, sender }, 'processMessage: skipping redelivered message (M8 guard)')
			return { duplicate: true }
		}

		if (message.messageStubType === WAMessageStubType.CIPHERTEXT) return { duplicate: false }

		await processedMessageCache.set(key, true)

		return { duplicate: false, key }
	})
}
