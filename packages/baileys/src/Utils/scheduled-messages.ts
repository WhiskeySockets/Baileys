import { randomBytes, randomUUID } from 'crypto'
import { proto } from 'protococktail'
import type { WAMessage, WAMessageKey } from '../Types'
import { type BinaryNode, getBinaryNodeChild, getBinaryNodeChildren, jidNormalizedUser } from '../WABinary'
import { aesDecryptGCM, aesEncryptGCM } from './crypto'
import { isViewOnceContent } from './future-proof-message'
import { normalizeMessageContent } from './messages'

/** WAWebScheduledMsgConstants.SCHEDULED_MSG_REVEAL_KEY_BYTES */
const REVEAL_KEY_BYTES = 32
/** WAWebScheduledMsgConstants.SCHEDULED_MSG_REVEAL_KEY_IV_BYTES */
const REVEAL_IV_BYTES = 12

/** WAWebScheduledMsgConstants.SCHEDULED_MSG_REVEAL_KEY_RETENTION_DAYS, in seconds */
export const SCHEDULED_MESSAGE_RETENTION_SECONDS = 30 * 24 * 60 * 60

/** `<meta type="scheduled_message">` on a message stanza. */
export type ScheduledMessageMeta = {
	/** When the message is scheduled to go out, in unix seconds. */
	scheduledTimestamp: number
	/** The ID of the key that decrypts the message. */
	revealKeyId: string
	/** The 32-byte reveal key. Only sent for messages you scheduled from your phone. */
	revealKey?: Uint8Array
}

/**
 * Reads `<meta type="scheduled_message" st><key rkid>32 bytes</key></meta>` from a message stanza.
 * Follows the deliver parser in WASmaxMessageDeliverRegularRPC: the key must be exactly 32 raw bytes.
 *
 * @param stanza - the message stanza
 * @returns the schedule, or `undefined` if the message isn't scheduled
 */
export const parseScheduledMessageMeta = (stanza: BinaryNode): ScheduledMessageMeta | undefined => {
	for (const meta of getBinaryNodeChildren(stanza, 'meta')) {
		if (meta.attrs.type !== 'scheduled_message') continue
		const keyNode = getBinaryNodeChild(meta, 'key')
		const revealKeyId = keyNode?.attrs.rkid
		if (!revealKeyId) return undefined
		const st = Number(meta.attrs.st)
		const content = keyNode.content
		const revealKey =
			content instanceof Uint8Array && content.length === REVEAL_KEY_BYTES ? new Uint8Array(content) : undefined
		return {
			scheduledTimestamp: Number.isSafeInteger(st) && st > 0 ? st : 0,
			revealKeyId,
			...(revealKey ? { revealKey } : {})
		}
	}

	return undefined
}

/**
 * Decodes the key in the notification that a scheduled message was sent.
 *
 * @param rk - the key, as URL-safe base64
 * @returns the key, or `undefined` if it is invalid
 */
export const decodeScheduledMessageRevealKey = (rk: string): Uint8Array | undefined => {
	if (typeof rk !== 'string' || !rk) return undefined
	const key = Buffer.from(rk.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
	return key.length === REVEAL_KEY_BYTES ? new Uint8Array(key) : undefined
}

/**
 * Decrypts a scheduled message (`conditionalRevealMessage`) with its 32-byte reveal key.
 *
 * Mirrors WA Web: AES-256-GCM with a 12-byte IV and no additional data (WAWebScheduledMsgCrypto).
 * The decrypted message is unwrapped from `associatedChildMessage` keeping its `messageContextInfo`
 * (WAWebScheduledMsgDecryptInnerProto), and gets the outer message's `messageSecret` when it has none
 * (WAWebConditionalRevealPreProcessor), so reactions, poll votes and edits on it can be decrypted.
 *
 * `conditionalRevealMessage`
 *
 * @param message - the encrypted message
 * @param revealKey - the key
 * @param outerMessageSecret - `messageContextInfo.messageSecret` of the message that carried it
 * @returns the message
 * @throws `Error` if something is missing or the key is wrong
 */
export const decryptConditionalRevealMessage = (
	message: proto.Message.IConditionalRevealMessage,
	revealKey: Uint8Array,
	outerMessageSecret?: Uint8Array | null
): proto.IMessage => {
	const { encIv, encPayload } = message
	if (!encIv || !encPayload) throw new Error('conditional reveal message is missing encIv or encPayload')
	if (revealKey.length !== REVEAL_KEY_BYTES) throw new Error(`invalid reveal key length ${revealKey.length}`)
	if (encIv.length !== REVEAL_IV_BYTES) throw new Error(`invalid conditional reveal IV length ${encIv.length}`)

	const plaintext = aesDecryptGCM(encPayload, revealKey, encIv, new Uint8Array(0))
	let inner: proto.IMessage = proto.Message.decode(plaintext)
	const child = inner.associatedChildMessage?.message
	if (child) {
		inner = { ...child, messageContextInfo: inner.messageContextInfo }
	}

	if (outerMessageSecret?.length && !inner.messageContextInfo?.messageSecret?.length) {
		inner = { ...inner, messageContextInfo: { ...inner.messageContextInfo, messageSecret: outerMessageSecret } }
	}

	return inner
}

/** A scheduled message whose reveal key has not arrived yet, kept in `scheduledMessageCache`. */
export type PendingScheduledMessage = {
	/** The message. */
	key: WAMessageKey
	/** Which of your own devices scheduled it. */
	sentFrom?: WAMessage['sentFrom']
	/** The sender's name. */
	pushName?: string | null
	/** The sender's verified business name. */
	verifiedBizName?: string | null
	/** In base64. */
	encIv: string
	/** In base64. */
	encPayload: string
	/** In base64. */
	outerMessageSecret?: string
	/** base64; only for messages you scheduled from your phone. */
	revealKey?: string
	/** When it goes out, in Unix seconds. */
	scheduledTimestamp: number
}

/**
 * Where `scheduledMessageCache` keeps a message that waits for its key.
 *
 * @param revealKeyId - the key's ID
 * @returns the cache key
 */
export const pendingScheduledMessageCacheKey = (revealKeyId: string) => `pending:${revealKeyId}`
/**
 * Where `scheduledMessageCache` keeps a key that came before its message.
 *
 * @param revealKeyId - the key's ID
 * @returns the cache key
 */
export const orphanRevealKeyCacheKey = (revealKeyId: string) => `orphan:${revealKeyId}`

/**
 * Where `scheduledMessageCache` keeps the key ID of a message you scheduled.
 *
 * @param chatJid - the chat
 * @param messageId - the message's ID
 * @returns the cache key
 */
export const sentScheduledMessageCacheKey = (chatJid: string, messageId: string) =>
	`sent:${jidNormalizedUser(chatJid)}:${messageId}`
/**
 * Where `scheduledMessageCache` keeps that a message was unscheduled while its key may still come.
 *
 * @param revealKeyId - the key's ID
 * @returns the cache key
 */
export const cancelledScheduledMessageCacheKey = (revealKeyId: string) => `cancelled:${revealKeyId}`

/** WA Web's NACK code when a chat already has as many scheduled messages as the server allows */
export const SCHEDULED_MESSAGE_LIMIT_NACK_CODE = 419

/**
 * Tells why a message can't be scheduled. WhatsApp takes text, and one image or video that isn't view once.
 *
 * @param message - the content
 * @returns the reason, or `undefined` if it can be scheduled
 */
export const getUnschedulableReason = (message: proto.IMessage | null | undefined): string | undefined => {
	if (!message) return 'the message is empty'
	if (isViewOnceContent(message)) {
		return 'view once media cannot be scheduled'
	}

	const content = normalizeMessageContent(message)
	if (!content) return 'the message is empty'

	const kinds = Object.keys(content).filter(
		field =>
			field !== 'messageContextInfo' &&
			content[field as keyof proto.IMessage] !== null &&
			content[field as keyof proto.IMessage] !== undefined
	)
	const [kind] = kinds
	if (kinds.length !== 1 || !kind) return 'only text, one image or one video can be scheduled'
	if (kind === 'conversation') {
		return content.conversation?.trim() ? undefined : 'scheduled text cannot be empty'
	}

	if (kind === 'extendedTextMessage') {
		return content.extendedTextMessage?.text?.trim() ? undefined : 'scheduled text cannot be empty'
	}

	if (kind === 'imageMessage' || kind === 'videoMessage') return undefined
	return 'only text, one image or one video can be scheduled'
}

/**
 * Encrypts a message for scheduling, like WhatsApp Web (`WAWebScheduledMsgSenderJob`). Adds a `messageSecret` if
 * it has none.
 *
 * @param message - the content
 * @returns the message to send in `wrapped`, and the key and its ID
 */
export const encryptScheduledMessage = (message: proto.IMessage) => {
	const revealKey = new Uint8Array(randomBytes(REVEAL_KEY_BYTES))
	const revealKeyId = randomUUID()
	const messageSecret = message.messageContextInfo?.messageSecret?.length
		? message.messageContextInfo.messageSecret
		: new Uint8Array(randomBytes(32))
	const inner: proto.IMessage = { ...message, messageContextInfo: { ...message.messageContextInfo, messageSecret } }
	const encIv = new Uint8Array(randomBytes(REVEAL_IV_BYTES))
	const encPayload = new Uint8Array(
		aesEncryptGCM(proto.Message.encode(inner).finish(), revealKey, encIv, new Uint8Array(0))
	)
	const wrapped: proto.IMessage = {
		conditionalRevealMessage: {
			conditionalRevealMessageType:
				proto.Message.ConditionalRevealMessage.ConditionalRevealMessageType.SCHEDULED_MESSAGE,
			encIv,
			encPayload,
			revealKeyId
		},
		messageContextInfo: { messageSecret }
	}
	return { revealKey, revealKeyId, encIv, encPayload, messageSecret, wrapped }
}

/**
 * Builds the `<meta>` node that schedules or unschedules a message.
 *
 * @param revealKeyId - the key's ID
 * @param schedule - when to send it, and the key. Leave it out to unschedule
 * @returns the node
 */
export const buildScheduledMessageMetaNode = (
	revealKeyId: string,
	schedule?: { scheduledTimestamp: number; revealKey: Uint8Array }
): BinaryNode => ({
	tag: 'meta',
	attrs: schedule
		? { type: 'scheduled_message', st: String(schedule.scheduledTimestamp) }
		: { type: 'scheduled_message' },
	content: [{ tag: 'key', attrs: { rkid: revealKeyId }, ...(schedule ? { content: schedule.revealKey } : {}) }]
})
