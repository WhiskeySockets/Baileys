import { proto } from 'protococktail'
import { dictVersion } from 'protococktail/binary'
import { makeLibSignalRepository } from '../Signal/libsignal'
import type { AuthenticationState, SocketConfig, WAVersion } from '../Types'
import { Browsers } from '../Utils/browser-utils'
import logger from '../Utils/logger'

const version = [2, 3000, 1060740457]

/** The status codes that mean you were logged out or blocked. */
export const UNAUTHORIZED_CODES = [401, 403, 419]

/** The website the connection says it comes from. */
export const DEFAULT_ORIGIN = 'https://web.whatsapp.com'
/** The start of links to video calls. */
export const CALL_VIDEO_PREFIX = 'https://call.whatsapp.com/video/'
/** The start of links to voice calls. */
export const CALL_AUDIO_PREFIX = 'https://call.whatsapp.com/voice/'
/**
 * The start of the names of WebSocket events for stanzas. See the {@link
 * https://baileys.wiki/advanced/custom-functionality | guide}.
 */
export const DEF_CALLBACK_PREFIX = 'CB:'
/** The start of the names of WebSocket events for answers. */
export const DEF_TAG_PREFIX = 'TAG:'
/** The old event for whether the phone is online. */
export const PHONE_CONNECTION_CB = 'CB:Pong'

/** Put in front of what the phone signs for a linked device. */
export const WA_ADV_ACCOUNT_SIG_PREFIX = Buffer.from([6, 0])
/** Put in front of what a linked device signs. */
export const WA_ADV_DEVICE_SIG_PREFIX = Buffer.from([6, 1])
/** Like {@link WA_ADV_ACCOUNT_SIG_PREFIX}, for businesses hosted by Meta. */
export const WA_ADV_HOSTED_ACCOUNT_SIG_PREFIX = Buffer.from([6, 5])
/** Like {@link WA_ADV_DEVICE_SIG_PREFIX}, for businesses hosted by Meta. */
export const WA_ADV_HOSTED_DEVICE_SIG_PREFIX = Buffer.from([6, 6])

/** The usual timer of disappearing messages: 7 days, in seconds. */
export const WA_DEFAULT_EPHEMERAL = 7 * 24 * 60 * 60

/** Status messages older than 24 hours are considered expired */
export const STATUS_EXPIRY_SECONDS = 24 * 60 * 60

/** WA Web enforces a 14-day maximum age for placeholder resend requests */
export const PLACEHOLDER_MAX_AGE_SECONDS = 14 * 24 * 60 * 60

/** The encryption of the connection, in the words of the Noise protocol. */
export const NOISE_MODE = 'Noise_XX_25519_AESGCM_SHA256\0\0\0\0'
/** WABinary dictionary version (WAWapDict), from protococktail. */
export const DICT_VERSION = dictVersion
/** The byte that marks a Curve25519 key. */
export const KEY_BUNDLE_TYPE = Buffer.from([5])
/** The first bytes of every connection: `WA`, and the versions of the protocol and its dictionary. */
export const NOISE_WA_HEADER = Buffer.from([87, 65, 6, DICT_VERSION]) // last is "DICT_VERSION"
/**
 * Finds `http` and `https` links in text, ignoring scheme case.
 * WhatsApp Web's linkify (`WALinkify`) accepts both schemes and matches them case-insensitively.
 * From https://stackoverflow.com/questions/3809401/what-is-a-good-regular-expression-to-match-a-url
 */
export const URL_REGEX = /https?:\/\/(?![^:@\/\s]+:[^:@\/\s]+@)[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}(:\d+)?(\/[^\s]*)?/gi

/** The certificate that proves a server is WhatsApp's. */
export const WA_CERT_DETAILS = {
	SERIAL: 0,
	ISSUER: 'WhatsAppLongTerm1',
	PUBLIC_KEY: Buffer.from('142375574d0a587166aae71ebe516437c4a28b73e3695c6ce1f7f9545da8ee6b', 'hex')
}

/** The kinds of chat history Baileys can read. */
export const PROCESSABLE_HISTORY_TYPES = [
	proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP,
	proto.HistorySync.HistorySyncType.PUSH_NAME,
	proto.HistorySync.HistorySyncType.RECENT,
	proto.HistorySync.HistorySyncType.FULL,
	proto.HistorySync.HistorySyncType.ON_DEMAND,
	proto.HistorySync.HistorySyncType.NON_BLOCKING_DATA,
	proto.HistorySync.HistorySyncType.INITIAL_STATUS_V3,
	proto.HistorySync.HistorySyncType.RECENT_CONVERSATIONS_ON_DEMAND
]

/** How long the built-in caches keep things, in seconds. */
export const DEFAULT_CACHE_TTLS = {
	SIGNAL_STORE: 5 * 60, // 5 minutes
	MSG_RETRY: 60 * 60, // 1 hour
	CALL_OFFER: 5 * 60, // 5 minutes
	USER_DEVICES: 5 * 60 // 5 minutes
}

/** The value of each socket option you don't set. */
export const DEFAULT_CONNECTION_CONFIG: SocketConfig = {
	version: version as WAVersion,
	browser: Browsers.macOS('Chrome'),
	waWebSocketUrl: 'wss://web.whatsapp.com/ws/chat',
	connectTimeoutMs: 20_000,
	keepAliveIntervalMs: 30_000,
	logger: logger.child({ class: 'baileys' }),
	emitOwnEvents: true,
	defaultQueryTimeoutMs: 60_000,
	customUploadHosts: [],
	retryRequestDelayMs: 250,
	maxMsgRetryCount: 5,
	fireInitQueries: true,
	auth: undefined as unknown as AuthenticationState,
	markOnlineOnConnect: true,
	syncFullHistory: true,
	patchMessageBeforeSending: msg => msg,
	shouldSyncHistoryMessage: ({ syncType }: proto.Message.IHistorySyncNotification) => {
		return syncType !== proto.HistorySync.HistorySyncType.FULL
	},
	shouldIgnoreJid: () => false,
	dropNonAdminMessages: false,
	linkPreviewImageThumbnailWidth: 192,
	transactionOpts: { maxCommitRetries: 10, delayBetweenTriesMs: 3000 },
	generateHighQualityLinkPreview: false,
	enableAutoSessionRecreation: true,
	enableRecentMessageCache: true,
	persistAllMessageSecrets: true,
	options: {},
	appStateMacVerification: {
		patch: false,
		snapshot: false
	},
	countryCode: 'US',
	getMessage: async () => undefined,
	cachedGroupMetadata: async () => undefined,
	makeSignalRepository: makeLibSignalRepository
}

/** Where each kind of file is on WhatsApp's servers. */
export const MEDIA_PATH_MAP: { [T in MediaType]?: string } = {
	image: '/mms/image',
	video: '/mms/video',
	document: '/mms/document',
	audio: '/mms/audio',
	sticker: '/mms/sticker',
	// WA Web: WAWebMmsClientFormatHashUrl
	'thumbnail-link': '/mms/thumbnail-link',
	'product-catalog-image': '/product/image',
	'md-app-state': '/mms/md-app-state',
	'md-msg-hist': '/mms/md-msg-hist',
	'biz-cover-photo': '/pps/biz-cover-photo',
	'group-history': '/mms/group-history',
	// WA Web: WAWebMmsClientFormatHashUrl
	'sticker-pack': '/mms/sticker-pack',
	'thumbnail-sticker-pack': '/mms/thumbnail-sticker-pack',
	// from WhatsApp for Android, as WA Web has no such upload
	'chat-wallpaper-image': '/mms/chat-wallpaper-image',
	'thumbnail-document': '/mms/thumbnail-document'
}

/** The name of each kind of file, used to make its keys. */
export const MEDIA_HKDF_KEY_MAPPING = {
	audio: 'Audio',
	document: 'Document',
	gif: 'Video',
	image: 'Image',
	ppic: '',
	product: 'Image',
	ptt: 'Audio',
	sticker: 'Image',
	video: 'Video',
	'thumbnail-document': 'Document Thumbnail',
	'thumbnail-image': 'Image Thumbnail',
	'thumbnail-video': 'Video Thumbnail',
	'thumbnail-link': 'Link Thumbnail',
	'md-msg-hist': 'History',
	'md-app-state': 'App State',
	'product-catalog-image': '',
	'payment-bg-image': 'Payment Background',
	ptv: 'Video',
	'biz-cover-photo': 'Image',
	/** group message history bundle; its HKDF info is this exact string, see MEDIA_HKDF_INFO_OVERRIDES */
	'group-history': 'Group History',
	/** WA Web: WAWebCryptoMediaTypeInfo, "WhatsApp Sticker Pack Keys" */
	'sticker-pack': 'Sticker Pack',
	/** encrypted with the pack's media key; WA Web: "WhatsApp Sticker Pack Thumbnail Keys" */
	'thumbnail-sticker-pack': 'Sticker Pack Thumbnail',
	/** The picture of a chat theme. Android: "WhatsApp Chat Wallpaper Keys" */
	'chat-wallpaper-image': 'Chat Wallpaper'
}

/**
 * Media types whose HKDF info is not of the form `WhatsApp <name> Keys`.
 * WA Web: WAWebCryptoMediaTypeInfo returns "Group History" for MEDIA_TYPES.GROUP_HISTORY.
 */
export const MEDIA_HKDF_INFO_OVERRIDES: { [T in keyof typeof MEDIA_HKDF_KEY_MAPPING]?: string } = {
	'group-history': 'Group History'
}

/** A kind of file, for uploads and downloads. */
export type MediaType = keyof typeof MEDIA_HKDF_KEY_MAPPING

/** Every kind of file that can be uploaded. */
export const MEDIA_KEYS = Object.keys(MEDIA_PATH_MAP) as MediaType[]

/** 120s timeout for history sync stall detection, same as WA Web's handleChunkProgress / restartPausedTimer (g = 120) */
export const HISTORY_SYNC_PAUSED_TIMEOUT_MS = 120_000

/** Upload more pre-keys when WhatsApp has fewer than this. */
export const MIN_PREKEY_COUNT = 5

/** How many stanzas each `offline_batch` request asks for during the offline catch-up */
export const OFFLINE_BATCH_SIZE = 100

/** How long to wait after the last offline stanza before asking for the next batch, in milliseconds. Same as WhatsApp Web. */
export const OFFLINE_BATCH_DEBOUNCE_MS = 100

/** How many pre-keys to upload the first time. */
export const INITIAL_PREKEY_COUNT = 812

/** How long uploading pre-keys may take, in milliseconds. */
export const UPLOAD_TIMEOUT = 30000 // 30 seconds

/** Lengths of time in milliseconds. */
export const TimeMs = {
	Minute: 60 * 1000,
	Hour: 60 * 60 * 1000,
	Day: 24 * 60 * 60 * 1000,
	Week: 7 * 24 * 60 * 60 * 1000
}
