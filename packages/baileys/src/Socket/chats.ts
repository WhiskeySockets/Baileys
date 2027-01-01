import { Boom } from '@hapi/boom'
import { randomUUID } from 'crypto'
import { proto } from 'protococktail'
import { DEFAULT_CACHE_TTLS, HISTORY_SYNC_PAUSED_TIMEOUT_MS, PROCESSABLE_HISTORY_TYPES } from '../Defaults'
import type {
	AuthenticationCreds,
	BotListInfo,
	BusinessAgent,
	CacheStore,
	ChatModification,
	ChatMutation,
	ChatNoteInput,
	LTHashState,
	MessageUpsertType,
	PresenceData,
	PrivacyExceptions,
	SocketConfig,
	WABusinessHoursConfig,
	WABusinessProfile,
	WAMediaUpload,
	WAMessage,
	WAPatchCreate,
	WAPatchName,
	WAPresence,
	WAPrivacyCallValue,
	WAPrivacyExceptionCategory,
	WAPrivacyGroupAddValue,
	WAPrivacyMessagesValue,
	WAPrivacyOnlineValue,
	WAPrivacyValue,
	WAReadReceiptsValue,
	WASocketChats
} from '../Types'
import type { ResolvedUsername, UsernameAvailability, UsernameInfo, UsernameUpdate } from '../Types'
import { ALL_WA_PATCH_NAMES, DisconnectReason, QueryIds } from '../Types'
import type { QuickReplyAction } from '../Types/Bussines.js'
import type { LabelActionBody } from '../Types/Label'
import { SyncState } from '../Types/State'
import {
	chatModificationToAppPatch,
	type ChatMutationMap,
	encodeSyncdPatch,
	ensureLTHashStateVersion,
	extractSyncdPatches,
	generateProfilePicture,
	getHistoryMsg,
	isAppStateSyncIrrecoverable,
	isMissingKeyError,
	isUsernameKey,
	newLTHashState,
	normalizeUsername,
	processSyncAction,
	sha256,
	unixTimestampSeconds,
	validateUsername
} from '../Utils'
import { parseAccountDisclosures, parseDisappearingMode, withDisappearingMode } from '../Utils/account-notifications'
import { makeNonAdminMessageCheck } from '../Utils/admin-only-groups'
import { applyAppStatePage, requestAppStateKeys } from '../Utils/app-state'
import { isBotJid } from '../Utils/bot-message'
import { OnDemandLRU } from '../Utils/bounded-lru'
import {
	agentIdOf,
	applyAssignments,
	assignedAgent,
	assignedChats,
	type AssignmentUpdate,
	chatJid,
	describeAgent,
	emitAssignmentUpdate,
	missingAfterSnapshot
} from '../Utils/chat-assignment'
import { describeError } from '../Utils/describe-error'
import { startFirstSync } from '../Utils/first-sync-settings'
import { flushEvents } from '../Utils/flush-events'
import { decodeSyncActionData, encodeSyncActionData } from '../Utils/group-history-toggle'
import { makeKeyedMutex, makeMutex } from '../Utils/make-mutex'
import { claimInboundMessage, makeHandledMessageCache } from '../Utils/message-claim'
import { MessageSecretStore } from '../Utils/message-secret-store'
import type { HistoryChunk } from '../Utils/pending-history'
import {
	applyPrivacyExceptionChanges,
	buildPrivacyExceptionsQuery,
	buildPrivacyExceptionsUpdate,
	parsePrivacyExceptions,
	type PrivacyExceptionChange,
	readPrivacyExceptionChanges,
	refusalCode
} from '../Utils/privacy-exceptions'
import processMessage from '../Utils/process-message'
import { applyServerProps, type SavedServerProps, savedServerProps, SERVER_PROP_CODES } from '../Utils/server-props'
import { makeSmallNodeCache } from '../Utils/small-node-cache'
import { buildTcTokenFromJid, readTcToken } from '../Utils/tc-token-utils'
import { normalizeUserJid } from '../Utils/user-jid'
import { USERNAME_MAX_LENGTH } from '../Utils/username'
import {
	areJidsSameUser,
	assertNodeErrorFree,
	type BinaryNode,
	getBinaryNodeChild,
	getBinaryNodeChildren,
	getBinaryNodeChildString,
	isHostedLidUser,
	isHostedPnUser,
	isJidGroup,
	isLidUser,
	isPnUser,
	jidDecode,
	jidEncode,
	jidNormalizedUser,
	OFFICIAL_BIZ_JID,
	PSA_WID,
	reduceBinaryNodeToDictionary,
	S_WHATSAPP_NET
} from '../WABinary'
import { type StatusData, USyncQuery, type USyncQueryResultList, USyncUser } from '../WAUSync'
import { executeWMexQuery } from './mex'
import { makeSocket } from './socket.js'

// WAWebMexFetchTextStatusListJobQuery
const FETCH_TEXT_STATUS_QUERY_ID = '24072923595647473'
// WAWebMexUpdateTextStatusJobMutation
const UPDATE_TEXT_STATUS_QUERY_ID = '9152604461510864'
// WAWebTextStatusUtils.TEXT_STATUS_DURATION_INFINITE: the About stays until it is changed
const TEXT_STATUS_DURATION_INFINITE = -1

export const buildProfilePictureQueryContent = (
	type: 'preview' | 'image',
	tcTokenContent?: BinaryNode[]
): BinaryNode[] => {
	const picture: BinaryNode = { tag: 'picture', attrs: { type, query: 'url' } }
	if (tcTokenContent?.length) {
		picture.content = tcTokenContent
	}

	return [picture]
}

/** `history` is set if the app was asked about a history notification: its chunk, or `false` if the app doesn't want it */
type InboundUpsert = [msg: WAMessage, type: MessageUpsertType, history?: HistoryChunk | false]

/** hosted devices belong to the plain user, as message keys and WA Web have it (WAWebWidFactory.asUserWidOrThrow) */
const usernameOwner = (jid: string) => {
	const id = jidNormalizedUser(jid)
	if (isHostedLidUser(id)) {
		const user = jidDecode(id)?.user
		return user ? jidEncode(user, 'lid') : ''
	}

	if (isHostedPnUser(id)) {
		const user = jidDecode(id)?.user
		return user ? jidEncode(user, 's.whatsapp.net') : ''
	}

	return id
}

/** normalises a learned username if it is a non-empty string within the length limit; anything else is ignored */
const parseLearnedUsername = (value: unknown): string | undefined => {
	if (typeof value !== 'string') return undefined
	const start = value.startsWith('@') ? 1 : 0
	const len = value.length - start
	if (!len || len > USERNAME_MAX_LENGTH) return undefined
	return start ? value.slice(1) : value
}

const parseServerTimestamp = (t: number | string | undefined) => {
	const n = t === undefined || t === '' ? NaN : Number(t)
	return Number.isSafeInteger(n) && n > 0 ? n : undefined
}

export const makeChatsSocket = (config: SocketConfig) => {
	const {
		logger,
		markOnlineOnConnect,
		fireInitQueries,
		appStateMacVerification,
		shouldIgnoreJid,
		shouldSyncHistoryMessage,
		getMessage,
		persistAllMessageSecrets
	} = config
	const downloadOptions = config.fetchAgent ? { ...config.options, agent: config.fetchAgent } : (config.options ?? {})

	// Each layer adds its methods to the one object that becomes the app's socket. The layers take what they call out of
	// it right away, so a method that an app replaces on its socket never changes what Baileys itself calls.
	const sock = makeSocket(config)
	const {
		ev,
		ws,
		authState,
		generateMessageTag,
		sendNode,
		query,
		signalRepository,
		serverProps,
		onUnexpectedError,
		sendUnifiedSession,
		registerSocketEndHandler,
		registerConnectionEndHandler,
		getMediaHost,
		learnLIDMappings,
		executeUSyncQuery
	} = sock
	const isBlockedNonAdminMessage = makeNonAdminMessageCheck(config, signalRepository.lidMapping, logger)

	const getLIDForPN = signalRepository.lidMapping.getLIDForPN.bind(signalRepository.lidMapping)

	let privacySettings: { [_: string]: string } | undefined
	/** goes up when the settings change, so the answer to an older question isn't kept */
	let privacyGeneration = 0
	const forgetPrivacySettings = () => {
		privacySettings = undefined
		privacyGeneration++
	}

	let syncState: SyncState = SyncState.Connecting

	/**
	 * Per-chat mutex around message decrypt + downstream side effects.
	 * Keyed on `remoteJid` so messages for different chats can decrypt
	 * and project to events in parallel; same-chat messages stay
	 * strictly serialized. Same-chat ordering is required:
	 * `messageRetryManager.addRecentMessage`, the per-chat history
	 * append, and the downstream signal-layer side effects all assume
	 * sequential application per chat.
	 */
	const messageMutex = makeKeyedMutex()

	/** Per-chat mutex around receipt processing. Same rationale as `messageMutex`. */
	const receiptMutex = makeKeyedMutex()

	/**
	 * Per-`WAPatchName` app-state patch mutex, keyed on the patch name so two collections can apply patches in
	 * parallel; same-collection patches still strictly serialize
	 * because their LTHash version chain requires sequential
	 * application (`encodeSyncdPatch` reserves the next version off
	 * the read state and a concurrent patch on the same collection
	 * must wait).
	 */
	const appStatePatchMutex = makeKeyedMutex()

	/** this mutex ensures that notifications are processed in order */
	const notificationMutex = makeMutex()

	// Timeout for AwaitingInitialSync state
	let awaitingSyncTimeout: NodeJS.Timeout | undefined

	// In-memory history sync completion tracking (resets on reconnection)
	const historySyncStatus = {
		initialBootstrapComplete: false,
		recentSyncComplete: false
	}
	let historyDownloads: AbortController | undefined
	const historyDownloadOptions = () => {
		if (!historyDownloads) {
			const controller = (historyDownloads = new AbortController())
			const { signal } = downloadOptions
			// AbortSignal.any needs Node 20.3, and Baileys supports 20.0
			const abort = () => controller.abort(signal?.reason)
			if (signal?.aborted) abort()
			else signal?.addEventListener('abort', abort, { once: true, signal: controller.signal })
		}

		return { ...downloadOptions, signal: historyDownloads.signal }
	}

	let historySyncPausedTimeout: NodeJS.Timeout | undefined

	// Collections blocked on missing app state sync keys (mirrors WA Web's "Blocked" state).
	// When a key arrives via APP_STATE_SYNC_KEY_SHARE, these are re-synced.
	const blockedCollections = new Set<WAPatchName>()
	// asked for once per connection, the phone gets the request even when it is offline now
	const requestedAppStateKeys = new Set<string>()
	let appStateConnection = 0

	const placeholderResendCache =
		config.placeholderResendCache || (makeSmallNodeCache<number>(DEFAULT_CACHE_TTLS.MSG_RETRY) as CacheStore) // 1 hour

	/**
	 * Idempotency cache. The receive path claims the
	 * `(msgId, chat, sender)` key of an inbound message here before it emits
	 * `messages.upsert`, so a redelivered stanza reaches no consumer.
	 * `processMessage` claims the same key for callers that reach it directly. The TTL of 10 minutes covers
	 * typical retry and redelivery windows without keeping entries forever.
	 * The stored value is meaningless: presence alone marks the message as seen.
	 */
	const processedMessageCache = makeHandledMessageCache(10 * 60)
	const recoveredImages = new OnDemandLRU<string, string>(1024, { ttl: 10 * 60 * 1000 })

	const groupImageKey = ({ key, message, messageStubType }: WAMessage) => {
		const { id, remoteJid, participant, fromMe } = key
		if (
			!message?.imageMessage ||
			!id ||
			!participant ||
			fromMe !== false ||
			!remoteJid ||
			!isJidGroup(remoteJid) ||
			messageStubType
		)
			return
		const image = message.imageMessage
		if (
			image.viewOnce ||
			!image.directPath ||
			image.mediaKey?.length !== 32 ||
			image.fileSha256?.length !== 32 ||
			image.fileEncSha256?.length !== 32
		)
			return
		if (
			Object.keys(message).some(
				field => !['imageMessage', 'messageContextInfo', 'senderKeyDistributionMessage'].includes(field)
			)
		)
			return
		return JSON.stringify([remoteJid, participant, id])
	}

	// A phone copy may have a different preview and device list. Keep the full caption,
	// quoted message, mentions and media credentials in the comparison.
	const imageDigest = ({ message }: WAMessage) => {
		const imageMessage = { ...message!.imageMessage }
		delete imageMessage.jpegThumbnail
		delete imageMessage.viewOnce
		const context = { ...message!.messageContextInfo }
		delete context.deviceListMetadata
		delete context.deviceListMetadataVersion
		const messageContextInfo = proto.MessageContextInfo.encode(context).finish().length ? context : undefined
		const bytes = proto.Message.encode({ imageMessage, messageContextInfo }).finish()
		return sha256(Buffer.from(bytes)).toString('base64')
	}

	const rememberPhoneImage = (msg: WAMessage) => {
		const key = groupImageKey(msg)
		if (key) recoveredImages.set(key, imageDigest(msg))
	}

	const isRecoveredImage = (msg: WAMessage) => {
		if (!recoveredImages.size) return false
		const key = groupImageKey(msg)
		const digest = key && recoveredImages.peek(key)
		return digest && digest === imageDigest(msg)
	}

	/**
	 * Secrets of messages we send, receive and sync, kept in the key store so
	 * addons to them decrypt without `getMessage`.
	 */
	const messageSecretStore = new MessageSecretStore(
		authState.keys,
		() => authState.creds.me?.id,
		logger,
		signalRepository.lidMapping,
		persistAllMessageSecrets,
		() => ws.isOpen
	)

	/** helper function to fetch the given app state sync key */
	const getAppStateSyncKey = async (keyId: string) => {
		const { [keyId]: key } = await authState.keys.get('app-state-sync-key', [keyId])
		return key
	}

	const fetchPrivacySettings = async (force = false) => {
		if (!privacySettings || force) {
			const generation = privacyGeneration
			const reply = await query({
				tag: 'iq',
				attrs: {
					xmlns: 'privacy',
					to: S_WHATSAPP_NET,
					type: 'get'
				},
				content: [{ tag: 'privacy', attrs: {} }]
			})
			const privacy = getBinaryNodeChild(reply, 'privacy')
			if (!privacy) throw new Boom('missing privacy settings in query response', { statusCode: 502 })
			const settings = reduceBinaryNodeToDictionary(privacy, 'category')
			if (generation !== privacyGeneration) return settings
			privacySettings = settings
		}

		return privacySettings
	}

	/** helper function to run a privacy IQ query */
	const privacyQuery = async (name: string, value: string) => {
		await query({
			tag: 'iq',
			attrs: {
				xmlns: 'privacy',
				to: S_WHATSAPP_NET,
				type: 'set'
			},
			content: [
				{
					tag: 'privacy',
					attrs: {},
					content: [
						{
							tag: 'category',
							attrs: { name, value }
						}
					]
				}
			]
		})
	}

	const updateMessagesPrivacy = async (value: WAPrivacyMessagesValue) => {
		await privacyQuery('messages', value)
	}

	const updateCallPrivacy = async (value: WAPrivacyCallValue) => {
		await privacyQuery('calladd', value)
	}

	const updateLastSeenPrivacy = async (value: WAPrivacyValue) => {
		await privacyQuery('last', value)
	}

	const updateOnlinePrivacy = async (value: WAPrivacyOnlineValue) => {
		await privacyQuery('online', value)
	}

	const updateProfilePicturePrivacy = async (value: WAPrivacyValue) => {
		await privacyQuery('profile', value)
	}

	const updateStatusPrivacy = async (value: WAPrivacyValue) => {
		await privacyQuery('status', value)
	}

	const updateReadReceiptsPrivacy = async (value: WAReadReceiptsValue) => {
		await privacyQuery('readreceipts', value)
	}

	const updateGroupsAddPrivacy = async (value: WAPrivacyGroupAddValue) => {
		await privacyQuery('groupadd', value)
	}

	const fetchPrivacyExceptions = async (category: WAPrivacyExceptionCategory): Promise<PrivacyExceptions> => {
		const fetchList = (addressingMode: PrivacyExceptions['addressingMode']) =>
			query({
				tag: 'iq',
				attrs: { xmlns: 'privacy', to: S_WHATSAPP_NET, type: 'get' },
				content: [buildPrivacyExceptionsQuery(category, addressingMode)]
			})

		// WA Web asks by phone number when the LID form is refused (WAWebQueryPrivacyDisallowedListUtil)
		const reply = await fetchList('lid').catch(err => {
			const code = refusalCode(err)
			if (code === undefined || code === 429) throw err
			logger.debug({ err, category }, 'privacy exceptions refused by LID, asking by phone number')
			return fetchList('pn')
		})
		const { exceptions, pairs } = parsePrivacyExceptions(reply, category)
		learnUsernames(exceptions.users.map(({ lid, username }) => ({ id: lid, username })))
		await learnLIDMappings(pairs).catch(err =>
			logger.warn(
				{ err: describeError(err), pairs: pairs.length },
				'failed to store the LID mappings of the privacy exceptions'
			)
		)
		return exceptions
	}

	const updatePrivacyExceptions = async (
		current: PrivacyExceptions,
		{ add = [], remove = [] }: { add?: string[]; remove?: string[] }
	): Promise<PrivacyExceptions> => {
		const { added, removed, lids, pns } = readPrivacyExceptionChanges(add, remove)
		const { lidMapping } = signalRepository
		// the list can be older than a number change, so what is stored now comes first
		const lidOf = new Map<string, string>()
		const numberOf = new Map<string, string>()
		for (const { lid, phoneNumber } of current.users) {
			if (!lid || !phoneNumber) continue
			lidOf.set(phoneNumber, lid)
			numberOf.set(lid, phoneNumber)
		}

		for (const pair of (pns.length && (await lidMapping.getLIDsForPNs(pns))) || []) {
			lidOf.set(jidNormalizedUser(pair.pn), jidNormalizedUser(pair.lid))
		}

		const allLids = [...new Set([...lids, ...pns.flatMap(pn => lidOf.get(pn) ?? [])])]
		for (const pair of (allLids.length && (await lidMapping.getPNsForLIDs(allLids))) || []) {
			numberOf.set(jidNormalizedUser(pair.lid), jidNormalizedUser(pair.pn))
		}

		const describe = (jid: string, action: 'add' | 'remove'): [string, PrivacyExceptionChange] => {
			const lid = lids.includes(jid) ? jid : lidOf.get(jid)
			const phoneNumber = lid === jid ? numberOf.get(jid) : ((lid && numberOf.get(lid)) ?? jid)
			const id = lid ?? jid
			return [id, { action, id, ...(lid && { lid }), ...(phoneNumber && { phoneNumber }) }]
		}

		const additions = new Map([...added].map(jid => describe(jid, 'add')))
		const removals = new Map([...removed].map(jid => describe(jid, 'remove')))
		if ([...additions.keys()].some(id => removals.has(id))) {
			throw new Boom('The same person is both added and removed', { statusCode: 400 })
		}

		const changes = [...additions.values(), ...removals.values()]
		const conflict = () =>
			new Boom('The privacy exceptions changed on another device, read them again', { statusCode: 409, data: 409 })
		const reply = await query({
			tag: 'iq',
			attrs: { xmlns: 'privacy', to: S_WHATSAPP_NET, type: 'set' },
			content: [buildPrivacyExceptionsUpdate(current, changes)]
		}).catch(err => {
			throw refusalCode(err) === 409 ? conflict() : err
		})

		// a refused category comes in a successful reply (WAWebSetPrivacyJob)
		const category = getBinaryNodeChild(getBinaryNodeChild(reply, 'privacy'), 'category')
		const error = getBinaryNodeChild(category, 'error')
		if (error || category?.attrs.value === 'error') {
			const code = Number(error?.attrs.code) || 500
			throw code === 409
				? conflict()
				: new Boom(error?.attrs.text || 'WhatsApp refused the privacy exceptions', { statusCode: code, data: code })
		}

		const dhash = category?.attrs.dhash
		privacyGeneration++
		if (privacySettings) privacySettings = { ...privacySettings, [current.category]: 'contact_blacklist' }
		if (!dhash)
			throw new Boom('missing the new version of the privacy exceptions, read them again', { statusCode: 502 })

		return { ...current, users: applyPrivacyExceptionChanges(current.users, changes), dhash }
	}

	const updateDefaultDisappearingMode = async (duration: number) => {
		await query({
			tag: 'iq',
			attrs: {
				xmlns: 'disappearing_mode',
				to: S_WHATSAPP_NET,
				type: 'set'
			},
			content: [
				{
					tag: 'disappearing_mode',
					attrs: {
						duration: duration.toString()
					}
				}
			]
		})
	}

	const fetchDefaultDisappearingMode = async () => {
		const reply = await query({
			tag: 'iq',
			attrs: { xmlns: 'disappearing_mode', to: S_WHATSAPP_NET, type: 'get' }
		})
		const mode = parseDisappearingMode(getBinaryNodeChild(reply, 'disappearing_mode'))
		if (!mode) throw new Boom('missing the disappearing mode in query response', { statusCode: 502 })

		const accountSettings = withDisappearingMode(authState.creds.accountSettings, mode)
		if (accountSettings) ev.emit('creds.update', { accountSettings })
		return mode
	}

	const fetchAccountDisclosures = async () => {
		const reply = await query({
			tag: 'iq',
			attrs: { xmlns: 'tos', to: S_WHATSAPP_NET, type: 'get' },
			content: [{ tag: 'get_user_disclosures', attrs: { t: unixTimestampSeconds().toString() } }]
		})
		return parseAccountDisclosures(reply)
	}

	const getBotListV2 = async () => {
		const resp = await query({
			tag: 'iq',
			attrs: {
				xmlns: 'bot',
				to: S_WHATSAPP_NET,
				type: 'get'
			},
			content: [
				{
					tag: 'bot',
					attrs: {
						v: '2'
					}
				}
			]
		})

		const botNode = getBinaryNodeChild(resp, 'bot')

		const botList: BotListInfo[] = []
		for (const section of getBinaryNodeChildren(botNode, 'section')) {
			if (section.attrs.type === 'all') {
				for (const bot of getBinaryNodeChildren(section, 'bot')) {
					botList.push({
						jid: bot.attrs.jid!,
						personaId: bot.attrs['persona_id']!
					})
				}
			}
		}

		return botList
	}

	/** WAWebMexFetchTextStatusListJob: the privacy token lets contacts who haven't saved us share their About */
	const fetchTextStatuses = async (jids: string[]) => {
		const input = await Promise.all(
			jids.map(async jid => {
				// tokens come from chats, whose LID is known already, so don't look up the others one by one
				const token = await readTcToken({ authState, signalRepository, serverProps }, jid, logger, { useUSync: false })
				return { jid, ...(token ? { privacy_token: { tctoken: Buffer.from(token).toString('base64') } } : {}) }
			})
		)
		const entries = await executeWMexQuery<
			| ({
					jid: string
					text?: string | null
					emoji?: { content?: string | null } | null
					ephemeral_duration_sec?: number | null
					last_update_time?: string | number | null
			  } | null)[]
			| null
		>({ input }, FETCH_TEXT_STATUS_QUERY_ID, 'xwa2_text_status_list', query, generateMessageTag)

		const statuses = new Map<string, StatusData>()
		for (const entry of entries || []) {
			if (!entry?.jid) {
				continue
			}

			const duration = Number(entry.ephemeral_duration_sec)
			const updatedAt = Number(entry.last_update_time)
			statuses.set(jidNormalizedUser(entry.jid), {
				status: entry.text || null,
				// the same date the older query gives when there is none; negative values mean there never was an About
				setAt: new Date(updatedAt > 0 ? updatedAt * 1000 : 0),
				...(entry.emoji?.content ? { emoji: entry.emoji.content } : {}),
				...(duration > 0 ? { duration } : {})
			})
		}

		return statuses
	}

	/** get the About of one or more users */
	const fetchStatus = async (...jids: string[]): Promise<USyncQueryResultList[] | undefined> => {
		const users = [...new Set(jids.map(jid => jidNormalizedUser(jid) || jid))]
		const found = new Map<string, USyncQueryResultList>()
		const mexUsers = users.filter(
			jid => !!isPnUser(jid) || !!isLidUser(jid) || !!isHostedPnUser(jid) || !!isHostedLidUser(jid)
		)
		if (mexUsers.length) {
			try {
				for (const [id, status] of await fetchTextStatuses(mexUsers)) {
					found.set(id, { id, status })
				}
			} catch (err) {
				logger.debug({ err }, 'could not fetch text statuses, using the older query')
			}
		}

		const unanswered = users.filter(jid => {
			const about = found.get(jid)?.status as StatusData | undefined
			return !about?.status && !about?.emoji
		})
		if (!unanswered.length) {
			return [...found.values()]
		}

		const usyncQuery = new USyncQuery().withStatusProtocol()
		for (const jid of unanswered) {
			usyncQuery.withUser(new USyncUser().withId(jid))
		}

		try {
			const result = await executeUSyncQuery(usyncQuery)
			for (const item of result?.list || []) {
				const id = jidNormalizedUser(item.id)
				if (!found.has(id) || (item.status as StatusData | undefined)?.status) {
					found.set(id, item)
				}
			}

			return result || found.size ? [...found.values()] : undefined
		} catch (err) {
			if (unanswered.some(jid => !found.has(jid))) {
				throw err
			}

			logger.debug({ err }, 'older status query failed, keeping the empty answers')
			return [...found.values()]
		}
	}

	/**
	 * Fetch each user's default disappearing-message mode from their account privacy settings
	 * (USync `disappearing_mode`). This is the account default for new chats, not the active
	 * per-chat timer of an existing conversation. Per-chat timers arrive on `chats.update`
	 * (`ephemeralExpiration`) for 1:1 chats and on `groupMetadata(jid).ephemeralDuration` for groups.
	 */
	const fetchDisappearingDuration = async (...jids: string[]) => {
		const usyncQuery = new USyncQuery().withDisappearingModeProtocol()

		for (const jid of jids) {
			usyncQuery.withUser(new USyncUser().withId(jid))
		}

		const result = await executeUSyncQuery(usyncQuery)
		if (result) {
			return result.list
		}
	}

	/** update the profile picture for yourself or a group */
	const updateProfilePicture = async (
		jid: string,
		content: WAMediaUpload,
		dimensions?: { width: number; height: number }
	) => {
		let targetJid
		if (!jid) {
			throw new Boom(
				'Illegal no-jid profile update. Please specify either your ID or the ID of the chat you wish to update'
			)
		}

		if (jidNormalizedUser(jid) !== jidNormalizedUser(authState.creds.me!.id)) {
			targetJid = jidNormalizedUser(jid) // in case it is someone other than us
		} else {
			targetJid = undefined
		}

		const { img } = await generateProfilePicture(content, dimensions)
		await query({
			tag: 'iq',
			attrs: {
				to: S_WHATSAPP_NET,
				type: 'set',
				xmlns: 'w:profile:picture',
				...(targetJid ? { target: targetJid } : {})
			},
			content: [
				{
					tag: 'picture',
					attrs: { type: 'image' },
					content: img
				}
			]
		})
	}

	/** remove the profile picture for yourself or a group */
	const removeProfilePicture = async (jid: string) => {
		let targetJid
		if (!jid) {
			throw new Boom(
				'Illegal no-jid profile update. Please specify either your ID or the ID of the chat you wish to update'
			)
		}

		if (jidNormalizedUser(jid) !== jidNormalizedUser(authState.creds.me!.id)) {
			targetJid = jidNormalizedUser(jid) // in case it is someone other than us
		} else {
			targetJid = undefined
		}

		await query({
			tag: 'iq',
			attrs: {
				to: S_WHATSAPP_NET,
				type: 'set',
				xmlns: 'w:profile:picture',
				...(targetJid ? { target: targetJid } : {})
			}
		})
	}

	/** update the profile status (About) for yourself; `duration` is in seconds, without it the About stays */
	const updateProfileStatus = async (
		status: string,
		{ emoji, duration }: { emoji?: string; duration?: number } = {}
	) => {
		if (duration !== undefined && !(Number.isInteger(duration) && duration > 0)) {
			throw new Boom('The duration must be a whole number of seconds above 0', { statusCode: 400 })
		}

		const text = status === '' ? null : status
		// WAWebTextStatusParseUtils: clearing the About sends 0
		const ephemeralDurationSec = text === null && !emoji ? 0 : (duration ?? TEXT_STATUS_DURATION_INFINITE)
		const result = await executeWMexQuery<{ result?: string }>(
			{
				input: {
					text,
					...(emoji ? { emoji: { content: emoji } } : {}),
					ephemeral_duration_sec: ephemeralDurationSec
				}
			},
			UPDATE_TEXT_STATUS_QUERY_ID,
			'xwa2_update_text_status',
			query,
			generateMessageTag
		)
		if (result?.result !== 'SUCCESS') {
			throw new Boom('Failed to update profile status', { statusCode: 400, data: result })
		}
	}

	const updateProfileName = async (name: string) => {
		await chatModify({ pushNameSetting: name }, '')
	}

	// WA Web sends one session id with the availability checks and the set that follows them
	// (WAWebUsernameCreationActionLogger.getSessionId)
	const usernameSessionId = randomUUID()

	const assertValidUsername = (username: string) => {
		const error = validateUsername(username)
		if (error) {
			throw new Boom(`Invalid username: ${error}`, { statusCode: 400, data: { error } })
		}
	}

	const updateMeUsername = (username: string | null) => {
		if (authState.creds.me && authState.creds.me.username !== (username ?? undefined)) {
			ev.emit('creds.update', { me: { ...authState.creds.me, username: username ?? undefined } })
		}
	}

	/** serializes username reads and changes, so a stale read never overwrites `creds.me.username` */
	const usernameMutex = makeMutex()

	/** fetch your own username, its state and its username key */
	const getUsername = (): Promise<UsernameInfo> => usernameMutex.mutex(fetchUsername)

	/**
	 * Applies your username from an account sync notification, after any username read or change
	 * already in flight, so their older answer cannot overwrite it.
	 * @internal
	 */
	const applySyncedOwnUsername = (username: string | null, timestamp?: number | string) => {
		const ts = parseServerTimestamp(timestamp)
		return usernameMutex.mutex(() => {
			const meLid = authState.creds.me?.lid ? usernameOwner(authState.creds.me.lid) : ''
			if (meLid && isStaleUsername(meLid, ts)) return
			updateMeUsername(username)
		})
	}

	const fetchUsername = async (): Promise<UsernameInfo> => {
		try {
			const result = await executeWMexQuery<{
				username_info?: { username?: string | null; state?: string | null; pin?: string | null } | null
			} | null>({}, QueryIds.USERNAME_GET, 'xwa2_username_get', query, generateMessageTag)
			const info = result?.username_info
			const username = info?.username ? normalizeUsername(info.username) : null
			updateMeUsername(username)
			return {
				username,
				state: info?.state === 'ACTIVE' || info?.state === 'RESERVED' ? info.state : null,
				key: info?.pin || null
			}
		} catch (error) {
			// no username set (WAWebMexGetUsernameJob)
			if (error instanceof Boom && error.output.statusCode === 404) {
				updateMeUsername(null)
				return { username: null, state: null, key: null }
			}

			throw error
		}
	}

	const sendSetUsername = async (variables: Record<string, unknown>) => {
		const result = await executeWMexQuery<{ result?: string } | null>(
			variables,
			QueryIds.USERNAME_SET,
			'xwa2_username_set',
			query,
			generateMessageTag
		)
		if (result?.result !== 'SUCCESS') {
			throw new Boom('Failed to set username', { statusCode: 400, data: result })
		}
	}

	/** set or change your own username. Throws a Boom with a `UsernameErrorCode` status when WhatsApp refuses it */
	const setUsername = async (username: string) => {
		username = normalizeUsername(username)
		assertValidUsername(username)
		await usernameMutex.mutex(async () => {
			const { state } = await fetchUsername()
			await sendSetUsername({
				input: username,
				reserved: state === 'RESERVED',
				session_id: usernameSessionId,
				source: 'USER_INPUT'
			})
			updateMeUsername(username)
		})
	}

	/** remove your own username */
	const removeUsername = () =>
		usernameMutex.mutex(async () => {
			// an empty variables object removes the username (WAWebMexSetUsernameJob)
			await sendSetUsername({})
			updateMeUsername(null)
		})

	/** check whether a username can be taken, with suggestions from WhatsApp when it cannot */
	const checkUsernameAvailability = async (username: string): Promise<UsernameAvailability> => {
		username = normalizeUsername(username)
		assertValidUsername(username)
		const result = await executeWMexQuery<{ result?: string; suggestions?: string[] | null } | null>(
			{ input: username, session_id: usernameSessionId, source: 'USER_INPUT' },
			QueryIds.USERNAME_CHECK,
			'xwa2_username_check',
			query,
			generateMessageTag
		)
		return {
			available: result?.result === 'SUCCESS',
			suggestions: result?.suggestions ?? []
		}
	}

	const sendSetUsernameKey = async (variables: { pin?: string }) => {
		const result = await executeWMexQuery<{ result?: string } | null>(
			variables,
			QueryIds.USERNAME_KEY_SET,
			'xwa2_username_pin_set',
			query,
			generateMessageTag
		)
		if (result?.result !== 'SUCCESS') {
			throw new Boom('Failed to set username key', { statusCode: 400, data: result })
		}
	}

	/** set the username key (PIN) people must enter to start a chat with you by username */
	const setUsernameKey = async (key: string) => {
		if (!isUsernameKey(key)) {
			throw new Boom('Invalid username key, expected 4 digits or 6 uppercase letters and digits', {
				statusCode: 400
			})
		}

		await sendSetUsernameKey({ pin: key })
	}

	/** remove the username key, so anyone with your username can start a chat with you */
	const removeUsernameKey = async () => {
		// an empty variables object removes the key (WAWebMexSetUsernameKeyJob)
		await sendSetUsernameKey({})
	}

	let usernamesEnded = false
	// last username the app was told per user (empty once removed), allocated on first entry and released on socket end
	const knownUsernames = new OnDemandLRU<string, string>(5_000)
	// server timestamps (seconds) of explicit username changes/removals by LID
	const explicitUsernameChanges = new OnDemandLRU<string, number>(1_000)

	const isStaleUsername = (id: string, ts: number | undefined) =>
		!!ts && isLidUser(id) && ts < (explicitUsernameChanges.get(id) ?? 0)

	const cacheUsername = (id: string, value: string, explicitAt?: number) => {
		if (usernamesEnded) return
		knownUsernames.set(id, value)
		if (explicitAt !== undefined && isLidUser(id)) {
			explicitUsernameChanges.set(id, explicitAt)
		}
	}

	/** emit `contacts.update` for usernames learned from WhatsApp, the way WA Web updates its contact records */
	const learnUsernames = (
		updates: (UsernameUpdate & { timestamp?: number })[],
		timestamp?: number | string,
		explicit?: boolean
	) => {
		const ts = parseServerTimestamp(timestamp)
		let contacts: { id: string; username: string | undefined }[] | undefined
		for (const update of updates) {
			if (!update.id) continue

			const username = update.username === null ? null : parseLearnedUsername(update.username)
			if (username === undefined) continue

			const id = usernameOwner(update.id)
			if (!id || shouldIgnoreJid(id)) continue

			const value = username ?? ''
			const explicitAt = explicit ? ts : undefined
			if (knownUsernames.get(id) === value) {
				if (explicitAt && isLidUser(id) && explicitAt > (explicitUsernameChanges.peek(id) ?? 0)) {
					cacheUsername(id, value, explicitAt)
				}

				continue
			}

			if (isStaleUsername(id, update.timestamp ?? ts)) continue

			cacheUsername(id, value, explicitAt)
			// a removed username is sent as an explicit `undefined`, which Object.assign and spreads apply
			;(contacts ??= []).push({ id, username: username ?? undefined })
		}

		if (contacts) ev.emit('contacts.update', contacts)
	}

	/** the username of a user (without `@`), if it is known */
	const getKnownUsername = (jid: string): string | undefined => {
		const { me } = authState.creds
		if (!knownUsernames.size && !me?.username) return undefined

		const id = usernameOwner(jid)
		// setUsername and removeUsername only change the credentials
		if (me?.lid && id === jidNormalizedUser(me.lid)) {
			return me.username ? normalizeUsername(me.username) : undefined
		}

		return knownUsernames.get(id) || undefined
	}

	/** fetch the usernames of users. `null` means the user has no username */
	const fetchUsernames = async (...jids: string[]) => {
		const usyncQuery = new USyncQuery().withUsernameProtocol()
		for (const jid of jids) {
			usyncQuery.withUser(new USyncUser().withId(jid))
		}

		const result = await executeUSyncQuery(usyncQuery)
		const usernames = (result?.list ?? []).map(({ id, username }) => ({
			id,
			// an empty <username> means the user has none (WAWebHandleUsernameSync)
			username: typeof username === 'string' ? username : null
		}))
		learnUsernames(usernames)
		return usernames
	}

	/**
	 * find the account behind a username, as WA Web does when you search for one (WAWebQueryExistsJob).
	 * Pass the username key when the account has one
	 */
	const resolveUsername = async (username: string, { key }: { key?: string } = {}): Promise<ResolvedUsername> => {
		username = normalizeUsername(username)
		const result = await query({
			tag: 'iq',
			attrs: { to: S_WHATSAPP_NET, type: 'get', xmlns: 'usync' },
			content: [
				{
					tag: 'usync',
					attrs: { context: 'interactive', mode: 'query', sid: generateMessageTag(), last: 'true', index: '0' },
					content: [
						{ tag: 'query', attrs: {}, content: [{ tag: 'contact', attrs: { addressing_mode: 'lid' } }] },
						{
							tag: 'list',
							attrs: {},
							content: [
								{
									tag: 'user',
									attrs: {},
									content: [{ tag: 'contact', attrs: { username, ...(key ? { pin: key } : {}) } }]
								}
							]
						}
					]
				}
			]
		})

		const list = getBinaryNodeChildren(getBinaryNodeChild(getBinaryNodeChild(result, 'usync'), 'list'), 'user')
		const contact = getBinaryNodeChild(list[0], 'contact')
		if (list.length !== 1 || !contact) {
			return null
		}

		assertNodeErrorFree(contact)
		if (contact.attrs.type === 'out') {
			return null
		}

		// the server leaves out the jid when the username key is missing or wrong
		if (!list[0]!.attrs.jid) {
			return { keyRequired: true }
		}

		const lid = usernameOwner(list[0]!.attrs.jid)
		const learned = parseLearnedUsername(contact.attrs.username || username)
		if (lid && learned) cacheUsername(lid, learned)
		const resolved = learned ?? (contact.attrs.username ? normalizeUsername(contact.attrs.username) : username)
		ev.emit('contacts.upsert', [{ id: lid, ...(learned ? { username: learned } : {}) }])
		return { lid, username: resolved }
	}

	const fetchBlocklist = async () => {
		const result = await query({
			tag: 'iq',
			attrs: {
				xmlns: 'blocklist',
				to: S_WHATSAPP_NET,
				type: 'get'
			}
		})

		const items = getBinaryNodeChildren(getBinaryNodeChild(result, 'list'), 'item')
		// blocked accounts can carry their username (WASmaxInBlocklistsUsernameMixin)
		let usernames: UsernameUpdate[] | undefined
		for (const { attrs } of items) {
			if (attrs.username) (usernames ??= []).push({ id: attrs.jid, username: attrs.username })
		}

		if (usernames) learnUsernames(usernames)
		const blocklist = items.map(n => n.attrs.jid)
		// the IQ returns the whole list, so WA Web replaces its stored blocklist with it
		ev.emit('blocklist.set', { blocklist: blocklist.filter((jid): jid is string => !!jid) })
		return blocklist
	}

	const updateBlockStatus = async (jid: string, action: 'block' | 'unblock') => {
		const normalizedJid = jidNormalizedUser(jid)
		const itemAttrs: BinaryNode['attrs'] = { action }

		if (isLidUser(normalizedJid) || isHostedLidUser(normalizedJid)) {
			itemAttrs.jid = normalizedJid

			if (action === 'block') {
				// a block names the person a second way, and WA Web says so when it has none (WAWebBlockUserJob)
				const pn = await signalRepository.lidMapping.getPNForLID(normalizedJid)
				const username = pn ? undefined : getKnownUsername(normalizedJid)
				if (pn) {
					itemAttrs.pn_jid = jidNormalizedUser(pn)
				} else if (username) {
					itemAttrs.username = username
				} else {
					itemAttrs.unknown_identifier = 'true'
				}
			}
		} else if (isPnUser(normalizedJid) || isHostedPnUser(normalizedJid)) {
			const mapped = await signalRepository.lidMapping.getLIDForPN(normalizedJid)
			if (!mapped) {
				throw new Boom(`Unable to resolve LID for PN JID: ${jid}`, { statusCode: 400 })
			}

			itemAttrs.jid = jidNormalizedUser(mapped)

			if (action === 'block') {
				itemAttrs.pn_jid = normalizedJid
			}
		} else {
			throw new Boom(`Invalid jid: ${jid}`, { statusCode: 400 })
		}

		await query({
			tag: 'iq',
			attrs: {
				xmlns: 'blocklist',
				to: S_WHATSAPP_NET,
				type: 'set'
			},
			content: [
				{
					tag: 'item',
					attrs: itemAttrs
				}
			]
		})
	}

	const getBusinessProfile = async (jid: string): Promise<WABusinessProfile | void> => {
		const results = await query({
			tag: 'iq',
			attrs: {
				to: 's.whatsapp.net',
				xmlns: 'w:biz',
				type: 'get'
			},
			content: [
				{
					tag: 'business_profile',
					attrs: { v: '244' },
					content: [
						{
							tag: 'profile',
							attrs: { jid }
						}
					]
				}
			]
		})

		const profileNode = getBinaryNodeChild(results, 'business_profile')
		const profiles = getBinaryNodeChild(profileNode, 'profile')
		if (profiles) {
			const websites = getBinaryNodeChildren(profiles, 'website')
				.map(site => {
					const content = site.content
					if (Buffer.isBuffer(content) || content instanceof Uint8Array) {
						return Buffer.from(content).toString('utf-8')
					}

					return typeof content === 'string' ? content : ''
				})
				.filter(Boolean)
			const categories = getBinaryNodeChild(profiles, 'categories')
			const areas = getBinaryNodeChild(profiles, 'service_areas')
			const cart = getBinaryNodeChildString(getBinaryNodeChild(profiles, 'profile_options'), 'cart_enabled')
			const readNumber = (node: BinaryNode | undefined, tag: string) => {
				const text = getBinaryNodeChildString(node, tag)
				return text?.trim() && Number.isFinite(Number(text)) ? Number(text) : undefined
			}

			const businessHours = getBinaryNodeChild(profiles, 'business_hours')
			const businessHoursConfig = businessHours
				? getBinaryNodeChildren(businessHours, 'business_hours_config')
				: undefined
			return {
				latitude: readNumber(profiles, 'latitude'),
				longitude: readNumber(profiles, 'longitude'),
				priceTier: getBinaryNodeChild(profiles, 'price_tier')?.attrs.id,
				cartEnabled: cart === undefined ? undefined : cart === 'true',
				categories:
					categories &&
					getBinaryNodeChildren(categories, 'category').flatMap(({ attrs, content }) => {
						const name =
							typeof content === 'string'
								? content
								: content instanceof Uint8Array
									? Buffer.from(content).toString('utf8')
									: ''
						return attrs.id ? [{ id: attrs.id, name }] : []
					}),
				serviceAreas:
					areas &&
					getBinaryNodeChildren(areas, 'service_area').flatMap(area => {
						const center = getBinaryNodeChild(area, 'area_center')
						const latitude = readNumber(center, 'latitude')
						const longitude = readNumber(center, 'longitude')
						const radius = readNumber(area, 'area_radius_meters')
						if (latitude === undefined || longitude === undefined || radius === undefined) return []
						return [
							{ latitude, longitude, radius, areaDescription: getBinaryNodeChildString(area, 'area_description') ?? '' }
						]
					}),
				wid: profiles.attrs?.jid,
				address: getBinaryNodeChildString(profiles, 'address'),
				description: getBinaryNodeChildString(profiles, 'description') || '',
				website: websites,
				email: getBinaryNodeChildString(profiles, 'email'),
				category: getBinaryNodeChildString(categories, 'category'),
				business_hours: {
					note: getBinaryNodeChildString(businessHours, 'business_hours_note'),
					timezone: businessHours?.attrs?.timezone,
					business_config: businessHoursConfig?.map(({ attrs }) => attrs as unknown as WABusinessHoursConfig)
				}
			}
		}
	}

	const cleanDirtyBits = async (type: 'account_sync' | 'groups', fromTimestamp?: number | string) => {
		logger.info({ fromTimestamp }, 'clean dirty bits ' + type)
		await sendNode({
			tag: 'iq',
			attrs: {
				to: S_WHATSAPP_NET,
				type: 'set',
				xmlns: 'urn:xmpp:whatsapp:dirty',
				id: generateMessageTag()
			},
			content: [
				{
					tag: 'clean',
					attrs: {
						type,
						...(fromTimestamp ? { timestamp: fromTimestamp.toString() } : null)
					}
				}
			]
		})
	}

	const statusMuteAliases = async (mutations: ChatMutation[]) => {
		const pns: string[] = []
		const lids: string[] = []
		for (const { index, syncAction } of mutations) {
			if (index[0] !== 'userStatusMute' || typeof syncAction.value?.userStatusMuteAction?.muted !== 'boolean') continue
			const jid = normalizeUserJid(index[1])
			if (!jid) continue
			if (isPnUser(jid)) pns.push(jid)
			if (isLidUser(jid)) lids.push(jid)
		}

		// A missing local alias must not prevent delivery of a synced preference.
		const aliases = new Map<string, string>()
		const { lidMapping } = signalRepository
		try {
			const pairs = await Promise.all([
				pns.length ? lidMapping.getLIDsForPNs(pns, { useUSync: false }) : null,
				lids.length ? lidMapping.getPNsForLIDs(lids) : null
			])
			for (const batch of pairs) {
				for (const { pn, lid } of batch ?? []) {
					aliases.set(jidNormalizedUser(pn), jidNormalizedUser(lid))
					aliases.set(jidNormalizedUser(lid), jidNormalizedUser(pn))
				}
			}
		} catch {
			logger.warn('could not read local status poster aliases')
		}

		return aliases
	}

	const firstSync = authState.creds.accountSyncCounter ? undefined : startFirstSync(ev)
	if (firstSync) {
		ev.on('creds.update', ({ accountSyncCounter }) => {
			if (accountSyncCounter) firstSync.finish()
		})
		registerSocketEndHandler(firstSync.stop)
	}

	const newAppStateChunkHandler = (isInitialSync: boolean, isFirstSync = false) => {
		return {
			onMutation(mutation: ChatMutation, aliases?: ReadonlyMap<string, string>) {
				// WhatsApp Web drops the secrets of messages these actions delete
				void messageSecretStore.applySyncAction(mutation)
				// a collection synced for the first time holds past deletions, the chat may have new messages since
				const { deleteChatAction, clearChatAction } = mutation.syncAction.value ?? {}
				if (isFirstSync && (deleteChatAction || clearChatAction)) return

				processSyncAction(
					mutation,
					firstSync?.sink ?? ev,
					authState.creds.me!,
					isInitialSync ? { accountSettings: authState.creds.accountSettings } : undefined,
					logger,
					aliases
				)
			}
		}
	}

	/** how many times another device changed who sees the account's statuses */
	let remoteStatusAudienceChanges = 0
	let remoteLabelOrderChanges = 0
	let remoteFavoritesChanges = 0

	const emitAppStateMutations = async (mutations: ChatMutation[], isInitialSync: boolean, isFirstSync: boolean) => {
		const { onMutation } = newAppStateChunkHandler(isInitialSync, isFirstSync)
		let aliases: Map<string, string> | undefined
		for (const mutation of mutations) {
			if (!aliases && mutation.index[0] === 'userStatusMute') aliases = await statusMuteAliases(mutations)
			if (mutation.syncAction.value?.statusPrivacy) remoteStatusAudienceChanges++
			if (mutation.syncAction.value?.labelReorderingAction) remoteLabelOrderChanges++
			if (mutation.syncAction.value?.favoritesAction) remoteFavoritesChanges++
			onMutation(mutation, aliases)
		}
	}

	/** delivers a collection as one batch */
	const emitAppStateBatch = ev.createBufferedFunction(emitAppStateMutations)

	const appStateQuery = async (collection: BinaryNode) => {
		const reply: BinaryNode = await query({
			tag: 'iq',
			attrs: { to: S_WHATSAPP_NET, xmlns: 'w:sync:app:state', type: 'set' },
			content: [{ tag: 'sync', attrs: {}, content: [collection] }]
		})
		const response = getBinaryNodeChild(getBinaryNodeChild(reply, 'sync'), 'collection')
		if (response?.attrs.type === 'error') {
			assertNodeErrorFree(response)
			throw new Boom('app-state collection request failed', { statusCode: 502 })
		}

		return reply
	}

	// Some custom stores serialize only the original three LTHash fields.
	// Reuse the directory only while the persisted version and hash still match.
	let lastDirectory: Pick<LTHashState, 'version' | 'hash' | 'chatAssignments'> | undefined

	const readAppState = async (name: WAPatchName) => {
		const { [name]: state } = await authState.keys.get('app-state-sync-version', [name])
		if (!state) return newLTHashState()
		if (
			name === 'regular' &&
			!state.chatAssignments &&
			lastDirectory?.version === state.version &&
			Buffer.from(lastDirectory.hash).equals(state.hash)
		) {
			return { ...state, chatAssignments: lastDirectory.chatAssignments }
		}

		return ensureLTHashStateVersion(state)
	}

	const saveAppState = async (name: WAPatchName, state: LTHashState) => {
		await authState.keys.set({ 'app-state-sync-version': { [name]: state } })
		if (name === 'regular') {
			lastDirectory = { version: state.version, hash: state.hash, chatAssignments: state.chatAssignments }
		}
	}

	const isAppStateConnectionActive = (connection: number) => connection === appStateConnection && ws.isOpen

	/** WAWebSyncdHandleMissingKeys: asks the phone for the keys a collection is blocked on */
	const requestMissingKeys = (err: unknown) => {
		const { missingKeyIds = [] } = (err as Boom<{ missingKeyIds?: string[] }>).data ?? {}
		const keyIds = missingKeyIds.filter(id => !requestedAppStateKeys.has(id))
		if (!keyIds.length) return

		const connection = appStateConnection
		for (const id of keyIds) requestedAppStateKeys.add(id)
		logger.info({ keyIds }, 'asking the phone for missing app state sync keys')
		requestAppStateKeys(ev, keyIds).catch(error => {
			// a later connection may have asked for the same keys already
			if (connection === appStateConnection) for (const id of keyIds) requestedAppStateKeys.delete(id)
			logger.warn({ err: describeError(error), keyIds }, 'failed to ask for missing app state sync keys')
		})
	}

	// Hold the collection lock across sync and commit. A reconnect invalidates unfinished pages.
	const syncAppStateCollection = async (
		name: WAPatchName,
		isInitialSync: boolean,
		connection: number,
		ensureAssignments = false,
		onMutations?: (mutations: ChatMutation[]) => void
	) => {
		const saved = await readAppState(name)
		const initialVersion = saved.version
		const rebuild = ensureAssignments && !saved.chatAssignments?.complete
		let state = rebuild ? newLTHashState() : saved
		let complete = !state.version || !!state.chatAssignments?.complete
		const pending: AssignmentUpdate[] = []
		let replaced = false
		const mutations: ChatMutationMap = Object.create(null)
		/** the mutations of pages that are not saved yet */
		let unsaved: ChatMutationMap = Object.create(null)
		let attempts = 0
		let needsSnapshot = false
		// a recovery snapshot can be older than what was synced before, only going past that is progress
		let highestVersion = initialVersion
		let savedVersion = initialVersion
		/**
		 * A normal sync saves every page that isn't older than the saved state, like WAWebSyncdCollectionHandler.
		 * A rebuild keeps the old session until its last page.
		 */
		const canSave = (version: number, more: boolean) => (rebuild ? !more : version >= savedVersion)
		/** the assignment changes that led to the saved directory, only these are reported */
		let reported:
			| { updates: AssignmentUpdate[]; replaced: boolean; directory: LTHashState['chatAssignments'] }
			| undefined

		let committed = false
		const savePage = async (
			next: Awaited<ReturnType<typeof applyAppStatePage>>,
			{ snapshot, hasMorePatches: more, patches }: Awaited<ReturnType<typeof extractSyncdPatches>>['regular']
		) => {
			if (name !== 'regular') {
				if (snapshot || patches.length) {
					if (canSave(next.state.version, more)) {
						await saveAppState(name, next.state)
						savedVersion = next.state.version
					}

					state = next.state
				}

				return true
			}

			if (!snapshot && !patches.length && !rebuild && state === saved && saved.version) return true
			if (snapshot) complete = true

			const { agents, chats, updates } = await applyAssignments(
				snapshot ? undefined : state.chatAssignments,
				next.assignments,
				signalRepository.lidMapping,
				authState.creds.me,
				next.historicalAssignments
			)
			if (!isAppStateConnectionActive(connection)) return false
			next.state.chatAssignments = { agents, chats, complete: complete && !more }
			const save = canSave(next.state.version, more)
			if (save) {
				await saveAppState(name, next.state)
				savedVersion = next.state.version
			}

			state = next.state
			if (snapshot) {
				// the snapshot covers every change since the sync started
				pending.length = 0
				replaced = true
			}

			for (const update of updates) pending.push(update)
			if (save) reported = { updates: [...pending], replaced, directory: state.chatAssignments }
			return true
		}

		try {
			while (isAppStateConnectionActive(connection)) {
				try {
					const wantsSnapshot = needsSnapshot || !state.version
					const reply = await appStateQuery({
						tag: 'collection',
						attrs: {
							name,
							// WhatsApp Web only asks for a snapshot with version 0 (WAWebSyncdRequestBuilderBuild)
							version: wantsSnapshot ? '0' : String(state.version),
							return_snapshot: String(wantsSnapshot)
						}
					})
					const { [name]: page } = await extractSyncdPatches(reply, downloadOptions, getMediaHost())
					if (!page) throw new Boom('missing app-state collection in query response', { statusCode: 502 })

					const next = await applyAppStatePage(
						name,
						page,
						state,
						ids => Promise.resolve(authState.keys.get('app-state-sync-key', ids)),
						downloadOptions,
						getMediaHost(),
						rebuild ? { snapshot: true, patch: true } : appStateMacVerification,
						initialVersion,
						// a page that fails is requested again
						true,
						() => isAppStateConnectionActive(connection)
					)
					if (!isAppStateConnectionActive(connection)) return undefined
					// a snapshot we asked for can be older than the damaged local state, the patches after it catch up
					const previousVersion = wantsSnapshot && page.snapshot ? 0 : state.version
					if (page.hasMorePatches && next.state.version <= previousVersion) {
						throw new Boom('app-state pagination did not advance', { statusCode: 502 })
					}

					// a partial or missing snapshot must not replace a newer saved state
					if (!page.hasMorePatches && next.state.version < savedVersion) {
						throw new Boom(`Incomplete ${name} app-state sync`, { statusCode: 409 })
					}

					if (!(await savePage(next, page))) return undefined

					// a snapshot covers the unsaved pages before it
					if (page.snapshot) unsaved = Object.create(null)
					Object.assign(unsaved, next.mutations)
					if (canSave(state.version, page.hasMorePatches)) {
						Object.assign(mutations, unsaved)
						unsaved = Object.create(null)
					}

					needsSnapshot = false
					if (state.version > highestVersion) {
						highestVersion = state.version
						attempts = 0
					}

					if (!page.hasMorePatches) {
						blockedCollections.delete(name)
						committed = true
						return state
					}
				} catch (err) {
					if (!isAppStateConnectionActive(connection)) return undefined
					attempts += 1
					needsSnapshot = true
					logger.warn({ err: describeError(err), name, attempts, version: state.version }, 'app-state page failed')
					if (!isAppStateSyncIrrecoverable(err, attempts)) continue
					if (isMissingKeyError(err)) {
						blockedCollections.add(name)
						requestMissingKeys(err)
					}

					return undefined
				}
			}
		} finally {
			if (!rebuild || committed) {
				const synced = Object.values(mutations)
				onMutations?.(synced)
				// a directory rebuild answers a getter, so its events go out right away
				await (ensureAssignments ? emitAppStateMutations : emitAppStateBatch)(synced, isInitialSync, !initialVersion)
				// Compare with the final directory, as pages after the snapshot can restore what it lacks.
				const { updates = [], replaced: fromSnapshot, directory } = reported ?? {}
				const missing = fromSnapshot
					? await missingAfterSnapshot(
							saved.chatAssignments,
							directory,
							updates,
							signalRepository.lidMapping,
							authState.creds.me
						)
					: []
				for (const update of [...missing, ...updates]) emitAssignmentUpdate(ev, update)
			}
		}
	}

	/** resolves to whether every collection is now up to date */
	const syncAppStateCollections = async (collections: readonly WAPatchName[], isInitialSync: boolean) => {
		const connection = appStateConnection
		let complete = true
		for (const name of new Set(collections)) {
			if (!isAppStateConnectionActive(connection)) return false
			const state = await appStatePatchMutex.mutex(name, () => syncAppStateCollection(name, isInitialSync, connection))
			complete = !!state && complete
		}

		return complete
	}

	/** Holds no events back while it waits for the server: each collection is one batch, see `emitAppStateBatch` */
	const resyncAppState = async (collections: readonly WAPatchName[], isInitialSync: boolean) => {
		await syncAppStateCollections(collections, isInitialSync)
	}

	/**
	 * The first sync of an account that gets no history. It leaves the event buffer alone, so messages keep
	 * flowing, and it isn't marked as initial: chat settings would then wait for chats that never arrive.
	 */
	const syncAppStateInBackground = () => {
		logger.info('No history sync to wait for, syncing app state in the background')
		syncAppStateCollections(ALL_WA_PATCH_NAMES, false)
			.then(complete => {
				// an unfinished sync runs again on the next connection
				if (complete && !authState.creds.accountSyncCounter) {
					// deliver what was synced before the counter says there is nothing left to sync
					flushEvents(ev, logger)
					ev.emit('creds.update', { accountSyncCounter: 1 })
				}
			})
			.catch(error => onUnexpectedError(error, 'initial app state sync'))
	}

	/**
	 * fetch the profile picture of a user/group
	 * type = "preview" for a low res picture
	 * type = "image for the high res picture"
	 */
	const profilePictureUrl = async (jid: string, type: 'preview' | 'image' = 'preview', timeoutMs?: number) => {
		// WA Web only includes tctoken for user JIDs (not groups/newsletters)
		// and never for own profile pic (Chat model for self has no tcToken).
		// Including tctoken for own JID causes the server to never respond.
		const normalizedJid = jidNormalizedUser(jid)
		const isUserJid = isPnUser(normalizedJid) || isLidUser(normalizedJid)
		const me = authState.creds.me
		const isSelf =
			me && (normalizedJid === jidNormalizedUser(me.id) || (me.lid && normalizedJid === jidNormalizedUser(me.lid)))
		let tcTokenContent: BinaryNode[] | undefined

		if (serverProps.profilePicPrivacyToken && isUserJid && !isSelf) {
			tcTokenContent = await buildTcTokenFromJid({
				authState,
				jid: normalizedJid,
				getLIDForPN,
				lifetime: serverProps.tcTokenLifetime
			})
		}

		jid = jidNormalizedUser(jid)
		const result = await query(
			{
				tag: 'iq',
				attrs: {
					target: jid,
					to: S_WHATSAPP_NET,
					type: 'get',
					xmlns: 'w:profile:picture'
				},
				content: buildProfilePictureQueryContent(type, tcTokenContent)
			},
			timeoutMs
		)
		const child = getBinaryNodeChild(result, 'picture')
		return child?.attrs?.url
	}

	const createCallLink = async (type: 'audio' | 'video', event?: { startTime: number }, timeoutMs?: number) => {
		const result = await query(
			{
				tag: 'call',
				attrs: {
					id: generateMessageTag(),
					to: '@call'
				},
				content: [
					{
						tag: 'link_create',
						attrs: { media: type },
						content: event ? [{ tag: 'event', attrs: { start_time: String(event.startTime) } }] : undefined
					}
				]
			},
			timeoutMs
		)
		const child = getBinaryNodeChild(result, 'link_create')
		return child?.attrs?.token
	}

	const sendPresence = async (type: WAPresence, toJid?: string, onConnect = false) => {
		const me = authState.creds.me!
		const isAvailableType = type === 'available'
		if (isAvailableType || type === 'unavailable') {
			ev.emit('connection.update', { isOnline: isAvailableType })

			// The base socket already shares the session at open, including when automatic presence is off.
			if (isAvailableType && !onConnect) {
				void sendUnifiedSession()
			}

			// WA Web (WACommsInit, WASmaxPresenceAvailabilityRPC) sends <presence type="available"/> on
			// every connect, with `name` optional. Right after pairing a personal account has no push name
			// until critical_block syncs, and dropping the presence left the phone showing the linked
			// device as not connected until some other activity.
			const attrs: BinaryNode['attrs'] = { type }
			if (me.name) {
				attrs.name = me.name.replace(/@/g, '')
			}

			await sendNode({ tag: 'presence', attrs })
		} else {
			if (!toJid || !jidDecode(toJid)) {
				throw new Boom(`'${type}' needs the JID of a chat`, { statusCode: 400 })
			}

			// WA Web (WASmaxChatstateClientNotificationRPC) sends only `to`; the server knows who is typing
			await sendNode({
				tag: 'chatstate',
				attrs: { to: toJid },
				content: [
					{
						tag: type === 'recording' ? 'composing' : type,
						attrs: type === 'recording' ? { media: 'audio' } : {}
					}
				]
			})
		}
	}

	const sendPresenceUpdate: WASocketChats['sendPresenceUpdate'] = sendPresence

	/**
	 * @param toJid the jid to subscribe to
	 * @param tcToken token for subscription, use if present
	 */
	const presenceSubscribe = async (toJid: string) => {
		// Only include tctoken for user JIDs — groups/newsletters don't use tctokens
		const normalizedToJid = jidNormalizedUser(toJid)
		const isUserJid = isPnUser(normalizedToJid) || isLidUser(normalizedToJid)
		const tcTokenContent = isUserJid
			? await buildTcTokenFromJid({
					authState,
					jid: normalizedToJid,
					getLIDForPN,
					lifetime: serverProps.tcTokenLifetime
				})
			: undefined
		// The server doesn't answer a subscription to a phone number. WA Web (WAWebSendPresenceSubscriptionJob)
		// always subscribes to the LID.
		const lid = isPnUser(normalizedToJid)
			? await getLIDForPN(normalizedToJid).catch(err => {
					logger.warn({ err: describeError(err) }, 'failed to look up the LID for a presence subscription')
				})
			: undefined

		return sendNode({
			tag: 'presence',
			attrs: {
				to: lid ? jidNormalizedUser(lid) : isUserJid ? normalizedToJid : toJid,
				id: generateMessageTag(),
				type: 'subscribe'
			},
			content: tcTokenContent
		})
	}

	const handlePresenceUpdate = ({ tag, attrs, content }: BinaryNode) => {
		let presence: PresenceData | undefined
		const jid = attrs.from
		const participant = attrs.participant || attrs.from

		if (shouldIgnoreJid(jid!) && jid !== S_WHATSAPP_NET) {
			return
		}

		if (tag === 'presence') {
			presence = {
				lastKnownPresence: attrs.type === 'unavailable' ? 'unavailable' : 'available',
				// besides a time, `last` can be deny, none or error (WASmaxPresenceServerUpdateRPC)
				lastSeen: /^\d+$/.test(attrs.last ?? '') ? +attrs.last! : undefined,
				// a group with nobody online comes as unavailable, without a count
				groupOnlineCount: attrs.count ? +attrs.count : isJidGroup(jid) && attrs.type === 'unavailable' ? 0 : undefined
			}
		} else if (Array.isArray(content) && content[0]) {
			const [firstChild] = content
			let type = firstChild.tag as WAPresence
			if (type === 'paused') {
				type = 'available'
			}

			if (firstChild.attrs?.media === 'audio') {
				type = 'recording'
			}

			presence = { lastKnownPresence: type }
		} else {
			logger.error({ tag }, 'recv invalid presence node')
		}

		if (presence) {
			ev.emit('presence.update', { id: jid!, presences: { [participant!]: presence } })
		}
	}

	/** sends one patch; the guards below look at the first change, so only archive and pin changes go together */
	const sendAppPatch = ev.createBufferedFunction(async (first: WAPatchCreate, second?: WAPatchCreate) => {
		const changes = second ? [first, second] : [first]
		const { type: name } = first
		const knownStatusAudienceChanges = remoteStatusAudienceChanges
		const knownLabelOrderChanges = remoteLabelOrderChanges
		const knownFavoritesChanges = remoteFavoritesChanges
		const activeKeyId = () => {
			const { myAppStateKeyId } = authState.creds
			if (!myAppStateKeyId) throw new Boom('App state key not present!', { statusCode: 400 })
			return myAppStateKeyId
		}

		activeKeyId()
		const connection = appStateConnection
		const assertConnection = () => {
			if (!isAppStateConnectionActive(connection)) {
				throw new Boom('Connection Closed', { statusCode: DisconnectReason.connectionClosed })
			}
		}

		await appStatePatchMutex.mutex(name, async () => {
			const assignment =
				name === 'regular' && (first.index[0] === 'agentChatAssignment' || first.index[0] === 'deviceAgent')
			/** the chat records an archive or pin change writes; empty for other changes */
			const chatIndexes = changes
				.filter(({ index }) => index[0] === 'archive' || index[0] === 'pin_v1')
				.map(({ index }) => JSON.stringify(index))
			let conflicted = false
			let isContested = false
			const upload = async () => {
				const initial = await syncAppStateCollection(name, false, connection, assignment, mutations => {
					// After a conflict, the decision of another device about this chat can be newer than ours. What the first
					// sync brings was there before our change, which then wins, as in WAWebSyncdAction.resolveConflicts.
					isContested ||= conflicted && mutations.some(({ index }) => chatIndexes.includes(JSON.stringify(index)))
				})
				assertConnection()
				if (!initial) throw new Boom('app-state collection is not synchronized', { statusCode: 409 })
				// the patch replaces the whole setting, so an older copy could put back people another device just removed
				if (first.syncAction.statusPrivacy && remoteStatusAudienceChanges !== knownStatusAudienceChanges) {
					throw new Boom(
						'The status audience changed on another device, start again from the new settings.update value',
						{
							statusCode: 409
						}
					)
				}

				if (first.syncAction.labelReorderingAction && remoteLabelOrderChanges !== knownLabelOrderChanges) {
					throw new Boom('Label order changed on another device. Retry from labels.reorder.', { statusCode: 409 })
				}

				if (first.syncAction.favoritesAction && remoteFavoritesChanges !== knownFavoritesChanges) {
					throw favoritesConflict()
				}

				if (isContested) {
					throw new Boom('Another device archived or pinned the chat at the same time', { data: 409, statusCode: 409 })
				}

				// a newer key can arrive while we wait for the lock and the sync
				const { patch, state } = await encodeSyncdPatch(changes, activeKeyId(), initial, getAppStateSyncKey)
				assertConnection()
				try {
					await appStateQuery({
						tag: 'collection',
						attrs: { name, version: String(initial.version), return_snapshot: 'false' },
						content: [{ tag: 'patch', attrs: {}, content: proto.SyncdPatch.encode(patch).finish() }]
					})
				} catch (err) {
					// another device changed the collection after our sync
					if (!(err instanceof Boom) || err.data !== 409) throw err
					conflicted = true
					return undefined
				}

				assertConnection()
				return { initial, state }
			}

			const uploaded = (await upload()) ?? (await upload()) ?? (await upload())
			if (!uploaded) throw new Boom('conflict', { data: 409, statusCode: 409 })

			const { initial, state } = uploaded
			const mutations = changes.map(
				({ index, operation, syncAction, apiVersion }): ChatMutation => ({
					index,
					operation,
					// round trip through the wire format: SyncActionData.fromObject drops the hand-coded field 97
					syncAction: decodeSyncActionData(
						encodeSyncActionData({
							index: Buffer.from(JSON.stringify(index)),
							value: syncAction,
							version: apiVersion
						})
					)
				})
			)
			if (assignment) {
				const { agents, chats, updates } = await applyAssignments(
					initial.chatAssignments,
					mutations,
					signalRepository.lidMapping,
					authState.creds.me
				)
				assertConnection()
				state.chatAssignments = { agents, chats, complete: !!initial.chatAssignments?.complete }
				await saveAppState(name, state)
				if (config.emitOwnEvents) {
					for (const update of updates) emitAssignmentUpdate(ev, update)
				}

				return
			}

			await saveAppState(name, state)
			if (config.emitOwnEvents) {
				const { onMutation } = newAppStateChunkHandler(false)
				const isStatusMute = mutations.some(({ index }) => index[0] === 'userStatusMute')
				const aliases = isStatusMute ? await statusMuteAliases(mutations) : undefined
				mutations.forEach(mutation => onMutation(mutation, aliases))
			} else {
				for (const mutation of mutations) void messageSecretStore.applySyncAction(mutation)
			}
		})
	})

	const appPatch = (patchCreate: WAPatchCreate) => sendAppPatch(patchCreate)

	const pickServerProps = (propsNode: BinaryNode): { [code: string]: string } => {
		const picked: { [code: string]: string } = {}
		const { content } = propsNode
		if (!Array.isArray(content)) {
			return picked
		}

		for (let i = 0; i < content.length; i++) {
			const child = content[i]
			if (child?.tag !== 'prop') {
				continue
			}

			const { attrs } = child
			const key = typeof attrs.name === 'string' ? attrs.name : attrs.config_code
			const code = key === undefined ? undefined : SERVER_PROP_CODES.get(key)
			const value = attrs.value || attrs.config_value
			if (code !== undefined && value !== undefined) {
				picked[code] = value
			}
		}

		return picked
	}

	/**
	 * Accounts that synced with an older version have dropped the salt, and the server doesn't send a change twice.
	 * This looks it up in a fresh snapshot once, and saves and reports nothing else from it. An empty salt means that
	 * the account has none, one that comes later arrives like any other change.
	 */
	const ensureNctSalt = async () => {
		// the first sync of an account brings the salt itself
		if (!authState.creds.accountSyncCounter || authState.creds.nctSalt) return
		const name = 'regular_high'
		const connection = appStateConnection
		await appStatePatchMutex.mutex(name, async () => {
			if (authState.creds.nctSalt) return
			const { version: savedVersion } = await readAppState(name)
			let state = newLTHashState()
			let salt: Uint8Array | null | undefined
			let more = true
			while (more) {
				if (!isAppStateConnectionActive(connection)) return
				const first = !state.version
				const reply = await appStateQuery({
					tag: 'collection',
					attrs: { name, version: String(state.version), return_snapshot: String(first) }
				})
				const { [name]: page } = await extractSyncdPatches(reply, downloadOptions, getMediaHost())
				if (!page) throw new Boom('missing app-state collection in query response', { statusCode: 502 })
				const next = await applyAppStatePage(
					name,
					page,
					state,
					ids => Promise.resolve(authState.keys.get('app-state-sync-key', ids)),
					downloadOptions,
					getMediaHost(),
					appStateMacVerification,
					state.version,
					true,
					() => isAppStateConnectionActive(connection)
				)
				more = page.hasMorePatches
				if (more && next.state.version <= state.version) {
					throw new Boom('app-state pagination did not advance', { statusCode: 502 })
				}

				state = next.state
				const change = Object.values(next.mutations).find(({ index }) => index[0] === 'nct_salt_sync')
				if (change) {
					const removed = change.operation === proto.SyncdMutation.SyncdOperation.REMOVE
					salt = removed ? undefined : change.syncAction.value?.nctSaltSyncAction?.salt
				}
			}

			if (state.version < savedVersion) throw new Boom(`Incomplete ${name} snapshot`, { statusCode: 409 })
			if (!isAppStateConnectionActive(connection) || authState.creds.nctSalt) return
			ev.emit('creds.update', { nctSalt: Buffer.from(salt ?? []) })
		})
	}

	/** fetch AB props */
	const fetchProps = async () => {
		const { creds } = authState
		// With a hash, the server only sends what changed since. That needs the values which came with it.
		const saved = savedServerProps(creds)
		const resultNode = await query({
			tag: 'iq',
			attrs: {
				to: S_WHATSAPP_NET,
				xmlns: 'abt',
				type: 'get'
			},
			content: [
				{
					tag: 'props',
					attrs: {
						protocol: '1',
						...(saved ? { hash: saved.hash } : {})
					}
				}
			]
		})

		const propsNode = getBinaryNodeChild(resultNode, 'props')
		if (!propsNode) {
			return
		}

		const values: SavedServerProps['values'] = saved ? { ...saved.values } : {}
		if (!saved) {
			for (const code of SERVER_PROP_CODES.values()) values[code] = null
		}

		Object.assign(values, pickServerProps(propsNode))
		applyServerProps(serverProps, values)
		if (serverProps.nctTokenSendEnabled) {
			void ensureNctSalt().catch(error => {
				// with the keys from the phone, the next connection can read it
				if (isMissingKeyError(error)) requestMissingKeys(error)
				else onUnexpectedError(error, 'NCT salt sync')
			})
		}

		// on some clients, the hash is returning as undefined
		const { hash } = propsNode.attrs
		if (hash && hash !== saved?.hash) {
			const update: Partial<AuthenticationCreds> = { serverProps: { hash, values } }
			if (hash !== creds.lastPropHash) {
				update.lastPropHash = hash
			}

			Object.assign(creds, update)
			ev.emit('creds.update', update)
		}

		logger.debug({ serverProps }, 'fetched props')
	}

	/**
	 * modify a chat -- mark unread, read etc.
	 * lastMessages must be sorted in reverse chronologically
	 * requires the last messages till the last message received; required for archive & unread
	 */
	const chatModify = async (mod: ChatModification, jid: string) => {
		if ('star' in mod) {
			// an app state action covers one message
			for (const message of mod.star.messages) {
				await appPatch(chatModificationToAppPatch({ star: { ...mod.star, messages: [message] } }, jid))
			}

			return
		}

		const patch = chatModificationToAppPatch(mod, jid)
		// A chat is never both archived and pinned, so WA Web sends both changes in one patch
		// (WAWebArchiveChatSync.getMutationsForArchive, WAWebPinChatSync.getMutationsForPin)
		let opposite: WAPatchCreate | undefined
		if ('archive' in mod && mod.archive) {
			opposite = chatModificationToAppPatch({ pin: false }, jid)
		} else if ('pin' in mod && mod.pin) {
			// without messages too: devices apply an unarchive whatever its message range is
			opposite = chatModificationToAppPatch({ archive: false, lastMessages: mod.lastMessages ?? {} }, jid)
		}

		if (opposite) opposite.syncAction.timestamp = patch.syncAction.timestamp
		return sendAppPatch(patch, opposite)
	}

	/**
	 * Enable/Disable link preview privacy, not related to baileys link preview generation
	 */
	const updateDisableLinkPreviewsPrivacy = (isPreviewsDisabled: boolean) => {
		return chatModify(
			{
				disableLinkPreviews: { isPreviewsDisabled }
			},
			''
		)
	}

	/** Replace who sees the account's statuses, and its custom lists */
	const updateStatusAudience = (setting: proto.SyncActionValue.IStatusPrivacyAction) => {
		return chatModify({ statusAudience: setting }, '')
	}

	const favoritesConflict = () =>
		new Boom('Favorites changed on another device. Retry with the latest favorites.update list.', { statusCode: 409 })

	const setFavorites = async (orderedJids: readonly string[]) => {
		const version = remoteFavoritesChanges
		const chats = orderedJids.map(raw => {
			const jid = chatJid(raw)
			if (!jid || !(isPnUser(jid) || isLidUser(jid) || isJidGroup(jid))) {
				throw new Boom('Invalid favorite chat', { statusCode: 400 })
			}

			return jid
		})
		const phones = chats.filter(jid => isPnUser(jid))
		const mappings = phones.length ? await signalRepository.lidMapping.getLIDsForPNs(phones, { useUSync: false }) : null
		const aliases = new Map(mappings?.map(({ pn, lid }) => [jidNormalizedUser(pn), jidNormalizedUser(lid)]))
		const ids = new Set(chats.map(jid => aliases.get(jid) ?? jid))
		if (ids.size > 100) throw new Boom('At most 100 favorite chats are allowed', { statusCode: 400 })
		if (version !== remoteFavoritesChanges) throw favoritesConflict()

		return appPatch({
			type: 'regular_high',
			index: ['favorites'],
			apiVersion: 1,
			operation: proto.SyncdMutation.SyncdOperation.SET,
			syncAction: { timestamp: Date.now(), favoritesAction: { favorites: Array.from(ids, id => ({ id })) } }
		})
	}

	/**
	 * Star or Unstar a message
	 */
	const star = (
		jid: string,
		messages: { id: string; fromMe?: boolean; participant?: string | null }[],
		star: boolean
	) => {
		return chatModify(
			{
				star: {
					messages,
					star
				}
			},
			jid
		)
	}

	/**
	 * Add or Edit Contact
	 */
	const addOrEditContact = (jid: string, contact: proto.SyncActionValue.IContactAction) => {
		return chatModify(
			{
				contact
			},
			jid
		)
	}

	/**
	 * Remove Contact
	 */
	const removeContact = (jid: string) => {
		return chatModify(
			{
				contact: null
			},
			jid
		)
	}

	// A client upgraded after regular synced has MACs but no directory. Check
	// inside the collection lock so concurrent first reads share one rebuild.
	const readAssignments = () =>
		appStatePatchMutex.mutex('regular', async () => {
			const saved = await readAppState('regular')
			if (saved.chatAssignments?.complete) return saved.chatAssignments
			const rebuilt = await syncAppStateCollection('regular', false, appStateConnection, true)
			if (!rebuilt?.chatAssignments?.complete) {
				throw new Boom('Business chat assignments are not synchronized', { statusCode: 409 })
			}

			return rebuilt.chatAssignments
		})

	/** List synced WhatsApp Business agents, including soft-deleted devices. */
	const getAgents = async () => (await readAssignments()).agents.map(agent => describeAgent(agent, authState.creds.me))

	const requireChat = (jid: string) => {
		const chat = chatJid(jid)
		if (!chat) throw new Boom('Invalid chat JID', { statusCode: 400 })
		return chat
	}

	/** Returns the assigned agent, or undefined if unassigned or awaiting its agent. */
	const getChatAssignment = async (jid: string) => {
		const chat = requireChat(jid)
		const { agents, chats } = await readAssignments()
		const id = await assignedAgent(chats, chat, signalRepository.lidMapping)
		const agent = agents.find(agent => agent.id === id)
		return agent && describeAgent(agent, authState.creds.me)
	}

	/** List the chat JIDs currently assigned to an agent or its ID. */
	const getAssignedChats = async (agent: string | BusinessAgent) => {
		const id = agentIdOf(agent)
		const { agents, chats } = await readAssignments()
		if (!agents.some(agent => agent.id === id)) return []
		return assignedChats(chats, id, signalRepository.lidMapping)
	}

	const setChatAssignment = async (jid: string, agentId: string) => {
		const chat = requireChat(jid)
		const lid = isPnUser(chat) ? await getLIDForPN(chat, { useUSync: false }) : null
		return chatModify({ chatAssignment: { agentId } }, lid || chat)
	}

	/** Assign or transfer a WhatsApp Business chat. */
	const assignChat = async (jid: string, agent: string | BusinessAgent) => setChatAssignment(jid, agentIdOf(agent))

	/** Clear a WhatsApp Business assignment with an explicit empty agent ID. */
	const unassignChat = (jid: string) => setChatAssignment(jid, '')

	/**
	 * Adds label
	 */
	const addLabel = (jid: string, labels: LabelActionBody) => {
		return chatModify(
			{
				addLabel: {
					...labels
				}
			},
			jid
		)
	}

	const reorderLabels = async (orderedIds: readonly number[]) => {
		// WAWebListsActions keeps the Meta AI list's position on the device.
		const sortedLabelIds = orderedIds.filter(id => id !== -1004)
		if (
			!sortedLabelIds.length ||
			sortedLabelIds.some(id => !Number.isInteger(id) || id < -2147483648 || id > 2147483647) ||
			new Set(sortedLabelIds).size !== sortedLabelIds.length
		) {
			throw new Boom('Expected distinct label IDs in display order', { statusCode: 400 })
		}

		return appPatch({
			type: 'regular',
			apiVersion: 3,
			index: ['label_reordering'],
			operation: proto.SyncdMutation.SyncdOperation.SET,
			syncAction: { timestamp: Date.now(), labelReorderingAction: { sortedLabelIds } }
		})
	}

	/**
	 * Adds label for the chats
	 */
	const addChatLabel = (jid: string, labelId: string) => {
		return chatModify(
			{
				addChatLabel: {
					labelId
				}
			},
			jid
		)
	}

	/**
	 * Removes label for the chat
	 */
	const removeChatLabel = (jid: string, labelId: string) => {
		return chatModify(
			{
				removeChatLabel: {
					labelId
				}
			},
			jid
		)
	}

	/**
	 * Adds label for the message
	 */
	const addMessageLabel = (jid: string, messageId: string, labelId: string) => {
		return chatModify(
			{
				addMessageLabel: {
					messageId,
					labelId
				}
			},
			jid
		)
	}

	/**
	 * Removes label for the message
	 */
	const removeMessageLabel = (jid: string, messageId: string, labelId: string) => {
		return chatModify(
			{
				removeMessageLabel: {
					messageId,
					labelId
				}
			},
			jid
		)
	}

	const upsertChatNote = async (jid: string, note: ChatNoteInput) => {
		const chat = chatJid(jid)
		if (
			!chat ||
			!(isLidUser(chat) || isPnUser(chat)) ||
			isBotJid(chat) ||
			(isPnUser(chat) && (areJidsSameUser(chat, PSA_WID) || areJidsSameUser(chat, OFFICIAL_BIZ_JID)))
		) {
			throw new Boom('Expected an individual customer chat', { statusCode: 400 })
		}

		const { content, id, createdAt = Date.now() } = note
		if (
			!content?.trim() ||
			content.length > 5000 ||
			(id !== undefined && !id.trim()) ||
			!Number.isSafeInteger(createdAt) ||
			createdAt < 0
		) {
			throw new Boom('Invalid note text, ID or creation time', { statusCode: 400 })
		}

		const mapped = isPnUser(chat) ? await getLIDForPN(chat, { useUSync: false }) : chat
		if (!mapped) throw new Boom('No local LID for this chat', { statusCode: 400 })
		const address = jidNormalizedUser(mapped)
		const noteId = id ?? sha256(Buffer.from(address)).toString('base64')
		await appPatch({
			type: 'regular_low',
			apiVersion: 7,
			operation: proto.SyncdMutation.SyncdOperation.SET,
			index: ['note_edit', noteId],
			syncAction: {
				timestamp: Date.now(),
				noteEditAction: {
					type: proto.SyncActionValue.NoteEditAction.NoteType.UNSTRUCTURED,
					chatJid: address,
					unstructuredContent: content,
					createdAt
				}
			}
		})
		return noteId
	}

	/**
	 * Add or Edit Quick Reply
	 */
	const addOrEditQuickReply = (quickReply: QuickReplyAction) => {
		return chatModify(
			{
				quickReply
			},
			''
		)
	}

	/**
	 * Remove Quick Reply
	 */
	const removeQuickReply = (timestamp: string) => {
		return chatModify(
			{
				quickReply: { timestamp, deleted: true }
			},
			''
		)
	}

	/**
	 * queries need to be fired on connection open
	 * help ensure parity with WA Web
	 * */
	const executeInitQueries = async () => {
		await Promise.all([fetchProps(), fetchBlocklist(), fetchPrivacySettings()])
	}

	/** `claim` comes from the receive path, `handedOver` turns true once processMessage owns the claimed key */
	const applyUpsert = async (
		msg: WAMessage,
		type: MessageUpsertType,
		claim?: { key?: string; handedOver: boolean },
		history?: HistoryChunk | false
	) => {
		const chunk = history || undefined
		// Only the notification was delivered by the phone. Still apply the inbound chat updates.
		if (!chunk?.isResumed && !(claim?.key && type === 'notify' && isRecoveredImage(msg))) {
			ev.emit('messages.upsert', { messages: [msg], type })
		}

		if (!!msg.pushName) {
			let jid = msg.key.fromMe ? authState.creds.me!.id : msg.key.participant || msg.key.remoteJid
			jid = jidNormalizedUser(jid!)

			if (!msg.key.fromMe) {
				ev.emit('contacts.update', [{ id: jid, notify: msg.pushName, verifiedName: msg.verifiedBizName! }])
			}

			// update our pushname too
			if (msg.key.fromMe && msg.pushName && authState.creds.me?.name !== msg.pushName) {
				ev.emit('creds.update', { me: { ...authState.creds.me!, name: msg.pushName } })
			}
		}

		const historyMsg = getHistoryMsg(msg.message!)
		const shouldProcessHistoryMsg = historyMsg
			? history === undefined
				? shouldSyncHistoryMessage(historyMsg) &&
					PROCESSABLE_HISTORY_TYPES.includes(historyMsg.syncType! as proto.HistorySync.HistorySyncType)
				: !!history
			: false

		if (historyMsg && shouldProcessHistoryMsg) {
			const syncType = historyMsg.syncType as proto.HistorySync.HistorySyncType

			// INITIAL_BOOTSTRAP — fire immediately, no progress check (same as WA Web K function)
			if (
				syncType === proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP &&
				!historySyncStatus.initialBootstrapComplete
			) {
				historySyncStatus.initialBootstrapComplete = true
				ev.emit('messaging-history.status', {
					syncType,
					status: 'complete',
					explicit: true
				})
			}

			// RECENT with progress === 100 — explicit completion
			if (
				syncType === proto.HistorySync.HistorySyncType.RECENT &&
				historyMsg.progress === 100 &&
				!historySyncStatus.recentSyncComplete
			) {
				historySyncStatus.recentSyncComplete = true
				clearTimeout(historySyncPausedTimeout)
				historySyncPausedTimeout = undefined
				ev.emit('messaging-history.status', {
					syncType,
					status: 'complete',
					explicit: true
				})
			}

			// Reset 120s paused timeout on any RECENT chunk (like WA Web's handleChunkProgress)
			if (syncType === proto.HistorySync.HistorySyncType.RECENT && !historySyncStatus.recentSyncComplete) {
				clearTimeout(historySyncPausedTimeout)
				historySyncPausedTimeout = setTimeout(() => {
					if (!historySyncStatus.recentSyncComplete) {
						historySyncStatus.recentSyncComplete = true
						ev.emit('messaging-history.status', {
							syncType: proto.HistorySync.HistorySyncType.RECENT,
							status: 'paused',
							explicit: false
						})
					}

					historySyncPausedTimeout = undefined
				}, HISTORY_SYNC_PAUSED_TIMEOUT_MS)
			}
		}

		// State machine: decide on sync and flush
		// only our own phone sends history, processMessage drops the notification from anyone else
		// an answer to one of our own requests is not the initial sync
		const isOnDemandHistory =
			historyMsg?.syncType === proto.Message.HistorySyncType.ON_DEMAND ||
			historyMsg?.syncType === proto.Message.HistorySyncType.RECENT_CONVERSATIONS_ON_DEMAND
		if (historyMsg && !isOnDemandHistory && msg.key.fromMe && syncState === SyncState.AwaitingInitialSync) {
			if (awaitingSyncTimeout) {
				clearTimeout(awaitingSyncTimeout)
				awaitingSyncTimeout = undefined
			}

			if (shouldProcessHistoryMsg) {
				syncState = SyncState.Syncing
				logger.info('Transitioned to Syncing state')
				// Let doAppStateSync handle the final flush after it's done
			} else {
				syncState = SyncState.Online
				logger.info('History sync skipped, transitioning to Online state and flushing buffer')
				flushEvents(ev, logger)
				if (!authState.creds.accountSyncCounter) {
					syncAppStateInBackground()
				}
			}
		}

		const doAppStateSync = async () => {
			if (syncState === SyncState.Syncing) {
				// All collections will be synced, so clear any blocked ones
				blockedCollections.clear()
				logger.info('Doing app state sync')
				const connection = appStateConnection
				await resyncAppState(ALL_WA_PATCH_NAMES, true)
				if (!isAppStateConnectionActive(connection)) return

				// Sync is complete, go online and flush everything
				syncState = SyncState.Online
				logger.info('App state sync complete, transitioning to Online state and flushing buffer')
				flushEvents(ev, logger)

				const accountSyncCounter = (authState.creds.accountSyncCounter || 0) + 1
				ev.emit('creds.update', { accountSyncCounter })
			}
		}

		if (claim) claim.handedOver = true

		await Promise.all([
			(async () => {
				if (shouldProcessHistoryMsg) {
					await doAppStateSync()
				}
			})(),
			processMessage(msg, {
				signalRepository,
				shouldProcessHistoryMsg,
				placeholderResendCache,
				processedMessageCache,
				rememberPhoneImage,
				claimedKey: claim?.key,
				messageSecretStore,
				historyChunk: chunk,
				ev,
				creds: authState.creds,
				keyStore: authState.keys,
				logger,
				options:
					shouldProcessHistoryMsg && !historyMsg?.initialHistBootstrapInlinePayload
						? historyDownloadOptions()
						: downloadOptions,
				getMessage,
				// Thread the per-socket media-CDN host into
				// history-sync downloads inside processMessage.
				getMediaHost,
				upsertType: type,
				isBlockedNonAdminMessage
			})
		])

		// If the app state key arrives and we are waiting to sync, trigger the sync now.
		if (msg.message?.protocolMessage?.appStateSyncKeyShare && syncState === SyncState.Syncing) {
			logger.info('App state sync key arrived, triggering app state sync')
			await doAppStateSync()
		}
	}

	const upsertMessage = ev.createBufferedFunction((msg: WAMessage, type: MessageUpsertType) => applyUpsert(msg, type))

	/** upserts a message from a received stanza, a redelivered copy reaches no consumer */
	const upsertInboundMessage = ev.createBufferedFunction(async (...[msg, type, history]: InboundUpsert) => {
		// a stub shares the id of the event it describes, so it is not claimed
		const claim = msg.message
			? await claimInboundMessage(msg, processedMessageCache, authState.creds.me?.id, logger)
			: { duplicate: false }
		if (claim.duplicate) {
			if (history) history.onDuplicate()
			return
		}

		const handover = { key: claim.key, handedOver: false }
		try {
			await applyUpsert(msg, type, handover, history)
		} catch (error) {
			// processMessage releases a key it received, a key it never received is released here
			if (handover.key !== undefined && !handover.handedOver) {
				try {
					await processedMessageCache.del(handover.key)
				} catch (delErr) {
					logger.warn({ err: delErr }, 'upsertInboundMessage: failed to release the M8 claim after error')
				}
			}

			if (history && !handover.handedOver) history.onFailed()
			throw error
		}
	})

	ws.on('CB:presence', handlePresenceUpdate)
	ws.on('CB:chatstate', handlePresenceUpdate)

	// another device changed a privacy setting: the next read asks again (WAWebPrivacyAccountSyncNotification)
	ws.on('CB:notification,type:account_sync,privacy', forgetPrivacySettings)

	ws.on('CB:ib,,dirty', async (node: BinaryNode) => {
		const { attrs } = getBinaryNodeChild(node, 'dirty')!
		const type = attrs.type
		switch (type) {
			case 'account_sync':
				if (attrs.timestamp) {
					let { lastAccountSyncTimestamp } = authState.creds
					if (lastAccountSyncTimestamp) {
						await cleanDirtyBits('account_sync', lastAccountSyncTimestamp)
					}

					lastAccountSyncTimestamp = +attrs.timestamp
					ev.emit('creds.update', { lastAccountSyncTimestamp })
				}

				break
			case 'groups':
				// handled in groups.ts
				break
			default:
				logger.info({ type }, 'received unknown sync')
				break
		}
	})

	ev.on('connection.update', ({ connection, receivedPendingNotifications }) => {
		if (connection === 'close') {
			messageSecretStore.close()
			blockedCollections.clear()
			requestedAppStateKeys.clear()
			clearTimeout(historySyncPausedTimeout)
			historySyncPausedTimeout = undefined
		}

		if (connection === 'open') {
			messageSecretStore.reopen()
			if (fireInitQueries) {
				executeInitQueries().catch(error => onUnexpectedError(error, 'init queries'))
			}

			sendPresence(markOnlineOnConnect ? 'available' : 'unavailable', undefined, true).catch(error =>
				onUnexpectedError(error, 'presence update requests')
			)
		}

		if (!receivedPendingNotifications || syncState !== SyncState.Connecting) {
			return
		}

		historySyncStatus.initialBootstrapComplete = false
		historySyncStatus.recentSyncComplete = false
		clearTimeout(historySyncPausedTimeout)
		historySyncPausedTimeout = undefined

		syncState = SyncState.AwaitingInitialSync
		// On reconnection (accountSyncCounter > 0), the server does not push
		// history sync notifications — the device already has its data.
		// Skip the 20s wait and go online immediately.
		if (authState.creds.accountSyncCounter > 0) {
			logger.info('Reconnection with existing sync data, skipping history sync wait. Transitioning to Online.')
			syncState = SyncState.Online
			return
		}

		logger.info('Connection is now AwaitingInitialSync, buffering events')
		ev.buffer()

		const willSyncHistory = shouldSyncHistoryMessage(
			proto.Message.HistorySyncNotification.create({
				syncType: proto.HistorySync.HistorySyncType.RECENT
			})
		)

		if (!willSyncHistory) {
			logger.info('History sync is disabled by config, not waiting for notification. Transitioning to Online.')
			syncState = SyncState.Online
			setTimeout(() => flushEvents(ev, logger), 0)
			syncAppStateInBackground()
			return
		}

		logger.info('First connection, awaiting history sync notification with a 20s timeout.')

		if (awaitingSyncTimeout) {
			clearTimeout(awaitingSyncTimeout)
		}

		awaitingSyncTimeout = setTimeout(() => {
			if (syncState === SyncState.AwaitingInitialSync) {
				logger.warn('Timeout in AwaitingInitialSync, forcing state to Online and flushing buffer')
				syncState = SyncState.Online
				flushEvents(ev, logger)

				// Once complete, it raises accountSyncCounter so subsequent reconnections skip the 20s wait.
				// Late-arriving history is still processed via processMessage
				// regardless of the state machine phase.
				syncAppStateInBackground()
			}
		}, 20_000)
	})

	// When an app state sync key arrives (myAppStateKeyId is set) and there are
	// collections blocked on a missing key, trigger a re-sync for just those collections.
	// This mirrors WA Web's Blocked → retry-on-key-arrival behavior.
	ev.on('creds.update', ({ myAppStateKeyId }) => {
		if (!myAppStateKeyId || blockedCollections.size === 0) {
			return
		}

		// If we're in the middle of a full sync, doAppStateSync handles all collections
		if (syncState === SyncState.Syncing) {
			blockedCollections.clear()
			return
		}

		const collections = [...blockedCollections] as WAPatchName[]
		blockedCollections.clear()

		logger.info({ collections }, 'app state sync key arrived, re-syncing blocked collections')
		resyncAppState(collections, false).catch(error => onUnexpectedError(error, 'blocked collections resync'))
	})

	registerConnectionEndHandler(() => {
		appStateConnection += 1
		if (awaitingSyncTimeout) {
			clearTimeout(awaitingSyncTimeout)
			awaitingSyncTimeout = undefined
		}

		if (historySyncPausedTimeout) {
			clearTimeout(historySyncPausedTimeout)
			historySyncPausedTimeout = undefined
		}

		syncState = SyncState.Connecting
		forgetPrivacySettings()
	})

	registerSocketEndHandler(() => {
		// Not when only the connection ends: a reconnect keeps the same socket, which goes on with its chunks.
		historyDownloads?.abort()
		messageSecretStore.close()
		if (historySyncPausedTimeout) {
			clearTimeout(historySyncPausedTimeout)
			historySyncPausedTimeout = undefined
		}

		if (!config.placeholderResendCache && placeholderResendCache.close) {
			placeholderResendCache.close()
		}

		// `processedMessageCache` is always owned by this socket: no config
		// option takes its place. Closing it frees its entries now instead
		// of when they expire.
		if (processedMessageCache.close) {
			processedMessageCache.close()
		}

		recoveredImages.clear()
		usernamesEnded = true
		knownUsernames.clear()
		explicitUsernameChanges.clear()
	})

	// an app that uses this layer or one above it can read, copy and set `user`; only `makeWASocket` makes it live again
	Object.defineProperty(sock, 'user', { value: sock.user, writable: true, enumerable: true, configurable: true })
	const settable = sock as Omit<typeof sock, 'user'> & { user: typeof sock.user }

	return Object.assign(settable, {
		serverProps,
		messageSecretStore,
		createCallLink,
		getBotListV2,
		messageMutex,
		receiptMutex,
		appStatePatchMutex,
		notificationMutex,
		fetchPrivacySettings,
		upsertMessage,
		upsertInboundMessage,
		appPatch,
		sendPresenceUpdate,
		presenceSubscribe,
		profilePictureUrl,
		fetchBlocklist,
		fetchStatus,
		fetchDisappearingDuration,
		updateProfilePicture,
		removeProfilePicture,
		updateProfileStatus,
		updateProfileName,
		getUsername,
		setUsername,
		removeUsername,
		checkUsernameAvailability,
		setUsernameKey,
		removeUsernameKey,
		resolveUsername,
		fetchUsernames,
		learnUsernames,
		getKnownUsername,
		applySyncedOwnUsername,
		updateBlockStatus,
		updateDisableLinkPreviewsPrivacy,
		updateStatusAudience,
		updateStatusMute: (jid: string, muted: boolean) => chatModify({ statusMute: muted }, jid),
		updateCallPrivacy,
		updateMessagesPrivacy,
		updateLastSeenPrivacy,
		fetchPrivacyExceptions,
		updatePrivacyExceptions,
		updateOnlinePrivacy,
		updateProfilePicturePrivacy,
		updateStatusPrivacy,
		updateReadReceiptsPrivacy,
		updateGroupsAddPrivacy,
		updateDefaultDisappearingMode,
		fetchDefaultDisappearingMode,
		fetchAccountDisclosures,
		getBusinessProfile,
		resyncAppState,
		chatModify,
		setFavorites,
		cleanDirtyBits,
		addOrEditContact,
		removeContact,
		placeholderResendCache,
		getAgents,
		getChatAssignment,
		getAssignedChats,
		assignChat,
		unassignChat,
		reorderLabels,
		addLabel,
		addChatLabel,
		removeChatLabel,
		addMessageLabel,
		removeMessageLabel,
		star,
		upsertChatNote,
		addOrEditQuickReply,
		removeQuickReply
	})
}
