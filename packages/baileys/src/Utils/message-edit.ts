import type { proto } from 'protococktail'
import type { WAMessage, WAMessageKey, WAMessageUpdate } from '../Types'
import { isJidBroadcast, isJidGroup, isLidUser, jidNormalizedUser } from '../WABinary'
import { getFutureProofMessage } from './future-proof-message'
import { toNumber } from './generics'
import { getContentType, normalizeMessageContent } from './messages'

/** Media whose edit only changes the caption (WAWebMessageEditUtils.getMsgEditType) */
const CAPTIONED_MEDIA = ['imageMessage', 'videoMessage', 'documentMessage'] as const

const isPollCreation = (type: string) => type.startsWith('pollCreationMessage')

/** Every name a key gives its author */
const getAuthors = (key: WAMessageKey) => {
	const chat = key.remoteJid ?? undefined
	const names =
		isJidGroup(chat) || isJidBroadcast(chat) ? [key.participant, key.participantAlt] : [key.remoteJid, key.remoteJidAlt]
	return names.filter(jid => !!jid).map(jid => jidNormalizedUser(jid!))
}

/** Whether two keys name different people. A LID and a phone number without a known link could be the same person */
const haveDifferentAuthors = (a: WAMessageKey, b: WAMessageKey) => {
	if (!!a.fromMe !== !!b.fromMe) return true
	if (a.fromMe) return false

	const [authorsA, authorsB] = [getAuthors(a), getAuthors(b)]
	return (
		!authorsA.some(jid => authorsB.includes(jid)) &&
		authorsA.some(jidA => authorsB.some(jidB => !!isLidUser(jidA) === !!isLidUser(jidB)))
	)
}

/** Changes the content inside any wrappers, and copies only what is on the way there */
const replaceInnerContent = (
	content: proto.IMessage,
	replace: (inner: proto.IMessage) => proto.IMessage
): proto.IMessage => {
	const wrapper = getFutureProofMessage(content)
	if (!wrapper?.message) return replace(content)

	const field = Object.keys(content).find(name => content[name as keyof proto.IMessage] === wrapper)!
	return { ...content, [field]: { ...wrapper, message: replaceInnerContent(wrapper.message, replace) } }
}

type WithContextInfo = { contextInfo?: proto.IContextInfo | null }

const getContextInfo = (content: proto.IMessage) => {
	const type = getContentType(content)
	return type ? (content[type] as WithContextInfo | null)?.contextInfo : undefined
}

/** The mentions come from the edit. The quote and everything else stay as they were */
const mergeContextInfo = (original: proto.IMessage, edited: proto.IMessage): proto.IContextInfo | undefined => {
	const before = getContextInfo(original)
	const after = getContextInfo(edited)
	if (!before && !after) return undefined
	return {
		...before,
		mentionedJid: after?.mentionedJid ?? [],
		nonJidMentions: after?.nonJidMentions,
		groupMentions: after?.groupMentions ?? []
	}
}

/** The new content, or `undefined` if the edit doesn't fit the message */
const mergeContent = (original: proto.IMessage, edited: proto.IMessage): proto.IMessage | undefined => {
	const originalType = getContentType(original)
	const editedType = getContentType(edited)
	if (!originalType || !editedType) return undefined

	const rest = { ...original }
	delete rest[originalType]
	const contextInfo = mergeContextInfo(original, edited)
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

	// Meta AI replaces a text with an answer of another kind
	return originalType === editedType || isText(originalType)
		? { ...rest, [editedType]: { ...(edited[editedType] as object), ...(contextInfo && { contextInfo }) } }
		: undefined
}

/**
 * Applies an edit from `messages.update` to the message it changes, by the rules of WhatsApp Web.
 *
 * - An edit that is older than the last one is ignored, so edits can arrive in any order.
 * - An edited caption keeps the photo, video or file. An edited text keeps its quote.
 * - A cancelled event stays cancelled.
 * - Edits by someone else, and edits of forwarded messages, are ignored.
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
	if (!edited || !content || key.id !== original.key.id || haveDifferentAuthors(original.key, key)) {
		return original
	}

	if (getContextInfo(content)?.isForwarded) {
		return original
	}

	// without milliseconds, take the end of the second so an edit from the same second is not lost
	const editedAt = update.editTimestampMs ?? toNumber(update.messageTimestamp) * 1000 + 999
	const isStale = editedAt < (original.editTimestampMs ?? 0)
	// cancelling an event counts at any time, and nothing brings the event back
	const wasCancelled = !!content.eventMessage?.isCanceled
	const changesCancel = !!edited.eventMessage && wasCancelled !== !!edited.eventMessage.isCanceled
	if (changesCancel ? wasCancelled : isStale) {
		return original
	}

	let changed = false
	const message = replaceInnerContent(original.message!, inner => {
		const merged = mergeContent(inner, edited)
		changed = !!merged
		return merged ?? inner
	})
	return changed ? { ...original, message, editTimestampMs: editedAt } : original
}
