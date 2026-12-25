import { Boom } from '@hapi/boom'
import { randomBytes } from 'crypto'
import { proto } from 'protococktail'
import type { CommentOptions, EventEditOptions, EventResponseOptions, PollVoteOptions, WAMessageKey } from '../Types'
import { type BinaryNodeAttributes, isLidUser, jidNormalizedUser } from '../WABinary'
import { sha256 } from './crypto'
import { SECRET_ENC_TYPE } from './message-addon'
import { type AddonJidPair, type AddonUseCase, messageSecretCrypto } from './message-secret-crypto'
import { normalizeMessageContent } from './messages'

const { EventResponseType } = proto.Message.EventResponseMessage

const EVENT_RESPONSES = {
	going: EventResponseType.GOING,
	notGoing: EventResponseType.NOT_GOING,
	maybe: EventResponseType.MAYBE
} as const

/** Only the fields a key has on the wire; Baileys keys also carry JID alternates */
const toWireKey = ({ remoteJid, fromMe, id, participant }: WAMessageKey): proto.IMessageKey => ({
	remoteJid,
	fromMe: !!fromMe,
	id,
	...(participant ? { participant } : {})
})

const encryptAddon = (
	plaintext: Uint8Array,
	key: WAMessageKey,
	messageSecret: Uint8Array,
	{ originalSender, addonSender }: AddonJidPair,
	useCase: AddonUseCase
) => {
	if (!key.id) {
		throw new Boom(`${useCase} requires the ID of the message it answers`, { statusCode: 400 })
	}

	const encIv = randomBytes(12)
	const encPayload = messageSecretCrypto.encryptAddon(
		plaintext,
		messageSecret,
		encIv,
		key.id,
		{ originalSender: jidNormalizedUser(originalSender), addonSender: jidNormalizedUser(addonSender) },
		useCase
	)
	return { encPayload, encIv }
}

/**
 * Builds an encrypted poll vote. `sendMessage()` with `pollVote` does this for you, and finds the secret and the
 * JIDs.
 *
 * @param vote - the poll and the chosen options. No options removes your vote
 * @param messageSecret - the poll's `messageContextInfo.messageSecret`
 * @param jids - who made the poll, and who votes
 * @returns the message content
 * @throws `Boom` 400 if an option is invalid
 */
export const buildPollVoteMessage = (
	{ key, selectedOptions }: Pick<PollVoteOptions, 'key' | 'selectedOptions'>,
	messageSecret: Uint8Array,
	jids: AddonJidPair
): proto.IMessage => {
	if (!Array.isArray(selectedOptions)) {
		throw new Boom('pollVote.selectedOptions must be an array; pass an empty one to remove the vote', {
			statusCode: 400
		})
	}

	const hashes = new Map<string, Uint8Array>()
	for (const option of selectedOptions) {
		if (typeof option === 'string' ? !option : option?.length !== 32) {
			throw new Boom('Each poll vote option must be an option name or its 32 byte hash', { statusCode: 400 })
		}

		const hash = typeof option === 'string' ? sha256(Buffer.from(option)) : option
		hashes.set(Buffer.from(hash).toString('base64'), hash)
	}

	const plaintext = proto.Message.PollVoteMessage.encode({ selectedOptions: [...hashes.values()] }).finish()
	return {
		pollUpdateMessage: {
			pollCreationMessageKey: toWireKey(key),
			vote: encryptAddon(plaintext, key, messageSecret, jids, 'Poll Vote'),
			senderTimestampMs: Date.now()
		}
	}
}

/**
 * Builds an encrypted answer to an event. `sendMessage()` with `eventResponse` does this for you, and finds the
 * secret and the JIDs.
 *
 * @param answer - the event and your answer
 * @param messageSecret - the event's `messageContextInfo.messageSecret`
 * @param jids - who made the event, and who answers
 * @returns the message content
 * @throws `Boom` 400 if the answer is invalid
 */
export const buildEventResponseMessage = (
	{ key, response, extraGuestCount }: Pick<EventResponseOptions, 'key' | 'response' | 'extraGuestCount'>,
	messageSecret: Uint8Array,
	jids: AddonJidPair
): proto.IMessage => {
	if (!Object.prototype.hasOwnProperty.call(EVENT_RESPONSES, response)) {
		throw new Boom('eventResponse.response must be going, notGoing or maybe', { statusCode: 400 })
	}

	if (extraGuestCount !== undefined && (!Number.isInteger(extraGuestCount) || extraGuestCount < 0)) {
		throw new Boom('eventResponse.extraGuestCount must be a whole number, 0 or more', { statusCode: 400 })
	}

	const plaintext = proto.Message.EventResponseMessage.encode({
		response: EVENT_RESPONSES[response],
		timestampMs: Date.now(),
		extraGuestCount
	}).finish()
	return {
		encEventResponseMessage: {
			eventCreationMessageKey: toWireKey(key),
			...encryptAddon(plaintext, key, messageSecret, jids, 'Event Response')
		}
	}
}

/**
 * Builds an encrypted change to an event, or cancels it. `sendMessage()` with `eventEdit` does this for you, and
 * finds the secret and the JIDs.
 *
 * @param options - the event and what to change
 * @param messageSecret - the event's `messageContextInfo.messageSecret`
 * @param jids - who made the event, and who changes it
 * @returns the message content
 * @throws `Boom` 400 if a value is invalid
 */
export const buildEventEditMessage = (
	options: Pick<
		EventEditOptions,
		| 'key'
		| 'name'
		| 'description'
		| 'startDate'
		| 'endDate'
		| 'location'
		| 'joinLink'
		| 'isCancelled'
		| 'isScheduleCall'
		| 'extraGuestsAllowed'
		| 'reminderOffsetSec'
	>,
	messageSecret: Uint8Array,
	jids: AddonJidPair
): proto.IMessage => {
	const name = options.name?.trim()
	if (!name) {
		throw new Boom('eventEdit.name is required', { statusCode: 400 })
	}

	const startTime = Math.floor(options.startDate.getTime() / 1000)
	const endTime = options.endDate ? Math.floor(options.endDate.getTime() / 1000) : undefined
	// a cancellation repeats the dates the event already has
	if (!options.isCancelled && endTime !== undefined && endTime < startTime) {
		throw new Boom('eventEdit.endDate cannot be before startDate', { statusCode: 400 })
	}

	if (
		options.reminderOffsetSec !== undefined &&
		(!Number.isInteger(options.reminderOffsetSec) || options.reminderOffsetSec < 0)
	) {
		throw new Boom('eventEdit.reminderOffsetSec must be a whole number of seconds, 0 or more', { statusCode: 400 })
	}

	const wireKey = toWireKey(options.key)
	const eventMessage: proto.Message.IEventMessage = {
		name,
		description: options.description,
		startTime,
		endTime,
		isCanceled: options.isCancelled ?? false,
		location: options.location,
		joinLink: options.joinLink,
		extraGuestsAllowed: options.extraGuestsAllowed,
		...(options.isScheduleCall !== undefined ? { isScheduleCall: options.isScheduleCall } : {}),
		...(options.reminderOffsetSec !== undefined
			? { hasReminder: true, reminderOffsetSec: options.reminderOffsetSec }
			: {})
	}

	const plaintext = proto.Message.encode({
		protocolMessage: {
			key: wireKey,
			type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
			timestampMs: Date.now(),
			editedMessage: { eventMessage }
		}
	}).finish()

	return {
		secretEncryptedMessage: {
			targetMessageKey: wireKey,
			...encryptAddon(plaintext, options.key, messageSecret, jids, 'Event Edit'),
			secretEncType: proto.Message.SecretEncryptedMessage.SecretEncType.EVENT_EDIT
		}
	}
}

/**
 * Builds an encrypted comment on a post of an announcement group. `sendMessage()` with `comment` does this for you,
 * and finds the secret and the JIDs.
 *
 * @param comment - the post and the text of the comment
 * @param messageSecret - the post's `messageContextInfo.messageSecret`
 * @param jids - who wrote the post, and who comments
 * @returns the message content
 * @throws `Boom` 400 if the comment has no text
 */
export const buildCommentMessage = (
	{ key, text }: CommentOptions,
	messageSecret: Uint8Array,
	jids: AddonJidPair
): proto.IMessage => {
	if (typeof text !== 'string' || !text.trim()) {
		throw new Boom('comment requires a text', { statusCode: 400 })
	}

	// reactions to the comment use its own secret, which only travels inside the encrypted part
	const plaintext = proto.Message.encode({
		conversation: text,
		messageContextInfo: { messageSecret: randomBytes(32) }
	}).finish()
	return {
		encCommentMessage: {
			// the author is always named, so the stanza of a resend can name them too
			targetMessageKey: toWireKey({ ...key, participant: jidNormalizedUser(jids.originalSender) }),
			...encryptAddon(plaintext, key, messageSecret, jids, 'Enc Comment')
		}
	}
}

/**
 * The `<meta>` attributes of a vote, comment, event, event answer, event edit, poll edit or event invite. Read from the message
 * itself, so a retry that resends the stored message is marked like the first send.
 *
 * @param message - the message
 * @returns the attributes, or `undefined` if the message needs none
 */
export const getAddonMetaAttrs = (message: proto.IMessage | null | undefined): BinaryNodeAttributes | undefined => {
	const content = normalizeMessageContent(message)
	if (content?.pollUpdateMessage?.vote) {
		// WA Web only sends content_type for statuses (WAWebSendMsgMetaNode), phones send it for every vote
		return { polltype: 'vote', content_type: 'add_on' }
	}

	if (content?.eventMessage) {
		return { event_type: 'creation' }
	}

	if (content?.encEventResponseMessage) {
		return { event_type: 'response' }
	}

	const commentTarget = content?.encCommentMessage?.targetMessageKey
	if (commentTarget?.id) {
		// WAWebE2EProtoUtils.extractCommentTargetIdAndSenderLid: the author is only named by LID
		const author = commentTarget.participant ?? undefined
		return { thread_msg_id: commentTarget.id, ...(isLidUser(author) ? { thread_msg_sender_jid: author! } : {}) }
	}

	if (Number(content?.secretEncryptedMessage?.secretEncType) === SECRET_ENC_TYPE.EVENT_EDIT) {
		return { event_type: 'edit' }
	}

	if (Number(content?.secretEncryptedMessage?.secretEncType) === SECRET_ENC_TYPE.POLL_EDIT) {
		return { polltype: 'edit' }
	}

	if (content?.eventInviteMessage) {
		return { context_source: 'event_invitation' }
	}

	return undefined
}
