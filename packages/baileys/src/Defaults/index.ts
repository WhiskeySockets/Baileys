import { proto } from 'protococktail'
import { dictVersion } from 'protococktail/binary'
import { makeLibSignalRepository } from '../Signal/libsignal'
import type { AuthenticationState, SocketConfig, WAVersion } from '../Types'
import { Browsers } from '../Utils/browser-utils'
import logger from '../Utils/logger'

const version = [2, 3000, 1060042243]

export const UNAUTHORIZED_CODES = [401, 403, 419]

export const DEFAULT_ORIGIN = 'https://web.whatsapp.com'
export const CALL_VIDEO_PREFIX = 'https://call.whatsapp.com/video/'
export const CALL_AUDIO_PREFIX = 'https://call.whatsapp.com/voice/'
export const DEF_CALLBACK_PREFIX = 'CB:'
export const DEF_TAG_PREFIX = 'TAG:'
export const PHONE_CONNECTION_CB = 'CB:Pong'

export const WA_ADV_ACCOUNT_SIG_PREFIX = Buffer.from([6, 0])
export const WA_ADV_DEVICE_SIG_PREFIX = Buffer.from([6, 1])
export const WA_ADV_HOSTED_ACCOUNT_SIG_PREFIX = Buffer.from([6, 5])
export const WA_ADV_HOSTED_DEVICE_SIG_PREFIX = Buffer.from([6, 6])

export const WA_DEFAULT_EPHEMERAL = 7 * 24 * 60 * 60

/** Status messages older than 24 hours are considered expired */
export const STATUS_EXPIRY_SECONDS = 24 * 60 * 60

/** WA Web enforces a 14-day maximum age for placeholder resend requests */
export const PLACEHOLDER_MAX_AGE_SECONDS = 14 * 24 * 60 * 60

export const NOISE_MODE = 'Noise_XX_25519_AESGCM_SHA256\0\0\0\0'
export const NOISE_IK_MODE = 'Noise_IK_25519_AESGCM_SHA256\0\0\0\0'
export const NOISE_XXFALLBACK_MODE = 'Noise_XXfallback_25519_AESGCM_SHA256'
export const NOISE_XXKEM_MODE = 'Noise_XXkem_25519_MLKEM512_AESGCM_SHA256'
export const NOISE_XXKEM_FS_MODE = 'Noise_XXkem-FS_25519_MLKEM512_AESGCM_SHA256'
export const NOISE_IKKEM_MODE = 'Noise_IKkem+X25519+MLKEM512+AESGCM256+SHA256'
export const NOISE_IKKEM_FS_MODE = 'Noise_IKkem-FS+X25519+MLKEM512+AESGCM256+SHA256'
export const NOISE_XXKEM_FALLBACK_MODE = 'Noise_XXkemfallback_25519_MLKEM512_AESGCM_SHA256'
export const NOISE_XXKEM_FS_FALLBACK_MODE = 'Noise_XXkem-FSfallback_25519_MLKEM512_AESGCM_SHA256'
/** WABinary dictionary version (WAWapDict), from protococktail. */
export const DICT_VERSION = dictVersion
export const KEY_BUNDLE_TYPE = Buffer.from([5])
export const NOISE_WA_HEADER = Buffer.from([87, 65, 6, DICT_VERSION]) // last is "DICT_VERSION"
/** from: https://stackoverflow.com/questions/3809401/what-is-a-good-regular-expression-to-match-a-url */
export const URL_REGEX = /https:\/\/(?![^:@\/\s]+:[^:@\/\s]+@)[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}(:\d+)?(\/[^\s]*)?/g

export const WA_CERT_DETAILS = {
	SERIAL: 0,
	ISSUER: 'WhatsAppLongTerm1',
	PUBLIC_KEY: Buffer.from('142375574d0a587166aae71ebe516437c4a28b73e3695c6ce1f7f9545da8ee6b', 'hex')
}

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

export const DEFAULT_CACHE_TTLS = {
	SIGNAL_STORE: 5 * 60, // 5 minutes
	MSG_RETRY: 60 * 60, // 1 hour
	CALL_OFFER: 5 * 60, // 5 minutes
	USER_DEVICES: 5 * 60 // 5 minutes
}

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

export const MEDIA_PATH_MAP: { [T in MediaType]?: string } = {
	image: '/mms/image',
	video: '/mms/video',
	document: '/mms/document',
	audio: '/mms/audio',
	sticker: '/mms/image',
	// WA Web: WAWebMmsClientFormatHashUrl
	'thumbnail-link': '/mms/thumbnail-link',
	'product-catalog-image': '/product/image',
	'md-app-state': '',
	'md-msg-hist': '/mms/md-app-state',
	'biz-cover-photo': '/pps/biz-cover-photo',
	'group-history': '/mms/group-history',
	// WA Web: WAWebMmsClientFormatHashUrl
	'sticker-pack': '/mms/sticker-pack',
	'thumbnail-sticker-pack': '/mms/thumbnail-sticker-pack'
}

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
	'thumbnail-sticker-pack': 'Sticker Pack Thumbnail'
}

/**
 * Media types whose HKDF info is not of the form `WhatsApp <name> Keys`.
 * WA Web: WAWebCryptoMediaTypeInfo returns "Group History" for MEDIA_TYPES.GROUP_HISTORY.
 */
export const MEDIA_HKDF_INFO_OVERRIDES: { [T in keyof typeof MEDIA_HKDF_KEY_MAPPING]?: string } = {
	'group-history': 'Group History'
}

export type MediaType = keyof typeof MEDIA_HKDF_KEY_MAPPING

export const MEDIA_KEYS = Object.keys(MEDIA_PATH_MAP) as MediaType[]

/** 120s timeout for history sync stall detection, same as WA Web's handleChunkProgress / restartPausedTimer (g = 120) */
export const HISTORY_SYNC_PAUSED_TIMEOUT_MS = 120_000

export const MIN_PREKEY_COUNT = 5

/** stanzas asked for in each offline_batch request during the offline catch-up */
export const OFFLINE_BATCH_SIZE = 100

/** quiet time after the last offline stanza before the next batch is requested, same as WA Web's WAWebOfflineHandler (E = 100) */
export const OFFLINE_BATCH_DEBOUNCE_MS = 100

export const INITIAL_PREKEY_COUNT = 812

export const UPLOAD_TIMEOUT = 30000 // 30 seconds

export const TimeMs = {
	Minute: 60 * 1000,
	Hour: 60 * 60 * 1000,
	Day: 24 * 60 * 60 * 1000,
	Week: 7 * 24 * 60 * 60 * 1000
}
