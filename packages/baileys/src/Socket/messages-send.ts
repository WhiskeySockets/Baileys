import { Boom, isBoom } from '@hapi/boom'
import { randomBytes } from 'crypto'
import { promises as fs } from 'fs'
import { isSignalError } from 'libsignal'
import type { LRUCache } from 'lru-cache'
import { proto } from 'protococktail'
import {
	CALL_AUDIO_PREFIX,
	CALL_VIDEO_PREFIX,
	DEFAULT_CACHE_TTLS,
	STATUS_EXPIRY_SECONDS,
	WA_DEFAULT_EPHEMERAL
} from '../Defaults'
import { lookUpSession } from '../Signal/libsignal'
import type {
	AnyMessageContent,
	AuthenticationCreds,
	CacheStore,
	GroupMetadata,
	GroupParticipant,
	LIDMapping,
	MemberLabelOptions,
	MessageGenerationOptions,
	MessageReceiptType,
	MessageRelayOptions,
	MessageSendOverrides,
	MiscMessageGenerationOptions,
	PollAddOptionOptions,
	ReportChatOptions,
	ReportChatResult,
	SendGroupHistoryOptions,
	SendGroupHistoryResult,
	SocketConfig,
	WAMessage,
	WAMessageKey
} from '../Types'
import { DisconnectReason, WAMessageStatus } from '../Types'
import { messageAssociationTypes } from '../Types/MessageAssociation'
import {
	assertMediaContent,
	assertMeId,
	bindWaitForEvent,
	buildCommentMessage,
	buildEventEditMessage,
	buildEventResponseMessage,
	buildPollVoteMessage,
	decryptMediaRetryData,
	downloadContentFromMessage,
	downloadMediaMessage,
	encodeNewsletterMessage,
	encodeSignedDeviceIdentity,
	encodeWAMessage,
	encryptMediaRetryRequest,
	extractDeviceJids,
	extractMessageContent,
	generateMessageIDV2,
	generateStatusMentionMessage,
	generateWAMessage,
	generateWAMessageFromContent,
	getAddonMetaAttrs,
	getContentType,
	getMessageSecret,
	getPollCreationMessage,
	getStatusCodeForMediaRetry,
	getStatusMentionMetaAttrs,
	getUrlFromDirectPath,
	getWAUploadToServer,
	hasGroupStatusWrapper,
	hmacSign,
	isGroupStatusAddon,
	MAX_STATUS_MENTIONS,
	type MediaDownloadOptions,
	MessageRetryManager,
	normalizeMessageContent,
	parseAndInjectE2ESessions,
	promiseTimeout,
	runDetached,
	SECRET_ENC_TYPE,
	toMessageSecretBytes,
	toNumber,
	unixTimestampSeconds,
	writeRandomPadMax16
} from '../Utils'
import { registerAppStateKeyRequester } from '../Utils/app-state'
import { afterTransaction } from '../Utils/async-context'
import {
	buildBotInvokeCopy,
	buildDirectBotNode,
	buildInlineBotNode,
	getInvokedBotJid,
	prepareMessageForBot
} from '../Utils/bot-message'
import { makeBoundedLRU, OnDemandLRU } from '../Utils/bounded-lru'
import { getChatKey } from '../Utils/chat-order'
import { buildChatReport, readReportedJid } from '../Utils/chat-report'
import { describeError } from '../Utils/describe-error'
import {
	buildGroupHistoryReportingNode,
	buildPollAddOptionLists,
	buildPollAddOptionMessage,
	compressGroupHistory,
	encodeGroupHistory,
	generateGroupHistoryReportingTokens,
	getPollAddOptionMetaNode,
	GROUP_HISTORY_MAX_DOWNLOAD_BYTES,
	GROUP_HISTORY_MAX_INFLATED_BYTES,
	GROUP_HISTORY_MAX_RECORDS,
	GROUP_HISTORY_MIMETYPE,
	GROUP_HISTORY_TIME_LIMIT_SECONDS,
	isExpiredDisappearingMessage,
	selectGroupHistoryMessages,
	selectOutOfWindowPinnedMessages,
	toGroupHistoryWebMessageInfo
} from '../Utils/group-history'
import { endHandshakeTurns, type Handshakes, takeHandshakeTurn, takeKeysTurn } from '../Utils/handshake-turns'
import { withoutPrivateHeaders } from '../Utils/headers'
import { getBizNodeForMessage, patchInteractiveMessageForDevice } from '../Utils/interactive-messages'
import { joinSaves } from '../Utils/joined-saves'
import { getUrlInfo } from '../Utils/link-preview'
import type { ILogger } from '../Utils/logger'
import { makeKeyedMutex, makeMutex } from '../Utils/make-mutex'
import { mapYielding } from '../Utils/map-yielding'
import { rememberMemberLabel } from '../Utils/member-label'
import { encryptedStream } from '../Utils/messages-media'
import { isSameNewsletterUpload, newsletterMediaHandles } from '../Utils/newsletter-media'
import { getMessageReportingToken, shouldIncludeReportingToken } from '../Utils/reporting-utils'
import {
	buildScheduledMessageMetaNode,
	encryptScheduledMessage,
	getUnschedulableReason,
	type PendingScheduledMessage,
	pendingScheduledMessageCacheKey,
	SCHEDULED_MESSAGE_LIMIT_NACK_CODE,
	SCHEDULED_MESSAGE_RETENTION_SECONDS,
	sentScheduledMessageCacheKey
} from '../Utils/scheduled-messages'
import { getSentUploads, rememberUploads } from '../Utils/sent-uploads'
import { makeSmallNodeCache } from '../Utils/small-node-cache'
import {
	canDeleteTcToken,
	isRegularUser,
	issueTcTokenIfNeeded,
	isTcTokenExpired,
	resolveTcTokenJid,
	shouldSendNewTcToken
} from '../Utils/tc-token-utils'
import { getContextInfo, toWireContent } from '../Utils/wire-content'
import {
	areJidsSameUser,
	assertNodeErrorFree,
	type BinaryNode,
	type BinaryNodeAttributes,
	type FullJid,
	getBinaryNodeChild,
	isHostedLidUser,
	isHostedPnUser,
	isJidBot,
	isJidBroadcast,
	isJidGroup,
	isJidMetaAI,
	isJidNewsletter,
	isJidStatusBroadcast,
	isLidUser,
	isPnUser,
	jidDecode,
	jidEncode,
	jidNormalizedUser,
	S_WHATSAPP_NET,
	WADeviceId
} from '../WABinary'
import { USyncQuery, USyncUser } from '../WAUSync'
import {
	deviceCacheKey,
	type DeviceWithJid,
	makeDeviceLookups,
	refusedCompanionRosters,
	resolveCachedDevices
} from './device-cache'
import { groupDistributionHash } from './group-distribution'
import { makeGroupSenderKeys } from './group-sender-keys'
import { makeNewsletterSocket } from './newsletter'
import { applySendOverrides, composePatches, forRecipient, getSendOverrides } from './send-overrides'

const { AssociationType } = proto.MessageAssociation

const getEditAttribute = (message: proto.IMessage | undefined, isGroup: boolean) => {
	const protocol = message?.protocolMessage
	const keep = message?.keepInChatMessage
	const secretType = message?.secretEncryptedMessage?.secretEncType
	if (protocol?.type === proto.Message.ProtocolMessage.Type.REVOKE && protocol.key) {
		return isGroup && !protocol.key.fromMe ? '8' : '7'
	}

	if (
		protocol?.type === proto.Message.ProtocolMessage.Type.MESSAGE_EDIT ||
		secretType === SECRET_ENC_TYPE.MESSAGE_EDIT ||
		secretType === SECRET_ENC_TYPE.POLL_EDIT
	) {
		return '1'
	}

	if (message?.pinInChatMessage) return '2'
	if (keep?.key?.fromMe && keep.keepType === proto.KeepType.UNDO_KEEP_FOR_ALL) return '7'
}

const NEWSLETTER_MEDIA_TYPES = new Set([
	'audio',
	'collection',
	'document',
	'gif',
	'image',
	'ptt',
	'ptv',
	'sticker',
	'url',
	'vcard',
	'video'
])

// A scope object belongs to the pairing that first used it. Another account or a new pairing gets an empty cache.
const pairingGroupScopes = new WeakMap<object, { identityKey: string; scope: object }>()

const resolveGroupReconnectScope = (
	rawScope: object | undefined,
	creds: AuthenticationCreds,
	logger: ILogger
): object | undefined => {
	if (typeof rawScope !== 'object' || rawScope === null) {
		return rawScope
	}

	// a new pairing starts from new credentials, so the identity key tells pairings apart
	const identityKey = Buffer.from(creds.signedIdentityKey.public).toString('base64')
	const existing = pairingGroupScopes.get(rawScope)
	if (existing?.identityKey === identityKey) {
		return existing.scope
	}

	if (existing) {
		logger.warn('recentMessageCache.groupReconnectScope was used by another pairing, starting with an empty cache')
	}

	const scope = {}
	pairingGroupScopes.set(rawScope, { identityKey, scope })
	return scope
}

// The channel delivery schema defines the HD values. WA Web currently publishes this attribute for media polls.
const newsletterAssociationTypes: Partial<Record<proto.MessageAssociation.AssociationType, string>> = {
	[AssociationType.MEDIA_POLL]: 'media_poll',
	[AssociationType.HD_IMAGE_DUAL_UPLOAD]: 'hd_image_dual_upload',
	[AssociationType.HD_VIDEO_DUAL_UPLOAD]: 'hd_video_dual_upload',
	[AssociationType.HEVC_VIDEO_DUAL_UPLOAD]: 'hevc_video_dual_upload'
}

const HIDDEN_SECRET_ENC_TYPES = new Set([
	proto.Message.SecretEncryptedMessage.SecretEncType.EVENT_EDIT,
	proto.Message.SecretEncryptedMessage.SecretEncType.MESSAGE_EDIT,
	proto.Message.SecretEncryptedMessage.SecretEncType.POLL_ADD_OPTION,
	proto.Message.SecretEncryptedMessage.SecretEncType.POLL_EDIT
])

const HIDDEN_PROTOCOL_TYPES = new Set([
	proto.Message.ProtocolMessage.Type.EPHEMERAL_SYNC_RESPONSE,
	proto.Message.ProtocolMessage.Type.REQUEST_WELCOME_MESSAGE,
	proto.Message.ProtocolMessage.Type.GROUP_MEMBER_LABEL_CHANGE,
	proto.Message.ProtocolMessage.Type.MESSAGE_UNSCHEDULE,
	proto.Message.ProtocolMessage.Type.AI_METADATA_OPERATION,
	proto.Message.ProtocolMessage.Type.GROUP_ROOT_KEY_REQUEST,
	proto.Message.ProtocolMessage.Type.MEMBERSHIP_FORM_KEY_FINGERPRINT_VERIFICATION,
	proto.Message.ProtocolMessage.Type.GROUP_ROOT_KEY_SHARE
])

/**
 * Whether a recipient that cannot decrypt this message should hide it instead of
 * showing a "waiting for this message" placeholder. Follows WA Web's
 * decryptFailAttributeFromProtobuf (WAWebE2EProtoUtils) for the types this proto knows.
 */
const shouldHideDecryptFail = (message: proto.IMessage) => {
	const content = normalizeMessageContent(message)
	if (!content) {
		return false
	}

	const protocol = content.protocolMessage
	return !!(
		content.reactionMessage ||
		content.encReactionMessage ||
		content.pollUpdateMessage?.vote ||
		content.keepInChatMessage ||
		content.editedMessage ||
		content.pinInChatMessage ||
		content.botInvokeMessage?.message?.protocolMessage?.type ===
			proto.Message.ProtocolMessage.Type.REQUEST_WELCOME_MESSAGE ||
		content.encEventResponseMessage ||
		(typeof content.secretEncryptedMessage?.secretEncType === 'number' &&
			HIDDEN_SECRET_ENC_TYPES.has(content.secretEncryptedMessage.secretEncType)) ||
		content.messageHistoryNotice ||
		content.conditionalRevealMessage ||
		content.statusNotificationMessage ||
		(protocol &&
			(protocol.editedMessage || (typeof protocol.type === 'number' && HIDDEN_PROTOCOL_TYPES.has(protocol.type))))
	)
}

/** Whether the content is view once media; a view once wrapper around anything else does not count */
const isViewOnceMedia = (message: proto.IMessage) => {
	const inner = message.ephemeralMessage?.message ?? message
	const wrapped = (inner.viewOnceMessage || inner.viewOnceMessageV2 || inner.viewOnceMessageV2Extension)?.message
	return !!(wrapped?.imageMessage || wrapped?.videoMessage || wrapped?.ptvMessage || wrapped?.audioMessage)
}

/** Guards the recursive unwrap below against a maliciously deep message */
const MAX_ENC_MEDIA_TYPE_DEPTH = 10
/** A direct message doesn't wait longer for the ones before it, as their store or the server may never answer. */
const MAX_WAIT_FOR_EARLIER_MS = 5_000
/** The most devices a direct message can go to: five of the contact and four others of our own */
const MAX_DIRECT_DEVICES = 9

/** a `scheduledTimestamp` option in unix seconds, or 0 when it is not a valid time */
const toScheduledSeconds = (value: Date | number) => {
	const seconds = value instanceof Date ? Math.floor(value.getTime() / 1000) : Math.floor(Number(value))
	return Number.isSafeInteger(seconds) && seconds > 0 ? seconds : 0
}

/**
 * The `mediatype` attribute of `<enc>`, following WA Web's mediaTypeFromProtobuf
 * (WAWebBackendJobsCommon). WA Web passes it the whole message and unwraps view once,
 * ephemeral, document with caption and the other containers before picking the type.
 * viewOnceMessageV2 and liveLocationMessage are not in WA Web's list, which never sends
 * them; they are kept here because Baileys can send them.
 */
const getEncMediaType = (message: proto.IMessage | null | undefined, depth = 0): string | undefined => {
	if (!message || depth > MAX_ENC_MEDIA_TYPE_DEPTH) {
		return undefined
	}

	const wrapped =
		message.deviceSentMessage ||
		message.ephemeralMessage ||
		message.groupMentionedMessage ||
		message.viewOnceMessageV2Extension ||
		message.viewOnceMessage ||
		message.viewOnceMessageV2 ||
		message.documentWithCaptionMessage ||
		message.spoilerMessage ||
		message.botInvokeMessage ||
		message.associatedChildMessage ||
		message.pollCreationOptionImageMessage ||
		message.groupStatusMessageV2 ||
		message.groupStatusMessage
	if (wrapped) {
		return getEncMediaType(wrapped.message, depth + 1)
	}

	if (message.imageMessage) return 'image'
	if (message.instantImageMessage) return 'instant_image'
	if (message.instantVideoMessage) return 'instant_video'
	if (message.stickerMessage) return 'sticker'
	if (message.stickerPackMessage || message.audioStickerPackMessage) return 'sticker_pack'
	if (message.lottieStickerMessage || message.audioStickerMessage) return 'sticker'
	if (message.locationMessage) return message.locationMessage.isLive ? 'livelocation' : 'location'
	if (message.liveLocationMessage) return 'livelocation'
	if (message.contactMessage) return 'vcard'
	if (message.contactsArrayMessage) return 'contact_array'
	if (message.documentMessage) return 'document'
	if (message.audioMessage) return message.audioMessage.ptt ? 'ptt' : 'audio'
	if (message.videoMessage) return message.videoMessage.gifPlayback ? 'gif' : 'video'
	if (message.ptvMessage) return 'ptv'
	if (message.buttonsResponseMessage) return 'buttons_response'
	if (message.listMessage) return 'list'
	if (message.listResponseMessage) return 'list_response'
	if (message.orderMessage) return 'order'
	if (message.productMessage) return 'product'
	if (message.groupInviteMessage || message.eventInviteMessage) return 'url'
	if (message.interactiveResponseMessage) return 'native_flow_response'
	// EncMediaType.GroupHistory
	if (message.messageHistoryBundle) return 'group_history'
	if (message.musicMessage) return 'music'
	if (message.albumMessage) return 'collection'
	// a text with a link preview; `matchedText` is the link the preview belongs to
	if (message.extendedTextMessage?.matchedText?.trim()) return 'url'
	// Android drops a chat theme whose stanza is not type="media" mediatype="chat_theme". WA Web cannot send one.
	if (message.protocolMessage?.type === proto.Message.ProtocolMessage.Type.CHAT_THEME_SETTING) return 'chat_theme'

	const container = message.questionMessage || message.questionReplyMessage || message.newsletterAdminProfileMessage
	return container ? getEncMediaType(container.message, depth + 1) : undefined
}

const getNewsletterMediaPayload = (message: proto.IMessage) => {
	const key = getContentType(message)
	const payload = key && message[key]
	return payload && typeof payload === 'object' ? payload : undefined
}

const associateMessage = (
	message: WAMessage,
	associationType: number,
	parentKey: WAMessageKey,
	isNewsletterMutation: boolean,
	jid: string
) => {
	const edit = message.message?.protocolMessage
	// Legacy album associations are written on the outer message, including for edits.
	const attachToEdit =
		associationType !== AssociationType.MEDIA_ALBUM &&
		(isNewsletterMutation || (associationType === AssociationType.MEDIA_POLL && !!edit?.editedMessage))
	const child = attachToEdit ? edit?.editedMessage : message.message
	if (!child) return

	const { messageContextInfo, ...payload } = child
	const childContext = {
		...messageContextInfo,
		messageAssociation: { associationType, parentMessageKey: parentKey }
	}
	if (associationType === AssociationType.MEDIA_POLL) {
		const wrapped = { pollCreationOptionImageMessage: { message: payload }, messageContextInfo: childContext }
		if (attachToEdit && edit) {
			edit.editedMessage = wrapped
		} else {
			message.message = wrapped
		}
	} else if (associationType === AssociationType.HD_IMAGE_DUAL_UPLOAD && !isJidNewsletter(jid)) {
		// WA Web wraps HD images so clients that do not recognize the association skip the child.
		message.message = { associatedChildMessage: { message: payload }, messageContextInfo: childContext }
	} else {
		child.messageContextInfo = childContext
	}
}

export type PendingNewsletterAck = {
	distributionHash?: string
	/** Runs when WhatsApp answers a direct message with a hash, which it does when its device lists are not ours. */
	onOtherDevices?: (hash: string) => void
	mutation: boolean
	result: Promise<BinaryNode | Boom>
	finish: (ack?: BinaryNode | Boom) => void
	cancelExpiry?: () => void
	/** Callers currently waiting for this ACK. Retention does not end the entry while one is waiting. */
	waiters?: number
	/** Retention ran out while someone was waiting; the last waiter to leave ends the entry. */
	expired?: boolean
}

export const newsletterAckKey = (jid: string, id: string) => JSON.stringify([jid, id])

export const messageAckKey = (jid: string, id: string) =>
	newsletterAckKey(isJidNewsletter(jid) ? jid : jidNormalizedUser(jid), id)

const MAX_GROUP_STATUS_IDS = 5_000
const groupStatusIdStores = new WeakMap<object, LRUCache<string, true>>()

const getGroupStatusIdStore = (owner: object) => {
	let store = groupStatusIdStores.get(owner)
	if (!store) {
		store = makeBoundedLRU<string, true>(MAX_GROUP_STATUS_IDS, { ttl: STATUS_EXPIRY_SECONDS * 1000 })
		groupStatusIdStores.set(owner, store)
	}

	return store
}

/** Remember a group status post ID for 24h so subsequent deletes/reactions/reads auto-flag it */
export const rememberGroupStatusId = (owner: object, groupJid: string, id: string) => {
	getGroupStatusIdStore(owner).set(messageAckKey(groupJid, id), true)
}

export const isKnownGroupStatusId = (owner: object, groupJid: string, id: string) =>
	groupStatusIdStores.get(owner)?.has(messageAckKey(groupJid, id)) === true

const hasSameItems = (one: Set<string>, other: Set<string>) => {
	if (one.size !== other.size) return false
	for (const item of one) if (!other.has(item)) return false
	return true
}

const isConnectionClosed = (err: unknown) =>
	err instanceof Boom && err.output.statusCode === DisconnectReason.connectionClosed

export const makeMessagesSocket = (
	config: SocketConfig,
	pendingMessageAcks = new Map<string, PendingNewsletterAck>(),
	newsletterServerIds?: OnDemandLRU<string, string>,
	sentMessageRecipients?: OnDemandLRU<string, Set<string>>,
	sentToMissedDevices?: OnDemandLRU<string, true>
) => {
	const {
		logger,
		linkPreviewImageThumbnailWidth,
		generateHighQualityLinkPreview,
		options: httpRequestOptions,
		patchMessageBeforeSending: socketPatch,
		cachedGroupMetadata,
		enableRecentMessageCache,
		recentMessageCache,
		maxMsgRetryCount
	} = config
	/** the last recipients of each chat, so messages to the same people share one set */
	const lastRecipients = new OnDemandLRU<string, Set<string>>(256)
	// Functions use what is taken out of `sock` here. One that used `sock` would keep all its functions in memory.
	const sock = makeNewsletterSocket(config)
	const {
		ev,
		ws,
		authState,
		messageMutex,
		signalRepository,
		upsertMessage,
		query,
		fetchPrivacySettings,
		sendNode,
		groupMetadata,
		groupToggleEphemeral,
		registerSocketEndHandler,
		registerConnectionEndHandler,
		refreshMediaConn,
		getMediaHost,
		messageSecretStore,
		user,
		serverProps,
		executeUSyncQuery,
		getKnownUsername,
		profilePictureUrl,
		createCallLink
	} = sock

	const getLIDForPN = signalRepository.lidMapping.getLIDForPN.bind(signalRepository.lidMapping)

	const userDevicesCache = config.userDevicesCache || makeSmallNodeCache<FullJid[]>(DEFAULT_CACHE_TTLS.USER_DEVICES) // 5 minutes
	/** Serializes writes to userDevicesCache across USync refresh and device-notification handling. */
	const devicesMutex = makeMutex()
	const deviceLookups = makeDeviceLookups()
	// Created only after a mismatch. A group stays stale until a refresh succeeds, with one attempt a minute.
	let groupRefresh: LRUCache<string, { stale: boolean; notBefore: number }> | undefined
	/** The last device lookup of each direct chat after such an answer, and the hash that caused it */
	const deviceRefreshes = new OnDemandLRU<string, { hash: string; done: Promise<unknown>; expiresAt: number }>(1024)
	/** IDs of messages we revoked, which must not be sent again */
	const revokedMessages = new OnDemandLRU<string, true>(1024)

	/** scheduled messages waiting to be revealed or posted, and reveal keys that came before their message */
	const scheduledMessageCache: CacheStore =
		config.scheduledMessageCache ||
		(makeSmallNodeCache<string | PendingScheduledMessage>(SCHEDULED_MESSAGE_RETENTION_SECONDS) as CacheStore)

	// Initialize message retry manager if enabled
	const messageRetryManager = enableRecentMessageCache
		? new MessageRetryManager(logger, maxMsgRetryCount, {
				...recentMessageCache,
				groupReconnectScope: resolveGroupReconnectScope(
					recentMessageCache?.groupReconnectScope,
					authState.creds,
					logger
				)
			})
		: null

	// Prevent race conditions in Signal session encryption by user
	const encryptionMutex = makeKeyedMutex()
	const groupRelayMutex = makeKeyedMutex()

	const groupSenderKeys = makeGroupSenderKeys({
		keys: authState.keys,
		signalRepository,
		logger,
		getOwnJids: () => [authState.creds.me?.id, authState.creds.me?.lid].filter(jid => !!jid) as string[],
		runForGroup: (groupJid, work) => groupRelayMutex.mutex(groupJid, work)
	})

	// `mediaConn` / `mediaHost` / `refreshMediaConn` live in the base
	// socket so chats.ts (which is BELOW this layer in the
	// socket layering) can also route its app-state / history-sync
	// downloads through the correct CDN shard. We just pull the helpers
	// out of `sock`.

	const sendReceiptInternal = async (
		jid: string,
		participant: string | undefined,
		messageIds: string[],
		type: MessageReceiptType,
		receiptClass?: 'status',
		fallbackPeerParticipantPn?: string
	) => {
		if (!messageIds || messageIds.length === 0) {
			throw new Boom('missing ids in receipt')
		}

		const node: BinaryNode = {
			tag: 'receipt',
			attrs: {
				id: messageIds[0]!
			}
		}

		const isReadReceipt = type === 'read' || type === 'read-self'
		if (isReadReceipt) {
			node.attrs.t = unixTimestampSeconds().toString()
		}

		if (
			type === 'sender' &&
			(isPnUser(jid) || isLidUser(jid) || isHostedPnUser(jid) || isHostedLidUser(jid) || isJidMetaAI(jid))
		) {
			node.attrs.recipient = jidNormalizedUser(jid)
			node.attrs.to = participant!
		} else {
			node.attrs.to = jid
			if (participant) {
				node.attrs.participant = participant
			}
		}

		if (type) {
			node.attrs.type = type
		}

		// WAWebSendReceiptJobCommon: status@broadcast receipts (and group status read receipts) carry class="status"
		const resolvedClass = receiptClass ?? (isJidStatusBroadcast(jid) ? 'status' : undefined)
		if (resolvedClass) {
			node.attrs.class = resolvedClass
		}

		// WAWebSendReceiptJobCommon: LID status@broadcast read receipts carry peer_participant_pn when known
		if (
			isJidStatusBroadcast(jid) &&
			type === 'read' &&
			participant &&
			(isLidUser(participant) || isHostedLidUser(participant))
		) {
			const mappedPn = await signalRepository.lidMapping.getPNForLID(participant).catch(() => null)
			const peerPn = mappedPn || fallbackPeerParticipantPn
			if (peerPn && (isPnUser(peerPn) || isHostedPnUser(peerPn))) {
				node.attrs.peer_participant_pn = jidNormalizedUser(peerPn)
			}
		}

		const remainingMessageIds = messageIds.slice(1)
		if (remainingMessageIds.length) {
			node.content = [
				{
					tag: 'list',
					attrs: {},
					content: remainingMessageIds.map(id => ({
						tag: 'item',
						attrs: { id }
					}))
				}
			]
		}

		logger.debug({ attrs: node.attrs, messageIds }, 'sending receipt for messages')
		await sendNode(node)
	}

	/**
	 * generic send receipt function
	 * used for receipts of phone call, read, delivery etc.
	 * */
	const sendReceipt = async (
		jid: string,
		participant: string | undefined,
		messageIds: string[],
		type: MessageReceiptType,
		/** `class` attribute; WA Web sends `status` on delivery and read receipts for statuses */
		receiptClass?: 'status'
	) => sendReceiptInternal(jid, participant, messageIds, type, receiptClass)

	/** Correctly bulk send receipts to multiple chats, participants */
	const sendGroupedReceipts = async (keys: WAMessageKey[], type: MessageReceiptType, perChat = false) => {
		const groups = new Map<
			string,
			{
				jid: string
				participant: string | undefined
				type: MessageReceiptType
				receiptClass?: 'status'
				peerParticipantPn?: string
				messageIds: string[]
			}
		>()
		for (const { remoteJid, id, participant, participantAlt, fromMe } of keys) {
			if (fromMe || !remoteJid || !id) {
				continue
			}

			const isStatus = isJidStatusBroadcast(remoteJid)
			const isPsaStatus = isStatus && !!participant && jidDecode(participant)?.user === '0'
			// WAWebSendReadReceiptJob.getReadReceiptType: PSA statuses always get read-self
			let effectiveType = type === 'read' && isPsaStatus ? 'read-self' : type
			if (perChat) {
				if (isJidNewsletter(remoteJid) || jidDecode(remoteJid)?.user === '0') {
					effectiveType = 'read-self'
				} else if (isJidGroup(remoteJid)) {
					effectiveType = 'read'
				}
			}

			const receiptClass: 'status' | undefined =
				isStatus || (isJidGroup(remoteJid) && isKnownGroupStatusId(ev, remoteJid, id)) ? 'status' : undefined
			const peerParticipantPn =
				isStatus &&
				effectiveType === 'read' &&
				participantAlt &&
				(isPnUser(participantAlt) || isHostedPnUser(participantAlt))
					? jidNormalizedUser(participantAlt)
					: undefined

			const groupKey = `${remoteJid}:${participant || ''}:${effectiveType || ''}:${receiptClass || ''}`
			const existing = groups.get(groupKey)
			if (existing) {
				existing.messageIds.push(id)
				if (!existing.peerParticipantPn && peerParticipantPn) {
					existing.peerParticipantPn = peerParticipantPn
				}
			} else {
				groups.set(groupKey, {
					jid: remoteJid,
					participant: participant ?? undefined,
					type: effectiveType,
					receiptClass,
					peerParticipantPn,
					messageIds: [id]
				})
			}
		}

		for (const group of groups.values()) {
			await sendReceiptInternal(
				group.jid,
				group.participant,
				group.messageIds,
				group.type,
				group.receiptClass,
				group.peerParticipantPn
			)
		}
	}

	/** Bulk read messages. Keys can be from different chats & participants */
	const readMessages = async (keys: WAMessageKey[], options?: { perChat?: boolean }) => {
		const privacySettings = await fetchPrivacySettings()
		// based on privacy settings, we have to change the read type
		const readType = privacySettings.readreceipts === 'all' ? 'read' : 'read-self'
		await sendGroupedReceipts(keys, readType, options?.perChat)
	}

	const markPlayed = async ({ remoteJid, id, participant, fromMe }: WAMessageKey) => {
		if (fromMe || !remoteJid || !id) return

		const share =
			isJidGroup(remoteJid) || (!isJidNewsletter(remoteJid) && (await fetchPrivacySettings()).readreceipts === 'all')
		// WAWebSendPlayedReceiptJob uses milliseconds, unlike read receipts.
		const attrs: BinaryNodeAttributes = {
			to: remoteJid,
			id,
			type: share ? 'played' : 'played-self',
			t: String(Date.now())
		}
		if (participant && (isJidGroup(remoteJid) || isJidBroadcast(remoteJid) || isJidNewsletter(remoteJid))) {
			attrs.participant = participant
		}

		await sendNode({ tag: 'receipt', attrs })
	}

	// A phone number and a LID can share the same digits. Hosted devices belong to the account of their own namespace.
	const groupDirectAccount = (jid: string | undefined) => {
		const decoded = jidDecode(jid)
		return decoded ? deviceCacheKey(decoded) : ''
	}

	const isSameGroupDirectAccount = (a: string | undefined, b: string | undefined) => {
		const account = groupDirectAccount(a)
		return !!account && account === groupDirectAccount(b)
	}

	/** maps receivers to the participant ids of the group, so the fanout uses the group's addressing */
	const resolveGroupDirectRecipients = (receivers: string[], participants: GroupParticipant[]) => {
		const result = new Set<string>()
		for (const receiver of receivers) {
			const participant = participants.find(
				p =>
					isSameGroupDirectAccount(p.id, receiver) ||
					(!!p.lid && isSameGroupDirectAccount(p.lid, receiver)) ||
					(!!p.phoneNumber && isSameGroupDirectAccount(p.phoneNumber, receiver))
			)
			if (participant) {
				result.add(jidNormalizedUser(participant.id))
			}
		}

		return [...result]
	}

	// Only for this send. A main device can be addressed by the LID or its phone number.
	type JoinedLids = Map<string, 'check' | 'fetch'>

	/**
	 * Fetch all the devices we've to send a message to
	 * @param joinedLids - leaves the missing sessions of the main devices to the send, which asks for the keys of every
	 * device without a session in one query (WAWebManageE2ESessionsJob). The LIDs that were looked up are added to it.
	 */
	const lookUpDevices = async (
		jids: string[],
		useCache: boolean,
		ignoreZeroDevices: boolean,
		joinedLids?: JoinedLids
	): Promise<DeviceWithJid[]> => {
		if (!useCache) {
			logger.debug('not using cache for devices')
		}

		const { deviceResults, toFetch } = await resolveCachedDevices(jids, useCache, userDevicesCache, logger)

		if (!toFetch.length) {
			return deviceResults
		}

		const { changed, end } = deviceLookups.start(toFetch)
		try {
			return await fetchDevices(toFetch, deviceResults, changed, ignoreZeroDevices, joinedLids)
		} finally {
			end()
		}
	}

	/** @param changed - the lists that changed since this query was sent, their part of the answer isn't cached */
	const fetchDevices = async (
		toFetch: string[],
		deviceResults: DeviceWithJid[],
		changed: Set<string>,
		ignoreZeroDevices: boolean,
		joinedLids?: JoinedLids
	): Promise<DeviceWithJid[]> => {
		const query = new USyncQuery().withContext('message').withDeviceProtocol().withLIDProtocol()

		for (const jid of toFetch) {
			query.withUser(new USyncUser().withId(jid)) // todo: investigate - the idea here is that <user> should have an inline lid field with the lid being the pn equivalent
		}

		const result = await executeUSyncQuery(query)

		if (result) {
			const lidPnPairs: { lid: string; pn: string }[] = []
			const lidResults = result.list.filter(a => !!a.lid || !!a.pn)
			if (lidResults.length > 0) {
				const isLid = (jid: string) => Boolean(isLidUser(jid) || isHostedLidUser(jid))
				const isPn = (jid: string) => Boolean(isPnUser(jid) || isHostedPnUser(jid))

				// Only pairs with both a LID side and a PN side can establish or update a LID-PN mapping.
				// Device queries addressed by LID echo the same LID back in <lid val="..."> without a PN;
				// treat those as already-addressed LIDs instead of newly mapped ones.
				const newLids: typeof lidPnPairs = []
				const knownLids: string[] = []
				for (const item of lidResults) {
					const lid = typeof item.lid === 'string' ? item.lid : undefined
					const id = item.id
					if (lid && isLid(lid) && isPn(id)) {
						lidPnPairs.push({ lid, pn: id })
					} else if (lid && isPn(lid) && isLid(id)) {
						lidPnPairs.push({ lid: id, pn: lid })
					} else if (item.pn && isPn(item.pn) && isLid(id)) {
						lidPnPairs.push({ lid: id, pn: item.pn })
					} else if (lid) {
						knownLids.push(lid)
					}
				}

				if (lidPnPairs.length > 0) {
					logger.trace('Storing LID maps from device call')
					// Read what is already mapped before storing, so a mapping this reply adds or changes
					// can be told apart from one we already had. Local lookup only: no USync round trip.
					const knownLidUserByPnUser = new Map<string, string>()
					const existing = await signalRepository.lidMapping.getLIDsForPNs(
						lidPnPairs.map(p => p.pn),
						{ useUSync: false }
					)
					for (const { pn, lid } of existing || []) {
						const pnUser = jidDecode(pn)?.user
						const lidUser = jidDecode(lid)?.user
						if (pnUser && lidUser) knownLidUserByPnUser.set(pnUser, lidUser)
					}

					await signalRepository.lidMapping.storeLIDPNMappings(lidPnPairs)

					for (const pair of lidPnPairs) {
						const { lid, pn } = pair
						const pnUser = jidDecode(pn)?.user
						const lidUser = jidDecode(lid)?.user
						if (pnUser && lidUser && knownLidUserByPnUser.get(pnUser) === lidUser) {
							knownLids.push(lid)
						} else {
							newLids.push(pair)
						}
					}
				}

				// Force-refresh sessions only for newly mapped LIDs to align identity addressing.
				// This runs on every device-cache miss: forcing known LIDs replaced the open session
				// with each contact's primary device on almost every send (#2901).
				// Without a session there is none to replace: the send asks for its keys together with the companions'.
				if (newLids.length) {
					try {
						const lidsToRefresh: string[] = []
						for (const { lid, pn } of newLids) {
							if (!joinedLids || (await signalRepository.validateSession(lid)).exists) {
								lidsToRefresh.push(lid)
							} else {
								// Skip only the duplicate preflight. The send resolves the current mapping
								// and setup checks the session again under the device locks.
								joinedLids.set(lid, 'fetch')
								joinedLids.set(pn, 'fetch')
							}
						}

						if (lidsToRefresh.length) await assertSessions(lidsToRefresh, true)
					} catch (err) {
						if (isConnectionClosed(err)) throw err
						logger.warn(
							{ err: describeError(err), count: newLids.length },
							'failed to assert sessions for newly mapped LIDs'
						)
					}
				}

				if (joinedLids) {
					for (const { lid } of newLids) if (!joinedLids.has(lid)) joinedLids.set(lid, 'check')
					for (const lid of knownLids) joinedLids.set(lid, 'check')
				} else if (knownLids.length) {
					try {
						await assertSessions(knownLids)
					} catch (err) {
						if (isConnectionClosed(err)) throw err
						logger.warn(
							{ err: describeError(err), count: knownLids.length },
							'failed to assert sessions for known LIDs'
						)
					}
				}
			}

			const extracted = extractDeviceJids(
				result?.list,
				authState.creds.me!.id,
				authState.creds.me!.lid!,
				ignoreZeroDevices
			)
			const deviceMap: Record<string, FullJid[]> = {}
			for (const item of extracted) {
				const key = deviceCacheKey(item)
				;(deviceMap[key] ??= []).push(item)
				deviceResults.push({ ...item, jid: jidEncode(item.user, item.server, item.device) })
			}

			await devicesMutex.mutex(async () => {
				if (changed.size) {
					// the change can have named only one address of a pair that we learn from this answer
					for (const { lid, pn } of lidPnPairs) {
						const keys = [lid, pn].map(jid => deviceCacheKey(jidDecode(jid)!))
						if (keys.some(key => changed.has(key))) keys.forEach(key => changed.add(key))
					}
				}

				const entries = Object.entries(deviceMap)
				const current = changed.size ? entries.filter(([key]) => !changed.has(key)) : entries
				if (userDevicesCache.mset) {
					// if the cache supports mset, we can set all devices in one go
					if (current.length) await userDevicesCache.mset(current.map(([key, value]) => ({ key, value })))
				} else {
					for (const [key, value] of current) await userDevicesCache.set(key, value)
				}

				// the next message asks again
				if (current.length < entries.length) {
					for (const key of changed) if (deviceMap[key]) await userDevicesCache.del(key)
				}
			})

			const userDeviceUpdates: { [userId: string]: string[] } = {}
			// Migration looks up device-list by phone number only. A LID
			// roster cannot authoritatively replace that inventory.
			for (const [key, devices] of Object.entries(deviceMap)) {
				const first = devices[0]
				if (first && isPnUser(key)) userDeviceUpdates[first.user] = devices.map(d => String(d.device ?? 0))
			}

			if (Object.keys(userDeviceUpdates).length > 0) {
				try {
					await authState.keys.set({ 'device-list': userDeviceUpdates })
					logger.debug(
						{ userCount: Object.keys(userDeviceUpdates).length },
						'stored user device lists for bulk migration'
					)
				} catch (error) {
					logger.warn({ err: describeError(error) }, 'failed to store user device lists')
				}
			}
		}

		return deviceResults
	}

	const getUSyncDevices = (jids: string[], useCache: boolean, ignoreZeroDevices: boolean) =>
		lookUpDevices(jids, useCache, ignoreZeroDevices)

	/**
	 * Update Member Label
	 */
	const updateMemberLabel = async (jid: string, memberLabel: string, { showAdminBadge }: MemberLabelOptions = {}) => {
		const labelTimestamp = unixTimestampSeconds()
		const label = memberLabel?.slice(0, 30)
		const result = await relayMessage(
			jid,
			{
				protocolMessage: {
					type: proto.Message.ProtocolMessage.Type.GROUP_MEMBER_LABEL_CHANGE,
					memberLabel: {
						label,
						labelTimestamp,
						// the phone app leaves it out when off, and reads a missing value as off
						showAdminBadge: showAdminBadge || undefined
					}
				}
			},
			{
				additionalNodes: [
					{
						tag: 'meta',
						attrs: {
							tag_reason: memberLabel ? 'user_update' : 'user_delete',
							appdata: 'member_tag'
						},
						content: undefined
					}
				]
			}
		)
		const me = authState.creds.me
		if (me?.id) {
			// one second earlier: no event told about this tag, so a history snapshot of it must still get through
			rememberMemberLabel(ev, {
				groupId: jid,
				participant: me.id,
				participantAlt: me.lid,
				label,
				labelTimestamp: labelTimestamp - 1
			})
		}

		return result
	}

	const fetchSessions = async (wireJids: string[], force?: boolean) =>
		query({
			tag: 'iq',
			attrs: {
				xmlns: 'encrypt',
				type: 'get',
				to: S_WHATSAPP_NET
			},
			content: [
				{
					tag: 'key',
					attrs: {},
					content: wireJids.map(jid => {
						const attrs: { [key: string]: string } = { jid }
						if (force) attrs.reason = 'identity'
						return { tag: 'user', attrs }
					})
				}
			]
		})

	let endedConnections = 0
	/** what waits for a handshake of this connection waits under this */
	const connection = {}
	registerConnectionEndHandler(() => {
		endedConnections++
		endHandshakeTurns(connection)
	})

	/**
	 * Setting up sessions pauses in between, and the app can close or clear its key store when the connection ends. The
	 * check this returns throws from then on, also when there is a new connection already.
	 */
	const watchConnection = () => {
		const ended = endedConnections
		return (mode: 'open' | 'unchanged' = 'open') => {
			if (endedConnections === ended && (mode === 'unchanged' || ws.isOpen)) return
			throw new Boom('Connection Closed', { statusCode: DisconnectReason.connectionClosed })
		}
	}

	/**
	 * The turns of one message. They throw before and after waiting when the connection has ended. A few sessions are no
	 * long calculation, so a direct message never waits here.
	 */
	const makeTurns = (checkConnection: () => void) => {
		const handshakes: Handshakes = { connection }
		let hasFew = false
		const wait = (take: typeof takeKeysTurn) => async (count: number) => {
			checkConnection()
			if (hasFew) return
			await take(count, handshakes)
			checkConnection()
		}

		const beforeKeys = wait(takeKeysTurn)
		return {
			beforeKeys: (count: number) => {
				hasFew = count <= MAX_DIRECT_DEVICES
				return beforeKeys(count)
			},
			beforeHandshake: wait(takeHandshakeTurn)
		}
	}

	type Turns = ReturnType<typeof makeTurns>

	/** The latest message of each direct chat that isn't ready to be encrypted yet */
	const directSetups = new Map<string, Promise<void>>()
	/** Ends the waiting of each message that waits for an earlier one */
	const directWaits = new Set<() => void>()
	// a message of the next connection doesn't wait for one that can't go out any more
	registerConnectionEndHandler(() => {
		directSetups.clear()
		for (const stop of directWaits) stop()
	})

	/**
	 * Direct chats have no queue, so a message that finds the sessions ready could overtake those that still wait for
	 * them. All prepare at the same time, but each one is encrypted only when the earlier ones are ready or have failed,
	 * or after `MAX_WAIT_FOR_EARLIER_MS`.
	 */
	const startDirectSetup = (jid: string) => {
		const checkConnection = watchConnection()
		let earlier = directSetups.get(jid)
		let resolve!: (earlier?: Promise<void>) => void
		const setup = new Promise<void>(done => (resolve = done))
		directSetups.set(jid, setup)
		void setup.then(() => {
			if (directSetups.get(jid) === setup) directSetups.delete(jid)
		})
		return {
			// an earlier message can need a lock that the app's transaction holds
			waitForEarlier:
				earlier && !authState.keys.isInTransaction()
					? async () => {
							checkConnection()
							let stop!: () => void
							const stopped = new Promise<void>(done => (stop = done))
							directWaits.add(stop)
							const timer = setTimeout(stop, MAX_WAIT_FOR_EARLIER_MS)
							await Promise.race([earlier, stopped])
							clearTimeout(timer)
							directWaits.delete(stop)
							earlier = undefined
							checkConnection()
						}
					: undefined,
			// when this one hasn't waited, as it failed, the next one still waits for those before
			finish: () => resolve(earlier)
		}
	}

	/** Lets the next send refresh the rosters of refused companions in its normal batched USync query. */
	const forgetRefusedRosters = async (wireJids: string[], mapped: LIDMapping[], response?: BinaryNode) => {
		const keys = refusedCompanionRosters(wireJids, mapped, response)
		if (!keys.length) return
		await devicesMutex
			.mutex(async () => {
				for (const key of keys) await userDevicesCache.del(key)
			})
			.catch(() => logger.warn({ count: keys.length }, 'failed to invalidate refused device lists'))
	}

	/**
	 * Asks once more for main devices: for all of them when WhatsApp refused a query for main and companion devices as a
	 * whole, otherwise for those in `withoutKeys`.
	 */
	const fetchMainDeviceSessions = async (
		wireJids: string[],
		mapped: LIDMapping[],
		withoutKeys: string[],
		missing: Set<string>,
		turns: Turns,
		refusal?: Boom
	) => {
		const companions = refusal ? wireJids.filter(jid => !!jidDecode(jid)?.device) : []
		// 429 asks for fewer queries
		const all = companions.length && refusal?.data !== 429
		const mainJids = all ? wireJids.filter(jid => !jidDecode(jid)?.device) : withoutKeys
		if (!mainJids.length) return
		logger.warn({ err: refusal, count: mainJids.length }, 'asking once more for the keys of the main devices')
		try {
			await turns.beforeKeys(mainJids.length)
			const result = await fetchSessions(mainJids)
			// the main devices were answered, so the refusal was about the companions
			if (refusal?.data === 406) await forgetRefusedRosters(companions, mapped)
			await parseAndInjectE2ESessions(result, signalRepository, true, missing, turns.beforeHandshake)
		} catch (err) {
			if (isConnectionClosed(err)) throw err
			logger.warn({ err: describeError(err), count: mainJids.length }, 'could not fetch every main device session')
			return err
		}
	}

	const assertSessions = (jids: string[], force?: boolean) => ensureSessions(jids, force)

	/**
	 * @param joinedLids - given by a send, which asks once more for main devices so a bad answer does not keep the message
	 * from them. Holds the LIDs whose devices were just looked up: only these are asked for again when the answer has no
	 * usable keys for them, so a device that never gets keys does not cost a second query on every send. The first error
	 * is still thrown.
	 * @param ready - gets the devices that have a session now
	 */
	const ensureSessions = async (jids: string[], force?: boolean, joinedLids?: JoinedLids, ready?: Set<string>) => {
		let didFetchNewSession = false
		const assertConnection = watchConnection()
		const uniqueJids = [...new Set(jids)]
		const jidsRequiringFetch: string[] = []

		logger.debug({ jids }, 'assertSessions call with jids')

		// an app may check sessions before it connects
		const wasOpen = ws.isOpen
		const checkConnection = authState.keys.lidLayout
			? () => assertConnection(wasOpen ? 'open' : 'unchanged')
			: undefined

		for (const jid of uniqueJids) {
			if (!force && joinedLids?.get(jid) !== 'fetch') {
				const sessionValidation = checkConnection
					? await lookUpSession(signalRepository, 'validateSession', jid, checkConnection)
					: await signalRepository.validateSession(jid)
				// Cached sessions can be checked offline, but the store may close during a read.
				assertConnection('unchanged')

				// what a send encrypts after this could not go out any more
				checkConnection?.()
				if (sessionValidation.exists) {
					ready?.add(jid)
					continue
				}
			}

			jidsRequiringFetch.push(jid)
		}

		if (jidsRequiringFetch.length) {
			const turns = makeTurns(assertConnection)
			// LID if mapped, otherwise original
			const pns = jidsRequiringFetch.filter(jid => !!isPnUser(jid) || !!isHostedPnUser(jid))
			const deviceOf = (jid: string) => {
				const { user, device = 0 } = jidDecode(jid)!
				return `${user}:${device}`
			}

			const mapped = (await signalRepository.lidMapping.getLIDsForPNs(pns)) || []
			const lidByPnDevice = new Map(mapped.map(({ pn, lid }) => [deviceOf(pn), lid]))
			const lids = jidsRequiringFetch.filter(jid => !!isLidUser(jid) || !!isHostedLidUser(jid) || !!isJidMetaAI(jid))
			const wireJidOf = new Map(lids.map(jid => [jid, jid]))
			for (const pn of pns) wireJidOf.set(pn, lidByPnDevice.get(deviceOf(pn)) ?? pn)
			const wireJids = [...wireJidOf.values()]

			logger.debug({ jidsRequiringFetch, wireJids }, 'fetching sessions')
			// those that get usable keys are taken out, and all of them when the store fails
			const missing = new Set(wireJids)
			let result: BinaryNode | undefined
			let error: unknown
			try {
				await turns.beforeKeys(wireJids.length)
				result = await fetchSessions(wireJids, force)
				// another send can have asked for the same device and set up its session first
				await parseAndInjectE2ESessions(result, signalRepository, !force, missing, turns.beforeHandshake)
			} catch (err) {
				if (isConnectionClosed(err)) throw err
				error = err
				if (!force && (result || (err instanceof Boom && err.data === 406))) {
					await forgetRefusedRosters(wireJids, mapped, result)
				}
			}

			// a store that fails empties `missing` as well, and then nobody knows which devices have a session
			let hasStoreFailed = !!error && !missing.size
			// only an <error> the server answered with has its code as data, a timeout or a lost connection doesn't
			const refusal = !result && error instanceof Boom && typeof error.data === 'number' ? error : undefined
			if (joinedLids && (result || refusal)) {
				const withoutKeys = [...missing].filter(jid => joinedLids.has(jid) && (isLidUser(jid) || isHostedLidUser(jid)))
				const again = await fetchMainDeviceSessions(wireJids, mapped, withoutKeys, missing, turns, refusal)
				hasStoreFailed ||= !!again && !missing.size
				error ??= again
			}

			// The last session write can finish on a later connection, with no next turn to check it.
			assertConnection()
			if (ready && !hasStoreFailed) {
				for (const [jid, wireJid] of wireJidOf) if (!missing.has(wireJid)) ready.add(jid)
			}

			if (error) throw error
			didFetchNewSession = true
		}

		return didFetchNewSession
	}

	/** `assertSessions` allows a socket that has not connected yet, but what a send does with a session has to go out */
	const assertOpenForSend = () => {
		if (authState.keys.lidLayout && !ws.isOpen) {
			throw new Boom('Connection Closed', { statusCode: DisconnectReason.connectionClosed })
		}
	}

	/**
	 * Fetches the missing sessions before a fan-out without failing the send when WhatsApp refuses the keys of
	 * some devices (a removed companion still in the device cache gets an <error> in its <user>). Like
	 * WAWebSendMsgCreateFanoutStanza, which logs a failed ensureE2ESessions and goes on, devices left without a
	 * session fail to encrypt and are dropped from the fan-out. Returns the fetch error, so a send that then
	 * reaches no device fails with it. When the connection has ended, the send can't go out and fails right away.
	 * `ready` gets the devices that have a session, for the encryption.
	 */
	const assertSessionsForSend = async (jids: string[], joinedLids: JoinedLids = new Map(), ready?: Set<string>) => {
		try {
			assertOpenForSend()
			await ensureSessions(jids, false, joinedLids, ready)
			return undefined
		} catch (err) {
			if (isConnectionClosed(err) || (authState.keys.lidLayout && !ws.isOpen)) throw err
			logger.warn(
				{ err: describeError(err), count: jids.length },
				'could not fetch every session, sending to the devices that have one'
			)
			return err
		}
	}

	/** From the end of a connection until the next one has logged in, no message can be sent */
	let isLoginOver = false
	registerConnectionEndHandler(() => {
		isLoginOver = true
	})
	ws.on('CB:success', () => {
		isLoginOver = false
	})
	const assertLoggedIn = () => {
		if (!ws.isOpen || isLoginOver) {
			throw new Boom('Connection Closed', { statusCode: DisconnectReason.connectionClosed })
		}
	}

	const sendPeerDataOperationMessage = async (
		pdoMessage: proto.Message.IPeerDataOperationRequestMessage
	): Promise<string> => {
		//TODO: for later, abstract the logic to send a Peer Message instead of just PDO - useful for App State Key Resync with phone
		if (!authState.creds.me?.id) {
			throw new Boom('Not authenticated')
		}

		const protocolMessage: proto.IMessage = {
			protocolMessage: {
				peerDataOperationRequestMessage: pdoMessage,
				type: proto.Message.ProtocolMessage.Type.PEER_DATA_OPERATION_REQUEST_MESSAGE
			}
		}

		const meJid = jidNormalizedUser(authState.creds.me.id)

		const requestType = pdoMessage.peerDataOperationRequestType
		const PDOType = proto.Message.PeerDataOperationRequestType
		// WAWebSendNonMessageDataRequest + WAWebSendMsgCreateDeviceStanza:
		// only on-demand / NSE-backed PDO types use push_priority="high_force"; others fall back to "high"
		const pushPriority =
			requestType === PDOType.GENERATE_LINK_PREVIEW ||
			requestType === PDOType.PLACEHOLDER_MESSAGE_RESEND ||
			requestType === PDOType.HISTORY_SYNC_ON_DEMAND ||
			requestType === PDOType.COMPANION_CANONICAL_USER_NONCE_FETCH ||
			requestType === PDOType.RECENT_CONVERSATIONS_ON_DEMAND_REQUEST
				? 'high_force'
				: 'high'
		// WAWebSendNonMessageDataRequest: privacy_sensitive="1" only on on-demand history/recent conversation requests
		const isPrivacySensitive =
			requestType === PDOType.HISTORY_SYNC_ON_DEMAND || requestType === PDOType.RECENT_CONVERSATIONS_ON_DEMAND_REQUEST

		const msgId = await relayMessage(meJid, protocolMessage, {
			additionalAttributes: {
				category: 'peer',
				push_priority: pushPriority,
				...(isPrivacySensitive ? { privacy_sensitive: '1' } : {})
			},
			additionalNodes: [
				{
					tag: 'meta',
					attrs: { appdata: 'default' }
				}
			]
		})

		return msgId
	}

	// WAWebKeyManagementSendKeyRequestApi. The answer is an APP_STATE_SYNC_KEY_SHARE message.
	registerAppStateKeyRequester(ev, keyIds =>
		relayMessage(
			jidNormalizedUser(authState.creds.me!.id),
			{
				protocolMessage: {
					type: proto.Message.ProtocolMessage.Type.APP_STATE_SYNC_KEY_REQUEST,
					appStateSyncKeyRequest: { keyIds: keyIds.map(id => ({ keyId: Buffer.from(id, 'base64') })) }
				}
			},
			{
				additionalAttributes: { category: 'peer', push_priority: 'high' },
				additionalNodes: [{ tag: 'meta', attrs: { appdata: 'default' } }]
			}
		)
	)

	// areJidsSameUser compares only the user part, and a PN can share its digits with our LID
	const isOwnDevice = (deviceJid: string) => {
		const meLid = authState.creds.me?.lid
		return isLidUser(deviceJid) || isHostedLidUser(deviceJid)
			? !!meLid && areJidsSameUser(deviceJid, meLid)
			: areJidsSameUser(deviceJid, authState.creds.me!.id)
	}

	/**
	 * Runs patchMessageBeforeSending and pairs each recipient with its own message.
	 * `perRecipient` tells whether the hook itself picked a message for each of them.
	 */
	const patchForRecipients = async (
		message: proto.IMessage,
		recipientJids: string[],
		/** false for messages that went out with a sender key: the hook gets no recipients for those */
		pairwise = true,
		patchMessageBeforeSending = socketPatch
	): Promise<{ perRecipient: boolean; messages: { recipientJid?: string; message: proto.IMessage }[] }> => {
		const patched = await (pairwise
			? patchMessageBeforeSending(message, recipientJids)
			: patchMessageBeforeSending(message))
		// the declared per-recipient shape is the message itself plus `recipientJid`; `{ recipientJid, message }` is also accepted
		if (!Array.isArray(patched)) {
			return { perRecipient: false, messages: recipientJids.map(jid => ({ recipientJid: jid, message: patched })) }
		}

		const messages = patched.map(forRecipient)
		return { perRecipient: true, messages }
	}

	const createParticipantNodesInternal = async (
		recipientJids: string[],
		message: proto.IMessage,
		extraAttrs?: BinaryNode['attrs'],
		dsmMessage?: proto.IMessage,
		/** Return no nodes instead of throwing when none of the recipients can be encrypted for */
		optional = false,
		/** Apply per-device interactive compatibility patching unless the caller returned per-recipient patches */
		patchInteractive = false,
		/** Optional cache of unpadded protobuf bytes shared across fan-out and reporting-token generation */
		encodedProtoCache?: Map<proto.IMessage, Uint8Array>,
		/** Devices that had a session when the send looked. One that is gone by now is set up again, once */
		ready?: Set<string>,
		/**
		 * A message to the phone is useless without a connection. It would fail only after it has used a key of the session,
		 * which another process with this login can use by now
		 */
		isForPhone = false,
		patch = socketPatch
	) => {
		if (!recipientJids.length) {
			return { nodes: [] as BinaryNode[], shouldIncludeDeviceIdentity: false }
		}

		const { perRecipient, messages: patchedMessages } = await patchForRecipients(message, recipientJids, true, patch)
		const encodedCache = encodedProtoCache ?? new Map<proto.IMessage, Uint8Array>()

		let shouldIncludeDeviceIdentity = false
		const meId = authState.creds.me!.id
		const meLid = authState.creds.me?.lid

		// Per-recipient failures are accumulated rather than masked: the
		// final result tells the caller exactly which recipients didn't
		// get the message and why, so they can decide between
		// "best-effort, log and move on" (the existing behavior) and
		// "fail the whole send" (a stricter caller-side policy).
		const failures: Array<{ jid: string; cause: unknown }> = []

		const encryptAll = (messages: typeof patchedMessages) =>
			// encryption is CPU-bound, and a large group has thousands of devices
			mapYielding(
				messages as { recipientJid: string; message: proto.IMessage }[],
				async ({ recipientJid: jid, message: patchedMessage }): Promise<BinaryNode | null> => {
					try {
						if (!jid) return null

						let msgToEncrypt = patchedMessage

						if (dsmMessage) {
							const isExactSenderDevice = jid === meId || (meLid && jid === meLid)

							if (isOwnDevice(jid) && !isExactSenderDevice) {
								msgToEncrypt = dsmMessage
								logger.debug({ jid }, 'Using DSM for own device')
							}
						}

						if (patchInteractive && !perRecipient) {
							msgToEncrypt = patchInteractiveMessageForDevice(msgToEncrypt, jid)
						}

						let encodedProto = encodedCache.get(msgToEncrypt)
						if (!encodedProto) {
							encodedProto = proto.Message.encode(toWireContent(msgToEncrypt)).finish()
							encodedCache.set(msgToEncrypt, encodedProto)
						}

						const bytes = writeRandomPadMax16(encodedProto)
						const mutexKey = jid

						const node = await encryptionMutex.mutex(mutexKey, async () => {
							if (isForPhone) assertLoggedIn()
							const { type, ciphertext } = await signalRepository.encryptMessage({ jid, data: bytes })

							if (type === 'pkmsg') {
								shouldIncludeDeviceIdentity = true
							}

							return {
								tag: 'to',
								attrs: { jid },
								content: [
									{
										tag: 'enc',
										attrs: { v: '2', type, ...(extraAttrs || {}) },
										content: ciphertext
									}
								]
							}
						})

						return node
					} catch (err) {
						if (isForPhone && isBoom(err, DisconnectReason.connectionClosed)) throw err
						failures.push({ jid, cause: err })
						logger.error({ jid, err: describeError(err) }, 'Failed to encrypt for recipient')
						return null
					}
				}
			)

		const encryptedNodes = await encryptAll(patchedMessages)

		// A session that was there when the send looked can be gone by now. Its device must still get the message.
		const lost = new Set(
			failures.filter(({ jid, cause }) => isSignalError(cause, 'NO_SESSION') && ready?.has(jid)).map(({ jid }) => jid)
		)
		let sessionError: unknown
		if (lost.size) {
			logger.warn({ jids: [...lost] }, 'setting up sessions that are gone')
			sessionError = await assertSessionsForSend([...lost])
			const others = failures.filter(({ jid }) => !lost.has(jid))
			failures.splice(0, failures.length, ...others)
			encryptedNodes.push(
				...(await encryptAll(patchedMessages.filter(({ recipientJid }) => !!recipientJid && lost.has(recipientJid))))
			)
		}

		const nodes = encryptedNodes.filter(node => node !== null)

		if (nodes.length === 0 && !optional) {
			if (sessionError) throw sessionError
			// All recipients failed — attach the per-recipient causes via
			// `data` so the caller's log shows which underlying errors
			// (key-store failure, session corruption, etc.) caused the
			// total failure instead of just the generic "All encryptions
			// failed" string. `data.firstCause` is the most likely
			// repeated root cause for quick diagnosis.
			throw new Boom('All encryptions failed', {
				statusCode: 500,
				data: {
					failed: failures.map(f => ({ jid: f.jid, error: String(f.cause) })),
					firstCause: failures[0]?.cause ? String(failures[0].cause) : undefined
				}
			})
		}

		if (failures.length > 0) {
			// Partial failure: some recipients didn't get the message.
			// Log structured so operators can grep / alert on this without
			// trawling individual "Failed to encrypt for recipient" lines.
			logger.warn(
				{
					succeededCount: nodes.length,
					failedCount: failures.length,
					failed: failures.map(f => ({ jid: f.jid, error: String(f.cause) }))
				},
				'createParticipantNodes: partial encryption failure'
			)
		}

		return { nodes, shouldIncludeDeviceIdentity, failures }
	}

	const createParticipantNodes = (
		recipientJids: string[],
		message: proto.IMessage,
		extraAttrs?: BinaryNode['attrs'],
		dsmMessage?: proto.IMessage,
		optional = false,
		patchInteractive = false
	) => createParticipantNodesInternal(recipientJids, message, extraAttrs, dsmMessage, optional, patchInteractive)

	/**
	 * Tell each target that a status mentions them: groups get `groupStatusMentionMessage` with
	 * `<meta is_group_status_mention="true">`, users `statusMentionMessage` with
	 * `<meta is_status_mention="true">` (WASmaxMessageDeliverRegularRPC, WASmaxMessagePublishIndividualRPC).
	 * A failed notice is logged and does not undo the status.
	 */
	const sendStatusMentionNotices = async (statusKey: WAMessageKey, targets: string[]) => {
		const userJid = authState.creds.me!.id
		const results = await Promise.allSettled(
			targets.map(async target => {
				const notice = generateWAMessageFromContent(target, generateStatusMentionMessage(statusKey, target), {
					userJid
				})
				await relayInOrder(target, notice.message!, {
					messageId: notice.key.id!,
					additionalNodes: [{ tag: 'meta', attrs: getStatusMentionMetaAttrs(target) }]
				})
			})
		)
		results.forEach((result, index) => {
			if (result.status === 'rejected') {
				logger.warn(
					{ err: describeError(result.reason), target: targets[index], statusId: statusKey.id },
					'failed to send status mention'
				)
			}
		})
	}

	/**
	 * WAWebSendUserMsgJob and WAWebResendUserMsg: WhatsApp has other devices for this chat than we sent to. Looks both
	 * sides up again and sends the message to the devices that did not get it.
	 */
	const sendToMissedDevices = async (
		{ jid, id, hash }: { jid: string; id: string; hash: string },
		users: string[],
		sentTo: Set<string>,
		resend: (devices: DeviceWithJid[]) => Promise<unknown>
	) => {
		let refresh = deviceRefreshes.get(jid)
		// The same hash means the same devices. Messages that get it share a lookup, and it is not repeated for each one
		// when the lists still differ after it. A device linked since then changes the hash.
		if (refresh?.hash !== hash || performance.now() >= refresh.expiresAt) {
			const done = lookUpDevices(users, false, false, new Map())
			refresh = { hash, done, expiresAt: performance.now() + 60_000 }
			deviceRefreshes.set(jid, refresh)
		}

		try {
			await refresh.done
		} catch (err) {
			if (deviceRefreshes.get(jid) === refresh) deviceRefreshes.delete(jid)
			throw err
		}

		// each message has its own missed devices
		const current = await lookUpDevices(users, true, false, new Map())
		// in the chat with yourself both sides have the same devices
		const missed = [...new Map(current.map(device => [device.jid, device])).values()].filter(
			device => !sentTo.has(device.jid)
		)
		if (!missed.length || revokedMessages.has(id)) return
		logger.debug({ jid, devices: missed.map(device => device.jid) }, 'sending the message to devices it missed')
		sentToMissedDevices?.set(messageAckKey(jid, id), true)
		await resend(missed)
	}

	const relay = async (
		jid: string,
		message: proto.IMessage,
		{
			messageId: msgId,
			sendOverrides,
			participant,
			additionalAttributes,
			additionalNodes,
			useUserDevicesCache,
			useCachedGroupMetadata,
			statusJidList,
			groupStatus,
			newsletterSubscriberOnly,
			newsletterMutation,
			newsletterMessage,
			newsletterReactionServerId,
			newsletterReactionTargetId,
			groupDirectReceivers,
			awaitServerAck,
			encMediaType,
			onGroupMetadata,
			commentContent,
			missedDevices
		}: MessageRelayOptions & {
			sendOverrides?: MessageSendOverrides
			newsletterMutation?: 'edit' | 'revoke'
			newsletterMessage?: WAMessage
			newsletterReactionServerId?: string
			/** the reacted post's message ID that newsletterReactionServerId belongs to */
			newsletterReactionTargetId?: string
			/**
			 * send to these group members (and my other devices) with pairwise sessions only,
			 * as WA Web does for history bundles (WAWebSendGroupDirectJob, FanoutType.GROUP_DIRECT)
			 */
			groupDirectReceivers?: string[]
			/** resolve only after the server acknowledged this send, rejecting on an error ack */
			awaitServerAck?: boolean
			/**
			 * the `<enc>` mediatype to use instead of the one from the message. A scheduled message is
			 * sent with the type of the message inside it (WAWebSendMsgCreateFanoutStanza, originalMediaType)
			 */
			encMediaType?: string
			/** gets the metadata this send uses, before the message is encoded */
			onGroupMetadata?: (metadata: GroupMetadata) => void
			/** the comment inside an encrypted comment: its secret is stored, and it is what a report is about */
			commentContent?: proto.IMessage
			/** sends an earlier direct message once more, only to these devices */
			missedDevices?: DeviceWithJid[]
		}
	) => {
		const meId = assertMeId(authState.creds)
		const meLid = authState.creds.me?.lid
		const isRetryResend = Boolean(participant?.jid)
		const patchMessageBeforeSending = sendOverrides?.patchMessageBeforeSending
			? composePatches(socketPatch, sendOverrides.patchMessageBeforeSending)
			: socketPatch
		let isGroupStatusSend = false
		let shouldIncludeDeviceIdentity = isRetryResend
		const statusJid = 'status@broadcast'

		const { user, server } = jidDecode(jid)!
		const isGroup = server === 'g.us'
		const isStatus = jid === statusJid
		const isLid = server === 'lid'
		const isBot = isJidMetaAI(jid)
		const isNewsletter = server === 'newsletter'
		const isGroupOrStatus = isGroup || isStatus
		const finalJid = jid

		const isInlineBotEligible =
			!isBot &&
			!isRetryResend &&
			!missedDevices &&
			!isStatus &&
			!isNewsletter &&
			!groupDirectReceivers?.length &&
			!groupStatus &&
			!hasGroupStatusWrapper(message) &&
			additionalAttributes?.['category'] !== 'peer'
		const invokedBotJid = isInlineBotEligible ? getInvokedBotJid(message) : undefined

		const targetBotJid = isBot ? jid : invokedBotJid
		if (targetBotJid && !isRetryResend) {
			prepareMessageForBot(message, targetBotJid)
		}

		// The bot's reply is decrypted with the secret stored for the prompt, so the bot copy always carries that one.
		// Copied here because patchMessageBeforeSending may change the message in place.
		const promptSecret = invokedBotJid && message.messageContextInfo?.messageSecret?.slice()

		msgId = msgId || generateMessageIDV2(meId)
		useUserDevicesCache = useUserDevicesCache !== false
		useCachedGroupMetadata = useCachedGroupMetadata !== false && !isStatus

		const participants: BinaryNode[] = []
		const destinationJid = !isStatus ? finalJid : statusJid
		const binaryNodeContent: BinaryNode[] = []
		const devices: DeviceWithJid[] = []
		const joinedLids: JoinedLids = new Map()
		const ready = new Set<string>()
		let reportingMessage: proto.IMessage | undefined
		const encodedProtoCache = new Map<proto.IMessage, Uint8Array>()

		// stored before the send so a fast addon reply (vote, bot answer) already finds it
		if (!isRetryResend && !missedDevices) {
			messageSecretStore.remember(
				{ remoteJid: destinationJid, fromMe: true, id: msgId },
				commentContent ?? message,
				unixTimestampSeconds()
			)
		}

		// the target of a revoke, cleaned up once the revoke has been sent
		const normalizedMsg = normalizeMessageContent(message)
		const statusReactionKey = isStatus
			? (normalizedMsg?.reactionMessage?.key ?? normalizedMsg?.encReactionMessage?.targetMessageKey ?? undefined)
			: undefined
		const isStatusReaction = isStatus && Boolean(normalizedMsg?.reactionMessage || normalizedMsg?.encReactionMessage)
		const protocolMsg = normalizedMsg?.protocolMessage
		const revokedKey =
			!isRetryResend && protocolMsg?.type === proto.Message.ProtocolMessage.Type.REVOKE && protocolMsg.key?.id
				? protocolMsg.key
				: undefined
		if (revokedKey?.id) revokedMessages.set(revokedKey.id, true)

		const meMsg: proto.IMessage = {
			deviceSentMessage: {
				destinationJid,
				message
			},
			messageContextInfo: message.messageContextInfo
		}

		const encryptInlineBotNode = async (
			botJid: string,
			sourceMessage: proto.IMessage,
			encAttrs: BinaryNodeAttributes
		): Promise<{ node: BinaryNode; shouldIncludeDeviceIdentity: boolean } | undefined> => {
			try {
				// the bot is a recipient like any other: it only gets what patchMessageBeforeSending allows
				// The hook works on a copy, so what it changes for the bot stays out of the message the chat got.
				const botSource = proto.Message.decode(proto.Message.encode(sourceMessage).finish())
				const { perRecipient, messages } = await patchForRecipients(
					botSource,
					[botJid],
					true,
					patchMessageBeforeSending
				)
				const patched = (perRecipient ? messages.find(({ recipientJid }) => recipientJid === botJid) : messages[0])
					?.message
				if (!patched) {
					logger.debug({ botJid }, 'patchMessageBeforeSending left the bot out; sending to chat without <bot>')
					return undefined
				}

				if (getInvokedBotJid(patched) !== botJid) {
					logger.debug({ botJid }, 'patchMessageBeforeSending removed the bot mention; sending to chat without <bot>')
					return undefined
				}

				const botMessage = promptSecret
					? { ...patched, messageContextInfo: { ...patched.messageContextInfo, messageSecret: promptSecret } }
					: patched
				await assertSessionsForSend([botJid])
				const bytes = encodeWAMessage(toWireContent(buildBotInvokeCopy(botMessage, botJid)))
				return await encryptionMutex.mutex(botJid, async () => {
					const { type, ciphertext } = await signalRepository.encryptMessage({ jid: botJid, data: bytes })
					const encNode: BinaryNode = {
						tag: 'enc',
						attrs: { v: '2', type, ...encAttrs },
						content: ciphertext
					}
					return {
						node: buildInlineBotNode(botJid, encNode),
						shouldIncludeDeviceIdentity: type === 'pkmsg'
					}
				})
			} catch (err) {
				if (isConnectionClosed(err)) throw err
				logger.warn(
					{ botJid, err: describeError(err) },
					'Failed to encrypt inline bot copy; sending to chat without <bot>'
				)
				return undefined
			}
		}

		const extraAttrs: BinaryNodeAttributes = {}
		let newKeyHolders: BinaryNode[] = []
		let directSetup: ReturnType<typeof startDirectSetup> | undefined
		let recipientUsersForRetry: Set<string> | undefined
		const addRetryRecipient = (recipientJid: string | undefined | null) => {
			if (!recipientJid || !sentMessageRecipients || participant) return
			if (recipientUsersForRetry?.has(recipientJid)) return
			const normalized = jidNormalizedUser(recipientJid)
			if (!normalized) return
			recipientUsersForRetry ??= new Set()
			recipientUsersForRetry.add(normalized)
		}

		// a retry is encrypted once, in the retry block below (WAWebSendMsgCreateDeviceStanza builds one <enc>);
		// adding the requester to the fan-out too encrypts it twice and the server rejects the stanza with 479
		if (participant && !isGroup && !isStatus) {
			additionalAttributes = { ...additionalAttributes, device_fanout: 'false' }
		}

		// NO outer `keys.transaction` here. Wrapping relayMessage in an
		// outer legacy transaction makes every inner `transactWith` (e.g. the
		// per-session lock in `encryptMessage`) NESTED. Nested transactWiths
		// release their per-record lock when `work()` returns but defer the
		// durable commit to the outermost transaction. While the outer is still
		// running between encrypt-release and outer-commit, a concurrent inbound
		// decrypt for the same wireJid can acquire `session:wireJid`, load the
		// pre-commit state from durable storage, advance its receiving chain,
		// and commit — clobbering the sending-chain advance the encrypt was
		// going to commit later. The bench trace shows this directly: same
		// `wireJid`, encrypt stages `BacNgC: N+1`, concurrent decrypt's commit
		// lands with `BacNgC: N` (the pre-encrypt value), and the next encrypt
		// re-emits counter N → peer reports "old counter N+1 / N".
		//
		// The inner `transactWith({ records: [{ type: 'session', id: wireJid }] })`
		// in `signalRepository.encryptMessage` is the correct serialization
		// scope: it commits atomically per encrypt and naturally serializes
		// against inbound decrypts on the same wireJid.
		//
		// `joinSaves` leaves all of that as it is. It only puts commits that are due at the same moment into one save,
		// and each `transactWith` still holds its locks until its own change is saved.
		await joinSaves(async () => {
			const associationType = message.messageContextInfo?.messageAssociation?.associationType
			let distributionHash: string | undefined
			let refreshing: { stale: boolean } | undefined
			const trackParentAck = !isRetryResend && !missedDevices && !additionalAttributes?.edit && !newsletterMutation
			let onOtherDevices: PendingNewsletterAck['onOtherDevices']
			if (isNewsletter) {
				const originalPayload = getNewsletterMediaPayload(normalizeMessageContent(message) ?? message)
				const patched =
					newsletterMutation === 'revoke'
						? {}
						: ((patchMessageBeforeSending ? await patchMessageBeforeSending(message, []) : message) as proto.IMessage)
				const normalizedMessage = normalizeMessageContent(patched) ?? patched
				if (!newsletterMutation && normalizedMessage.reactionMessage) {
					const reactionKey: WAMessageKey | null | undefined = normalizedMessage.reactionMessage.key
					if (
						typeof reactionKey?.remoteJid === 'string' &&
						jidNormalizedUser(reactionKey.remoteJid) !== jidNormalizedUser(jid)
					) {
						throw new Boom('Channel reaction key must match the destination channel', { statusCode: 400 })
					}

					// patchMessageBeforeSending may change the target, so the saved server ID only applies to the original one
					const savedServerId =
						newsletterReactionServerId && reactionKey?.id === newsletterReactionTargetId
							? newsletterReactionServerId
							: undefined
					const serverId =
						reactionKey?.server_id ||
						savedServerId ||
						(reactionKey?.id ? newsletterServerIds?.get(newsletterAckKey(jid, reactionKey.id)) : undefined)
					if (!serverId) {
						throw new Boom(
							'Channel reactions require the original server ID (server_id). Wait for the ACK or use the key from messages.update.',
							{ statusCode: 400 }
						)
					}

					const reaction = normalizedMessage.reactionMessage.text
					// WASmaxMessagePublishNewsletterRPC: reactions use <reaction code="..."/> (and edit="7" when revoking), not <plaintext>
					const stanza: BinaryNode = {
						tag: 'message',
						attrs: {
							to: jid,
							id: msgId,
							type: 'reaction',
							server_id: serverId,
							...(reaction ? {} : { edit: '7' }),
							...(additionalAttributes || {})
						},
						content: [
							{
								tag: 'reaction',
								attrs: reaction ? { code: reaction } : {}
							}
						]
					}
					logger.debug({ msgId, serverId }, `sending newsletter reaction to ${jid}`)
					if (sendOverrides) applySendOverrides(stanza, sendOverrides)
					await sendWithAckTracking(stanza, true, false)
					// the server accepted it. The reaction keeps its own key: server_id belongs to the post.
					if (newsletterMessage) {
						newsletterMessage.status = WAMessageStatus.SERVER_ACK
					}

					return
				}

				const mediaType = getEncMediaType(normalizedMessage)
				const isMedia = !!mediaType && NEWSLETTER_MEDIA_TYPES.has(mediaType)
				// A hook can clone a media payload or replace its upload in place,
				// so the handle is used only while the sent payload still points at its upload.
				const payload = getNewsletterMediaPayload(normalizedMessage)
				const entry =
					(payload && newsletterMediaHandles.get(payload)) ||
					(originalPayload && newsletterMediaHandles.get(originalPayload))
				const handle = entry && payload && isSameNewsletterUpload(entry, payload) ? entry.handle : undefined

				const pollCreation =
					normalizedMessage.pollCreationMessage ??
					normalizedMessage.pollCreationMessageV2 ??
					normalizedMessage.pollCreationMessageV3 ??
					normalizedMessage.pollCreationMessageV5 ??
					normalizedMessage.pollCreationMessageV6
				const isPollResult = !!(
					normalizedMessage.pollResultSnapshotMessage || normalizedMessage.pollResultSnapshotMessageV3
				)
				const type = isMedia
					? 'media'
					: newsletterMutation
						? 'text'
						: pollCreation || isPollResult
							? 'poll'
							: getMessageType(patched)
				// WA Web merges every meta attribute into one <meta> child.
				const meta: BinaryNodeAttributes = {}
				if (!newsletterMutation && pollCreation) {
					// WASmaxMessagePublishNewsletterRPC has a separate stanza for quizzes
					meta.polltype = pollCreation.pollType === proto.Message.PollType.QUIZ ? 'quiz_creation' : 'creation'
					meta.contenttype = pollCreation.pollContentType === proto.Message.PollContentType.IMAGE ? 'image' : 'text'
				} else if (!newsletterMutation && isPollResult) {
					meta.polltype = 'result_snapshot'
				}

				const associationType = patched.messageContextInfo?.messageAssociation?.associationType
				const wireAssociation =
					typeof associationType === 'number' ? newsletterAssociationTypes[associationType] : undefined
				if (!newsletterMutation && isMedia && wireAssociation) {
					meta.message_association_type = wireAssociation
				}

				if (
					newsletterSubscriberOnly === true &&
					(type === 'text' || type === 'media' || pollCreation || isPollResult)
				) {
					meta.is_wamo_sub = 'true'
				}

				if (Object.keys(meta).length) {
					binaryNodeContent.push({ tag: 'meta', attrs: meta })
				}

				binaryNodeContent.push({
					tag: 'plaintext',
					attrs: isMedia ? { mediatype: mediaType } : {},
					...(newsletterMutation === 'revoke' ? {} : { content: encodeNewsletterMessage(toWireContent(patched)) })
				})

				const stanza: BinaryNode = {
					tag: 'message',
					attrs: {
						to: jid,
						id: msgId,
						type,
						...(!newsletterMutation && isMedia && handle ? { media_id: handle } : {}),
						...(newsletterMutation ? { edit: newsletterMutation === 'edit' ? '3' : '8' } : {}),
						...(additionalAttributes || {})
					},
					content: binaryNodeContent
				}
				logger.debug({ msgId }, `sending newsletter message to ${jid}`)
				if (sendOverrides) applySendOverrides(stanza, sendOverrides)
				const serverId = await sendWithAckTracking(stanza, !!newsletterMutation, trackParentAck)
				if (serverId && newsletterMessage) {
					newsletterMessage.key.server_id = serverId
					newsletterMessage.status = WAMessageStatus.SERVER_ACK
				}

				return
			}

			const mediaType = encMediaType ?? getEncMediaType(message)
			if (associationType === AssociationType.HD_IMAGE_DUAL_UPLOAD) {
				binaryNodeContent.push({ tag: 'meta', attrs: { message_association_type: 'hd_image_dual_upload' } })
			}

			// WA Web marks view once media on the stanza too, not only in the protobuf (WAWebSendMsgMetaNode)
			if (isViewOnceMedia(message)) {
				binaryNodeContent.push({ tag: 'meta', attrs: { view_once: 'true' } })
			}

			if (mediaType) {
				extraAttrs['mediatype'] = mediaType
			}

			// WA Web tags native flow responses so the receiver can match them to the flow (WAWebBackendJobsCommon)
			const nativeFlowResponseName =
				normalizeMessageContent(message)?.interactiveResponseMessage?.nativeFlowResponseMessage?.name
			if (nativeFlowResponseName) {
				extraAttrs['native_flow_name'] = nativeFlowResponseName
			}

			if (shouldHideDecryptFail(message)) {
				extraAttrs['decrypt-fail'] = 'hide'
			}

			// WAWebSendMsgCommonApi.getEditAttrValue: removing a reaction (empty text) carries edit="7"
			if (!additionalAttributes?.edit && normalizedMsg?.reactionMessage?.text === '') {
				additionalAttributes = { ...additionalAttributes, edit: '7' }
			}

			if (isGroupOrStatus && !isRetryResend) {
				const refresh = isGroup && !groupDirectReceivers ? groupRefresh?.get(jid) : undefined
				if (refresh?.stale && Date.now() >= refresh.notBefore) {
					// between attempts the caches still serve, so an outage doesn't stop every send
					refresh.notBefore = Date.now() + 60_000
					refreshing = refresh
					useCachedGroupMetadata = false
					useUserDevicesCache = false
				}

				// both finish before a failure ends our turn, as the second one can replace the sender key
				const [groupResult, memoryResult] = await Promise.allSettled([
					(async () => {
						// a group direct send checks its receivers against the live roster, not a cache that can lag
						let groupData =
							!groupDirectReceivers && useCachedGroupMetadata && cachedGroupMetadata
								? await cachedGroupMetadata(jid)
								: undefined // todo: should we rely on the cache specially if the cache is outdated and the metadata has new fields?
						if (groupData && Array.isArray(groupData?.participants)) {
							logger.trace({ jid, participants: groupData.participants.length }, 'using cached group metadata')
						} else if (!isStatus) {
							groupData = await groupMetadata(jid) // TODO: start storing group participant list + addr mode in Signal & stop relying on this
						}

						return groupData
					})(),
					(async () => {
						// a group direct send uses no sender key
						if (!participant && !isStatus && !groupDirectReceivers) {
							// what if sender memory is less accurate than the cached metadata
							// on participant change in group, we should do sender memory manipulation
							// TODO: check out what if the sender key memory doesn't include the LID stuff now?
							return groupSenderKeys.getMemoryForSend(jid)
						}

						return {}
					})()
				])

				if (groupResult.status === 'rejected') throw groupResult.reason
				if (memoryResult.status === 'rejected') throw memoryResult.reason
				const groupData = groupResult.value

				if (commentContent && !(groupData?.isCommunityAnnounce ?? (await groupMetadata(jid)).isCommunityAnnounce)) {
					throw new Boom('comment is only supported in the announcement group of a community', { statusCode: 400 })
				}

				if (groupData) onGroupMetadata?.(groupData)

				if (groupData && isGroup) groupSenderKeys.setCommunityAnnounce(jid, !!groupData.isCommunityAnnounce)

				const participantsList = groupData ? groupData.participants.map(p => p.id) : []

				if (groupData?.ephemeralDuration && groupData.ephemeralDuration > 0) {
					additionalAttributes = {
						...additionalAttributes,
						expiration: groupData.ephemeralDuration.toString()
					}
				}

				if (isGroup) {
					additionalAttributes = {
						...additionalAttributes,
						addressing_mode: groupData?.addressingMode || 'lid'
					}
				}

				if (isGroup && groupDirectReceivers) {
					const groupAddressingMode = additionalAttributes?.['addressing_mode'] || 'lid'
					const meForGroup = jidNormalizedUser(groupAddressingMode === 'lid' && meLid ? meLid : meId)
					// WAWebGroupHistorySendGroupMsgJobUtils: only receivers that are participants, plus me
					const groupParticipants = groupData?.participants || []
					// the bundle and its notice already name every receiver, so one that left in the meantime fails the send
					const departed = groupDirectReceivers.filter(
						receiver => !resolveGroupDirectRecipients([receiver], groupParticipants).length
					)
					if (departed.length) {
						throw new Boom('some receivers are no longer participants of the group', {
							statusCode: 409,
							data: { receivers: departed }
						})
					}

					const recipients = resolveGroupDirectRecipients(groupDirectReceivers, groupParticipants)
					if (!recipients.length) {
						throw new Boom('no receivers given for a group direct send', { statusCode: 400 })
					}

					recipientUsersForRetry = new Set()
					for (const receiver of recipients) addRetryRecipient(receiver)
					for (const p of groupParticipants) {
						if (
							recipients.some(
								r =>
									isSameGroupDirectAccount(r, p.id) ||
									(!!p.lid && isSameGroupDirectAccount(r, p.lid)) ||
									(!!p.phoneNumber && isSameGroupDirectAccount(r, p.phoneNumber))
							)
						) {
							addRetryRecipient(p.id)
							addRetryRecipient(p.lid)
							addRetryRecipient(p.phoneNumber)
						}
					}

					const groupDevices = await lookUpDevices(
						[...new Set([...recipients, meForGroup])],
						!!useUserDevicesCache,
						false,
						joinedLids
					)
					const isMyDirectDevice = (jid: string) =>
						isSameGroupDirectAccount(jid, meId) || (!!meLid && isSameGroupDirectAccount(jid, meLid))
					const meRecipients: string[] = []
					const otherRecipients: string[] = []
					for (const device of groupDevices) {
						if (device.jid === meId || device.jid === meLid || isJidBot(device.jid)) {
							continue
						}

						if (isMyDirectDevice(device.jid)) {
							meRecipients.push(device.jid)
						} else {
							otherRecipients.push(device.jid)
						}
					}

					const sessionError = await assertSessionsForSend([...meRecipients, ...otherRecipients], joinedLids, ready)
					const [meResult, otherResult] = await Promise.all([
						// our other devices only get a copy, unless they are the destination
						createParticipantNodesInternal(
							meRecipients,
							meMsg,
							extraAttrs,
							undefined,
							!!otherRecipients.length,
							false,
							undefined,
							ready
						),
						createParticipantNodesInternal(
							otherRecipients,
							message,
							extraAttrs,
							undefined,
							false,
							false,
							undefined,
							ready
						)
					]).catch((err: unknown) => {
						throw sessionError ?? err
					})
					// every receiver needs at least one device node, or the bundle would name a receiver it never reached
					const deliveredUsers = new Set(otherResult.nodes.map(node => groupDirectAccount(node.attrs.jid)))
					const undelivered = recipients.filter(
						recipient => !isMyDirectDevice(recipient) && !deliveredUsers.has(groupDirectAccount(recipient))
					)
					if (undelivered.length) {
						throw new Boom('could not encrypt the message for every receiver', {
							statusCode: 500,
							data: { receivers: undelivered }
						})
					}

					participants.push(...meResult.nodes, ...otherResult.nodes)
					shouldIncludeDeviceIdentity =
						shouldIncludeDeviceIdentity ||
						meResult.shouldIncludeDeviceIdentity ||
						otherResult.shouldIncludeDeviceIdentity
					// a bundle carries per-message tokens instead (WAWebReportingTokenUtils.genReportingTokenBodyForStanza)
					reportingMessage = undefined
					// WAWebSendMsgCreateFanoutStanza adds an empty skmsg <enc> to group direct sends
					binaryNodeContent.push({ tag: 'enc', attrs: { v: '2', type: 'skmsg', ...extraAttrs } })
				} else if (isStatusReaction) {
					// WAWebSendStatusReactionAction + WAWebEncryptAndSendStatusMsg.encryptAndSendStatusDirectMsg:
					// status reactions/likes fan out pairwise (GROUP_DIRECT) to the status poster and our own
					// other devices with an empty skmsg <enc>, never via sender-key broadcast.
					const meForStatus = jidNormalizedUser(meLid || meId)
					const rawTargets: string[] = []
					if (statusReactionKey?.participant) {
						rawTargets.push(statusReactionKey.participant)
					} else if (statusReactionKey?.fromMe) {
						rawTargets.push(meForStatus)
					} else if (statusJidList?.length) {
						rawTargets.push(...statusJidList)
					}

					if (!rawTargets.length) {
						throw new Boom('Status reaction requires the status participant in key.participant or statusJidList', {
							statusCode: 400
						})
					}

					// WAWebLidStatusMigrationUtils.matWidConvert: resolve PN targets to LID when mapped, else keep PN
					const resolvedTargets = await Promise.all(
						rawTargets.map(async target => {
							const normalized = jidNormalizedUser(target)
							if (isOwnDevice(normalized)) {
								return meForStatus
							}

							if (isPnUser(normalized)) {
								const lid = await getLIDForPN(normalized).catch(() => null)
								if (lid) {
									return jidNormalizedUser(lid)
								}
							}

							return normalized
						})
					)
					const targetUsers = [...new Set([...resolvedTargets, meForStatus])]
					recipientUsersForRetry = new Set()
					for (const target of rawTargets) addRetryRecipient(target)
					for (const target of targetUsers) addRetryRecipient(target)
					const statusDevices = await lookUpDevices(targetUsers, !!useUserDevicesCache, false, joinedLids)
					const meRecipients: string[] = []
					const otherRecipients: string[] = []
					const seenDevices = new Set<string>()
					for (const device of statusDevices) {
						const deviceJid = device.jid
						if (
							seenDevices.has(deviceJid) ||
							deviceJid === meId ||
							(meLid && deviceJid === meLid) ||
							isJidBot(deviceJid) ||
							isHostedLidUser(deviceJid) ||
							isHostedPnUser(deviceJid) ||
							device.device === WADeviceId.COEXISTENCE
						) {
							continue
						}

						seenDevices.add(deviceJid)
						if (isOwnDevice(deviceJid)) {
							meRecipients.push(deviceJid)
						} else {
							otherRecipients.push(deviceJid)
						}
					}

					const sessionError = await assertSessionsForSend([...meRecipients, ...otherRecipients], joinedLids, ready)
					const [meResult, otherResult] = await Promise.all([
						createParticipantNodesInternal(
							meRecipients,
							meMsg,
							extraAttrs,
							undefined,
							!!otherRecipients.length,
							false,
							undefined,
							ready,
							false,
							patchMessageBeforeSending
						),
						createParticipantNodesInternal(
							otherRecipients,
							message,
							extraAttrs,
							undefined,
							false,
							false,
							undefined,
							ready,
							false,
							patchMessageBeforeSending
						)
					]).catch((err: unknown) => {
						throw sessionError ?? err
					})
					participants.push(...meResult.nodes, ...otherResult.nodes)
					shouldIncludeDeviceIdentity =
						shouldIncludeDeviceIdentity ||
						meResult.shouldIncludeDeviceIdentity ||
						otherResult.shouldIncludeDeviceIdentity
					reportingMessage = undefined
					// WAWebSendMsgCreateFanoutStanza / WAWebStatusPublishRequestArgs: empty skmsg <enc>
					binaryNodeContent.push({ tag: 'enc', attrs: { v: '2', type: 'skmsg' } })
				} else {
					if (isGroup && groupData?.participants?.length) {
						recipientUsersForRetry = new Set()
						for (const p of groupData.participants) {
							addRetryRecipient(p.id)
							addRetryRecipient(p.lid)
							addRetryRecipient(p.phoneNumber)
						}
					} else if (isStatus) {
						recipientUsersForRetry = new Set()
						// a device JID only reaches that device, so send to users, by LID when it is known
						// (WAWebEncryptAndSendStatusMsg)
						const rawAudience = (statusJidList || []).map(target => jidNormalizedUser(target)).filter(Boolean)
						if (!rawAudience.length) {
							logger.warn({ msgId }, 'statusJidList is empty, so nobody will see this status')
						}

						const resolvedAudience = await Promise.all(
							rawAudience.map(async target => {
								if (isPnUser(target)) {
									const lid = await signalRepository.lidMapping
										.getLIDForPN(target, { useUSync: false })
										.catch(() => null)
									if (lid) {
										return jidNormalizedUser(lid)
									}
								}

								return target
							})
						)
						participantsList.push(...new Set(resolvedAudience))
						for (const target of [...rawAudience, ...resolvedAudience]) addRetryRecipient(target)
					}

					const additionalDevices = await lookUpDevices(participantsList, !!useUserDevicesCache, false, joinedLids)
					if (refreshing) refreshing.stale = false
					// Cached device lists can include this socket even when a fresh lookup excludes it.
					const senderDevice = jidDecode(meId)!.device ?? 0
					for (const device of additionalDevices) {
						if (
							!isJidMetaAI(device.jid) &&
							!isJidBot(device.jid) &&
							((device.device ?? 0) !== senderDevice || !isOwnDevice(device.jid))
						) {
							devices.push(device)
							if (recipientUsersForRetry) addRetryRecipient(device.jid)
						}
					}

					const groupAddressingMode = additionalAttributes?.['addressing_mode'] || groupData?.addressingMode || 'lid'
					if (
						config.detectGroupDistributionMismatch &&
						isGroup &&
						meLid &&
						trackParentAck &&
						!additionalAttributes?.phash &&
						!groupStatus &&
						!invokedBotJid &&
						!hasGroupStatusWrapper(message) &&
						!participantsList.some(jid => isJidMetaAI(jid) || isJidBot(jid))
					) {
						distributionHash = groupDistributionHash(devices, meLid)
						additionalAttributes = { ...additionalAttributes, phash: distributionHash }
					}

					const groupSenderIdentity = groupAddressingMode === 'lid' && meLid ? meLid : meId

					// WAWebRevokeStatusAction / WAWebRevokeMsgAction / WAWebGenerateProtocolRevokeMessageProto:
					// revokes in status@broadcast and groups carry the normalized user participant in protocolMessage.key
					if (revokedKey && message.protocolMessage?.key) {
						const currentKey = message.protocolMessage.key
						const remoteJid = currentKey.remoteJid || destinationJid
						const participantJid = currentKey.participant
							? jidNormalizedUser(currentKey.participant)
							: currentKey.fromMe
								? jidNormalizedUser(groupSenderIdentity)
								: undefined
						if (remoteJid !== currentKey.remoteJid || participantJid !== currentKey.participant) {
							message = {
								...message,
								protocolMessage: {
									...message.protocolMessage,
									key: {
										...currentKey,
										remoteJid,
										...(participantJid ? { participant: participantJid } : {})
									}
								}
							}
						}
					}

					const patched = await patchMessageBeforeSending(message)
					if (Array.isArray(patched)) {
						throw new Boom('Per-jid patching is not supported in groups')
					}

					const encodedProto = proto.Message.encode(toWireContent(patched)).finish()
					encodedProtoCache.set(patched, encodedProto)
					const bytes = writeRandomPadMax16(encodedProto)
					reportingMessage = commentContent ?? patched

					const { ciphertext, senderKeyDistributionMessage, senderKeyReplaced } =
						await signalRepository.encryptGroupMessage({
							group: destinationJid,
							data: bytes,
							meId: groupSenderIdentity
						})

					// The old map belongs to the store and may still be shared with another reader.
					const senderKeyMap: Readonly<Record<string, boolean>> = senderKeyReplaced ? {} : memoryResult.value
					if (senderKeyReplaced) groupSenderKeys.onMemoryChanged(jid, null)

					const senderKeyRecipients: string[] = []
					const newRecipients = new Set<string>()
					const anyDeviceHasKey = devices.some(device => !!senderKeyMap[device.jid])
					for (const device of devices) {
						const deviceJid = device.jid
						const hasKey = !!senderKeyMap[deviceJid] || newRecipients.has(deviceJid)
						if (
							(!hasKey || !!participant) &&
							!isJidMetaAI(deviceJid) &&
							!isJidBot(deviceJid) &&
							!isHostedLidUser(deviceJid) &&
							!isHostedPnUser(deviceJid) &&
							device.device !== WADeviceId.COEXISTENCE
						) {
							//todo: revamp all this logic
							// the goal is to follow with what I said above for each group, and instead of a true false map of ids, we can set an array full of those the app has already sent pkmsgs
							senderKeyRecipients.push(deviceJid)
							newRecipients.add(deviceJid)
						}
					}

					if (senderKeyRecipients.length) {
						logger.debug({ senderKeyJids: senderKeyRecipients }, 'sending new sender key')

						const senderKeyMsg: proto.IMessage = {
							senderKeyDistributionMessage: {
								axolotlSenderKeyDistributionMessage: senderKeyDistributionMessage,
								groupId: destinationJid
							}
						}

						const sessionError = await assertSessionsForSend(senderKeyRecipients, joinedLids, ready)

						// the sender key copies carry no mediatype or native_flow_name, and for a status no decrypt-fail either
						// (WAWebSendGroupSkmsgJob, WAWebStatusPublishRequestArgs)
						const skdmExtraAttrs: BinaryNodeAttributes =
							!isStatus && extraAttrs['decrypt-fail'] ? { 'decrypt-fail': extraAttrs['decrypt-fail'] } : {}

						// devices that got no sender key stay out of sender-key-memory, so a later send keys them
						const result = await createParticipantNodesInternal(
							senderKeyRecipients,
							senderKeyMsg,
							skdmExtraAttrs,
							undefined,
							false,
							false,
							undefined,
							ready
						).catch((err: unknown) => {
							if (isConnectionClosed(err)) throw err
							// with no device able to decrypt the skmsg, the send has failed
							if (!anyDeviceHasKey) {
								throw sessionError ?? err
							}

							logger.warn(
								{ err: describeError(err), count: senderKeyRecipients.length },
								'could not send the sender key to any new device'
							)
							return { nodes: [] as BinaryNode[], shouldIncludeDeviceIdentity: false }
						})
						shouldIncludeDeviceIdentity = shouldIncludeDeviceIdentity || result.shouldIncludeDeviceIdentity

						participants.push(...result.nodes)
						newKeyHolders = result.nodes
						if (isGroup && newKeyHolders.length) groupSenderKeys.startDelivery(jid)
					}

					binaryNodeContent.push({
						tag: 'enc',
						attrs: { v: '2', type: 'skmsg', ...extraAttrs },
						content: ciphertext
					})

					// WAWebSendGroupSkmsgJob.createBotFanoutNode: pairwise copy for inline @bot mentions in a group
					if (invokedBotJid) {
						const botFanout = await encryptInlineBotNode(invokedBotJid, message, {})
						if (botFanout) {
							binaryNodeContent.push(botFanout.node)
							shouldIncludeDeviceIdentity = shouldIncludeDeviceIdentity || botFanout.shouldIncludeDeviceIdentity
						}
					}
				}
			} else {
				// ADDRESSING CONSISTENCY: Match own identity to conversation context
				// WA Web uses our LID identity for @lid and @bot chats (WAWebSendUserMsgJob)
				const useLidIdentity = (isLid || isBot) && !!meLid
				const ownId = useLidIdentity ? meLid : meId
				if (useLidIdentity) {
					logger.debug({ to: jid, ownId }, 'Using LID identity for @lid/@bot conversation')
				} else {
					logger.debug({ to: jid, ownId }, 'Using PN identity for @s.whatsapp.net conversation')
				}

				const { user: ownUser } = jidDecode(ownId)!
				if (!participant) {
					const patchedForReporting = await patchMessageBeforeSending(message, [jid])
					reportingMessage = Array.isArray(patchedForReporting)
						? patchedForReporting.find(item => item.recipientJid === jid) || patchedForReporting[0]
						: patchInteractiveMessageForDevice(patchedForReporting, jid)
				}

				if (missedDevices) {
					devices.push(...missedDevices)
					additionalAttributes = { ...additionalAttributes, device_fanout: 'false' }
				} else if (!isRetryResend) {
					const targetUserServer = isBot ? 'bot' : isLid ? 'lid' : 's.whatsapp.net'
					devices.push({
						user,
						device: 0,
						jid: jidEncode(user, targetUserServer, 0) // rajeh, todo: this entire logic is convoluted and weird.
					})

					if (user !== ownUser) {
						const ownUserServer = useLidIdentity ? 'lid' : 's.whatsapp.net'
						const ownUserForAddressing = useLidIdentity ? jidDecode(meLid)!.user : jidDecode(meId)!.user

						devices.push({
							user: ownUserForAddressing,
							device: 0,
							jid: jidEncode(ownUserForAddressing, ownUserServer, 0)
						})
					}

					if (additionalAttributes?.['category'] !== 'peer') {
						// Clear placeholders and enumerate actual devices
						devices.length = 0

						// Use conversation-appropriate sender identity
						const senderIdentity = useLidIdentity
							? jidEncode(jidDecode(meLid)?.user!, 'lid', undefined)
							: jidEncode(jidDecode(meId)?.user!, 's.whatsapp.net', undefined)

						// Enumerate devices for sender and target with consistent addressing.
						// In the chat with ourselves they are the same user, and each device gets one copy
						// (WAWebDBDeviceListFanout).
						const users = user === ownUser ? [senderIdentity] : [senderIdentity, jid]

						directSetup = startDirectSetup(jid)
						const sessionDevices = await lookUpDevices(users, true, false, joinedLids)
						devices.push(...sessionDevices)
						if (trackParentAck && !isBot) {
							const sentTo = new Set(sessionDevices.map(device => device.jid))
							const options = {
								messageId: msgId,
								sendOverrides,
								additionalAttributes,
								additionalNodes,
								encMediaType,
								commentContent
							}
							onOtherDevices = hash =>
								runDetached(
									() =>
										sendToMissedDevices({ jid, id: msgId, hash }, users, sentTo, missed =>
											relayMessageInternal(jid, message, { ...options, missedDevices: missed })
										),
									logger,
									{ op: 'sendToMissedDevices', msgId }
								)
						}

						logger.debug(
							{
								deviceCount: devices.length,
								devices: devices.map(d => `${d.user}:${d.device}@${jidDecode(d.jid)?.server}`)
							},
							'Device enumeration complete with unified addressing'
						)
					}
				}

				const allRecipients: string[] = []
				const meRecipients: string[] = []
				const otherRecipients: string[] = []
				for (const { jid } of devices) {
					const isExactSenderDevice = jid === meId || (meLid && jid === meLid)
					if (isExactSenderDevice) {
						logger.debug({ jid, meId, meLid }, 'Skipping exact sender device (whatsmeow pattern)')
						continue
					}

					if (isOwnDevice(jid)) {
						meRecipients.push(jid)
					} else {
						otherRecipients.push(jid)
					}

					allRecipients.push(jid)
				}

				const sessionError = await assertSessionsForSend(allRecipients, joinedLids, ready)
				if (directSetup?.waitForEarlier) await directSetup.waitForEarlier()
				directSetup?.finish()

				const isPeerCategory = additionalAttributes?.['category'] === 'peer'
				const [
					{ nodes: meNodes, shouldIncludeDeviceIdentity: s1 },
					{ nodes: otherNodes, shouldIncludeDeviceIdentity: s2 }
				] = await Promise.all([
					// For own devices: peer control messages go directly to the primary phone without DSM wrapping;
					// ordinary 1:1 chat copies use DSM when available.
					createParticipantNodesInternal(
						meRecipients,
						isPeerCategory ? message : meMsg || message,
						extraAttrs,
						undefined,
						!!otherRecipients.length,
						!isPeerCategory,
						undefined,
						ready,
						isPeerCategory,
						patchMessageBeforeSending
					),
					createParticipantNodesInternal(
						otherRecipients,
						message,
						extraAttrs,
						meMsg,
						false,
						!isPeerCategory,
						encodedProtoCache,
						ready,
						false,
						patchMessageBeforeSending
					)
				]).catch((err: unknown) => {
					throw sessionError ?? err
				})
				participants.push(...meNodes)
				participants.push(...otherNodes)

				const inlineBotEncAttrs = invokedBotJid ? { ...extraAttrs } : undefined

				shouldIncludeDeviceIdentity = shouldIncludeDeviceIdentity || s1 || s2

				// WAWebSendMsgCreateFanoutStanza: pairwise copy inside <bot> for inline @bot mentions in a 1:1 chat
				if (invokedBotJid) {
					const botFanout = await encryptInlineBotNode(invokedBotJid, message, inlineBotEncAttrs ?? {})
					if (botFanout) {
						binaryNodeContent.push(botFanout.node)
						shouldIncludeDeviceIdentity = shouldIncludeDeviceIdentity || botFanout.shouldIncludeDeviceIdentity
					}
				}
			}

			if (isRetryResend) {
				const isMe = isOwnDevice(participant!.jid)
				// the resend goes through the same hook as the first send, which hands it our own pairwise copies wrapped
				const wasPairwise = !isGroupOrStatus || isStatusReaction || !!normalizedMsg?.messageHistoryBundle
				const wrapBeforePatch = isMe && wasPairwise
				const { perRecipient, messages } = await patchForRecipients(
					wrapBeforePatch ? meMsg : message,
					[participant!.jid],
					wasPairwise,
					patchMessageBeforeSending
				)
				const patchedMessage = messages.find(item => item.recipientJid === participant!.jid)?.message
				if (!patchedMessage) {
					throw new Boom('patchMessageBeforeSending returned no message for the device that asked for a resend', {
						statusCode: 400,
						data: { jid: participant!.jid }
					})
				}

				let messageToSend = patchedMessage
				// pairwise sends never carried the sender key, so their resends don't either
				if (!wasPairwise && (!isGroup || (await groupSenderKeys.hasCurrentKey(jid, participant!.jid)))) {
					let groupSenderIdentity: string | undefined
					if (meLid && (await signalRepository.hasSenderKey({ group: destinationJid, meId: meLid }))) {
						groupSenderIdentity = meLid
					} else if (await signalRepository.hasSenderKey({ group: destinationJid, meId })) {
						groupSenderIdentity = meId
					}

					if (groupSenderIdentity) {
						try {
							const skdm = await signalRepository.getSenderKeyDistributionMessage({
								group: destinationJid,
								meId: groupSenderIdentity
							})
							messageToSend = {
								...patchedMessage,
								senderKeyDistributionMessage: {
									groupId: destinationJid,
									axolotlSenderKeyDistributionMessage: skdm
								}
							}
						} catch (err) {
							logger.warn(
								{ err: describeError(err), jid: destinationJid },
								'failed to build SKDM for retry, sending without it'
							)
						}
					}
				}

				const retryMessage =
					isMe && !wrapBeforePatch
						? {
								deviceSentMessage: { destinationJid, message: messageToSend },
								messageContextInfo: messageToSend.messageContextInfo
							}
						: messageToSend
				// a 1:1 first send adapts copy buttons to each device, unless the hook picked the messages
				const encodedMessageToSend = encodeWAMessage(
					toWireContent(
						isGroupOrStatus || perRecipient
							? retryMessage
							: patchInteractiveMessageForDevice(retryMessage, participant!.jid)
					)
				)

				// WAWebHandleRetryRequest ensures the requester's session before resending
				assertOpenForSend()
				await assertSessions([participant!.jid])

				const { type, ciphertext: encryptedContent } = await signalRepository.encryptMessage({
					data: encodedMessageToSend,
					jid: participant!.jid
				})

				binaryNodeContent.push({
					tag: 'enc',
					attrs: {
						v: '2',
						type,
						count: participant!.count.toString(),
						// the same enc attributes as the first send; phash describes a fan-out, not this resend
						...(extraAttrs['mediatype'] ? { mediatype: extraAttrs['mediatype'] } : {}),
						...(extraAttrs['decrypt-fail'] ? { 'decrypt-fail': extraAttrs['decrypt-fail'] } : {})
					},
					content: encryptedContent
				})
			}

			if (participants.length) {
				if (additionalAttributes?.['category'] === 'peer') {
					const peerNode = participants[0]?.content?.[0] as BinaryNode
					if (peerNode) {
						binaryNodeContent.push(peerNode) // push only enc
					}
				} else {
					binaryNodeContent.push({
						tag: 'participants',
						attrs: {},

						content: participants
					})
				}
			}

			const isEdit =
				Number(normalizedMsg?.secretEncryptedMessage?.secretEncType) === SECRET_ENC_TYPE.EVENT_EDIT ||
				protocolMsg?.type === proto.Message.ProtocolMessage.Type.MESSAGE_EDIT

			// WA Web never attaches peer_recipient_* or tctoken to peer (AppStateSync) messages
			const isPeerMessage = additionalAttributes?.['category'] === 'peer'
			const peerRecipientAttrs: BinaryNodeAttributes = {}
			const shouldAttachPeerRecipientAttrs =
				!isGroupOrStatus &&
				!isNewsletter &&
				!isPeerMessage &&
				!isJidBroadcast(destinationJid) &&
				isRegularUser(destinationJid) &&
				(!isRetryResend || isOwnDevice(participant!.jid))

			if (shouldAttachPeerRecipientAttrs) {
				if (isLid) {
					// WAWebSendMsgCreateFanoutStanza / WAWebSendMsgCreateDeviceStanza:
					// carry the recipient's stored PN and username so our other devices map the chat (WAWebProcessPhoneNumberMapping)
					if (!additionalAttributes?.['recipient_pn']) {
						const peerPn =
							meLid && areJidsSameUser(destinationJid, meLid)
								? meId
								: await signalRepository.lidMapping.getPNForLID?.(destinationJid).catch(() => null)
						const normalizedPeerPn = peerPn ? jidNormalizedUser(peerPn) : undefined
						if (normalizedPeerPn && isPnUser(normalizedPeerPn)) {
							peerRecipientAttrs.peer_recipient_pn = normalizedPeerPn
						}
					}

					if (serverProps.usernameContactDisplay) {
						const peerUsername = getKnownUsername(destinationJid)
						if (peerUsername) {
							peerRecipientAttrs.peer_recipient_username = peerUsername
						}
					}
				} else if (isPnUser(jidNormalizedUser(destinationJid)) && !additionalAttributes?.['recipient_pn']) {
					// Use only stored mappings; never trigger a USync lookup per send
					const peerPn = jidNormalizedUser(destinationJid) // turns @c.us into @s.whatsapp.net
					const peerLid = areJidsSameUser(peerPn, meId)
						? meLid
						: await signalRepository.lidMapping.getLIDForPN?.(peerPn, { useUSync: false }).catch(() => null)
					const normalizedPeerLid = peerLid ? jidNormalizedUser(peerLid) : undefined
					if (normalizedPeerLid && isLidUser(normalizedPeerLid)) {
						peerRecipientAttrs.peer_recipient_lid = normalizedPeerLid
					}
				}
			}

			const stanza: BinaryNode = {
				tag: 'message',
				attrs: {
					id: msgId,
					to: destinationJid,
					type: getMessageType(message),
					// WAWebSendMsgCommonApi.getEditAttrValue: edits carry edit="1", on retries too (WAWebSendMsgCreateDeviceStanza)
					...(isEdit ? { edit: '1' } : {}),
					...peerRecipientAttrs,
					...(additionalAttributes || {})
				},
				content: binaryNodeContent
			}

			// A retry can come from getMessage after a restart, without the original send options.
			if (isRetryResend && !stanza.attrs.edit) {
				const edit = getEditAttribute(normalizedMsg, isGroup)
				if (edit) stanza.attrs.edit = edit
			}

			// if the participant to send to is explicitly specified (generally retry recp)
			// ensure the message is only sent to that person
			// if a retry receipt is sent to everyone -- it'll fail decryption for everyone else who received the msg
			if (participant) {
				if (isGroupOrStatus) {
					stanza.attrs.to = destinationJid
					stanza.attrs.participant = participant.jid
				} else if (isOwnDevice(participant.jid)) {
					// our other devices learn the chat from recipient, whether they are addressed by PN or LID
					stanza.attrs.to = participant.jid
					stanza.attrs.recipient = destinationJid
				} else {
					stanza.attrs.to = participant.jid
				}
			} else {
				stanza.attrs.to = destinationJid
			}

			if (shouldIncludeDeviceIdentity) {
				;(stanza.content as BinaryNode[]).push({
					tag: 'device-identity',
					attrs: {},
					content: encodeSignedDeviceIdentity(authState.creds.account!, true)
				})

				logger.debug({ jid }, 'adding device identity')
			}

			// WAWebReportingTokenUtils: there is nobody to report in the chat with yourself
			const ownIdHere = isLid ? meLid : meId
			const isNoteToSelf = !isGroupOrStatus && !!ownIdHere && areJidsSameUser(destinationJid, ownIdHere)
			if (
				!isNewsletter &&
				!isRetryResend &&
				!isNoteToSelf &&
				reportingMessage?.messageContextInfo?.messageSecret &&
				shouldIncludeReportingToken(reportingMessage)
			) {
				try {
					const encoded =
						encodedProtoCache.get(reportingMessage) ?? proto.Message.encode(toWireContent(reportingMessage)).finish()
					// a comment is reported by its own text, sent from our LID (WAWebReportingTokenUtils)
					const reportingKey: WAMessageKey = commentContent
						? { id: msgId, fromMe: false, remoteJid: destinationJid, participant: jidNormalizedUser(meLid) }
						: { id: msgId, fromMe: true, remoteJid: destinationJid, participant: participant?.jid }
					const reportingNode = await getMessageReportingToken(encoded, reportingMessage, reportingKey)
					if (reportingNode) {
						;(stanza.content as BinaryNode[]).push(reportingNode)
						logger.trace({ jid }, 'added reporting token to message')
					}
				} catch (error: any) {
					logger.warn({ jid, trace: error?.stack }, 'failed to attach reporting token')
				}
			}

			// WA Web never attaches tctoken to peer (AppStateSync) or bot messages
			const is1on1Send = !isGroup && !isRetryResend && !isStatus && !isNewsletter && !isPeerMessage && !isBot

			// Resolve destination to LID for tctoken storage — matches Signal session key pattern
			const tcTokenJid = is1on1Send ? await resolveTcTokenJid(destinationJid, getLIDForPN) : destinationJid
			const contactTcTokenData = is1on1Send ? await authState.keys.get('tctoken', [tcTokenJid]) : {}
			const existingTokenEntry = contactTcTokenData[tcTokenJid]
			let tcTokenBuffer = existingTokenEntry?.token

			// Treat expired tokens the same as missing
			if (tcTokenBuffer?.length && isTcTokenExpired(existingTokenEntry?.timestamp, serverProps.tcTokenLifetime)) {
				logger.debug({ jid: destinationJid, timestamp: existingTokenEntry?.timestamp }, 'tctoken expired')
				tcTokenBuffer = undefined
			}

			if (
				existingTokenEntry?.token?.length &&
				canDeleteTcToken(existingTokenEntry.timestamp, serverProps.tcTokenLifetime)
			) {
				// Preserve senderTimestamp so the fire-and-forget issuance dedupe survives cleanup.
				const cleared =
					existingTokenEntry.senderTimestamp !== undefined
						? { token: Buffer.alloc(0), senderTimestamp: existingTokenEntry.senderTimestamp }
						: null
				try {
					await authState.keys.set({ tctoken: { [tcTokenJid]: cleared } })
				} catch (err: any) {
					logger.debug({ jid: destinationJid, err: err?.message }, 'failed to persist tctoken expiry cleanup')
				}
			}

			if (tcTokenBuffer?.length && serverProps.privacyTokenOn1to1) {
				;(stanza.content as BinaryNode[]).push({
					tag: 'tctoken',
					attrs: {},
					content: tcTokenBuffer
				})
			} else if (
				serverProps.nctTokenSendEnabled &&
				meLid &&
				is1on1Send &&
				authState.creds.nctSalt?.length &&
				isRegularUser(destinationJid) &&
				isLidUser(tcTokenJid) &&
				isRegularUser(tcTokenJid) &&
				!isOwnDevice(destinationJid) &&
				!isOwnDevice(tcTokenJid) &&
				!additionalNodes?.some(node => node.tag === 'tctoken' || node.tag === 'cstoken')
			) {
				;(stanza.content as BinaryNode[]).push({
					tag: 'cstoken',
					attrs: {},
					content: hmacSign(Buffer.from(jidNormalizedUser(tcTokenJid)), authState.creds.nctSalt)
				})
			}

			if (additionalNodes && additionalNodes.length > 0) {
				;(stanza.content as BinaryNode[]).push(...additionalNodes)
			}

			if (isBot && !isRetryResend && !(stanza.content as BinaryNode[]).some(node => node.tag === 'bot')) {
				;(stanza.content as BinaryNode[]).push(buildDirectBotNode(jid))
			}

			// derived from the message, so a retry resending the stored vote, event answer or poll option keeps its markers
			const addonMetaAttrs =
				isRetryResend && getPollCreationMessage(message)
					? { polltype: 'creation' }
					: (getPollAddOptionMetaNode(message)?.attrs ?? getAddonMetaAttrs(message))
			if (addonMetaAttrs) {
				const content = stanza.content as BinaryNode[]
				const meta = content.find(node => node.tag === 'meta')
				if (meta) {
					Object.assign(meta.attrs, addonMetaAttrs)
				} else {
					content.push({ tag: 'meta', attrs: addonMetaAttrs })
				}
			}

			// Retries resend the stored post, so the wrapper alone also marks it (WAWebHandleRetryRequest)
			isGroupStatusSend = isGroup && (!!groupStatus || hasGroupStatusWrapper(message))
			if (isGroupStatusSend) {
				if (!isRetryResend && hasGroupStatusWrapper(message)) {
					rememberGroupStatusId(ev, destinationJid, msgId)
				}

				const content = stanza.content as BinaryNode[]
				const meta = content.find(node => node.tag === 'meta')
				if (meta) {
					meta.attrs.is_group_status = 'true'
				} else {
					content.push({ tag: 'meta', attrs: { is_group_status: 'true' } })
				}
			}

			// WAWebSendMsgMetaNode.getStatusContentType / WAWebStatusPublishRequestArgs:
			// status reactions and group status addons (not posts or revokes) carry <meta content_type="add_on">
			const isGroupStatusAddonSend =
				isGroupStatusSend && !hasGroupStatusWrapper(message) && isGroupStatusAddon(message) && !protocolMsg
			if (isStatusReaction || isGroupStatusAddonSend) {
				const content = stanza.content as BinaryNode[]
				const meta = content.find(node => node.tag === 'meta')
				if (meta) {
					meta.attrs.content_type = 'add_on'
				} else {
					content.push({ tag: 'meta', attrs: { content_type: 'add_on' } })
				}
			}

			if (sendOverrides) applySendOverrides(stanza, sendOverrides)
			logger.debug({ msgId }, `sending message to ${participants.length} devices`)

			if (trackParentAck) {
				await sendWithAckTracking(stanza, !!awaitServerAck, true, distributionHash, onOtherDevices)
			} else {
				await sendNode(stanza)
			}

			// Mark devices as holding the sender key only after the distribution was sent.
			if (newKeyHolders.length) {
				try {
					const memory = await authState.keys.transaction(async () => {
						const current = await authState.keys.get('sender-key-memory', [jid])
						const next = { ...current[jid] }
						// Filled in a loop: Object.fromEntries and a spread could take V8 4 MB more for a group with 511 devices.
						for (const { attrs } of newKeyHolders) next[attrs.jid!] = true
						await authState.keys.set({ 'sender-key-memory': { [jid]: next } })
						return next
					}, `sender-key-memory:${jid}`)
					groupSenderKeys.onMemoryChanged(jid, memory)
					if (isGroup) groupSenderKeys.endDelivery(jid)
				} catch (err) {
					groupSenderKeys.replaceBeforeNextSend(jid)
					logger.warn(
						{ msgId, err: describeError(err) },
						'message sent but sender-key delivery markers could not be saved'
					)
				}
			}

			// WA Web skips protocol messages (TcTokenChatAction: isRegularUser).
			if (is1on1Send && !normalizeMessageContent(message)?.protocolMessage) {
				// The entry read before the send only tells that nothing is due, and only while it is still stored
				// under the same JID: a LID learned in the meantime has an entry of its own. Otherwise all of it is
				// looked up again.
				const isDue = () => shouldSendNewTcToken(existingTokenEntry?.senderTimestamp, serverProps.tcTokenSentLifetime)
				const isUpToDate = async () => {
					if (isDue()) return false
					const storageJid = await resolveTcTokenJid(destinationJid, getLIDForPN).catch(() => undefined)
					// the lookup can take a while
					return storageJid === tcTokenJid && !isDue()
				}

				void isUpToDate().then(upToDate => {
					if (!upToDate) return issueTcTokenIfNeeded(tcTokenSocket, destinationJid, logger)
				})
			}

			// Add message to retry cache if enabled
			if (messageRetryManager && !participant && !missedDevices) {
				// addons are not wrapped, so keep the flag for retries (WAWebAddonRetryRequestUtils)
				messageRetryManager.addRecentMessage(destinationJid, msgId, message, {
					groupStatus: isGroupStatusSend,
					sendOverrides
				})
			}

			if (sentMessageRecipients && !participant && recipientUsersForRetry) {
				const users = recipientUsersForRetry
				const last = lastRecipients.get(destinationJid)
				const shared = last && hasSameItems(last, users) ? last : users
				lastRecipients.set(destinationJid, shared)
				sentMessageRecipients.set(`${destinationJid}\u0000${msgId}`, shared)
			}

			if (revokedKey?.id) {
				// WhatsApp Web drops the secret of a message it revokes. Done only after the send,
				// so a revoke that fails to go out leaves the message usable
				void messageSecretStore.forget([{ ...revokedKey, remoteJid: destinationJid }])
				// a retry receipt for the revoked message must not resend its content
				messageRetryManager?.deleteRecentMessage(destinationJid, revokedKey.id)
				sentMessageRecipients?.delete(`${destinationJid}\u0000${revokedKey.id}`)
			}
		}).catch(err => {
			directSetup?.finish()
			if (revokedKey?.id) revokedMessages.delete(revokedKey.id)
			throw err
		})

		return msgId
	}

	/** Keeps a scheduled message you sent, so the post notification can show it and it can be unscheduled */
	const rememberScheduledMessage = async (
		key: WAMessageKey,
		scheduled: ReturnType<typeof encryptScheduledMessage>,
		scheduledTimestamp: number
	) => {
		const pending: PendingScheduledMessage = {
			key: {
				remoteJid: key.remoteJid,
				fromMe: true,
				id: key.id,
				participant: key.participant,
				device: jidDecode(authState.creds.me?.id)?.device
			},
			encIv: Buffer.from(scheduled.encIv).toString('base64'),
			encPayload: Buffer.from(scheduled.encPayload).toString('base64'),
			outerMessageSecret: Buffer.from(scheduled.messageSecret).toString('base64'),
			revealKey: Buffer.from(scheduled.revealKey).toString('base64'),
			scheduledTimestamp
		}
		try {
			await scheduledMessageCache.set(pendingScheduledMessageCacheKey(scheduled.revealKeyId), pending)
			await scheduledMessageCache.set(sentScheduledMessageCacheKey(key.remoteJid!, key.id!), scheduled.revealKeyId)
		} catch (error) {
			logger.warn({ error: describeError(error), key }, 'scheduled message could not be stored')
		}
	}

	const forgetScheduledMessage = async (key: WAMessageKey, revealKeyId: string) => {
		await scheduledMessageCache.del(pendingScheduledMessageCacheKey(revealKeyId))
		await scheduledMessageCache.del(sentScheduledMessageCacheKey(key.remoteJid!, key.id!))
	}

	/**
	 * Cancels a message you scheduled with this socket, before it is posted.
	 * Like WAWebScheduledMsgUnscheduleDirectSend: a MESSAGE_UNSCHEDULE protocol message with edit="7"
	 * and `<meta type="scheduled_message"><key rkid/></meta>`
	 */
	const unscheduleMessage = async (jid: string, key: WAMessageKey) => {
		if (!key.id) {
			throw new Boom('The scheduled message key needs an id', { statusCode: 400 })
		}

		const revealKeyId = await scheduledMessageCache.get<string>(sentScheduledMessageCacheKey(jid, key.id))
		if (!revealKeyId) {
			throw new Boom('No scheduled message from this socket has this key', { statusCode: 404 })
		}

		// once posted, the record is gone and the message can only be deleted
		if (!(await scheduledMessageCache.get(pendingScheduledMessageCacheKey(revealKeyId)))) {
			await scheduledMessageCache.del(sentScheduledMessageCacheKey(jid, key.id))
			throw new Boom('This scheduled message was already posted or unscheduled', { statusCode: 404 })
		}

		const target: WAMessageKey = {
			remoteJid: jid,
			fromMe: true,
			id: key.id,
			...(key.participant ? { participant: key.participant } : {})
		}
		await relayMessage(
			jid,
			{ protocolMessage: { key: target, type: proto.Message.ProtocolMessage.Type.MESSAGE_UNSCHEDULE } },
			{
				messageId: generateMessageIDV2(authState.creds.me?.id),
				additionalAttributes: { edit: '7' },
				additionalNodes: [buildScheduledMessageMetaNode(revealKeyId)]
			}
		)
		await forgetScheduledMessage(target, revealKeyId)
		ev.emit('messages.update', [
			{ key: target, update: { message: null, messageStubType: proto.WebMessageInfo.StubType.REVOKE } }
		])
	}

	const relayMessageInternal = afterTransaction(authState.keys, relay)

	const relayInOrder = (...[jid, message, options]: Parameters<typeof relayMessageInternal>) => {
		if (isJidGroup(jid) || isJidStatusBroadcast(jid)) {
			// Keep sender-key chain order and sender-key memory updates in wire order per group.
			const checkConnection = watchConnection()
			return groupRelayMutex.mutex(jid, () => {
				checkConnection('unchanged')
				return relayMessageInternal(jid, message, options)
			})
		}

		return relayMessageInternal(jid, message, options)
	}

	const relayMessage = (jid: string, message: proto.IMessage, options: MessageRelayOptions) =>
		relayInOrder(jid, message, options)

	const resetGroupSenderKeyMemory = (jid: string) =>
		groupRelayMutex.mutex(jid, async () => {
			groupSenderKeys.startDelivery(jid)
			await authState.keys.transaction(
				async () => authState.keys.set({ 'sender-key-memory': { [jid]: null } }),
				`sender-key-memory:${jid}`
			)
			groupSenderKeys.onMemoryChanged(jid, null)
		})

	/**
	 * The next group send gives this device the sender key again; the others keep theirs
	 * (WAWebUpdateLocalSignalSession: markForgetSenderKey with the requester only).
	 * If the device isn't listed and has no known LID/PN mapping, the whole group is reset instead.
	 */
	const forgetGroupSenderKey = async (groupJid: string, deviceJid: string) => {
		const { lidMapping } = signalRepository
		// the memory is keyed in the group's addressing, the retry may come in the other one
		const isLidJid = (jid: string) => !!isLidUser(jid) || !!isHostedLidUser(jid)
		const alternate = await (
			isLidJid(deviceJid) ? lidMapping.getPNForLID(deviceJid) : lidMapping.getLIDForPN(deviceJid, { useUSync: false })
		).catch((err: unknown) => {
			logger.warn({ err: describeError(err), deviceJid }, 'failed to map the device that needs the sender key')
			return null
		})
		const isDevice = (jid: string) =>
			[deviceJid, alternate].some(
				device =>
					!!device &&
					// a LID can share its digits with someone else's phone number
					isLidJid(jid) === isLidJid(device) &&
					areJidsSameUser(jid, device) &&
					(jidDecode(jid)?.device ?? 0) === (jidDecode(device)?.device ?? 0)
			)

		const forget = async () => {
			const changed = await authState.keys.transaction(async () => {
				const { [groupJid]: memory } = await authState.keys.get('sender-key-memory', [groupJid])
				if (!memory) return
				const found = Object.keys(memory).some(isDevice)
				// without a mapping the device may be listed under an address we can't match, so everyone gets the key again
				if (found || !alternate) {
					// a device can ask many times before the next message
					if (!Object.entries(memory).some(([jid, hasKey]) => hasKey && (!found || isDevice(jid)))) return
					// They stay listed: the key is still replaced when one of them leaves
					const next = Object.fromEntries(
						Object.entries(memory).map(([jid, hasKey]) => [jid, hasKey && found && !isDevice(jid)])
					)
					await authState.keys.set({ 'sender-key-memory': { [groupJid]: next } })
					return { next, forgotten: Object.keys(memory).filter(jid => !next[jid]) }
				}
			}, `sender-key-memory:${groupJid}`)
			if (!changed) return
			groupSenderKeys.onMemoryChanged(groupJid, changed.next)
			groupSenderKeys.onDevicesForgotten(groupJid, changed.forgotten)
		}

		await groupSenderKeys.track(() => groupRelayMutex.mutex(groupJid, forget))
	}

	const ackTimeout = config.defaultQueryTimeoutMs
	const ackRetention = 2 * (ackTimeout || 60_000)

	const waitForAck = async (entry: PendingNewsletterAck) => {
		if (!ackTimeout) {
			entry.cancelExpiry?.()
		}

		entry.waiters = (entry.waiters ?? 0) + 1
		let ack: BinaryNode | Boom
		try {
			ack = await promiseTimeout<BinaryNode | Boom>(ackTimeout, resolve => {
				void entry.result.then(resolve)
			})
		} finally {
			entry.waiters--
			if (!entry.waiters && entry.expired) {
				entry.finish()
			}
		}

		if (ack instanceof Boom) {
			throw ack
		}

		assertNodeErrorFree(ack)
		if (ack.attrs.error) {
			throw new Boom('Server rejected the message', { statusCode: Number(ack.attrs.error) || 502 })
		}
	}

	const sendWithAckTracking = async (
		stanza: BinaryNode,
		mutation: boolean,
		trackParentAck: boolean,
		distributionHash?: string,
		onOtherDevices?: PendingNewsletterAck['onOtherDevices']
	) => {
		// Both channels and caller-supplied message IDs can reuse an ID across destinations.
		const jid = stanza.attrs.to!
		const id = stanza.attrs.id!
		const key = messageAckKey(jid, id)
		const isNewsletter = isJidNewsletter(jid)
		const pending = pendingMessageAcks.get(key)
		if (mutation && pending && !pending.mutation) {
			await waitForAck(pending)
		}

		if (pendingMessageAcks.has(key)) {
			// a send that must be acknowledged cannot share another send's acknowledgement
			if (!isNewsletter && mutation) {
				throw new Boom('A message with this ID is already awaiting acknowledgement', { statusCode: 409 })
			}

			if (!isNewsletter) {
				// A reused ID makes it impossible to tell which distribution the ACK describes.
				if (pending) pending.distributionHash = undefined
				await sendNode(stanza)
				return
			}

			throw new Boom('A channel operation is already awaiting acknowledgement for this message', { statusCode: 409 })
		}

		if (isNewsletter && !mutation) {
			newsletterServerIds?.delete(key)
		}

		let response: BinaryNode | Boom | undefined
		let settled = false
		let finish!: PendingNewsletterAck['finish']
		const result = new Promise<BinaryNode | Boom>(resolve => {
			finish = ack => {
				if (settled) return
				settled = true
				response = ack
				clearTimeout(expiry)
				if (pendingMessageAcks.get(key) === entry) {
					pendingMessageAcks.delete(key)
				}

				resolve(
					ack ??
						new Boom(
							isNewsletter
								? 'Timed out waiting for a channel acknowledgement'
								: 'Timed out waiting for a message acknowledgement',
							{
								statusCode: DisconnectReason.timedOut
							}
						)
				)

				if (
					entry.onOtherDevices &&
					ack &&
					!(ack instanceof Boom) &&
					!ack.attrs.error &&
					!getBinaryNodeChild(ack, 'error') &&
					ack.attrs.phash
				) {
					entry.onOtherDevices(ack.attrs.phash)
				}

				if (
					entry.distributionHash &&
					ack &&
					!(ack instanceof Boom) &&
					!ack.attrs.error &&
					!ack.attrs.edit &&
					!ack.attrs.participant &&
					!getBinaryNodeChild(ack, 'error') &&
					ack.attrs.phash &&
					/^2:[A-Za-z0-9+/]{8}$/.test(ack.attrs.phash) &&
					ack.attrs.phash !== entry.distributionHash
				) {
					groupRefresh ??= makeBoundedLRU(1024)
					groupRefresh.set(jid, { stale: true, notBefore: groupRefresh.get(jid)?.notBefore ?? 0 })
					ev.emit('messages.distribution-mismatch', { key: { remoteJid: jid, id, fromMe: true } })
				}
			}
		})

		// A child may still be waiting when query timeouts are disabled.
		// A child that is still waiting keeps the entry until its own deadline.
		const expire = () => {
			if (entry.waiters) {
				entry.expired = true
			} else {
				finish()
			}
		}

		const expiry = trackParentAck && !ackTimeout ? undefined : setTimeout(expire, ackRetention)
		expiry?.unref()
		const entry: PendingNewsletterAck = { mutation, result, finish, cancelExpiry: () => clearTimeout(expiry) }
		if (distributionHash) entry.distributionHash = distributionHash
		if (onOtherDevices) entry.onOtherDevices = onOtherDevices
		pendingMessageAcks.set(key, entry)

		try {
			const sending = sendNode(stanza)
			await (mutation ? Promise.all([sending, waitForAck(entry)]) : sending)
		} catch (err) {
			const retainMutation = mutation && err instanceof Boom && err.output.statusCode === DisconnectReason.timedOut
			if (!retainMutation && pendingMessageAcks.get(key) === entry) {
				finish()
			}

			throw err
		}

		// Use only the ACK captured by this send, even if the same ID has since been reused.
		if (response && !(response instanceof Boom) && !response.attrs.error && !getBinaryNodeChild(response, 'error')) {
			return response.attrs.server_id
		}
	}

	const getMessageType = (message: proto.IMessage) => {
		const normalizedMessage = normalizeMessageContent(message)
		if (!normalizedMessage) return 'text'

		if (normalizedMessage.reactionMessage || normalizedMessage.encReactionMessage) {
			return 'reaction'
		}

		if (
			normalizedMessage.pollCreationMessage ||
			normalizedMessage.pollCreationMessageV2 ||
			normalizedMessage.pollCreationMessageV3 ||
			normalizedMessage.pollCreationMessageV5 ||
			normalizedMessage.pollCreationMessageV6 ||
			normalizedMessage.pollUpdateMessage ||
			Number(normalizedMessage.secretEncryptedMessage?.secretEncType) === SECRET_ENC_TYPE.POLL_EDIT ||
			// secretEncType 5 is poll add-option; recipients ignore it as 'text'
			Number(normalizedMessage.secretEncryptedMessage?.secretEncType) === SECRET_ENC_TYPE.POLL_ADD_OPTION
		) {
			return 'poll'
		}

		if (
			normalizedMessage.eventMessage ||
			normalizedMessage.encEventResponseMessage ||
			Number(normalizedMessage.secretEncryptedMessage?.secretEncType) === SECRET_ENC_TYPE.EVENT_EDIT
		) {
			return 'event'
		}

		if (getEncMediaType(normalizedMessage)) {
			return 'media'
		}

		return 'text'
	}

	const reportChat = async (jid: string, { messages, subject }: ReportChatOptions): Promise<ReportChatResult> => {
		const reported = readReportedJid(jid)
		// checks the messages, so it comes before the question for the name of the group
		const report = buildChatReport({
			jid: reported,
			messages,
			subject,
			getMessageType,
			getMediaType: getEncMediaType
		})
		if (isJidGroup(reported)) {
			report.attrs.subject ??=
				(await cachedGroupMetadata?.(reported))?.subject ?? (await groupMetadata(reported)).subject
		}

		const reply = await query({
			tag: 'iq',
			attrs: { to: S_WHATSAPP_NET, type: 'set', xmlns: 'spam' },
			content: [report]
		})
		const reportId = getBinaryNodeChild(reply, 'report')?.attrs.id
		return reportId ? { reportId } : {}
	}

	const issuePrivacyTokens = async (jids: string[], timestamp?: number) => {
		const t = (timestamp ?? unixTimestampSeconds()).toString()
		const result = await query({
			tag: 'iq',
			attrs: {
				to: S_WHATSAPP_NET,
				type: 'set',
				xmlns: 'privacy'
			},
			content: [
				{
					tag: 'tokens',
					attrs: {},
					content: jids.map(jid => ({
						tag: 'token',
						attrs: {
							jid: jidNormalizedUser(jid),
							t,
							type: 'trusted_contact'
						}
					}))
				}
			]
		})

		return result
	}

	const tcTokenSocket = { authState, signalRepository, serverProps, issuePrivacyTokens }

	const waUploadToServer = getWAUploadToServer(config, refreshMediaConn)
	if (config.reuseUploads !== false) {
		rememberUploads(waUploadToServer)
	}

	const waitForMsgMediaUpdate = bindWaitForEvent(ev, 'messages.media-update')

	const clearMessageAcks = () => {
		const error = new Boom('Connection Closed', { statusCode: DisconnectReason.connectionClosed })
		for (const pending of pendingMessageAcks.values()) {
			pending.finish(error)
		}
	}

	registerConnectionEndHandler(clearMessageAcks)
	registerSocketEndHandler(() => {
		clearMessageAcks()
		if (!config.userDevicesCache && userDevicesCache.close) {
			userDevicesCache.close()
		}

		// `mediaConn` clearing now lives in the base socket's own
		// teardown.
		if (messageRetryManager) {
			messageRetryManager.clear()
		}
	})

	const emitOwnMessage = (fullMsg: WAMessage) => {
		fullMsg.key.device = jidDecode(authState.creds.me?.id)?.device
		if (config.emitOwnEvents) {
			// Detached on purpose — `relayMessage` already returned. The
			// upsert is a best-effort projection into the local event
			// stream. It runs through `runDetached` so a
			// rejection becomes a structured `error` log instead of an
			// `unhandledRejection`.
			process.nextTick(() =>
				runDetached(
					() =>
						// Keyed-mutex variant. The upsert is a
						// per-chat operation (appends to that chat's
						// history projection), so we acquire under the
						// key of the outgoing chat — same key the
						// inbound receive path uses, ensuring upsertMessage
						// ordering stays consistent with any concurrent
						// inbound message for the same chat.
						messageMutex.mutex(getChatKey(fullMsg.key.remoteJid), () => upsertMessage(fullMsg, 'append')),
					logger,
					{ op: 'emitOwnEvents.upsertMessage', msgId: fullMsg.key.id }
				)
			)
		}
	}

	/**
	 * Sends recent group messages to new members, like WhatsApp's "Send message history".
	 *
	 * Baileys keeps no message store, so the app passes the messages it has for the group.
	 * The ones WA Web would share are picked (last 30 days, at most 100, supported types),
	 * packed into a GroupHistory bundle, zlib compressed, encrypted and uploaded as
	 * `group-history` media. The MessageHistoryBundle message goes to the receivers and my
	 * other devices only, with pairwise sessions (WAWebSendGroupDirectJob). After the server
	 * acknowledges it, a MessageHistoryNotice goes to the whole group.
	 *
	 * WhatsApp only lets admins send history, or every member when the group's
	 * `memberShareGroupHistoryMode` is `all_member_share`.
	 *
	 * Baileys does not remember who already received the history: every call sends to
	 * every receiver given. Apps that want to send it once per member track that
	 * themselves, for example from the `historyReceivers` of sent and received
	 * bundles and notices.
	 */
	const sendGroupHistory = async (
		groupJid: string,
		receivers: string[],
		messages: WAMessage[],
		options: SendGroupHistoryOptions = {}
	): Promise<SendGroupHistoryResult> => {
		if (!isJidGroup(groupJid)) {
			throw new Boom('group history can only be sent to a group', { statusCode: 400 })
		}

		if (!receivers.length) {
			throw new Boom('no history receivers given', { statusCode: 400 })
		}

		// WA Web names the receivers by their participant id, so a LID group gets LIDs
		const cachedMeta = cachedGroupMetadata ? await cachedGroupMetadata(groupJid) : undefined
		const resolvesAll = (participants: GroupParticipant[]) =>
			receivers.every(receiver => resolveGroupDirectRecipients([receiver], participants).length > 0)
		// a cache from before a receiver joined must not reject them, so an incomplete match reads the live roster
		const groupData =
			Array.isArray(cachedMeta?.participants) && resolvesAll(cachedMeta.participants)
				? cachedMeta
				: await groupMetadata(groupJid)
		const historyReceivers = resolveGroupDirectRecipients(receivers, groupData?.participants || [])
		if (!historyReceivers.length) {
			throw new Boom('none of the receivers is a participant of the group', { statusCode: 400 })
		}

		if (
			options.timeLimitSeconds !== undefined &&
			!(Number.isFinite(options.timeLimitSeconds) && options.timeLimitSeconds > 0)
		) {
			throw new Boom('timeLimitSeconds must be a positive number', { statusCode: 400 })
		}

		// a longer window than WA Web's 30 days is not allowed; shorter ones share less
		const timeLimitSeconds = Math.min(
			options.timeLimitSeconds ?? GROUP_HISTORY_TIME_LIMIT_SECONDS,
			GROUP_HISTORY_TIME_LIMIT_SECONDS
		)
		const selectionNow = unixTimestampSeconds()
		const selected = selectGroupHistoryMessages(groupJid, messages, {
			now: selectionNow,
			limit: options.limit,
			timeLimitSeconds
		})
		if (!selected.length) {
			throw new Boom('none of the messages can be shared as group history', { statusCode: 400 })
		}

		const pins = selectOutOfWindowPinnedMessages(groupJid, options.pinnedMessages || [], selected, {
			now: selectionNow,
			timeLimitSeconds
		})
		// only comments on bundled messages (in-window or pinned), so every imported comment has its parent
		const bundledById = new Map<string, WAMessageKey[]>()
		for (const { key } of [...selected, ...pins]) {
			if (!key.id) continue
			const sameId = bundledById.get(key.id)
			if (sameId) sameId.push(key)
			else bundledById.set(key.id, [key])
		}

		const sameAuthor = (a: WAMessageKey, b: WAMessageKey) =>
			a.fromMe || b.fromMe
				? !!a.fromMe === !!b.fromMe
				: !!a.participant && areJidsSameUser(a.participant, b.participant || undefined)
		const hasBundledParent = (parent: WAMessageKey | null | undefined) => {
			const candidates = parent?.id ? bundledById.get(parent.id) : undefined
			if (!parent || !candidates) return false
			// a parent that names its author must match it; an ID-only parent may use the only candidate
			if (parent.fromMe || parent.participant) return candidates.some(key => sameAuthor(key, parent))
			return candidates.length === 1
		}

		const comments = (options.commentMessages || []).filter(
			msg =>
				!!msg.key?.id &&
				!!msg.key.remoteJid &&
				jidNormalizedUser(msg.key.remoteJid) === jidNormalizedUser(groupJid) &&
				!isExpiredDisappearingMessage(msg, selectionNow) &&
				hasBundledParent(msg.commentMetadata?.commentParentKey)
		)
		// like the other inputs, the theme must belong to this group
		const theme =
			options.themeMessage?.key?.remoteJid &&
			jidNormalizedUser(options.themeMessage.key.remoteJid) === jidNormalizedUser(groupJid) &&
			!isExpiredDisappearingMessage(options.themeMessage, selectionNow)
				? options.themeMessage
				: undefined
		const pollLists = buildPollAddOptionLists(selected, options.pollAddOptionMessages || [], selectionNow)
		// receivers stop decoding past this many records, so a larger bundle would import nothing
		const recordCount =
			selected.length +
			pins.length +
			comments.length +
			(theme ? 1 : 0) +
			pollLists.reduce((total, list) => total + 1 + list.messages.length, 0)
		if (recordCount > GROUP_HISTORY_MAX_RECORDS) {
			throw new Boom('group history bundle has too many records', { statusCode: 413 })
		}

		const encodedHistory = encodeGroupHistory({
			messages: selected.map(toGroupHistoryWebMessageInfo),
			...(pins.length ? { outOfWindowPinnedMessages: pins.map(toGroupHistoryWebMessageInfo) } : {}),
			...(comments.length ? { commentMessages: comments.map(toGroupHistoryWebMessageInfo) } : {}),
			...(theme ? { themeMessage: toGroupHistoryWebMessageInfo(theme) } : {}),
			...(pollLists.length ? { uncountedAssociatedMessageLists: pollLists } : {})
		})
		// receivers refuse bundles past these limits, so an oversized one is not uploaded at all
		if (encodedHistory.length > GROUP_HISTORY_MAX_INFLATED_BYTES) {
			throw new Boom('group history bundle is too large', { statusCode: 413 })
		}

		const plaintext = compressGroupHistory(encodedHistory)
		// AES-CBC padding adds up to 16 bytes and the MAC 10
		if (plaintext.length + 26 > GROUP_HISTORY_MAX_DOWNLOAD_BYTES) {
			throw new Boom('group history bundle is too large', { statusCode: 413 })
		}

		const { mediaKey, encFilePath, fileSha256, fileEncSha256 } = await encryptedStream(plaintext, 'group-history', {
			logger
		})
		let directPath: string | undefined
		try {
			// a message whose timer ran out while the bundle was built must not be uploaded
			const uploadNow = unixTimestampSeconds()
			const bundledRecords = [
				...selected,
				...pins,
				...comments,
				...(theme ? [theme] : []),
				...pollLists.flatMap(list => list.messages)
			]
			if (bundledRecords.some(msg => isExpiredDisappearingMessage(msg, uploadNow))) {
				throw new Boom('a bundled message expired while the bundle was built', { statusCode: 409 })
			}

			;({ directPath } = await waUploadToServer(encFilePath, {
				mediaType: 'group-history',
				fileEncSha256B64: fileEncSha256.toString('base64'),
				timeoutMs: options.mediaUploadTimeoutMs
			}))
		} finally {
			await fs.unlink(encFilePath).catch(() => {})
		}

		// the bundle has no field for a full URL, so an upload without a direct path cannot be downloaded
		if (!directPath) {
			throw new Boom('group history upload returned no direct path', { statusCode: 502 })
		}

		const metadata: proto.Message.IMessageHistoryMetadata = {
			historyReceivers,
			// the timestamp of the oldest bundled message
			oldestMessageTimestampInWindow: toNumber(selected[selected.length - 1]!.messageTimestamp),
			messageCount: selected.length
		}
		const userJid = authState.creds.me!.id
		const bundleSecret = randomBytes(32)
		const reportingNode = buildGroupHistoryReportingNode(
			generateGroupHistoryReportingTokens(
				encodedHistory,
				bundleSecret,
				jidNormalizedUser(authState.creds.me?.lid || userJid),
				groupJid
			)
		)
		const bundle = generateWAMessageFromContent(
			groupJid,
			{
				messageHistoryBundle: {
					mimetype: GROUP_HISTORY_MIMETYPE,
					fileSha256,
					fileEncSha256,
					mediaKey,
					directPath,
					mediaKeyTimestamp: unixTimestampSeconds(),
					messageHistoryMetadata: metadata
				},
				messageContextInfo: { messageSecret: bundleSecret }
			},
			{ userJid }
		)
		const sendNotice = options.sendNotice !== false
		// WAWebSendHistoryBundleAction: the notice only follows an acknowledged bundle, so the
		// send waits for this stanza's own ack (an error ack rejects) before the notice goes out
		await relayMessageInternal(groupJid, bundle.message!, {
			messageId: bundle.key.id!,
			groupDirectReceivers: historyReceivers,
			additionalNodes: reportingNode ? [reportingNode] : undefined,
			awaitServerAck: sendNotice
		})
		if (sendNotice) {
			// relayMessageInternal returned after the server acked the bundle
			bundle.status = proto.WebMessageInfo.Status.SERVER_ACK
		}

		emitOwnMessage(bundle)

		const result: SendGroupHistoryResult = { bundle, sharedMessageKeys: selected.map(msg => msg.key) }
		if (!sendNotice) {
			return result
		}

		const notice = generateWAMessageFromContent(
			groupJid,
			{ messageHistoryNotice: { messageHistoryMetadata: metadata } },
			{ userJid }
		)
		try {
			// the notice is a sender-key group send, so it takes the group relay lock like any other
			await relayMessage(groupJid, notice.message!, { messageId: notice.key.id! })
		} catch (err) {
			// the bundle is already delivered; report the notice failure without losing the result
			logger.warn(
				{ err: describeError(err), group: groupJid, bundle: bundle.key.id },
				'failed to send the group history notice'
			)
			result.noticeError = err instanceof Error ? err : new Error(String(err))
			return result
		}

		emitOwnMessage(notice)
		result.notice = notice
		return result
	}

	/**
	 * Download helpers that auto-inject the per-socket `mediaHost` (the
	 * hostname WhatsApp returned in the last `media_conn` IQ — see
	 * `refreshMediaConn` above). Routing downloads through the assigned
	 * host avoids hitting the wrong shard / regional CDN and matches the
	 * behavior the upload path already has via `getWAUploadToServer`.
	 *
	 * Callers can still pass `options.host` to override (e.g. to follow a
	 * redirect to a different shard); the auto-injection only fills the
	 * default. Callers can also still import the standalone utilities
	 * `downloadMediaMessage` / `downloadContentFromMessage` if they want
	 * to bypass the socket binding entirely (e.g. historical messages
	 * downloaded after the socket has closed).
	 */
	const withSocketDownloadDefaults = (opts?: MediaDownloadOptions): MediaDownloadOptions => ({
		host: getMediaHost(),
		...(config.fetchAgent ? { agent: config.fetchAgent } : {}),
		...opts,
		options:
			httpRequestOptions || opts?.options
				? {
						...httpRequestOptions,
						...opts?.options
					}
				: undefined
	})

	const downloadMediaMessageWithHost = <Type extends 'buffer' | 'stream'>(
		...[message, type, options, ctx]: Parameters<typeof downloadMediaMessage<Type>>
	) => downloadMediaMessage<Type>(message, type, withSocketDownloadDefaults(options), ctx)

	const downloadContentFromMessageWithHost: typeof downloadContentFromMessage = (message, type, opts = {}) =>
		downloadContentFromMessage(message, type, withSocketDownloadDefaults(opts))

	/** The secret of the message an addon answers, and the two JIDs its encryption is bound to */
	const resolveAddonParent = async (field: string, key: WAMessageKey, messageSecret?: Uint8Array) => {
		if (messageSecret && messageSecret.length !== 32) {
			throw new Boom(`${field}.messageSecret must be 32 bytes`, { statusCode: 400 })
		}

		let secret = messageSecret
		// a 1:1 chat is stored under the LID or the phone number, and callers may hold either
		const lookups = [key]
		if (!secret && !isJidGroup(key.remoteJid!)) {
			const alt = key.remoteJidAlt ?? (await getAlternateUserJid(key.remoteJid!))
			if (alt) lookups.push({ ...key, remoteJid: alt, remoteJidAlt: undefined })
		}

		for (const lookup of secret ? [] : lookups) {
			const stored = toMessageSecretBytes((await messageSecretStore.get(lookup))?.messageSecret)
			const found =
				stored?.length === 32 ? stored : getMessageSecret(await config.getMessage(lookup).catch(() => undefined))
			if (found?.length === 32) {
				secret = found
				break
			}
		}

		if (!secret) {
			throw new Boom(`Message secret not found; pass ${field}.messageSecret`, { statusCode: 400 })
		}

		const me = authState.creds.me
		if (!me?.id) {
			throw new Boom('Not authenticated', { statusCode: 401 })
		}

		if (key.fromMe) {
			const self = me.lid || me.id
			return { secret, jids: { originalSender: self, addonSender: self } }
		}

		const forms = (
			isJidGroup(key.remoteJid!) ? [key.participant, key.participantAlt] : [key.remoteJid, key.remoteJidAlt]
		).filter((jid): jid is string => !!jid && !isJidGroup(jid))
		if (!forms.length) {
			throw new Boom(`${field}.key requires the participant who sent the message`, { statusCode: 400 })
		}

		const isLid = (jid: string) => !!(isLidUser(jid) || isHostedLidUser(jid))
		const lid = forms.find(isLid) ?? (await getAlternateUserJid(forms[0]!))
		const pn = forms.find(jid => !isLid(jid)) ?? (await getAlternateUserJid(forms[0]!))
		// WAWebAddonEncryption uses LIDs when it knows them; both JIDs must be of one kind to decrypt on every client
		const jids = (me.lid && lid && { originalSender: lid, addonSender: me.lid }) ||
			(pn && { originalSender: pn, addonSender: me.id }) || { originalSender: forms[0]!, addonSender: me.lid || me.id }
		return { secret, jids }
	}

	/** The LID of a phone number JID, or the other way around, when the mapping is known */
	const getAlternateUserJid = async (jid: string) => {
		const { lidMapping } = signalRepository
		try {
			return (
				(isLidUser(jid) || isHostedLidUser(jid)
					? await lidMapping.getPNForLID(jid)
					: await lidMapping.getLIDForPN(jid)) ?? undefined
			)
		} catch (err) {
			logger.debug({ err: describeError(err), jid }, 'LID/PN lookup for an addon failed')
			return undefined
		}
	}

	/** Votes, event answers and keeps only work in the chat that holds the message */
	const assertAddonChat = async (field: string, jid: string, key: WAMessageKey | null | undefined) => {
		if (!key?.id || !key.remoteJid) {
			throw new Boom(`${field} requires the key of the message`, { statusCode: 400 })
		}

		if (!(isPnUser(jid) || isLidUser(jid) || isJidGroup(jid))) {
			throw new Boom(`${field} is only supported in individual chats and groups`, { statusCode: 400 })
		}

		const chat = jidNormalizedUser(jid)
		const parentChats = [key.remoteJid, key.remoteJidAlt].filter(Boolean).map(parent => jidNormalizedUser(parent))
		if (parentChats.includes(chat)) {
			return
		}

		// a LID and a phone number can be the same chat; without a known mapping the caller's word stands
		const sameKind = parentChats.some(parent => jidDecode(parent)?.server === jidDecode(chat)?.server)
		const hasGroup = [chat, ...parentChats].some(isJidGroup)
		const alternate = sameKind || hasGroup ? undefined : await getAlternateUserJid(chat)
		if (sameKind || hasGroup || (alternate && !parentChats.includes(jidNormalizedUser(alternate)))) {
			throw new Boom(`${field} must be sent to the chat the message is in`, { statusCode: 400 })
		}
	}

	const buildPollAddOptionContent = async (jid: string, { key, optionName, messageSecret }: PollAddOptionOptions) => {
		if (!isJidGroup(jid)) {
			throw new Boom('Poll add-option is only supported in groups', { statusCode: 400 })
		}

		if (key?.remoteJid && jidNormalizedUser(key.remoteJid) !== jidNormalizedUser(jid)) {
			throw new Boom('Poll add-option key must belong to the destination group', { statusCode: 400 })
		}

		if (!key?.id || !optionName || optionName.length > 255) {
			throw new Boom('Poll add-option requires the poll message key and an option name up to 255 characters', {
				statusCode: 400
			})
		}

		const { secret, jids } = await resolveAddonParent('addPollOption', { ...key, remoteJid: jid }, messageSecret)
		return buildPollAddOptionMessage(key, optionName, secret, jids.originalSender, jids.addonSender)
	}

	/** Content only the socket can build, because it needs the secret of an earlier message */
	const buildAddonContent = async (jid: string, content: AnyMessageContent, commentContent?: proto.IMessage) => {
		if ('addPollOption' in content && content.addPollOption) {
			return buildPollAddOptionContent(jid, content.addPollOption)
		}

		if ('pollVote' in content && content.pollVote) {
			const { pollVote } = content
			await assertAddonChat('pollVote', jid, pollVote.key)
			const { secret, jids } = await resolveAddonParent('pollVote', pollVote.key, pollVote.messageSecret)
			return buildPollVoteMessage(pollVote, secret, jids)
		}

		if ('eventResponse' in content && content.eventResponse) {
			const { eventResponse } = content
			await assertAddonChat('eventResponse', jid, eventResponse.key)
			const { secret, jids } = await resolveAddonParent('eventResponse', eventResponse.key, eventResponse.messageSecret)
			return buildEventResponseMessage(eventResponse, secret, jids)
		}

		if ('comment' in content && content.comment) {
			const { comment } = content
			if (!isJidGroup(jid)) {
				throw new Boom('comment is only supported in the announcement group of a community', { statusCode: 400 })
			}

			if (!comment.key?.id || !comment.key.remoteJid) {
				throw new Boom('comment requires the key of the message', { statusCode: 400 })
			}

			if (comment.key.remoteJid !== jid) {
				throw new Boom('comment must be sent to the group the post is in', { statusCode: 400 })
			}

			const { secret, jids } = await resolveAddonParent('comment', comment.key, comment.messageSecret)
			return buildCommentMessage(comment, secret, jids, commentContent)
		}

		if ('eventEdit' in content && content.eventEdit) {
			// copied, so changes the caller makes while this waits can't end up in half of the edit
			const eventEdit = structuredClone(content.eventEdit)
			await assertAddonChat('eventEdit', jid, eventEdit.key)
			// WAWebProcessEncryptedEventEditMsgs rejects edits from anyone other than the event creator
			if (eventEdit.key.fromMe === false) {
				throw new Boom('Only the event creator can edit or cancel an event', { statusCode: 400 })
			}

			const key = { ...eventEdit.key, fromMe: true }
			const { secret, jids } = await resolveAddonParent('eventEdit', key, eventEdit.messageSecret)
			const build = (joinLink = eventEdit.joinLink) =>
				buildEventEditMessage({ ...eventEdit, key, joinLink }, secret, jids)
			const edit = build()
			// the edit is built, and so checked, before a call link is created for it
			if (eventEdit.call) {
				const startTime = Math.floor(eventEdit.startDate.getTime() / 1000)
				const token = await createCallLink(eventEdit.call, { startTime })
				if (!token) {
					throw new Boom('WhatsApp returned no call link for the event', { statusCode: 502 })
				}

				return build((eventEdit.call === 'audio' ? CALL_AUDIO_PREFIX : CALL_VIDEO_PREFIX) + token)
			}

			return edit
		}
	}

	return Object.assign(sock, {
		userDevicesCache,
		devicesMutex,
		deviceLookups,
		scheduledMessageCache,
		unscheduleMessage,
		issuePrivacyTokens,
		reportChat,
		assertSessions: authState.keys.lidLayout ? afterTransaction(authState.keys, assertSessions) : assertSessions,
		relayMessage,
		sendGroupHistory,
		resetGroupSenderKeyMemory,
		forgetGroupSenderKey,
		groupSenderKeys,
		sendReceipt,
		sendReceipts: (keys: WAMessageKey[], type: MessageReceiptType) => sendGroupedReceipts(keys, type),
		readMessages,
		markPlayed,
		refreshMediaConn,
		// `getMediaHost` is already re-exported from the base socket via
		// the `...sock` spread above. Keeping the explicit re-export here
		// so the typed return shape from this layer is unchanged.
		getMediaHost,
		/** Build a media URL using the socket's current `media_conn` host. */
		getMediaUrl: (directPath: string) => getUrlFromDirectPath(directPath, getMediaHost()),
		/**
		 * Download a media message via the per-socket `media_conn` host. Same
		 * signature as the standalone utility; pass `options.host` to
		 * override the auto-injected default.
		 */
		downloadMediaMessage: downloadMediaMessageWithHost,
		/**
		 * Lower-level helper if you already have a `DownloadableMessage`
		 * (e.g. extracted from a quoted message). Auto-injects the
		 * socket's `mediaHost`.
		 */
		downloadContentFromMessage: downloadContentFromMessageWithHost,
		waUploadToServer,
		fetchPrivacySettings,
		sendPeerDataOperationMessage,
		assertLoggedIn,
		createParticipantNodes: authState.keys.lidLayout
			? afterTransaction(authState.keys, createParticipantNodes)
			: createParticipantNodes,
		getUSyncDevices: afterTransaction(authState.keys, getUSyncDevices),
		messageRetryManager,
		updateMemberLabel,
		updateMediaMessage: async (message: WAMessage) => {
			// a sticker pack's ZIP is re-uploaded like any other media; it only has a directPath
			const stickerPack = extractMessageContent(message.message)?.stickerPackMessage
			const content = stickerPack ? undefined : assertMediaContent(message.message)
			const { mediaKey, directPath } = (stickerPack ?? content)! as { mediaKey: Uint8Array; directPath?: string | null }
			if (directPath) {
				// the server no longer has the file, so the next message with it must upload it again
				getSentUploads(waUploadToServer)?.forget(directPath)
			}

			const meId = authState.creds.me!.id
			const node = encryptMediaRetryRequest(message.key, mediaKey, meId)

			let error: Error | undefined = undefined
			await Promise.all([
				sendNode(node),
				waitForMsgMediaUpdate(async update => {
					const result = update.find(c => c.key.id === message.key.id)
					if (result) {
						if (result.error) {
							error = result.error
						} else {
							try {
								const media = decryptMediaRetryData(result.media!, mediaKey, result.key.id!)
								if (media.result !== proto.MediaRetryNotification.ResultType.SUCCESS) {
									const resultStr = proto.MediaRetryNotification.ResultType[media.result!]
									throw new Boom(`Media re-upload failed by device (${resultStr})`, {
										data: media,
										statusCode: getStatusCodeForMediaRetry(media.result!) || 404
									})
								}

								if (!media.directPath) {
									throw new Boom('Media re-upload returned no directPath', { data: media, statusCode: 502 })
								}

								if (stickerPack) {
									stickerPack.directPath = media.directPath
								} else {
									content!.directPath = media.directPath
									content!.url = getUrlFromDirectPath(media.directPath, getMediaHost())
								}

								logger.debug({ directPath: media.directPath, key: result.key }, 'media update successful')
							} catch (err: any) {
								error = err
							}
						}

						return true
					}
				})
			])

			if (error) {
				throw error
			}

			ev.emit('messages.update', [{ key: message.key, update: { message: message.message } }])

			return message
		},
		sendMessage: async (
			jid: string,
			content: AnyMessageContent,
			options: MiscMessageGenerationOptions = {}
		): Promise<WAMessage | undefined> => {
			const sendOverrides = getSendOverrides(options)
			const userJid = authState.creds.me!.id
			const meLid = authState.creds.me?.lid
			if (options.statusAudience && !isJidStatusBroadcast(jid)) {
				throw new Boom('statusAudience can only be used with a status@broadcast status', { statusCode: 400 })
			}

			if (
				typeof content === 'object' &&
				'disappearingMessagesInChat' in content &&
				typeof content['disappearingMessagesInChat'] !== 'undefined' &&
				isJidGroup(jid)
			) {
				if (options.scheduledTimestamp !== undefined) {
					throw new Boom('A group setting change cannot be scheduled', { statusCode: 400 })
				}

				if (sendOverrides) throw new Boom('A group setting change cannot carry message overrides', { statusCode: 400 })
				const { disappearingMessagesInChat } = content
				const value =
					typeof disappearingMessagesInChat === 'boolean'
						? disappearingMessagesInChat
							? WA_DEFAULT_EPHEMERAL
							: 0
						: disappearingMessagesInChat
				await groupToggleEphemeral(jid, value)
			} else {
				const isDeleteMsg = 'delete' in content && !!content.delete
				const isCaptionEdit = 'editCaption' in content && !!content.editCaption
				const isEditMsg = isCaptionEdit || ('edit' in content && !!content.edit)
				if (isCaptionEdit && isJidNewsletter(jid)) {
					throw new Boom('Edit a channel post with `edit` and the whole new content', { statusCode: 400 })
				}

				if (options.groupStatus && !isJidGroup(jid)) {
					throw new Boom('Group statuses can only be sent to a group', { statusCode: 400 })
				}

				const statusMentions = [...new Set(options.statusMentions ?? [])]
				if (statusMentions.length) {
					if (!isJidStatusBroadcast(jid)) {
						throw new Boom('Status mentions can only be sent with a status@broadcast status', { statusCode: 400 })
					}

					const invalid = statusMentions.filter(
						target => !isJidGroup(target) && !isPnUser(target) && !isLidUser(target)
					)
					if (invalid.length) {
						throw new Boom(`Status mentions must be user or group JIDs: ${invalid.join(', ')}`, { statusCode: 400 })
					}

					if (statusMentions.length > MAX_STATUS_MENTIONS) {
						throw new Boom(`A status can mention at most ${MAX_STATUS_MENTIONS} users or groups`, {
							statusCode: 400
						})
					}
				}

				// edits, deletes and reactions don't carry the list
				const statusAudience = isDeleteMsg || isEditMsg || 'react' in content ? undefined : options.statusAudience
				const association = 'association' in content ? content.association : undefined
				const albumParentKey = 'albumParentKey' in content ? content.albumParentKey : undefined
				if (association && albumParentKey) {
					throw new Boom('Use either association or albumParentKey', { statusCode: 400 })
				}

				const parent = association?.parent
				const stickerReactionKey = 'stickerReaction' in content ? content.stickerReaction.key : undefined
				const parentKey = parent ? ('key' in parent ? parent.key : parent) : (albumParentKey ?? stickerReactionKey)
				let associationType: number | undefined
				if (association) {
					const { type } = association
					const isImage = 'image' in content
					const isVideo = 'video' in content
					const expectedContent =
						type === 'HD'
							? !isImage && !isVideo && 'image or video'
							: type.endsWith('_VIDEO_DUAL_UPLOAD')
								? !isVideo && 'video'
								: (type === 'MEDIA_POLL' || type.endsWith('_IMAGE_DUAL_UPLOAD')) && !isImage && 'image'
					if (expectedContent) {
						throw new Boom(`Association type ${type} requires ${expectedContent} content`, { statusCode: 400 })
					}

					const name = type === 'HD' ? (isImage ? 'HD_IMAGE_DUAL_UPLOAD' : 'HD_VIDEO_DUAL_UPLOAD') : type
					if (!Object.prototype.hasOwnProperty.call(messageAssociationTypes, name)) {
						throw new Boom(`Unknown association type ${type}`, { statusCode: 400 })
					}

					associationType = messageAssociationTypes[name]
					if (
						(associationType === AssociationType.HD_IMAGE_DUAL_UPLOAD ||
							associationType === AssociationType.HD_VIDEO_DUAL_UPLOAD ||
							associationType === AssociationType.HEVC_VIDEO_DUAL_UPLOAD) &&
						(isEditMsg ||
							('viewOnce' in content && content.viewOnce) ||
							options.broadcast ||
							isJidBroadcast(jid) ||
							('video' in content && (content.ptv || content.gifPlayback)))
					) {
						throw new Boom(`Association type ${type} requires a regular ${isImage ? 'image' : 'video'}`, {
							statusCode: 400
						})
					}
				}

				const newsletterTarget = isJidNewsletter(jid)
					? isDeleteMsg
						? content.delete
						: 'edit' in content
							? content.edit
							: undefined
					: undefined
				if (newsletterTarget && isDeleteMsg && sendOverrides?.patchMessageBeforeSending) {
					throw new Boom('A channel delete has no payload to patch', { statusCode: 400 })
				}

				const targetJid = newsletterTarget?.remoteJid
				if (typeof targetJid === 'string' && jidNormalizedUser(targetJid) !== jidNormalizedUser(jid)) {
					throw new Boom('Channel mutation key must match the destination channel', { statusCode: 400 })
				}

				const newsletterTargetId = newsletterTarget?.id
				if (newsletterTarget && !newsletterTargetId) {
					throw new Boom('Channel edits and deletes require the original message ID', { statusCode: 400 })
				}

				if (
					newsletterTargetId &&
					isDeleteMsg &&
					!newsletterTarget?.server_id &&
					!newsletterServerIds?.get(newsletterAckKey(jid, newsletterTargetId))
				) {
					throw new Boom(
						'Channel deletes require the original server ID (server_id). Wait for the ACK or use the key from messages.update.',
						{ statusCode: 400 }
					)
				}

				const newsletterReactKey: WAMessageKey | null | undefined =
					isJidNewsletter(jid) && 'react' in content ? content.react?.key : undefined
				if (
					typeof newsletterReactKey?.remoteJid === 'string' &&
					jidNormalizedUser(newsletterReactKey.remoteJid) !== jidNormalizedUser(jid)
				) {
					throw new Boom('Channel reaction key must match the destination channel', { statusCode: 400 })
				}

				const newsletterReactionServerId = newsletterReactKey
					? newsletterReactKey.server_id ||
						(newsletterReactKey.id ? newsletterServerIds?.get(newsletterAckKey(jid, newsletterReactKey.id)) : undefined)
					: undefined
				// captured with the server ID, before generation can touch the key
				const newsletterReactionTargetId = newsletterReactKey?.id ?? undefined
				if (newsletterReactKey && !newsletterReactionServerId) {
					throw new Boom(
						'Channel reactions require the original server ID (server_id). Wait for the ACK or use the key from messages.update.',
						{ statusCode: 400 }
					)
				}

				const scheduledTimestamp =
					options.scheduledTimestamp === undefined ? undefined : toScheduledSeconds(options.scheduledTimestamp)
				if (options.scheduledTimestamp !== undefined) {
					if (!scheduledTimestamp) {
						throw new Boom('scheduledTimestamp must be a Date or a time in unix seconds', { statusCode: 400 })
					}

					if (scheduledTimestamp <= unixTimestampSeconds()) {
						throw new Boom('A message can only be scheduled for a time in the future', { statusCode: 400 })
					}

					// WAWebIsScheduledMessagesAvailableForChat: not channels, bots, status or broadcasts
					if (!(isPnUser(jid) || isLidUser(jid) || isJidGroup(jid)) || isJidBot(jid)) {
						throw new Boom('Messages can only be scheduled in individual chats and groups', { statusCode: 400 })
					}

					if (
						isDeleteMsg ||
						isEditMsg ||
						'eventEdit' in content ||
						'comment' in content ||
						association ||
						albumParentKey ||
						options.groupStatus ||
						statusMentions.length ||
						options.broadcast
					) {
						throw new Boom('Edits, deletes, associations and statuses cannot be scheduled', { statusCode: 400 })
					}
				}

				let quoted = options.quoted
				const isOwnGroupQuote = !!quoted?.key?.fromMe && isJidGroup(quoted.key.remoteJid ?? undefined)
				// a message this socket sent doesn't say whether its group names people by LID
				const needsQuoteAddressing =
					quoted && isOwnGroupQuote && !quoted.key.addressingMode && !quoted.key.participant && !!meLid
				// the send reads the metadata of its own group anyway, but a scheduled message is encrypted before that
				const readsQuotedGroup = needsQuoteAddressing && quoted!.key.remoteJid === jid && !scheduledTimestamp
				if (
					needsQuoteAddressing &&
					!readsQuotedGroup &&
					cachedGroupMetadata &&
					options.useCachedGroupMetadata !== false
				) {
					const { addressingMode } = (await cachedGroupMetadata(quoted!.key.remoteJid!)) ?? {}
					if (addressingMode) {
						quoted = { ...quoted!, key: { ...quoted!.key, addressingMode } }
					}
				}

				const generationOptions: MessageGenerationOptions = {
					logger,
					userJid,
					userLid: authState.creds.me?.lid,
					getUrlInfo: text =>
						getUrlInfo(text, {
							thumbnailWidth: linkPreviewImageThumbnailWidth,
							fetchOpts: {
								timeout: 3_000,
								...(httpRequestOptions || {}),
								// the link comes from the text, and with http anyone on the way could read them
								...(/^http:/i.test(text) ? { headers: withoutPrivateHeaders(httpRequestOptions?.headers) } : {})
							},
							logger,
							uploadImage: generateHighQualityLinkPreview ? waUploadToServer : undefined
						}),
					//TODO: CACHE
					getProfilePicUrl: profilePictureUrl,
					getCallLink: createCallLink,
					upload: waUploadToServer,
					mediaCache: config.mediaCache,
					options: config.options,
					messageId: generateMessageIDV2(user?.id),
					...options,
					quoted,
					statusAudience
				}
				// Album children have always been sent without waiting for the album's acknowledgement.
				if (
					!albumParentKey &&
					associationType !== AssociationType.MEDIA_ALBUM &&
					parentKey?.id &&
					parentKey.fromMe !== false
				) {
					const pending = pendingMessageAcks.get(messageAckKey(parentKey.remoteJid ?? jid, parentKey.id))
					if (pending && !pending.mutation) {
						await waitForAck(pending)
					}
				}

				const unkeepKey = 'unkeep' in content ? content.unkeep : undefined
				const keepKey = 'keep' in content && content.keep ? content.keep : unkeepKey
				if (keepKey) {
					await assertAddonChat(unkeepKey === keepKey ? 'unkeep' : 'keep', jid, keepKey)
				}

				if (isCaptionEdit) {
					await assertAddonChat('editCaption', jid, content.editCaption.key)
				}

				const commentContent: proto.IMessage | undefined =
					'comment' in content && content.comment
						? { conversation: content.comment.text, messageContextInfo: { messageSecret: randomBytes(32) } }
						: undefined
				const addonContent = await buildAddonContent(jid, content, commentContent)
				const fullMsg = addonContent
					? generateWAMessageFromContent(jid, addonContent, generationOptions)
					: await generateWAMessage(jid, content, generationOptions)
				if (associationType !== undefined && parentKey) {
					associateMessage(fullMsg, associationType, parentKey, !!newsletterTargetId, jid)
				}

				const raw = 'raw' in content ? normalizeMessageContent(fullMsg.message) : undefined
				const rawEdit = raw && getEditAttribute(raw, !!isJidGroup(jid))
				const isEventMsg = 'event' in content && !!content.event
				const isPinMsg = 'pin' in content && !!content.pin
				const isPollMessage = ('poll' in content && !!content.poll) || (raw && getPollCreationMessage(raw))
				const additionalAttributes: BinaryNodeAttributes = {}
				const additionalNodes: BinaryNode[] = []
				// required for delete
				if (newsletterTargetId) {
					// The channel RPC addresses the original client ID and carries the edited payload directly.
					await relayMessageInternal(jid, isDeleteMsg ? {} : fullMsg.message!.protocolMessage!.editedMessage!, {
						messageId: newsletterTargetId,
						sendOverrides,
						newsletterSubscriberOnly: options.newsletterSubscriberOnly,
						newsletterMutation: isDeleteMsg ? 'revoke' : 'edit'
					})
					emitOwnMessage(fullMsg)
					return fullMsg
				} else if (rawEdit) {
					additionalAttributes.edit = rawEdit
				} else if (isDeleteMsg) {
					// if the chat is a group, and I am not the author, then delete the message as an admin
					if (isJidGroup(content.delete?.remoteJid || jid) && !content.delete?.fromMe) {
						additionalAttributes.edit = '8'
					} else {
						additionalAttributes.edit = '7'
					}
				} else if (isEditMsg) {
					additionalAttributes.edit = '1'
				} else if (isPinMsg) {
					additionalAttributes.edit = '2'
				} else if (unkeepKey?.fromMe && keepKey === unkeepKey) {
					// WAWebSendMsgCommonApi.getEditAttrValue: undoing a keep on your own message counts as a sender revoke
					additionalAttributes.edit = '7'
				} else if (isPollMessage) {
					additionalNodes.push({
						tag: 'meta',
						attrs: {
							polltype: 'creation'
						}
					})
				} else if (isEventMsg) {
					additionalNodes.push({
						tag: 'meta',
						attrs: {
							event_type: 'creation'
						}
					})
				}

				const bizNode = getBizNodeForMessage(fullMsg.message)
				if (bizNode) {
					additionalNodes.push(bizNode)
				}

				if (statusMentions.length || statusAudience) {
					// WASmaxStatusPublishPostBroadcastStatusRPC:
					// <meta status_setting><mentioned_users><to jid/>...</mentioned_users></meta>
					additionalNodes.push({
						tag: 'meta',
						attrs: statusAudience ? { status_setting: 'customlist' } : {},
						content: statusMentions.length
							? [
									{
										tag: 'mentioned_users',
										attrs: {},
										content: statusMentions.map(target => ({ tag: 'to', attrs: { jid: target } }))
									}
								]
							: undefined
					})
				}

				let scheduled: ReturnType<typeof encryptScheduledMessage> | undefined
				let encMediaType: string | undefined
				if (scheduledTimestamp) {
					const reason = getUnschedulableReason(fullMsg.message)
					if (reason) {
						throw new Boom(`This message cannot be scheduled: ${reason}`, { statusCode: 400 })
					}

					// WAWebScheduledMsgSenderJob.maybeWrapScheduledMessageForSend: the stanza keeps the type and
					// mediatype of the message inside, and the key goes in <meta type="scheduled_message">
					const original = fullMsg.message!
					scheduled = encryptScheduledMessage(original)
					additionalAttributes.type = getMessageType(original)
					encMediaType = getEncMediaType(original)
					additionalNodes.push(
						buildScheduledMessageMetaNode(scheduled.revealKeyId, {
							scheduledTimestamp,
							revealKey: scheduled.revealKey
						})
					)
					fullMsg.message = scheduled.wrapped
					// stored before the send, so a post that arrives with the ack finds it
					await rememberScheduledMessage(fullMsg.key, scheduled, scheduledTimestamp)
				}

				const groupStatusTargetId =
					isJidGroup(jid) && options.groupStatus === undefined
						? isDeleteMsg
							? content.delete?.id
							: 'react' in content
								? content.react?.key?.id
								: raw?.protocolMessage?.type === proto.Message.ProtocolMessage.Type.REVOKE
									? raw.protocolMessage.key?.id
									: raw?.reactionMessage?.key?.id
						: undefined
				const effectiveGroupStatus =
					options.groupStatus ??
					(groupStatusTargetId
						? isKnownGroupStatusId(ev, jid, groupStatusTargetId) ||
							!!messageRetryManager?.isGroupStatusMessage(jid, groupStatusTargetId)
						: undefined)

				try {
					await relayInOrder(jid, fullMsg.message!, {
						messageId: fullMsg.key.id!,
						sendOverrides,
						useCachedGroupMetadata: options.useCachedGroupMetadata,
						newsletterSubscriberOnly: options.newsletterSubscriberOnly,
						additionalAttributes,
						statusJidList: options.statusJidList,
						groupStatus: effectiveGroupStatus,
						additionalNodes,
						newsletterMessage: fullMsg,
						newsletterReactionServerId,
						newsletterReactionTargetId,
						onGroupMetadata: readsQuotedGroup
							? ({ addressingMode }) => {
									const contextInfo = getContextInfo(normalizeMessageContent(fullMsg.message))
									if (addressingMode === 'lid' && contextInfo?.quotedMessage) {
										contextInfo.participant = jidNormalizedUser(meLid)
									}
								}
							: undefined,
						commentContent,
						// a scheduled message is accepted only once the server acks it
						...(scheduled ? { awaitServerAck: true, encMediaType } : {})
					})
				} catch (error) {
					// keep the record when the outcome is unknown (timeout, lost connection), so a later post still matches
					const statusCode = error instanceof Boom ? error.output.statusCode : undefined
					if (
						scheduled &&
						statusCode !== DisconnectReason.timedOut &&
						statusCode !== DisconnectReason.connectionClosed
					) {
						await forgetScheduledMessage(fullMsg.key, scheduled.revealKeyId)
					}

					if (scheduled && error instanceof Boom && error.output.statusCode === SCHEDULED_MESSAGE_LIMIT_NACK_CODE) {
						throw new Boom('This chat already has as many scheduled messages as WhatsApp allows', {
							statusCode: SCHEDULED_MESSAGE_LIMIT_NACK_CODE,
							data: { key: fullMsg.key }
						})
					}

					throw error
				}

				emitOwnMessage(fullMsg)

				if (statusMentions.length) {
					await sendStatusMentionNotices(fullMsg.key, statusMentions)
				}

				return fullMsg
			}
		}
	})
}
