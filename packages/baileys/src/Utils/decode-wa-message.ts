import { Boom } from '@hapi/boom'
import { isSignalError } from 'libsignal'
import { proto } from 'protococktail'
import type { WAMessage, WAMessageKey } from '../Types'
import type { SignalRepositoryWithLIDStore } from '../Types/Signal'
import {
	areJidsSameUser,
	type BinaryNode,
	getBinaryNodeChild,
	isHostedLidUser,
	isHostedPnUser,
	isJidBroadcast,
	isJidGroup,
	isJidMetaAI,
	isJidNewsletter,
	isJidStatusBroadcast,
	isLidUser,
	isPnUser,
	jidDecode,
	jidNormalizedUser,
	WADeviceId
	//	transferDevice
} from '../WABinary'
import { isBotJid } from './bot-message'
import { describeError } from './describe-error'
import { unpadRandomMax16 } from './generics'
import { hasGroupStatusWrapper, isGroupStatusStanza } from './group-status'
import { type InboundDecryption, inboundDecryptions } from './inbound-decryption'
import type { ILogger } from './logger'
import { hasContent } from './message-fields'
import { RetryReason } from './message-retry-manager'

/**
 * Finds the JID that a sender's session is stored under: the LID, if it is known.
 *
 * @param sender - the sender's JID
 * @param repository - the Signal repository, `sock.signalRepository`
 * @returns the LID, or the JID you passed
 */
export const getDecryptionJid = async (sender: string, repository: SignalRepositoryWithLIDStore): Promise<string> => {
	if (isLidUser(sender) || isHostedLidUser(sender)) {
		return sender
	}

	const mapped = await repository.lidMapping.getLIDForPN(sender)
	return mapped || sender
}

const storeMappingFromEnvelope = async (
	stanza: BinaryNode,
	sender: string,
	repository: SignalRepositoryWithLIDStore,
	decryptionJid: string,
	logger: ILogger
): Promise<void> => {
	// TODO: Handle hosted IDs
	const { senderAlt } = extractAddressingContext(stanza)

	if (senderAlt && isLidUser(senderAlt) && isPnUser(sender) && decryptionJid === sender) {
		try {
			await repository.lidMapping.storeLIDPNMappings([{ lid: senderAlt, pn: sender }])
			await repository.migrateSession(sender, senderAlt)
			logger.debug(
				{ pnServer: jidDecode(sender)?.server, lidServer: jidDecode(senderAlt)?.server },
				'Stored LID mapping from envelope'
			)
		} catch (error) {
			logger.warn({ error: describeError(error) }, 'Failed to store LID mapping')
		}
	}
}

/** Why a message has no content: the stanza had none. */
export const NO_MESSAGE_FOUND_ERROR_TEXT = 'Message absent from node'
/** Why a message has no content: its key was used already or never arrived. */
export const MISSING_KEYS_ERROR_TEXT = 'Key used already or never filled'
/** Why a message failed: WhatsApp restricted your account. */
export const ACCOUNT_RESTRICTED_TEXT = 'Your account has been restricted'

// Retry configuration for failed decryption
/** How often a failed decryption is tried again, and which errors mean there is no session. */
export const DECRYPTION_RETRY_CONFIG = {
	maxRetries: 3,
	baseDelayMs: 100,
	sessionRecordErrors: ['No session record', 'SessionError: No session record']
}

/** NACK reason codes we send to the server (client → server) */
export const NACK_REASONS = {
	SenderReachoutTimelocked: 463,
	ParsingError: 487,
	UnrecognizedStanza: 488,
	UnrecognizedStanzaClass: 489,
	UnrecognizedStanzaType: 490,
	InvalidProtobuf: 491,
	InvalidHostedCompanionStanza: 493,
	MissingMessageSecret: 495,
	SignalErrorOldCounter: 496,
	MessageDeletedOnPeer: 499,
	UnhandledError: 500,
	UnsupportedAdminRevoke: 550,
	UnsupportedLIDGroup: 551,
	DBOperationFailed: 552
}

/**
 * Server-side error codes returned in ack stanzas (server → client) that we
 * currently have dedicated handlers for. Extend as more handlers are added.
 * Distinct from the client-side NackReason enum (WAWebCreateNackFromStanza).
 */
export const SERVER_ERROR_CODES = {
	/**
	 * 1:1 message missing privacy token (tctoken). Usually means the account is
	 * restricted: WhatsApp blocks starting new chats but preserves existing ones,
	 * since established chats already carry a tctoken.
	 */
	MessageAccountRestriction: '463',
	/** Stanza validation failure (SMAX_INVALID) — likely stale device session */
	SmaxInvalid: '479'
} as const

type MessageType =
	| 'chat'
	| 'peer_broadcast'
	| 'other_broadcast'
	| 'group'
	| 'direct_peer_status'
	| 'other_status'
	| 'newsletter'

/**
 * Reads from a stanza whether it uses LIDs or phone numbers, and the other JID of the sender and recipient.
 *
 * @param stanza - the stanza
 * @returns `addressingMode`, and the other JIDs if the stanza has them
 */
export const extractAddressingContext = (stanza: BinaryNode) => {
	let senderAlt: string | undefined
	let recipientAlt: string | undefined

	const sender = stanza.attrs.participant || stanza.attrs.from
	const recipient = stanza.attrs.recipient
	const addressingMode = stanza.attrs.addressing_mode || (sender?.endsWith('lid') ? 'lid' : 'pn')
	const recipientIsLid = recipient ? isLidUser(recipient) || isHostedLidUser(recipient) : addressingMode === 'lid'

	if (addressingMode === 'lid') {
		// Message is LID-addressed: sender is LID, extract corresponding PN
		// without device data
		senderAlt =
			stanza.attrs.participant_pn || stanza.attrs.sender_pn || (!recipient ? stanza.attrs.peer_recipient_pn : undefined)
	} else {
		// Message is PN-addressed: sender is PN, extract corresponding LID
		// without device data
		senderAlt =
			stanza.attrs.participant_lid ||
			stanza.attrs.sender_lid ||
			(!recipient ? stanza.attrs.peer_recipient_lid : undefined)
	}

	if (recipientIsLid) {
		recipientAlt = stanza.attrs.peer_recipient_pn || stanza.attrs.recipient_pn
	} else {
		recipientAlt = stanza.attrs.peer_recipient_lid || stanza.attrs.recipient_lid
	}

	return {
		addressingMode,
		senderAlt,
		recipientAlt
	}
}

/**
 * Takes a message out of the wrapper that your other devices put around what they send. Keeps the context of the
 * wrapper, which has the message's secret.
 *
 * @param msg - the content
 * @returns the message inside, or the same content if it has no wrapper
 */
export const unwrapDeviceSentMessage = (msg: proto.IMessage): proto.IMessage => {
	const inner = msg.deviceSentMessage?.message
	if (!inner) {
		return msg
	}

	const outerContext = msg.messageContextInfo
	if (!outerContext) {
		return inner
	}

	const innerContext = inner.messageContextInfo
	const context: proto.IMessageContextInfo = {
		...outerContext,
		...Object.fromEntries(
			Object.entries(innerContext ?? {}).filter(([, value]) => value !== null && value !== undefined)
		)
	}
	// Protobuf decoding initializes an absent repeated field to an empty array.
	if (!innerContext?.threadId?.length && outerContext.threadId?.length) {
		context.threadId = outerContext.threadId
	}

	inner.messageContextInfo = context

	return inner
}

/** WhatsApp writes the phone, device 0, without a device number. Channels and bots have no devices. */
const getSenderDevice = (author: string) => {
	if (isJidNewsletter(author) || isBotJid(author)) {
		return undefined
	}

	return jidDecode(author)?.device ?? WADeviceId.PRIMARY
}

/**
 * Reads who sent a message, where, and when. Doesn't decrypt it.
 *
 * @param stanza - the message stanza
 * @param meId - your own JID
 * @param meLid - your own LID
 * @returns the message without content, its author, its sender and its type
 * @throws `Boom` if the stanza isn't a valid message
 */
export function decodeMessageNode(stanza: BinaryNode, meId: string, meLid: string) {
	let msgType: MessageType
	let chatId: string
	let author: string
	let fromMe = false

	const msgId = stanza.attrs.id
	const from = stanza.attrs.from
	let participant: string | undefined = stanza.attrs.participant
	const recipient: string | undefined = stanza.attrs.recipient

	if (!msgId) {
		throw new Boom('Invalid message stanza: missing id attribute', { data: stanza })
	}

	if (!from) {
		throw new Boom('Invalid message stanza: missing from attribute', { data: stanza })
	}

	const addressingContext = extractAddressingContext(stanza)

	// A phone number and a LID can have the same digits.
	const isMe = (jid: string) =>
		isLidUser(jid) || isHostedLidUser(jid) ? !!meLid && areJidsSameUser(jid, meLid) : areJidsSameUser(jid, meId)

	const metaAttrs = getBinaryNodeChild(stanza, 'meta')?.attrs
	const targetChatJid = metaAttrs?.target_chat_jid_lid || metaAttrs?.target_chat_jid
	const fromIsMetaAI = isJidMetaAI(from)
	const isInlinePnBotReply =
		!fromIsMetaAI && isBotJid(from) && Boolean(getBinaryNodeChild(stanza, 'bot')) && Boolean(targetChatJid)

	const fromIsStatusBroadcast = isJidStatusBroadcast(from)
	const fromIsBroadcast = isJidBroadcast(from)
	if (isInlinePnBotReply && targetChatJid) {
		// Inline legacy PN bot reply in a 1:1 chat (WAWebHandleMsgParser): route to target_chat_jid_lid / target_chat_jid
		msgType = 'chat'
		chatId = jidNormalizedUser(targetChatJid)
		participant = from
		author = from
	} else if (isPnUser(from) || isLidUser(from) || isHostedLidUser(from) || isHostedPnUser(from)) {
		fromMe = isMe(from)
		// A stanza from someone else can name a bot as recipient (Meta AI trigger
		// messages); our own devices' copies of what we sent a bot belong to the bot's chat.
		if (recipient && (!isJidMetaAI(recipient) || fromMe)) {
			if (!fromMe) {
				throw new Boom('receipient present, but msg not from me', { data: stanza })
			}

			chatId = recipient
		} else {
			chatId = from
		}

		msgType = 'chat'
		author = from
	} else if (fromIsMetaAI) {
		msgType = 'chat'
		if (targetChatJid) {
			// Inline bot reply in a 1:1 chat (WAWebHandleMsgParser): route to target_chat_jid_lid / target_chat_jid with bot as participant
			chatId = jidNormalizedUser(targetChatJid)
			participant = from
		} else {
			chatId = from
		}

		author = from
	} else if (isJidGroup(from)) {
		if (!participant) {
			throw new Boom('No participant in group message')
		}

		fromMe = isMe(participant)

		msgType = 'group'
		author = participant
		chatId = from
	} else if (fromIsBroadcast) {
		if (!participant) {
			throw new Boom('No participant in group message')
		}

		const isParticipantMe = isMe(participant)
		if (fromIsStatusBroadcast) {
			msgType = isParticipantMe ? 'direct_peer_status' : 'other_status'
		} else {
			msgType = isParticipantMe ? 'peer_broadcast' : 'other_broadcast'
		}

		fromMe = isParticipantMe
		chatId = from
		author = participant
	} else if (isJidNewsletter(from)) {
		msgType = 'newsletter'
		chatId = from
		author = from

		fromMe = isMe(from)
	} else {
		throw new Boom('Unknown message type', { data: stanza })
	}

	const pushname = stanza?.attrs?.notify
	const chatIsGroup = isJidGroup(chatId)
	const chatIsBroadcast = isJidBroadcast(chatId)
	const hasDirectAlt = !chatIsGroup && !chatIsBroadcast && !isJidMetaAI(chatId) && !fromIsMetaAI && !isInlinePnBotReply

	const key: WAMessageKey = {
		remoteJid: chatId,
		// a bot has no PN/LID alternate or username; never map our own or bot attrs onto the chat
		remoteJidAlt: hasDirectAlt
			? fromMe && recipient && chatId === recipient
				? addressingContext.recipientAlt
				: addressingContext.senderAlt
			: undefined,
		// Incoming 1:1 messages carry the sender's username in `username`, while peer-sent `fromMe`
		// messages carry the recipient's username in `peer_recipient_username` / `recipient_username`
		// (WAWebHandleMsgParser, WAWebHandleMsgProcess, WAWebLearnUsernamesFromIncomingMsg).
		remoteJidUsername: hasDirectAlt
			? fromMe
				? stanza.attrs.peer_recipient_username || stanza.attrs.recipient_username
				: stanza.attrs.username || stanza.attrs.peer_recipient_username || stanza.attrs.recipient_username
			: undefined,
		fromMe,
		id: msgId,
		participant,
		participantAlt: chatIsGroup || chatIsBroadcast ? addressingContext.senderAlt : undefined,
		participantUsername: stanza.attrs.participant
			? stanza.attrs.participant_username ||
				(isJidStatusBroadcast(chatId) && !fromMe ? stanza.attrs.username : undefined)
			: undefined,
		addressingMode: addressingContext.addressingMode,
		device: getSenderDevice(author),
		...(msgType === 'newsletter' && stanza.attrs.server_id ? { server_id: stanza.attrs.server_id } : {})
	}

	const fullMessage: WAMessage = {
		key,
		category: stanza.attrs.category,
		messageTimestamp: +stanza.attrs.t!,
		pushName: pushname,
		statusKind: fromIsStatusBroadcast
			? 'personal'
			: stanza.tag === 'status'
				? msgType === 'group'
					? 'group'
					: msgType === 'newsletter'
						? 'channel'
						: undefined
				: undefined,
		broadcast: fromIsBroadcast
	}

	if (isGroupStatusStanza(stanza)) {
		fullMessage.isGroupStatus = true
	}

	if (key.fromMe) {
		fullMessage.status = proto.WebMessageInfo.Status.SERVER_ACK
	}

	return {
		fullMessage,
		author,
		sender: msgType === 'chat' ? author : chatId,
		msgType
	}
}

/** The error when your Signal repository can't keep separate sessions for statuses. */
export const UNSUPPORTED_STATUS_SESSION_ERROR_TEXT = 'Signal repository does not support status sessions'

function assertStatusSessionSupport(repository: SignalRepositoryWithLIDStore, scope: 'status' | undefined) {
	if (scope && !repository.supportsStatusSessions) throw new Error(UNSUPPORTED_STATUS_SESSION_ERROR_TEXT)
}

/**
 * Reads a message stanza and prepares to decrypt it.
 *
 * @param stanza - the message stanza
 * @param meId - your own JID
 * @param meLid - your own LID
 * @param repository - the Signal repository, `sock.signalRepository`
 * @param logger - gets errors
 * @param statusSessionMode - the `statusSessionMode` of the config
 * @param inbound - lets the decryption stop when the socket is destroyed; `decrypt()` then throws
 * @returns the message, and `decrypt()`, which fills in its content. If that fails, the message gets the stub type
 * `CIPHERTEXT` instead
 */
export const decryptMessageNode = (
	stanza: BinaryNode,
	meId: string,
	meLid: string,
	repository: SignalRepositoryWithLIDStore,
	logger: ILogger,
	statusSessionMode: 0 | 1 | 2 | 3 = 1,
	inbound?: InboundDecryption
) => {
	/** The options belong to this message only during the call: an app may use the same object again. */
	const open = async <T extends object>(options: T, call: (options: T) => Promise<Uint8Array>) => {
		if (!inbound) return call(options)
		inboundDecryptions.set(options, inbound)
		try {
			return await call(options)
		} finally {
			inboundDecryptions.delete(options)
		}
	}

	const { fullMessage, author, sender, msgType } = decodeMessageNode(stanza, meId, meLid)
	let firstFailure: { reason: RetryReason | undefined } | undefined
	return {
		fullMessage,
		category: stanza.attrs.category,
		author,
		/** After `decrypt()`: the reason to put in a retry receipt, when it failed with one WA Web reports. */
		getRetryReason: () => firstFailure?.reason,
		async decrypt() {
			firstFailure = undefined
			let decryptables = 0
			let isGroupPartRead = false
			if (Array.isArray(stanza.content)) {
				for (const { tag, attrs, content } of stanza.content) {
					if (tag === 'verified_name' && content instanceof Uint8Array) {
						const cert = proto.VerifiedNameCertificate.decode(content)
						const details = proto.VerifiedNameCertificate.Details.decode(cert.details!)
						fullMessage.verifiedBizName = details.verifiedName
					}

					if (tag === 'unavailable' && attrs.type === 'view_once') {
						fullMessage.key.isViewOnce = true // TODO: remove from here and add a STUB TYPE
					}

					if (attrs.count && tag === 'enc') {
						fullMessage.retryCount = Number(attrs.count)
					}

					if (tag !== 'enc' && tag !== 'plaintext') {
						continue
					}

					if (!(content instanceof Uint8Array)) {
						continue
					}

					// group direct sends (history bundles) carry an empty skmsg <enc> next to the pairwise one
					if (tag === 'enc' && attrs.type === 'skmsg' && attrs.mediatype === 'group_history' && !content.length) {
						continue
					}

					decryptables += 1

					let msgBuffer: Uint8Array

					const decryptionJid = await getDecryptionJid(author, repository)

					if (tag !== 'plaintext') {
						// TODO: Handle hosted devices
						await storeMappingFromEnvelope(stanza, author, repository, decryptionJid, logger)
					}

					try {
						const e2eType = tag === 'plaintext' ? 'plaintext' : attrs.type

						switch (e2eType) {
							case 'skmsg':
								msgBuffer = await open({ group: sender, authorJid: author, msg: content }, options =>
									repository.decryptGroupMessage(options)
								)
								break
							case 'pkmsg':
							case 'msg': {
								const sessionScope = getStatusSessionScope(stanza, statusSessionMode)
								assertStatusSessionSupport(repository, sessionScope)
								msgBuffer = await open(
									{
										jid: decryptionJid,
										type: e2eType,
										ciphertext: content,
										sessionScope
									},
									options => repository.decryptMessage(options)
								)
								break
							}

							case 'plaintext':
								msgBuffer = content
								break
							default:
								throw new Error(`Unknown e2e type: ${e2eType}`)
						}

						let msg: proto.IMessage = proto.Message.decode(
							e2eType !== 'plaintext' ? unpadRandomMax16(msgBuffer) : msgBuffer
						)
						msg = unwrapDeviceSentMessage(msg)
						if (msg.groupStatusMessageV2?.message && isJidGroup(fullMessage.key.remoteJid ?? undefined)) {
							fullMessage.statusKind = 'group'
						}

						if (msg.senderKeyDistributionMessage) {
							//eslint-disable-next-line max-depth
							try {
								await repository.processSenderKeyDistributionMessage({
									authorJid: author,
									item: msg.senderKeyDistributionMessage
								})
							} catch (err) {
								logger.error(
									{ msgId: fullMessage.key.id, err: describeError(err) },
									'failed to process sender key distribution message'
								)
							}
						}

						if (fullMessage.message) {
							Object.assign(fullMessage.message, msg)
						} else {
							fullMessage.message = msg
						}

						if (e2eType === 'skmsg') {
							isGroupPartRead = hasContent(msg)
						}
					} catch (err: unknown) {
						if (inbound?.isStopped) throw err
						const decodedAuthor = jidDecode(author)
						const errorContext = {
							msgId: fullMessage.key.id,
							err: describeError(err),
							messageType: tag === 'plaintext' ? 'plaintext' : attrs.type,
							server: decodedAuthor?.server,
							device: decodedAuthor?.device ?? 0,
							isSessionRecordError: isSessionRecordError(err)
						}

						logger.error(errorContext, 'failed to decrypt message')

						fullMessage.messageStubType = proto.WebMessageInfo.StubType.CIPHERTEXT
						const errorMessage = safeGetErrorMessage(err)
						fullMessage.messageStubParameters = [errorMessage]
						// WA Web stops at a failed pairwise <enc>, so that failure is the one it reports,
						// not the missing sender key it causes. An already used message key does not stop it.
						if (errorMessage !== MISSING_KEYS_ERROR_TEXT) firstFailure ??= { reason: toRetryReason(err) }
						if (errorMessage === UNSUPPORTED_STATUS_SESSION_ERROR_TEXT) return
					}
				}
			}

			if (msgType === 'group' && hasGroupStatusWrapper(fullMessage.message)) {
				fullMessage.isGroupStatus = true
			}

			// Every failure was a part that had been used before, so the message is complete. Decided after all parts,
			// because each failure replaces the stub of the one before.
			if (isGroupPartRead && !firstFailure) {
				delete fullMessage.messageStubType
				delete fullMessage.messageStubParameters
			}

			// if nothing was found to decrypt
			if (!decryptables) {
				fullMessage.messageStubType = proto.WebMessageInfo.StubType.CIPHERTEXT
				fullMessage.messageStubParameters = [NO_MESSAGE_FOUND_ERROR_TEXT]
			}
		}
	}
}

/**
 * Utility function to check if an error is related to missing session record
 */
function isSessionRecordError(error: any): boolean {
	const errorMessage = error?.message || error?.toString() || ''
	return DECRYPTION_RETRY_CONFIG.sessionRecordErrors.some(errorPattern => errorMessage.includes(errorPattern))
}

/** Mirrors WAWebSendRetryReceiptJob.getRetryReasonFromError, which reports no reason for other errors. */
function toRetryReason(error: unknown): RetryReason | undefined {
	if (isSignalError(error, 'NO_SESSION')) return RetryReason.SignalErrorNoSession
	if (isSignalError(error, 'INVALID_KEY')) return RetryReason.SignalErrorInvalidKey
	if (isSignalError(error, 'INVALID_MESSAGE')) {
		if (/BadMac|authentication failed/.test(error.message)) return RetryReason.SignalErrorBadMac
		if (error.message.includes('exceeds future limit')) return RetryReason.SignalErrorFutureMessage
		return RetryReason.SignalErrorInvalidMessage
	}
}

/**
 * Tells whether a stanza uses the separate sessions for statuses. A group status does only if the stanza says so.
 *
 * @param stanza - the stanza
 * @param mode - the `statusSessionMode` of the config
 * @returns `'status'` if it does, otherwise `undefined`
 */
export function getStatusSessionScope(stanza: BinaryNode, mode: 0 | 1 | 2 | 3 = 1): 'status' | undefined {
	const from = stanza.attrs.from
	if (!from) return undefined
	const scope = getBinaryNodeChild(stanza, 'meta')?.attrs.session_scope
	const statusContext =
		isJidStatusBroadcast(from) || (stanza.tag === 'status' && isJidGroup(from) && scope === 'status')
	return statusContext && (mode === 3 || (mode !== 0 && scope === 'status')) ? 'status' : undefined
}

function safeGetErrorMessage(error: unknown): string {
	if (error instanceof Error) {
		return error.message
	}

	if (typeof error === 'object' && error !== null && 'message' in error) {
		return String(error.message)
	}

	return String(error)
}
