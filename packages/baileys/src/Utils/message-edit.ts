import type { proto } from 'protococktail'
import type { WAMessage, WAMessageKey, WAMessageUpdate } from '../Types'
import { isJidBroadcast, isJidGroup, isJidNewsletter, jidNormalizedUser } from '../WABinary'
import { getFutureProofMessage } from './future-proof-message'
import { toNumber } from './generics'
import { getContentType, normalizeMessageContent } from './messages'
import { getContextInfo } from './wire-content'

/** Media whose edit only changes the caption (WAWebMessageEditUtils.getMsgEditType) */
const CAPTIONED_MEDIA = ['imageMessage', 'videoMessage', 'documentMessage'] as const

const isPollCreation = (type: string) => type.startsWith('pollCreationMessage')

const haveCommonJid = (a: (string | null | undefined)[], b: (string | null | undefined)[]) => {
	const names = new Set(a.filter(jid => !!jid).map(jid => jidNormalizedUser(jid!)))
	return b.some(jid => !!jid && names.has(jidNormalizedUser(jid)))
}

/**
 * Whether the edit names the message, the chat and the author of the original (WAWebDBProcessEditProtocolMsgs).
 * A LID and a phone number only match when one of the keys has both.
 */
const isSameMessageAndAuthor = ({ key: original, participant }: WAMessage, edit: WAMessageKey) => {
	const chat = original.remoteJid ?? undefined
	if (!original.id || original.id !== edit.id || !chat) return false
	if (isJidNewsletter(chat)) return edit.remoteJid === chat

	const hasManyAuthors = isJidGroup(chat) || isJidBroadcast(chat)
	const isSameChat = hasManyAuthors
		? edit.remoteJid === chat
		: haveCommonJid([chat, original.remoteJidAlt], [edit.remoteJid, edit.remoteJidAlt])
	if (!isSameChat || !!original.fromMe !== !!edit.fromMe) return false

	return (
		!!original.fromMe ||
		!hasManyAuthors ||
		haveCommonJid([original.participant, original.participantAlt, participant], [edit.participant, edit.participantAlt])
	)
}

/** Changes the content inside any wrappers, and copies only what is on the way there */
const replaceInnerContent = (
	content: proto.IMessage,
	isSpoiler: boolean,
	replace: (inner: proto.IMessage) => proto.IMessage
): proto.IMessage => {
	const wrapper = getFutureProofMessage(content)
	if (!wrapper?.message) return replace(content)

	const field = Object.keys(content).find(name => content[name as keyof proto.IMessage] === wrapper)!
	const inner = replaceInnerContent(wrapper.message, isSpoiler, replace)
	if (field === 'spoilerMessage' && !isSpoiler) {
		const plain = { ...content, ...inner }
		delete plain.spoilerMessage
		return plain
	}

	return { ...content, [field]: { ...wrapper, message: inner } }
}

const isSpoilerContent = (content: proto.IMessage | null | undefined): boolean => {
	if (!content) return false
	const wrapper = getFutureProofMessage(content)
	return (
		!!content.spoilerMessage || (wrapper ? isSpoilerContent(wrapper.message) : !!getContextInfo(content)?.isSpoiler)
	)
}

/** The mentions and the spoiler come from the edit. The quote and everything else stay as they were */
const mergeContextInfo = (
	original: proto.IMessage,
	edited: proto.IMessage,
	isSpoiler: boolean
): proto.IContextInfo | undefined => {
	const before = getContextInfo(original)
	const after = getContextInfo(edited)
	if (!before && !after && !isSpoiler) return undefined
	return {
		...before,
		mentionedJid: after?.mentionedJid ?? [],
		nonJidMentions: after?.nonJidMentions,
		groupMentions: after?.groupMentions ?? [],
		isSpoiler: isSpoiler || undefined
	}
}

/** The new content, or `undefined` if the edit doesn't fit the message (WAWebDBProcessEditProtocolMsgs) */
const mergeContent = (
	original: proto.IMessage,
	edited: proto.IMessage,
	isSpoiler: boolean
): proto.IMessage | undefined => {
	const originalType = getContentType(original)
	const editedType = getContentType(edited)
	if (!originalType || !editedType) return undefined

	const rest = { ...original }
	delete rest[originalType]
	const contextInfo = mergeContextInfo(original, edited, isSpoiler)
	const isText = (type: string) => type === 'conversation' || type === 'extendedTextMessage'

	if (isText(originalType) && isText(editedType)) {
		if (!contextInfo && editedType === 'conversation') return { ...rest, conversation: edited.conversation }
		return {
			...rest,
			extendedTextMessage: {
				text: edited.conversation,
				...edited.extendedTextMessage,
				...(contextInfo && { contextInfo })
			}
		}
	}

	const media = CAPTIONED_MEDIA.find(type => type === originalType)
	if (media) {
		const caption = edited[media]?.caption
		// WhatsApp ignores an edit without a caption (WAWebParseProtocolMessageEditProto)
		return caption ? { ...rest, [media]: { ...original[media], caption, contextInfo } } : undefined
	}

	if (isPollCreation(originalType) && isPollCreation(editedType)) {
		const { name } = edited[editedType] as proto.Message.IPollCreationMessage
		return name ? { ...rest, [originalType]: { ...(original[originalType] as object), name } } : undefined
	}

	if (original.eventMessage && edited.eventMessage) {
		const { name, description, location, joinLink, startTime, endTime, isCanceled } = edited.eventMessage
		const changes = { name, description, location, joinLink, startTime, endTime, isCanceled }
		return { ...rest, eventMessage: { ...original.eventMessage, ...changes } }
	}

	return original.richResponseMessage && edited.richResponseMessage
		? {
				...rest,
				richResponseMessage: { ...edited.richResponseMessage, ...(contextInfo && { contextInfo }) }
			}
		: undefined
}

/**
 * Applies an edit from `messages.update` to the message it changes, by the rules of WhatsApp Web.
 *
 * - An edit that is older than the last one is ignored, so edits can arrive in any order.
 * - An edited caption keeps the photo, video or file. An edited text keeps its quote.
 * - A cancelled event stays cancelled.
 * - The edit must name the ID, the chat and the author of the message. If they can't be matched, it is ignored.
 *   In a group, that includes a phone number and a LID that no key connects.
 * - An edit to another kind of content, and an edit of a forwarded message, are ignored.
 *
 * It returns a new message and does not change the ones you pass. The time of the message stays the time
 * it was sent, and `editTimestampMs` tells when it was edited.
 *
 * @param original - the message as you stored it
 * @param change - one item of `messages.update`
 * @returns the edited message, or `original` itself if nothing changed
 */
export const applyMessageEdit = (original: WAMessage, change: WAMessageUpdate): WAMessage => {
	const { update, key } = change
	const edited = normalizeMessageContent(update.message?.editedMessage?.message)
	const content = normalizeMessageContent(original.message)
	if (!edited || !content || !isSameMessageAndAuthor(original, key)) {
		return original
	}

	if (getContextInfo(content)?.isForwarded) {
		return original
	}

	// without milliseconds, only an edit from an earlier second is known to be older. The start of the second is
	// stored, so a precise edit from the same second still counts: the one that arrives later wins
	const editedAt = update.editTimestampMs ?? toNumber(update.messageTimestamp) * 1000
	const lastEdit = original.editTimestampMs ?? 0
	const isStale = update.editTimestampMs ? editedAt < lastEdit : editedAt < Math.floor(lastEdit / 1000) * 1000
	// cancelling an event counts at any time, and nothing brings the event back
	const wasCancelled = !!content.eventMessage?.isCanceled
	const changesCancel = !!edited.eventMessage && wasCancelled !== !!edited.eventMessage.isCanceled
	if (changesCancel ? wasCancelled : isStale) {
		return original
	}

	let changed = false
	const isSpoiler = isSpoilerContent(update.message?.editedMessage?.message)
	const message = replaceInnerContent(original.message!, isSpoiler, inner => {
		const merged = mergeContent(inner, edited, isSpoiler)
		changed = !!merged
		return merged ?? inner
	})
	return changed ? { ...original, message, editTimestampMs: Math.max(editedAt, lastEdit) } : original
}
