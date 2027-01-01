import { Boom } from '@hapi/boom'
import { setTimeout as wait } from 'node:timers/promises'
import { proto } from 'protococktail'
import type {
	AuthenticationCreds,
	BaileysEventEmitter,
	CacheStore,
	Chat,
	CoreEventSink,
	GroupMetadata,
	GroupParticipant,
	LIDMapping,
	MessageUpsertType,
	ParticipantAction,
	RequestJoinAction,
	RequestJoinMethod,
	SignalKeyStoreWithTransaction,
	SignalRepositoryWithLIDStore,
	SocketConfig,
	WAMessage,
	WAMessageKey
} from '../Types'
import { WAMessageStubType } from '../Types'
import { getContentType, getPollCreationMessage, getStickerReaction, normalizeMessageContent } from '../Utils/messages'
import {
	areJidsSameUser,
	isHostedLidUser,
	isHostedPnUser,
	isJidBroadcast,
	isJidGroup,
	isJidNewsletter,
	isJidStatusBroadcast,
	isLidUser,
	isPnUser,
	jidDecode,
	jidEncode,
	jidNormalizedUser
} from '../WABinary'
import { newestAppStateSyncKeyId, storeAppStateSyncKey } from './app-state'
import { getChatThemeChange } from './chat-theme'
import { describeError } from './describe-error'
import { getFirstSync } from './first-sync-settings'
import { toNumber } from './generics'
import { readHistoryWithSalt } from './history'
import type { ILogger } from './logger'
import { publishHistoryMemberLabels, publishMemberLabel, rememberMemberLabel } from './member-label'
import { decryptMessageAddon, getMessageAddonKind, makeAddonParentLookup, SECRET_ENC_TYPE } from './message-addon'
import { claimInboundMessage } from './message-claim'
import { stringifyMessageIdentity } from './message-identity'
import { messageSecretCrypto } from './message-secret-crypto'
import type { MessageSecretStore } from './message-secret-store'
import type { HistoryChunk } from './pending-history'
import { buildMergedTcTokenIndexWrite, resolveTcTokenJid } from './tc-token-utils'

type ProcessMessageContext = {
	shouldProcessHistoryMsg: boolean
	placeholderResendCache?: CacheStore
	/**
	 * Optional cache used to dedupe redelivered messages. When supplied
	 * with a (msgId, chat, sender) key set, `processMessage` short-circuits a second
	 * processing pass — preventing double `messages.upsert` emission, double
	 * history-record append, double `migrateSession`, and double tc-token
	 * index writes.
	 *
	 * Callers should pre-populate this cache (typically a `NodeCache` with a
	 * TTL longer than typical retry windows but shorter than minutes) on the
	 * receive pipeline. Pass `undefined` to opt out (legacy behavior).
	 */
	processedMessageCache?: CacheStore
	/** key that the caller already claimed, processMessage then skips its own claim and releases this key when it fails */
	claimedKey?: string
	creds: AuthenticationCreds
	keyStore: SignalKeyStoreWithTransaction
	ev: CoreEventSink
	logger?: ILogger
	options: RequestInit
	signalRepository: SignalRepositoryWithLIDStore
	getMessage: SocketConfig['getMessage']
	/** Checks messages the phone resends, which don't go through the receive handler. */
	isBlockedNonAdminMessage?: (message: WAMessage) => Promise<boolean>
	/**
	 * Optional getter for the per-socket `media_conn` CDN host. When
	 * provided, history-sync downloads route through it; otherwise they
	 * fall back to `DEF_MEDIA_HOST` and may 400 in regions WhatsApp
	 * shards to a non-default CDN.
	 */
	getMediaHost?: () => string
	/** upsert type of the message being processed; decrypted comments are upserted with it */
	upsertType?: MessageUpsertType
	/**
	 * Where message secrets are stored. When set, the secret of the processed
	 * message and of history sync messages is stored, and addons look their
	 * parent up here before `getMessage`.
	 */
	messageSecretStore?: MessageSecretStore
	/** Set for a history chunk whose notification is kept until it is finished. Otherwise it counts as processed at once. */
	historyChunk?: HistoryChunk
}

/** The key of the message that an edit or a delete changes. That one may come from another device. */
const getChangedMessageKey = (key: WAMessageKey, id: string | null | undefined): WAMessageKey => {
	const changed = { ...key, id }
	delete changed.device
	return changed
}

/**
 * The revoked message's key from our side. The revoke carries it from the
 * revoker's side: an admin revoke names the original sender as participant,
 * otherwise the revoker is the sender.
 */
const getRevokedMessageKey = (
	revokeKey: WAMessageKey,
	targetKey: proto.IMessageKey,
	{ me }: Pick<AuthenticationCreds, 'me'>
): WAMessageKey => {
	const sender = targetKey.participant
	if (sender && !areJidsSameUser(sender, revokeKey.participant || revokeKey.remoteJid!)) {
		const isMe = areJidsSameUser(sender, me?.id) || (!!me?.lid && areJidsSameUser(sender, me.lid))
		return { remoteJid: revokeKey.remoteJid, id: targetKey.id, fromMe: isMe, participant: sender }
	}

	return getChangedMessageKey(revokeKey, targetKey.id)
}

const REAL_MSG_STUB_TYPES = new Set([
	WAMessageStubType.CALL_MISSED_GROUP_VIDEO,
	WAMessageStubType.CALL_MISSED_GROUP_VOICE,
	WAMessageStubType.CALL_MISSED_VIDEO,
	WAMessageStubType.CALL_MISSED_VOICE
])

const REAL_MSG_REQ_ME_STUB_TYPES = new Set([WAMessageStubType.GROUP_PARTICIPANT_ADD])

async function storeTcTokensFromHistorySync(
	chats: Chat[],
	signalRepository: SignalRepositoryWithLIDStore,
	keyStore: SignalKeyStoreWithTransaction,
	logger?: ILogger,
	chunk?: HistoryChunk
) {
	const { lidMapping } = signalRepository
	const candidates: { storageJid: string; token: Buffer; ts: number; senderTs?: number }[] = []
	for (const chat of chats) {
		const ts = chat.tcTokenTimestamp ? toNumber(chat.tcTokenTimestamp) : 0
		if (chat.tcToken?.length && ts > 0) {
			candidates.push({
				storageJid: jidNormalizedUser(chat.id!),
				token: Buffer.from(chat.tcToken),
				ts,
				senderTs: chat.tcTokenSenderTimestamp ? toNumber(chat.tcTokenSenderTimestamp) : undefined
			})
		}
	}

	if (!candidates.length) {
		return
	}

	// one lookup for all chats; if it fails, the app must still get this part of the history
	await lidMapping
		.getLIDsForPNs(candidates.map(c => c.storageJid))
		.catch(err => logger?.warn({ err: describeError(err) }, 'failed to look up the LIDs of chats from history sync'))
	const getLIDForPN = (pn: string) => lidMapping.getLIDForPN(pn, { useUSync: false })
	for (const c of candidates) {
		c.storageJid = await resolveTcTokenJid(c.storageJid, getLIDForPN)
	}

	const jids = [...new Set(candidates.map(c => c.storageJid))]
	const existing = await keyStore.get('tctoken', jids)
	const entries: Record<string, { token: Buffer; timestamp?: string; senderTimestamp?: number }> = {}

	for (const c of candidates) {
		const existingEntry = entries[c.storageJid] ?? existing[c.storageJid]
		const existingTs = existingEntry?.timestamp ? Number(existingEntry.timestamp) : 0
		if (existingTs > 0 && existingTs >= c.ts) {
			continue
		}

		entries[c.storageJid] = {
			...existingEntry,
			token: c.token,
			timestamp: String(c.ts),
			...(c.senderTs !== undefined ? { senderTimestamp: c.senderTs } : {})
		}
	}

	if (Object.keys(entries).length) {
		logger?.debug({ count: Object.keys(entries).length }, 'storing tctokens from history sync')
		try {
			// Include updated __index so cross-session pruning picks these JIDs up.
			const indexWrite = await buildMergedTcTokenIndexWrite(keyStore, Object.keys(entries))
			chunk?.assertActive()
			// a copy of an object with a thousand keys takes megabytes
			await keyStore.set({ tctoken: Object.assign(entries, indexWrite) })
		} catch (err) {
			logger?.warn({ err: describeError(err) }, 'failed to store tctokens from history sync')
		}
	}
}

/**
 * Makes the JIDs in a received message uniform: removes device numbers, and corrects the keys in reactions and
 * votes to your point of view. Changes the message itself.
 *
 * @param message - the message
 * @param meId - your own JID
 * @param meLid - your own LID
 */
export const cleanMessage = (message: WAMessage, meId: string, meLid: string) => {
	// ensure remoteJid and participant doesn't have device or agent in it
	if (isHostedPnUser(message.key.remoteJid!) || isHostedLidUser(message.key.remoteJid!)) {
		message.key.remoteJid = jidEncode(
			jidDecode(message.key?.remoteJid!)?.user!,
			isHostedPnUser(message.key.remoteJid!) ? 's.whatsapp.net' : 'lid'
		)
	} else {
		message.key.remoteJid = jidNormalizedUser(message.key.remoteJid!)
	}

	if (isHostedPnUser(message.key.participant!) || isHostedLidUser(message.key.participant!)) {
		message.key.participant = jidEncode(
			jidDecode(message.key.participant!)?.user!,
			isHostedPnUser(message.key.participant!) ? 's.whatsapp.net' : 'lid'
		)
	} else {
		message.key.participant = jidNormalizedUser(message.key.participant!)
	}

	const content = normalizeMessageContent(message.message)
	// if the message has a reaction, ensure fromMe & remoteJid are from our perspective
	if (content?.reactionMessage) {
		normaliseKey(content.reactionMessage.key!)
	}

	if (content?.pollUpdateMessage) {
		normaliseKey(content.pollUpdateMessage.pollCreationMessageKey!)
	}

	// the other message-secret addons carry their parent key from the sender's perspective too
	const addonTargetKey =
		content?.encReactionMessage?.targetMessageKey ||
		content?.encCommentMessage?.targetMessageKey ||
		content?.encEventResponseMessage?.eventCreationMessageKey ||
		content?.secretEncryptedMessage?.targetMessageKey
	if (addonTargetKey) {
		normaliseKey(addonTargetKey)
	}

	const stickerReaction = getStickerReaction(message.message)
	if (stickerReaction) {
		normaliseKey(stickerReaction.key)
	}

	function normaliseKey(msgKey: WAMessageKey) {
		// if the reaction is from another user
		// we've to correctly map the key to this user's perspective
		if (!message.key.fromMe) {
			// if the sender believed the message being reacted to is not from them
			// we've to correct the key to be from them, or some other participant
			const author = msgKey.participant || msgKey.remoteJid!
			// a phone number and a LID can have the same digits, so compare with our own JID of the same kind
			msgKey.fromMe = !msgKey.fromMe
				? areJidsSameUser(author, isLidUser(author) || isHostedLidUser(author) ? meLid : meId)
				: // if the message being reacted to, was from them
					// fromMe automatically becomes false
					false
			// set the remoteJid to being the same as the chat the message came from
			// TODO: investigate inconsistencies
			msgKey.remoteJid = message.key.remoteJid
			// set participant of the message
			msgKey.participant = msgKey.participant || message.key.participant
		}
	}
}

/**
 * Tells whether a message shows up in the chat, unlike reactions, poll votes and technical messages.
 *
 * @param message - the message
 * @returns whether it does
 */
export const isRealMessage = (message: WAMessage) => {
	const normalizedContent = normalizeMessageContent(message.message)
	const hasSomeContent = !!getContentType(normalizedContent)
	return (
		(!!normalizedContent ||
			REAL_MSG_STUB_TYPES.has(message.messageStubType!) ||
			REAL_MSG_REQ_ME_STUB_TYPES.has(message.messageStubType!)) &&
		hasSomeContent &&
		!normalizedContent?.protocolMessage &&
		!normalizedContent?.reactionMessage &&
		!normalizedContent?.pollUpdateMessage &&
		Number(normalizedContent?.secretEncryptedMessage?.secretEncType) !== SECRET_ENC_TYPE.POLL_ADD_OPTION
	)
}

/**
 * Tells whether a message counts as unread.
 *
 * @param message - the message
 * @returns `true` for other people's messages, except notices such as "joined the group"
 */
export const shouldIncrementChatUnread = (message: WAMessage) => !message.key.fromMe && !message.messageStubType

/**
 * Finds the chat a message belongs to: `remoteJid`, or the sender if they sent it through a broadcast list.
 *
 * @param key - the message's key
 * @returns the chat's JID
 * @throws `Boom` if the key is incomplete
 */
export const getChatId = ({ remoteJid, participant, fromMe }: WAMessageKey): string => {
	if (!remoteJid) {
		throw new Boom('Cannot derive chat id: message key is missing remoteJid', {
			data: { remoteJid, participant, fromMe }
		})
	}

	if (isJidBroadcast(remoteJid) && !isJidStatusBroadcast(remoteJid) && !fromMe) {
		if (!participant) {
			throw new Boom('Cannot derive chat id: broadcast message key is missing participant', {
				data: { remoteJid, fromMe }
			})
		}

		return participant
	}

	return remoteJid
}

type PollContext = {
	/** normalised jid of the person that created the poll */
	pollCreatorJid: string
	/** ID of the poll creation message */
	pollMsgId: string
	/** poll creation message enc key */
	pollEncKey: Uint8Array
	/** jid of the person that voted */
	voterJid: string
}

type EventContext = {
	/** normalised jid of the person that created the event */
	eventCreatorJid: string
	/** ID of the event creation message */
	eventMsgId: string
	/** event creation message enc key */
	eventEncKey: Uint8Array
	/** jid of the person that responded */
	responderJid: string
}

/**
 * Decrypt a poll vote
 * @param vote encrypted vote
 * @param ctx additional info about the poll required for decryption
 * @returns list of SHA256 options
 *
 * Votes are decrypted on receive now; `decryptMessageAddon` also tries every LID/PN form
 */
export function decryptPollVote(
	{ encPayload, encIv }: proto.Message.IPollEncValue,
	{ pollCreatorJid, pollMsgId, pollEncKey, voterJid }: PollContext
) {
	const { plaintext } = messageSecretCrypto.decryptAddon(
		encPayload!,
		encIv!,
		pollEncKey,
		pollMsgId,
		[{ originalSender: pollCreatorJid, addonSender: voterJid }],
		'Poll Vote'
	)
	return proto.Message.PollVoteMessage.decode(plaintext)
}

/**
 * Decrypt an event response
 * @param response encrypted event response
 * @param ctx additional info about the event required for decryption
 * @returns event response message
 *
 * Answers are decrypted on receive now; `decryptMessageAddon` also tries every LID/PN form
 */
export function decryptEventResponse(
	{ encPayload, encIv }: proto.Message.IPollEncValue,
	{ eventCreatorJid, eventMsgId, eventEncKey, responderJid }: EventContext
) {
	const { plaintext } = messageSecretCrypto.decryptAddon(
		encPayload!,
		encIv!,
		eventEncKey,
		eventMsgId,
		[{ originalSender: eventCreatorJid, addonSender: responderJid }],
		'Event Response'
	)
	return proto.Message.EventResponseMessage.decode(plaintext)
}

/** Resolve a stored parent message under its key or its LID/PN alternate */
const getAddonParentMessage = async (
	targetKey: WAMessageKey,
	getMessage: SocketConfig['getMessage'],
	lidMapping: SignalRepositoryWithLIDStore['lidMapping'],
	logger?: ILogger
) => {
	const primary = await getMessage(targetKey).catch(() => undefined)
	if (primary) {
		return primary
	}

	const field = isJidGroup(targetKey.remoteJid!) ? 'participant' : 'remoteJid'
	const altField = field === 'participant' ? 'participantAlt' : 'remoteJidAlt'
	let alt = targetKey[altField] ?? undefined
	const fieldValue = targetKey[field]
	if (!alt && fieldValue) {
		const jid = fieldValue
		const decoded = jidDecode(jid)
		const plain = decoded
			? isHostedLidUser(jid)
				? jidEncode(decoded.user, 'lid')
				: isHostedPnUser(jid)
					? jidEncode(decoded.user, 's.whatsapp.net')
					: jidNormalizedUser(jid)
			: ''
		try {
			alt =
				(isLidUser(plain)
					? await lidMapping.getPNForLID(plain)
					: isPnUser(plain)
						? await lidMapping.getLIDForPN(plain)
						: undefined) ?? undefined
		} catch (err) {
			logger?.debug({ err: describeError(err), jid: plain }, 'poll add-option: LID/PN lookup failed')
		}
	}

	return alt ? getMessage({ ...targetKey, [field]: jidNormalizedUser(alt) }).catch(() => undefined) : undefined
}

/** Whether two user JIDs refer to the same person, accounting for LID/PN pairs */
const isSamePollActor = async (
	original: string,
	addonForms: (string | null | undefined)[],
	me: AuthenticationCreds['me'],
	lidMapping: SignalRepositoryWithLIDStore['lidMapping']
) => {
	const isAddon = (jid: string) => addonForms.some(form => !!form && areJidsSameUser(jid, form))
	if (isAddon(original)) {
		return true
	}

	const isMe = (jid: string) => (!!me?.id && areJidsSameUser(jid, me.id)) || (!!me?.lid && areJidsSameUser(jid, me.lid))
	if (isMe(original) && addonForms.some(form => !!form && isMe(form))) {
		return true
	}

	const plainOriginal = jidNormalizedUser(original)
	try {
		const alt = isLidUser(plainOriginal)
			? await lidMapping.getPNForLID(plainOriginal)
			: isPnUser(plainOriginal)
				? await lidMapping.getLIDForPN(plainOriginal)
				: undefined
		return !!alt && isAddon(alt)
	} catch {
		return false
	}
}

/** Decrypt a received addon and surface it through the events apps already handle */
async function processMessageAddon(
	message: WAMessage,
	{
		ev,
		creds,
		signalRepository,
		getMessage,
		logger,
		upsertType,
		messageSecretStore
	}: Pick<
		ProcessMessageContext,
		'ev' | 'creds' | 'signalRepository' | 'getMessage' | 'logger' | 'upsertType' | 'messageSecretStore'
	>
) {
	const result = await decryptMessageAddon(
		{ key: message.key, message: message.message, messageTimestamp: message.messageTimestamp },
		{
			me: { id: creds.me!.id, lid: creds.me!.lid },
			getParent: makeAddonParentLookup(getMessage),
			getStoredParent: messageSecretStore && (key => messageSecretStore.get(key)),
			lidMapping: signalRepository.lidMapping,
			logger
		}
	)

	if (!result.ok) {
		const quiet = result.reason === 'parent-missing' || result.reason === 'secret-missing'
		// a poll addition whose parent/secret has not landed yet is retryable:
		// the caller rolls back the idempotency marker so a redelivery can
		// deliver it once the parent is available, instead of losing it
		if (quiet && result.kind === 'pollAddOption') {
			logger?.debug(
				{ key: message.key, reason: result.reason },
				'poll add-option parent not available yet, will retry on redelivery'
			)
			return false
		}

		logger?.[quiet ? 'debug' : 'warn'](
			{ key: message.key, kind: result.kind, reason: result.reason, targetKey: result.targetKey, err: result.error },
			'could not decrypt message addon'
		)
		return
	}

	const content = normalizeMessageContent(message.message)
	switch (result.kind) {
		case 'pollVote':
			ev.emit('messages.update', [
				{
					key: result.targetKey,
					update: {
						pollUpdates: [
							{
								pollUpdateMessageKey: message.key,
								vote: result.message,
								// stays unset when the envelope has no time: 0 would read as older than any stored vote
								senderTimestampMs: content?.pollUpdateMessage?.senderTimestampMs
									? toNumber(content.pollUpdateMessage.senderTimestampMs)
									: undefined
							}
						]
					}
				}
			])
			break
		case 'eventResponse': {
			// same shape this event has always carried
			const eventResponse = {
				eventResponseMessageKey: message.key,
				senderTimestampMs: result.message.timestampMs!,
				response: result.message
			}
			ev.emit('messages.update', [{ key: result.targetKey, update: { eventResponses: [eventResponse] } }])
			break
		}

		case 'encReaction':
			ev.emit('messages.reaction', [{ key: result.targetKey, reaction: { ...result.message, key: message.key } }])
			break
		case 'eventEdit':
		case 'messageEdit':
		case 'pollEdit': {
			const edit = result.message.protocolMessage
			if (!edit?.editedMessage) {
				logger?.warn({ key: message.key, kind: result.kind }, 'decrypted edit carries no edited message')
				break
			}

			ev.emit('messages.update', [
				{
					key: getChangedMessageKey(message.key, result.targetKey.id),
					update: {
						message: { editedMessage: { message: edit.editedMessage } },
						messageTimestamp: edit.timestampMs
							? Math.floor(toNumber(edit.timestampMs) / 1000)
							: message.messageTimestamp,
						...(edit.timestampMs ? { editTimestampMs: toNumber(edit.timestampMs) } : {})
					}
				}
			])
			break
		}

		case 'encComment': {
			const comment = { ...message, message: result.message, commentMetadata: { commentParentKey: result.targetKey } }
			// a comment's own secret is inside the encrypted payload, so the envelope did not carry it
			messageSecretStore?.rememberMessages([comment])
			ev.emit('messages.upsert', { messages: [comment], type: upsertType ?? 'notify' })
			break
		}

		case 'pollAddOption': {
			const pollAddOption = result.message.pollAddOptionMessage
			if (!pollAddOption?.addOption?.optionName) {
				logger?.warn({ key: message.key }, 'decrypted poll add-option carries no option')
				break
			}

			// WAWebProcessEncryptedPollAddOptionMsgs: when the parent poll is visible
			// (under its key or LID/PN alternate), it must be a poll, and non-creators
			// may add options only when allowAddOption is true; the poll creator may always add.
			// A secret-only parent stays unverified and is emitted as before.
			const parent = await getAddonParentMessage(result.targetKey, getMessage, signalRepository.lidMapping, logger)
			if (parent) {
				const creation = getPollCreationMessage(parent)
				if (!creation) {
					logger?.warn(
						{ key: message.key, targetKey: result.targetKey },
						'dropping poll add-option: parent is not a poll'
					)
					break
				}

				const creatorAdded =
					(!!result.targetKey.fromMe && !!message.key.fromMe) ||
					(await isSamePollActor(
						result.usedJids.original,
						[result.usedJids.addon, message.key.participant, message.key.participantAlt],
						creds.me,
						signalRepository.lidMapping
					))
				if (creation.allowAddOption !== true && !creatorAdded) {
					logger?.warn(
						{ key: message.key, targetKey: result.targetKey },
						'dropping poll add-option: parent poll does not allow additions'
					)
					break
				}
			}

			ev.emit('messages.update', [
				{
					key: result.targetKey,
					update: {
						pollAddOption: {
							pollCreationMessageKey: result.targetKey,
							// protobuf IOption carries nullable strings and a Long
							// timestamp; the public event type permits neither
							addOption: {
								optionName: pollAddOption.addOption.optionName,
								optionHash: pollAddOption.addOption.optionHash ?? undefined,
								optionDatetime: pollAddOption.addOption.optionDatetime
									? toNumber(pollAddOption.addOption.optionDatetime)
									: undefined
							},
							metadata: pollAddOption.metadata
								? {
										pollNameHash: pollAddOption.metadata.pollNameHash ?? undefined,
										lastEditStanzaId: pollAddOption.metadata.lastEditStanzaId ?? undefined
									}
								: undefined
						}
					}
				}
			])
			break
		}

		default:
			logger?.debug({ key: message.key, kind: result.kind }, 'decrypted message addon has no event mapping')
	}

	return true
}

/** Publish the tag a group member set or removed, whether the message came directly or from the primary phone */
const emitMemberTag = ({ key, message, messageTimestamp }: WAMessage, ev: CoreEventSink) => {
	const protocolMsg = normalizeMessageContent(message)?.protocolMessage
	// an empty label means the member removed their tag (WA Web handles any memberLabel)
	if (
		protocolMsg?.type !== proto.Message.ProtocolMessage.Type.GROUP_MEMBER_LABEL_CHANGE ||
		!protocolMsg.memberLabel ||
		!isJidGroup(key.remoteJid ?? undefined)
	) {
		return
	}

	publishMemberLabel(
		ev,
		{
			labelTimestamp: Number(protocolMsg.memberLabel.labelTimestamp) || undefined,
			groupId: jidNormalizedUser(key.remoteJid!),
			label: protocolMsg.memberLabel.label ?? '',
			showAdminBadge: !!protocolMsg.memberLabel.showAdminBadge,
			participant: key.participant!,
			participantAlt: key.participantAlt!,
			// a message recovered from the phone can lack one, and 0 or NaN would break ordering by time
			messageTimestamp: Number(messageTimestamp) || undefined
		},
		false,
		key.id ?? undefined
	)
}

/** Publish a theme change, whether the message came directly or from the primary phone */
const emitChatTheme = (message: WAMessage, ev: CoreEventSink, meId: string) => {
	const change = getChatThemeChange(message, meId)
	if (change) {
		ev.emit('chat-theme.update', change)
	}
}

const historyNetworkErrors = new Set([
	'ECONNRESET',
	'ECONNREFUSED',
	'EAI_AGAIN',
	'ENETUNREACH',
	'EHOSTUNREACH',
	'UND_ERR_SOCKET'
])

const isHistoryNetworkError = (err: unknown) => {
	if (!(err instanceof Error) || err.name === 'AbortError' || err instanceof Boom) return false
	const cause = 'cause' in err && err.cause instanceof Error ? err.cause : err
	return 'code' in cause && typeof cause.code === 'string' && historyNetworkErrors.has(cause.code)
}

// Like WAWebHandleHistorySyncChunk, retry only the bootstrap download. Keep storage and event delivery outside the loop.
const readHistoryChunk = async (
	msg: proto.Message.IHistorySyncNotification,
	options: RequestInit,
	ev: CoreEventSink,
	logger?: ILogger,
	host?: string,
	chunk?: HistoryChunk
) => {
	const { syncType, chunkOrder, peerDataRequestSessionId } = msg
	const bootstrap =
		syncType === proto.Message.HistorySyncType.INITIAL_BOOTSTRAP && !msg.initialHistBootstrapInlinePayload
	for (let attempts = 1; ; attempts++) {
		try {
			return await readHistoryWithSalt(msg, options, logger, host)
		} catch (err) {
			let retriable = !options.signal?.aborted && isHistoryNetworkError(err)
			if (bootstrap && retriable && attempts < 3) {
				try {
					await wait(500 * attempts, undefined, { signal: options.signal ?? undefined })
					continue
				} catch {
					// Cancelling the delay must still report the download failure.
					retriable = false
				}
			}

			chunk?.assertActive()
			;(ev as BaileysEventEmitter).emit('messaging-history.error', {
				syncType,
				chunkOrder,
				...(peerDataRequestSessionId && { peerDataRequestSessionId }),
				retriable,
				attempts
			})
			throw err
		}
	}
}

/** Whether a cached placeholder entry really is the message the phone answered for. */
const isCachedPlaceholderFor = (
	cachedData: Partial<WAMessage> | true | undefined,
	identity: string | undefined,
	meId: string,
	meLid: string
) => {
	if (!cachedData || typeof cachedData !== 'object' || !cachedData.key) return true
	const cachedKey: WAMessageKey = { ...cachedData.key }
	cleanMessage({ key: cachedKey }, meId, meLid)
	return stringifyMessageIdentity(cachedKey) === identity
}

const processMessage = async (
	message: WAMessage,
	{
		shouldProcessHistoryMsg,
		placeholderResendCache,
		processedMessageCache,
		claimedKey,
		ev,
		creds,
		signalRepository,
		keyStore,
		logger,
		options,
		getMessage,
		getMediaHost,
		upsertType,
		messageSecretStore,
		historyChunk,
		isBlockedNonAdminMessage
	}: ProcessMessageContext
) => {
	// Idempotency guard. Redelivered messages (from a retry-receipt
	// loop, or a duplicate stanza) previously fully re-processed — duplicate
	// `messages.upsert` events, doubled history appends, repeated session
	// migrations, clobbered tc-token state. Skip if we've seen the
	// `(msgId, chat, sender)` pair recently.
	//
	// We mark the key as in-flight BEFORE the rest of the work so a second
	// stanza arriving concurrently finds the flag and skips. If the work
	// below throws, the `catch` at the end of the function rolls the flag
	// back — otherwise a transient failure (e.g. a key-store error during
	// session save) would permanently mark the message processed and the
	// retry/redelivery path would silently drop it.
	let idempotencyKey = claimedKey
	// the catch at the end releases this key when the work fails, also a key that the caller claimed
	if (idempotencyKey === undefined && processedMessageCache && message.key?.id) {
		const claim = await claimInboundMessage(message, processedMessageCache, creds.me?.id, logger)

		if (claim.duplicate) return

		idempotencyKey = claim.key
	}

	// Body wrapped in an IIFE rather than a bare `try { ... }` so eslint's
	// max-depth counter resets inside the inner function — the body already
	// reaches depth 4 in several places and a plain try-block would push
	// those over the limit. The catch on the IIFE's promise still rolls
	// back the idempotency marker on any failure.
	return (async () => {
		const meId = creds.me!.id
		const { accountSettings } = creds

		messageSecretStore?.rememberMessages([message])

		const chat: Partial<Chat> = { id: jidNormalizedUser(getChatId(message.key)) }
		const isRealMsg = isRealMessage(message)

		if (isRealMsg) {
			chat.messages = [{ message }]
			chat.conversationTimestamp = toNumber(message.messageTimestamp)
			// only increment unread count if not CIPHERTEXT and from another person
			if (shouldIncrementChatUnread(message)) {
				chat.unreadCount = (chat.unreadCount || 0) + 1
			}
		}

		const content = normalizeMessageContent(message.message)

		// Mirror WAWebEphemeralSyncResponse.syncEphemeralSetting for 1:1 chats:
		// propagate disappearing settings carried on incoming message contextInfo.
		if (isRealMsg && chat.id && !isJidGroup(chat.id) && !isJidBroadcast(chat.id) && !isJidNewsletter(chat.id)) {
			const contentType = getContentType(content)
			const msgContent = contentType ? content?.[contentType] : undefined
			const contextInfo =
				typeof msgContent === 'object' && msgContent !== null && 'contextInfo' in msgContent
					? msgContent.contextInfo
					: undefined
			if (contextInfo) {
				// Use own-property checks so protobufjs prototype defaults (expiration: 0)
				// on plain replies without ephemeral fields do not emit a false update.
				const hasExpiration =
					Object.prototype.hasOwnProperty.call(contextInfo, 'expiration') &&
					contextInfo.expiration !== undefined &&
					contextInfo.expiration !== null
				const hasSettingTs =
					Object.prototype.hasOwnProperty.call(contextInfo, 'ephemeralSettingTimestamp') &&
					contextInfo.ephemeralSettingTimestamp !== undefined &&
					contextInfo.ephemeralSettingTimestamp !== null
				if ((hasExpiration && contextInfo.expiration! > 0) || hasSettingTs) {
					chat.ephemeralExpiration = contextInfo.expiration || null
					if (hasSettingTs) {
						chat.ephemeralSettingTimestamp = toNumber(contextInfo.ephemeralSettingTimestamp)
					}

					if (Object.prototype.hasOwnProperty.call(contextInfo, 'disappearingMode') && contextInfo.disappearingMode) {
						chat.disappearingMode = contextInfo.disappearingMode
					}
				}
			}
		}

		// unarchive chat if it's a real message, or someone reacted to our message
		// and we've the unarchive chats setting on
		if ((isRealMsg || content?.reactionMessage?.key?.fromMe) && accountSettings?.unarchiveChats) {
			chat.archived = false
			chat.readOnly = false
		}

		const protocolMsg = content?.protocolMessage
		if (protocolMsg) {
			// Mirror whatsmeow's `handleProtocolMessage` guard, but applied only to
			// the protocol message types that originate from our own device — an
			// attacker could otherwise spoof any of these to manipulate local state.
			//
			// Self-only types (drop if `!fromMe`):
			//   - HISTORY_SYNC_NOTIFICATION                 (our phone driving history sync)
			//   - APP_STATE_SYNC_KEY_SHARE                  (key share between our devices)
			//   - LID_MIGRATION_MAPPING_SYNC                (server-initiated via our phone)
			//   - PEER_DATA_OPERATION_REQUEST_RESPONSE_MESSAGE (response from our phone to our PDO request)
			//
			// Cross-user types (must NOT be dropped — legitimately arrive from others):
			//   - REVOKE
			//   - MESSAGE_EDIT
			//   - EPHEMERAL_SETTING
			//   - GROUP_MEMBER_LABEL_CHANGE
			//
			// See https://github.com/tulir/whatsmeow/blob/8d3700152a/message.go#L842-L845
			// for the reference architecture — whatsmeow's `handleProtocolMessage`
			// only contains self-only types because edits are unwrapped from
			// `EditedMessage` BEFORE this dispatch and revokes aren't routed here.
			const SELF_ONLY_TYPES = new Set<proto.Message.ProtocolMessage.Type>([
				proto.Message.ProtocolMessage.Type.HISTORY_SYNC_NOTIFICATION,
				proto.Message.ProtocolMessage.Type.APP_STATE_SYNC_KEY_SHARE,
				proto.Message.ProtocolMessage.Type.LID_MIGRATION_MAPPING_SYNC,
				proto.Message.ProtocolMessage.Type.PEER_DATA_OPERATION_REQUEST_RESPONSE_MESSAGE
			])
			if (
				protocolMsg.type !== null &&
				protocolMsg.type !== undefined &&
				SELF_ONLY_TYPES.has(protocolMsg.type) &&
				!message.key.fromMe
			) {
				logger?.warn(
					{ msgId: message.key.id, type: protocolMsg.type, from: message.key.participant || message.key.remoteJid },
					'dropping spoofed self-only protocolMessage from non-self origin'
				)
				return
			}

			switch (protocolMsg.type) {
				case proto.Message.ProtocolMessage.Type.HISTORY_SYNC_NOTIFICATION:
					const histNotification = protocolMsg.historySyncNotification!
					const process = shouldProcessHistoryMsg
					const isOnDemand =
						histNotification.syncType === proto.Message.HistorySyncType.ON_DEMAND ||
						histNotification.syncType === proto.Message.HistorySyncType.RECENT_CONVERSATIONS_ON_DEMAND
					const isConversationHistorySync =
						histNotification.syncType === proto.Message.HistorySyncType.INITIAL_BOOTSTRAP ||
						histNotification.syncType === proto.Message.HistorySyncType.RECENT ||
						histNotification.syncType === proto.Message.HistorySyncType.FULL

					logger?.info(
						{
							syncType: histNotification.syncType,
							chunkOrder: histNotification.chunkOrder,
							process,
							id: message.key.id
						},
						'got history notification'
					)

					if (process) {
						const { data, nctSalt } = await readHistoryChunk(
							histNotification,
							options,
							ev,
							logger,
							getMediaHost?.(),
							historyChunk
						)
						historyChunk?.assertActive()

						if (nctSalt?.length) ev.emit('creds.update', { nctSalt: Buffer.from(nctSalt) })

						if (data.lidPnMappings?.length) {
							logger?.debug({ count: data.lidPnMappings.length }, 'processing LID-PN mappings from history sync')
							// History sync can carry thousands of pairs; expose them as a batch on
							// messaging-history.set instead of emitting one lid-mapping.update per pair.
							await signalRepository.lidMapping
								.storeLIDPNMappings(data.lidPnMappings, { emit: false })
								.catch(err =>
									logger?.warn({ err: describeError(err) }, 'failed to store LID-PN mappings from history sync')
								)
						}

						historyChunk?.assertActive()
						await storeTcTokensFromHistorySync(data.chats, signalRepository, keyStore, logger, historyChunk)
						historyChunk?.assertActive()
						messageSecretStore?.rememberMessages(data.messages)
						if (data.statuses) messageSecretStore?.rememberMessages(data.statuses)

						// decided together with the update below, so a chunk that failed or one processed
						// at the same time can't take or repeat the flag
						const isLatest = isOnDemand
							? undefined
							: isConversationHistorySync && !creds.processedHistoryMessages?.length && !historyChunk?.hasReported()
						if (isConversationHistorySync && !historyChunk) {
							ev.emit('creds.update', {
								processedHistoryMessages: [
									...(creds.processedHistoryMessages || []),
									{ key: message.key, messageTimestamp: message.messageTimestamp }
								]
							})
						}

						publishHistoryMemberLabels(ev, data.chats)
						ev.emit('messaging-history.set', {
							...data,
							isLatest,
							chunkOrder: histNotification.chunkOrder,
							peerDataRequestSessionId: histNotification.peerDataRequestSessionId
						})
						historyChunk?.onReported(isConversationHistorySync)
						getFirstSync(ev)?.addChats(data.chats)
					}

					break
				case proto.Message.ProtocolMessage.Type.APP_STATE_SYNC_KEY_SHARE:
					const keys = protocolMsg.appStateSyncKeyShare!.keys
					if (keys?.length) {
						const newKeys: string[] = []
						await keyStore.transaction(async () => {
							for (const { keyData, keyId } of keys) {
								const strKeyId = Buffer.from(keyId!.keyId!).toString('base64')
								// sent without data for a key we asked for that the phone doesn't have
								if (!keyData?.keyData?.length) {
									logger?.info({ keyId: strKeyId }, 'phone does not have the app state sync key')
									continue
								}

								newKeys.push(strKeyId)

								// a key id can be shared again with a different key; keep both
								if (await storeAppStateSyncKey(keyStore, strKeyId, keyData)) {
									logger?.warn(
										{ keyId: strKeyId },
										'app state sync key id shared again with different key data, keeping both'
									)
								}
							}

							logger?.info({ newKeys }, 'injecting new app state sync keys')
						}, meId)

						if (newKeys.length) {
							// also sent when the key in use stays, it makes collections that waited for a key sync again
							ev.emit('creds.update', { myAppStateKeyId: newestAppStateSyncKeyId(creds.myAppStateKeyId, newKeys) })
						}
					} else {
						logger?.info('recv app state sync with 0 keys')
					}

					break
				case proto.Message.ProtocolMessage.Type.REVOKE:
				// an unscheduled message is removed as a sender revoke (WAWebScheduledMsgUnscheduleHandler)
				case proto.Message.ProtocolMessage.Type.MESSAGE_UNSCHEDULE:
					// WhatsApp Web drops the secret of a revoked message (WAWebDBProcessRevokeMsgs)
					if (messageSecretStore && protocolMsg.key?.id) {
						void messageSecretStore.forget([getRevokedMessageKey(message.key, protocolMsg.key, creds)])
					}

					ev.emit('messages.update', [
						{
							key: getChangedMessageKey(message.key, protocolMsg.key!.id),
							update: { message: null, messageStubType: WAMessageStubType.REVOKE, key: message.key }
						}
					])
					break
				case proto.Message.ProtocolMessage.Type.EPHEMERAL_SETTING:
					Object.assign(chat, {
						ephemeralSettingTimestamp: toNumber(message.messageTimestamp),
						ephemeralExpiration: protocolMsg.ephemeralExpiration || null,
						...(protocolMsg.disappearingMode ? { disappearingMode: protocolMsg.disappearingMode } : {})
					})
					break
				case proto.Message.ProtocolMessage.Type.EPHEMERAL_SYNC_RESPONSE:
					// WAWebEphemeralSyncResponse only applies ESR to 1:1 chats, not groups.
					if (chat.id && !isJidGroup(chat.id)) {
						Object.assign(chat, {
							ephemeralSettingTimestamp: toNumber(protocolMsg.ephemeralSettingTimestamp || message.messageTimestamp),
							ephemeralExpiration: protocolMsg.ephemeralExpiration || null,
							...(protocolMsg.disappearingMode ? { disappearingMode: protocolMsg.disappearingMode } : {})
						})
					}

					break
				case proto.Message.ProtocolMessage.Type.PEER_DATA_OPERATION_REQUEST_RESPONSE_MESSAGE:
					const response = protocolMsg.peerDataOperationRequestResponseMessage!
					if (response) {
						// TODO: IMPLEMENT HISTORY SYNC ETC (sticker uploads etc.).
						const peerDataOperationResult = response.peerDataOperationResult || []
						for (const result of peerDataOperationResult) {
							const retryResponse = result?.placeholderMessageResendResponse
							//eslint-disable-next-line max-depth
							if (!retryResponse?.webMessageInfoBytes) {
								continue
							}

							//eslint-disable-next-line max-depth
							try {
								const webMessageInfo = proto.WebMessageInfo.decode(retryResponse.webMessageInfoBytes)
								const msgId = webMessageInfo.key?.id
								const phoneParticipant = webMessageInfo.key?.participant || webMessageInfo.participant
								// The full identity, in the cleaned form the request was cached under: the same
								// sender-chosen ID in another chat or from another author is a different message,
								// and its cached metadata must never land on this one.
								const responseKey: WAMessageKey = {
									...webMessageInfo.key,
									participant: phoneParticipant || undefined
								}
								cleanMessage({ key: responseKey }, meId, creds.me?.lid || '')
								const identity = msgId ? stringifyMessageIdentity(responseKey) : undefined
								// Retrieve cached original message data (preserves LID details,
								// timestamps, etc. that the phone may omit in its PDO response)
								let cachedData = identity
									? await placeholderResendCache?.get<Partial<WAMessage> | true>(identity)
									: undefined
								let cachedIdentity = identity
								// The answer can omit the participant. Requests with one are indexed under
								// the author-less identity; use that index only when a single candidate
								// waits and no author-less request is waiting too, so metadata never swaps
								// between two authors who chose the same ID in one chat.
								//eslint-disable-next-line max-depth
								if (identity && !phoneParticipant) {
									const alias = `placeholder-alias:${identity}`
									const candidates = await placeholderResendCache?.get<string[]>(alias)
									//eslint-disable-next-line max-depth
									if (Array.isArray(candidates) && candidates.length) {
										//eslint-disable-next-line max-depth
										if (!cachedData && candidates.length === 1) {
											cachedIdentity = candidates[0]
											cachedData = await placeholderResendCache?.get<Partial<WAMessage> | true>(cachedIdentity!)
											await placeholderResendCache?.del(cachedIdentity!)
											await placeholderResendCache?.del(alias)
										} else {
											logger?.warn(
												{ msgId, responseKey },
												'placeholder resend answer without participant matches several requests, ignoring cached metadata'
											)
											cachedData = undefined
										}
									}
								}

								//eslint-disable-next-line max-depth
								if (identity && cachedIdentity === identity) {
									await placeholderResendCache?.del(identity)
								}

								// A cache entry written for another identity (an older key format, a shared cache)
								// is not this message's metadata, however the ID matches.
								//eslint-disable-next-line max-depth
								if (!isCachedPlaceholderFor(cachedData, cachedIdentity, meId, creds.me?.lid || '')) {
									logger?.warn(
										{ msgId, responseKey },
										'placeholder resend answer does not match the cached message, ignoring its metadata'
									)
									cachedData = undefined
								}

								let finalMsg: WAMessage
								//eslint-disable-next-line max-depth
								if (cachedData && typeof cachedData === 'object') {
									// Apply decoded message content onto cached metadata (preserves LID etc.)
									cachedData.message = webMessageInfo.message
									//eslint-disable-next-line max-depth
									if (webMessageInfo.messageTimestamp) {
										cachedData.messageTimestamp = webMessageInfo.messageTimestamp
									}

									//eslint-disable-next-line max-depth
									if (!cachedData.pushName && webMessageInfo.pushName) {
										cachedData.pushName = webMessageInfo.pushName
									}

									finalMsg = cachedData as WAMessage
								} else {
									finalMsg = webMessageInfo as WAMessage
									cleanMessage(finalMsg, meId, creds.me?.lid || '')
								}

								logger?.debug({ msgId, requestId: response.stanzaId }, 'received placeholder resend')
								//eslint-disable-next-line max-depth
								if (
									await isBlockedNonAdminMessage?.({
										...finalMsg,
										// the phone may know the sender by the ID that the saved key lacks
										key: {
											...finalMsg.key,
											participant: finalMsg.key.participant || phoneParticipant,
											participantAlt: finalMsg.key.participantAlt || phoneParticipant || undefined
										}
									})
								) {
									logger?.debug({ key: finalMsg.key }, 'dropped resent non-admin message in admin-only group')
									continue
								}

								// The phone can answer twice, and the message can also have arrived on its own:
								// claim it like any incoming message, so it is only delivered once.
								const claim = await claimInboundMessage(finalMsg, processedMessageCache, meId, logger)
								//eslint-disable-next-line max-depth
								if (claim.duplicate) {
									logger?.debug({ msgId }, 'placeholder resend answer already delivered, skipping')
									continue
								}

								messageSecretStore?.rememberMessages([finalMsg])

								ev.emit('messages.upsert', {
									messages: [finalMsg],
									type: 'notify',
									requestId: response.stanzaId!
								})
								// the phone hands over a tag or theme change like any message, but it did not pass the switch below
								emitMemberTag(finalMsg, ev)
								emitChatTheme(finalMsg, ev, meId)
							} catch (err) {
								logger?.warn({ err, stanzaId: response.stanzaId }, 'failed to decode placeholder resend response')
							}
						}
					}

					break
				case proto.Message.ProtocolMessage.Type.MESSAGE_EDIT:
					ev.emit('messages.update', [
						{
							// flip the sender / fromMe properties because they're in the perspective of the sender
							key: getChangedMessageKey(message.key, protocolMsg.key?.id),
							update: {
								message: {
									editedMessage: {
										message: protocolMsg.editedMessage
									}
								},
								messageTimestamp: protocolMsg.timestampMs
									? Math.floor(toNumber(protocolMsg.timestampMs) / 1000)
									: message.messageTimestamp,
								...(protocolMsg.timestampMs ? { editTimestampMs: toNumber(protocolMsg.timestampMs) } : {})
							}
						}
					])
					break
				case proto.Message.ProtocolMessage.Type.GROUP_MEMBER_LABEL_CHANGE:
					emitMemberTag(message, ev)
					break
				case proto.Message.ProtocolMessage.Type.CHAT_THEME_SETTING:
					emitChatTheme(message, ev, meId)
					break
				case proto.Message.ProtocolMessage.Type.LID_MIGRATION_MAPPING_SYNC:
					// WAWebHandleMsgProcess drops it: client-to-LID migration is no longer supported
					logger?.debug({ msgId: message.key.id }, 'ignoring LID migration mapping sync, no longer supported')
					break
			}
		} else if (content?.reactionMessage) {
			const reaction: proto.IReaction = {
				...content.reactionMessage,
				key: message.key
			}
			ev.emit('messages.reaction', [
				{
					reaction,
					key: content.reactionMessage?.key!
				}
			])
		} else if (getMessageAddonKind(content)) {
			const processed = await processMessageAddon(message, {
				ev,
				creds,
				signalRepository,
				getMessage,
				logger,
				upsertType,
				messageSecretStore
			})
			// only the retryable poll add-option path returns false; terminal
			// failures return undefined and keep the marker, so a redelivery
			// does not re-run a decrypt that already failed for good
			if (processed === false) {
				if (processedMessageCache && idempotencyKey) {
					try {
						await processedMessageCache.del(idempotencyKey)
					} catch {
						// best effort: CacheStore.del may be sync or async
					}
				}

				return
			}
		} else if (message.messageStubType) {
			const jid = message.key?.remoteJid!
			//let actor = whatsappID (message.participant)
			let participants: GroupParticipant[]
			const emitParticipantsUpdate = (action: ParticipantAction) =>
				ev.emit('group-participants.update', {
					id: jid,
					author: message.key.participant!,
					authorPn: message.key.participantAlt!,
					authorUsername: message.key.participantUsername!,
					participants,
					action
				})
			const emitGroupUpdate = (update: Partial<GroupMetadata>) => {
				ev.emit('groups.update', [
					{
						id: jid,
						...update,
						author: message.key.participant ?? undefined,
						authorPn: message.key.participantAlt,
						authorUsername: message.key.participantUsername
					}
				])
			}

			type Applicant = LIDMapping & { username?: string; parentGroupJid?: string; suppressSystemMessage?: boolean }
			const emitGroupRequestJoin = (participant: Applicant, action: RequestJoinAction, method: RequestJoinMethod) => {
				ev.emit('group.join-request', {
					id: jid,
					author: message.key.participant!,
					authorPn: message.key.participantAlt!,
					authorUsername: message.key.participantUsername!,
					participant: participant.lid,
					participantPn: participant.pn,
					participantUsername: participant.username,
					parentGroupJid: participant.parentGroupJid,
					suppressSystemMessage: participant.suppressSystemMessage,
					action,
					method: method!
				})
			}

			const meLid = creds.me?.lid
			const participantsIncludesMe = () =>
				participants.some(
					member =>
						!member.joinRequestPending &&
						(areJidsSameUser(meId, member.phoneNumber) ||
							(isPnUser(member.id) && areJidsSameUser(meId, member.id)) ||
							(!!meLid &&
								(areJidsSameUser(meLid, member.lid) || (isLidUser(member.id) && areJidsSameUser(meLid, member.id)))))
				)

			switch (message.messageStubType) {
				case WAMessageStubType.GROUP_PARTICIPANT_CHANGE_NUMBER:
					participants = message.messageStubParameters.map((a: any) => JSON.parse(a as string)) || []
					emitParticipantsUpdate('modify')
					break
				case WAMessageStubType.GROUP_PARTICIPANT_LEAVE:
				case WAMessageStubType.GROUP_PARTICIPANT_REMOVE:
					participants = message.messageStubParameters.map((a: any) => JSON.parse(a as string)) || []
					emitParticipantsUpdate('remove')
					for (const member of participants) {
						if (!member.id) continue
						// leaving clears the label, so older history must not bring it back
						rememberMemberLabel(ev, {
							groupId: jid,
							participant: member.id,
							participantAlt: member.phoneNumber || member.lid,
							label: '',
							messageTimestamp: Number(message.messageTimestamp) || undefined
						})
					}

					// mark the chat read only if you left the group
					if (participantsIncludesMe()) {
						chat.readOnly = true
					}

					break
				case WAMessageStubType.GROUP_PARTICIPANT_ADD:
				case WAMessageStubType.GROUP_PARTICIPANT_INVITE:
				case WAMessageStubType.GROUP_PARTICIPANT_ADD_REQUEST_JOIN:
					participants = message.messageStubParameters.map((a: any) => JSON.parse(a as string)) || []
					if (participantsIncludesMe()) {
						chat.readOnly = false
					}

					emitParticipantsUpdate('add')
					break
				case WAMessageStubType.GROUP_PARTICIPANT_DEMOTE:
					participants = message.messageStubParameters.map((a: any) => JSON.parse(a as string)) || []
					emitParticipantsUpdate('demote')
					break
				case WAMessageStubType.GROUP_PARTICIPANT_PROMOTE:
					participants = message.messageStubParameters.map((a: any) => JSON.parse(a as string)) || []
					emitParticipantsUpdate('promote')
					break
				case WAMessageStubType.GROUP_CHANGE_ANNOUNCE:
					const announceValue = message.messageStubParameters?.[0]
					emitGroupUpdate({ announce: announceValue === 'true' || announceValue === 'on' })
					break
				case WAMessageStubType.GROUP_CHANGE_RESTRICT:
					const restrictValue = message.messageStubParameters?.[0]
					emitGroupUpdate({ restrict: restrictValue === 'true' || restrictValue === 'on' })
					break
				case WAMessageStubType.GROUP_CHANGE_SUBJECT:
					const name = message.messageStubParameters?.[0]
					chat.name = name
					emitGroupUpdate({ subject: name })
					break
				case WAMessageStubType.GROUP_CHANGE_DESCRIPTION:
					const description = message.messageStubParameters?.[0]
					chat.description = description
					emitGroupUpdate({ desc: description })
					break
				case WAMessageStubType.GROUP_CHANGE_INVITE_LINK:
					const code = message.messageStubParameters?.[0]
					emitGroupUpdate({ inviteCode: code })
					break
				case WAMessageStubType.GROUP_MEMBER_ADD_MODE:
					const memberAddValue = message.messageStubParameters?.[0]
					emitGroupUpdate({ memberAddMode: memberAddValue === 'all_member_add' })
					break
				case WAMessageStubType.GROUP_MEMBERSHIP_JOIN_APPROVAL_MODE:
					const approvalMode = message.messageStubParameters?.[0]
					emitGroupUpdate({ joinApprovalMode: approvalMode === 'on' })
					break
				case WAMessageStubType.GROUP_MEMBERSHIP_JOIN_APPROVAL_REQUEST_NON_ADMIN_ADD: // TODO: Add other events
					const participant = JSON.parse(message.messageStubParameters?.[0]) as Applicant
					const action = message.messageStubParameters?.[1] as RequestJoinAction
					const method = message.messageStubParameters?.[2] as RequestJoinMethod
					emitGroupRequestJoin(participant, action, method)
					break
			}
		}

		if (Object.keys(chat).length > 1) {
			ev.emit('chats.update', [chat])
			getFirstSync(ev)?.addLive(chat)
		}
	})().catch(async err => {
		// Rollback the in-flight idempotency marker so a redelivery /
		// retry of THIS message can re-enter and complete. Without this,
		// any throw from the body permanently locks the (msgId, chat, sender)
		// pair into the "already processed" branch above and we'd
		// silently drop the next attempt — exactly what the retry /
		// redelivery path is designed to recover from.
		if (processedMessageCache && idempotencyKey) {
			try {
				await processedMessageCache.del(idempotencyKey)
			} catch (delErr) {
				logger?.warn?.({ err: delErr }, 'processMessage: failed to roll back idempotency key after error')
			}
		}

		historyChunk?.onFailed()
		throw err
	})
}

export default processMessage
