import { Boom, isBoom } from '@hapi/boom'
import { randomBytes } from 'crypto'
import type Long from 'long'
import { proto } from 'protococktail'
import {
	DEFAULT_CACHE_TTLS,
	DEFAULT_CONNECTION_CONFIG,
	INITIAL_PREKEY_COUNT,
	KEY_BUNDLE_TYPE,
	PLACEHOLDER_MAX_AGE_SECONDS,
	STATUS_EXPIRY_SECONDS
} from '../Defaults'
import { lookUpSession, onSessionWrite } from '../Signal/libsignal'
import type {
	AuthenticationCreds,
	CallStanzaHandler,
	GroupMetadata,
	GroupParticipant,
	LIDMapping,
	MessageReceiptType,
	MessageRelayOptions,
	MessageSendOverrides,
	MinimalMessage,
	NewChatMessageCapInfo,
	SocketConfig,
	UsernameUpdate,
	WACallEvent,
	WAMessage,
	WAMessageKey,
	WAPatchName
} from '../Types'
import { DisconnectReason, ReachoutTimelockEnforcementType, WAMessageStatus, WAMessageStubType } from '../Types'
import {
	ACCOUNT_RESTRICTED_TEXT,
	aesDecryptCTR,
	aesEncryptGCM,
	cleanMessage,
	Curve,
	decodeMediaRetryNode,
	decodeMessageNode,
	decryptMessageAddon,
	decryptMessageNode,
	delay,
	derivePairingCodeKey,
	encodeBigEndian,
	encodeSignedDeviceIdentity,
	extractAddressingContext,
	extractE2ESessionFromRetryReceipt,
	generateMessageIDV2,
	getCallStatusFromNode,
	getChatId,
	getGroupMetadataUsernames,
	getHistoryMsg,
	getMessageKeyUsernames,
	getNextPreKeys,
	getStatusFromReceiptType,
	getStatusSessionScope,
	handleIdentityChange,
	hkdf,
	isGroupStatusStanza,
	makeAddonParentLookup,
	MISSING_KEYS_ERROR_TEXT,
	NACK_REASONS,
	NO_MESSAGE_FOUND_ERROR_TEXT,
	normalizeMessageContent,
	parseAndInjectE2ESessions,
	parseSharableEventNotification,
	promiseTimeout,
	runDetached,
	SERVER_ERROR_CODES,
	toNumber,
	unixTimestampSeconds,
	UNSUPPORTED_STATUS_SESSION_ERROR_TEXT,
	xmppPreKey,
	xmppSignedPreKey
} from '../Utils'
import {
	makeAddressChangeFilter,
	parseAccountNotices,
	parseDisappearingMode,
	parseNumberChange,
	withDisappearingMode
} from '../Utils/account-notifications'
import { makeNonAdminMessageCheck } from '../Utils/admin-only-groups'
import { afterTransaction, captureContext } from '../Utils/async-context'
import { isBotJid } from '../Utils/bot-message'
import { OnDemandLRU } from '../Utils/bounded-lru'
import { ChatOrder, type ChatOrderSlot, getChatKey } from '../Utils/chat-order'
import { communityOwnerUpdate } from '../Utils/community'
import { describeError } from '../Utils/describe-error'
import { getFirstSync } from '../Utils/first-sync-settings'
import { flushEvents } from '../Utils/flush-events'
import {
	downloadGroupHistoryBundle,
	GROUP_HISTORY_BUNDLE_TIME_LIMIT_SECONDS,
	isGroupHistoryReceiver,
	processGroupHistoryBundle
} from '../Utils/group-history'
import {
	type InboundDecryption,
	inboundMigrations,
	InboundReceiver,
	type OpenMessage,
	stopIfLeft
} from '../Utils/inbound-decryption'
import { getBizNodeForMessage } from '../Utils/interactive-messages'
import { askForKeys } from '../Utils/key-requests'
import { LiveMap } from '../Utils/live-map'
import { makeLockManager } from '../Utils/lock-manager'
import { makeKeyedMutex } from '../Utils/make-mutex'
import { nextTurn } from '../Utils/map-yielding'
import type { RetryReason } from '../Utils/message-retry-manager'
import { makeOfflineNodeProcessor, type MessageType } from '../Utils/offline-node-processor'
import { PendingHistory } from '../Utils/pending-history'
import { addPlaceholderRequest, getPlaceholderCacheKey } from '../Utils/placeholder-requests'
import { preKeyAllocation } from '../Utils/pre-key-manager'
import { getPreKeyUploadWait } from '../Utils/prekey-digest'
import {
	cancelledScheduledMessageCacheKey,
	decodeScheduledMessageRevealKey,
	decryptConditionalRevealMessage,
	orphanRevealKeyCacheKey,
	parseScheduledMessageMeta,
	type PendingScheduledMessage,
	pendingScheduledMessageCacheKey,
	sentScheduledMessageCacheKey
} from '../Utils/scheduled-messages'
import { buildAckStanza } from '../Utils/stanza-ack'
import {
	canDeleteTcToken,
	commitTcTokenWithIndex,
	isTcTokenExpired,
	readTcTokenIndex,
	resolveIssuanceJid,
	resolveTcTokenJid,
	storeTcTokensFromIqResult,
	TC_TOKEN_INDEX_KEY
} from '../Utils/tc-token-utils'
import { TtlCache } from '../Utils/ttl-cache'
import { isSessionUnusable } from '../Utils/unusable-session'
import {
	areJidsSameUser,
	type BinaryNode,
	type FullJid,
	getAllBinaryNodeChildren,
	getBinaryNodeChild,
	getBinaryNodeChildBuffer,
	getBinaryNodeChildren,
	getBinaryNodeChildString,
	getBinaryNodeChildUInt,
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
	jidEncode,
	jidNormalizedUser,
	S_WHATSAPP_NET,
	transferDevice
} from '../WABinary'
import { contactHash, deviceCacheKey, matchesDeviceRoster } from './device-cache'
import {
	addLIDMapping,
	collectGroupMetadataLidMappings,
	extractGroupMetadata,
	getParticipantUsernames,
	isLidJid,
	isPnJid
} from './groups'
import { makeMessagesSocket, messageAckKey, type PendingNewsletterAck, rememberGroupStatusId } from './messages-send'
import { aggregateReceipts, receiptTimestampField } from './receipt'
import { copyForPatch } from './send-overrides'

type MexGqlData = Record<string, unknown>

type MexGqlResponse = {
	data?: MexGqlData
	errors?: unknown[]
}

type GroupPropertyChangeNotificationPayload = {
	id?: string
	update_time?: string
	properties?: Record<string, unknown>
	updated_by?: { id?: string; pn?: string; notify_name?: string }
}

type ReachoutTimelockNotificationPayload = {
	is_active?: boolean
	enforcement_type?: string
	time_enforcement_ends?: string
}

const ENFORCEMENT_TYPE_VALUES = new Set<string>(Object.values(ReachoutTimelockEnforcementType))

function isValidEnforcementType(value: string | undefined): value is ReachoutTimelockEnforcementType {
	return typeof value === 'string' && ENFORCEMENT_TYPE_VALUES.has(value)
}

// WASmaxInMdPasskeyRequestOptionsMixin (1..4096) & WASmaxMdPasskeyPrologueRequestNotificationRPC (dbsc 32)
const MAX_PASSKEY_REQUEST_OPTIONS_BYTES = 4096
const DBSC_REGISTRATION_BYTES = 32

function validatePasskeyPrologueRequest(node: BinaryNode): string | undefined {
	// decodeBinaryNode produces '@s.whatsapp.net' (S_WHATSAPP_NET) for JID_PAIR(empty, 's.whatsapp.net')
	// and 's.whatsapp.net' for a bare domain token
	if (node.attrs.from !== S_WHATSAPP_NET && node.attrs.from !== 's.whatsapp.net') {
		return 'invalid sender'
	}

	if (node.content !== undefined && !Array.isArray(node.content)) {
		return 'expected child elements'
	}

	const optionsNodes = getBinaryNodeChildren(node, 'passkey_request_options')
	if (optionsNodes.length > 1) {
		return 'multiple passkey_request_options children'
	}

	const optionsNode = optionsNodes[0]
	if (optionsNode) {
		const { content } = optionsNode
		if (!(content instanceof Uint8Array) || content.length < 1 || content.length > MAX_PASSKEY_REQUEST_OPTIONS_BYTES) {
			return 'invalid passkey_request_options'
		}
	}

	const dbscNodes = getBinaryNodeChildren(node, 'dbsc_registration')
	if (dbscNodes.length > 1) {
		return 'multiple dbsc_registration children'
	}

	const dbscNode = dbscNodes[0]
	if (dbscNode) {
		const { content } = dbscNode
		if (!(content instanceof Uint8Array) || content.length !== DBSC_REGISTRATION_BYTES) {
			return 'invalid dbsc_registration'
		}
	}

	return undefined
}

// Pairing-code logins set creds.me and creds.registered before pair-success completes;
// match the pending-pairing check in Socket/socket.ts validateConnection.
function isSessionPaired(creds: AuthenticationCreds) {
	return Boolean(creds.account || creds.signalIdentities?.length || (creds.me && !creds.pairingCode))
}

type PlaceholderResends = {
	locks: ReturnType<typeof makeLockManager>
	/** The request that wrote each cache entry, including its two-second delay before a timer is armed. */
	owners: LiveMap<string, symbol>
}
/**
 * Shared by every socket that uses the same cache, so a socket that closes can't clear an entry
 * that a replacement socket writes to a cache the caller passed to both.
 */
const placeholderResendsByCache = new WeakMap<object, PlaceholderResends>()
const getPlaceholderResends = (cache: object | undefined) => {
	let resends = cache && placeholderResendsByCache.get(cache)
	if (!resends) {
		resends = { locks: makeLockManager(), owners: new LiveMap() }
		if (cache) placeholderResendsByCache.set(cache, resends)
	}

	return resends
}

/** WAWebPostMessageHighRetryCountMetric.MAX_RETRY */
const MAX_WIRE_RETRY_COUNT = 5

/** how long the end of the catch-up waits for the messages before it */
const MAX_OFFLINE_END_WAIT_MS = 20_000

/** Allow the default store retries (nine intervals of three seconds) before giving up on the index. */
const MAX_INDEX_SAVE_WAIT_MS = 30_000

const EXCLUDED_PLACEHOLDER_UNAVAILABLE_TYPES = new Set([
	'sender_drop',
	'acp_unavailable_fanout',
	'bot_unavailable_fanout',
	'hosted',
	'hosted_unavailable_fanout',
	'view_once_unavailable_fanout',
	'view_once'
])

const getExcludedUnavailableType = (node: BinaryNode): string | undefined => {
	const unavailableNode = getBinaryNodeChild(node, 'unavailable')
	if (!unavailableNode) return undefined
	const unavailableType = unavailableNode.attrs?.type
	if (unavailableType && EXCLUDED_PLACEHOLDER_UNAVAILABLE_TYPES.has(unavailableType)) {
		return unavailableType
	}

	if (unavailableNode.attrs?.hosted === 'true') {
		return 'hosted'
	}

	// WAWebUnavailableFanoutPlaceholderType: an <unavailable> stanza with a <bot> child
	// maps to BOT_UNAVAILABLE_FANOUT without asking the phone for a resend
	if (getBinaryNodeChild(node, 'bot')) {
		return 'bot_unavailable_fanout'
	}

	return undefined
}

const isExcludedPlaceholderNode = (node: BinaryNode): boolean => !!getExcludedUnavailableType(node)

/** The connection a message came from. The socket may have reconnected when the message is processed. */
type Arrival = { connection: number; isSentAgain?: Promise<boolean> }

const isLeftToServer = async (config: SocketConfig, chat: string | null | undefined, arrival: Arrival) => {
	// WA Web fetches missing channel posts itself (WAWebNewsletterOfflineGapFill), so don't count on the server
	if (isJidNewsletter(chat ?? undefined)) return false
	// after a logout the server sends nothing again, so the message is read, unless the socket is destroyed:
	// nobody would get it, and the app may be deleting the auth state
	return config.autoConnect !== false || (await arrival.isSentAgain) !== false
}

/** How long a resend waits for the keys that replace a session on a first retry */
const REPLACEMENT_KEYS_TIMEOUT_MS = 5000

const assertWsOpen = (ws: { isOpen: boolean }) => {
	if (!ws.isOpen) throw new Boom('Connection Closed', { statusCode: DisconnectReason.connectionClosed })
}

/**
 * Returns the chat JID for retry lookups and per-chat serialization without a device suffix, mapping hosted user
 * domains to the plain user chat (WAWebRetryRequestChatResolution.getTargetChat, WAWebWidFactory.asUserWidOrThrow).
 */
const normalizeRetryChatJid = (jid: string): string => {
	if (isHostedLidUser(jid)) {
		const user = jidDecode(jid)?.user
		return user ? jidEncode(user, 'lid') : jid
	}

	if (isHostedPnUser(jid)) {
		const user = jidDecode(jid)?.user
		return user ? jidEncode(user, 's.whatsapp.net') : jid
	}

	if (isPnUser(jid) || isLidUser(jid)) {
		return jidNormalizedUser(jid)
	}

	return jid
}

export const makeMessagesRecvSocket = (config: SocketConfig) => {
	const { logger, retryRequestDelayMs, maxMsgRetryCount, getMessage, shouldIgnoreJid, enableAutoSessionRecreation } =
		config
	const hasMessagePatch = config.patchMessageBeforeSending !== DEFAULT_CONNECTION_CONFIG.patchMessageBeforeSending
	const pendingMessageAcks = new Map<string, PendingNewsletterAck>()
	const newsletterServerIds = new OnDemandLRU<string, string>(1024)
	/** Normalized recipient user JIDs per sent group/status/reaction message, used to authorize retry receipts. */
	const sentMessageRecipients = new OnDemandLRU<string, Set<string>>(1024)
	/** Direct messages that were sent again to devices they missed */
	const sentToMissedDevices = new OnDemandLRU<string, true>(1024)
	/** Sender devices (`pnUser:device` -> `lidUser`) whose PN→LID move already ran on this connection. */
	const migratedSenders = new OnDemandLRU<string, string>(4096)
	let sessionWriteEpoch = 0
	/** goes up with each move that found a session */
	let sessionMoveCount = 0
	const messagesSocket = makeMessagesSocket(
		config,
		pendingMessageAcks,
		newsletterServerIds,
		sentMessageRecipients,
		sentToMissedDevices
	)
	const { assertLoggedIn, deviceLookups } = messagesSocket
	// not part of the socket an app gets
	delete (messagesSocket as Partial<typeof messagesSocket>).assertLoggedIn
	delete (messagesSocket as Partial<typeof messagesSocket>).deviceLookups
	const sock: Omit<typeof messagesSocket, 'assertLoggedIn' | 'deviceLookups'> = messagesSocket
	const {
		userDevicesCache,
		devicesMutex,
		ev,
		authState,
		ws,
		messageMutex,
		notificationMutex,
		receiptMutex,
		signalRepository,
		query,
		upsertInboundMessage,
		learnUsernames,
		learnLIDMappings,
		getUsername,
		fetchDefaultDisappearingMode,
		applySyncedOwnUsername,
		resyncAppState,
		onUnexpectedError,
		assertSessions,
		sendNode,
		relayMessage,
		forgetGroupSenderKey,
		groupSenderKeys,
		sendReceipt,
		uploadPreKeys,
		sendPeerDataOperationMessage,
		messageRetryManager,
		registerSocketEndHandler,
		registerConnectionEndHandler,
		issuePrivacyTokens,
		fetchAccountReachoutTimelock,
		groupMetadata,
		placeholderResendCache,
		scheduledMessageCache,
		messageSecretStore,
		getMediaHost,
		serverProps,
		generateMessageTag
	} = sock
	const isBlockedNonAdminMessage = makeNonAdminMessageCheck(config, signalRepository.lidMapping, logger)

	const hasSessionWriteHook = onSessionWrite(signalRepository, id => {
		sessionWriteEpoch++
		// `user.device` or `user_domain.device`, with a suffix for statuses
		const [, user, device] = /^([^._]+)(?:_\d+)?\.(\d+)/.exec(id) ?? []
		migratedSenders.delete(`${user}:${device}`)
	})

	/** bundles being imported or imported by this socket, so a redelivered bundle is not imported twice automatically */
	const importedGroupHistoryBundles = new OnDemandLRU<string, symbol>(256)

	/** fallback base-key cache for repeated retries when messageRetryManager is disabled */
	const fallbackBaseKeys = new OnDemandLRU<string, Uint8Array>(1024, {
		ttl: 15 * 60 * 1000,
		ttlAutopurge: true
	})

	/** devices whose session was replaced on a first retry in the last hour */
	const firstRetryReplacements = new OnDemandLRU<string, true>(10_000, {
		ttl: 60 * 60 * 1000,
		ttlAutopurge: true
	})

	const saveRetryBaseKey = (addr: string, id: string, baseKey: Uint8Array) => {
		if (messageRetryManager) {
			messageRetryManager.saveBaseKey(addr, id, baseKey)
		} else {
			fallbackBaseKeys.set(`${addr}:${id}`, baseKey)
		}
	}

	const hasSameRetryBaseKey = (addr: string, id: string, baseKey: Uint8Array): boolean => {
		if (messageRetryManager) {
			return messageRetryManager.hasSameBaseKey(addr, id, baseKey)
		}

		const stored = fallbackBaseKeys.get(`${addr}:${id}`)
		if (stored?.length !== baseKey.length) return false
		for (let i = 0; i < stored.length; i++) {
			if (stored[i] !== baseKey[i]) return false
		}

		return true
	}

	const deleteRetryBaseKey = (addr: string, id: string) => {
		if (messageRetryManager) {
			messageRetryManager.deleteBaseKey(addr, id)
		} else {
			fallbackBaseKeys.delete(`${addr}:${id}`)
		}
	}

	const resolveCanonicalSessionId = async (jid: string): Promise<string> => {
		const canonical =
			isPnUser(jid) || isHostedPnUser(jid)
				? (await signalRepository.lidMapping.getLIDForPN(jid, { useUSync: false }).catch(() => null)) || jid
				: jid
		return signalRepository.jidToSignalProtocolAddress(canonical)
	}

	/**
	 * Downloads a received MessageHistoryBundle, decodes it and emits its messages with
	 * `messaging-history.set`. Each message carries
	 * `groupHistoryIndividualMessageInfo.bundleMessageKey` = the bundle's key.
	 *
	 * Follows WAWebGroupHistoryUtils.isValidHistoryBundleToProcess: the bundle must come
	 * from someone else in a group, list me in historyReceivers, and be at most 14 days old.
	 * Returns the imported messages.
	 */
	const importGroupHistoryBundle = async (message: WAMessage) => {
		const bundle = normalizeMessageContent(message.message)?.messageHistoryBundle
		if (!bundle) {
			throw new Boom('message is not a group history bundle', { statusCode: 400 })
		}

		const groupJid = message.key.remoteJid
		if (!groupJid || !isJidGroup(groupJid) || message.key.fromMe) {
			throw new Boom('only bundles received from others in a group can be imported', { statusCode: 400 })
		}

		const { id: meId, lid: meLid } = authState.creds.me!
		if (!isGroupHistoryReceiver(bundle.messageHistoryMetadata, [meId, meLid])) {
			throw new Boom('this bundle is not addressed to me', { statusCode: 403 })
		}

		// WAWebGroupHistoryUtils.isGroupHistoryBundleExpired: a bundle without a timestamp counts as expired
		const sentAt = toNumber(message.messageTimestamp)
		if (!(sentAt > 0) || sentAt + GROUP_HISTORY_BUNDLE_TIME_LIMIT_SECONDS < unixTimestampSeconds()) {
			throw new Boom('group history bundle expired', { statusCode: 410 })
		}

		const history = await downloadGroupHistoryBundle(bundle, {
			host: getMediaHost(),
			options: config.options,
			...(config.fetchAgent ? { agent: config.fetchAgent } : {})
		})
		const messages = processGroupHistoryBundle(message, history, { meId, meLid })
		// imported messages skip processMessage, so their secrets (poll votes, edits, ...) are stored here
		messageSecretStore.rememberMessages(messages)
		logger.info({ bundle: message.key.id, count: messages.length }, 'imported group history bundle')
		if (messages.length) {
			ev.emit('messaging-history.set', { chats: [], contacts: [], messages })
		}

		return messages
	}

	const maybeAutoImportGroupHistory = (msg: WAMessage) => {
		const bundle = normalizeMessageContent(msg.message)?.messageHistoryBundle
		const bundleId = msg.key.id
		if (!config.autoImportGroupHistory || !bundle || msg.key.fromMe || !bundleId) {
			return
		}

		const { id: meId, lid: meLid } = authState.creds.me!
		if (!isGroupHistoryReceiver(bundle.messageHistoryMetadata, [meId, meLid])) {
			return
		}

		const dedupeKey = `${msg.key.remoteJid}:${bundleId}`
		if (importedGroupHistoryBundles.has(dedupeKey)) {
			return
		}

		// marked before the import so a concurrent redelivery is skipped; a failed import is unmarked so it can be retried
		// each attempt has its own marker, so a failing attempt never unmarks a newer one for the same bundle
		const attempt = Symbol(dedupeKey)
		importedGroupHistoryBundles.set(dedupeKey, attempt)
		runDetached(
			async () => {
				try {
					await importGroupHistoryBundle(msg)
				} catch (err) {
					if (importedGroupHistoryBundles.peek(dedupeKey) === attempt) {
						importedGroupHistoryBundles.delete(dedupeKey)
					}

					throw err
				}
			},
			logger,
			{ op: 'autoImportGroupHistory', msgId: bundleId }
		)
	}

	const getLIDForPN = signalRepository.lidMapping.getLIDForPN.bind(signalRepository.lidMapping)

	/**
	 * Per-(alt-jid) keyed lock for the pre-mutex LID-mapping & migration block.
	 * Without it, two parallel inbound messages from the same alt-jid participant
	 * would both see no mapping and both migrate the session. The lock
	 * serializes the "look up → store → migrate" sequence per participant so
	 * exactly one migration fires per (genuinely-missing) mapping.
	 */
	let lidMigrationLocks = makeLockManager()
	const chatOrder = new ChatOrder()

	/**
	 * Per-call-id lock so call events for one call are cached and emitted in
	 * the order they arrive, even when an offer awaits its mapping write.
	 */
	const callLocks = makeLockManager()

	let callStanzaHandler: CallStanzaHandler | undefined

	/**
	 * Registers a handler that sees every `<call>` stanza before Baileys processes it and may take
	 * over the stanza's ack. Replaces any handler set before; pass `undefined` to remove it, after
	 * which Baileys acks every call stanza again. See {@link CallStanzaHandler} for the contract.
	 *
	 * Meant for calling plugins such as `baileys-voip`, whose engine answers some call
	 * stanzas with typed acks. Baileys still emits its `call` event for every stanza.
	 */
	const setCallStanzaHandler = (handler: CallStanzaHandler | undefined) => {
		callStanzaHandler = handler
	}

	/**
	 * Handler decisions for call stanzas that processNode passed on to handleCall. The handler runs
	 * when a stanza arrives, so a live stanza cannot reach it before an earlier offline one that is
	 * still queued.
	 */
	const callHandlerAcks = new WeakMap<BinaryNode, Promise<boolean> | undefined>()

	/** Runs the registered handler, if any; resolves with true when the handler owns the ack. */
	const runCallStanzaHandler = (node: BinaryNode): Promise<boolean> | undefined => {
		const handler = callStanzaHandler
		if (!handler) {
			return undefined
		}

		const handled = (decision: unknown) =>
			!!decision && typeof decision === 'object' && (decision as { ack?: unknown }).ack === 'handled'
		const failed = (err: unknown) => {
			logger.error(
				{ err: describeError(err), msgId: node.attrs.id, child: getAllBinaryNodeChildren(node)[0]?.tag },
				'call stanza handler failed'
			)
			return false
		}

		try {
			return Promise.resolve(handler(node)).then(handled, failed)
		} catch (err) {
			return Promise.resolve(failed(err))
		}
	}

	/**
	 * Per-(msgId,participant) keyed lock for `msgRetryCache` read-modify-write.
	 * The cache is mutated by two call paths — `sendRetryRequest` and
	 * `updateSendMessageAgainCount` (under `receiptMutex`). Without a shared
	 * lock chain, the classic `await get → +1 → await set` sequence loses
	 * increments. The lock below makes the increment atomic across paths.
	 */
	const retryLocks = makeLockManager()
	const retryLockRef = (msgId: string, participant: string) => ({
		namespace: 'msg-retry',
		id: `${msgId}:${participant}`
	})
	/**
	 * Single-flight guard for `requestPlaceholderResend`. The cache-
	 * based dedupe (`get → set`) had a race window: two concurrent calls for
	 * the same message id could both observe the cache as empty and both
	 * issue the placeholder resend. The lock collapses the get + set into
	 * one critical section per id.
	 */
	const { locks: placeholderResendLocks, owners: placeholderOwners } = getPlaceholderResends(placeholderResendCache)
	/** timers scheduled by this socket so socket teardown cancels them without disturbing another socket sharing the cache */
	const ownPlaceholderResendTimers = new Map<string, { token: symbol; timer: ReturnType<typeof setTimeout> }>()
	/**
	 * ids whose resend request is still in its delay, each with the token of the request that owns it.
	 * A decrypted message removes its id to cancel the request; a newer request replaces the token.
	 */
	const pendingPlaceholderResends = new Map<string, symbol>()
	/** ids that the phone was not asked for, as there was no connection. A later one asks if it can't read them either */
	const skippedPlaceholderResends = new OnDemandLRU<string, true>(1024)
	const isConnectionClosed = (error: unknown) => isBoom(error, DisconnectReason.connectionClosed)
	/**
	 * ids this socket already asked the phone for, so they are only requested automatically once
	 * (WAWebNonMessageDataRequestPlaceholderMessageResendUtils)
	 */
	const requestedPlaceholderResends = new OnDemandLRU<string, true>(4096)
	const autoPlaceholderResendEnabled = config.enableAutoPlaceholderResend !== false

	const getPlaceholderMaxAgeSeconds = (): number => {
		const days = serverProps?.placeholderMessageResendMaxDays
		return typeof days === 'number' && Number.isFinite(days) && days >= 0
			? days * 24 * 60 * 60
			: PLACEHOLDER_MAX_AGE_SECONDS
	}

	const isPlaceholderTooOld = (
		timestamp: WAMessage['messageTimestamp'],
		maxAgeSeconds = getPlaceholderMaxAgeSeconds()
	): boolean => {
		const ts = toNumber(timestamp)
		return ts > 0 && unixTimestampSeconds() - ts > maxAgeSeconds
	}

	// A cache that fails must not stop the retry receipt: the message also says how often it was sent again.
	const readRetryCount = async (key: string, msgId: string) => {
		try {
			return (await msgRetryCache.get<number>(key)) ?? 0
		} catch (error) {
			logger.warn({ error: describeError(error), msgId }, 'failed to read the retry count')
			return 0
		}
	}

	const saveRetryCount = async (key: string, count: number, msgId: string) => {
		try {
			await msgRetryCache.set(key, count)
		} catch (error) {
			logger.warn({ error: describeError(error), msgId }, 'failed to save the retry count')
		}
	}

	const incrementRetryAndGet = async (msgId: string, participant: string, minCount: number) => {
		return retryLocks.withLock(retryLockRef(msgId, participant), async () => {
			const key = `${msgId}:${participant}`
			const stored = await readRetryCount(key, msgId)
			const next = Math.max(stored, minCount) + 1
			await saveRetryCount(key, next, msgId)
			return { next, isFirst: !stored }
		})
	}

	/** Highest positive integer `count` on an incoming `<enc>` child, or 0 when absent. */
	const getIncomingEncRetryCount = (node: BinaryNode): number => {
		let maxCount = 0
		for (const enc of getBinaryNodeChildren(node, 'enc')) {
			const parsed = Number(enc.attrs.count)
			if (Number.isInteger(parsed) && parsed > maxCount) {
				maxCount = parsed
			}
		}

		return maxCount
	}

	/** Extracted from the inbound dispatch to keep the call-site nesting flat. */
	const attemptRetryRequest = async (
		node: BinaryNode,
		connection: number,
		statusSessionMode?: ReturnType<NonNullable<SocketConfig['getStatusSessionMode']>>,
		statusKind?: WAMessage['statusKind'],
		retryReason?: RetryReason
	): Promise<boolean> => {
		try {
			if (!ws.isOpen || connection !== endedConnections) {
				logger.debug({ node }, 'Connection closed, skipping retry')
				return false
			}

			const encNode = getBinaryNodeChild(node, 'enc')
			const sent = await sendRetryReceipt(node, connection, !encNode, statusSessionMode, statusKind, retryReason)
			if (retryRequestDelayMs) {
				await delay(retryRequestDelayMs)
			}

			return sent
		} catch (err) {
			logger.error({ err: describeError(err) }, 'Failed to send retry')
			return false
		}
	}

	const msgRetryCache =
		config.msgRetryCounterCache ||
		new TtlCache<number>({
			stdTTL: DEFAULT_CACHE_TTLS.MSG_RETRY // 1 hour
		})
	const callOfferCache =
		config.callOfferCache ||
		new TtlCache<WACallEvent>({
			stdTTL: DEFAULT_CACHE_TTLS.CALL_OFFER // 5 mins
		})

	/** serializes the check-and-store of a scheduled message and its reveal key, keyed by reveal key id */
	const scheduledMessageLocks = makeKeyedMutex()

	// Debounce identity-change session refreshes per JID to avoid bursts
	const identityAssertDebounce = new TtlCache<boolean>({ stdTTL: 5 })
	/** In-flight identity refreshes — see `handleIdentityChange`. */
	const inFlightIdentityRefreshes = new Set<string>()

	let sendActiveReceipts = false

	const fetchMessageHistory = async (
		count: number,
		oldestMsgKey: WAMessageKey,
		oldestMsgTimestamp: number | Long
	): Promise<string> => {
		if (!authState.creds.me?.id) {
			throw new Boom('Not authenticated')
		}

		const pdoMessage: proto.Message.IPeerDataOperationRequestMessage = {
			historySyncOnDemandRequest: {
				chatJid: oldestMsgKey.remoteJid,
				oldestMsgFromMe: oldestMsgKey.fromMe,
				oldestMsgId: oldestMsgKey.id,
				oldestMsgTimestampMs: oldestMsgTimestamp,
				onDemandMsgCount: count
			},
			peerDataOperationRequestType: proto.Message.PeerDataOperationRequestType.HISTORY_SYNC_ON_DEMAND
		}

		return sendPeerDataOperationMessage(pdoMessage)
	}

	/**
	 * Asks the phone for its most recent chats with their latest messages, 10 of each by default like WhatsApp Web.
	 * The answer arrives in `messaging-history.set` with the sync type `RECENT_CONVERSATIONS_ON_DEMAND`.
	 */
	const fetchRecentConversations = async (conversationCount = 10, messagesPerConversation = 10): Promise<string> => {
		if (!(conversationCount > 0 && messagesPerConversation > 0)) {
			throw new Boom('Both counts must be greater than 0', { statusCode: 400 })
		}

		return sendPeerDataOperationMessage({
			recentConversationsOnDemandRequest: { conversationCount, messagesPerConversation },
			peerDataOperationRequestType: proto.Message.PeerDataOperationRequestType.RECENT_CONVERSATIONS_ON_DEMAND_REQUEST
		})
	}

	// Both attempts hold the same per-message lock, so a newer request cannot take ownership between deletes.
	const deletePlaceholderEntry = async (msgId: string) => {
		try {
			await placeholderResendCache.del(msgId)
		} catch {
			await placeholderResendCache.del(msgId)
		}
	}

	/**
	 * Cancels a pending placeholder resend at once: the request checks its marker before it asks the phone.
	 * The cache entry is cleared in the background, after any cache write in progress, and is left alone
	 * if a newer request took it.
	 */
	const cancelPlaceholderResend = (msgId: string, token: symbol, timedOutKey?: WAMessageKey) => {
		if (pendingPlaceholderResends.get(msgId) === token) pendingPlaceholderResends.delete(msgId)
		const armed = ownPlaceholderResendTimers.get(msgId)
		if (armed?.token === token) {
			clearTimeout(armed.timer)
			ownPlaceholderResendTimers.delete(msgId)
		}

		placeholderResendLocks
			.withLock({ namespace: 'placeholder-resend', id: msgId }, async () => {
				if (placeholderOwners.get(msgId) !== token) return
				try {
					if (timedOutKey) {
						if (!(await placeholderResendCache.get(msgId))) return
						logger.debug(
							{ messageKey: timedOutKey },
							'PDO message without response after 8 seconds. Phone possibly offline'
						)
					}

					await deletePlaceholderEntry(msgId)
				} finally {
					placeholderOwners.delete(msgId)
				}
			})
			.catch(err => logger.warn({ err, msgId }, 'failed to clear placeholder resend cache'))
	}

	const requestPlaceholderResend = async (
		messageKey: WAMessageKey,
		msgData?: Partial<WAMessage>
	): Promise<string | undefined> => {
		if (!authState.creds.me?.id) {
			throw new Boom('Not authenticated')
		}

		// Guard against an undefined `messageKey.id`. Without this, the lock
		// would acquire on the empty-string id (serializing every
		// id-less caller through a single bucket) and the cache get/set
		// would hit `undefined` as a key. Up the call stack `messageKey`
		// is non-optional so the `id` check is the only real concern.
		if (!messageKey.id) {
			logger.warn(
				{ fromMe: messageKey.fromMe, server: jidDecode(messageKey.remoteJid ?? undefined)?.server },
				'requestPlaceholderResend called with undefined message id'
			)
			return
		}

		const request = addPlaceholderRequest(placeholderResendCache, {
			participantAlt: msgData?.key?.participantAlt,
			remoteJidAlt: msgData?.key?.remoteJidAlt,
			...messageKey
		})
		const resendId = request.cacheKey
		const attemptToken = Symbol(resendId)
		// only release our own marker: a cancelled request must not clear or act on a newer one
		const releaseAttempt = () => {
			if (pendingPlaceholderResends.get(resendId) === attemptToken) {
				pendingPlaceholderResends.delete(resendId)
			}
		}

		// mark before the first cache read, so a message that arrives while it is pending still cancels
		// this request. Don't replace the marker of a request that is already in flight.
		const markedEarly = !pendingPlaceholderResends.has(resendId)
		if (markedEarly) {
			pendingPlaceholderResends.set(resendId, attemptToken)
		}

		// Collapse the previous `get → set` cache-dedupe into one
		// per-id critical section so two concurrent callers can't both
		// observe an empty cache and both fire the resend.
		const alreadyHandled = await placeholderResendLocks
			.withLock({ namespace: 'placeholder-resend', id: resendId }, async () => {
				if (await placeholderResendCache.get(resendId)) {
					logger.debug({ messageKey }, 'already requested resend')
					return true
				}

				if (openMessages.isDestroyed || (markedEarly && pendingPlaceholderResends.get(resendId) !== attemptToken)) {
					logger.debug({ messageKey }, 'message received while resend requested')
					return true
				}

				// Store original message data so PDO response handler can preserve
				// metadata (LID details, timestamps, etc.) that the phone may omit
				const cachedMetadata = msgData?.key ? { ...msgData, key: { ...msgData.key } } : msgData
				if (cachedMetadata?.key) {
					// Match normal delivery without mutating the caller's metadata.
					cleanMessage({ key: cachedMetadata.key }, authState.creds.me!.id, authState.creds.me!.lid || '')
				}

				// mark first, so a message that arrives while the cache write is pending still cancels this request
				// (cancellation clears the marker at once, and clears the cache entry under this lock afterwards)
				pendingPlaceholderResends.set(resendId, attemptToken)
				await placeholderResendCache.set(resendId, cachedMetadata || true)
				placeholderOwners.set(resendId, attemptToken)
				return false
			})
			.catch(error => {
				releaseAttempt()
				throw error
			})
		if (alreadyHandled) {
			releaseAttempt()
			return
		}

		const ownsAttempt = () =>
			pendingPlaceholderResends.get(resendId) === attemptToken && placeholderOwners.get(resendId) === attemptToken
		let shouldSend = false
		try {
			await delay(2000)
			// keep the marker through the cache read, so a message arriving during it still cancels this request
			shouldSend = ownsAttempt() && !!(await placeholderResendCache.get(resendId)) && ownsAttempt()
		} catch (error) {
			cancelPlaceholderResend(resendId, attemptToken)
			throw error
		} finally {
			releaseAttempt()
		}

		if (!shouldSend) {
			if (placeholderOwners.get(resendId) === attemptToken) cancelPlaceholderResend(resendId, attemptToken)
			logger.debug({ messageKey }, 'message received while resend requested')
			return 'RESOLVED'
		}

		const skipIfClosed = (error: unknown) => {
			if (isConnectionClosed(error)) {
				cancelPlaceholderResend(resendId, attemptToken)
				skippedPlaceholderResends.set(resendId, true)
			}

			throw error
		}

		try {
			assertLoggedIn()
		} catch (error) {
			skipIfClosed(error)
		}

		// WA Web names the author by user, never by device, and leaves them out of our own messages
		// (WAWebMsgProcessingApiUtils, WAWebProtobufMsgKeyUtils.msgKeyToProtobuf)
		const { remoteJid, fromMe, participant } = messageKey
		const phoneKey: WAMessageKey = { remoteJid, fromMe, id: messageKey.id, participant }
		cleanMessage({ key: phoneKey }, authState.creds.me.id, authState.creds.me.lid || '')
		if (fromMe || !participant) delete phoneKey.participant

		const pdoMessage = {
			placeholderMessageResendRequest: [
				{
					messageKey: phoneKey
				}
			],
			peerDataOperationRequestType: proto.Message.PeerDataOperationRequestType.PLACEHOLDER_MESSAGE_RESEND
		}

		const timer = setTimeout(() => cancelPlaceholderResend(resendId, attemptToken, messageKey), 8_000)
		clearTimeout(ownPlaceholderResendTimers.get(resendId)?.timer)
		ownPlaceholderResendTimers.set(resendId, { timer, token: attemptToken })

		// set before the send, as the answer can come before the send is done
		request.requestId = generateMessageIDV2(authState.creds.me.id)
		const requestId = await sendPeerDataOperationMessage(pdoMessage, request.requestId).catch(skipIfClosed)
		requestedPlaceholderResends.set(resendId, true)
		return requestId
	}

	const acceptNumberChange = makeAddressChangeFilter()
	const acceptLidChange = makeAddressChangeFilter()

	const handleMexNotification = async (node: BinaryNode) => {
		const updateNode = getBinaryNodeChild(node, 'update')

		if (updateNode) {
			const opName = updateNode.attrs?.op_name
			if (!opName) {
				logger.warn(
					{ msgId: node.attrs.id, tag: node.tag, type: node.attrs.type },
					'mex notification missing op_name, fallback to legacy'
				)
				await handleLegacyMexNewsletterNotification(node)
				return
			}

			let mexResponse: MexGqlResponse
			try {
				mexResponse = JSON.parse(updateNode.content!.toString())
			} catch (error) {
				logger.error(
					{ err: describeError(error).name, msgId: node.attrs.id, opName, size: updateNode.content?.length },
					'failed to parse mex notification JSON'
				)
				return
			}

			if (mexResponse.errors?.length) {
				logger.warn({ errors: mexResponse.errors, opName }, 'mex notification has GQL errors')
				return
			}

			const data = mexResponse.data
			if (!data) {
				logger.warn({ opName }, 'mex notification has null data')
				return
			}

			logger.debug({ opName }, 'processing mex notification')

			switch (opName) {
				case 'NotificationUserReachoutTimelockUpdate':
					handleReachoutTimelockNotification(data)
					break

				case 'MessageCappingInfoNotification':
					handleMessageCappingNotification(data)
					break

				case 'NotificationCommunityOwnerUpdate': {
					const update = communityOwnerUpdate(data)
					if (update && !shouldIgnoreJid(update.id)) {
						const { timestamp, ...metadata } = update
						// the notice has only the new owner's JID, so clear what described the former one
						ev.emit('groups.update', [
							{ ...metadata, ownerPn: undefined, ownerUsername: undefined, owner_country_code: undefined }
						])
						ev.emit('community.owner.update', {
							id: update.id,
							oldOwner: update.author,
							newOwner: update.owner,
							timestamp
						})
					}

					break
				}

				case 'NotificationGroupMemberLinkPropertyUpdate':
				case 'NotificationGroupPropertyUpdate':
				case 'NotificationGroupHiddenPropertyUpdate':
				case 'NotificationGroupSafetyCheckPropertyUpdate':
				case 'NotificationGroupMemberShareGroupHistoryModePropertyUpdate':
					handleGroupPropertyNotification(opName, data)
					break

				// WAWebUsernameMexNotificationHandlers
				case 'UsernameSetNotification':
				case 'UsernameDeleteNotification':
				case 'AccountSyncUsernameNotification':
				case 'UsernameUpdateNotification':
					await handleUsernameNotification(opName, data, node.attrs.t)
					break

				case 'NotificationScheduledMessageReveal':
					await handleScheduledMessageReveal(data)
					break

				case 'NotificationScheduledMessagePost':
					await handleScheduledMessagePost(data)
					break

				// WAWebSharableEventMexNotificationHandlers
				case 'NotificationEventInvite':
				case 'NotificationEventUpdate':
				case 'NotificationEventRsvp':
				case 'NotificationEventDelete':
				case 'NotificationEventReminder':
				case 'NotificationEventInviteRemove':
					handleSharableEventNotification(opName, data)
					break

				case 'LidChangeNotification':
					handleLidChangeNotification(data, node.attrs.t)
					break

				// newsletter ops still use the legacy <mex> child structure
				case 'NotificationNewsletterUpdate':
				case 'NotificationLinkedProfilesUpdates':
				case 'NotificationNewsletterAdminPromote':
				case 'NotificationNewsletterAdminDemote':
				case 'NotificationNewsletterUserSettingChange':
				case 'NotificationNewsletterJoin':
				case 'NotificationNewsletterLeave':
				case 'NotificationNewsletterStateChange':
				case 'NotificationNewsletterAdminMetadataUpdate':
				case 'NotificationNewsletterOwnerUpdate':
				case 'NotificationNewsletterAdminInviteRevoke':
				case 'NotificationNewsletterWamoSubStatusChange':
				case 'NotificationNewsletterBlockUser':
				case 'NotificationNewsletterPaidPartnership':
				case 'NotificationNewsletterMilestone':
				case 'NewsletterResponseStateUpdate':
					await handleLegacyMexNewsletterNotification(node)
					break

				default:
					logger.debug({ opName }, 'unhandled mex notification')
					break
			}

			return
		}

		await handleLegacyMexNewsletterNotification(node)
	}

	/** says that a contact has a new LID; no session or phone number moves over (WAWebMexLidChangeNotificationHandler) */
	const handleLidChangeNotification = (data: MexGqlData, t: string | undefined) => {
		const payload = data.xwa2_notify_lid_change as { old?: string | null; new?: string | null } | undefined
		const oldLid = jidNormalizedUser(payload?.old ?? undefined)
		const newLid = jidNormalizedUser(payload?.new ?? undefined)
		if (!isLidUser(oldLid) || !isLidUser(newLid) || oldLid === newLid) {
			logger.warn('ignoring a LID change without two different LIDs')
			return
		}

		if (shouldIgnoreJid(oldLid) || shouldIgnoreJid(newLid)) return
		const markHandled = acceptLidChange(oldLid, newLid, Number(t) || undefined)
		if (!markHandled) {
			logger.debug({ oldLid, newLid, t }, 'ignoring a LID change that is a duplicate or older than the last one')
			return
		}

		markHandled()
		ev.emit('contacts.lid-change', { oldLid, newLid })
	}

	/** handles a contacts notification of the server (WAWebHandleContactNotification) */
	const handleContactsNotification = async (node: BinaryNode) => {
		const modify = getBinaryNodeChild(node, 'modify')
		if (modify) {
			const change = parseNumberChange(modify, node.attrs.t)
			if (!change) {
				logger.warn('ignoring a number change without two phone numbers')
				return
			}

			const { oldJid, newJid, oldLid, newLid, timestamp } = change
			if ([oldJid, newJid, oldLid, newLid].some(jid => jid && shouldIgnoreJid(jid))) return
			// before the mapping, which moves sessions too
			const markHandled = acceptNumberChange(oldJid, newJid, timestamp, [oldLid, newLid])
			if (!markHandled) {
				logger.debug(
					{ oldJid, newJid, timestamp },
					'ignoring a number change that is a duplicate or older than the last one'
				)
				return
			}

			if (oldLid && newLid) {
				// a LID has one phone number, so a LID that stayed the same only goes with the new one
				const pairs = [{ lid: newLid, pn: newJid }]
				if (oldLid !== newLid) pairs.unshift({ lid: oldLid, pn: oldJid })
				const learn = () => learnLIDMappings(pairs)
				// The session can have moved before a write fails, so try again. If that fails too, the change isn't marked
				// as handled, and the next copy of it stores the pairs.
				await learn()
					.catch(learn)
					.then(markHandled, err =>
						logger.warn({ err: describeError(err) }, 'failed to store the LID mappings of a number change')
					)
			} else {
				markHandled()
			}

			ev.emit('contacts.number-change', change)
			return
		}

		const updated = jidNormalizedUser(getBinaryNodeChild(node, 'update')?.attrs.jid)
		if (updated) {
			// WA Web fetches the picture and About again. An update by hash names nobody, so it is not looked up.
			if (!shouldIgnoreJid(updated)) ev.emit('contacts.update', [{ id: updated, imgUrl: 'changed' }])
			return
		}

		const sync = getBinaryNodeChild(node, 'sync')
		if (sync) {
			const after = Number(sync.attrs.after)
			ev.emit('contacts.sync-request', after > 0 ? { after } : {})
		}
	}

	const handleAccountSyncNotification = (child: BinaryNode | undefined, timestamp?: string) => {
		switch (child?.tag) {
			case 'disappearing_mode': {
				const mode = parseDisappearingMode(child)
				const accountSettings = mode && withDisappearingMode(authState.creds.accountSettings, mode)
				if (accountSettings) {
					logger.info({ newDuration: mode.duration }, 'updated account disappearing mode')
					ev.emit('creds.update', { accountSettings })
				}

				// only this action asks to read the timer again; the ack must not wait for the answer
				if (child.attrs.action === 'modify') {
					runDetached(() => fetchDefaultDisappearingMode(), logger, { op: 'account_sync.disappearing_mode' })
				}

				break
			}

			case 'blocklist': {
				const blocklists = getBinaryNodeChildren(child, 'item')
				let usernames: UsernameUpdate[] | undefined
				for (const { attrs } of blocklists) {
					if (attrs.username) (usernames ??= []).push({ id: attrs.jid, username: attrs.username })
				}

				if (usernames) learnUsernames(usernames, timestamp)
				for (const { attrs } of blocklists) {
					const blocklist = [attrs.jid!]
					const type = attrs.action === 'block' ? 'add' : 'remove'
					ev.emit('blocklist.update', { blocklist, type })
				}

				break
			}

			case 'notice':
			case 'tos': {
				const notices = parseAccountNotices(child)
				if (notices.length) ev.emit('account.notice', notices)
				break
			}
		}
	}

	const handleUsernameNotification = async (opName: string, data: MexGqlData, timestamp?: string) => {
		switch (opName) {
			case 'UsernameSetNotification': {
				const payload = data.xwa2_notify_username_on_change as { username?: string; lid?: string } | undefined
				learnUsernames([{ id: payload?.lid, username: payload?.username }], timestamp, true)
				break
			}

			case 'UsernameDeleteNotification': {
				const payload = data.xwa2_notify_username_delete as { lid?: string } | undefined
				learnUsernames([{ id: payload?.lid, username: null }], timestamp, true)
				break
			}

			case 'AccountSyncUsernameNotification': {
				// your own username changed on another device (WAWebMexUsernameAccountSyncNotificationHandler)
				const payload = data.xwa2_notify_wa_user as
					| { lid_jid?: string | null; username_info?: { username?: string | null } | null }
					| undefined
				const me = authState.creds.me
				if (!payload?.lid_jid || !me?.lid || !areJidsSameUser(payload.lid_jid, me.lid)) {
					logger.warn('username account sync notification not for this account')
					break
				}

				if (!payload.username_info) {
					await getUsername()
					break
				}

				const username = payload.username_info.username || null
				learnUsernames([{ id: payload.lid_jid, username }], timestamp, true)
				await applySyncedOwnUsername(username, timestamp)

				break
			}

			default:
				// carries only a contact hash, which Baileys cannot match to a user
				logger.debug({ opName }, 'ignoring username notification')
		}
	}

	/**
	 * A scheduled message arrives early as a `conditionalRevealMessage`, and its key comes later in a
	 * reveal notification (WAWebConditionalRevealPreProcessor). If the key already came, the message is
	 * decrypted now. Otherwise it is delivered as it is and kept until the key arrives.
	 */
	const preProcessScheduledMessage = async (node: BinaryNode, msg: WAMessage) => {
		const scheduled = msg.message?.conditionalRevealMessage
		const revealKeyId = scheduled?.revealKeyId
		if (!scheduled || !revealKeyId || !scheduled.encIv?.length || !scheduled.encPayload?.length) return

		try {
			await scheduledMessageLocks.mutex(revealKeyId, () =>
				storeOrRevealScheduledMessage(node, msg, scheduled, revealKeyId)
			)
		} catch (error) {
			logger.warn({ error: describeError(error), msgId: msg.key.id }, 'failed to process scheduled message')
		}
	}

	const storeOrRevealScheduledMessage = async (
		node: BinaryNode,
		msg: WAMessage,
		scheduled: proto.Message.IConditionalRevealMessage,
		revealKeyId: string
	) => {
		const outerMessageSecret = msg.message?.messageContextInfo?.messageSecret
		const meta = parseScheduledMessageMeta(node)
		const stanzaMeta = meta?.revealKeyId === revealKeyId ? meta : undefined
		// a key in the stanza means you scheduled it from your phone: it is shown once it is posted
		if (!stanzaMeta?.revealKey) {
			const orphanKey = await scheduledMessageCache.get<string>(orphanRevealKeyCacheKey(revealKeyId))
			if (orphanKey) {
				try {
					msg.message = decryptConditionalRevealMessage(scheduled, Buffer.from(orphanKey, 'base64'), outerMessageSecret)
					await scheduledMessageCache.del(orphanRevealKeyCacheKey(revealKeyId))
					logger.debug({ key: msg.key }, 'revealed scheduled message with a key that arrived first')
					return
				} catch (error) {
					logger.warn(
						{ error: describeError(error), msgId: msg.key.id },
						'failed to decrypt scheduled message with an early reveal key'
					)
				}
			}
		}

		const pending: PendingScheduledMessage = {
			key: { ...msg.key },
			pushName: msg.pushName,
			verifiedBizName: msg.verifiedBizName,
			encIv: Buffer.from(scheduled.encIv!).toString('base64'),
			encPayload: Buffer.from(scheduled.encPayload!).toString('base64'),
			...(outerMessageSecret?.length ? { outerMessageSecret: Buffer.from(outerMessageSecret).toString('base64') } : {}),
			...(stanzaMeta?.revealKey ? { revealKey: Buffer.from(stanzaMeta.revealKey).toString('base64') } : {}),
			scheduledTimestamp: stanzaMeta?.scheduledTimestamp || 0
		}
		await scheduledMessageCache.set(pendingScheduledMessageCacheKey(revealKeyId), pending)
	}

	/** Decrypts a held scheduled message and emits it with its original key */
	const revealScheduledMessage = async (
		revealKeyId: string,
		pending: PendingScheduledMessage,
		revealKey: Uint8Array,
		timestamp: number
	) => {
		let message: proto.IMessage
		try {
			message = decryptConditionalRevealMessage(
				{ encIv: Buffer.from(pending.encIv, 'base64'), encPayload: Buffer.from(pending.encPayload, 'base64') },
				revealKey,
				pending.outerMessageSecret ? Buffer.from(pending.outerMessageSecret, 'base64') : undefined
			)
		} catch (error) {
			// WA Web drops a record it can't decrypt
			logger.warn({ error: describeError(error), msgId: pending.key.id }, 'failed to decrypt scheduled message')
			await scheduledMessageCache.del(pendingScheduledMessageCacheKey(revealKeyId))
			return
		}

		const revealed: WAMessage = {
			key: pending.key,
			message,
			messageTimestamp: timestamp || unixTimestampSeconds(),
			...(pending.pushName ? { pushName: pending.pushName } : {}),
			...(pending.verifiedBizName ? { verifiedBizName: pending.verifiedBizName } : {})
		}
		// the placeholder already went through processMessage (unread count, chat, contact), so the
		// revealed copy replaces its content and moves the chat to the scheduled time
		await messageMutex.mutex(getChatKey(pending.key.remoteJid), async () => {
			// an unschedule handled after this reveal claimed the message (in the same chat mutex)
			const cancelledKey = cancelledScheduledMessageCacheKey(revealKeyId)
			if (await scheduledMessageCache.get(cancelledKey)) {
				await scheduledMessageCache.del(cancelledKey)
				logger.debug({ key: pending.key }, 'scheduled message was unscheduled before its reveal')
				return
			}

			cleanMessage(revealed, authState.creds.me!.id, authState.creds.me!.lid || '')
			messageSecretStore.rememberMessages([revealed])
			ev.emit('messages.upsert', { messages: [revealed], type: 'notify' })
			ev.emit('chats.update', [
				{
					id: jidNormalizedUser(getChatId(revealed.key)),
					conversationTimestamp: toNumber(revealed.messageTimestamp),
					messages: [{ message: revealed }]
				}
			])
		})
		await scheduledMessageCache.del(pendingScheduledMessageCacheKey(revealKeyId))
	}

	/** WAWebScheduledMsgRevealNotificationHandler: the key arrives for someone else's scheduled message */
	const handleScheduledMessageReveal = async (data: MexGqlData) => {
		const payload = data.xwa2_notify_scheduled_message_reveal as
			| { chat_jid?: unknown; rk?: unknown; rkid?: unknown; st?: unknown }
			| undefined
		const revealKeyId = typeof payload?.rkid === 'string' ? payload.rkid : undefined
		const revealKey = typeof payload?.rk === 'string' ? decodeScheduledMessageRevealKey(payload.rk) : undefined
		if (!revealKeyId || !revealKey) {
			logger.warn('scheduled message reveal notification missing rkid or a valid rk')
			return
		}

		const notificationChat = typeof payload?.chat_jid === 'string' ? payload.chat_jid : undefined
		// claim the pending message under the lock, so a message being stored right now either sees the
		// orphan key or is found here. The chat mutex is taken after the lock is released.
		const pending = await scheduledMessageLocks.mutex(revealKeyId, async () => {
			const pending = await scheduledMessageCache.get<PendingScheduledMessage>(
				pendingScheduledMessageCacheKey(revealKeyId)
			)
			if (!pending) {
				// the key can come before the message
				await scheduledMessageCache.set(orphanRevealKeyCacheKey(revealKeyId), Buffer.from(revealKey).toString('base64'))
				return
			}

			// your own scheduled messages are shown by the post notification
			if (pending.revealKey) return
			if (pending.key.fromMe || isIgnoredScheduledMessage(pending)) {
				await scheduledMessageCache.del(pendingScheduledMessageCacheKey(revealKeyId))
				return
			}

			if (!(await isSameScheduledMessageChat(notificationChat, pending.key.remoteJid ?? undefined))) {
				logger.warn({ msgId: pending.key.id }, 'scheduled message reveal is for another chat, ignoring')
				return
			}

			await scheduledMessageCache.del(pendingScheduledMessageCacheKey(revealKeyId))
			return pending
		})
		if (!pending) return

		await revealScheduledMessage(
			revealKeyId,
			pending,
			revealKey,
			toNumber(Number(payload?.st) || 0) || pending.scheduledTimestamp
		)
	}

	/** WAWebScheduledMsgPostNotificationHandler: a message you scheduled from your phone was posted, or failed */
	const handleScheduledMessagePost = async (data: MexGqlData) => {
		const payload = data.xwa2_notify_scheduled_message_post as { rkid?: unknown; status?: unknown } | undefined
		const revealKeyId = typeof payload?.rkid === 'string' ? payload.rkid : undefined
		const status = typeof payload?.status === 'string' ? payload.status : undefined
		if (!revealKeyId || !status) {
			logger.warn('scheduled message post notification missing rkid or status')
			return
		}

		// under the lock, so a message being stored right now is found, and a posted message is claimed
		// before an unschedule can look for it
		const pending = await scheduledMessageLocks.mutex(revealKeyId, async () => {
			const pending = await scheduledMessageCache.get<PendingScheduledMessage>(
				pendingScheduledMessageCacheKey(revealKeyId)
			)
			if (pending && status === 'SUCCESS' && pending.revealKey && !isIgnoredScheduledMessage(pending)) {
				await scheduledMessageCache.del(pendingScheduledMessageCacheKey(revealKeyId))
				if (pending.key.remoteJid && pending.key.id) {
					await scheduledMessageCache.del(sentScheduledMessageCacheKey(pending.key.remoteJid, pending.key.id))
				}
			}

			return pending
		})
		if (!pending) {
			logger.debug({ revealKeyId }, 'no scheduled message for post notification')
			return
		}

		if (isIgnoredScheduledMessage(pending)) {
			await scheduledMessageCache.del(pendingScheduledMessageCacheKey(revealKeyId))
			return
		}

		if (status !== 'SUCCESS') {
			logger.warn({ msgId: pending.key.id, status }, 'scheduled message failed to post')
			ev.emit('messages.update', [{ key: pending.key, update: { status: WAMessageStatus.ERROR } }])
			return
		}

		// WA Web keeps a record without a key
		if (!pending.revealKey) return
		await revealScheduledMessage(
			revealKeyId,
			pending,
			Buffer.from(pending.revealKey, 'base64'),
			pending.scheduledTimestamp
		)
	}

	/** the reveal and post notifications come from the server, so the chat is checked here */
	const isIgnoredScheduledMessage = (pending: PendingScheduledMessage) =>
		!!pending.key.remoteJid && shouldIgnoreJid(pending.key.remoteJid) === true

	/** WA Web compares users by LID, since one side can be a phone number */
	const isSameScheduledMessageChat = async (notificationChat: string | undefined, pendingChat: string | undefined) => {
		if (!pendingChat) return true
		if (!notificationChat) return false
		const a = jidNormalizedUser(notificationChat)
		const b = jidNormalizedUser(pendingChat)
		if (a === b) return true
		const isUser = (jid: string) => isPnUser(jid) || isLidUser(jid)
		if (!isUser(a) || !isUser(b)) return false
		const toLid = async (jid: string) => (isLidUser(jid) ? jid : await signalRepository.lidMapping.getLIDForPN(jid))
		const [lidA, lidB] = await Promise.all([toLid(a), toLid(b)])
		return !!lidA && !!lidB && jidNormalizedUser(lidA) === jidNormalizedUser(lidB)
	}

	/** everyone a sharable event notification can name */
	type EventPeople = {
		eventId: string
		creatorLid?: string
		inviteeLid?: string
		removedLid?: string
		actorLid?: string
	}

	const handleSharableEventNotification = (opName: string, data: MexGqlData) => {
		const notification = parseSharableEventNotification(opName, data)
		if (!notification) {
			logger.warn({ opName }, 'sharable event notification missing or invalid payload')
			return
		}

		const { creatorLid, inviteeLid, removedLid, actorLid }: EventPeople = notification
		const ignored = [creatorLid, inviteeLid, removedLid, actorLid].find(
			lid => lid && !areJidsSameUser(lid, authState.creds.me?.lid) && shouldIgnoreJid(lid)
		)
		if (ignored) {
			logger.debug({ opName, ignored }, 'ignored sharable event notification')
			return
		}

		ev.emit('event.notification', notification)
	}

	const handleReachoutTimelockNotification = (data: MexGqlData) => {
		const payload = data.xwa2_notify_account_reachout_timelock as ReachoutTimelockNotificationPayload | undefined

		if (!payload) {
			logger.warn('reachout timelock notification missing payload')
			return
		}

		if (!payload.is_active) {
			logger.info('reachout timelock restriction lifted')
			ev.emit('connection.update', {
				reachoutTimeLock: {
					isActive: false,
					enforcementType: ReachoutTimelockEnforcementType.DEFAULT
				}
			})
			return
		}

		// WA Web defaults to now+60s when the server omits the expiry
		const timeEnforcementEnds = payload.time_enforcement_ends
			? new Date(parseInt(payload.time_enforcement_ends, 10) * 1000)
			: new Date(Date.now() + 60_000)

		const enforcementType = isValidEnforcementType(payload.enforcement_type)
			? payload.enforcement_type
			: ReachoutTimelockEnforcementType.DEFAULT

		logger.info({ enforcementType, timeEnforcementEnds }, 'reachout timelock restriction set')

		ev.emit('connection.update', {
			reachoutTimeLock: {
				isActive: true,
				timeEnforcementEnds,
				enforcementType
			}
		})
	}

	const handleGroupPropertyNotification = (opName: string, data: MexGqlData) => {
		const payload = data.xwa2_notify_group_on_prop_change as GroupPropertyChangeNotificationPayload | undefined
		const id = typeof payload?.id === 'string' ? jidNormalizedUser(payload.id) : ''
		const props = payload?.properties
		if (!isJidGroup(id) || shouldIgnoreJid(id) || !props || typeof props !== 'object') return

		const update: Partial<GroupMetadata> = { id }
		switch (opName) {
			case 'NotificationGroupPropertyUpdate':
				if (typeof props.allow_non_admin_sub_group_creation !== 'boolean') return
				update.allowNonAdminSubGroupCreation = props.allow_non_admin_sub_group_creation
				break
			case 'NotificationGroupHiddenPropertyUpdate':
				if (typeof props.hidden_group !== 'boolean') return
				update.hiddenGroup = props.hidden_group
				break
			case 'NotificationGroupSafetyCheckPropertyUpdate':
				if (typeof props.group_safety_check !== 'boolean') return
				update.groupSafetyCheck = props.group_safety_check
				break
			case 'NotificationGroupMemberLinkPropertyUpdate':
				if (props.member_link_mode !== 'ALL_MEMBER_LINK' && props.member_link_mode !== 'ADMIN_LINK') return
				update.memberLinkMode = props.member_link_mode === 'ALL_MEMBER_LINK' ? 'all_member_link' : 'admin_link'
				break
			case 'NotificationGroupMemberShareGroupHistoryModePropertyUpdate': {
				const mode = props.member_share_group_history_mode
				if (typeof mode !== 'string' || !mode) return
				update.memberShareGroupHistoryMode = mode === 'ALL_MEMBER_SHARE' ? 'all_member_share' : 'admin_share'
				break
			}

			default:
				return
		}

		const timestamp = Number(payload.update_time)
		if (Number.isFinite(timestamp) && timestamp > 0) update.propertyUpdateTime = Math.floor(timestamp / 1000)
		const author = payload.updated_by
		if (typeof author?.id === 'string' && author.id) update.author = author.id
		if (typeof author?.pn === 'string' && author.pn) update.authorPn = author.pn
		ev.emit('groups.update', [update])
	}

	const handleMessageCappingNotification = (data: MexGqlData) => {
		const payload = data.xwa2_notify_new_chat_messages_capping_info_update as NewChatMessageCapInfo | undefined

		if (!payload) {
			logger.warn('message capping notification missing payload')
			return
		}

		logger.info({ payload }, 'received message capping update')
		ev.emit('message-capping.update', payload)
	}

	const handleLegacyMexNewsletterNotification = async (node: BinaryNode) => {
		const mexNode = getBinaryNodeChild(node, 'mex')
		const updateNode = mexNode?.content ? null : getBinaryNodeChild(node, 'update') || getAllBinaryNodeChildren(node)[0]
		const payloadNode = mexNode?.content ? mexNode : updateNode
		if (!payloadNode?.content) {
			logger.warn({ msgId: node.attrs.id, tag: node.tag, type: node.attrs.type }, 'invalid mex newsletter notification')
			return
		}

		let data: any
		try {
			const payloadContent = payloadNode.content
			if (Array.isArray(payloadContent)) {
				logger.warn(
					{ msgId: node.attrs.id, tag: payloadNode.tag },
					'invalid mex newsletter notification payload format'
				)
				return
			}

			const contentBuf =
				typeof payloadContent === 'string' ? Buffer.from(payloadContent, 'binary') : Buffer.from(payloadContent)
			data = JSON.parse(contentBuf.toString())
		} catch (error) {
			// a JSON error quotes the text it could not read
			const reason = describeError(error).message.replace(/".*"/s, '"…"')
			logger.error(
				{ err: reason, msgId: node.attrs.id, tag: payloadNode.tag, size: payloadNode.content.length },
				'failed to parse mex newsletter notification'
			)
			return
		}

		const operation = data?.operation ?? payloadNode?.attrs?.op_name
		let updates = data?.updates
		if (!updates) {
			const linkedProfiles = data?.data?.xwa2_notify_linked_profiles
			if (linkedProfiles) {
				updates = [linkedProfiles]
			}
		}

		if (!updates || !operation) {
			logger.warn({ msgId: node.attrs.id, operation }, 'invalid mex newsletter notification content')
			return
		}

		logger.info({ operation, count: updates.length }, 'got mex newsletter notification')

		switch (operation) {
			case 'NotificationNewsletterUpdate':
				for (const update of updates) {
					if (update.jid && update.settings && Object.keys(update.settings).length > 0) {
						ev.emit('newsletter-settings.update', {
							id: update.jid,
							update: update.settings
						})
					}
				}

				break

			case 'NotificationNewsletterAdminPromote':
				for (const update of updates) {
					if (update.jid && update.user) {
						ev.emit('newsletter-participants.update', {
							id: update.jid,
							author: node.attrs.from!,
							user: update.user,
							new_role: 'ADMIN',
							action: 'promote'
						})
					}
				}

				break

			case 'NotificationLinkedProfilesUpdates':
				for (const update of updates) {
					const lid = update?.jid
					const addedProfiles = Array.isArray(update?.added_profiles) ? update.added_profiles : []
					const mappings = []
					for (const profile of addedProfiles) {
						const pn = typeof profile === 'string' ? profile : (profile?.pn ?? profile?.jid ?? null)
						if (lid && pn) {
							const mapping = { lid, pn }
							ev.emit('lid-mapping.update', mapping)
							mappings.push(mapping)
						}
					}

					// already emitted above, which also covers custom repositories that don't report what they save
					await signalRepository.lidMapping.storeLIDPNMappings(mappings, { emit: false })
				}

				break

			default:
				logger.info({ operation }, 'unhandled mex newsletter notification')
				break
		}
	}

	// Handles newsletter notifications
	const handleNewsletterNotification = async (node: BinaryNode) => {
		const from = node.attrs.from!
		const children = getAllBinaryNodeChildren(node)
		const author = node.attrs.participant!

		for (const child of children) {
			logger.debug({ from, child }, 'got newsletter notification')

			switch (child.tag) {
				case 'reaction': {
					const reactionUpdate = {
						id: from,
						server_id: child.attrs.message_id!,
						reaction: {
							code: getBinaryNodeChildString(child, 'reaction'),
							count: 1
						}
					}
					ev.emit('newsletter.reaction', reactionUpdate)
					break
				}

				case 'view': {
					const viewUpdate = {
						id: from,
						server_id: child.attrs.message_id!,
						count: parseInt(child.content?.toString() || '0', 10)
					}
					ev.emit('newsletter.view', viewUpdate)
					break
				}

				case 'participant': {
					const participantUpdate = {
						id: from,
						author,
						user: child.attrs.jid!,
						action: child.attrs.action!,
						new_role: child.attrs.role!
					}
					ev.emit('newsletter-participants.update', participantUpdate)
					break
				}

				case 'update': {
					const settingsNode = getBinaryNodeChild(child, 'settings')
					if (settingsNode) {
						const update: Record<string, any> = {}
						const nameNode = getBinaryNodeChild(settingsNode, 'name')
						if (nameNode?.content) update.name = nameNode.content.toString()

						const descriptionNode = getBinaryNodeChild(settingsNode, 'description')
						if (descriptionNode?.content) update.description = descriptionNode.content.toString()

						ev.emit('newsletter-settings.update', {
							id: from,
							update
						})
					}

					break
				}

				case 'message': {
					const plaintextNode = getBinaryNodeChild(child, 'plaintext')
					if (plaintextNode?.content) {
						try {
							const contentBuf =
								typeof plaintextNode.content === 'string'
									? Buffer.from(plaintextNode.content, 'binary')
									: Buffer.from(plaintextNode.content as Uint8Array)
							const messageProto = proto.Message.decode(contentBuf).toJSON()
							const fullMessage = proto.WebMessageInfo.fromObject({
								key: {
									remoteJid: from,
									id: child.attrs.message_id || child.attrs.server_id,
									fromMe: false // TODO: is this really true though
								},
								message: messageProto,
								messageTimestamp: +child.attrs.t!
							}).toJSON() as WAMessage
							await upsertInboundMessage(fullMessage, 'append')
							logger.debug('Processed plaintext newsletter message')
						} catch (error) {
							logger.error({ error }, 'Failed to decode plaintext newsletter message')
						}
					}

					break
				}

				default:
					logger.warn({ msgId: node.attrs.id, tag: child.tag }, 'Unknown newsletter notification child')
					break
			}
		}
	}

	const sendMessageAck = async (node: BinaryNode, errorCode?: number) => {
		// an unpaired companion has no creds.me yet but still acks notifications (companion_reg_refresh);
		// only message acks carry our id
		const stanza = buildAckStanza(node, errorCode, authState.creds.me?.id)
		logger.debug(
			{
				tag: node.tag,
				id: node.attrs.id,
				type: node.attrs.type,
				...(errorCode !== undefined ? { error: errorCode } : {})
			},
			'sent ack'
		)
		await sendNode(stanza)
	}

	const rejectCall = async (callId: string, callFrom: string) => {
		const stanza: BinaryNode = {
			tag: 'call',
			attrs: {
				from: authState.creds.me!.id,
				to: callFrom
			},
			content: [
				{
					tag: 'reject',
					attrs: {
						'call-id': callId,
						'call-creator': callFrom,
						count: '0'
					},
					content: undefined
				}
			]
		}
		await query(stanza)
	}

	/** Tells slow work that its connection is gone, even if the socket has connected again since */
	let endedConnections = 0
	/** connections that ended with a logout: the server never sends their messages again */
	const loggedOutConnections = new Set<number>()
	registerConnectionEndHandler(error => {
		const { statusCode } = (error as Boom | undefined)?.output ?? {}
		if (statusCode === DisconnectReason.loggedOut) loggedOutConnections.add(endedConnections)
		endedConnections += 1
	})
	/** for a message in the offline queue: its place in the chat, and the connection that delivered it, for its retry receipt */
	const offlineSlots = new WeakMap<BinaryNode, ChatOrderSlot>()

	/**
	 * Resolves to false when the retry limit was reached and no receipt was sent.
	 * Rejects with 428 when `connection` ended before the receipt was sent.
	 */
	const sendRetryReceipt = async (
		node: BinaryNode,
		connection: number,
		forceIncludeKeys: boolean,
		statusSessionMode: ReturnType<NonNullable<SocketConfig['getStatusSessionMode']>> | undefined,
		decodedStatusKind?: WAMessage['statusKind'],
		retryReason?: RetryReason
	): Promise<boolean> => {
		const { fullMessage, author: sessionJid } = decodeMessageNode(
			node,
			authState.creds.me!.id,
			authState.creds.me!.lid || ''
		)
		fullMessage.statusKind = decodedStatusKind ?? fullMessage.statusKind
		const { key: msgKey } = fullMessage
		const msgId = msgKey.id!

		// `String(undefined)` would yield the literal `'undefined'`, collapsing every
		// participant-less stanza into one cache + lock bucket and breaking the
		// per-(msgId, participant) isolation the retry counter relies on. Fall back to
		// remoteJid, then to the stanza-level `from` attribute, which are always present.
		const retryParticipant = msgKey?.participant ?? msgKey?.remoteJid ?? node.attrs.from!
		const key = `${msgId}:${retryParticipant}`

		const assertConnected = () => {
			if (!ws.isOpen || connection !== endedConnections) {
				throw new Boom('Connection Closed', { statusCode: DisconnectReason.connectionClosed })
			}
		}

		// The phone may still have the message when the sender has no retries left, so this
		// also runs for a first copy that arrives with the retry limit already reached.
		const getResendId = () => getPlaceholderCacheKey(placeholderResendCache, msgKey)
		const requestFromPhoneOnFirstAttempt = async (isFirstAttempt: boolean) => {
			if (
				autoPlaceholderResendEnabled &&
				(isFirstAttempt || skippedPlaceholderResends.has(getResendId())) &&
				!requestedPlaceholderResends.has(getResendId()) &&
				!isExcludedPlaceholderNode(node) &&
				!isPlaceholderTooOld(fullMessage.messageTimestamp)
			) {
				skippedPlaceholderResends.delete(getResendId())
				// Use new retry manager for phone requests if available
				if (messageRetryManager) {
					// Schedule phone request with delay (like whatsmeow)
					messageRetryManager.schedulePhoneRequest(key, async () => {
						// an unavailable copy of the message may have asked for it in the meantime
						if (requestedPlaceholderResends.has(getResendId())) {
							return
						}

						try {
							const requestId = await requestPlaceholderResend(msgKey, fullMessage)
							logger.debug(
								`sendRetryRequest: requested placeholder resend (${requestId}) for message ${msgId} (scheduled)`
							)
						} catch (error) {
							logger[isConnectionClosed(error) ? 'debug' : 'warn'](
								{ error: describeError(error), msgId },
								'failed to send scheduled phone request'
							)
						}
					})
				} else {
					// Fallback to immediate request. The retry receipt, or the ack at the limit, goes out even if it fails
					try {
						const requestId = await requestPlaceholderResend(msgKey, fullMessage)
						logger.debug(`sendRetryRequest: requested placeholder resend for message ${requestId}`)
					} catch (error) {
						logger[isConnectionClosed(error) ? 'debug' : 'warn'](
							{ error: describeError(error), msgId },
							'failed to request the message from the phone'
						)
					}
				}
			}
		}

		// An exhausted counter is kept until it expires. Clearing it would let the next
		// delivery of the same message start a new round of retries. Also continue from
		// the incoming `<enc count>` (WAWebHandleMsgSendReceipt) if our cache was empty.
		const incomingEncRetryCount = getIncomingEncRetryCount(node)
		let retryCount: number
		// a count from the message says nothing about whether this socket asked the phone for it
		let isFirstLocalAttempt: boolean
		if (messageRetryManager) {
			const attempt = await retryLocks.withLock(retryLockRef(msgId, retryParticipant), async () => {
				// the durable count outlives the in-memory one, e.g. across a reconnect
				const stored = await readRetryCount(key, msgId)
				const isFirst = !stored && !messageRetryManager.getRetryCount(key)
				messageRetryManager.restoreRetryCount(key, Math.max(stored, incomingEncRetryCount))
				const result = { ...messageRetryManager.tryIncrement(key), isFirst }
				if (result.proceed) {
					await saveRetryCount(key, result.count, msgId)
				}

				return result
			})
			if (!attempt.proceed) {
				logger.debug({ msgId, count: attempt.count }, 'reached retry limit with new retry manager')
				// by the key and not the ID alone, which a message we sent can have too
				messageRetryManager.markRetryFailed(key)
				await requestFromPhoneOnFirstAttempt(attempt.isFirst)
				return false
			}

			retryCount = attempt.count
			isFirstLocalAttempt = attempt.isFirst
		} else {
			// Fallback to old system — atomic increment via the shared lock so
			// `sendRetryRequest` and `updateSendMessageAgainCount` (which both
			// touch `msgRetryCache`) cannot lose increments to each other.
			const { next, isFirst } = await incrementRetryAndGet(msgId, retryParticipant, incomingEncRetryCount)
			if (next > maxMsgRetryCount) {
				logger.debug({ retryCount: next, msgId }, 'reached retry limit')
				await requestFromPhoneOnFirstAttempt(isFirst)
				return false
			}

			retryCount = next
			isFirstLocalAttempt = isFirst
		}

		const { account, signedPreKey, signedIdentityKey: identityKey } = authState.creds
		const fromJid = node.attrs.from!
		const sessionScope = getStatusSessionScope(node, statusSessionMode)

		// Check if we should recreate the session
		let shouldRecreateSession = false
		let recreateReason = ''

		if (enableAutoSessionRecreation && messageRetryManager && retryCount > 1) {
			try {
				// Check if we have a session with this JID
				const hasSession = await signalRepository.validateSession(sessionJid, sessionScope)
				const canonicalSessionJid =
					isPnUser(sessionJid) || isHostedPnUser(sessionJid)
						? (await signalRepository.lidMapping.getLIDForPN(sessionJid, { useUSync: false })) || sessionJid
						: sessionJid
				const retrySessionKey = `${signalRepository.jidToSignalProtocolAddress(canonicalSessionJid)}${sessionScope === 'status' ? '_status' : ''}`

				assertConnected()
				const result = messageRetryManager.shouldRecreateSession(retrySessionKey, hasSession.exists)
				shouldRecreateSession = result.recreate
				recreateReason = result.reason

				if (shouldRecreateSession) {
					logger.debug({ msgId, retryCount, reason: recreateReason }, 'recreating session for retry')
					// Delete existing session to force recreation
					await signalRepository.deleteSession([sessionJid], sessionScope ?? 'default')
					forceIncludeKeys = true
				}
			} catch (error) {
				logger.warn(
					{ error: describeError(error), msgId, server: jidDecode(fromJid)?.server },
					'failed to check session recreation'
				)
			}
		}

		await requestFromPhoneOnFirstAttempt(isFirstLocalAttempt)

		const deviceIdentity = encodeSignedDeviceIdentity(account!, true)
		const receipt: BinaryNode = {
			tag: 'receipt',
			attrs: {
				id: msgId,
				type: 'retry',
				to: node.attrs.from!,
				...(fullMessage.statusKind ? { class: 'status' } : {})
			},
			content: [
				{
					tag: 'retry',
					attrs: {
						count: retryCount.toString(),
						id: node.attrs.id!,
						t: node.attrs.t!,
						v: '1',
						// left out when unknown, like WA Web
						...(retryReason !== undefined ? { error: retryReason.toString() } : {})
					}
				},
				{
					tag: 'registration',
					attrs: {},
					content: encodeBigEndian(authState.creds.registrationId)
				}
			]
		}

		if (node.attrs.recipient) {
			receipt.attrs.recipient = node.attrs.recipient
		}

		if (node.attrs.participant) {
			receipt.attrs.participant = node.attrs.participant
		}

		assertConnected()
		if (retryCount > 1 || forceIncludeKeys || shouldRecreateSession) {
			const content = receipt.content! as BinaryNode[]
			const runOutside = captureContext()
			try {
				// saved before the receipt is sent: without the key, the resent message can't be decrypted
				const allocate = async () => {
					// a socket that replaced this one may use the same key ID by now
					assertConnected()
					// always a new key: the unconfirmed ones may be in an upload, and a one-time key must have one reader
					const { creds, keys } = authState
					const { update, preKeys } = await getNextPreKeys(
						{ creds: { ...creds, firstUnuploadedPreKeyId: creds.nextPreKeyId }, keys },
						1
					)
					assertConnected()

					const [keyId] = Object.keys(preKeys)
					const key = preKeys[+keyId!]

					content.push({
						tag: 'keys',
						attrs: {},
						content: [
							{ tag: 'type', attrs: {}, content: Buffer.from(KEY_BUNDLE_TYPE) },
							{ tag: 'identity', attrs: {}, content: identityKey.public },
							xmppPreKey(key!, +keyId!),
							xmppSignedPreKey(signedPreKey),
							{ tag: 'device-identity', attrs: {}, content: deviceIdentity }
						]
					})

					runOutside(() => ev.emit('creds.update', update))
				}

				await authState.keys.transaction(
					preKeyAllocation({ assertNeeded: assertConnected }, allocate),
					authState.creds.me?.id || 'sendRetryRequest'
				)
			} catch (err) {
				// the sender can still resend the message, as it does for a first retry receipt, which has no keys
				if (content.at(-1)?.tag === 'keys') content.pop()
				logger.error(
					{ err: describeError(err), msgId },
					'failed to prepare the pre-key, sending the retry receipt without keys'
				)
			}

			assertConnected()
		}

		await sendNode(receipt)
		logger.info({ msgId: node.attrs.id, type: node.attrs.type, retryCount }, 'sent retry receipt')
		return true
	}

	const sendRetryRequest = async (
		node: BinaryNode,
		forceIncludeKeys = false,
		statusSessionMode = config.getStatusSessionMode?.(),
		decodedStatusKind?: WAMessage['statusKind']
	) => {
		await sendRetryReceipt(node, endedConnections, forceIncludeKeys, statusSessionMode, decodedStatusKind)
	}

	// Mirrors WAWeb/Handle/PreKeyLow.js: skip a re-issued notification with the same stanza id.
	const inFlightPreKeyLow = new Set<string>()

	/**
	 * Fire-and-forget tctoken re-issuance after a peer's device identity changed.
	 * Mirrors WAWebSendTcTokenWhenDeviceIdentityChange — runs in parallel with
	 * the session refresh (not after it).
	 */
	const reissueTcTokenAfterIdentityChange = (from: string): void => {
		void (async () => {
			const normalizedJid = jidNormalizedUser(from)
			const tcJid = await resolveTcTokenJid(normalizedJid, getLIDForPN)
			const tcTokenData = await authState.keys.get('tctoken', [tcJid])
			const senderTs = tcTokenData?.[tcJid]?.senderTimestamp

			if (senderTs === null || senderTs === undefined || isTcTokenExpired(senderTs, serverProps.tcTokenSentLifetime)) {
				return
			}

			logger.debug({ jid: normalizedJid, senderTimestamp: senderTs }, 'identity changed, re-issuing tctoken')
			const getPNForLID = signalRepository.lidMapping.getPNForLID.bind(signalRepository.lidMapping)
			const issueJid = await resolveIssuanceJid(
				normalizedJid,
				serverProps.lidTrustedTokenIssueToLid,
				getLIDForPN,
				getPNForLID
			)
			const result = await issuePrivacyTokens([issueJid], senderTs)
			await storeIncomingTcTokens(result, tcJid)
		})().catch(err => {
			logger.debug({ jid: from, err: err?.message }, 'failed to re-issue tctoken after identity change')
		})
	}

	const handleEncryptNotification = async (node: BinaryNode) => {
		const from = node.attrs.from
		if (from === S_WHATSAPP_NET) {
			const stanzaId = node.attrs.id
			if (stanzaId && inFlightPreKeyLow.has(stanzaId)) {
				return
			}

			const countChild = getBinaryNodeChild(node, 'count')
			// WA Web (WAWebHandlePreKeyLow) only refills one-time pre-keys when <count> is present
			if (!countChild) {
				logger.debug({ node }, 'encrypt notification without <count>, nothing to upload')
				return
			}

			const count = +countChild.attrs.value!
			// WA Web (WAWebHandlePreKeyLow) uploads on any <count> without reading the value:
			// the server decides when the pool is low. The batch matches WAWebUploadPreKeysJob.
			const wait = getPreKeyUploadWait(authState.creds)
			if (wait) {
				// an upload is running, or the keys are checked when its pause ends
				logger.debug({ count, wait }, 'recv pre-key count, but the last upload got no confirmation yet')
				return
			}

			logger.debug({ count }, 'recv pre-key count, uploading pre-keys')
			if (stanzaId) inFlightPreKeyLow.add(stanzaId)
			// a full batch takes a while to generate and upload; run it outside the notification
			// lock so other notifications, and the ack of this one, do not wait for it
			runDetached(
				async () => {
					try {
						await uploadPreKeys(INITIAL_PREKEY_COUNT)
					} finally {
						if (stanzaId) inFlightPreKeyLow.delete(stanzaId)
					}
				},
				logger,
				{ op: 'preKeyLow.uploadPreKeys', stanzaId }
			)
		} else {
			const result = await handleIdentityChange(node, {
				meId: authState.creds.me?.id,
				meLid: authState.creds.me?.lid,
				validateSession: authState.keys.lidLayout
					? async jid => {
							// nothing may read or move the session once the socket has ended. The server sends the notification again
							assertWsOpen(ws)
							return lookUpSession(signalRepository, 'validateSession', jid, () => assertWsOpen(ws))
						}
					: signalRepository.validateSession,
				assertSessions,
				debounceCache: identityAssertDebounce,
				inFlightRefreshes: inFlightIdentityRefreshes,
				logger,
				onBeforeSessionRefresh: reissueTcTokenAfterIdentityChange,
				onIdentityChange: async (jid, { lid, offline }) => {
					// WAWebIdentityChangeApi.clearDeviceRecordForIdentityChange: a new identity removes the user's companions
					const jids = lid ? [jid, lid] : [jid]
					try {
						if (offline) {
							// WAWebHandleIdentityChange: deleteRemoteInfo. The next send fetches the new identity's session
							await signalRepository.deleteSession(jids)
						} else {
							const users = await groupSenderKeys.resolveUsers(jids)
							await dropDeviceLists([...users].map(user => deviceCacheKey(jidDecode(user)!)))
						}
					} finally {
						await groupSenderKeys.rotateForUser(jids, offline ? 0 : undefined)
					}
				}
			})

			if (result.action === 'session_refreshed') {
				// a message sent before the refresh gave the new key to the old session, so those groups need another one
				await groupSenderKeys.rotateForUser(node.attrs.lid ? [from!, node.attrs.lid] : [from!])
			}

			if (result.action === 'no_identity_node') {
				logger.info(
					{ msgId: node.attrs.id, child: getAllBinaryNodeChildren(node)[0]?.tag },
					'unknown encrypt notification'
				)
			}
		}
	}

	const sameAddress = (a?: string, b?: string) => !!a && !!b && isLidJid(a) === isLidJid(b) && areJidsSameUser(a, b)

	const handleGroupNotification = async (
		fullNode: BinaryNode,
		child: BinaryNode,
		append: (msg: Partial<WAMessage>) => Promise<void>
	) => {
		const msg: Partial<WAMessage> = {}
		const actingParticipantLid = fullNode.attrs.participant
		const actingParticipantPn = fullNode.attrs.participant_pn
		const actingParticipantUsername = fullNode.attrs.participant_username
		const id = jidNormalizedUser(fullNode.attrs.from)
		const timestamp = Number(fullNode.attrs.t)
		const update = (change: Partial<GroupMetadata>) =>
			ev.emit('groups.update', [
				{
					id,
					author: actingParticipantLid,
					authorPn: actingParticipantPn,
					authorUsername: actingParticipantUsername,
					...change
				}
			])
		const isActor = (jid?: string) =>
			!!jid &&
			(sameAddress(jid, actingParticipantLid) ||
				sameAddress(jid, actingParticipantPn) ||
				sameAddress(jid, fullNode.attrs.participant_lid))

		switch (child?.tag) {
			case 'delete':
				ev.emit('groups.delete', { id, timestamp, author: actingParticipantLid, reason: child.attrs.reason })
				break
			case 'reports':
				ev.emit('group.admin-report', { id, timestamp })
				break
			case 'revoke':
				for (const { attrs } of getBinaryNodeChildren(child, 'participant')) {
					if (attrs.jid && attrs.expiration)
						ev.emit('group.invite-revoked', {
							id,
							participant: attrs.jid,
							expiration: Number(attrs.expiration),
							author: actingParticipantLid
						})
				}

				break
			case 'link':
			case 'unlink': {
				const direction = child.tag === 'link' ? child.attrs.link_type : child.attrs.unlink_type
				if (direction !== 'parent_group' && direction !== 'sub_group' && direction !== 'sibling_group') break
				const groups = getBinaryNodeChildren(child, 'group').flatMap(group => {
					const { jid, subject, s_t } = group.attrs
					if (!jid || !isJidGroup(jid)) return []
					return [
						{
							id: jid,
							subject,
							subjectTime: s_t ? Number(s_t) : undefined,
							hiddenGroup:
								direction !== 'parent_group' && child.tag === 'link'
									? !!getBinaryNodeChild(group, 'hidden_group')
									: undefined
						}
					]
				})
				if (direction === 'parent_group' && (groups.length || child.tag === 'unlink')) {
					const parent = child.tag === 'link' ? groups[0] : undefined
					update({ linkedParent: parent?.id, linkedParentSubject: parent?.subject })
				}

				ev.emit('community.groups.update', {
					id,
					action: child.tag,
					direction,
					groups,
					reason: child.attrs.unlink_reason,
					author: actingParticipantLid,
					timestamp
				})
				break
			}

			case 'no_frequently_forwarded':
			case 'frequently_forwarded_ok':
				update({ noFrequentlyForwarded: child.tag === 'no_frequently_forwarded' })
				break
			case 'allow_non_admin_sub_group_creation':
			case 'not_allow_non_admin_sub_group_creation':
				update({ allowNonAdminSubGroupCreation: child.tag === 'allow_non_admin_sub_group_creation' })
				break
			case 'growth_locked':
				if (child.attrs.type && child.attrs.expiration)
					update({ growthLock: { type: child.attrs.type, expiration: Number(child.attrs.expiration) } })
				break
			case 'growth_unlocked':
				update({ growthLock: null })
				break
			case 'auto_add_disabled':
				update({ autoAddDisabled: true })
				break
			case 'group_safety_check':
				update({ groupSafetyCheck: true })
				break
			case 'missing_participant_identification':
				update({ missingParticipantIdentification: true })
				break
			case 'groups_dirty': {
				const jids = getBinaryNodeChildren(child, 'group')
					.map(group => group.attrs.jid)
					.filter((jid): jid is string => !!jid && !!isJidGroup(jid) && !shouldIgnoreJid(jid))
				if (jids.length) ev.emit('groups.dirty', [...new Set(jids)])
				break
			}

			case 'create':
				const metadata = extractGroupMetadata(child)
				learnUsernames(getGroupMetadataUsernames(metadata), timestamp)
				await storeGroupMappings(collectGroupMetadataLidMappings(metadata))

				msg.messageStubType = WAMessageStubType.GROUP_CREATE
				msg.messageStubParameters = [metadata.subject]
				msg.key = { participant: metadata.owner, participantAlt: metadata.ownerPn }

				ev.emit('chats.upsert', [
					{
						id: metadata.id,
						name: metadata.subject,
						conversationTimestamp: metadata.creation
					}
				])
				getFirstSync(ev)?.addChats([{ id: metadata.id }])
				ev.emit('groups.upsert', [
					{
						...metadata,
						author: actingParticipantLid,
						authorPn: actingParticipantPn,
						authorUsername: actingParticipantUsername
					}
				])
				break
			case 'ephemeral':
			case 'not_ephemeral':
				update({
					ephemeralDuration: Number(child.attrs.expiration || 0),
					ephemeralTrigger: child.attrs.trigger ? Number(child.attrs.trigger) : undefined
				})
				msg.message = {
					protocolMessage: {
						type: proto.Message.ProtocolMessage.Type.EPHEMERAL_SETTING,
						ephemeralExpiration: +(child.attrs.expiration || 0)
					}
				}
				break
			case 'modify':
			case 'linked_group_promote':
			case 'linked_group_demote':
			case 'promote':
			case 'demote':
			case 'remove':
			case 'add':
			case 'leave':
				const participants: GroupParticipant[] = getBinaryNodeChildren(child, 'participant')
					.filter(participant => participant.attrs.jid)
					.map(({ attrs }) => {
						return {
							id: attrs.jid!,
							phoneNumber: isLidJid(attrs.jid) && isPnJid(attrs.phone_number) ? attrs.phone_number : undefined,
							lid: isPnJid(attrs.jid) && isLidJid(attrs.lid) ? attrs.lid : undefined,
							username: attrs.participant_username || attrs.username || undefined,
							...(child.tag !== 'modify' ? { admin: (attrs.type || null) as GroupParticipant['admin'] } : {}),
							joinTime: attrs.join_time ? Number(attrs.join_time) : undefined,
							historySentState: attrs.group_history_sent_state,
							reason: child.attrs.reason
						}
					})

				learnUsernames(getParticipantUsernames(getBinaryNodeChildren(child, 'participant')), timestamp)

				if (child.tag === 'linked_group_promote' || child.tag === 'linked_group_demote') {
					if (participants.length)
						ev.emit('community-participants.update', {
							id,
							linkedGroupJid: child.attrs.jid,
							author: actingParticipantLid,
							participants,
							action: child.tag === 'linked_group_promote' ? 'promote' : 'demote'
						})
					break
				}

				const stubType = 'GROUP_PARTICIPANT_' + child.tag.toUpperCase()
				msg.messageStubType =
					child.tag === 'modify'
						? WAMessageStubType.GROUP_PARTICIPANT_CHANGE_NUMBER
						: WAMessageStubType[stubType as keyof typeof WAMessageStubType]
				if (
					participants.length === 1 &&
					// if recv. "remove" message and sender removed themselves
					// mark as left
					(isActor(participants[0]?.id) || isActor(participants[0]?.phoneNumber) || isActor(participants[0]?.lid)) &&
					child.tag === 'remove'
				) {
					msg.messageStubType = WAMessageStubType.GROUP_PARTICIPANT_LEAVE
				}

				msg.messageStubParameters = participants.map(a => JSON.stringify(a))
				break
			case 'subject':
				if (child.attrs.s_o && child.attrs.s_o_username) {
					learnUsernames([{ id: child.attrs.s_o, username: child.attrs.s_o_username }], timestamp)
				}

				if (child.attrs.s_o || child.attrs.s_t)
					update({
						// WhatsApp can leave the owner out (WASmaxGroupsSubjectChangeNotificationRPC). An empty field would
						// erase the one the app has. A new owner does clear the former one's number and username.
						...(child.attrs.s_o
							? {
									subjectOwner: child.attrs.s_o,
									subjectOwnerPn: child.attrs.s_o_pn,
									subjectOwnerUsername: child.attrs.s_o_username
								}
							: {}),
						...(child.attrs.s_t ? { subjectTime: Number(child.attrs.s_t) } : {})
					})
				msg.messageStubType = WAMessageStubType.GROUP_CHANGE_SUBJECT
				msg.messageStubParameters = [child.attrs.subject!]
				break
			case 'description':
				const description = getBinaryNodeChild(child, 'delete') ? undefined : getBinaryNodeChildString(child, 'body')
				if (child.attrs.id)
					update({
						descId: child.attrs.id,
						descTime: timestamp,
						descOwner: actingParticipantLid,
						descOwnerPn: actingParticipantPn,
						descOwnerUsername: actingParticipantUsername
					})
				msg.messageStubType = WAMessageStubType.GROUP_CHANGE_DESCRIPTION
				msg.messageStubParameters = description ? [description] : undefined
				break
			case 'announcement':
			case 'not_announcement':
				msg.messageStubType = WAMessageStubType.GROUP_CHANGE_ANNOUNCE
				msg.messageStubParameters = [child.tag === 'announcement' ? 'on' : 'off']
				break
			case 'locked':
			case 'unlocked':
				update({ restrictThreshold: child.attrs.threshold })
				msg.messageStubType = WAMessageStubType.GROUP_CHANGE_RESTRICT
				msg.messageStubParameters = [child.tag === 'locked' ? 'on' : 'off']
				break
			case 'allow_admin_reports':
			case 'not_allow_admin_reports':
				update({ allowAdminReports: child.tag === 'allow_admin_reports' })
				break
			case 'suspended':
			case 'unsuspended':
				update({ suspended: child.tag === 'suspended' })
				break
			case 'invite':
				msg.messageStubType = WAMessageStubType.GROUP_CHANGE_INVITE_LINK
				msg.messageStubParameters = [child.attrs.code!]
				break
			case 'member_add_mode':
				const addMode = child.content
				if (addMode) {
					msg.messageStubType = WAMessageStubType.GROUP_MEMBER_ADD_MODE
					msg.messageStubParameters = [addMode.toString()]
				}

				break
			case 'membership_approval_mode':
				const approvalMode = getBinaryNodeChild(child, 'group_join')
				if (approvalMode) {
					if (child.attrs.triggered) update({ joinApprovalTrigger: child.attrs.triggered })
					msg.messageStubType = WAMessageStubType.GROUP_MEMBERSHIP_JOIN_APPROVAL_MODE
					msg.messageStubParameters = [approvalMode.attrs.state!]
				}

				break
			case 'membership_approval_request':
				ev.emit('group.membership-request', {
					id: jidNormalizedUser(fullNode.attrs.from),
					method: child.attrs.request_method,
					parentGroupJid: child.attrs.parent_group_jid,
					timestamp: Number(fullNode.attrs.t)
				})
				break
			case 'created_membership_requests':
			case 'revoked_membership_requests': {
				const created = child.tag === 'created_membership_requests'
				const requested = created ? getBinaryNodeChildren(child, 'requested_user') : []
				// Older notifications used participant. Only childless creations mean the actor applied.
				const entries = requested.length ? requested : getBinaryNodeChildren(child, 'participant')
				if (created && !getAllBinaryNodeChildren(child).length && actingParticipantLid) {
					entries.push({
						tag: 'requested_user',
						attrs: { jid: actingParticipantLid, ...(actingParticipantPn ? { phone_number: actingParticipantPn } : {}) }
					})
				}

				learnUsernames(getParticipantUsernames(entries), timestamp)
				for (const { attrs } of entries) {
					if (!attrs.jid) continue
					const actor = isActor(attrs.jid) || isActor(attrs.phone_number) || isActor(attrs.lid)
					const parameters = [
						JSON.stringify({
							lid: attrs.jid,
							pn: attrs.phone_number,
							username: attrs.username,
							parentGroupJid: child.attrs.parent_group_jid,
							suppressSystemMessage:
								child.attrs.suppress_sys_msg === undefined ? undefined : child.attrs.suppress_sys_msg === 'true'
						}),
						created ? 'created' : actor ? 'revoked' : 'rejected'
					]
					if (created && child.attrs.request_method) parameters.push(child.attrs.request_method)
					await append({
						messageStubType: WAMessageStubType.GROUP_MEMBERSHIP_JOIN_APPROVAL_REQUEST_NON_ADMIN_ADD,
						messageStubParameters: parameters
					})
				}

				break
			}
		}

		if (msg.messageStubType || msg.message) await append(msg)
	}

	const storeGroupMappings = (pairs: LIDMapping[]) =>
		learnLIDMappings(pairs).catch(err =>
			logger.warn({ err: describeError(err) }, 'failed to store LID-PN mappings from group notification')
		)

	const dropDeviceLists = (keys: string[] | Set<string>) =>
		devicesMutex.mutex(async () => {
			deviceLookups.markChanged(keys)
			for (const key of keys) await userDevicesCache.del(key)
		})

	const handleDevicesNotification = async (node: BinaryNode) => {
		const [child] = getAllBinaryNodeChildren(node)
		const from = jidNormalizedUser(node.attrs.from)

		// WA Web (WAWebHandleDeviceNotification) learns the LID-PN mapping from the notification's lid attr
		const lidMappings: LIDMapping[] = []
		addLIDMapping(lidMappings, from, node.attrs.lid)
		for (const { attrs } of child ? getBinaryNodeChildren(child, 'device') : []) {
			// names the device, so its session moves even when nothing else lists it
			if (areJidsSameUser(attrs.jid, from)) addLIDMapping(lidMappings, attrs.jid, node.attrs.lid)
		}

		await learnLIDMappings(lidMappings).catch(err =>
			logger.warn({ err: describeError(err) }, 'failed to store LID-PN mapping from devices notification')
		)

		if (!child) {
			logger.debug({ from }, 'devices notification missing child, skipping')
			return
		}

		const tag = child.tag as 'add' | 'remove' | 'update'
		const deviceHash = child.attrs.device_hash
		const devices = getBinaryNodeChildren(child, 'device')

		if (areJidsSameUser(from, authState.creds.me!.id) || areJidsSameUser(from, authState.creds.me!.lid)) {
			logger.info({ tag, count: devices.length }, 'got my own devices')
		}

		if (!devices.length) {
			if (tag !== 'update') {
				logger.debug({ from, tag }, 'no devices in notification, skipping')
				return
			}

			// Says only whose list changed. WhatsApp Web looks it up at once, here the next message does.
			const users = await groupSenderKeys.resolveUsers(node.attrs.lid ? [from, node.attrs.lid] : [from])
			const changed = new Set([...users].map(user => deviceCacheKey(jidDecode(user)!)))
			await dropDeviceLists(changed)

			const { hash } = child.attrs
			const hasHash = (key: string) => contactHash(jidDecode(key)?.user ?? '') === hash
			if (hash) await dropDeviceLists(deviceLookups.keys().filter(hasHash))
			if (hash && 'keys' in userDevicesCache && typeof userDevicesCache.keys === 'function') {
				try {
					// a cache of the app can answer with a promise, like in its other methods
					const keys: Iterable<string> = await userDevicesCache.keys()
					await dropDeviceLists([...keys].filter(hasHash))
				} catch (err) {
					logger.warn({ err }, 'could not search the cached devices for the hash in a notification')
				}
			}

			logger.debug({ count: changed.size, hasHash: !!hash }, 'device list updated, dropped the cached devices')
			return
		}

		type DecodedDevice = FullJid & { jid: string }
		const decoded: DecodedDevice[] = []
		for (const d of devices) {
			const jid = d.attrs.jid
			if (!jid) continue
			const parts = jidDecode(jid)
			if (!parts) {
				logger.debug({ jid }, 'failed to decode device jid, skipping')
				continue
			}

			decoded.push({ jid, user: parts.user, server: parts.server, device: parts.device })
		}

		if (!decoded.length) return

		const lidOfSender = (jid: string) => (node.attrs.lid && areJidsSameUser(jid, from) ? [node.attrs.lid] : [])
		/** The key of the same user's other device list, if the pair is known. A LID in the notification goes first */
		const getOtherKey = async (key: string) => {
			const [sender, lid] = [from, node.attrs.lid].map(jid => {
				const parts = jidDecode(jid)
				return parts && deviceCacheKey(parts)
			})
			if (isPnUser(sender) && isLidUser(lid)) {
				if (key === sender) return lid
				if (key === lid) return sender
			}

			const users = [...(await groupSenderKeys.resolveUsers([key]))].map(user => deviceCacheKey(jidDecode(user)!))
			return users.find(user => user !== key)
		}

		try {
			await devicesMutex.mutex(async () => {
				// first, as this looks up a LID that we don't know yet
				if (tag === 'remove') await signalRepository.deleteSession(decoded.map(d => d.jid))

				const byUser = new Map<string, FullJid[]>()
				const include = (key: string, device: FullJid) => {
					const list = byUser.get(key) ?? []
					if (!list.some(d => d.device === device.device)) byUser.set(key, [...list, device])
				}

				for (const { user, server, device } of decoded)
					include(deviceCacheKey({ user, server }), { user, server, device })
				// A user's devices are cached under their phone number and their LID, but a notification can name only one
				// (WAWebHandleDeviceNotification changes both)
				for (const [key, entries] of [...byUser]) {
					const otherKey = await getOtherKey(key)
					if (!otherKey) continue
					const { user, server } = jidDecode(otherKey)!
					const hostedServer = server === 'lid' ? 'hosted.lid' : 'hosted'
					for (const entry of entries) {
						const isHosted = entry.server === 'hosted' || entry.server === 'hosted.lid'
						include(otherKey, { user, server: isHosted ? hostedServer : server, device: entry.device })
					}
				}

				deviceLookups.markChanged(byUser.keys())
				if (tag === 'update') {
					logger.debug({ count: byUser.size }, 'device list updated, dropping cached devices')
					for (const user of byUser.keys()) {
						await userDevicesCache?.del(user)
					}

					return
				}

				for (const [user, entries] of byUser) {
					const existingCache: FullJid[] = (await userDevicesCache?.get<FullJid[]>(user)) || []
					if (!existingCache.length || !matchesDeviceRoster(user, existingCache)) {
						// No baseline yet; skip applying the delta so getUSyncDevices can
						// later fetch the full device list. Caching just the notification
						// entries would make a partial list look authoritative.
						logger.debug({ tag, server: jidDecode(user)?.server }, 'device list not cached, deferring to USync refresh')
						continue
					}

					const affected = new Set(entries.map(e => e.device))
					let updatedDevices: FullJid[]
					switch (tag) {
						case 'add':
							logger.info({ deviceHash, count: entries.length }, 'devices added')
							updatedDevices = [
								...existingCache.filter(d => !affected.has(d.device)),
								...entries.map(e => ({ user: e.user, server: e.server, device: e.device }))
							]
							break
						case 'remove':
							logger.info({ deviceHash, count: entries.length }, 'devices removed')
							updatedDevices = existingCache.filter(d => !affected.has(d.device))
							break
						default:
							logger.debug({ tag }, 'Unknown device list change tag')
							continue
					}

					if (updatedDevices.length === 0) {
						await userDevicesCache?.del(user)
					} else {
						await userDevicesCache?.set(user, updatedDevices)
					}
				}
			})
		} finally {
			// also when the device cache fails
			if (tag === 'remove') {
				for (const { jid, device } of decoded) {
					await groupSenderKeys.rotateForUser([jid, ...lidOfSender(jid)], device ?? 0)
				}
			}
		}
	}

	/** Replaces our group key when members leave, so that they can't read later messages */
	const rotateGroupKeyAfterChange = async (node: BinaryNode, child: BinaryNode | undefined) => {
		const groupJid = node.attrs.from!
		if (!child || !isJidGroup(groupJid)) return
		if (child.tag === 'modify') {
			// a member changed their number
			await groupSenderKeys.rotateGroup(groupJid)
		} else if (child.tag === 'remove' || child.tag === 'leave') {
			const members = getBinaryNodeChildren(child, 'participant').flatMap(({ attrs }) => [
				attrs.jid,
				attrs.phone_number,
				attrs.lid
			])
			const left = members.length ? members : [node.attrs.participant, node.attrs.participant_pn]
			await groupSenderKeys.rotateForParticipants(groupJid, left.filter(jid => !!jid) as string[])
		}
	}

	const processNotification = async (node: BinaryNode) => {
		const result: Partial<WAMessage> = {}
		const [child] = getAllBinaryNodeChildren(node)
		const nodeType = node.attrs.type
		const from = jidNormalizedUser(node.attrs.from)

		switch (nodeType) {
			case 'newsletter':
				await handleNewsletterNotification(node)
				break
			case 'mex':
				await handleMexNotification(node)
				break
			case 'mediaretry':
				const event = decodeMediaRetryNode(node)
				ev.emit('messages.media-update', [event])
				break
			case 'encrypt':
				await handleEncryptNotification(node)
				break
			case 'devices':
				try {
					await handleDevicesNotification(node)
				} catch (error) {
					logger.error(
						{ error: describeError(error), msgId: node.attrs.id, child: getAllBinaryNodeChildren(node)[0]?.tag },
						'failed to handle devices notification'
					)
				}

				break
			case 'server_sync':
				// WA Web (WAWebHandleServerSyncNotification) marks every listed collection for sync
				// and acks right away; the sync runs on its own. Awaiting it here held the ack,
				// and the notification queue, for as long as a slow or stuck download lasted.
				// Each collection syncs on its own, so a slow one does not hold up the others.
				const collections = getBinaryNodeChildren(node, 'collection')
					.map(({ attrs }) => attrs.name as WAPatchName)
					.filter(Boolean)
				for (const collection of new Set(collections)) {
					runDetached(() => resyncAppState([collection], false), logger, {
						op: 'server_sync.resyncAppState',
						collection
					})
				}

				break
			case 'picture':
				const setPicture = getBinaryNodeChild(node, 'set')
				const delPicture = getBinaryNodeChild(node, 'delete')

				const pictureChange = setPicture || delPicture
				// WA Web (WAWebHandleProfilePicNotification): the chat whose picture changed is the
				// child's jid; `from` is only the sender. Without a jid the child carries a contact hash
				// instead (not resolved here yet). <request> and <set_avatar> are not picture changes.
				if (!pictureChange) {
					break
				}

				const pictureJid = jidNormalizedUser(pictureChange.attrs.jid)
				// A child with a hash and no jid names a side contact. `from` is only the sender,
				// and the hash is not resolved here, so do not report the sender's picture as changed.
				const hashOnly = !pictureJid && !!pictureChange.attrs.hash
				const pictureTarget = pictureJid || jidNormalizedUser(node?.attrs?.from) || ''
				// processNode only checked the sender; the target can be a different, ignored chat
				if (!hashOnly && pictureTarget && !shouldIgnoreJid(pictureTarget)) {
					ev.emit('contacts.update', [{ id: pictureTarget, imgUrl: setPicture ? 'changed' : 'removed' }])
				}

				if (isJidGroup(from)) {
					const node = setPicture || delPicture
					result.messageStubType = WAMessageStubType.GROUP_CHANGE_ICON

					if (setPicture) {
						result.messageStubParameters = [setPicture.attrs.id!]
					}

					result.participant = node?.attrs.author
					result.key = {
						...(result.key || {}),
						participant: pictureChange.attrs.author
					}
				}

				break
			case 'account_sync':
				handleAccountSyncNotification(child, node.attrs.t)
				break
			case 'contacts':
				await handleContactsNotification(node)
				break
			case 'link_code_companion_reg':
				const linkCodeCompanionReg = getBinaryNodeChild(node, 'link_code_companion_reg')
				if (linkCodeCompanionReg?.attrs.stage !== 'primary_hello') break

				const ref = toRequiredBuffer(getBinaryNodeChildBuffer(linkCodeCompanionReg, 'link_code_pairing_ref'))
				const primaryIdentityPublicKey = toRequiredBuffer(
					getBinaryNodeChildBuffer(linkCodeCompanionReg, 'primary_identity_pub')
				)
				const primaryEphemeralPublicKeyWrapped = toRequiredBuffer(
					getBinaryNodeChildBuffer(linkCodeCompanionReg, 'link_code_pairing_wrapped_primary_ephemeral_pub')
				)
				const codePairingPublicKey = await decipherLinkPublicKey(primaryEphemeralPublicKeyWrapped)
				const companionSharedKey = Curve.sharedKey(
					authState.creds.pairingEphemeralKeyPair.private,
					codePairingPublicKey
				)
				const random = randomBytes(32)
				const linkCodeSalt = randomBytes(32)
				const linkCodePairingExpanded = hkdf(companionSharedKey, 32, {
					salt: linkCodeSalt,
					info: 'link_code_pairing_key_bundle_encryption_key'
				})
				const encryptPayload = Buffer.concat([
					Buffer.from(authState.creds.signedIdentityKey.public),
					primaryIdentityPublicKey,
					random
				])
				const encryptIv = randomBytes(12)
				const encrypted = aesEncryptGCM(encryptPayload, linkCodePairingExpanded, encryptIv, Buffer.alloc(0))
				const encryptedPayload = Buffer.concat([linkCodeSalt, encryptIv, encrypted])
				const identitySharedKey = Curve.sharedKey(authState.creds.signedIdentityKey.private, primaryIdentityPublicKey)
				const identityPayload = Buffer.concat([companionSharedKey, identitySharedKey, random])
				authState.creds.advSecretKey = Buffer.from(hkdf(identityPayload, 32, { info: 'adv_secret' })).toString('base64')
				await query({
					tag: 'iq',
					attrs: {
						to: S_WHATSAPP_NET,
						type: 'set',
						id: generateMessageTag(),
						xmlns: 'md'
					},
					content: [
						{
							tag: 'link_code_companion_reg',
							attrs: {
								jid: authState.creds.me!.id,
								stage: 'companion_finish'
							},
							content: [
								{
									tag: 'link_code_pairing_wrapped_key_bundle',
									attrs: {},
									content: encryptedPayload
								},
								{
									tag: 'companion_identity_public',
									attrs: {},
									content: authState.creds.signedIdentityKey.public
								},
								{
									tag: 'link_code_pairing_ref',
									attrs: {},
									content: ref
								}
							]
						}
					]
				})
				authState.creds.registered = true
				ev.emit('creds.update', authState.creds)
				break
			case 'privacy_token':
				await handlePrivacyTokenNotification(node)
				break
		}

		if (Object.keys(result).length) {
			return result
		}
	}

	/**
	 * In-memory cache of storage JIDs with stored tctokens, populated from the
	 * persisted index on first prune. Used to coalesce writes during a session;
	 * `commitTcTokenWithIndex` always merges with the persisted index on flush.
	 */
	const tcTokenKnownJids = new Set<string>()

	let tcTokenIndexDirty = false
	let tcTokenIndexTimer: ReturnType<typeof setTimeout> | undefined
	let tcTokenIndexSave: Promise<void> | undefined
	let tcTokenAbort: AbortController | undefined
	const tcTokenWrites = new LiveMap<Promise<void>, true>()

	async function storeIncomingTcTokens(result: BinaryNode, fallbackJid: string) {
		if (isConnectionOver || openMessages.isDestroyed) return
		const connection = endedConnections
		const { signal } = (tcTokenAbort ??= new AbortController())
		const write = storeTcTokensFromIqResult({
			result,
			fallbackJid,
			keys: authState.keys,
			getLIDForPN,
			signal,
			onNewJidStored: jid => {
				// A write already in the store can finish after close timed out. Keep it for the next login
				// only if this socket still belongs to the same account.
				if (signal.aborted && (connection <= loggedOutConnection || openMessages.isDestroyed)) return
				if (!jid || jid === TC_TOKEN_INDEX_KEY || tcTokenKnownJids.has(jid)) return
				tcTokenKnownJids.add(jid)
				tcTokenIndexDirty = true
				if (!signal.aborted || sock.getStatus() === 'open') scheduleTcTokenIndexSave()
			}
		})
		await trackTcTokenWrite(write)
	}

	async function trackTcTokenWrite(write: Promise<void>) {
		tcTokenWrites.set(write, true)
		try {
			await write
		} finally {
			tcTokenWrites.delete(write)
		}
	}

	function scheduleTcTokenIndexSave() {
		tcTokenAbort ??= new AbortController()
		clearTimeout(tcTokenIndexTimer)
		tcTokenIndexTimer = setTimeout(flushTcTokenIndex, 5000)
	}

	function flushTcTokenIndex() {
		clearTimeout(tcTokenIndexTimer)
		tcTokenIndexTimer = undefined
		// The transaction locks the index record, so the last save waits for earlier saves too.
		const saving = commitTcTokenWithIndex(authState.keys, tcTokenKnownJids, undefined, tcTokenAbort?.signal)
			.then(() => {
				// A timed-out save can finish after a reconnect or after another JID was added.
				if (tcTokenIndexSave === saving && !tcTokenIndexTimer) tcTokenIndexDirty = false
			})
			.catch(err => logger.warn({ err: describeError(err) }, 'failed to save tctoken index'))
			.finally(() => {
				if (tcTokenIndexSave === saving) tcTokenIndexSave = undefined
			})
		tcTokenIndexSave = saving
	}

	function finishTcTokenIndex(error?: Error) {
		const controller = tcTokenAbort
		if (isBoom(error, DisconnectReason.loggedOut)) {
			controller?.abort()
			tcTokenIndexDirty = false
			clearTimeout(tcTokenIndexTimer)
			tcTokenIndexTimer = undefined
			tcTokenKnownJids.clear()
		}

		if (!controller) return

		// A slow token write can add a JID after close starts. Finish those writes before
		// saving the index, while the app still has its store open.
		const finish = async () => {
			if (tcTokenWrites.size) await Promise.allSettled(tcTokenWrites.keys())
			if (controller !== tcTokenAbort) return
			if (tcTokenIndexTimer) flushTcTokenIndex()
			await tcTokenIndexSave
		}

		return promiseTimeout<void>(MAX_INDEX_SAVE_WAIT_MS, (resolve, reject) => {
			finish().then(resolve, reject)
		})
			.catch(err => {
				controller.abort()
				clearTimeout(tcTokenIndexTimer)
				tcTokenIndexTimer = undefined
				tcTokenWrites.clear()
				tcTokenIndexSave = undefined
				logger.warn({ err: describeError(err) }, 'timed out saving tctoken index on close')
			})
			.finally(() => {
				tcTokenAbort = undefined
			})
	}

	const handlePrivacyTokenNotification = async (node: BinaryNode) => {
		const tokensNode = getBinaryNodeChild(node, 'tokens')
		if (!tokensNode) return

		const from = jidNormalizedUser(node.attrs.from)

		// WA Web uses: senderLid ?? toLid(from) for the storage key
		// The sender_lid attribute provides the LID directly when available
		const senderLid =
			node.attrs.sender_lid && isLidUser(jidNormalizedUser(node.attrs.sender_lid))
				? jidNormalizedUser(node.attrs.sender_lid)
				: undefined
		const fallbackJid = senderLid ?? (await resolveTcTokenJid(from, getLIDForPN))

		logger.debug(
			{ server: jidDecode(from)?.server, hasSenderLid: !!senderLid },
			'processing privacy token notification'
		)

		await storeIncomingTcTokens(node, fallbackJid)
	}

	async function decipherLinkPublicKey(data: Uint8Array | Buffer) {
		const buffer = toRequiredBuffer(data)
		const salt = buffer.slice(0, 32)
		const secretKey = await derivePairingCodeKey(authState.creds.pairingCode!, salt)
		const iv = buffer.slice(32, 48)
		const payload = buffer.slice(48, 80)
		return aesDecryptCTR(payload, secretKey, iv)
	}

	function toRequiredBuffer(data: Uint8Array | Buffer | undefined) {
		if (data === undefined) {
			throw new Boom('Invalid buffer', { statusCode: 400 })
		}

		return data instanceof Buffer ? data : Buffer.from(data)
	}

	const willSendMessageAgain = async (id: string, participant: string) => {
		const key = `${id}:${participant}`
		const retryCount = (await msgRetryCache.get<number>(key)) ?? 0
		return retryCount < maxMsgRetryCount
	}

	const updateSendMessageAgainCount = async (id: string, participant: string) => {
		// Route through the shared retryLocks so this increment cannot
		// race against the `sendRetryRequest` path's update to the same key.
		// Unlike there, nothing is sent again if the count can't be saved, so the limit always holds.
		await retryLocks.withLock(retryLockRef(id, participant), async () => {
			const key = `${id}:${participant}`
			const count = (await msgRetryCache.get<number>(key)) ?? 0
			await msgRetryCache.set(key, count + 1)
		})
	}

	/**
	 * Checks and charges the resend budget once per id of a retry receipt and returns the ids that may be resent.
	 * Each id has its own budget, so an exhausted first id of a batched receipt does not block the others.
	 * The count in the receipt still applies when our own count was lost, e.g. after a restart
	 * (WAWebHandleRetryRequest). A device counts requests we never saw too, so a low `maxMsgRetryCount` does not lower it.
	 */
	const acceptRetryIds = async (ids: string[], participant: string, retryNode: BinaryNode, receiptId?: string) => {
		const isExhausted = Number(retryNode.attrs.count) >= MAX_WIRE_RETRY_COUNT
		// the count is about this id only
		const retryId = retryNode.attrs.id || receiptId
		const accepted: string[] = []
		for (const id of ids) {
			if (!id || (isExhausted && id === retryId)) continue
			if (await willSendMessageAgain(id, participant)) {
				await updateSendMessageAgainCount(id, participant)
				accepted.push(id)
			}
		}

		return accepted
	}

	const isOwnRetryAccount = (jid: string) => {
		const { id: meId, lid: meLid } = authState.creds.me!
		return isLidJid(jid) ? !!meLid && areJidsSameUser(jid, meLid) : areJidsSameUser(jid, meId)
	}

	/** Normalized requester user JID plus its local LID/PN alternate (without network USync). */
	const getRetryRequesterCandidates = async (requester: string): Promise<string[]> => {
		const user = jidNormalizedUser(requester)
		const candidates = [user]
		try {
			const alternate = isLidJid(user)
				? await signalRepository.lidMapping.getPNForLID(user)
				: await signalRepository.lidMapping.getLIDForPN(user, { useUSync: false })
			if (alternate) {
				candidates.push(jidNormalizedUser(alternate))
			}
		} catch (err) {
			logger.warn(
				{ err: describeError(err), server: jidDecode(requester)?.server },
				'failed to resolve alternate addressing for retry requester'
			)
		}

		return candidates
	}

	/** whether a retry requester may get a history bundle again: one of its receivers, or me */
	const isAllowedGroupHistoryRetry = async (bundle: proto.Message.IMessageHistoryBundle, requester: string) => {
		if (isOwnRetryAccount(requester)) {
			return true
		}

		const user = jidNormalizedUser(requester)
		if (isGroupHistoryReceiver(bundle.messageHistoryMetadata, [user])) {
			return true
		}

		// receivers are named in the group's addressing, the retry may come in the other one
		try {
			const alternate = isLidJid(user)
				? await signalRepository.lidMapping.getPNForLID(user)
				: await signalRepository.lidMapping.getLIDForPN(user, { useUSync: false })
			return isGroupHistoryReceiver(bundle.messageHistoryMetadata, [alternate])
		} catch (err) {
			logger.warn(
				{ err: describeError(err), server: jidDecode(requester)?.server },
				'failed to map history bundle retry requester'
			)
			return false
		}
	}

	/** the lookups that run now, so many retries of one group ask the server once */
	const groupLookups = new Map<string, Promise<GroupMetadata | undefined>>()
	const fetchGroupForRetry = (jid: string) => {
		let lookup = groupLookups.get(jid)
		if (!lookup) {
			lookup = groupMetadata(jid)
				.catch(err => {
					logger.warn({ err: describeError(err) }, 'could not check whether a retry requester is in the group')
					return undefined
				})
				.finally(() => groupLookups.delete(jid))
			groupLookups.set(jid, lookup)
		}

		return lookup
	}

	/**
	 * Verifies that `requester` was an intended recipient before resending a group, status, or reaction
	 * message (WAWebProcessRetryKeyBundle, WAWebResendStatusMsg, MAWSharedHandleRetryRequest).
	 */
	const isAllowedRetryRequester = async (
		remoteJid: string,
		id: string,
		msg: proto.IMessage,
		requester: string
	): Promise<boolean> => {
		if (isOwnRetryAccount(requester)) {
			return true
		}

		const content = normalizeMessageContent(msg)
		const historyBundle = content?.messageHistoryBundle
		if (historyBundle) {
			return isAllowedGroupHistoryRetry(historyBundle, requester)
		}

		// Status reactions only ever go to the status poster (and our own devices), even after reconnect.
		if (isJidStatusBroadcast(remoteJid)) {
			const reactionTargetKey = content?.reactionMessage?.key || content?.encReactionMessage?.targetMessageKey
			if (reactionTargetKey) {
				if (reactionTargetKey.fromMe) {
					return false
				}

				if (reactionTargetKey.participant) {
					const targetUser = jidNormalizedUser(reactionTargetKey.participant)
					const candidates = await getRetryRequesterCandidates(requester)
					return candidates.some(candidate => isLidJid(candidate) === isLidJid(targetUser) && candidate === targetUser)
				}
			}
		}

		const recordedRecipients = sentMessageRecipients.get(`${remoteJid}\u0000${id}`)
		if (recordedRecipients) {
			const candidates = await getRetryRequesterCandidates(requester)
			if (candidates.some(candidate => recordedRecipients.has(candidate))) return true
			// a list that came from the app can have been out of date when the message was sent
			if (!isJidGroup(remoteJid) || !config.cachedGroupMetadata) return false
		}

		// after a restart nothing says who got a status, a broadcast or a direct message
		if (!isJidGroup(remoteJid)) return true

		const candidates = await getRetryRequesterCandidates(requester)
		const isMember = (metadata: GroupMetadata | undefined) =>
			!!metadata?.participants?.some(({ id, lid, phoneNumber }) =>
				[id, lid, phoneNumber].some(jid => !!jid && candidates.includes(jidNormalizedUser(jid)))
			)
		const cached = await config.cachedGroupMetadata?.(remoteJid).catch(() => undefined)
		if (isMember(cached)) return true

		// the list the app keeps can miss someone who is in the group by now
		return isMember(await fetchGroupForRetry(remoteJid))
	}

	/**
	 * Sets up a new session on top of the one with a device. The old one stays in the record, so messages that are
	 * still on their way can be read, and it is kept for the resend when WhatsApp has no keys for the device.
	 */
	const replaceSession = async (jid: string) => {
		const lid =
			isPnUser(jid) || isHostedPnUser(jid)
				? await signalRepository.lidMapping.getLIDForPN(jid, { useUSync: false })
				: undefined
		// without reason="identity", which the server refuses here with a 406
		const result = await askForKeys(authState.creds, async () => {
			const answer: BinaryNode = await query(
				{
					tag: 'iq',
					attrs: { xmlns: 'encrypt', type: 'get', to: S_WHATSAPP_NET },
					content: [{ tag: 'key', attrs: {}, content: [{ tag: 'user', attrs: { jid: lid || jid } }] }]
				},
				// the resend and the other receipts of the chat wait for this. No timeout is `undefined` or 0
				Math.min(config.defaultQueryTimeoutMs || Infinity, REPLACEMENT_KEYS_TIMEOUT_MS)
			)
			assertWsOpen(ws)
			return answer
		})
		await parseAndInjectE2ESessions(result, signalRepository)
	}

	const sendMessagesAgain = async (
		key: WAMessageKey,
		ids: string[],
		retryNode: BinaryNode,
		receiptNode: BinaryNode
	) => {
		const remoteJid = key.remoteJid!
		const participant = key.participant || remoteJid

		// the count is about one message, the others in the receipt are asked for the first time as far as we know
		const retryId = retryNode.attrs.id || receiptNode.attrs.id
		const getCount = (id: string | undefined) => (id === retryId && +retryNode.attrs.count!) || 1
		const msgId = ids.find(id => id === retryId) ?? ids[0]
		const retryCount = getCount(msgId)

		// Try to get messages from cache first, then fallback to getMessage
		const msgs: (proto.IMessage | undefined)[] = []
		/** By position in `ids`, only for messages sent with overrides */
		let overrides: Map<number, MessageSendOverrides> | undefined
		const groupStatusIds = new Set<string>()
		let deniedUnauthorized = false
		for (const id of ids) {
			let msg: proto.IMessage | undefined
			let sendOverrides: MessageSendOverrides | undefined

			// Try to get from retry cache first if enabled
			if (messageRetryManager) {
				const cachedMsg = messageRetryManager.getRecentMessage(remoteJid, id)
				if (cachedMsg) {
					// it stays in the cache for the other devices, so a hook must not change that one
					msg = hasMessagePatch ? copyForPatch(cachedMsg.message) : cachedMsg.message
					sendOverrides = cachedMsg.sendOverrides
					if (cachedMsg.groupStatus) {
						groupStatusIds.add(id)
					}

					logger.debug({ msgId: id }, 'found message in retry cache')
				}
			}

			// Fallback to getMessage if not found in cache
			if (!msg) {
				msg = await getMessage({ ...key, id })
				if (msg) {
					logger.debug({ msgId: id }, 'found message via getMessage')
				}
			}

			if (msg && messageRetryManager?.isGroupStatusMessage(remoteJid, id)) {
				groupStatusIds.add(id)
			}

			if (msg && !(await isAllowedRetryRequester(remoteJid, id, msg, participant))) {
				const requester = jidDecode(participant)
				logger.warn(
					{ msgId: id, server: requester?.server, device: requester?.device ?? 0 },
					'ignoring retry request from a non-recipient'
				)
				msg = undefined
				deniedUnauthorized = true
			} else if (msg && messageRetryManager && !isJidBroadcast(remoteJid)) {
				// Keep cached payloads for other devices (linked devices of the contact or ours) and for per-send overrides;
				// the cache is bounded by maxMessages/ttlMs and cleared on revoke and socket end.
				messageRetryManager.markRetrySuccess(id, remoteJid, true)
			}

			if (msg && sendOverrides) (overrides ??= new Map()).set(msgs.length, sendOverrides)
			msgs.push(msg)
		}

		// a denied retry must not inject keys, reset the requester's session, or clear sender-key markers
		const hasMessage = msgs.some(Boolean)
		if (deniedUnauthorized && !hasMessage) {
			return
		}

		// with `lidLayout`, looking up a session can move it to the LID, which must not happen once the socket has ended
		const hasLidLayout = !!authState.keys.lidLayout
		if (hasLidLayout && !ws.isOpen) {
			logger.debug({ ids }, 'connection ended before the messages were sent again')
			return
		}

		const assertOpen = hasLidLayout ? () => assertWsOpen(ws) : undefined

		let injectedFromBundle = false
		const isOfflineRetry = receiptNode.attrs.offline !== undefined

		const bundle = extractE2ESessionFromRetryReceipt(receiptNode)
		if (bundle) {
			let allowInject = true
			if (isOfflineRetry) {
				// WAWebProcessRetryKeyBundle: an offline retry bundle may be stale after a reinstall;
				// only inject it when we already have a session with a matching registrationId.
				const existingInfo = assertOpen
					? await lookUpSession(signalRepository, 'getSessionInfo', participant, assertOpen)
					: await signalRepository.getSessionInfo(participant)
				if (!existingInfo) {
					logger.debug({ msgId, retryCount }, 'skipping offline retry key bundle without local session')
					allowInject = false
				} else if (existingInfo.registrationId !== 0 && existingInfo.registrationId !== bundle.registrationId) {
					logger.info(
						{
							msgId,
							device: jidDecode(participant)?.device ?? 0,
							stored: existingInfo.registrationId,
							received: bundle.registrationId
						},
						'reg id mismatch on offline retry bundle, deleting stale session instead of injecting'
					)
					await signalRepository.deleteSession([participant])
					allowInject = false
				}
			}

			if (allowInject) {
				try {
					await signalRepository.injectE2ESession({ jid: participant, session: bundle })
					injectedFromBundle = true
					logger.debug({ msgId, retryCount }, 'injected session from retry receipt key bundle')
				} catch (error) {
					logger.warn(
						{ error: describeError(error), msgId, device: jidDecode(participant)?.device ?? 0 },
						'failed to inject session from retry receipt'
					)
				}
			}
		}

		if (!injectedFromBundle) {
			const receivedRegId = getBinaryNodeChildUInt(receiptNode, 'registration', 4)
			if (typeof receivedRegId === 'number' && Number.isInteger(receivedRegId)) {
				const info = assertOpen
					? await lookUpSession(signalRepository, 'getSessionInfo', participant, assertOpen)
					: await signalRepository.getSessionInfo(participant)
				if (info && info.registrationId !== 0 && info.registrationId !== receivedRegId) {
					logger.info(
						{
							msgId,
							device: jidDecode(participant)?.device ?? 0,
							stored: info.registrationId,
							received: receivedRegId
						},
						'reg id mismatch on retry without bundle, deleting session'
					)
					await signalRepository.deleteSession([participant])
				}
			}
		}

		const BASE_KEY_CHECK_RETRY = 2
		const sessionInfo = assertOpen
			? await lookUpSession(signalRepository, 'getSessionInfo', participant, assertOpen)
			: await signalRepository.getSessionInfo(participant)
		// after the session lookup, which can learn the LID of a phone number
		const sessionId = await resolveCanonicalSessionId(participant)
		if (msgId && sessionInfo) {
			if (retryCount === BASE_KEY_CHECK_RETRY) {
				saveRetryBaseKey(sessionId, msgId, sessionInfo.baseKey)
			} else if (retryCount > BASE_KEY_CHECK_RETRY) {
				if (hasSameRetryBaseKey(sessionId, msgId, sessionInfo.baseKey)) {
					logger.warn(
						{ msgId, device: jidDecode(participant)?.device ?? 0, retryCount },
						'base key collision on retry, forcing fresh session'
					)
					await signalRepository.deleteSession([participant], 'default')
					deleteRetryBaseKey(sessionId, msgId)
				}
			}
		}

		let shouldRecreateSession = false
		let recreateReason = ''

		// A first retry alone says nothing about the session, so WA Web resends on it. Some devices never ask a second
		// time though (#3556), so the session is replaced right away when the receipt says that it can't be used.
		// This has a limit of its own, so it never keeps a later retry from recreating the session.
		if (
			hasMessage &&
			enableAutoSessionRecreation &&
			messageRetryManager &&
			retryCount <= 1 &&
			!injectedFromBundle &&
			isSessionUnusable(remoteJid, retryNode) &&
			!firstRetryReplacements.has(sessionId)
		) {
			firstRetryReplacements.set(sessionId, true)
			try {
				const hasSession = assertOpen
					? await lookUpSession(signalRepository, 'validateSession', participant, assertOpen)
					: await signalRepository.validateSession(participant)
				// without a session, the assertSessions below fetches the keys
				if (hasSession.exists) await replaceSession(participant)
			} catch (error) {
				// nothing can be sent again on a connection that has ended
				assertWsOpen(ws)
				logger.warn(
					{ error: describeError(error), msgId, device: jidDecode(participant)?.device ?? 0 },
					'failed to replace the session on a first retry'
				)
			}
		}

		if (hasMessage && enableAutoSessionRecreation && messageRetryManager && retryCount > 1 && !injectedFromBundle) {
			try {
				const hasSession = assertOpen
					? await lookUpSession(signalRepository, 'validateSession', participant, assertOpen)
					: await signalRepository.validateSession(participant)
				const result = messageRetryManager.shouldRecreateSession(sessionId, hasSession.exists)
				shouldRecreateSession = result.recreate
				recreateReason = result.reason

				if (shouldRecreateSession) {
					logger.debug({ msgId, retryCount, reason: recreateReason }, 'recreating session for outgoing retry')
					await signalRepository.deleteSession([participant], 'default')
				}
			} catch (error) {
				// a lookup that stopped with the socket must not lead to a resend
				assertOpen?.()
				logger.warn(
					{ error: describeError(error), msgId, device: jidDecode(participant)?.device ?? 0 },
					'failed to check session recreation for outgoing retry'
				)
			}
		}

		if (!injectedFromBundle && hasMessage) {
			// WAWebManageE2ESessionsJob fetches keys only when no session is left (identityChanged: false): the checks
			// above already dropped a stale one, and the server refuses a fetch with reason="identity" here with a 406.
			// WA Web also fetches when it has nothing to resend. We leave that to the next send, which fetches the
			// session it needs, so a receipt for a message we no longer have does not use up a prekey.
			await assertSessions([participant])
		}

		logger.debug(
			{ msgId, shouldRecreateSession, recreateReason, injectedFromBundle },
			'prepared session for retry resend'
		)

		try {
			// every id was checked and charged once by `acceptRetryIds` before it got here
			for (const [i, msg] of msgs.entries()) {
				if (!ids[i]) continue

				if (msg) {
					// only the device that asked gets the resend, a primary phone too (WAWebSendRetryMsgJob)
					const msgRelayOpts: MessageRelayOptions & { sendOverrides?: MessageSendOverrides } = {
						messageId: ids[i],
						participant: { jid: participant, count: getCount(ids[i]) }
					}
					const sendOverrides = overrides?.get(i)
					if (sendOverrides) msgRelayOpts.sendOverrides = sendOverrides
					if (groupStatusIds.has(ids[i])) {
						msgRelayOpts.groupStatus = true
					}

					// the resend carries the same <biz> node as the first send, receivers drop lists without it
					const bizNode = getBizNodeForMessage(msg)
					if (bizNode) msgRelayOpts.additionalNodes = [bizNode]

					await relayMessage(key.remoteJid!, msg, msgRelayOpts)
				} else {
					logger.debug({ msgId: ids[i] }, 'recv retry request, but message not available')
				}
			}
		} finally {
			// after the resends: they carry the sender key only to a device that is listed as having it
			if (isJidGroup(remoteJid)) {
				await forgetGroupSenderKey(remoteJid, participant)
			}
		}
	}

	const handleReceipt = async (node: BinaryNode) => {
		const { attrs, content } = node
		const me = authState.creds.me
		// `areJidsSameUser` compares only the user part, so pick the identity by the JID's namespace:
		// a LID must never match our phone-number JID, and vice versa.
		const isOwnUserJid = (jid: string | undefined) => {
			if (!jid) return false
			const target = isLidUser(jid) || isHostedLidUser(jid) ? me?.lid : me?.id
			return !!target && areJidsSameUser(jid, target)
		}

		const senderJid = attrs.participant || attrs.from
		const isNodeFromMe = isOwnUserJid(senderJid)
		const remoteJid =
			!isNodeFromMe || isJidGroup(attrs.from) || isJidBroadcast(attrs.from) ? attrs.from : attrs.recipient
		const fromMe = !attrs.recipient || ((attrs.type === 'retry' || attrs.type === 'sender') && isNodeFromMe)

		const key: proto.IMessageKey = {
			remoteJid,
			id: '',
			fromMe,
			participant: attrs.participant
		}

		// group and status receipts carry the reader's username (WAWebHandleMsgReceiptParser, WAWebHandleStatusReceipt)
		if (attrs.participant && attrs.participant_username) {
			learnUsernames([{ id: attrs.participant, username: attrs.participant_username }], attrs.t)
		}

		const ids = [attrs.id!]
		if (Array.isArray(content)) {
			const list = getBinaryNodeChild(node, 'list')
			if (list) {
				for (const item of getBinaryNodeChildren(list, 'item')) {
					if (item.attrs.id) ids.push(item.attrs.id)
				}
			}
		}

		try {
			await Promise.all([
				// Per-chat receipt serialization: keyed on the normalized chat JID
				// so receipts from different devices of the same chat serialize while
				// different chats process in parallel.
				// `'__no-chat__'` falls back to a sentinel so a receipt without a chat
				// id (rare; defensive) doesn't try to acquire an empty-string key bucket.
				receiptMutex.mutex(remoteJid ? normalizeRetryChatJid(remoteJid) : '__no-chat__', async () => {
					const participants = Array.isArray(content) && getBinaryNodeChild(node, 'participants')
					if (participants) {
						if (remoteJid && (isJidGroup(remoteJid) || isJidStatusBroadcast(remoteJid))) {
							const { updates, usernames } = aggregateReceipts(remoteJid, participants, attrs.type)
							if (usernames.length) learnUsernames(usernames, attrs.t)
							if (updates.length) ev.emit('message-receipt.update', updates)
						}

						return
					}

					const status = getStatusFromReceiptType(attrs.type)
					if (
						typeof status !== 'undefined' &&
						// basically, we only want to know when a message from us has been delivered to/read by the other person
						// or another device of ours has read some messages
						(status >= proto.WebMessageInfo.Status.SERVER_ACK || !isNodeFromMe)
					) {
						const grouped = isJidGroup(remoteJid) || isJidStatusBroadcast(remoteJid!)
						if (!grouped) {
							ev.emit(
								'messages.update',
								ids.map(id => ({
									key: { ...key, id },
									update: { status }
								}))
							)
						}

						const user = grouped ? attrs.participant : attrs.from
						const timestamp = Number(attrs.t)
						const field = receiptTimestampField(status)
						if (user && field && Number.isSafeInteger(timestamp) && timestamp > 0) {
							const userJid = jidNormalizedUser(user)
							ev.emit(
								'message-receipt.update',
								ids.map(id => ({
									key: { ...key, id },
									receipt: { userJid, [field]: timestamp }
								}))
							)
						}
					}

					// Another device on this account read the chat. WhatsApp Web applies those receipts through
					// WAWebHandleDirectChatReceipt / WAWebHandleGroupChatReceipt and clears the chat's unread counter.
					if (status === proto.WebMessageInfo.Status.READ) {
						const selfReadInDirect = !!attrs.recipient && isOwnUserJid(attrs.from)
						const selfReadInGroup = isJidGroup(remoteJid) && isOwnUserJid(attrs.participant)
						if (selfReadInDirect || selfReadInGroup) {
							const chatJid = jidNormalizedUser(remoteJid)
							if (
								isJidGroup(chatJid) ||
								isPnUser(chatJid) ||
								isLidUser(chatJid) ||
								isHostedPnUser(chatJid) ||
								isHostedLidUser(chatJid)
							) {
								ev.emit('chats.update', [{ id: chatJid, unreadCount: 0 }])
							}
						}
					}

					if (attrs.type === 'retry') {
						// correctly set who is asking for the retry, while using the chat JID without device for lookups
						// (WAWebRetryRequestChatResolution.getTargetChat)
						key.participant = key.participant || attrs.from
						if (key.remoteJid) key.remoteJid = normalizeRetryChatJid(key.remoteJid)
						const retryNode = getBinaryNodeChild(node, 'retry')
						if (!retryNode) {
							logger.warn({ msgId: attrs.id, type: attrs.type }, 'recv retry receipt missing <retry> node')
						} else if (!key.fromMe) {
							logger.info({ msgId: attrs.id, type: attrs.type }, 'recv retry for not fromMe message')
						} else if (key.participant) {
							try {
								const acceptedIds = await acceptRetryIds(ids, key.participant, retryNode, attrs.id)
								if (acceptedIds.length) {
									logger.debug({ msgId: attrs.id, type: attrs.type, ids: acceptedIds }, 'recv retry request')
									await sendMessagesAgain(key, acceptedIds, retryNode, node)
								} else {
									logger.info(
										{ msgId: attrs.id, type: attrs.type },
										'will not send message again, as sent too many times'
									)
								}
							} catch (error: unknown) {
								logger.error(
									{ msgId: attrs.id, ids, trace: error instanceof Error ? error.stack : 'Unknown error' },
									'error in sending message again'
								)
							}
						}
					}
				})
			])
		} finally {
			await sendMessageAck(node).catch(ackErr => logger.error({ ackErr }, 'failed to ack receipt'))
		}
	}

	let passkeyRequiredNotified = false

	const handlePasskeyPrologueRequest = (node: BinaryNode): number | undefined => {
		const validationError = validatePasskeyPrologueRequest(node)
		if (validationError) {
			logger.warn(
				{ msgId: node.attrs.id, server: jidDecode(node.attrs.from)?.server, reason: validationError },
				'invalid passkey_prologue_request notification'
			)
			return NACK_REASONS.ParsingError
		}

		if (isSessionPaired(authState.creds)) {
			logger.debug({ msgId: node.attrs.id }, 'ignoring passkey_prologue_request: session is already paired')
			return undefined
		}

		if (passkeyRequiredNotified) {
			logger.debug({ msgId: node.attrs.id }, 'ignoring duplicate passkey_prologue_request notification')
			return undefined
		}

		passkeyRequiredNotified = true
		logger.warn(
			{ msgId: node.attrs.id },
			'WhatsApp requested passkey verification to finish linking this device; Baileys cannot complete the passkey handshake yet'
		)
		ev.emit('connection.update', { passkeyRequired: true })
		return undefined
	}

	const appendNotification = async (node: BinaryNode, msg: Partial<WAMessage>, index = 0) => {
		const { from: remoteJid, participant, participant_username: participantUsername, id } = node.attrs
		const { senderAlt: participantAlt, addressingMode } = extractAddressingContext(node)
		const me = authState.creds.me
		const actor = participant || remoteJid
		const fromMe =
			node.attrs.type === 'w:gp2'
				? sameAddress(actor, me?.id) ||
					sameAddress(actor, me?.lid) ||
					sameAddress(participantAlt, me?.id) ||
					sameAddress(participantAlt, me?.lid)
				: areJidsSameUser(actor, me?.id)
		// The event buffer keys messages by ID. Keep the first wire ID and distinguish later stubs.
		msg.key = {
			remoteJid,
			fromMe,
			participant,
			participantAlt,
			participantUsername,
			addressingMode,
			id: index ? `${id}-${index}` : id,
			...msg.key
		}
		msg.participant ??= participant
		msg.messageTimestamp = Number(node.attrs.t)
		if (msg.key.remoteJidUsername || msg.key.participantUsername) {
			learnUsernames(getMessageKeyUsernames(msg.key), node.attrs.t)
		}

		const fullMsg = proto.WebMessageInfo.fromObject(msg) as WAMessage
		// The protobuf key does not carry Baileys' alternate addresses.
		if (node.attrs.type === 'w:gp2') fullMsg.key = msg.key
		await upsertInboundMessage(fullMsg, 'append')
	}

	const processGroupNotification = async (node: BinaryNode) => {
		const children = getAllBinaryNodeChildren(node)
		const pairs: LIDMapping[] = []
		addLIDMapping(pairs, node.attrs.participant, node.attrs.participant_pn)
		addLIDMapping(pairs, node.attrs.participant, node.attrs.participant_lid)
		for (const child of children) {
			for (const { tag, attrs } of getAllBinaryNodeChildren(child)) {
				if (tag !== 'participant' && tag !== 'requested_user') continue
				addLIDMapping(pairs, attrs.jid, attrs.phone_number)
				addLIDMapping(pairs, attrs.jid, attrs.lid)
			}
		}

		if (pairs.length) await storeGroupMappings(pairs)

		let index = 0
		const append = (msg: Partial<WAMessage>) => {
			if (node.attrs.notify) msg.pushName = node.attrs.notify
			return appendNotification(node, msg, index++)
		}

		for (const child of children) {
			await rotateGroupKeyAfterChange(node, child).catch(err =>
				logger.warn({ err: describeError(err) }, 'failed to replace our group sender key')
			)
			try {
				await handleGroupNotification(node, child, append)
			} catch (err) {
				// A malformed action must not discard its siblings.
				logger.warn({ err: describeError(err), tag: child.tag }, 'failed to process group action')
			}
		}
	}

	const handleNotification = async (node: BinaryNode) => {
		let ackErrorCode: number | undefined

		try {
			// not queued behind other notifications, so it can't be reported on a later connection
			if (node.attrs.type === 'passkey_prologue_request') {
				ackErrorCode = handlePasskeyPrologueRequest(node)
				return
			}

			await notificationMutex.mutex(async () => {
				if (node.attrs.type === 'w:gp2') return processGroupNotification(node)
				const msg = await processNotification(node)
				if (msg) await appendNotification(node, msg)
			})
		} finally {
			await sendMessageAck(node, ackErrorCode).catch(ackErr => logger.error({ ackErr }, 'failed to ack notification'))
		}
	}

	/** from the end of a connection until the next one is open */
	let isConnectionOver = false
	/** messages that are being processed, and must reach the app before the connection counts as closed */
	const openMessages = new InboundReceiver(authState.creds, ev, logger)
	/** settles when the connection ends: whether the server sends again what was not answered. Unset before the first one. */
	let isSentAgain: Promise<boolean> | undefined
	/** the last connection that ended with a logout; what came up to then belongs to the account before it */
	let loggedOutConnection = -1
	let setSentAgain: ((isSentAgain: boolean) => void) | undefined
	ws.on('open', () => {
		isConnectionOver = false
		isSentAgain = new Promise(resolve => (setSentAgain = resolve))
	})

	/**
	 * Processes a message when it's the turn of its chat. If its connection has ended by then, it is left alone, and
	 * the server sends it again: it was neither decrypted nor answered. WA Web does the same when another tab takes
	 * over (WAWebHandleMsgV2). The end of the connection waits for `work`, unless `work` calls `release` before.
	 */
	const processMessageInTurn = (
		node: BinaryNode,
		chat: string | null | undefined,
		arrival: Arrival,
		message: OpenMessage,
		work: (release: () => void) => Promise<void>
	) =>
		messageMutex.mutex(getChatKey(chat), async () => {
			// nothing is awaited while the connection is open: its end must see this message in `openMessages`
			const isOver = isConnectionOver || arrival.connection !== endedConnections
			if (isOver && (await isLeftToServer(config, chat, arrival))) {
				logger.debug({ msgId: node.attrs.id }, 'connection ended before the message was processed')
				return
			}

			const release = () => openMessages.release(message)
			openMessages.add(message)
			try {
				await work(release)
			} finally {
				release()
			}
		})

	/**
	 * Sends the delivery receipt for a decrypted message. A failure never stops the message from being emitted:
	 * the server redelivers it after a reconnect, but the same ciphertext can't be decrypted twice.
	 * WA Web doesn't wait for this receipt either (WAWebSendDeliveryReceiptJob).
	 * @returns whether an answer was written
	 */
	const answerDecrypted = async (node: BinaryNode, sendDeliveryReceipt: () => Promise<void>) => {
		const connection = endedConnections
		try {
			await sendDeliveryReceipt()
			return true
		} catch (error) {
			logger.error({ error, msgId: node.attrs.id }, 'failed to send delivery receipt')
			if (!ws.isOpen || connection !== endedConnections) return false
			try {
				await sendMessageAck(node)
				return true
			} catch (ackErr) {
				logger.error({ ackErr }, 'failed to ack message without receipt')
				return false
			}
		}
	}

	// A transport can close without ever calling back for a receipt. The message has
	// already used its key, so let it reach the app while the socket still has listeners.
	const pendingReceipts = new Set<() => void>()
	const answerBeforeClose = (node: BinaryNode, send: () => Promise<void>) =>
		new Promise<void>((resolve, reject) => {
			const finish = () => {
				pendingReceipts.delete(finish)
				resolve()
			}

			pendingReceipts.add(finish)
			answerDecrypted(node, send).then(finish, err => {
				pendingReceipts.delete(finish)
				reject(err)
			})
		})

	/**
	 * Meta AI replies (`<enc type="msmsg">`) are not Signal-encrypted: they are
	 * sealed with a key derived from the `messageSecret` of the message we sent
	 * the bot (WAWebBotMessageSecret). Without that parent we NACK 495 like WA
	 * Web does when it has no secret; there is no retry receipt for msmsg.
	 */
	const handleBotMessage = async (node: BinaryNode, encNode: BinaryNode, slot: ChatOrderSlot) => {
		const metaNode = getBinaryNodeChild(node, 'meta')
		const botNode = getBinaryNodeChild(node, 'bot')
		const arrival = { connection: endedConnections, isSentAgain }
		let acked = false
		const nack = async (reason: string, extra?: object) => {
			logger.debug({ msgId: node.attrs.id, from: node.attrs.from, reason, ...extra }, 'could not decrypt msmsg')
			acked = true
			await sendMessageAck(node, NACK_REASONS.MissingMessageSecret)
		}

		const decryptAndUpsert = async () => {
			if (!(encNode.content instanceof Uint8Array) || !metaNode?.attrs.target_id) {
				return nack('invalid-envelope')
			}

			let decoded: ReturnType<typeof decodeMessageNode>
			try {
				decoded = decodeMessageNode(node, authState.creds.me!.id, authState.creds.me!.lid || '')
			} catch (err) {
				return nack('undecodable-stanza', { err })
			}

			const { fullMessage: msg, author } = decoded
			const turnWait = slot.waitForTurn()
			if (turnWait) await turnWait
			const turn = processMessageInTurn(node, msg.key.remoteJid, arrival, {}, async () => {
				const result = await decryptMessageAddon(
					{
						key: msg.key,
						bot: {
							ciphertext: encNode.content as Uint8Array,
							author,
							targetId: metaNode.attrs.target_id!,
							targetSenderJid: metaNode.attrs.target_sender_jid,
							targetChatJid: metaNode.attrs.target_chat_jid,
							targetChatLid: metaNode.attrs.target_chat_jid_lid,
							editTargetId: botNode?.attrs.edit_target_id,
							editType: botNode?.attrs.edit
						}
					},
					{
						me: { id: authState.creds.me!.id, lid: authState.creds.me!.lid },
						getParent: makeAddonParentLookup(getMessage),
						getStoredParent: key => messageSecretStore.get(key),
						lidMapping: signalRepository.lidMapping,
						logger
					}
				)
				if (!result.ok) {
					return nack(result.reason, { targetKey: result.targetKey, err: result.error })
				}

				if (result.kind !== 'botMessage') {
					return nack('not-bot-message')
				}

				// Streamed bot edits can carry the target reply id on <bot edit_target_id>
				if (
					result.message.protocolMessage?.type === proto.Message.ProtocolMessage.Type.MESSAGE_EDIT &&
					!result.message.protocolMessage.key?.id &&
					botNode?.attrs.edit_target_id
				) {
					result.message.protocolMessage.key = {
						...result.message.protocolMessage.key,
						id: botNode.attrs.edit_target_id
					}
				}

				msg.message = result.message
				acked = true
				// WAWebHandleMsgSendReceipt / WAWebSendReceiptJobCommon.sendBotInvokeResponseAcks:
				// inline and group bot replies are acknowledged with <ack>, not a delivery <receipt>
				const isInlineOrGroupBotReply = !isBotJid(msg.key.remoteJid ?? undefined) && isBotJid(author)
				const isAnswered = await answerDecrypted(node, () => {
					if (isInlineOrGroupBotReply) {
						const isGroupReply = isJidGroup(msg.key.remoteJid ?? undefined)
						return sendNode({
							tag: 'ack',
							attrs: {
								id: msg.key.id!,
								to: isGroupReply ? msg.key.remoteJid! : author,
								...(isGroupReply
									? { participant: jidNormalizedUser(author) }
									: { recipient: jidNormalizedUser(msg.key.remoteJid!) }),
								class: 'message',
								type: 'text'
							}
						})
					}

					return sendReceipt(
						msg.key.remoteJid!,
						msg.key.participant!,
						[msg.key.id!],
						sendActiveReceipts ? undefined : 'inactive'
					)
				})
				// the app would get it twice
				if (!isAnswered && !ws.isOpen && (await arrival.isSentAgain)) return
				cleanMessage(msg, authState.creds.me!.id, authState.creds.me!.lid!)
				await upsertInboundMessage(msg, node.attrs.offline ? 'append' : 'notify')
			})
			slot.release()
			await turn
		}

		try {
			await decryptAndUpsert()
		} catch (error) {
			logger.error({ error, msgId: node.attrs.id }, 'error in handling msmsg')
			if (!acked && ws.isOpen && arrival.connection === endedConnections) {
				await nack('unhandled-error').catch(ackErr => logger.error({ ackErr }, 'failed to ack msmsg after error'))
			}
		} finally {
			slot.release()
		}
	}

	/** learn the usernames an incoming message carries (WAWebLearnUsernamesFromIncomingMsg) */
	const learnMessageUsernames = (node: BinaryNode, key: WAMessageKey) => {
		if (key.remoteJidUsername || key.participantUsername) {
			learnUsernames(getMessageKeyUsernames(key), node.attrs.t)
		}

		// our own broadcasts name each recipient
		if (key.fromMe && isJidBroadcast(node.attrs.from) && !isJidStatusBroadcast(node.attrs.from!)) {
			let recipients: UsernameUpdate[] | undefined
			for (const { attrs } of getBinaryNodeChildren(getBinaryNodeChild(node, 'participants'), 'to')) {
				if (attrs.peer_recipient_username) {
					;(recipients ??= []).push({
						id: attrs.peer_recipient_lid || attrs.jid,
						username: attrs.peer_recipient_username
					})
				}
			}

			if (recipients) learnUsernames(recipients, node.attrs.t)
		}
	}

	// A different device can still have a usable session at the known LID. A failed move
	// must not bypass normal decryption and retry, unless the sender's mapping is uncertain.
	const moveSender = async (
		pn: string,
		lid: string,
		known: boolean,
		inbound: InboundDecryption,
		connection: number
	): Promise<boolean> => {
		// The server sends the message again on the next connection, which may learn a newer LID meanwhile.
		const move: InboundDecryption = {
			isLeftToNextSocket: () =>
				inbound.isLeftToNextSocket() || (connection !== endedConnections && !loggedOutConnections.has(connection))
		}
		const checkConnection = () => stopIfLeft(move)
		try {
			checkConnection()
			const migrate: (pn: string, lid: string, inbound: InboundDecryption) => Promise<unknown> =
				signalRepository.migrateSession
			try {
				const res = inboundMigrations.has(migrate)
					? await migrate(pn, lid, move)
					: await signalRepository.migrateSession(pn, lid)
				if ((res as { migrated?: number } | undefined)?.migrated) sessionMoveCount++
			} catch (err) {
				if (move.isStopped || !known) throw err
				logger.warn({ err: describeError(err) }, 'failed to move sessions of a known sender')
				return false
			}

			// the pair may be out of date by now, or when the save has its lock
			checkConnection()
			await signalRepository.lidMapping.storeLIDPNMappings([{ lid, pn }], { checkConnection })
			return !move.isStopped
		} catch (err) {
			if (!move.isStopped) throw err
			inbound.isStopped = true
			return false
		}
	}

	const sendHistoryReceipt = ({ key }: MinimalMessage) =>
		sendReceipt(jidNormalizedUser(key.remoteJid!), undefined, [key.id!], 'hist_sync')

	const pendingHistory = new PendingHistory({
		creds: authState.creds,
		ev,
		logger,
		secrets: messageSecretStore,
		shouldSync: config.shouldSyncHistoryMessage,
		isOwnJid: jid => sameAddress(jid, authState.creds.me?.id) || sameAddress(jid, authState.creds.me?.lid),
		sendReceipt: sendHistoryReceipt,
		upsert: upsertInboundMessage
	})

	/** per connection: messages that are being handled, and those left for the next socket */
	const handledMessages = new Map<number, { open: number; stopped: number }>()
	const handleMessage = async (node: BinaryNode) => {
		// a live message is still in the same turn of the event loop as its arrival, so it can take its place here
		let slot = offlineSlots.get(node)
		const encNode = getBinaryNodeChildren(node, 'enc').find(enc => enc.attrs.type === 'msmsg')
		if (encNode) {
			return handleBotMessage(node, encNode, slot ?? chatOrder.reserve(getNodeChatKey(node), endedConnections))
		}

		const arrival = { connection: endedConnections, isSentAgain }
		const migrationLocks = lidMigrationLocks
		// a retry receipt, or the ack in its place, belongs to the connection that delivered the message
		const connection = slot?.connection ?? endedConnections
		const inbound: InboundDecryption = {
			isLeftToNextSocket: () => openMessages.isDestroyed && !loggedOutConnections.has(connection),
			isOffline: !!node.attrs.offline
		}
		const handled = handledMessages.get(connection) ?? { open: 0, stopped: 0 }
		handledMessages.set(connection, handled)
		handled.open++
		let acked = false

		try {
			const statusSessionMode = config.getStatusSessionMode?.() ?? 1
			const {
				fullMessage: msg,
				category,
				author,
				decrypt,
				getRetryReason
			} = decryptMessageNode(
				node,
				authState.creds.me!.id,
				authState.creds.me!.lid || '',
				signalRepository,
				logger,
				statusSessionMode,
				inbound
			)

			learnMessageUsernames(node, msg.key)

			const alt = msg.key.participantAlt || msg.key.remoteJidAlt
			if (!slot) {
				const chat = getChatKey(msg.key.remoteJid)
				// without a lookup it goes straight to the lock of the chat, unless an earlier message is still on its way
				if (alt || !chatOrder.isFree(chat)) slot = chatOrder.reserve(chat, connection)
			}

			// store new mappings we didn't have before
			let skippedMove: { key: string; pn: string; lid: string } | undefined
			if (!!alt) {
				// Serialize the look-up → store → migrate sequence per
				// alt-jid. Concurrent inbound messages from the same participant
				// would otherwise each observe a null mapping and each fire the
				// migration.
				await migrationLocks.withLock({ namespace: 'lid-migration', id: alt }, async () => {
					const primaryJid = msg.key.participant || msg.key.remoteJid!
					const isAltLid = isLidUser(alt) || isHostedLidUser(alt)
					const pn = isAltLid ? primaryJid : alt
					const lid = isAltLid ? alt : primaryJid
					const existing = isAltLid
						? await signalRepository.lidMapping.getPNForLID(alt)
						: // a USync lookup would store the mapping itself, and the session would never move
							await signalRepository.lidMapping.getLIDForPN(alt, { useUSync: false })
					// A pair that differs from the message is out of date, so it is replaced, after its sessions have moved.
					const known = sameAddress(existing ?? undefined, primaryJid)
					const pnDecoded = jidDecode(pn)
					const lidDecoded = jidDecode(lid)
					const dev = lidDecoded?.device ?? pnDecoded?.device ?? 0
					const senderKey = pnDecoded && lidDecoded ? `${pnDecoded.user}:${dev}` : undefined
					// Nothing tells about the sessions another repository saves, so a move can't be remembered for it.
					if (!hasSessionWriteHook && existing === primaryJid) return
					if (known && senderKey && migratedSenders.get(senderKey) === lidDecoded!.user) {
						skippedMove = { key: senderKey, pn, lid }
						return
					}

					if (senderKey) migratedSenders.delete(senderKey)
					const epoch = sessionWriteEpoch
					const isMoveDone = await moveSender(pn, lid, known, inbound, connection)
					if (
						isMoveDone &&
						hasSessionWriteHook &&
						senderKey &&
						epoch === sessionWriteEpoch &&
						!isConnectionOver &&
						connection === endedConnections
					) {
						migratedSenders.set(senderKey, lidDecoded!.user)
					}
				})
				if (inbound.isStopped) return
			}

			const turnWait = slot?.waitForTurn()
			if (turnWait) await turnWait
			if (inbound.isStopped) return

			// Per-chat decrypt + side-effect serialization: keyed
			// on the message's remoteJid so two different chats' inbound
			// messages decrypt in parallel. Same-chat messages still
			// serialize so the per-chat history append, receipt projection,
			// and signal-layer state stay consistent.
			const turn = processMessageInTurn(node, msg.key?.remoteJid, arrival, inbound, async release => {
				let isWantedHistory: boolean | undefined
				const movesBefore = sessionMoveCount
				await decrypt()

				// A shared store can gain a PN session from another process after our first move.
				if (
					skippedMove &&
					msg.messageStubType === proto.WebMessageInfo.StubType.CIPHERTEXT &&
					msg.category !== 'peer'
				) {
					migratedSenders.delete(skippedMove.key)
					const { pn, lid } = skippedMove
					const reason = msg.messageStubParameters?.[0]
					// A part that was read has used up its key, so it can't be read a second time.
					if (
						!inbound.hasUsedKey &&
						reason !== NO_MESSAGE_FOUND_ERROR_TEXT &&
						reason !== MISSING_KEYS_ERROR_TEXT &&
						reason !== UNSUPPORTED_STATUS_SESSION_ERROR_TEXT
					) {
						await migrationLocks.withLock({ namespace: 'lid-migration', id: alt! }, () =>
							moveSender(pn, lid, true, inbound, connection)
						)
						if (inbound.isStopped) return
						// A message in another chat may have moved the session meanwhile, and then this move finds nothing.
						if (sessionMoveCount !== movesBefore) {
							msg.messageStubType = msg.messageStubParameters = undefined
							await decrypt()
						}
					}
				}

				if (
					msg.messageStubType === proto.WebMessageInfo.StubType.CIPHERTEXT &&
					msg.messageStubParameters?.[0] === UNSUPPORTED_STATUS_SESSION_ERROR_TEXT
				) {
					logger.warn({ msgId: msg.key.id }, 'status session unsupported by configured repository')
					acked = true
					return sendMessageAck(node, NACK_REASONS.UnrecognizedStanza)
				}

				// Received messages must not go into the retry cache. It answers retry receipts by
				// re-sending the cached message from this account, so caching a received message
				// let its sender get it re-sent under our identity with a forged retry receipt.
				// Messages we send are cached in relayMessage.

				// message failed to decrypt
				if (msg.messageStubType === proto.WebMessageInfo.StubType.CIPHERTEXT && msg.category !== 'peer') {
					// nothing was read, so nothing is missed when the server sends it again
					release()
					if (msg?.messageStubParameters?.[0] === MISSING_KEYS_ERROR_TEXT) {
						acked = true
						return sendMessageAck(node, NACK_REASONS.ParsingError)
					}

					const excludedUnavailableType = getExcludedUnavailableType(node)
					if (msg.messageStubParameters?.[0] === NO_MESSAGE_FOUND_ERROR_TEXT && excludedUnavailableType) {
						// WhatsApp withholds these messages from linked devices (view-once, Restricted chat / ACP,
						// hosted accounts, bot fanout), and the phone never answers a resend for them.
						// WA Web shows a placeholder without asking (WAWebPlaceholder, WAWebUnavailableFanoutPlaceholderType),
						// so emit the stub with the reason.
						if (excludedUnavailableType === 'view_once_unavailable_fanout' || excludedUnavailableType === 'view_once') {
							msg.key.isViewOnce = true
						}

						msg.messageStubParameters = [NO_MESSAGE_FOUND_ERROR_TEXT, excludedUnavailableType]
						acked = true
						await sendMessageAck(node)
					} else if (msg.messageStubParameters?.[0] === NO_MESSAGE_FOUND_ERROR_TEXT) {
						// Message arrived without encryption (e.g. CTWA ads messages).
						// Check if this is eligible for placeholder resend (matching WA Web filters).
						// a lower limit from the server only stops the request, the stub is still emitted
						const maxStubAge = Math.max(PLACEHOLDER_MAX_AGE_SECONDS, getPlaceholderMaxAgeSeconds())
						if (isPlaceholderTooOld(msg.messageTimestamp, maxStubAge)) {
							const messageAge = unixTimestampSeconds() - toNumber(msg.messageTimestamp)
							logger.debug({ msgId: msg.key.id, messageAge }, 'skipping placeholder resend for old message')
							acked = true
							return sendMessageAck(node)
						}

						// Request the real content from the phone via placeholder resend PDO.
						// Upsert the CIPHERTEXT stub as a placeholder (like WA Web's processPlaceholderMsg),
						// and store the requestId in stubParameters[1] so users can correlate
						// with the incoming PDO response event.
						if (
							autoPlaceholderResendEnabled &&
							!isPlaceholderTooOld(msg.messageTimestamp) &&
							(!msg.key.id || !requestedPlaceholderResends.has(getPlaceholderCacheKey(placeholderResendCache, msg.key)))
						) {
							const cleanKey: proto.IMessageKey = {
								remoteJid: msg.key.remoteJid,
								fromMe: msg.key.fromMe,
								id: msg.key.id,
								participant: msg.key.participant
							}
							// Cache the original message metadata so the PDO response handler
							// can preserve key fields (LID details etc.) that the phone may omit
							const msgData: Partial<WAMessage> = {
								key: msg.key,
								messageTimestamp: msg.messageTimestamp,
								pushName: msg.pushName,
								participant: msg.participant,
								verifiedBizName: msg.verifiedBizName,
								statusKind: msg.statusKind
							}
							requestPlaceholderResend(cleanKey, msgData)
								.then(requestId => {
									if (requestId && requestId !== 'RESOLVED') {
										logger.debug(
											{ msgId: msg.key.id, requestId },
											'requested placeholder resend for unavailable message'
										)
										ev.emit('messages.update', [
											{
												key: msg.key,
												update: { messageStubParameters: [NO_MESSAGE_FOUND_ERROR_TEXT, requestId] }
											}
										])
									}
								})
								.catch(err => {
									logger[isConnectionClosed(err) ? 'debug' : 'warn'](
										{ err: describeError(err), msgId: msg.key.id },
										'failed to request placeholder resend for unavailable message'
									)
								})
						}

						acked = true
						await sendMessageAck(node)
						// Don't return — fall through to upsertInboundMessage so the stub is emitted
					} else {
						// Skip retry for expired status messages (>24h old), group status addons included
						if (msg.statusKind === 'personal' || msg.statusKind === 'group' || msg.isGroupStatus) {
							const messageAge = unixTimestampSeconds() - toNumber(msg.messageTimestamp)
							if (messageAge > STATUS_EXPIRY_SECONDS) {
								logger.debug(
									{ msgId: msg.key.id, messageAge, remoteJid: msg.key.remoteJid },
									'skipping retry for expired status message'
								)
								acked = true
								return sendMessageAck(node)
							}
						}

						logger.debug('[handleMessage] Attempting retry request for failed decryption')

						// WAWeb only retry-receipts here; server emits PreKeyLow if prekeys run low.
						// No lock of its own: the outer `messageMutex` already serializes this.
						const retrySent = await attemptRetryRequest(
							node,
							connection,
							statusSessionMode,
							msg.statusKind,
							getRetryReason()
						)

						acked = true
						// The retry receipt already answers the stanza: WA Web sends nothing after it
						// (WAWebHandleMsgSendReceipt). Ack only when no receipt went out, so the
						// server does not keep redelivering the message.
						// Skip the ack if the socket is no longer open. Without
						// this guard, `sendMessageAck` would throw a
						// `Connection Closed` Boom inside the receive pipeline,
						// surfacing as an unhandled rejection that interrupts
						// downstream message handling. The server already moved
						// on; missing an ack on a closed socket is benign.
						// If the connection ended meanwhile, even one that is open again gets no
						// ack, so the server sends the message again.
						if (!retrySent && ws.isOpen && connection === endedConnections) {
							await sendMessageAck(node)
						}
					}
				} else {
					if (msg.key.id && category !== 'peer') {
						const sender = msg.key.participant ?? msg.key.remoteJid!
						messageRetryManager?.cancelPendingPhoneRequest(`${msg.key.id}:${sender}`)
						// the copy that could be read may come from the sender's other address, which is given without a device
						if (alt) messageRetryManager?.cancelPendingPhoneRequest(`${msg.key.id}:${transferDevice(sender, alt)}`)

						// A duplicate may be checking the cache while the first request waits for the phone.
						const resendId = getPlaceholderCacheKey(placeholderResendCache, msg.key)
						const pending = pendingPlaceholderResends.get(resendId)
						if (pending) cancelPlaceholderResend(resendId, pending)
						const armed = ownPlaceholderResendTimers.get(resendId)
						if (armed) cancelPlaceholderResend(resendId, armed.token)
					}

					if (await isBlockedNonAdminMessage(msg)) {
						logger.debug({ key: msg.key }, 'dropped non-admin message in admin-only group')
						acked = true
						return sendMessageAck(node)
					}

					if (
						msg.isGroupStatus &&
						msg.key.remoteJid &&
						msg.key.id &&
						isJidGroup(msg.key.remoteJid) &&
						!normalizeMessageContent(msg.message)?.protocolMessage
					) {
						rememberGroupStatusId(ev, msg.key.remoteJid, msg.key.id)
					}

					const isNewsletter = isJidNewsletter(msg.key.remoteJid!)
					if (!isNewsletter) {
						// no type in the receipt => message delivered
						let type: MessageReceiptType = undefined
						let participant = msg.key.participant
						if (category === 'peer') {
							// special peer message
							type = 'peer_msg'
						} else if (msg.key.fromMe) {
							// message was sent by us from a different device
							type = 'sender'
							// WA Web (WAWebSendDeliveryReceiptJob): 1:1 sender receipts go to the sending device (author),
							// with the chat peer as `recipient`
							const remoteJid = msg.key.remoteJid ?? undefined
							if (
								isPnUser(remoteJid) ||
								isLidUser(remoteJid) ||
								isHostedPnUser(remoteJid) ||
								isHostedLidUser(remoteJid) ||
								isJidMetaAI(remoteJid)
							) {
								participant = author
							}
						} else if (!sendActiveReceipts) {
							type = 'inactive'
						}

						// before the receipt, after which the server doesn't send it again
						isWantedHistory = pendingHistory.receive(msg)
						acked = true
						await answerBeforeClose(node, () =>
							sendReceipt(
								msg.key.remoteJid!,
								participant!,
								[msg.key.id!],
								type,
								// WAWebDeliveryReceiptClassUtils: personal and channel statuses, and group statuses flagged
								// on the stanza; a wrapped post in a plain <message> gets no class
								msg.statusKind === 'personal' || msg.statusKind === 'channel' || isGroupStatusStanza(node)
									? 'status'
									: undefined
							)
						)

						// send ack for history message
						const isAnyHistoryMsg = getHistoryMsg(msg.message!)
						if (isAnyHistoryMsg) {
							// its download can take long
							release()
							// a chunk that is processed gets this receipt when it is finished
							if (!isWantedHistory) {
								await sendHistoryReceipt(msg).catch(error =>
									logger.error({ error, msgId: msg.key.id }, 'failed to send history sync receipt')
								)
							}
						}
					} else {
						acked = true
						await answerBeforeClose(node, () => sendMessageAck(node))
						logger.debug({ key: msg.key }, 'processed newsletter message without receipts')
					}
				}

				if (msg.message?.conditionalRevealMessage) {
					await preProcessScheduledMessage(node, msg)
				} else if (msg.message?.protocolMessage?.type === proto.Message.ProtocolMessage.Type.MESSAGE_UNSCHEDULE) {
					// the message will not be revealed; processMessage removes it like a revoke
					const revealKeyId = parseScheduledMessageMeta(node)?.revealKeyId
					if (revealKeyId) {
						await scheduledMessageLocks.mutex(revealKeyId, async () => {
							const pendingKey = pendingScheduledMessageCacheKey(revealKeyId)
							if (await scheduledMessageCache.get(pendingKey)) {
								await scheduledMessageCache.del(pendingKey)
							} else {
								// a reveal may have claimed it already; it checks this mark before it emits
								await scheduledMessageCache.set(cancelledScheduledMessageCacheKey(revealKeyId), true)
							}
						})
					}
				}

				cleanMessage(msg, authState.creds.me!.id, authState.creds.me!.lid!)

				const upsertType = node.attrs.offline ? 'append' : 'notify'
				if (isWantedHistory) await pendingHistory.process(msg, upsertType)
				else await upsertInboundMessage(msg, upsertType, isWantedHistory)
				maybeAutoImportGroupHistory(msg)
			})
			slot?.release()
			await turn
		} catch (error) {
			if (inbound.isStopped) return

			logger.error(
				{ error: describeError(error), msgId: node.attrs.id, tag: node.tag, type: node.attrs.type },
				'error in handling message'
			)
			if (!acked && ws.isOpen && connection === endedConnections) {
				await sendMessageAck(node, NACK_REASONS.UnhandledError).catch(ackErr =>
					logger.error({ ackErr }, 'failed to ack message after error')
				)
			}
		} finally {
			slot?.release()
			if (inbound.isStopped) handled.stopped++
			if (!--handled.open) {
				handledMessages.delete(connection)
				if (handled.stopped) {
					logger.info({ messages: handled.stopped }, 'left undecrypted messages for the next socket')
				}
			}
		}
	}

	const handleCall = async (node: BinaryNode) => {
		// processNode runs the handler on arrival, before a stanza can wait in the offline queue
		const handlerAck = callHandlerAcks.has(node) ? callHandlerAcks.get(node) : runCallStanzaHandler(node)
		callHandlerAcks.delete(node)
		try {
			const { attrs } = node
			const [infoChild] = getAllBinaryNodeChildren(node)

			if (!infoChild) {
				throw new Boom('Missing call info in call node')
			}

			const status = getCallStatusFromNode(infoChild)

			// calls carry the usernames of the caller and of the people in a group call (WAWebVoipLidUtils)
			if (infoChild.attrs.username && isLidJid(attrs.from)) {
				learnUsernames([{ id: attrs.from, username: infoChild.attrs.username }], attrs.t)
			}

			const groupInfo = getBinaryNodeChild(infoChild, 'group_info')
			if (groupInfo) {
				const entries = getParticipantUsernames(getAllBinaryNodeChildren(groupInfo))
				if (entries.length) {
					learnUsernames(
						entries.filter(({ id }) => isLidJid(id ?? undefined)),
						attrs.t
					)
				}
			}

			const callId = infoChild.attrs['call-id']!
			const from = infoChild.attrs.from! || infoChild.attrs['call-creator']!
			const creator = infoChild.attrs['call-creator'] || from
			const creatorLidUser = isLidUser(creator) || isHostedLidUser(creator) ? jidDecode(creator)?.user : undefined

			const call: WACallEvent = {
				chatId: attrs.from!,
				from,
				callerPn: infoChild.attrs['caller_pn'],
				id: callId,
				date: attrs.t === undefined ? new Date() : new Date(+attrs.t * 1000),
				offline: !!attrs.offline,
				status
			}

			if (status === 'relaylatency') {
				const latencyValue = infoChild.attrs.latency || infoChild.attrs['latency_ms'] || infoChild.attrs['latency-ms']
				const latencyMs = latencyValue ? Number(latencyValue) : undefined
				if (Number.isFinite(latencyMs)) {
					call.latencyMs = latencyMs
				}
			}

			await callLocks.withLock({ namespace: 'call', id: callId }, async () => {
				if (status === 'offer') {
					call.isVideo = !!getBinaryNodeChild(infoChild, 'video')
					call.isGroup = infoChild.attrs.type === 'group' || !!infoChild.attrs['group-jid']
					call.groupJid = infoChild.attrs['group-jid']
					await callOfferCache.set(call.id, call)
				} else {
					const existingCall = await callOfferCache.get<WACallEvent>(call.id)
					if (existingCall) {
						call.isVideo = existingCall.isVideo
						call.isGroup = existingCall.isGroup
						call.callerPn = call.callerPn || existingCall.callerPn
						if (existingCall.groupJid) {
							call.groupJid = existingCall.groupJid
						}
					}

					if (!call.callerPn && creatorLidUser) {
						const pn = await signalRepository.lidMapping.getPNForLID(`${creatorLidUser}@lid`).catch(err => {
							logger.debug({ err }, 'failed to resolve call caller PN from LID')
							return null
						})
						if (pn) {
							call.callerPn = jidNormalizedUser(pn)
						}
					}
				}

				// WhatsApp can send a terminate after a timeout without repeating the offer metadata.
				if (status === 'reject' || status === 'accept' || status === 'terminate') {
					await callOfferCache.del(call.id)
				}

				ev.emit('call', [call])
			})
		} catch (error) {
			logger.error(
				{ error: describeError(error), msgId: node.attrs.id, child: getAllBinaryNodeChildren(node)[0]?.tag },
				'error in handling call'
			)
		} finally {
			if (!handlerAck || !(await handlerAck)) {
				await sendMessageAck(node).catch(ackErr => logger.error({ ackErr }, 'failed to ack call'))
			}
		}
	}

	const handleMessageAck = async (ack: BinaryNode) => {
		const { attrs } = ack
		const { from, id, server_id: serverId } = attrs
		const isNewsletter = isJidNewsletter(from)
		const ackKey = from && id ? messageAckKey(from, id) : undefined
		const pending = ackKey ? pendingMessageAcks.get(ackKey) : undefined
		const mutation = isNewsletter && (attrs.edit === '3' || attrs.edit === '7' || attrs.edit === '8')
		if ((isNewsletter ? !mutation : !attrs.edit) || pending?.mutation) {
			pending?.finish(ack)
		}

		// Channel mutations reuse the post ID, but their ACK only completes the mutation.
		if (mutation || pending?.mutation) {
			return
		}

		const key: WAMessageKey = { remoteJid: from, fromMe: true, id }

		// error in acknowledgement,
		// device could not display the message
		if (attrs.error) {
			const isReachoutTimelocked = attrs.error === String(NACK_REASONS.SenderReachoutTimelocked)

			if (attrs.error === SERVER_ERROR_CODES.MessageAccountRestriction) {
				// 463 = 1:1 message missing privacy token (tctoken) or account reachout timelock.
				// WA Web marks the message failed (WAWebSendMsgRecordAction) and checks timelock
				// state on startup/notifications rather than resending; retrying worsens restrictions.
				logger.warn(
					{ msgId: attrs.id, error: attrs.error },
					'error 463: account restricted or missing tctoken for contact'
				)

				refreshReachoutTimelockOn463()

				const ackFrom = attrs.from
				if (ackFrom && !inFlight463Recoveries.has(ackFrom)) {
					inFlight463Recoveries.add(ackFrom)
					void (async () => {
						try {
							const getPNForLID = signalRepository.lidMapping.getPNForLID.bind(signalRepository.lidMapping)
							const tcStorageJid = await resolveTcTokenJid(ackFrom, getLIDForPN)
							const issueJid = await resolveIssuanceJid(
								ackFrom,
								serverProps.lidTrustedTokenIssueToLid,
								getLIDForPN,
								getPNForLID
							)
							const result = await issuePrivacyTokens([issueJid], unixTimestampSeconds())
							await storeIncomingTcTokens(result, tcStorageJid)
							logger.debug({ from: ackFrom }, 'completed 463 token recovery issuance')
						} catch (err: any) {
							logger.debug({ from: ackFrom, err: err?.message }, 'failed 463 token recovery issuance')
						} finally {
							inFlight463Recoveries.delete(ackFrom)
						}
					})()
				}
			} else if (attrs.error === SERVER_ERROR_CODES.SmaxInvalid) {
				logger.warn(
					{ msgId: attrs.id, error: attrs.error, server: jidDecode(attrs.from)?.server },
					'smax-invalid (479): stanza rejected by server — likely stale device session or malformed addressing'
				)
			} else {
				logger.warn(
					{ msgId: attrs.id, error: attrs.error, class: attrs.class, type: attrs.type },
					'received error in ack'
				)
			}

			// WhatsApp accepted the message before it was sent again, so the other devices have it
			if (ackKey && sentToMissedDevices.has(ackKey)) return

			ev.emit('messages.update', [
				{
					key,
					update: {
						status: WAMessageStatus.ERROR,
						messageStubParameters: isReachoutTimelocked ? [attrs.error, ACCOUNT_RESTRICTED_TEXT] : [attrs.error]
					}
				}
			])
		} else if (isNewsletter && ackKey && serverId) {
			newsletterServerIds.set(ackKey, serverId)
			ev.emit('messages.update', [
				{
					key,
					update: { key: { ...key, server_id: serverId }, status: WAMessageStatus.SERVER_ACK }
				}
			])
		}
	}

	/// processes a node with the given function
	/// and adds the task to the existing buffer if we're buffering events
	const processNodeWithBuffer = async <T>(
		node: BinaryNode,
		identifier: string,
		exec: (node: BinaryNode, offline: boolean) => Promise<T>
	) => {
		ev.buffer()
		await execTask()
		flushEvents(ev, logger)
		openMessages.checkDelivered()

		function execTask() {
			return exec(node, false).catch(err => onUnexpectedError(err, identifier))
		}
	}

	const handleStatus = async (node: BinaryNode) => {
		const from = node.attrs.from
		if (!from || (!isJidStatusBroadcast(from) && !isJidGroup(from) && !isJidNewsletter(from))) {
			offlineSlots.get(node)?.release()
			await sendMessageAck(node, NACK_REASONS.ParsingError)
			return
		}

		await handleMessage(node)
	}

	/** the server has sent everything that waited for this connection, and the last of it may still be in the queue */
	let reportOfflineEnd: (() => void) | undefined
	let offlineEndTimer: NodeJS.Timeout | undefined
	const finishOfflineEnd = () => {
		clearTimeout(offlineEndTimer)
		const report = reportOfflineEnd
		if (!report) return
		reportOfflineEnd = undefined
		// A live stanza may still be holding the events of the last waiting message.
		flushEvents(ev, logger)
		report()
	}

	const offlineNodeProcessor = makeOfflineNodeProcessor(
		new Map<MessageType, (node: BinaryNode) => Promise<void>>([
			// their events go to the app together with those of the nodes around them, every 100 ms at most
			['message', ev.createBufferedFunction(handleMessage)],
			['status', ev.createBufferedFunction(handleStatus)],
			['call', ev.createBufferedFunction(handleCall)],
			['receipt', ev.createBufferedFunction(handleReceipt)],
			['notification', ev.createBufferedFunction(handleNotification)]
		]),
		{
			isWsOpen: () => ws.isOpen,
			onUnexpectedError,
			yieldToEventLoop: nextTurn,
			// A single immediate is enough while still in the previous check phase.
			yieldAgain: () => new Promise(resolve => setImmediate(resolve)),
			onEmpty: finishOfflineEnd
		}
	)

	ws.on('offline-end', (report: () => void) => {
		if (!offlineNodeProcessor.isProcessing) return report()
		reportOfflineEnd = report
		// A store or a handler of the app may never answer, and apps wait for this update.
		clearTimeout(offlineEndTimer)
		offlineEndTimer = setTimeout(() => {
			logger.warn('waiting messages took too long to finish, reporting the end of catch-up')
			try {
				finishOfflineEnd()
			} catch (err) {
				onUnexpectedError(err as Error, 'reporting the end of catch-up')
			}
		}, MAX_OFFLINE_END_WAIT_MS)
	})

	const getNodeChatKey = (node: BinaryNode) => {
		const from = node.attrs.from
		if (!from) return '__no-chat__'
		if (isJidGroup(from) || isJidBroadcast(from) || isJidNewsletter(from)) {
			return getChatKey(from)
		}

		if (isJidMetaAI(from) || (isBotJid(from) && Boolean(getBinaryNodeChild(node, 'bot')))) {
			const metaAttrs = getBinaryNodeChild(node, 'meta')?.attrs
			const targetChat = metaAttrs?.target_chat_jid_lid || metaAttrs?.target_chat_jid
			return getChatKey(targetChat || from)
		}

		const recipient = node.attrs.recipient
		if (recipient) {
			const isLid = isLidUser(from) || isHostedLidUser(from)
			const isFromMe = areJidsSameUser(from, isLid ? authState.creds.me?.lid : authState.creds.me?.id)
			if (isFromMe) {
				return getChatKey(recipient)
			}
		}

		return getChatKey(from)
	}

	const processNode = async (
		type: MessageType,
		node: BinaryNode,
		identifier: string,
		exec: (node: BinaryNode) => Promise<void>
	) => {
		// Fast path: ack and drop ignored JIDs before entering the buffer/queue
		const from = node.attrs.from
		let ignoreJid = from
		if ((type === 'receipt' || type === 'message') && from) {
			const attrs = node.attrs
			const senderJid = type === 'receipt' ? attrs.participant || from : from
			const isLid = isLidUser(senderJid) || isHostedLidUser(senderJid)
			const isNodeFromMe = areJidsSameUser(senderJid, isLid ? authState.creds.me?.lid : authState.creds.me?.id)
			if (type === 'receipt') {
				ignoreJid = !isNodeFromMe || isJidGroup(from) || isJidBroadcast(from) ? from : attrs.recipient
			} else if (isNodeFromMe) {
				if (attrs.category === 'peer') {
					ignoreJid = undefined
				} else if (attrs.recipient) {
					ignoreJid = attrs.recipient
				}
			} else if (isJidMetaAI(from) || (isBotJid(from) && Boolean(getBinaryNodeChild(node, 'bot')))) {
				const metaAttrs = getBinaryNodeChild(node, 'meta')?.attrs
				const targetChat = metaAttrs?.target_chat_jid_lid || metaAttrs?.target_chat_jid
				// ignoring either the bot or the chat it answers in drops the reply
				if (targetChat && !shouldIgnoreJid(from)) {
					ignoreJid = jidNormalizedUser(targetChat)
				}
			}
		}

		if (ignoreJid && ignoreJid !== S_WHATSAPP_NET && shouldIgnoreJid(ignoreJid)) {
			// a plain ack: ignoring a chat is the user's choice, not a failure to report to the server
			await sendMessageAck(node)
			return
		}

		if (type === 'call') {
			callHandlerAcks.set(node, runCallStanzaHandler(node))
		}

		const isOffline = !!node.attrs.offline

		if (isOffline) {
			if (type === 'message' || type === 'status') {
				offlineSlots.set(node, chatOrder.reserve(getNodeChatKey(node), endedConnections))
			}

			offlineNodeProcessor.enqueue(type, node)
		} else {
			await processNodeWithBuffer(node, identifier, exec)
		}
	}

	// recv a message
	ws.on('CB:message', async (node: BinaryNode) => {
		await processNode('message', node, 'processing message', handleMessage)
	})

	ws.on('CB:call', async (node: BinaryNode) => {
		await processNode('call', node, 'handling call', handleCall)
	})

	ws.on('CB:receipt', async node => {
		await processNode('receipt', node, 'handling receipt', handleReceipt)
	})

	// WhatsApp delivers contacts' status updates as a <status> stanza shaped like a
	// status@broadcast <message>. Until it is acked, the server stops delivering the
	// offline backlog and every live message and receipt queued behind it.
	ws.on('CB:status', async (node: BinaryNode) => {
		await processNode('status', node, 'processing status', handleStatus)
	})

	ws.on('CB:notification', async (node: BinaryNode) => {
		await processNode('notification', node, 'handling notification', handleNotification)
	})
	ws.on('CB:ack,class:message', (node: BinaryNode) => {
		handleMessageAck(node).catch(error => onUnexpectedError(error, 'handling message ack'))
	})

	ev.on('call', async ([call]) => {
		if (!call) {
			return
		}

		// missed call + group call notification message generation
		if (call.status === 'timeout' || (call.status === 'offer' && call.isGroup)) {
			const msg: WAMessage = {
				key: {
					remoteJid: call.chatId,
					id: call.id,
					fromMe: false
				},
				messageTimestamp: unixTimestampSeconds(call.date)
			}
			if (call.status === 'timeout') {
				if (call.isGroup) {
					msg.messageStubType = call.isVideo
						? WAMessageStubType.CALL_MISSED_GROUP_VIDEO
						: WAMessageStubType.CALL_MISSED_GROUP_VOICE
				} else {
					msg.messageStubType = call.isVideo ? WAMessageStubType.CALL_MISSED_VIDEO : WAMessageStubType.CALL_MISSED_VOICE
				}
			} else {
				msg.message = { call: { callKey: Buffer.from(call.id) } }
			}

			const protoMsg = proto.WebMessageInfo.fromObject(msg) as WAMessage
			await upsertInboundMessage(protoMsg, call.offline ? 'append' : 'notify')
		}
	})

	/** timestamp of last tctoken prune run — throttles to once per 24h */
	let lastTcTokenPruneTs = 0
	/** dedupe in-flight 463 recovery token issuance by target JID */
	const inFlight463Recoveries = new Set<string>()
	const REACHOUT_TIMELOCK_REFRESH_COOLDOWN_MS = 60_000
	let inFlightReachoutTimelockRefresh = false
	let lastReachoutTimelockRefreshTs: number | undefined

	const refreshReachoutTimelockOn463 = () => {
		const now = Date.now()
		if (
			inFlightReachoutTimelockRefresh ||
			(lastReachoutTimelockRefreshTs !== undefined &&
				now - lastReachoutTimelockRefreshTs < REACHOUT_TIMELOCK_REFRESH_COOLDOWN_MS)
		) {
			return
		}

		inFlightReachoutTimelockRefresh = true
		lastReachoutTimelockRefreshTs = now
		void fetchAccountReachoutTimelock()
			.catch(err => logger.warn({ err }, 'failed to fetch reachout timelock'))
			.finally(() => {
				inFlightReachoutTimelockRefresh = false
			})
	}

	ev.on('connection.update', ({ isOnline, connection, receivedPendingNotifications }) => {
		if (receivedPendingNotifications) pendingHistory.onCaughtUp()

		if (connection === 'open') {
			pendingHistory.onLogin()
			if (tcTokenIndexDirty && !tcTokenIndexTimer && !tcTokenIndexSave) scheduleTcTokenIndexSave()

			// What waited goes to the app while it is handled. The first sync builds chats out of history and settings, so
			// its events stay together
			try {
				if (authState.creds.accountSyncCounter) ev.flush()
			} catch (err) {
				// a listener threw; the login still has to go on
				logger.error({ err }, 'a listener failed on buffered events')
			}

			// what was kept from the last connection doesn't wait for a new stanza
			offlineNodeProcessor.start()
		}

		if (typeof isOnline !== 'undefined') {
			sendActiveReceipts = isOnline
			logger.trace(`sendActiveReceipts set to "${sendActiveReceipts}"`)
		}

		// Prune expired tctokens when coming online, at most once per 24 hours
		// Matches WA Web's CLEAN_TC_TOKENS task
		// Note: don't gate on tcTokenKnownJids.size — the index may still be loading
		if (isOnline) {
			const now = Date.now()
			const DAY_MS = 24 * 60 * 60 * 1000
			if (now - lastTcTokenPruneTs >= DAY_MS) {
				lastTcTokenPruneTs = now
				void pruneExpiredTcTokens()
			}
		}
	})

	registerSocketEndHandler(error => {
		chatOrder.releaseAll()
		newsletterServerIds.clear()
		fallbackBaseKeys.clear()
		firstRetryReplacements.clear()
		sentMessageRecipients.clear()
		migratedSenders.clear()

		// a cache passed in by the caller can outlive this socket, so don't leave entries that block later requests
		for (const [msgId, token] of pendingPlaceholderResends) {
			cancelPlaceholderResend(msgId, token)
		}

		for (const [msgId, { token }] of ownPlaceholderResendTimers) {
			cancelPlaceholderResend(msgId, token)
		}

		if (!config.msgRetryCounterCache && msgRetryCache.close) {
			msgRetryCache.close()
		}

		if (!config.callOfferCache && callOfferCache.close) {
			callOfferCache.close()
		}

		if (!config.scheduledMessageCache && scheduledMessageCache.close) {
			scheduledMessageCache.close()
		}

		identityAssertDebounce.close()
		return finishTcTokenIndex(error)
	})

	registerConnectionEndHandler(error => {
		const isLoggedOut = (error as Boom | undefined)?.output?.statusCode === DisconnectReason.loggedOut
		isConnectionOver = true
		chatOrder.releaseAll()
		lidMigrationLocks = makeLockManager()
		migratedSenders.clear()
		for (const finish of pendingReceipts) finish()
		reportOfflineEnd = undefined
		clearTimeout(offlineEndTimer)
		// The app's call handler may have answered a call already, so the server won't send that one again.
		// Don't count on it for channel posts either, see `isLeftToServer`.
		offlineNodeProcessor.clear(node => !!callHandlerAcks.get(node) || !!isJidNewsletter(node.attrs.from))
		setSentAgain?.(!isLoggedOut)
		if (isLoggedOut) loggedOutConnection = endedConnections - 1
		pendingHistory.onConnectionEnd(isLoggedOut)
		requestedPlaceholderResends.clear()
		sendActiveReceipts = false
		passkeyRequiredNotified = false
		lastReachoutTimelockRefreshTs = undefined
		const messages = openMessages.endConnection()
		const index = finishTcTokenIndex(error)
		return index ? Promise.all([messages, index]).then(() => {}) : messages
	})
	// last, so that everything above knows of the end before anything waits
	registerConnectionEndHandler(() => messageSecretStore.finish())

	async function pruneExpiredTcTokens() {
		if (isConnectionOver || openMessages.isDestroyed) return
		const controller = (tcTokenAbort ??= new AbortController())
		const stopped = () =>
			controller !== tcTokenAbort || controller.signal.aborted || isConnectionOver || openMessages.isDestroyed
		try {
			// Union with the persisted index picks up JIDs added by other layers
			// (history sync) without needing inter-module wiring.
			const persisted = await readTcTokenIndex(authState.keys)
			if (stopped()) return
			for (const jid of persisted) tcTokenKnownJids.add(jid)
			if (!tcTokenKnownJids.size) return

			const jids = [...tcTokenKnownJids]
			const allTokens = await authState.keys.get('tctoken', jids)

			type TcTokenWriteValue = null | { token: Buffer; timestamp?: string; senderTimestamp?: number }
			const writes: { [jid: string]: TcTokenWriteValue } = {}
			const survivors = new Set<string>()
			let mutated = 0

			for (const jid of jids) {
				const entry = allTokens[jid]
				if (!entry) {
					// Tracked but nothing in store — drop from index.
					mutated++
					continue
				}

				const hasPeerToken = !!entry.token?.length
				const peerTokenExpired = hasPeerToken && canDeleteTcToken(entry.timestamp, serverProps.tcTokenLifetime)
				const hasSenderTs = entry.senderTimestamp !== undefined
				const senderTsExpired = hasSenderTs && canDeleteTcToken(entry.senderTimestamp, serverProps.tcTokenSentLifetime)
				const keepPeerToken = hasPeerToken && !peerTokenExpired
				const keepSenderTs = hasSenderTs && !senderTsExpired

				if (!keepPeerToken && !keepSenderTs) {
					writes[jid] = null
					mutated++
				} else if (peerTokenExpired && keepSenderTs) {
					writes[jid] = { token: Buffer.alloc(0), senderTimestamp: entry.senderTimestamp }
					survivors.add(jid)
					mutated++
				} else {
					survivors.add(jid)
				}
			}

			if (!mutated || stopped()) return

			await trackTcTokenWrite(
				Promise.resolve(
					authState.keys.set({
						tctoken: {
							...writes,
							[TC_TOKEN_INDEX_KEY]: {
								token: Buffer.from(JSON.stringify([...survivors]))
							}
						}
					})
				)
			)
			if (controller.signal.aborted) return

			tcTokenKnownJids.clear()
			for (const jid of survivors) tcTokenKnownJids.add(jid)

			logger.debug({ mutated, remaining: survivors.size }, 'pruned expired tctokens')
		} catch (err: any) {
			logger.warn({ err: err?.message }, 'failed to prune expired tctokens')
		}
	}

	const { logout } = sock
	return Object.assign(sock, {
		logout: (msg?: string) => pendingHistory.logout(() => logout(msg)),
		sendMessageAck,
		sendRetryRequest: authState.keys.lidLayout ? afterTransaction(authState.keys, sendRetryRequest) : sendRetryRequest,
		rejectCall,
		setCallStanzaHandler,
		fetchMessageHistory,
		fetchRecentConversations,
		requestPlaceholderResend,
		importGroupHistoryBundle,
		messageRetryManager
	})
}
