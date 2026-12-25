import { proto } from '../../WAProto/index.js'
import type { Contact, WAMessage, WAMessageKey } from '../Types'
import { isJidGroup, jidNormalizedUser } from '../WABinary'
import { toNumber } from './generics'
import { normalizeMessageContent } from './messages'

type ParentUpdate = {
	/** The original message, from your account's perspective. */
	key: WAMessageKey
	/** The user who changed the message, without a device suffix. */
	actor: string
	/** The ID of the change, used to order changes with the same timestamp. */
	id: string
	/** When the actor made the change, in Unix milliseconds. */
	senderTimestampMs: number
}

/** A change to whether a disappearing message stays in the chat. */
export type KeepUpdate = ParentUpdate & {
	/** Whether the actor kept the message or undid a keep. */
	action: 'keep' | 'undo'
	/** The original author undid a keep. Only the author can keep the message again. */
	authorVeto: boolean
}

function parentUpdate(
	message: WAMessage,
	me: Pick<Contact, 'id' | 'lid'>,
	parent: proto.IMessageKey | null | undefined,
	senderTimestampMs: number,
	previous?: ParentUpdate
) {
	const { key } = message
	const remoteJid = jidNormalizedUser(key.remoteJid ?? undefined)
	if (!key.id || !remoteJid || !parent?.id || !Number.isSafeInteger(senderTimestampMs) || senderTimestampMs <= 0) return

	const group = isJidGroup(remoteJid)
	const mine = (jid: string) => !!jid && [jidNormalizedUser(me.id), jidNormalizedUser(me.lid)].includes(jid)
	const actor = jidNormalizedUser(
		key.fromMe ? (group ? (me.lid ?? me.id) : me.id) : group ? (key.participant ?? undefined) : remoteJid
	)
	if (!actor) return

	// A peer's direct-chat key names us as the remote user. Group keys always name the group.
	const chat = jidNormalizedUser(parent.remoteJid ?? undefined)
	if (parent.remoteJid && !chat) return
	if (chat && ![remoteJid, jidNormalizedUser(key.remoteJidAlt)].includes(chat) && (group || key.fromMe || !mine(chat)))
		return

	const author = jidNormalizedUser(parent.participant ?? undefined)
	if (parent.participant && !author) return
	const fromMe = key.fromMe ? !!parent.fromMe : !parent.fromMe && (!author || mine(author))
	const participant = parent.fromMe ? actor : author || (fromMe ? jidNormalizedUser(me.lid ?? me.id) : '')
	if (group && !participant) return
	const target: WAMessageKey = { remoteJid, id: parent.id, fromMe, ...(group ? { participant } : {}) }
	if (previous) {
		if (
			previous.key.id !== target.id ||
			![remoteJid, jidNormalizedUser(key.remoteJidAlt)].includes(previous.key.remoteJid ?? '')
		)
			return
		if (
			senderTimestampMs < previous.senderTimestampMs ||
			(senderTimestampMs === previous.senderTimestampMs && key.id <= previous.id)
		)
			return
	}

	return { key: target, actor, id: key.id, senderTimestampMs }
}

/**
 * Reads a keep or undo without changing the original message.
 * The sender of the change says who wrote that message. Compare `key` with the message you stored before you save the
 * result, or another member could make it look like the author undid a keep.
 *
 * @param message - the message carrying the change
 * @param me - your account, including its LID when available
 * @param previous - the last change for this message, to ignore older changes and respect an author's veto
 * @returns the change to apply, or `undefined` for unrelated, invalid or superseded messages
 */
export function getKeepUpdate(
	message: WAMessage,
	me: Pick<Contact, 'id' | 'lid'>,
	previous?: KeepUpdate
): KeepUpdate | undefined {
	const keep = normalizeMessageContent(message.message)?.keepInChatMessage
	if (keep?.keepType !== proto.KeepType.KEEP_FOR_ALL && keep?.keepType !== proto.KeepType.UNDO_KEEP_FOR_ALL) return
	const update = parentUpdate(message, me, keep.key, toNumber(keep.timestampMs), previous)
	if (!update) return

	const byAuthor =
		!!keep.key?.fromMe ||
		(!!update.key.participant &&
			[update.actor, jidNormalizedUser(message.key.participantAlt)].includes(update.key.participant))
	if (
		previous?.authorVeto &&
		(!byAuthor ||
			![
				update.actor,
				jidNormalizedUser(message.key.participantAlt),
				jidNormalizedUser(message.key.remoteJidAlt)
			].includes(previous.actor))
	)
		return
	const action = keep.keepType === proto.KeepType.KEEP_FOR_ALL ? 'keep' : 'undo'
	return { ...update, action, authorVeto: action === 'undo' && byAuthor }
}

/** Seven days in seconds. Pass this as `time` to pin for WhatsApp Web's default duration. */
export const WEB_PIN_DURATION = 604800

/** A change to the pin on a message. Keep the latest change even after a pin expires. */
export type PinUpdate = ParentUpdate & {
	/** Whether this pins or unpins the original message. */
	action: 'pin' | 'unpin'
	/** The duration sent with the pin, in seconds. Zero for an unpin. */
	duration: number
	/** When the pin expires, in Unix seconds. Absent for unpins. */
	expiresAt?: number
}

/**
 * Reads a pin or unpin. As with keeps, compare `key` with the message you stored. A timed pin expires after `expiresAt`, even when no unpin arrives.
 *
 * @param message - the message carrying the change
 * @param me - your account, including its LID when available
 * @param previous - the last change for the same message, to ignore older changes
 * @returns the change to apply, or `undefined` for unrelated, invalid or superseded messages
 */
export function getPinUpdate(
	message: WAMessage,
	me: Pick<Contact, 'id' | 'lid'>,
	previous?: PinUpdate
): PinUpdate | undefined {
	const content = normalizeMessageContent(message.message)
	const pin = content?.pinInChatMessage
	const { PIN_FOR_ALL, UNPIN_FOR_ALL } = proto.Message.PinInChatMessage.Type
	if (pin?.type !== PIN_FOR_ALL && pin?.type !== UNPIN_FOR_ALL) return
	const update = parentUpdate(message, me, pin.key, toNumber(pin.senderTimestampMs), previous)
	if (!update) return

	const duration =
		content?.messageContextInfo?.messageAddOnDurationInSecs ??
		message.message?.messageContextInfo?.messageAddOnDurationInSecs ??
		0
	if (!Number.isSafeInteger(duration) || duration < 0) return
	if (pin.type === UNPIN_FOR_ALL) return { ...update, action: 'unpin', duration: 0 }
	if (!duration) return

	// The server timestamp anchors expiration. The sender clock orders changes.
	const start = toNumber(message.messageTimestamp) || Math.floor(update.senderTimestampMs / 1000)
	if (start < 0 || !Number.isSafeInteger(start + duration)) return
	return { ...update, action: 'pin', duration, expiresAt: start + duration }
}
