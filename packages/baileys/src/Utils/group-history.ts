import { Boom } from '@hapi/boom'
import { createHash, createHmac, randomBytes } from 'crypto'
import { proto } from 'protococktail'
import { deflateSync, inflateSync } from 'zlib'
import type { PollAddOptionMessage, WAMessage, WAMessageKey } from '../Types'
import { messageAssociationTypes } from '../Types/MessageAssociation'
import type { BinaryNode } from '../WABinary'
import {
	areJidsSameUser,
	isHostedLidUser,
	isHostedPnUser,
	isJidGroup,
	isLidUser,
	isPnUser,
	jidDecode,
	jidNormalizedUser
} from '../WABinary'
import { toNumber } from './generics'
import { isGroupStatusMessage } from './group-status'
import { SECRET_ENC_TYPE } from './message-addon'
import { messageSecretCrypto } from './message-secret-crypto'
import { getEphemeralExpiration } from './message-secret-store'
import { normalizeMessageContent } from './messages'
import { downloadContentFromMessage, type MediaDownloadOptions } from './messages-media'
import { bytesField, readFields, stringField, varintField } from './proto-wire'
import { getReportingTokenContent, getReportingTokenKey } from './reporting-utils'

/** mimetype of the encrypted bundle (WAWebMessageHistoryValidation) */
export const GROUP_HISTORY_MIMETYPE = 'application/protobuf'

/** ABProp group_history_message_count_limit */
export const GROUP_HISTORY_MESSAGE_COUNT_LIMIT = 100

/** ABProp group_history_messages_time_limit_secs: senders only share the last 30 days */
export const GROUP_HISTORY_TIME_LIMIT_SECONDS = 30 * 24 * 60 * 60

/** ABProp group_history_messages_time_limit_receiver_enforcement_secs (45 days); receivers drop `t + 2 * limit < now` */
export const GROUP_HISTORY_RECEIVER_TIME_LIMIT_SECONDS = 45 * 24 * 60 * 60

/** ABProp group_history_bundle_time_limit_receiver_enforcement_secs: a bundle is only imported within 14 days */
export const GROUP_HISTORY_BUNDLE_TIME_LIMIT_SECONDS = 14 * 24 * 60 * 60

/**
 * Largest encrypted bundle a receiver downloads. WA Web sets no explicit cap; a bundle holds at most
 * 100 messages plus pins and comments, so this leaves ample room while bounding memory.
 */
export const GROUP_HISTORY_MAX_DOWNLOAD_BYTES = 16 * 1024 * 1024

/**
 * Most records (messages, lists, list entries, comments, pins, theme) a receiver decodes from one bundle.
 * A sender bundles at most 100 messages and one pin; this leaves room for comments and poll options.
 */
export const GROUP_HISTORY_MAX_RECORDS = 5_000

/** Largest inflated bundle a receiver decodes, so a small zlib payload cannot expand without bound */
export const GROUP_HISTORY_MAX_INFLATED_BYTES = 64 * 1024 * 1024

/** one `UnCountedAssociatedMessageList` of a bundle (WAWebProtobufsGroupHistory.pb) */
/** a bundled message; `pollAddOption` holds Message field 121, which protococktail drops */
export type GroupHistoryMessage = proto.IWebMessageInfo & { pollAddOption?: PollAddOptionMessage }

export type GroupHistoryAssociatedMessageList = {
	messages: GroupHistoryMessage[]
	parentMessage?: proto.IMessageKey
	associationType?: proto.MessageAssociation.AssociationType
}

/**
 * The plaintext of a group history bundle, `GroupHistory` in WAWebProtobufsGroupHistory.pb.
 * protococktail does not ship this message yet, so it is coded by hand here.
 */
export type GroupHistory = {
	/** messages in the time window, newest first */
	messages: proto.IWebMessageInfo[]
	uncountedAssociatedMessageLists?: GroupHistoryAssociatedMessageList[]
	commentMessages?: proto.IWebMessageInfo[]
	/** pinned messages older than the window */
	outOfWindowPinnedMessages?: proto.IWebMessageInfo[]
	themeMessage?: proto.IWebMessageInfo
}

/** MessageAssociation.AssociationType.POLL_ADD_OPTION, newer than protococktail's enum */
const POLL_ADD_OPTION_ASSOCIATION = 20

/** Message field number of `pollAddOptionMessage` */
const POLL_ADD_OPTION_MESSAGE_FIELD = 121

export const encodePollAddOptionMessage = ({ pollCreationMessageKey, addOption, metadata }: PollAddOptionMessage) => {
	const parts: Buffer[] = []
	if (pollCreationMessageKey) {
		parts.push(bytesField(1, proto.MessageKey.encode(pollCreationMessageKey).finish()))
	}

	if (addOption) {
		const option: Buffer[] = []
		if (addOption.optionName !== undefined) option.push(stringField(1, addOption.optionName))
		if (addOption.optionHash !== undefined) option.push(stringField(2, addOption.optionHash))
		if (addOption.optionDatetime !== undefined) option.push(varintField(3, addOption.optionDatetime))
		parts.push(bytesField(2, Buffer.concat(option)))
	}

	if (metadata) {
		const meta: Buffer[] = []
		if (metadata.pollNameHash) meta.push(bytesField(1, metadata.pollNameHash))
		if (metadata.lastEditStanzaId !== undefined) meta.push(stringField(2, metadata.lastEditStanzaId))
		parts.push(bytesField(3, Buffer.concat(meta)))
	}

	return Buffer.concat(parts)
}

/**
 * Build the encrypted add-option addon for an existing poll. The plaintext is a
 * `Message` carrying `pollAddOptionMessage` (field 121),
 * encrypted under the poll's message secret like WA Web `WAWebAddonEncryption`.
 */
export const buildPollAddOptionMessage = (
	key: WAMessageKey,
	optionName: string,
	messageSecret: Uint8Array,
	originalSender: string,
	addonSender: string
): proto.IMessage => {
	if (!key.id) {
		throw new Boom('Poll add-option requires the poll message ID', { statusCode: 400 })
	}

	if (!optionName) {
		throw new Boom('Poll add-option requires an option name', { statusCode: 400 })
	}

	const plaintext = bytesField(
		POLL_ADD_OPTION_MESSAGE_FIELD,
		encodePollAddOptionMessage({ pollCreationMessageKey: key, addOption: { optionName } })
	)
	const encIv = randomBytes(12)
	const encPayload = messageSecretCrypto.encryptAddon(
		plaintext,
		messageSecret,
		encIv,
		key.id,
		{ originalSender: jidNormalizedUser(originalSender), addonSender: jidNormalizedUser(addonSender) },
		'Poll Add Option'
	)
	return {
		secretEncryptedMessage: {
			targetMessageKey: key,
			secretEncType: SECRET_ENC_TYPE.POLL_ADD_OPTION as proto.Message.SecretEncryptedMessage.SecretEncType,
			encPayload,
			encIv
		},
		messageContextInfo: {
			messageSecret: randomBytes(32),
			messageAssociation: {
				associationType: messageAssociationTypes.POLL_ADD_OPTION as proto.MessageAssociation.AssociationType,
				parentMessageKey: key
			}
		}
	}
}

/**
 * The `<meta>` node an add-option stanza carries next to its `<enc>` children.
 * Derived from the message itself so a transport retry resending the stored
 * message is marked the same way as the first send.
 */
export const getPollAddOptionMetaNode = (message: proto.IMessage | null | undefined): BinaryNode | undefined => {
	const content = normalizeMessageContent(message)
	if (Number(content?.secretEncryptedMessage?.secretEncType) !== SECRET_ENC_TYPE.POLL_ADD_OPTION) {
		return undefined
	}

	return {
		tag: 'meta',
		attrs: {
			message_association_type: 'poll_add_option',
			polltype: 'add_option'
		}
	}
}

export const decodePollAddOptionMessage = (bytes: Uint8Array): PollAddOptionMessage => {
	const result: PollAddOptionMessage = {}
	for (const { field, value } of readFields(bytes)) {
		if (!(value instanceof Uint8Array)) continue
		if (field === 1) {
			result.pollCreationMessageKey = proto.MessageKey.decode(value)
		} else if (field === 2) {
			result.addOption = {}
			for (const inner of readFields(value)) {
				if (inner.field === 1 && inner.value instanceof Uint8Array) {
					result.addOption.optionName = Buffer.from(inner.value).toString('utf8')
				} else if (inner.field === 2 && inner.value instanceof Uint8Array) {
					result.addOption.optionHash = Buffer.from(inner.value).toString('utf8')
				} else if (inner.field === 3 && typeof inner.value === 'number') {
					result.addOption.optionDatetime = inner.value
				}
			}
		} else if (field === 3) {
			result.metadata = {}
			for (const inner of readFields(value)) {
				if (inner.field === 1 && inner.value instanceof Uint8Array) {
					result.metadata.pollNameHash = Buffer.from(inner.value)
				} else if (inner.field === 2 && inner.value instanceof Uint8Array) {
					result.metadata.lastEditStanzaId = Buffer.from(inner.value).toString('utf8')
				}
			}
		}
	}

	return result
}

/** finds Message field 121 in the raw bytes of a WebMessageInfo */
const readPollAddOption = (webMessageInfo: Uint8Array) => {
	for (const { field, value } of readFields(webMessageInfo)) {
		if (field !== 2 || !(value instanceof Uint8Array)) continue
		for (const inner of readFields(value)) {
			if (inner.field === POLL_ADD_OPTION_MESSAGE_FIELD && inner.value instanceof Uint8Array) {
				return decodePollAddOptionMessage(inner.value)
			}
		}
	}

	return undefined
}

const decodeGroupHistoryMessage = (bytes: Uint8Array): GroupHistoryMessage => {
	const msg: GroupHistoryMessage = proto.WebMessageInfo.decode(bytes)
	const pollAddOption = readPollAddOption(bytes)
	if (pollAddOption) {
		msg.pollAddOption = pollAddOption
	}

	return msg
}

/** a WebMessageInfo; a `pollAddOption` is written into its message as field 121 */
const encodeWebMessageInfo = (msg: GroupHistoryMessage) => {
	if (!msg.pollAddOption) {
		return proto.WebMessageInfo.encode(msg).finish()
	}

	const { message, pollAddOption, ...rest } = msg
	const messageBytes = Buffer.concat([
		message ? proto.Message.encode(message).finish() : Buffer.alloc(0),
		bytesField(POLL_ADD_OPTION_MESSAGE_FIELD, encodePollAddOptionMessage(pollAddOption))
	])
	return Buffer.concat([proto.WebMessageInfo.encode(rest).finish(), bytesField(2, messageBytes)])
}

/** encodes a `GroupHistory` message (before compression) */
export const encodeGroupHistory = (history: GroupHistory): Uint8Array => {
	const parts: Buffer[] = []
	for (const msg of history.messages) {
		parts.push(bytesField(1, encodeWebMessageInfo(msg)))
	}

	for (const list of history.uncountedAssociatedMessageLists || []) {
		const inner: Buffer[] = list.messages.map(msg => bytesField(1, encodeWebMessageInfo(msg)))
		if (list.parentMessage) {
			inner.push(bytesField(2, proto.MessageKey.encode(list.parentMessage).finish()))
		}

		if (typeof list.associationType === 'number') {
			inner.push(varintField(3, list.associationType))
		}

		parts.push(bytesField(2, Buffer.concat(inner)))
	}

	for (const msg of history.commentMessages || []) {
		parts.push(bytesField(3, encodeWebMessageInfo(msg)))
	}

	for (const msg of history.outOfWindowPinnedMessages || []) {
		parts.push(bytesField(4, encodeWebMessageInfo(msg)))
	}

	if (history.themeMessage) {
		parts.push(bytesField(5, encodeWebMessageInfo(history.themeMessage)))
	}

	return Buffer.concat(parts)
}

/** decodes a `GroupHistory` message (after decompression); unknown fields are skipped */
export const decodeGroupHistory = (bytes: Uint8Array): GroupHistory => {
	const history: GroupHistory = { messages: [] }
	let records = 0
	const countRecord = () => {
		if (++records > GROUP_HISTORY_MAX_RECORDS) {
			throw new Boom('group history bundle has too many records', { statusCode: 413 })
		}
	}

	for (const { field, value } of readFields(bytes)) {
		if (!(value instanceof Uint8Array)) {
			continue
		}

		if (field >= 1 && field <= 5) {
			countRecord()
		}

		switch (field) {
			case 1:
				history.messages.push(decodeGroupHistoryMessage(value))
				break
			case 2: {
				const list: GroupHistoryAssociatedMessageList = { messages: [] }
				for (const inner of readFields(value)) {
					if (inner.field === 1 && inner.value instanceof Uint8Array) {
						countRecord()
						list.messages.push(decodeGroupHistoryMessage(inner.value))
					} else if (inner.field === 2 && inner.value instanceof Uint8Array) {
						list.parentMessage = proto.MessageKey.decode(inner.value)
					} else if (inner.field === 3 && typeof inner.value === 'number') {
						list.associationType = inner.value
					}
				}

				;(history.uncountedAssociatedMessageLists ??= []).push(list)
				break
			}

			case 3:
				;(history.commentMessages ??= []).push(decodeGroupHistoryMessage(value))
				break
			case 4:
				;(history.outOfWindowPinnedMessages ??= []).push(decodeGroupHistoryMessage(value))
				break
			case 5:
				history.themeMessage = decodeGroupHistoryMessage(value)
				break
		}
	}

	return history
}

/** zlib (RFC 1950), as WA Web's `fflate.zlibSync` (WAWebSerializeGroupHistoryMessages) */
export const compressGroupHistory = (bytes: Uint8Array) => deflateSync(bytes)

export const decompressGroupHistory = (bytes: Uint8Array, maxOutputLength = GROUP_HISTORY_MAX_INFLATED_BYTES) => {
	try {
		return inflateSync(bytes, { maxOutputLength })
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') {
			throw new Boom('group history bundle inflates beyond the size limit', { statusCode: 413 })
		}

		throw err
	}
}

/**
 * Whether a disappearing message has expired by `now`. The timer comes from the message info
 * (`ephemeralDuration`, `ephemeralStartTimestamp`) or, for messages generated locally, from the
 * content's `contextInfo.expiration` counted from the message timestamp.
 */
export const isExpiredDisappearingMessage = (
	msg: Pick<WAMessage, 'message' | 'messageTimestamp' | 'ephemeralDuration' | 'ephemeralStartTimestamp' | 'keepInChat'>,
	now: number
) => {
	// an undone keep (UNDO_KEEP_FOR_ALL) expires normally
	if (msg.keepInChat?.keepType === proto.KeepType.KEEP_FOR_ALL) {
		return false
	}

	const duration = msg.ephemeralDuration || getEphemeralExpiration(msg.message)
	const start = toNumber(msg.ephemeralStartTimestamp) || toNumber(msg.messageTimestamp)
	return !!duration && !!start && start + duration <= now
}

/**
 * Whether a message type can go into a bundle.
 * Mirrors WAWebGroupHistorySupportedMessageTypesUtil: chat, image, audio, ptt, ptv, video,
 * vcard, location, document, multi_vcard, revoked, sticker, groups_v4_invite, poll creation,
 * poll update, event creation, event response and album.
 */
/** whether the message is view-once media, looking through ephemeral and other future-proof wrappers */
const isViewOnceContent = (message: proto.IMessage | null | undefined): boolean => {
	if (!message) return false
	if (message.viewOnceMessage || message.viewOnceMessageV2 || message.viewOnceMessageV2Extension) return true
	const inner =
		message.ephemeralMessage?.message ||
		message.documentWithCaptionMessage?.message ||
		message.editedMessage?.message ||
		message.deviceSentMessage?.message
	if (inner && isViewOnceContent(inner)) return true
	const content = normalizeMessageContent(message)
	return !!(content?.imageMessage?.viewOnce || content?.videoMessage?.viewOnce || content?.audioMessage?.viewOnce)
}

export const isGroupHistoryShareableMessage = (
	msg: Pick<WAMessage, 'message' | 'messageStubType'> & Partial<Pick<WAMessage, 'isGroupStatus' | 'statusKind'>>
) => {
	if (msg.messageStubType === proto.WebMessageInfo.StubType.REVOKE) {
		return true
	}

	// group statuses expire after 24 hours and are not chat history; normalizing would expose their content
	if (msg.statusKind || isGroupStatusMessage(msg)) {
		return false
	}

	// view-once media was addressed to the original members only
	if (isViewOnceContent(msg.message)) {
		return false
	}

	const content = normalizeMessageContent(msg.message)
	if (!content) {
		return false
	}

	return !!(
		content.conversation ||
		content.extendedTextMessage ||
		content.imageMessage ||
		content.audioMessage ||
		content.ptvMessage ||
		content.videoMessage ||
		content.contactMessage ||
		content.contactsArrayMessage ||
		content.locationMessage ||
		content.documentMessage ||
		content.stickerMessage ||
		content.groupInviteMessage ||
		content.pollCreationMessage ||
		content.pollCreationMessageV2 ||
		content.pollCreationMessageV3 ||
		content.pollCreationMessageV5 ||
		content.pollCreationMessageV6 ||
		content.pollUpdateMessage ||
		content.eventMessage ||
		content.encEventResponseMessage ||
		content.albumMessage
	)
}

export type SelectGroupHistoryOptions = {
	/** unix seconds, defaults to now */
	now?: number
	/** defaults to 100 */
	limit?: number
	/** defaults to 30 days */
	timeLimitSeconds?: number
}

/**
 * Picks the messages WA Web would put in a bundle (WAWebRetrieveMessagesForBundle):
 * same group, a shareable type, not older than the time window, not failed, not an
 * expired disappearing message. Returns them newest first, at most `limit` (capped at 100).
 */
export const selectGroupHistoryMessages = (
	groupJid: string,
	messages: WAMessage[],
	{
		now = Math.floor(Date.now() / 1000),
		limit = GROUP_HISTORY_MESSAGE_COUNT_LIMIT,
		timeLimitSeconds = GROUP_HISTORY_TIME_LIMIT_SECONDS
	}: SelectGroupHistoryOptions = {}
) => {
	const group = jidNormalizedUser(groupJid)
	const oldest = now - timeLimitSeconds
	const seen = new Set<string>()
	return messages
		.filter(msg => {
			const id = msg.key?.id
			if (!id || !msg.key.remoteJid || jidNormalizedUser(msg.key.remoteJid) !== group) {
				return false
			}

			const t = toNumber(msg.messageTimestamp)
			if (!t || t < oldest || t > now) {
				return false
			}

			// WA Web also skips own messages still waiting for the server ack. Baileys returns sent
			// messages as PENDING and many stores never update them, so only failures are skipped.
			if (msg.status === proto.WebMessageInfo.Status.ERROR) {
				return false
			}

			if (isExpiredDisappearingMessage(msg, now)) {
				return false
			}

			if (!isGroupHistoryShareableMessage(msg)) {
				return false
			}

			const dedupeKey = `${id}:${msg.key.participant || ''}:${msg.key.fromMe ? 1 : 0}`
			if (seen.has(dedupeKey)) {
				return false
			}

			seen.add(dedupeKey)
			return true
		})
		.sort((a, b) => toNumber(b.messageTimestamp) - toNumber(a.messageTimestamp))
		.slice(0, Math.max(0, Math.min(limit, GROUP_HISTORY_MESSAGE_COUNT_LIMIT)))
}

/** ABProp pinned_messages_m2_pin_max: how many current pins WA Web looks at */
export const GROUP_HISTORY_PIN_LIMIT = 1

/**
 * Picks the pinned messages WA Web adds as `outOfWindowPinnedMessages`
 * (WAWebRetrieveOutOfWindowPinsForBundle): of the most recent `limit` pins, those not
 * already in the bundle, older than the time window, of a shareable type and not media
 * (image, video, audio, voice note, video note, document, sticker).
 * `pinned` are the messages currently pinned in the group, most recently pinned first.
 */
export const selectOutOfWindowPinnedMessages = (
	groupJid: string,
	pinned: WAMessage[],
	inWindow: WAMessage[],
	{
		now = Math.floor(Date.now() / 1000),
		timeLimitSeconds = GROUP_HISTORY_TIME_LIMIT_SECONDS,
		limit = GROUP_HISTORY_PIN_LIMIT
	}: Omit<SelectGroupHistoryOptions, 'limit'> & { limit?: number } = {}
) => {
	const group = jidNormalizedUser(groupJid)
	const identity = (key: WAMessageKey) => `${key.id}:${key.fromMe ? 'me' : jidNormalizedUser(key.participant || '')}`
	const inWindowKeys = new Set(inWindow.map(msg => identity(msg.key)))
	const oldest = now - timeLimitSeconds
	return pinned.slice(0, limit).filter(msg => {
		if (!msg.key?.id || inWindowKeys.has(identity(msg.key)) || !msg.key.remoteJid) return false
		if (jidNormalizedUser(msg.key.remoteJid) !== group) return false
		const t = toNumber(msg.messageTimestamp)
		if (!t || t >= oldest) return false
		if (isExpiredDisappearingMessage(msg, now)) return false
		const content = normalizeMessageContent(msg.message)
		const isMedia = !!(
			content?.imageMessage ||
			content?.videoMessage ||
			content?.audioMessage ||
			content?.ptvMessage ||
			content?.documentMessage ||
			content?.stickerMessage
		)
		return !isMedia && isGroupHistoryShareableMessage(msg)
	})
}

/**
 * Groups poll add-option messages into `uncountedAssociatedMessageLists`, one list per poll,
 * with association type POLL_ADD_OPTION. Only options of polls in `shared` are kept.
 * Each message needs `pollAddOption` and `messageContextInfo.messageAssociation.parentMessageKey`.
 */
export const buildPollAddOptionLists = (
	shared: WAMessage[],
	pollAddOptions: WAMessage[],
	now = Math.floor(Date.now() / 1000)
): GroupHistoryAssociatedMessageList[] => {
	const sharedById = new Map<string, WAMessageKey[]>()
	for (const { key, message, participant } of shared) {
		const content = normalizeMessageContent(message)
		const isPoll = !!(
			content?.pollCreationMessage ||
			content?.pollCreationMessageV2 ||
			content?.pollCreationMessageV3 ||
			content?.pollCreationMessageV5 ||
			content?.pollCreationMessageV6
		)
		if (!key.id || !isPoll) continue
		// the key as toGroupHistoryWebMessageInfo writes it, so a list points at the poll the bundle carries
		const author = key.fromMe ? undefined : key.participant || participant || undefined
		const wireKey: WAMessageKey = {
			remoteJid: key.remoteJid,
			fromMe: !!key.fromMe,
			id: key.id,
			...(author ? { participant: author } : {})
		}
		const sameId = sharedById.get(key.id)
		if (sameId) sameId.push(wireKey)
		else sharedById.set(key.id, [wireKey])
	}

	/** the shared poll a child points at: same group, same ID and, when the ID is ambiguous, same author */
	const findParent = (child: WAMessage, parent: proto.IMessageKey) => {
		const candidates = (sharedById.get(parent.id!) || []).filter(
			key => !!key.remoteJid && !!child.key.remoteJid && areJidsSameUser(key.remoteJid, child.key.remoteJid)
		)
		const sameAuthor = (key: WAMessageKey) =>
			key.fromMe || parent.fromMe
				? !!key.fromMe === !!parent.fromMe
				: !!parent.participant && areJidsSameUser(key.participant || undefined, parent.participant)
		// a parent that names its author must match it; an ID-only parent may use the only candidate
		if (parent.fromMe || parent.participant) return candidates.find(sameAuthor)
		return candidates.length === 1 ? candidates[0] : undefined
	}

	const lists = new Map<string, GroupHistoryAssociatedMessageList>()
	for (const msg of pollAddOptions) {
		const parent = msg.message?.messageContextInfo?.messageAssociation?.parentMessageKey
		if (!msg.pollAddOption || !parent?.id || isExpiredDisappearingMessage(msg, now)) {
			continue
		}

		const poll = findParent(msg, parent)
		if (!poll) {
			continue
		}

		const listKey = `${poll.id}:${poll.fromMe ? 'me' : poll.participant || ''}`
		let list = lists.get(listKey)
		if (!list) {
			list = {
				messages: [],
				parentMessage: poll,
				associationType: POLL_ADD_OPTION_ASSOCIATION as proto.MessageAssociation.AssociationType
			}
			lists.set(listKey, list)
		}

		list.messages.push({ ...toGroupHistoryWebMessageInfo(msg), pollAddOption: msg.pollAddOption })
	}

	return [...lists.values()]
}

/**
 * Converts a stored message into the `WebMessageInfo` WA Web puts in a bundle.
 * Only the fields WAWebMessagePluginGenerateWebMessageInfo writes are kept, so
 * receipts and other local state are not shared.
 */
export const toGroupHistoryWebMessageInfo = (msg: WAMessage): proto.IWebMessageInfo => {
	const participant = msg.key.fromMe ? undefined : msg.key.participant || msg.participant || undefined
	const info: proto.IWebMessageInfo = {
		key: {
			remoteJid: msg.key.remoteJid,
			fromMe: !!msg.key.fromMe,
			id: msg.key.id,
			...(participant ? { participant } : {})
		},
		message: msg.message,
		messageTimestamp: msg.messageTimestamp,
		status: proto.WebMessageInfo.Status.PENDING,
		...(participant ? { participant } : {})
	}
	const optional: (keyof proto.IWebMessageInfo)[] = [
		'ephemeralStartTimestamp',
		'ephemeralDuration',
		'revokeMessageTimestamp',
		'reactions',
		'pollUpdates',
		'pinInChat',
		'eventResponses',
		'keepInChat',
		'messageSecret',
		'commentMetadata'
	]
	for (const field of optional) {
		const value = msg[field]
		if (value !== undefined && value !== null && !(Array.isArray(value) && !value.length)) {
			;(info as Record<string, unknown>)[field] = value
		}
	}

	if (msg.messageStubType === proto.WebMessageInfo.StubType.REVOKE) {
		info.messageStubType = msg.messageStubType
	}

	return info
}

/** WAWebMessageHistoryValidation.validateMessageHistoryBundle; throws a 400 Boom when invalid */
export const validateMessageHistoryBundle = (bundle: proto.Message.IMessageHistoryBundle) => {
	const fail = (reason: string) => {
		throw new Boom(`invalid message history bundle: ${reason}`, { statusCode: 400 })
	}

	if (bundle.mimetype !== GROUP_HISTORY_MIMETYPE) fail('mimetype')
	if (bundle.fileSha256?.length !== 32) fail('fileSha256')
	if (bundle.mediaKey?.length !== 32) fail('mediaKey')
	if (bundle.fileEncSha256?.length !== 32) fail('fileEncSha256')
	validateMessageHistoryMetadata(bundle.messageHistoryMetadata)
}

/** WAWebMessageHistoryValidation (shared by bundles and notices) */
export const validateMessageHistoryMetadata = (metadata: proto.Message.IMessageHistoryMetadata | null | undefined) => {
	if (!metadata) {
		throw new Boom('invalid message history: missing metadata', { statusCode: 400 })
	}

	if (!metadata.historyReceivers?.length) {
		throw new Boom('invalid message history: no historyReceivers', { statusCode: 400 })
	}

	if (metadata.oldestMessageTimestampInWindow === null || metadata.oldestMessageTimestampInWindow === undefined) {
		throw new Boom('invalid message history: missing oldest message timestamp', { statusCode: 400 })
	}

	if (!(toNumber(metadata.messageCount) > 0)) {
		throw new Boom('invalid message history: messageCount must be positive', { statusCode: 400 })
	}
}

/** a phone number, a LID and a group can have the same digits, which `areJidsSameUser` does not tell apart */
const addressKind = (jid: string) => {
	if (isPnUser(jid) || isHostedPnUser(jid) || jid.endsWith('@c.us')) return 'pn'
	return isLidUser(jid) || isHostedLidUser(jid) ? 'lid' : jidDecode(jid)?.server
}

const isSameAccount = (a: string, b: string) => areJidsSameUser(a, b) && addressKind(a) === addressKind(b)

/** whether one of my ids is in the bundle's historyReceivers */
export const isGroupHistoryReceiver = (
	metadata: proto.Message.IMessageHistoryMetadata | null | undefined,
	meIds: (string | undefined | null)[]
) => !!metadata?.historyReceivers?.some(jid => meIds.some(me => !!me && isSameAccount(jid, me)))

/** downloads, decrypts, inflates and decodes a bundle */
export const downloadGroupHistoryBundle = async (
	bundle: proto.Message.IMessageHistoryBundle,
	opts: MediaDownloadOptions = {}
): Promise<GroupHistory> => {
	validateMessageHistoryBundle(bundle)
	const stream = await downloadContentFromMessage(bundle, 'group-history', opts)
	const chunks: Buffer[] = []
	let size = 0
	for await (const chunk of stream) {
		size += (chunk as Buffer).length
		if (size > GROUP_HISTORY_MAX_DOWNLOAD_BYTES) {
			stream.destroy()
			throw new Boom('group history bundle exceeds the download size limit', { statusCode: 413 })
		}

		chunks.push(chunk as Buffer)
	}

	const compressed = Buffer.concat(chunks)
	const digest = createHash('sha256').update(compressed).digest()
	if (!digest.equals(Buffer.from(bundle.fileSha256!))) {
		throw new Boom('group history bundle fileSha256 mismatch', { statusCode: 400 })
	}

	return decodeGroupHistory(decompressGroupHistory(compressed))
}

export type ProcessGroupHistoryOptions = {
	/** my PN jid (`creds.me.id`) */
	meId: string
	/** my LID (`creds.me.lid`) */
	meLid?: string
	/** unix seconds, defaults to now */
	now?: number
}

/**
 * Turns a decoded bundle into messages of the group, the way WAWebGroupHistoryBundleProcessor does:
 * - the remote jid is always the bundle's group;
 * - a message the bundle sender sent (`fromMe` in the bundle) gets `participant` = bundle sender;
 * - other messages keep their participant and are `fromMe` when the participant is me;
 * - expired disappearing messages and messages older than twice the receiver window are dropped;
 * - each message gets `groupHistoryIndividualMessageInfo.bundleMessageKey` = the bundle's key.
 *
 * Messages, out-of-window pins, comments and the theme message are all returned.
 */
export const processGroupHistoryBundle = (
	bundleMessage: Pick<WAMessage, 'key' | 'participant'>,
	history: GroupHistory,
	{ meId, meLid, now = Math.floor(Date.now() / 1000) }: ProcessGroupHistoryOptions
): WAMessage[] => {
	const groupJid = bundleMessage.key.remoteJid
	if (!groupJid || !isJidGroup(groupJid)) {
		throw new Boom('group history bundle is not from a group', { statusCode: 400 })
	}

	const bundleSender = bundleMessage.key.participant || bundleMessage.participant
	if (!bundleSender) {
		throw new Boom('group history bundle has no sender', { statusCode: 400 })
	}

	const bundleKey: WAMessageKey = {
		remoteJid: groupJid,
		fromMe: !!bundleMessage.key.fromMe,
		id: bundleMessage.key.id,
		participant: bundleSender
	}

	const isMe = (jid: string) => areJidsSameUser(jid, meId) || (!!meLid && areJidsSameUser(jid, meLid))
	const seen = new Set<string>()
	const result: WAMessage[] = []
	const all: { m: GroupHistoryMessage; skipAgeCheck: boolean; listParent?: proto.IMessageKey }[] = [
		...history.messages.map(m => ({ m, skipAgeCheck: false })),
		...(history.outOfWindowPinnedMessages || []).map(m => ({ m, skipAgeCheck: true })),
		// WA Web does not read these two yet; they are imported like the other messages
		...(history.commentMessages || []).map(m => ({ m, skipAgeCheck: false })),
		...(history.themeMessage ? [{ m: history.themeMessage, skipAgeCheck: true }] : []),
		// WAWebGroupHistoryBundleProcessor reads only the poll add-option lists of uncountedAssociatedMessageLists
		...(history.uncountedAssociatedMessageLists || [])
			.filter(list => Number(list.associationType) === POLL_ADD_OPTION_ASSOCIATION)
			.flatMap(list =>
				list.messages
					.filter(m => !!m.pollAddOption)
					.map(m => ({ m, skipAgeCheck: false, listParent: list.parentMessage }))
			)
	]
	const translateKey = (key: proto.IMessageKey, participant: string | undefined): WAMessageKey | undefined => {
		if (!key.id) return undefined
		if (key.fromMe) return { remoteJid: groupJid, fromMe: false, id: key.id, participant: bundleSender }
		if (!participant) return undefined
		return { remoteJid: groupJid, fromMe: isMe(participant), id: key.id, participant }
	}

	/** an embedded key from the bundle sender's view, rewritten for me; kept as is when it names no author */
	const translateEmbeddedKey = (key: proto.IMessageKey): proto.IMessageKey =>
		translateKey(key, key.participant || undefined) || key
	/** keys of the messages imported so far, by ID; comments are read after the messages and pins */
	const importedById = new Map<string, WAMessageKey[]>()

	for (const { m, skipAgeCheck, listParent } of all) {
		const id = m.key?.id
		if (!id) {
			continue
		}

		let fromMe: boolean
		let participant: string | undefined
		if (m.key?.fromMe) {
			fromMe = false
			participant = bundleSender
		} else {
			participant = m.key?.participant || m.participant || undefined
			if (!participant) {
				continue
			}

			fromMe = isMe(participant)
		}

		const t = toNumber(m.messageTimestamp)
		if (isExpiredDisappearingMessage(m as WAMessage, now)) {
			continue
		}

		// a record without a timestamp cannot be placed in the window; only pins and the theme are exempt
		if (!skipAgeCheck && (!(t > 0) || t + 2 * GROUP_HISTORY_RECEIVER_TIME_LIMIT_SECONDS < now)) {
			continue
		}

		const dedupeKey = `${id}:${participant}`
		if (seen.has(dedupeKey)) {
			continue
		}

		seen.add(dedupeKey)
		const msg = m as WAMessage
		// WAWebGroupHistoryBundleProcessor rewrites an association's parent key the same way, with the child's author
		const association = msg.message?.messageContextInfo?.messageAssociation
		const parentKey = association?.parentMessageKey
			? translateKey(association.parentMessageKey, m.key?.fromMe ? bundleSender : participant)
			: undefined
		if (association && parentKey) {
			association.parentMessageKey = parentKey
		}

		// WA Web does not read these keys from a bundle yet; rewritten so they point at the imported parents
		const author = m.key?.fromMe ? bundleSender : participant
		const pollAddOption = (m as GroupHistoryMessage).pollAddOption
		const rawPollKey = pollAddOption?.pollCreationMessageKey
		// an ID-only poll key refers to the poll the list hangs off, which names the real author
		const pollKey = rawPollKey
			? rawPollKey.participant || rawPollKey.fromMe
				? translateKey(rawPollKey, rawPollKey.participant || undefined)
				: listParent && listParent.id === rawPollKey.id
					? translateKey(listParent, listParent.participant || author)
					: translateKey(rawPollKey, author)
			: undefined
		if (pollAddOption && pollKey) {
			pollAddOption.pollCreationMessageKey = pollKey
		}

		const rawCommentParent = msg.commentMetadata?.commentParentKey
		const commentParentKey = rawCommentParent
			? rawCommentParent.participant || rawCommentParent.fromMe
				? translateKey(rawCommentParent, rawCommentParent.participant || undefined)
				: // an ID-only parent is the bundled message with that ID, when exactly one has it
					(rawCommentParent.id && importedById.get(rawCommentParent.id)?.length === 1
						? importedById.get(rawCommentParent.id)![0]
						: undefined) || translateKey(rawCommentParent, author)
			: undefined
		if (msg.commentMetadata && commentParentKey) {
			msg.commentMetadata.commentParentKey = commentParentKey
		}

		// keys of votes, reactions, event responses and pins are relative to the bundle sender, as the message key is
		for (const update of msg.pollUpdates || []) {
			if (update.pollUpdateMessageKey) {
				update.pollUpdateMessageKey = translateEmbeddedKey(update.pollUpdateMessageKey)
			}
		}

		for (const reaction of msg.reactions || []) {
			if (reaction.key) {
				reaction.key = translateEmbeddedKey(reaction.key)
			}
		}

		for (const response of msg.eventResponses || []) {
			if (response.eventResponseMessageKey) {
				response.eventResponseMessageKey = translateEmbeddedKey(response.eventResponseMessageKey)
			}
		}

		if (msg.pinInChat?.key) {
			msg.pinInChat.key = translateEmbeddedKey(msg.pinInChat.key)
		}

		// targets inside the content are also relative to the bundle sender; imported messages skip the receive path
		const content = normalizeMessageContent(msg.message)
		if (content?.pollUpdateMessage?.pollCreationMessageKey) {
			content.pollUpdateMessage.pollCreationMessageKey = translateEmbeddedKey(
				content.pollUpdateMessage.pollCreationMessageKey
			)
		}

		if (content?.encEventResponseMessage?.eventCreationMessageKey) {
			content.encEventResponseMessage.eventCreationMessageKey = translateEmbeddedKey(
				content.encEventResponseMessage.eventCreationMessageKey
			)
		}

		msg.key = { remoteJid: groupJid, fromMe, id, participant }
		const sameId = importedById.get(id)
		if (sameId) sameId.push(msg.key)
		else importedById.set(id, [msg.key])
		msg.participant = participant
		msg.status = fromMe ? proto.WebMessageInfo.Status.SERVER_ACK : proto.WebMessageInfo.Status.READ
		msg.groupHistoryIndividualMessageInfo = {
			bundleMessageKey: bundleKey,
			editedAfterReceivedAsHistory: false
		}
		result.push(msg)
	}

	// newest first, as messaging-history.set delivers messages; pins, comments and lists are interleaved by time
	return result.sort((a, b) => toNumber(b.messageTimestamp) - toNumber(a.messageTimestamp))
}

/** version of the reporting tokens Baileys generates (ABProp rt_sender_reporting_token_version) */
const GROUP_HISTORY_REPORTING_TOKEN_VERSION = 2

/** one entry of a bundle's `<reporting>` node */
export type GroupHistoryReportingToken = {
	/** id of the bundled message */
	stanzaId: string
	/** 16-byte token, absent when the message has no reporting content */
	reportingToken?: Uint8Array
	version?: number
}

/** each bundled WebMessageInfo as raw bytes, in the order WA Web reads them (messages, lists, comments, pins) */
const listBundledMessageBytes = (encodedHistory: Uint8Array) => {
	const result: Uint8Array[] = []
	const comments: Uint8Array[] = []
	const pins: Uint8Array[] = []
	const lists: Uint8Array[] = []
	for (const { field, value } of readFields(encodedHistory)) {
		if (!(value instanceof Uint8Array)) continue
		if (field === 1) result.push(value)
		else if (field === 2) {
			for (const inner of readFields(value)) {
				if (inner.field === 1 && inner.value instanceof Uint8Array) lists.push(inner.value)
			}
		} else if (field === 3) comments.push(value)
		else if (field === 4) pins.push(value)
	}

	return [...result, ...lists, ...comments, ...pins]
}

/**
 * Reporting tokens for the messages of a bundle, as WAWebGroupHistoryReportingTokenGenerator builds them:
 * for each bundled message, HMAC-SHA256 (16 bytes) over its reporting content with a key derived from
 * the bundle's messageSecret, the bundled message id, my LID user jid and the group jid.
 * `encodedHistory` is the uncompressed `GroupHistory` exactly as it goes into the bundle.
 */
export const generateGroupHistoryReportingTokens = (
	encodedHistory: Uint8Array,
	bundleMessageSecret: Uint8Array,
	senderJid: string,
	groupJid: string
): GroupHistoryReportingToken[] => {
	const tokens: GroupHistoryReportingToken[] = []
	for (const infoBytes of listBundledMessageBytes(encodedHistory)) {
		let stanzaId: string | undefined
		let messageBytes: Uint8Array | undefined
		for (const { field, value } of readFields(infoBytes)) {
			if (field === 1 && value instanceof Uint8Array) {
				stanzaId = proto.MessageKey.decode(value).id || undefined
			} else if (field === 2 && value instanceof Uint8Array) {
				messageBytes = value
			}
		}

		if (!stanzaId) {
			continue
		}

		const content = messageBytes ? getReportingTokenContent(messageBytes) : null
		if (!content) {
			// WAWebGroupHistoryReportingTokenGenerator keeps the id without a token below version 3
			tokens.push({ stanzaId })
			continue
		}

		const key = getReportingTokenKey(bundleMessageSecret, stanzaId, senderJid, groupJid)
		tokens.push({
			stanzaId,
			reportingToken: createHmac('sha256', key).update(content).digest().subarray(0, 16),
			version: GROUP_HISTORY_REPORTING_TOKEN_VERSION
		})
	}

	return tokens
}

/** the `<reporting>` node of a bundle (WAWebGroupHistoryReportingTokenUtils.buildGroupHistoryReportingMessageStanza) */
export const buildGroupHistoryReportingNode = (tokens: GroupHistoryReportingToken[]): BinaryNode | undefined => {
	if (!tokens.length) {
		return undefined
	}

	return {
		tag: 'reporting',
		attrs: {},
		content: tokens.map(({ stanzaId, reportingToken, version }) => ({
			tag: 'message',
			attrs: { id: stanzaId },
			...(reportingToken && version
				? { content: [{ tag: 'reporting_token', attrs: { v: String(version) }, content: reportingToken }] }
				: {})
		}))
	}
}
