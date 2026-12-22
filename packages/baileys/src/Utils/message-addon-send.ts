import { Boom } from '@hapi/boom'
import { randomBytes } from 'crypto'
import { proto } from 'protococktail'
import type { EventResponseOptions, PollVoteOptions, WAMessageKey } from '../Types'
import { type BinaryNodeAttributes, jidNormalizedUser } from '../WABinary'
import { sha256 } from './crypto'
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
 * Build an encrypted poll vote. `sendMessage` with `pollVote` does this for you, and
 * finds the poll's secret and the JIDs.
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
 * Build an encrypted answer to an event. `sendMessage` with `eventResponse` does this
 * for you, and finds the event's secret and the JIDs.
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
 * The `<meta>` attributes of a vote or an event answer. Read from the message itself, so
 * a retry that resends the stored message is marked like the first send.
 */
export const getAddonMetaAttrs = (message: proto.IMessage | null | undefined): BinaryNodeAttributes | undefined => {
	const content = normalizeMessageContent(message)
	if (content?.pollUpdateMessage?.vote) {
		// WA Web only sends content_type for statuses (WAWebSendMsgMetaNode), phones send it for every vote
		return { polltype: 'vote', content_type: 'add_on' }
	}

	return content?.encEventResponseMessage ? { event_type: 'response' } : undefined
}
