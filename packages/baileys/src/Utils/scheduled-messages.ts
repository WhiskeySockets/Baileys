import { randomBytes, randomUUID } from 'crypto'
import { proto } from 'protococktail'
import type { WAMessageKey } from '../Types'
import { type BinaryNode, getBinaryNodeChild, getBinaryNodeChildren, jidNormalizedUser } from '../WABinary'
import { aesDecryptGCM, aesEncryptGCM } from './crypto'
import { normalizeMessageContent } from './messages'

/** WAWebScheduledMsgConstants.SCHEDULED_MSG_REVEAL_KEY_BYTES */
const REVEAL_KEY_BYTES = 32
/** WAWebScheduledMsgConstants.SCHEDULED_MSG_REVEAL_KEY_IV_BYTES */
const REVEAL_IV_BYTES = 12

/** WAWebScheduledMsgConstants.SCHEDULED_MSG_REVEAL_KEY_RETENTION_DAYS, in seconds */
export const SCHEDULED_MESSAGE_RETENTION_SECONDS = 30 * 24 * 60 * 60

/** `<meta type="scheduled_message">` on a message stanza */
export type ScheduledMessageMeta = {
	/** when the message is scheduled to go out, in unix seconds */
	scheduledTimestamp: number
	revealKeyId: string
	/** the 32-byte reveal key. Only sent for messages you scheduled from your phone */
	revealKey?: Uint8Array
}

/**
 * Reads `<meta type="scheduled_message" st><key rkid>32 bytes</key></meta>` from a message stanza.
 * Follows the deliver parser in WASmaxMessageDeliverRegularRPC: the key must be exactly 32 raw bytes.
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

/** Decodes the `rk` of a reveal notification, which is URL-safe base64 (WAWebScheduledMsgRevealNotificationHandler) */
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
 * @param outerMessageSecret `messageContextInfo.messageSecret` of the message that carried the
 * `conditionalRevealMessage`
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

/** A scheduled message whose reveal key has not arrived yet, kept in `scheduledMessageCache` */
export type PendingScheduledMessage = {
	key: WAMessageKey
	pushName?: string | null
	verifiedBizName?: string | null
	/** base64 */
	encIv: string
	/** base64 */
	encPayload: string
	/** base64 */
	outerMessageSecret?: string
	/** base64; only for messages you scheduled from your phone */
	revealKey?: string
	scheduledTimestamp: number
}

export const pendingScheduledMessageCacheKey = (revealKeyId: string) => `pending:${revealKeyId}`
export const orphanRevealKeyCacheKey = (revealKeyId: string) => `orphan:${revealKeyId}`

/** maps the ID of a scheduled message you sent to its reveal key ID, kept in `scheduledMessageCache` */
export const sentScheduledMessageCacheKey = (chatJid: string, messageId: string) =>
	`sent:${jidNormalizedUser(chatJid)}:${messageId}`
/** marks a scheduled message unscheduled while its reveal may still be on the way */
export const cancelledScheduledMessageCacheKey = (revealKeyId: string) => `cancelled:${revealKeyId}`

/** WA Web's NACK code when a chat already has as many scheduled messages as the server allows */
export const SCHEDULED_MESSAGE_LIMIT_NACK_CODE = 419

/**
 * Why a message can't be scheduled, or undefined when it can.
 * WA Web schedules text (WAWebSendScheduledMsgAction.sendScheduledTextMsgToChat) and a single image or
 * video that is not view once (sendScheduledMediaMsgToChat, SCHEDULABLE_MEDIA_TYPES)
 */
export const getUnschedulableReason = (message: proto.IMessage | null | undefined): string | undefined => {
	if (!message) return 'the message is empty'
	if (message.viewOnceMessage || message.viewOnceMessageV2 || message.viewOnceMessageV2Extension) {
		return 'view once media cannot be scheduled'
	}

	const content = normalizeMessageContent(message)
	if (!content) return 'the message is empty'
	if (content.imageMessage?.viewOnce || content.videoMessage?.viewOnce) {
		return 'view once media cannot be scheduled'
	}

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
 * Wraps a message for scheduling, as WAWebScheduledMsgSenderJob.prepareScheduledMessage does:
 * a random 32-byte reveal key and a UUID reveal key ID, the message (with a `messageSecret`, made
 * if it has none) encrypted with AES-256-GCM, and an outer `conditionalRevealMessage` carrying the
 * same `messageSecret`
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
 * `<meta type="scheduled_message">` for a send: `st` and the key for scheduling
 * (WASmaxOutMessagePublishMetaScheduledMessageMixin), only the key ID for unscheduling
 * (WASmaxOutMessagePublishMetaUnscheduleMessageMixin)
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
