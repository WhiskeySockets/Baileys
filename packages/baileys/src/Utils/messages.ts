import { Boom } from '@hapi/boom'
import { randomBytes } from 'crypto'
import { promises as fs } from 'fs'
import type Long from 'long'
import { proto } from 'protococktail'
import { type Transform } from 'stream'
import {
	CALL_AUDIO_PREFIX,
	CALL_VIDEO_PREFIX,
	MEDIA_HKDF_KEY_MAPPING,
	MEDIA_KEYS,
	MEDIA_PATH_MAP,
	type MediaType,
	URL_REGEX,
	WA_DEFAULT_EPHEMERAL
} from '../Defaults'
import type {
	AlbumMessageOptions,
	AnyMediaMessageContent,
	AnyMessageContent,
	ButtonReplyInfo,
	ChatThemeOptions,
	DownloadableMessage,
	EventMessageOptions,
	GroupInviteInfo,
	InteractiveMessageOptions,
	ListOptions,
	MessageContentGenerationOptions,
	MessageGenerationOptions,
	MessageGenerationOptionsFromContent,
	MessageUserReceipt,
	MessageWithContextInfo,
	NativeFlowResponseOptions,
	PollAddOptionMessage,
	PollMessageOptions,
	ReplyButtonsOptions,
	StickerPackOptions,
	TemplateOptions,
	WALocationMessage,
	WAMediaUpload,
	WAMediaUploadFunction,
	WAMessage,
	WAMessageContent,
	WAMessageKey,
	WASendableProduct,
	WATextMessage,
	WAUrlInfo
} from '../Types'
import { WAMessageStatus, WAProto } from '../Types'
import { isJidGroup, isJidNewsletter, isJidStatusBroadcast, jidNormalizedUser } from '../WABinary'
import { prepareChatThemeMessage } from './chat-theme'
import { sha256 } from './crypto'
import { getFutureProofMessage } from './future-proof-message'
import { generateMessageIDV2, getKeyAuthor, toNumber, unixTimestampSeconds } from './generics'
import { hasGroupStatusWrapper, isGroupStatusAddon, wrapGroupStatusMessage } from './group-status'
import { discardRawBody, httpFetch, isBoomRequestError } from './http-request'
import {
	buildInteractiveContent,
	buildListMessage,
	buildNativeFlowResponse,
	buildTemplateMessage,
	type InteractiveMediaPreparer,
	replyButtonsToInteractive
} from './interactive-messages'
import type { ILogger } from './logger'
import {
	downloadContentFromMessage,
	encryptedStream,
	generateThumbnail,
	getAudioDuration,
	getAudioMimetype,
	getAudioWaveform,
	getRawMediaUploadData,
	getVideoMetadata,
	isAnimatedWebp,
	isAnimatedWebpFile,
	isUsableUploadDirectPath,
	isUsableUploadUrl,
	type MediaDownloadOptions,
	safeUploadLogger,
	safeUploadLoggerFrom,
	uploadErrorLogFields,
	uploadErrorName
} from './messages-media'
import { registerNewsletterMediaHandle } from './newsletter-media'
import { shouldIncludeReportingToken } from './reporting-utils'
import { prepareStickerPackMessage } from './sticker-pack'
import { canCarryStickerSound, readStickerSound, wrapSoundSticker } from './sticker-sound'

type ExtractByKey<T, K extends PropertyKey> = T extends Record<K, any> ? T : never

type MediaUploadData = {
	media: WAMediaUpload
	caption?: string
	ptt?: boolean
	ptv?: boolean
	seconds?: number
	gifPlayback?: boolean
	fileName?: string
	title?: string
	jpegThumbnail?: string | Uint8Array
	pageCount?: number
	mimetype?: string
	width?: number
	height?: number
	waveform?: Uint8Array
	backgroundArgb?: number
	isAnimated?: boolean
}

const MIMETYPE_MAP: { [T in MediaType]?: string } = {
	image: 'image/jpeg',
	video: 'video/mp4',
	document: 'application/pdf',
	audio: 'audio/ogg; codecs=opus',
	sticker: 'image/webp',
	'product-catalog-image': 'image/jpeg'
}

/** Fields of one message, which a later message with the same cached file must not get */
const CACHED_MESSAGE_FIELDS = [
	'caption',
	'contextInfo',
	'annotations',
	'interactiveAnnotations',
	'viewOnce',
	'ptt',
	'gifPlayback',
	'backgroundArgb'
]

const MessageTypeProto = {
	image: WAProto.Message.ImageMessage,
	video: WAProto.Message.VideoMessage,
	audio: WAProto.Message.AudioMessage,
	sticker: WAProto.Message.StickerMessage,
	document: WAProto.Message.DocumentMessage
} as const

/**
 * Uses a regex to test whether the string contains a URL, and returns the URL if it does.
 * @param text eg. hello https://google.com
 * @returns the URL, eg. https://google.com
 */
export const extractUrlFromText = (text: string) => text.match(URL_REGEX)?.[0]

/**
 * Makes a preview for the first link in a text.
 *
 * @param text - the text
 * @param getUrlInfo - makes the preview
 * @param logger - gets a warning when it fails
 * @returns the preview, or `undefined` if there is no link or it failed
 */
export const generateLinkPreviewIfRequired = async (
	text: string,
	getUrlInfo: MessageGenerationOptions['getUrlInfo'],
	logger: MessageGenerationOptions['logger']
) => {
	const url = extractUrlFromText(text)
	if (!!getUrlInfo && url) {
		try {
			const urlInfo = await getUrlInfo(url)
			return urlInfo
		} catch (error: any) {
			// ignore if fails
			safeUploadLogger(logger)?.warn({ errorName: uploadErrorName(error) }, 'url generation failed')
		}
	}
}

/** ARGB value of a hex string (`#RRGGBB` or `#AARRGGBB`) or a number, as an unsigned 32 bit integer */
const assertColor = (color: string | number) => {
	if (typeof color === 'number') {
		return color >>> 0
	}

	if (typeof color !== 'string') {
		throw new Boom('Invalid message content', { statusCode: 400 })
	}

	let hex = color.trim().replace('#', '')
	if (hex.length <= 6) {
		hex = 'FF' + hex.padStart(6, '0')
	}

	return parseInt(hex, 16)
}

const hasBackgroundColor = ({ backgroundColor }: { backgroundColor?: string | number }) =>
	typeof backgroundColor === 'number' || !!backgroundColor

// option fields are read once, prototype-carried ones included, into
// a plain snapshot: a throwing getter reports as an invalid option
// instead of escaping raw, a mutating one cannot answer differently
// at each use, and an unused field is never read at all. The logger
// is the guarded one, read through its own guard
const MESSAGE_OPTION_FIELDS = [
	'mediaTypeOverride',
	'upload',
	'mediaCache',
	'mediaUploadTimeoutMs',
	'options',
	'backgroundColor',
	'font',
	'getUrlInfo',
	'getProfilePicUrl',
	'getCallLink',
	'jid',
	'messageId',
	'useCachedGroupMetadata',
	'newsletterSubscriberOnly',
	'timestamp',
	'quoted',
	'ephemeralExpiration',
	'statusJidList',
	'broadcast',
	'groupStatus',
	'statusMentions',
	'scheduledTimestamp',
	'userJid'
] as const

const snapshotMessageOptions = <T extends object>(given: T): T => {
	const snapshot: Record<string, unknown> = { logger: safeUploadLoggerFrom(given) }
	for (const field of MESSAGE_OPTION_FIELDS) {
		try {
			const value = (given as Record<string, unknown>)?.[field]
			if (value !== undefined) {
				snapshot[field] = value
			}
		} catch {
			// an unreadable upload timeout defaults like an invalid
			// one; every other unreadable option is refused
			if (field !== 'mediaUploadTimeoutMs') {
				throw new Boom('Invalid message options', { statusCode: 400 })
			}
		}
	}

	return snapshot as T
}

// mediaUrl and directPath are optional in an upload result (a cover photo
// receipt has neither), so a custom upload function can return no locator at
// all; sending that would deliver media nobody can download, and cache it.
// Either locator on its own is usable, but a malformed companion is dropped:
// download tries directPath first and does not fall back to the url when the
// path itself is unusable, so forwarding both would break a usable upload.
const usableUploadLocator = (upload: Awaited<ReturnType<WAMediaUploadFunction>> | null | undefined) => {
	// each field is read once: a getter that answers differently on the
	// second read must not swap a validated locator for a malformed one
	let rawMediaUrl: unknown
	let rawDirectPath: unknown
	try {
		rawMediaUrl = upload?.mediaUrl
	} catch {}

	try {
		rawDirectPath = upload?.directPath
	} catch {}

	const mediaUrl = isUsableUploadUrl(rawMediaUrl) ? rawMediaUrl : undefined
	const directPath = isUsableUploadDirectPath(rawDirectPath) ? rawDirectPath : undefined
	if (!mediaUrl && !directPath) {
		throw new Boom('Media upload returned no url or direct path', { statusCode: 502 })
	}

	return { mediaUrl, directPath }
}

const usableThumbnailPair = (upload: Awaited<ReturnType<WAMediaUploadFunction>> | null | undefined) => {
	let thumbnailDirectPath: unknown
	let thumbnailSha256: unknown
	try {
		thumbnailDirectPath = upload?.thumbnailDirectPath
		thumbnailSha256 = upload?.thumbnailSha256
	} catch {
		return {}
	}

	if (!isUsableUploadDirectPath(thumbnailDirectPath) || typeof thumbnailSha256 !== 'string') {
		return {}
	}

	if (thumbnailSha256.length > 44 || !/^[A-Za-z0-9+/]+={0,2}$/.test(thumbnailSha256)) {
		return {}
	}

	const decoded = Buffer.from(thumbnailSha256, 'base64')
	return decoded.length === 32 && decoded.toString('base64').replace(/=+$/, '') === thumbnailSha256.replace(/=+$/, '')
		? { thumbnailDirectPath, thumbnailSha256: decoded }
		: {}
}

/**
 * Encrypts and uploads an image, video, audio, sticker or file.
 *
 * @param message - the media, as you would pass it to `sendMessage()`
 * @param givenOptions - how to upload it, and more
 * @returns the message content with the uploaded media
 */
export const prepareWAMessageMedia = async (
	message: AnyMediaMessageContent,
	givenOptions: MessageContentGenerationOptions
) => {
	const options = snapshotMessageOptions(givenOptions)
	// a throwing logger must not mask the upload outcome or its cleanup
	const logger = safeUploadLoggerFrom(options)

	let mediaType: (typeof MEDIA_KEYS)[number] | undefined
	try {
		for (const key of MEDIA_KEYS) {
			if (key in message) {
				mediaType = key
			}
		}
	} catch {
		throw new Boom('Invalid message content', { statusCode: 400 })
	}

	if (!mediaType) {
		throw new Boom('Invalid media type', { statusCode: 400 })
	}

	const rawMediaTypeOverride = options.mediaTypeOverride
	if (
		rawMediaTypeOverride &&
		(typeof rawMediaTypeOverride !== 'string' ||
			!Object.prototype.hasOwnProperty.call(MEDIA_HKDF_KEY_MAPPING, rawMediaTypeOverride))
	) {
		throw new Boom('Invalid media type', { statusCode: 400 })
	}

	const mediaTypeOverride = rawMediaTypeOverride || mediaType

	// the spread reads every field once, and the media comes from
	// that copy: reading it off the message again would let a
	// mutating getter swap the file that was spread, and a throwing
	// getter is an invalid content, never the getter's own error raw.
	// A media field the spread cannot carry (prototype-carried or
	// non-enumerable) is read off the message, once, instead
	let uploadData: MediaUploadData
	try {
		const spread = { ...message } as Record<string, unknown>
		uploadData = {
			...spread,
			media: (mediaType in spread
				? spread[mediaType]
				: (message as Record<string, unknown>)[mediaType]) as WAMediaUpload
		}
	} catch {
		throw new Boom('Invalid message content', { statusCode: 400 })
	}

	delete (uploadData as any)[mediaType]
	// sidecars are computed from the encrypted file; a caller-supplied value
	// (e.g. copied off a received message) would not match this upload, and
	// channel media is sent unencrypted
	const uploadRecord = uploadData as Record<string, unknown>
	delete uploadRecord.streamingSidecar
	delete uploadRecord.firstFrameSidecar
	delete uploadRecord.firstFrameLength
	delete uploadRecord.scansSidecar
	delete uploadRecord.scanLengths
	delete uploadRecord.firstScanSidecar
	delete uploadRecord.firstScanLength
	const isNewsletter = !!options.jid && isJidNewsletter(options.jid)
	// a voice note always goes out as Ogg Opus; other audio gets the type of the file
	const requiresAudioMimetype = mediaType === 'audio' && !uploadData.mimetype && !uploadData.ptt
	// The protobuf cache holds encrypted chat media and cannot carry a newsletter upload handle.
	let cacheableKey: string | false
	try {
		cacheableKey =
			!isNewsletter &&
			typeof uploadData.media === 'object' &&
			uploadData.media !== null &&
			'url' in uploadData.media &&
			!!uploadData.media.url &&
			!!options.mediaCache &&
			// kept apart, as an entry of the other kind can hold a mimetype set by the caller
			(requiresAudioMimetype ? 'audio-detected' : mediaType) + ':' + uploadData.media.url.toString()
	} catch {
		throw new Boom('Invalid message content', { statusCode: 400 })
	}

	if (mediaType === 'document') {
		if (!uploadData.fileName) {
			uploadData.fileName = 'file'
		}

		// WA Web sends the file name as the title too
		uploadData.title ??= uploadData.fileName
		if (typeof uploadData.jpegThumbnail === 'string') {
			uploadData.jpegThumbnail = Buffer.from(uploadData.jpegThumbnail, 'base64')
		}

		if (uploadData.pageCount !== undefined && !Number.isFinite(uploadData.pageCount)) {
			// not deleted, so it also replaces the count of a cached upload
			uploadData.pageCount = undefined
		}
	}

	if (!uploadData.mimetype) {
		uploadData.mimetype = MIMETYPE_MAP[mediaType]
	}

	// set before the cache is read: the color belongs to this message, not to the uploaded file
	if (mediaType === 'audio' && uploadData.ptt === true && hasBackgroundColor(options)) {
		uploadData.backgroundArgb = assertColor(options.backgroundColor!)
	}

	if (cacheableKey) {
		const mediaBuff = await options.mediaCache!.get<Buffer>(cacheableKey)
		if (mediaBuff) {
			logger?.debug({ mediaType }, 'got media cache hit')

			const obj = proto.Message.decode(mediaBuff)
			// a video note is cached as `ptvMessage`
			const cached = (obj.ptvMessage ?? obj[`${mediaType}Message` as keyof proto.Message]) as Record<string, unknown>
			if (requiresAudioMimetype) {
				// the cached message has the type read from the file
				delete uploadData.mimetype
			}

			// these belong to the message that uploaded the file, not to the file
			for (const field of CACHED_MESSAGE_FIELDS) {
				delete cached[field]
			}

			Object.assign(cached, { ...uploadData, media: undefined })
			if (mediaType === 'video') {
				delete obj.videoMessage
				delete obj.ptvMessage
				obj[uploadData.ptv ? 'ptvMessage' : 'videoMessage'] = cached
			}

			return obj
		}
	}

	const requiresDurationComputation = mediaType === 'audio' && typeof uploadData.seconds === 'undefined'
	const requiresThumbnailComputation =
		(mediaType === 'image' || mediaType === 'video') && typeof uploadData['jpegThumbnail'] === 'undefined'
	const requiresWaveformProcessing =
		mediaType === 'audio' && uploadData.ptt === true && typeof uploadData.waveform === 'undefined'
	// without these the recipient sees no duration & a guessed bubble shape until the video downloads
	const requiresVideoMetadata =
		mediaType === 'video' &&
		(typeof uploadData.seconds === 'undefined' ||
			typeof uploadData.width === 'undefined' ||
			typeof uploadData.height === 'undefined')
	// WA Web sets isAnimated from the file (WAWebStickerUtils); callers rarely know to pass it
	let requiresAnimationDetection = mediaType === 'sticker' && typeof uploadData.isAnimated === 'undefined'
	if (requiresAnimationDetection && Buffer.isBuffer(uploadData.media)) {
		uploadData.isAnimated = isAnimatedWebp(uploadData.media)
		requiresAnimationDetection = false
	}

	/** Fills in what the receiving client needs to render the media and the caller left out */
	const addMediaMetadata = async (filePath: string) => {
		try {
			if (requiresAudioMimetype) {
				// on its own, so a failure doesn't cost the duration as well
				const detected = await getAudioMimetype(filePath).catch(err => {
					logger?.warn(uploadErrorLogFields(err), 'failed to read audio mimetype')
					return undefined
				})
				uploadData.mimetype = detected ?? uploadData.mimetype
				logger?.debug({ mimetype: uploadData.mimetype }, 'read audio mimetype')
			}

			if (requiresThumbnailComputation) {
				const { thumbnail, originalImageDimensions } = await generateThumbnail(
					filePath,
					mediaType as 'image' | 'video',
					{ logger }
				)
				uploadData.jpegThumbnail = thumbnail
				if (originalImageDimensions) {
					uploadData.width ??= originalImageDimensions.width
					uploadData.height ??= originalImageDimensions.height
					logger?.debug('set dimensions')
				}

				logger?.debug('generated thumbnail')
			}

			if (requiresDurationComputation) {
				uploadData.seconds = await getAudioDuration(filePath)
				logger?.debug('computed audio duration')
			}

			if (requiresVideoMetadata) {
				const metadata = await getVideoMetadata(filePath)
				if (metadata) {
					uploadData.seconds ??= metadata.seconds
					// keep caller-provided dimensions together rather than mixing them with the file's
					if (typeof uploadData.width === 'undefined' && typeof uploadData.height === 'undefined') {
						uploadData.width = metadata.width
						uploadData.height = metadata.height
					}

					logger?.debug({ metadata }, 'read video metadata')
				}
			}

			if (requiresWaveformProcessing) {
				uploadData.waveform = await getAudioWaveform(filePath, logger)
				logger?.debug('processed waveform')
			}

			if (requiresAnimationDetection) {
				uploadData.isAnimated = await isAnimatedWebpFile(filePath)
				logger?.debug({ isAnimated: uploadData.isAnimated }, 'detected sticker animation')
			}
		} catch (error) {
			logger?.warn({ errorName: uploadErrorName(error) }, 'failed to obtain extra info')
		}
	}

	if (isNewsletter) {
		logger?.info('Preparing raw media for newsletter')
		const { filePath, fileSha256, fileLength } = await getRawMediaUploadData(
			uploadData.media,
			mediaTypeOverride,
			logger
		)

		let uploadType = mediaType
		if (mediaType === 'video') {
			uploadType = uploadData.ptv ? 'ptv' : uploadData.gifPlayback ? 'gif' : 'video'
		} else if (mediaType === 'audio' && uploadData.ptt) {
			uploadType = 'ptt'
		}

		// channel media is sent unencrypted, so the uploaded file is the original
		const metadata = addMediaMetadata(filePath)
		let upload: Awaited<ReturnType<WAMediaUploadFunction>>
		try {
			upload = await options.upload(filePath, {
				fileEncSha256B64: fileSha256.toString('base64'),
				mediaType: uploadType,
				timeoutMs: options.mediaUploadTimeoutMs,
				newsletter: true
			})
		} finally {
			// addMediaMetadata never rejects; let it finish reading the file before it is removed
			await metadata
			await fs
				.unlink(filePath)
				.catch(err => logger?.warn(uploadErrorLogFields(err), 'failed to remove temporary newsletter media'))
		}

		const { mediaUrl, directPath } = usableUploadLocator(upload)
		let rawHandle: unknown
		try {
			rawHandle = upload?.handle
		} catch {}

		const handle =
			typeof rawHandle === 'string' &&
			rawHandle &&
			!/[\s\u0000-\u001f\u007f-\u009f\p{Cf}]/u.test(rawHandle) &&
			!/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(rawHandle)
				? rawHandle
				: undefined
		const obj = WAProto.Message.fromObject({
			// todo: add more support here
			[`${mediaType}Message`]: MessageTypeProto[mediaType as keyof typeof MessageTypeProto].fromObject({
				url: mediaUrl,
				directPath,
				fileSha256,
				fileLength,
				// channel previews load this server-generated thumbnail (WAWebGenerateImageMessageProto)
				...usableThumbnailPair(upload),
				...uploadData,
				media: undefined
			})
		})

		if (uploadData.ptv) {
			obj.ptvMessage = obj.videoMessage
			delete obj.videoMessage
		}

		if (obj.stickerMessage) {
			obj.stickerMessage.stickerSentTs = Date.now()
		}

		if (handle) {
			const key = getContentType(obj)
			const payload = key && obj[key]
			if (payload && typeof payload === 'object') {
				registerNewsletterMediaHandle(payload, handle)
			}
		}

		return obj
	}

	const requiresOriginalForSomeProcessing =
		requiresAudioMimetype ||
		requiresDurationComputation ||
		requiresThumbnailComputation ||
		requiresWaveformProcessing ||
		requiresVideoMetadata ||
		requiresAnimationDetection
	const encryptionMediaType = mediaTypeOverride
	// some overrides, like `ptt`, only change the encryption keys and have no upload path of their own
	const uploadMediaType =
		Object.prototype.hasOwnProperty.call(MEDIA_PATH_MAP, encryptionMediaType) && MEDIA_PATH_MAP[encryptionMediaType]
			? encryptionMediaType
			: mediaType
	const {
		mediaKey,
		encFilePath,
		originalFilePath,
		fileEncSha256,
		fileSha256,
		fileLength,
		streamingSidecar,
		firstFrameSidecar,
		firstFrameLength,
		scansSidecar,
		scanLengths
	} = await encryptedStream(uploadData.media, encryptionMediaType, {
		logger,
		saveOriginalFileIfRequired: requiresOriginalForSomeProcessing,
		opts: options.options
	})

	const fileEncSha256B64 = fileEncSha256.toString('base64')
	const metadata = addMediaMetadata(originalFilePath!)
	const { mediaUrl, directPath } = await (async () => {
		const result = await options.upload(encFilePath, {
			fileEncSha256B64,
			mediaType: uploadMediaType,
			timeoutMs: options.mediaUploadTimeoutMs
		})
		const locator = usableUploadLocator(result)
		logger?.debug({ mediaType: uploadMediaType }, 'uploaded media')
		return locator
	})().finally(async () => {
		// addMediaMetadata never rejects; let it finish reading the original before it is removed
		await metadata
		// each on its own, so a failure doesn't leave the other file behind
		await Promise.all(
			[encFilePath, originalFilePath].map(
				path =>
					path && fs.unlink(path).catch(err => logger?.warn(uploadErrorLogFields(err), 'failed to remove tmp file'))
			)
		)
		logger?.debug('removed tmp files')
	})

	const obj = WAProto.Message.fromObject({
		[`${mediaType}Message`]: MessageTypeProto[mediaType as keyof typeof MessageTypeProto].fromObject({
			url: mediaUrl,
			directPath,
			mediaKey,
			fileEncSha256,
			fileSha256,
			fileLength,
			...(streamingSidecar ? { streamingSidecar } : {}),
			mediaKeyTimestamp: unixTimestampSeconds(),
			...uploadData,
			...(firstFrameSidecar ? { firstFrameSidecar, firstFrameLength } : {}),
			...(scansSidecar ? { scansSidecar, scanLengths } : {}),
			media: undefined
		})
	})

	if (uploadData.ptv) {
		obj.ptvMessage = obj.videoMessage
		delete obj.videoMessage
	}

	if (cacheableKey) {
		logger?.debug({ mediaType }, 'set cache')
		await options.mediaCache!.set(cacheableKey, WAProto.Message.encode(obj).finish())
	}

	return obj
}

/**
 * Builds the message that turns disappearing messages on or off in a chat.
 *
 * @param ephemeralExpiration - how long messages last, in seconds; `0` turns it off
 * @returns the message content
 */
export const prepareDisappearingMessageSettingContent = (ephemeralExpiration?: number) => {
	ephemeralExpiration = ephemeralExpiration || 0
	const content: WAMessageContent = {
		ephemeralMessage: {
			message: {
				protocolMessage: {
					type: WAProto.Message.ProtocolMessage.Type.EPHEMERAL_SETTING,
					ephemeralExpiration,
					// WAWebGenerateProtocolEphemeralSettingMessageProto + WAWebChangeEphemeralDurationChatAction
					disappearingMode: {
						initiator: WAProto.DisappearingMode.Initiator.CHANGED_IN_CHAT,
						trigger: WAProto.DisappearingMode.Trigger.CHAT_SETTING,
						initiatedByMe: true
					}
				}
			}
		}
	}
	return WAProto.Message.fromObject(content)
}

/** Wrappers that change how the content is shown, so a forwarded message keeps them */
const FORWARDED_WRAPPERS = ['spoilerMessage', 'lottieStickerMessage', 'audioStickerPackMessage'] as const

const getForwardedWrappers = (content: proto.IMessage | null | undefined) => {
	const wrappers: (typeof FORWARDED_WRAPPERS)[number][] = []
	// normalizeMessageContent unwraps five levels too
	for (let i = 0; i < 5; i++) {
		const wrapper = getFutureProofMessage(content)
		if (!wrapper) break

		const key = FORWARDED_WRAPPERS.find(field => content?.[field] === wrapper)
		if (key) wrappers.push(key)
		content = wrapper.message
	}

	return wrappers
}

/**
 * Copies a message so it can be forwarded.
 *
 * @param message - the message
 * @param forceForward - show it as forwarded even if you wrote it
 * @returns the message content
 * @throws `Boom` 400 if the message has no content
 */
export const generateForwardMessageContent = (message: WAMessage, forceForward?: boolean) => {
	let content = message.message
	if (!content) {
		throw new Boom('no content in message', { statusCode: 400 })
	}

	const wrappers = getForwardedWrappers(content)
	// hacky copy
	content = normalizeMessageContent(content)
	content = proto.Message.decode(proto.Message.encode(content!).finish())

	let key = getContentType(content)
	if (!key) {
		throw new Boom('no content in message', { statusCode: 400 })
	}

	let score = (content[key] as { contextInfo?: proto.IContextInfo | null })?.contextInfo?.forwardingScore || 0
	score += message.key.fromMe && !forceForward ? 0 : 1
	// strip senderKeyDistributionMessage, messageContextInfo and any other envelope fields
	const forwarded: proto.IMessage =
		key === 'conversation' ? { extendedTextMessage: { text: content.conversation } } : { [key]: content[key] }
	if (key === 'conversation') {
		key = 'extendedTextMessage'
	}

	const key_ = forwarded[key] as { contextInfo?: proto.IContextInfo | null } | undefined
	if (key_ && typeof key_ === 'object') {
		if (score > 0) {
			key_.contextInfo = { forwardingScore: score, isForwarded: true }
		} else {
			key_.contextInfo = {}
		}
	}

	return proto.Message.create(
		wrappers.reduceRight<proto.IMessage>((inner, wrapper) => ({ [wrapper]: { message: inner } }), forwarded)
	)
}

/**
 * Tells whether content for `sendMessage()` has a field that is set, and narrows its type.
 *
 * @param message - the content
 * @param key - the field
 * @returns whether the field is set
 */
export const hasNonNullishProperty = <K extends PropertyKey>(
	message: AnyMessageContent,
	key: K
): message is ExtractByKey<AnyMessageContent, K> => {
	try {
		if (typeof message !== 'object' || message === null || !(key in message)) {
			return false
		}

		const value = (message as any)[key]
		return value !== null && value !== undefined
	} catch {
		return false
	}
}

/**
 * Turns what you pass to `sendMessage()` into WhatsApp's own format. Uploads media on the way.
 *
 * @param message - the content
 * @param givenOptions - how to upload media, make link previews, and more
 * @returns the message content
 */
export const generateWAMessageContent = async (
	message: AnyMessageContent,
	givenOptions: MessageContentGenerationOptions
) => {
	const options = snapshotMessageOptions(givenOptions)
	let m: WAMessageContent = {}
	const logger = safeUploadLoggerFrom(options)
	const prepareInteractiveMedia: InteractiveMediaPreparer = media => prepareWAMessageMedia(media, options)
	// each content field is read once, lazily, and the branch and the
	// wrappers below use that captured value: a getter that throws on
	// a second read is never read twice, a mutating one cannot swap
	// the value its branch was chosen for, and a field no branch
	// reaches is never read at all. A throwing getter, or a proxy
	// whose `in` trap throws, is an invalid content instead of
	// escaping raw or silently sending a different branch
	type CapturedField = { present: boolean; hasValue: boolean; value: unknown }
	const captured = new Map<string, CapturedField>()
	const readField = (key: string): CapturedField => {
		const hit = captured.get(key)
		if (hit?.hasValue) {
			return hit
		}

		let field: CapturedField
		try {
			const present = hit ? hit.present : typeof message === 'object' && message !== null && key in message
			field = { present, hasValue: true, value: present ? (message as Record<string, unknown>)[key] : undefined }
		} catch {
			throw new Boom('Invalid message content', { statusCode: 400 })
		}

		captured.set(key, field)
		return field
	}

	const hasFieldPresent = (key: string) => {
		const hit = captured.get(key)
		if (hit) {
			return hit.present
		}

		let present: boolean
		try {
			present = typeof message === 'object' && message !== null && key in message
		} catch {
			throw new Boom('Invalid message content', { statusCode: 400 })
		}

		captured.set(key, { present, hasValue: false, value: undefined })
		return present
	}

	const hasContent = (key: string) => {
		const field = readField(key)
		return field.present && field.value !== null && field.value !== undefined
	}

	const hasOptional = (key: string) => {
		const field = readField(key)
		return field.present && field.value !== null
	}

	const contentValue = <T>(key: string) => readField(key).value as T
	// the spread sites copy through descriptors instead of spreading
	// the message: each own enumerable field is read once and
	// recorded, captured fields are pinned over the copy (a
	// prototype-carried or non-enumerable discriminant included), so
	// neither the copy nor a wrapper below reads a getter twice
	const snapshotContent = (): Record<string | symbol, unknown> => {
		let descriptors: Record<string | symbol, PropertyDescriptor>
		try {
			descriptors = Object.getOwnPropertyDescriptors(message)
		} catch {
			throw new Boom('Invalid message content', { statusCode: 400 })
		}

		const snapshot: Record<string | symbol, unknown> = {}
		for (const key of Reflect.ownKeys(descriptors)) {
			const descriptor = descriptors[key]!
			if (!descriptor.enumerable) {
				continue
			}

			const hit = typeof key === 'string' ? captured.get(key) : undefined
			if (hit?.hasValue) {
				snapshot[key] = hit.value
				continue
			}

			let value: unknown
			try {
				value = (message as Record<string | symbol, unknown>)[key]
			} catch {
				throw new Boom('Invalid message content', { statusCode: 400 })
			}

			snapshot[key] = value
			if (typeof key === 'string') {
				captured.set(key, { present: true, hasValue: true, value })
			}
		}

		for (const [key, field] of captured) {
			if (field.present && field.hasValue && !(key in snapshot)) {
				snapshot[key] = field.value
			}
		}

		return snapshot
	}

	// a raw buttonsMessage is dropped by WA Web and not rendered by the phone apps, only its copy button form is
	let buttonsMessage: unknown
	try {
		buttonsMessage = (message as { buttonsMessage?: unknown }).buttonsMessage
	} catch {
		throw new Boom('Invalid message content', { statusCode: 400 })
	}

	captured.set('buttonsMessage', { present: false, hasValue: true, value: buttonsMessage })
	if (buttonsMessage) {
		throw new Boom('buttonsMessage is no longer sent; use replyButtons or interactive (native flow) instead', {
			statusCode: 400
		})
	} else if (hasContent('interactive')) {
		m = await buildInteractiveContent(
			contentValue<InteractiveMessageOptions>('interactive'),
			prepareInteractiveMedia,
			logger
		)
	} else if (hasContent('replyButtons')) {
		m = await buildInteractiveContent(
			replyButtonsToInteractive(contentValue<ReplyButtonsOptions>('replyButtons')),
			prepareInteractiveMedia,
			logger
		)
	} else if (hasContent('template')) {
		m.templateMessage = await buildTemplateMessage(contentValue<TemplateOptions>('template'), prepareInteractiveMedia)
	} else if (hasContent('list')) {
		m.listMessage = buildListMessage(contentValue<ListOptions>('list'))
	} else if (hasContent('nativeFlowResponse')) {
		m.interactiveResponseMessage = buildNativeFlowResponse(
			contentValue<NativeFlowResponseOptions>('nativeFlowResponse')
		)
	} else if (hasContent('text')) {
		const text = contentValue<string>('text')
		if (options.font !== undefined && typeof options.font !== 'number') {
			throw new Boom('Invalid message content', { statusCode: 400 })
		}

		const extContent = { text } as WATextMessage
		let urlInfo = contentValue<WAUrlInfo | null | undefined>('linkPreview')
		if (typeof urlInfo === 'undefined') {
			urlInfo = await generateLinkPreviewIfRequired(text, options.getUrlInfo, logger)
		}

		if (urlInfo) {
			// the preview fields are read once, guarded, like the
			// high-quality block below: a throwing getter is an
			// invalid content, not its own error raw
			try {
				extContent.matchedText = urlInfo['matched-text']
				extContent.jpegThumbnail = urlInfo.jpegThumbnail
				extContent.description = urlInfo.description
				extContent.title = urlInfo.title
			} catch {
				throw new Boom('Invalid message content', { statusCode: 400 })
			}

			extContent.previewType = 0

			try {
				const img = urlInfo.highQualityThumbnail
				const thumbnailDirectPath = img?.directPath
				if (img && isUsableUploadDirectPath(thumbnailDirectPath)) {
					const mediaKey = img.mediaKey
					const mediaKeyTimestamp = img.mediaKeyTimestamp
					const width = img.width
					const height = img.height
					const fileSha256 = img.fileSha256
					const fileEncSha256 = img.fileEncSha256
					extContent.thumbnailDirectPath = thumbnailDirectPath
					extContent.mediaKey = mediaKey
					extContent.mediaKeyTimestamp = mediaKeyTimestamp
					extContent.thumbnailWidth = width
					extContent.thumbnailHeight = height
					extContent.thumbnailSha256 = fileSha256
					extContent.thumbnailEncSha256 = fileEncSha256
				}
			} catch {}
		}

		if (hasBackgroundColor(options)) {
			extContent.backgroundArgb = assertColor(options.backgroundColor!)
		}

		if (options.font) {
			extContent.font = options.font
		}

		m.extendedTextMessage = extContent
	} else if (hasContent('contacts')) {
		const givenContacts = contentValue<{ displayName?: string; contacts: proto.Message.IContactMessage[] }>('contacts')
		// the list and each contact are read once into plain copies:
		// the proto create would otherwise re-read every getter
		let contacts: { displayName?: string; contacts: proto.Message.IContactMessage[] }
		try {
			const list = givenContacts.contacts
			contacts = {
				displayName: givenContacts.displayName,
				contacts: Array.from({ length: list.length }, (_, index) => {
					const contact = list[index]!
					return {
						displayName: contact.displayName,
						vcard: contact.vcard,
						contextInfo: contact.contextInfo,
						isSelfContact: contact.isSelfContact
					}
				})
			}
		} catch {
			throw new Boom('Invalid message content', { statusCode: 400 })
		}

		if (!contacts.contacts.length) {
			throw new Boom('require atleast 1 contact', { statusCode: 400 })
		}

		if (contacts.contacts.length === 1) {
			m.contactMessage = WAProto.Message.ContactMessage.create(contacts.contacts[0])
		} else {
			m.contactsArrayMessage = WAProto.Message.ContactsArrayMessage.create(contacts)
		}
	} else if (hasContent('location')) {
		const givenLocation = contentValue<WALocationMessage>('location')
		let location: WALocationMessage
		try {
			location = {
				degreesLatitude: givenLocation.degreesLatitude,
				degreesLongitude: givenLocation.degreesLongitude,
				name: givenLocation.name,
				address: givenLocation.address,
				url: givenLocation.url,
				isLive: givenLocation.isLive,
				accuracyInMeters: givenLocation.accuracyInMeters,
				speedInMps: givenLocation.speedInMps,
				degreesClockwiseFromMagneticNorth: givenLocation.degreesClockwiseFromMagneticNorth,
				comment: givenLocation.comment,
				jpegThumbnail: givenLocation.jpegThumbnail,
				contextInfo: givenLocation.contextInfo
			}
		} catch {
			throw new Boom('Invalid message content', { statusCode: 400 })
		}

		m.locationMessage = WAProto.Message.LocationMessage.create(location)
	} else if (hasContent('react')) {
		const givenReact = contentValue<proto.Message.IReactionMessage>('react')
		// snapshotted, never written back: a frozen reaction must
		// still send, and the caller's object stays as it was
		let reactContent: proto.Message.IReactionMessage
		try {
			const givenKey = givenReact.key
			reactContent = {
				text: givenReact.text,
				groupingKey: givenReact.groupingKey,
				senderTimestampMs: givenReact.senderTimestampMs || Date.now(),
				key: givenKey
					? ({
							remoteJid: givenKey.remoteJid,
							fromMe: givenKey.fromMe,
							id: givenKey.id,
							participant: givenKey.participant,
							server_id: (givenKey as WAMessageKey).server_id
						} as proto.Message.IReactionMessage['key'])
					: givenKey
			}
		} catch {
			throw new Boom('Invalid message content', { statusCode: 400 })
		}

		const react =
			options.jid && (isJidStatusBroadcast(options.jid) || isJidGroup(options.jid)) && reactContent.key
				? {
						...reactContent,
						key: {
							...reactContent.key,
							remoteJid: reactContent.key.remoteJid || options.jid,
							...(reactContent.key.participant ? { participant: jidNormalizedUser(reactContent.key.participant) } : {})
						}
					}
				: reactContent

		m.reactionMessage = WAProto.Message.ReactionMessage.create(react)
	} else if (hasContent('delete')) {
		const givenDeleteKey = contentValue<WAMessageKey>('delete')
		let deleteKey: WAMessageKey
		try {
			deleteKey = {
				remoteJid: givenDeleteKey.remoteJid,
				fromMe: givenDeleteKey.fromMe,
				id: givenDeleteKey.id,
				participant: givenDeleteKey.participant
			}
		} catch {
			throw new Boom('Invalid message content', { statusCode: 400 })
		}

		const key = {
			...deleteKey,
			...(options.jid && !deleteKey.remoteJid ? { remoteJid: options.jid } : {}),
			...(deleteKey.participant ? { participant: jidNormalizedUser(deleteKey.participant) } : {})
		}
		m.protocolMessage = {
			key,
			type: WAProto.Message.ProtocolMessage.Type.REVOKE
		}
	} else if (hasContent('forward')) {
		m = generateForwardMessageContent(contentValue<WAMessage>('forward'), contentValue<boolean | undefined>('force'))
	} else if (hasContent('disappearingMessagesInChat')) {
		const disappearing = contentValue<boolean | number>('disappearingMessagesInChat')
		const exp = typeof disappearing === 'boolean' ? (disappearing ? WA_DEFAULT_EPHEMERAL : 0) : disappearing
		m = prepareDisappearingMessageSettingContent(exp)
	} else if (hasContent('groupInvite')) {
		const groupInvite = contentValue<GroupInviteInfo>('groupInvite')
		let invite: GroupInviteInfo
		try {
			invite = {
				inviteCode: groupInvite.inviteCode,
				inviteExpiration: groupInvite.inviteExpiration,
				text: groupInvite.text,
				jid: groupInvite.jid,
				subject: groupInvite.subject,
				groupType: groupInvite.groupType,
				jpegThumbnail: groupInvite.jpegThumbnail
			}
		} catch {
			throw new Boom('Invalid message content', { statusCode: 400 })
		}

		m.groupInviteMessage = {
			inviteCode: invite.inviteCode,
			inviteExpiration: invite.inviteExpiration,
			caption: invite.text,
			groupJid: invite.jid,
			groupName: invite.subject,
			...(invite.groupType !== undefined ? { groupType: invite.groupType } : {})
		}
		if (invite.jpegThumbnail) {
			m.groupInviteMessage.jpegThumbnail =
				typeof invite.jpegThumbnail === 'string' ? Buffer.from(invite.jpegThumbnail, 'base64') : invite.jpegThumbnail
		} else if (options.getProfilePicUrl) {
			try {
				const pfpUrl = await options.getProfilePicUrl(invite.jid, 'preview')
				const resp = pfpUrl
					? await httpFetch(pfpUrl, {
							method: 'GET',
							dispatcher: options.options?.dispatcher,
							agent: options.options?.agent
						})
					: undefined
				if (resp?.ok) {
					m.groupInviteMessage.jpegThumbnail = Buffer.from(await resp.arrayBuffer())
				} else if (resp) {
					discardRawBody(resp.body)
				}
			} catch (err) {
				// the query fails for a group without a picture, or when we may not see it
				safeUploadLoggerFrom(options)?.warn(
					{ ...uploadErrorLogFields(err), groupJid: invite.jid },
					'failed to fetch group invite thumbnail'
				)
			}
		}
	} else if (hasContent('pin')) {
		const pinType = contentValue<proto.PinInChat.Type>('type')
		const givenPinKey = contentValue<WAMessageKey>('pin')
		let pinKey: WAMessageKey
		try {
			pinKey = {
				remoteJid: givenPinKey.remoteJid,
				fromMe: givenPinKey.fromMe,
				id: givenPinKey.id,
				participant: givenPinKey.participant
			}
		} catch {
			throw new Boom('Invalid message content', { statusCode: 400 })
		}

		m.pinInChatMessage = {
			key: pinKey,
			type: pinType,
			senderTimestampMs: Date.now()
		}
		m.messageContextInfo = {
			messageAddOnDurationInSecs: pinType === 1 ? contentValue<number | undefined>('time') || 86400 : 0
		}
	} else if (hasContent('keep') || hasContent('unkeep')) {
		const undo = !hasContent('keep')
		const givenKey = contentValue<WAMessageKey>(undo ? 'unkeep' : 'keep')
		let remoteJid: WAMessageKey['remoteJid']
		let fromMe: WAMessageKey['fromMe']
		let id: WAMessageKey['id']
		let participant: WAMessageKey['participant']
		try {
			remoteJid = givenKey.remoteJid
			fromMe = givenKey.fromMe
			id = givenKey.id
			participant = givenKey.participant
		} catch {
			throw new Boom('Invalid message content', { statusCode: 400 })
		}

		if (!id || !remoteJid) {
			throw new Boom('keep and unkeep require the key of the message', { statusCode: 400 })
		}

		m.keepInChatMessage = {
			key: { remoteJid, fromMe: !!fromMe, id, ...(participant ? { participant } : {}) },
			keepType: undo ? proto.KeepType.UNDO_KEEP_FOR_ALL : proto.KeepType.KEEP_FOR_ALL,
			timestampMs: Date.now()
		}
	} else if (hasContent('buttonReply')) {
		const givenButtonReply = contentValue<ButtonReplyInfo>('buttonReply')
		let buttonReply: ButtonReplyInfo
		try {
			buttonReply = {
				displayText: givenButtonReply.displayText,
				id: givenButtonReply.id,
				index: givenButtonReply.index,
				carouselCardIndex: givenButtonReply.carouselCardIndex
			}
		} catch {
			throw new Boom('Invalid message content', { statusCode: 400 })
		}

		switch (contentValue<'template' | 'plain'>('type')) {
			case 'template':
				m.templateButtonReplyMessage = {
					selectedDisplayText: buttonReply.displayText,
					selectedId: buttonReply.id,
					selectedIndex: buttonReply.index,
					selectedCarouselCardIndex: buttonReply.carouselCardIndex
				}
				break
			case 'plain':
				m.buttonsResponseMessage = {
					selectedButtonId: buttonReply.id,
					selectedDisplayText: buttonReply.displayText,
					type: proto.Message.ButtonsResponseMessage.Type.DISPLAY_TEXT
				}
				break
		}
	} else if (
		hasOptional('ptv') &&
		contentValue<boolean | undefined>('ptv') &&
		!(options.jid && isJidNewsletter(options.jid))
	) {
		const { videoMessage } = await prepareWAMessageMedia({ video: contentValue<WAMediaUpload>('video') }, options)
		m.ptvMessage = videoMessage
	} else if (hasContent('product')) {
		// snapshot before the upload: a throwing or mutating getter
		// must not escape raw after it, or swap the product sent
		const product = contentValue<WASendableProduct>('product')
		let productContent: Record<string, unknown>
		let productSnapshot: Record<string, unknown>
		let productImage: unknown
		try {
			productContent = {
				businessOwnerJid: contentValue<string | undefined>('businessOwnerJid'),
				body: contentValue<string | undefined>('body'),
				footer: contentValue<string | undefined>('footer')
			}
			productSnapshot = {
				productId: product.productId,
				title: product.title,
				description: product.description,
				currencyCode: product.currencyCode,
				priceAmount1000: product.priceAmount1000,
				retailerId: product.retailerId,
				url: product.url,
				productImageCount: product.productImageCount,
				firstImageId: product.firstImageId,
				salePriceAmount1000: product.salePriceAmount1000,
				signedUrl: product.signedUrl
			}
			productImage = product.productImage
		} catch {
			throw new Boom('Invalid message content', { statusCode: 400 })
		}

		const { imageMessage } = await prepareWAMessageMedia({ image: productImage as never }, options)
		m.productMessage = WAProto.Message.ProductMessage.create({
			...productContent,
			product: {
				...productSnapshot,
				productImage: imageMessage
			}
		})
	} else if (hasContent('listReply')) {
		const givenListReply = contentValue<Omit<proto.Message.IListResponseMessage, 'contextInfo'>>('listReply')
		try {
			const singleSelectReply = givenListReply.singleSelectReply
			m.listResponseMessage = {
				title: givenListReply.title,
				listType: givenListReply.listType,
				description: givenListReply.description,
				singleSelectReply: singleSelectReply ? { selectedRowId: singleSelectReply.selectedRowId } : singleSelectReply
			}
		} catch {
			throw new Boom('Invalid message content', { statusCode: 400 })
		}
	} else if (hasContent('event')) {
		const givenEvent = contentValue<EventMessageOptions>('event')
		// every field is read once, guarded, before the call-link
		// wait: a mutating getter must not answer one way for the
		// link and another for the message, and a startDate that is
		// not a usable date is an invalid content, not a raw throw
		let event: EventMessageOptions
		let startTime: number
		let endTime: number | undefined
		try {
			const givenLocation = givenEvent.location
			event = {
				name: givenEvent.name,
				description: givenEvent.description,
				startDate: givenEvent.startDate,
				endDate: givenEvent.endDate,
				location: givenLocation
					? {
							degreesLatitude: givenLocation.degreesLatitude,
							degreesLongitude: givenLocation.degreesLongitude,
							name: givenLocation.name,
							address: givenLocation.address,
							url: givenLocation.url,
							isLive: givenLocation.isLive,
							accuracyInMeters: givenLocation.accuracyInMeters,
							speedInMps: givenLocation.speedInMps,
							degreesClockwiseFromMagneticNorth: givenLocation.degreesClockwiseFromMagneticNorth,
							comment: givenLocation.comment,
							jpegThumbnail: givenLocation.jpegThumbnail,
							contextInfo: givenLocation.contextInfo
						}
					: givenLocation,
				call: givenEvent.call,
				isCancelled: givenEvent.isCancelled,
				isScheduleCall: givenEvent.isScheduleCall,
				extraGuestsAllowed: givenEvent.extraGuestsAllowed,
				reminderOffsetSec: givenEvent.reminderOffsetSec,
				messageSecret: givenEvent.messageSecret
			}
			startTime = Math.floor(event.startDate.getTime() / 1000)
			endTime = event.endDate ? Math.floor(event.endDate.getTime() / 1000) : undefined
			if (!Number.isFinite(startTime) || (endTime !== undefined && !Number.isFinite(endTime))) {
				throw new Error('invalid date')
			}
		} catch {
			throw new Boom('Invalid message content', { statusCode: 400 })
		}

		m.eventMessage = {}
		if (event.call && options.getCallLink) {
			const token = await options.getCallLink(event.call, { startTime })
			m.eventMessage.joinLink = (event.call === 'audio' ? CALL_AUDIO_PREFIX : CALL_VIDEO_PREFIX) + token
		}

		m.messageContextInfo = {
			// encKey
			messageSecret: event.messageSecret || randomBytes(32)
		}

		m.eventMessage.name = event.name
		m.eventMessage.description = event.description
		m.eventMessage.startTime = startTime
		m.eventMessage.endTime = endTime
		m.eventMessage.isCanceled = event.isCancelled ?? false
		m.eventMessage.extraGuestsAllowed = event.extraGuestsAllowed
		m.eventMessage.isScheduleCall = event.isScheduleCall ?? false
		m.eventMessage.location = event.location
		if (event.reminderOffsetSec !== undefined) {
			if (!Number.isInteger(event.reminderOffsetSec) || event.reminderOffsetSec < 0) {
				throw new Boom('event.reminderOffsetSec must be a whole number of seconds, 0 or more', { statusCode: 400 })
			}

			m.eventMessage.hasReminder = true
			m.eventMessage.reminderOffsetSec = event.reminderOffsetSec
		}
	} else if (hasContent('poll')) {
		const givenPoll = contentValue<PollMessageOptions>('poll')
		// snapshotted into locals, never written back: a frozen poll
		// must still send, the caller's object stays as it was, and
		// no field is read a second time for a later check
		let poll: PollMessageOptions
		try {
			const givenValues = givenPoll.values
			const givenHashes = givenPoll.optionImageHashes
			poll = {
				name: givenPoll.name,
				selectableCount: givenPoll.selectableCount,
				values: Array.isArray(givenValues) ? [...givenValues] : givenValues,
				correctAnswer: givenPoll.correctAnswer,
				contentType: givenPoll.contentType,
				optionImageHashes: Array.isArray(givenHashes) ? [...givenHashes] : givenHashes,
				messageSecret: givenPoll.messageSecret,
				toAnnouncementGroup: givenPoll.toAnnouncementGroup,
				allowAddOption: givenPoll.allowAddOption,
				hideParticipantName: givenPoll.hideParticipantName
			}
		} catch {
			throw new Boom('Invalid message content', { statusCode: 400 })
		}

		const { correctAnswer } = poll
		const isQuiz = typeof correctAnswer === 'string'
		const selectableCount = poll.selectableCount || (isQuiz ? 1 : 0)
		const toAnnouncementGroup = poll.toAnnouncementGroup || false

		if (!Array.isArray(poll.values)) {
			throw new Boom('Invalid poll values', { statusCode: 400 })
		}

		if (selectableCount < 0 || selectableCount > poll.values.length) {
			throw new Boom(`poll.selectableCount in poll should be >= 0 and <= ${poll.values.length}`, {
				statusCode: 400
			})
		}

		if (isQuiz) {
			if (!poll.values.includes(correctAnswer)) {
				throw new Boom('poll.correctAnswer must be one of poll.values', { statusCode: 400 })
			}

			if (selectableCount !== 1) {
				throw new Boom('A quiz lets people pick one option, so poll.selectableCount must be 1', { statusCode: 400 })
			}

			if (poll.allowAddOption) {
				throw new Boom('A quiz cannot use poll.allowAddOption', { statusCode: 400 })
			}
		}

		m.messageContextInfo = {
			// encKey
			messageSecret: poll.messageSecret || randomBytes(32)
		}

		const { contentType, optionImageHashes } = poll
		if (
			(contentType === 'IMAGE' || optionImageHashes) &&
			(contentType !== 'IMAGE' ||
				optionImageHashes?.length !== poll.values.length ||
				poll.values.some((_, index) => optionImageHashes[index]?.length !== 32))
		) {
			throw new Boom('Provide one SHA-256 image digest per image poll option', { statusCode: 400 })
		}

		const pollCreationMessage: proto.Message.IPollCreationMessage = {
			name: poll.name,
			selectableOptionsCount: selectableCount,
			allowAddOption: poll.allowAddOption ? true : undefined,
			hideParticipantName: poll.hideParticipantName ? true : undefined,
			pollContentType: contentType && proto.Message.PollContentType[contentType],
			options: poll.values.map((optionName, index) => {
				const imageHash = optionImageHashes?.[index]
				if (!imageHash) return { optionName }

				// WhatsApp matches the option against the child's fileSha256 using this hash.
				const nameHash = sha256(Buffer.from(optionName)).toString('hex')
				const optionHash = sha256(Buffer.from(nameHash + Buffer.from(imageHash).toString('base64'))).toString('hex')
				return { optionName, optionHash }
			})
		}

		if (isQuiz) {
			// WAWebPollsGeneratePollCreationMessageProto: the answer repeats the option, with its hash in image quizzes
			pollCreationMessage.pollType = proto.Message.PollType.QUIZ
			pollCreationMessage.correctAnswer = {
				...pollCreationMessage.options!.find(({ optionName }) => optionName === correctAnswer)
			}
		}

		if (toAnnouncementGroup) {
			// poll v2 is for community announcement groups (single select and multiple)
			m.pollCreationMessageV2 = pollCreationMessage
		} else if (poll.allowAddOption || poll.hideParticipantName) {
			// WA Web uses v6 for polls with allowAddOption or hideParticipantName
			// (WAWebPollsGeneratePollCreationMessageProto, WAWebPollEditEncryptMsgData)
			m.pollCreationMessageV6 = pollCreationMessage
		} else {
			if (selectableCount === 1 || contentType === 'IMAGE') {
				// WA Web uses v3 for single-select and image polls.
				m.pollCreationMessageV3 = pollCreationMessage
			} else {
				// poll for multiple choice polls
				m.pollCreationMessage = pollCreationMessage
			}
		}
	} else if (hasContent('album')) {
		const album = contentValue<AlbumMessageOptions>('album')
		try {
			m.albumMessage = {
				expectedImageCount: album.expectedImageCount,
				expectedVideoCount: album.expectedVideoCount
			}
		} catch {
			throw new Boom('Invalid message content', { statusCode: 400 })
		}
	} else if (hasContent('sharePhoneNumber')) {
		m.protocolMessage = {
			type: proto.Message.ProtocolMessage.Type.SHARE_PHONE_NUMBER
		}
	} else if (hasContent('requestPhoneNumber')) {
		m.requestPhoneNumberMessage = {}
	} else if (hasContent('requestLocation')) {
		m.requestLocationMessage = {}
	} else if (hasContent('limitSharing')) {
		// WAWebGenerateProtocolLimitSharingMessageProto wraps LIMIT_SHARING in limitSharingMessage
		m.limitSharingMessage = {
			message: {
				protocolMessage: {
					type: proto.Message.ProtocolMessage.Type.LIMIT_SHARING,
					limitSharing: {
						sharingLimited: contentValue<boolean>('limitSharing') === true,
						trigger: proto.LimitSharing.TriggerType.CHAT_SETTING,
						limitSharingSettingTimestamp: Date.now(),
						initiatedByMe: true
					}
				}
			}
		}
	} else if (hasContent('chatTheme')) {
		m.protocolMessage = await prepareChatThemeMessage(contentValue<ChatThemeOptions | false>('chatTheme'), options)
	} else if (hasContent('stickerPack')) {
		m.stickerPackMessage = await prepareStickerPackMessage(contentValue<StickerPackOptions>('stickerPack'), options)
	} else if (hasContent('sticker') && contentValue<WAMediaUpload | undefined>('sound')) {
		const sound = contentValue<WAMediaUpload>('sound')
		if (!canCarryStickerSound(options.jid)) {
			throw new Boom('Stickers with sound cannot be sent to channels, statuses or bots', { statusCode: 400 })
		}

		const stickerContent = snapshotContent()
		delete stickerContent.sound
		const { audio, ...soundInfo } = await readStickerSound(sound, options.options)
		const [prepared, { audioMessage }] = await Promise.all([
			prepareWAMessageMedia(stickerContent as unknown as AnyMediaMessageContent, options),
			prepareWAMessageMedia({ audio, ...soundInfo }, options)
		])
		prepared.stickerMessage!.audioMessage = audioMessage
		m = prepared
	} else if (hasContent('addPollOption')) {
		// needs the poll secret and sender JIDs, which only the socket resolves
		throw new Boom('addPollOption can only be sent through sendMessage', { statusCode: 400 })
	} else if (hasContent('pollVote') || hasContent('eventResponse') || hasContent('eventEdit')) {
		throw new Boom('pollVote, eventResponse and eventEdit can only be sent through sendMessage', { statusCode: 400 })
	} else {
		// the winning media field is captured before the copy, as
		// prepareWAMessageMedia picks the last media field present;
		// with none, it refuses the content without reading it
		let mediaKey: (typeof MEDIA_KEYS)[number] | undefined
		for (const key of MEDIA_KEYS) {
			if (hasFieldPresent(key)) {
				mediaKey = key
			}
		}

		if (mediaKey) {
			readField(mediaKey)
			m = await prepareWAMessageMedia(snapshotContent() as unknown as AnyMediaMessageContent, options)
		} else {
			m = await prepareWAMessageMedia(message as AnyMediaMessageContent, options)
		}
	}

	if (hasOptional('viewOnce') && !!contentValue<boolean | undefined>('viewOnce')) {
		m = { viewOnceMessage: { message: m } }
	}

	if (
		(hasOptional('mentions') && contentValue<string[] | undefined>('mentions')?.length) ||
		(hasOptional('mentionAll') && contentValue<boolean | undefined>('mentionAll'))
	) {
		const mentions = contentValue<string[] | undefined>('mentions')
		const mentionAll = contentValue<boolean | undefined>('mentionAll')
		const target = m.documentWithCaptionMessage?.message ?? m
		const messageType = getContentType(target) as Extract<keyof proto.IMessage, MessageWithContextInfo> | undefined
		const key = messageType ? target[messageType] : undefined
		if (key && 'contextInfo' in key) {
			key.contextInfo = key.contextInfo || {}
			if (mentions?.length) {
				key.contextInfo.mentionedJid = mentions
			}

			if (mentionAll) {
				key.contextInfo.nonJidMentions = 1
			}
		} else if (key) {
			key.contextInfo = {
				mentionedJid: mentions,
				nonJidMentions: mentionAll ? 1 : 0
			}
		}
	}

	if (hasOptional('edit')) {
		m = {
			protocolMessage: {
				key: contentValue<WAMessageKey | undefined>('edit'),
				editedMessage: m,
				timestampMs: Date.now(),
				type: WAProto.Message.ProtocolMessage.Type.MESSAGE_EDIT
			}
		}
	}

	if (hasOptional('contextInfo') && !!contentValue<proto.IContextInfo | undefined>('contextInfo')) {
		const contextInfo = contentValue<proto.IContextInfo>('contextInfo')
		const target = m.documentWithCaptionMessage?.message ?? m
		const messageType = getContentType(target) as Extract<keyof proto.IMessage, MessageWithContextInfo> | undefined
		const key = messageType ? target[messageType] : undefined
		if (key && 'contextInfo' in key && !!key.contextInfo) {
			key.contextInfo = { ...key.contextInfo, ...contextInfo }
		} else if (key) {
			key.contextInfo = contextInfo
		}
	}

	if (m.stickerMessage?.audioMessage && !canCarryStickerSound(options.jid)) {
		// only a forward gets here; WA Web forwards the sticker without its sound
		delete m.stickerMessage.audioMessage
	}

	m = wrapSoundSticker(m)

	if (hasOptional('albumParentKey') && !!contentValue<WAMessageKey | undefined>('albumParentKey')) {
		m.messageContextInfo = {
			...m.messageContextInfo,
			messageAssociation: {
				associationType: WAProto.MessageAssociation.AssociationType.MEDIA_ALBUM,
				parentMessageKey: contentValue<WAMessageKey>('albumParentKey')
			}
		}
	}

	if (shouldIncludeReportingToken(m)) {
		m.messageContextInfo = m.messageContextInfo || {}
		if (!m.messageContextInfo.messageSecret) {
			m.messageContextInfo.messageSecret = randomBytes(32)
		}
	}

	return WAProto.Message.create(m)
}

/**
 * Builds a full message from content that is already in WhatsApp's format: adds the key, the time and the quote.
 *
 * @param jid - the chat
 * @param message - the content. Quotes and timers are written into this object
 * @param givenOptions - your JID, the quote and other settings
 * @returns the message, ready for `relayMessage()`
 */
export const generateWAMessageFromContent = (
	jid: string,
	message: WAMessageContent,
	givenOptions: MessageGenerationOptionsFromContent
) => {
	const options = snapshotMessageOptions(givenOptions)
	// set timestamp to now if not specified, on the snapshot: the
	// caller's options are never mutated
	if (!options.timestamp) {
		options.timestamp = new Date()
	}

	const innerMessage = normalizeMessageContent(message)!
	const timestamp = unixTimestampSeconds(options.timestamp)
	const { quoted, userJid } = options
	let quotedKey: NonNullable<typeof quoted>['key'] | undefined
	let quotedParticipant: string | undefined
	let quotedMessage: NonNullable<typeof quoted>['message'] | undefined
	try {
		quotedKey = quoted?.key
		quotedParticipant = quoted?.participant ?? undefined
		quotedMessage = quoted?.message
	} catch {
		throw new Boom('Invalid message content', { statusCode: 400 })
	}

	if (quoted && !quotedKey) {
		throw new Boom('quoted needs the `key` and `message` of the message to reply to', { statusCode: 400 })
	}

	const isNewsletter = isJidNewsletter(jid)
	let quotedChat: string | undefined
	let quotedId: string | undefined
	let quotedRemoteJidAlt: string | undefined
	let quotedFromMe: boolean | undefined
	let quotedKeyParticipant: string | undefined
	try {
		quotedChat = quotedKey?.remoteJid ?? undefined
		quotedId = quotedKey?.id ?? undefined
		quotedRemoteJidAlt = quotedKey?.remoteJidAlt ?? undefined
		quotedFromMe = quotedKey?.fromMe ?? undefined
		quotedKeyParticipant = quotedKey?.participant ?? undefined
	} catch {
		throw new Boom('Invalid message content', { statusCode: 400 })
	}

	// WA Web only lets a channel post quote the same channel, so a quote from another chat is left out
	const canQuote = !isNewsletter || !quotedChat || jidNormalizedUser(quotedChat) === jidNormalizedUser(jid)
	// only a number or a numeric string is a timer: coercing anything
	// else would run its valueOf, and an invalid timer already
	// counts as no timer below
	const rawEphemeral =
		typeof options?.ephemeralExpiration === 'number' || typeof options?.ephemeralExpiration === 'string'
			? Number(options.ephemeralExpiration)
			: 0
	const ephemeralExpiration = Number.isFinite(rawEphemeral) && rawEphemeral > 0 ? rawEphemeral : 0

	// plain text has nowhere to carry contextInfo (quote or disappearing timer), so send it as extended text
	if (
		((quoted && canQuote) || (ephemeralExpiration > 0 && !isNewsletter)) &&
		typeof innerMessage.conversation === 'string'
	) {
		innerMessage.extendedTextMessage = { text: innerMessage.conversation }
		delete innerMessage.conversation
	}

	const key = getContentType(innerMessage)! as Exclude<keyof proto.IMessage, 'conversation'>

	if (quoted && canQuote) {
		const normalizedQuoted = normalizeMessageContent(quotedMessage)
		const msgType = getContentType(normalizedQuoted)
		if (normalizedQuoted && msgType) {
			// WAWebMsgModelUtils.getQuotedParticipantForContextInfo sets participant to the channel JID for channel posts,
			// and WAWebNewsletterSendMsgActionUtils.validateMsgDataForMsgSend rejects any other participant.
			const participant = isNewsletter
				? jid
				: isJidNewsletter(quotedChat ?? undefined)
					? quotedChat
					: quotedFromMe
						? userJid // TODO: Add support for LIDs
						: quotedParticipant || quotedKeyParticipant || quotedChat

			// strip any redundant properties
			let quotedMsg = proto.Message.create({ [msgType]: normalizedQuoted[msgType] })

			// copy the quoted payload so stripping its context leaves the caller's message as it was
			const quotedContent = quotedMsg[msgType]
			if (typeof quotedContent === 'object' && quotedContent && 'contextInfo' in quotedContent) {
				const copy = { ...quotedContent }
				delete copy.contextInfo
				quotedMsg = proto.Message.create({ [msgType]: copy })
			}

			// WA Web quotes a sound sticker without its sound (WAWebStickersGenerateStickerMessageProto)
			if (quotedMsg.stickerMessage?.audioMessage) {
				quotedMsg.stickerMessage = { ...quotedMsg.stickerMessage, audioMessage: undefined }
			}

			const targetPayload = key ? innerMessage[key] : undefined
			if (targetPayload && typeof targetPayload === 'object') {
				const contextInfo: proto.IContextInfo = ('contextInfo' in targetPayload && targetPayload.contextInfo) || {}
				contextInfo.participant = jidNormalizedUser(participant)
				contextInfo.stanzaId = quotedId
				contextInfo.quotedMessage = quotedMsg

				// WAWebMsgModel.msgContextInfo only sets remoteJid when the quote comes from another chat
				// (a group or status quoted in a private reply). A device suffix or the LID/PN alias of
				// the same 1:1 chat is not another chat, and mobile clients drop the quote when it is set.
				const isSameChat = [quotedChat, quotedRemoteJidAlt].some(
					chat => !!chat && jidNormalizedUser(chat) === jidNormalizedUser(jid)
				)
				if (quotedChat && !isSameChat) {
					contextInfo.remoteJid = quotedChat
				}

				/* @ts-ignore */
				targetPayload.contextInfo = contextInfo
			}
		} else {
			safeUploadLoggerFrom(options)?.warn(
				{ quotedId },
				'sending without the quote: `quoted` has no content in `message`; pass the whole WAMessage'
			)
		}
	}

	if (
		// if we want to send a disappearing message
		ephemeralExpiration > 0 &&
		// and it's not a protocol message -- delete, toggle disappear message
		key !== 'protocolMessage' &&
		// already not converted to disappearing message
		key !== 'ephemeralMessage' &&
		// newsletters don't support ephemeral messages
		!isJidNewsletter(jid)
	) {
		const targetPayload = key ? innerMessage[key] : undefined
		if (targetPayload && typeof targetPayload === 'object') {
			/* @ts-ignore */
			targetPayload.contextInfo = {
				...((targetPayload as { contextInfo?: proto.IContextInfo | null }).contextInfo || {}),
				expiration: ephemeralExpiration
				//ephemeralSettingTimestamp: options.ephemeralOptions.eph_setting_ts?.toString()
			}
		}
	}

	// an already wrapped post (e.g. a stored one being regenerated) is still a post, not an addon
	const isGroupStatusPost = !!options.groupStatus && (hasGroupStatusWrapper(message) || !isGroupStatusAddon(message))
	if (options.groupStatus) {
		if (!isJidGroup(jid)) {
			throw new Boom('Group statuses can only be sent to a group', { statusCode: 400 })
		}

		message = wrapGroupStatusMessage(message)
	}

	message = WAProto.Message.create(message)

	const messageJSON = {
		key: {
			remoteJid: jid,
			fromMe: true,
			id: options?.messageId || generateMessageIDV2()
		},
		message: message,
		messageTimestamp: timestamp,
		messageStubParameters: [],
		participant: isJidGroup(jid) || isJidStatusBroadcast(jid) ? userJid : undefined, // TODO: Add support for LIDs
		status: WAMessageStatus.PENDING
	}
	const fullMessage = WAProto.WebMessageInfo.fromObject(messageJSON) as WAMessage
	if (isGroupStatusPost) {
		fullMessage.isGroupStatus = true
	}

	return fullMessage
}

/**
 * Builds a full message without sending it. Uploads media on the way.
 *
 * @param jid - the chat
 * @param content - the content, as you would pass it to `sendMessage()`
 * @param options - your JID, how to upload media, the quote and other settings
 * @returns the message, ready for `relayMessage()`
 */
export const generateWAMessage = async (jid: string, content: AnyMessageContent, options: MessageGenerationOptions) => {
	// the caller's options are never mutated and their logger is never
	// read twice: values are snapshotted once (prototype-carried ones
	// included), so a throwing or mutating getter cannot split the
	// message id between the log binding and the message key, and the
	// same snapshot feeds both halves
	const generationOptions = snapshotMessageOptions(options)
	generationOptions.logger = generationOptions.logger?.child({ msgId: generationOptions.messageId })
	// Pass jid in the options to generateWAMessageContent
	return generateWAMessageFromContent(
		jid,
		await generateWAMessageContent(content, { ...generationOptions, jid }),
		generationOptions
	)
}

/**
 * Tells what kind of message it is.
 *
 * @param content - the content
 * @returns the name of the field that is set, for example `'imageMessage'`
 */
export const getContentType = (content: proto.IMessage | undefined) => {
	if (content) {
		const keys = Object.keys(content) as (keyof proto.IMessage)[]
		const key = keys.find(
			k =>
				(k === 'conversation' || k.includes('Message')) &&
				k !== 'senderKeyDistributionMessage' &&
				k !== 'fastRatchetKeySenderKeyDistributionMessage' &&
				content[k] !== null &&
				content[k] !== undefined
		)
		return key
	}
}

/**
 * Takes a message out of its wrappers, such as those of disappearing and view-once messages.
 *
 * @param content - the content
 * @returns the content inside
 */
export const normalizeMessageContent = (content: WAMessageContent | null | undefined): WAMessageContent | undefined => {
	if (!content) {
		return undefined
	}

	// set max iterations to prevent an infinite loop
	for (let i = 0; i < 5; i++) {
		const inner = getFutureProofMessage(content)
		if (!inner) {
			break
		}

		content = inner.message
	}

	return content ?? undefined
}

/**
 * Finds the actual content of a message. Takes it out of its wrappers, and turns buttons and templates with media
 * into that media, and ones without into text.
 *
 * @param content - the content
 * @returns the content inside
 */
export const extractMessageContent = (content: WAMessageContent | undefined | null): WAMessageContent | undefined => {
	const extractFromTemplateMessage = (
		msg: proto.Message.TemplateMessage.IHydratedFourRowTemplate | proto.Message.IButtonsMessage
	) => {
		if (msg.imageMessage) {
			return { imageMessage: msg.imageMessage }
		} else if (msg.documentMessage) {
			return { documentMessage: msg.documentMessage }
		} else if (msg.videoMessage) {
			return { videoMessage: msg.videoMessage }
		} else if (msg.locationMessage) {
			return { locationMessage: msg.locationMessage }
		} else {
			return {
				conversation:
					'contentText' in msg ? msg.contentText : 'hydratedContentText' in msg ? msg.hydratedContentText : ''
			}
		}
	}

	content = normalizeMessageContent(content)

	if (content?.buttonsMessage) {
		return extractFromTemplateMessage(content.buttonsMessage)
	}

	if (content?.templateMessage?.hydratedFourRowTemplate) {
		return extractFromTemplateMessage(content?.templateMessage?.hydratedFourRowTemplate)
	}

	if (content?.templateMessage?.hydratedTemplate) {
		return extractFromTemplateMessage(content?.templateMessage?.hydratedTemplate)
	}

	if (content?.templateMessage?.fourRowTemplate) {
		return extractFromTemplateMessage(content?.templateMessage?.fourRowTemplate)
	}

	// reply buttons and native flow carry their media in the interactive header
	const header = content?.interactiveMessage?.header
	if (header?.imageMessage) {
		return { imageMessage: header.imageMessage }
	} else if (header?.videoMessage) {
		return { videoMessage: header.videoMessage }
	} else if (header?.documentMessage) {
		return { documentMessage: header.documentMessage }
	}

	return content
}

/**
 * Guesses which app sent a message from how its ID looks.
 *
 * @param id - the message's ID
 * @returns the app
 */
export const getDevice = (id: string) =>
	/^3A.{18}$/.test(id)
		? 'ios'
		: /^3E.{20}$/.test(id)
			? 'web'
			: /^(.{21}|.{32})$/.test(id)
				? 'android'
				: /^(3F|.{18}$)/.test(id)
					? 'desktop'
					: 'unknown'

/**
 * Adds a receipt to a message, or updates the one of the same person. Changes the message itself.
 *
 * @param msg - the message
 * @param receipt - the receipt
 */
export const updateMessageWithReceipt = (msg: Pick<WAMessage, 'userReceipt'>, receipt: MessageUserReceipt) => {
	msg.userReceipt = msg.userReceipt || []
	const recp = msg.userReceipt.find(m => m.userJid === receipt.userJid)
	if (recp) {
		Object.assign(recp, receipt)
	} else {
		msg.userReceipt.push(receipt)
	}
}

/**
 * Adds a reaction to a message in place of the same person's earlier one. Changes the message itself.
 *
 * @param msg - the message
 * @param reaction - the reaction; an empty `text` removes it
 */
export const updateMessageWithReaction = (msg: Pick<WAMessage, 'reactions'>, reaction: proto.IReaction) => {
	const authorID = getKeyAuthor(reaction.key)

	const reactions = (msg.reactions || []).filter(r => getKeyAuthor(r.key) !== authorID)
	reaction.text = reaction.text || ''
	reactions.push(reaction)
	msg.reactions = reactions
}

const getOptionalTimestampMs = (ts: number | Long | null | undefined): number | undefined =>
	ts === null || ts === undefined ? undefined : toNumber(ts)

const getEventResponseTimestampMs = (entry: EventResponseEntry | undefined) =>
	getOptionalTimestampMs(
		entry?.senderTimestampMs ??
			entry?.response?.timestampMs ??
			entry?.eventResponseMessage?.timestampMs ??
			entry?.timestampMs
	)

/**
 * Finds the poll in a message, in any of WhatsApp's poll versions.
 *
 * @param message - the content
 * @returns the poll, or `undefined` if there is none
 */
export const getPollCreationMessage = (
	message: proto.IMessage | null | undefined
): proto.Message.IPollCreationMessage | undefined => {
	const content = normalizeMessageContent(message)
	const inner = content?.pollCreationMessageV4?.message
		? normalizeMessageContent(content.pollCreationMessageV4.message)
		: content
	return (
		inner?.pollCreationMessageV6 ||
		inner?.pollCreationMessageV5 ||
		inner?.pollCreationMessageV3 ||
		inner?.pollCreationMessageV2 ||
		inner?.pollCreationMessage ||
		undefined
	)
}

/**
 * Adds an option to a stored poll, unless it is already there. Changes the message itself.
 *
 * @param msg - the poll message
 * @param update - the new option
 */
export const updateMessageWithPollAddOption = (msg: Pick<WAMessage, 'message'>, update: PollAddOptionMessage) => {
	const option = update.addOption
	if (!option?.optionName) {
		return
	}

	const poll = getPollCreationMessage(msg.message)
	if (!poll) {
		return
	}

	poll.options ||= []
	if (poll.options.some(existing => existing.optionName === option.optionName)) {
		return
	}

	poll.options.push({
		optionName: option.optionName,
		...(option.optionHash !== undefined ? { optionHash: option.optionHash } : {}),
		...(option.optionDatetime !== undefined ? { optionDatetime: option.optionDatetime } : {})
	})
}

/**
 * Adds a vote to a poll in place of the same person's earlier one. Changes the message itself.
 *
 * @param msg - the poll message
 * @param update - the vote
 */
export const updateMessageWithPollUpdate = (msg: Pick<WAMessage, 'pollUpdates'>, update: proto.IPollUpdate) => {
	const authorID = getKeyAuthor(update.pollUpdateMessageKey)
	const existing = (msg.pollUpdates || []).find(r => getKeyAuthor(r.pollUpdateMessageKey) === authorID)
	const existingTs = getOptionalTimestampMs(existing?.senderTimestampMs)
	const incomingTs = getOptionalTimestampMs(update.senderTimestampMs)
	// WAWebDBPollsUpsertVotes: ignore an older vote arriving after a newer one from the same voter
	if (existingTs !== undefined && incomingTs !== undefined && existingTs > incomingTs) {
		return
	}

	const reactions = (msg.pollUpdates || []).filter(r => getKeyAuthor(r.pollUpdateMessageKey) !== authorID)
	if (update.vote?.selectedOptions?.length) {
		reactions.push(update)
	}

	msg.pollUpdates = reactions
}

/**
 * Adds an answer to an event in place of the same person's earlier one. Changes the message itself.
 *
 * @param msg - the event message
 * @param update - the answer
 */
export const updateMessageWithEventResponse = (
	msg: Pick<WAMessage, 'eventResponses'>,
	update: proto.IEventResponse
) => {
	const authorID = getKeyAuthor(update.eventResponseMessageKey)
	const existing = (msg.eventResponses || []).find(r => getKeyAuthor(r.eventResponseMessageKey) === authorID)
	const existingTs = getEventResponseTimestampMs(existing)
	const incomingTs = getEventResponseTimestampMs(update)
	// WAWebPrepareEventResponsesToUpsert: ignore an older RSVP arriving after a newer one
	if (existingTs !== undefined && incomingTs !== undefined && existingTs > incomingTs) {
		return
	}

	const responses = (msg.eventResponses || []).filter(r => getKeyAuthor(r.eventResponseMessageKey) !== authorID)
	responses.push(update)

	msg.eventResponses = responses
}

type VoteAggregation = {
	name: string
	voters: string[]
}

/**
 * Aggregates all poll updates in a poll.
 * @param msg the poll creation message
 * @param meId your jid
 * @param addedOptionNames names of options added after creation, if not already merged onto `msg.message`
 * @returns A list of options & their voters
 */
export function getAggregateVotesInPollMessage(
	{ message, pollUpdates }: Pick<WAMessage, 'pollUpdates' | 'message'>,
	meId?: string,
	addedOptionNames: string[] = []
) {
	const opts = [
		...(getPollCreationMessage(message)?.options || []),
		...addedOptionNames.filter(Boolean).map(optionName => ({ optionName }))
	]
	const voteHashMap = opts.reduce(
		(acc, opt) => {
			const hash = sha256(Buffer.from(opt.optionName || '')).toString('base64')
			acc[hash] = {
				name: opt.optionName || '',
				voters: []
			}
			return acc
		},
		{} as { [_: string]: VoteAggregation }
	)

	for (const update of pollUpdates || []) {
		const { vote } = update
		if (!vote) {
			continue
		}

		for (const option of vote.selectedOptions || []) {
			const hash = Buffer.from(option).toString('base64')
			let data = voteHashMap[hash]
			if (!data) {
				voteHashMap[hash] = {
					name: 'Unknown',
					voters: []
				}
				data = voteHashMap[hash]
			}

			voteHashMap[hash]!.voters.push(getKeyAuthor(update.pollUpdateMessageKey, meId))
		}
	}

	return Object.values(voteHashMap)
}

type ResponseAggregation = {
	response: string
	responders: string[]
}

/**
 * An entry of `eventResponses`. Live responses from `messages.update` carry the
 * decrypted EventResponseMessage under `response`; responses from history sync
 * follow the proto and carry it under `eventResponseMessage`.
 */
type EventResponseEntry = proto.IEventResponse & {
	senderTimestampMs?: number | Long | null
	response?: proto.Message.IEventResponseMessage | null
}

const EVENT_RESPONSE_NAMES: { [T in proto.Message.EventResponseMessage.EventResponseType]?: string } = {
	[proto.Message.EventResponseMessage.EventResponseType.GOING]: 'GOING',
	[proto.Message.EventResponseMessage.EventResponseType.NOT_GOING]: 'NOT_GOING',
	[proto.Message.EventResponseMessage.EventResponseType.MAYBE]: 'MAYBE'
}

/**
 * Aggregates all event responses in an event message.
 * @param msg the event creation message
 * @param meId your jid
 * @returns A list of response types & their responders
 */
export function getAggregateResponsesInEventMessage(
	{ eventResponses }: Pick<WAMessage, 'eventResponses'>,
	meId?: string
) {
	const responseMap: { [_: string]: ResponseAggregation } = {}
	for (const type of Object.values(EVENT_RESPONSE_NAMES)) {
		responseMap[type] = {
			response: type,
			responders: []
		}
	}

	for (const update of (eventResponses || []) as EventResponseEntry[]) {
		const responseType = (update.response ?? update.eventResponseMessage)?.response
		const name = responseType === null || responseType === undefined ? undefined : EVENT_RESPONSE_NAMES[responseType]
		if (name) {
			responseMap[name]!.responders.push(getKeyAuthor(update.eventResponseMessageKey, meId))
		}
	}

	return Object.values(responseMap)
}

/**
 * Groups the keys of other people's messages by chat and sender, for sending receipts.
 *
 * @param keys - the messages
 * @returns one entry per chat and sender, with the message IDs
 */
export const aggregateMessageKeysNotFromMe = (keys: WAMessageKey[]) => {
	const keyMap: { [id: string]: { jid: string; participant: string | undefined; messageIds: string[] } } = {}
	for (const { remoteJid, id, participant, fromMe } of keys) {
		if (!fromMe) {
			const uqKey = `${remoteJid}:${participant || ''}`
			if (!keyMap[uqKey]) {
				keyMap[uqKey] = {
					jid: remoteJid!,
					participant: participant!,
					messageIds: []
				}
			}

			keyMap[uqKey].messageIds.push(id!)
		}
	}

	return Object.values(keyMap)
}

/** What {@link downloadMediaMessage} needs to recover media that has expired on WhatsApp's servers. */
export type DownloadMediaMessageContext = {
	/** Asks the phone to upload the file again. Pass `sock.updateMediaMessage`. */
	reuploadRequest: (msg: WAMessage) => Promise<WAMessage>
	/** Gets a message when the file has to be uploaded again. */
	logger: ILogger
}

const REUPLOAD_REQUIRED_STATUS = [410, 404]

/**
 * Downloads and decrypts the file of a message.
 *
 * @param message - the message
 * @param type - `'buffer'` for all of it at once, `'stream'` for large files
 * @param options - which part to download, and how
 * @param ctx - lets Baileys ask the phone for a file that is gone from the server
 * @returns the file
 * @throws `Boom` 400 if the message has no content, or 500 if its content has no file
 * @see https://baileys.wiki/messaging/media-messages
 */
export const downloadMediaMessage = async <Type extends 'buffer' | 'stream'>(
	message: WAMessage,
	type: Type,
	options: MediaDownloadOptions,
	ctx?: DownloadMediaMessageContext
) => {
	let messageKey: WAMessage['key']
	let reuploadRequest: DownloadMediaMessageContext['reuploadRequest'] | undefined
	try {
		messageKey = message.key
		reuploadRequest = ctx?.reuploadRequest
	} catch {
		throw new Boom('Invalid message content', { statusCode: 400 })
	}

	let remoteJid: string | undefined
	try {
		remoteJid = messageKey?.remoteJid ?? undefined
	} catch {
		throw new Boom('Invalid message content', { statusCode: 400 })
	}

	const isChannel = !!isJidNewsletter(remoteJid)
	// the options are snapshotted once, before the first attempt: a
	// re-upload retry re-reads the message, which the phone has
	// refreshed, but must not re-read the caller's options, where a
	// mutating getter could swap the range, host or agent between
	// attempts. The nested request options are snapshotted too
	let downloadOptions: MediaDownloadOptions
	try {
		const nested = options?.options
		if (nested !== undefined && nested !== null && typeof nested !== 'object' && typeof nested !== 'function') {
			throw new Error('invalid')
		}

		downloadOptions = {
			startByte: options?.startByte,
			endByte: options?.endByte,
			options: nested
				? ({
						headers: nested.headers,
						signal: nested.signal,
						agent: (nested as { agent?: unknown }).agent,
						dispatcher: nested.dispatcher
					} as MediaDownloadOptions['options'])
				: nested,
			agent: options?.agent,
			host: options?.host,
			// channel media has no key (WAWebMediaCryptoEligibilityUtils); anywhere else a missing key is an error
			allowUnencrypted: isChannel
		}
	} catch {
		throw new Boom('Invalid download options', { statusCode: 400 })
	}

	const result = await downloadMsg(downloadOptions).catch(async error => {
		// the media fetch throws a Boom, which carries the HTTP status on output.statusCode
		let status: unknown
		try {
			status = error?.output?.statusCode ?? error?.status
		} catch {
			status = undefined
		}

		// a re-upload request is encrypted with the media key, which channel media doesn't have
		if (ctx && !isChannel && typeof status === 'number' && REUPLOAD_REQUIRED_STATUS.includes(status)) {
			safeUploadLoggerFrom(ctx)?.info({ key: messageKey }, 'sending reupload media request...')
			// request reupload
			message = await reuploadRequest!(message)
			const result = await downloadMsg(downloadOptions)
			return result
		}

		throw error
	})

	return result as Type extends 'buffer' ? Buffer : Transform

	async function downloadMsg(downloadOptions: MediaDownloadOptions) {
		// the message is re-read on a retry, so its content is read
		// in a guard each time: a throwing getter is an invalid
		// content, not the getter's own error raw
		let download: DownloadableMessage
		let mediaType: MediaType
		try {
			const mContent = extractMessageContent(message.message)
			if (!mContent) {
				throw new Boom('No message present', { statusCode: 400 })
			}

			const contentType = getContentType(mContent)
			mediaType = contentType?.replace('Message', '') as MediaType
			const media = mContent[contentType!]

			const stickerPack = contentType === 'stickerPackMessage' ? mContent.stickerPackMessage : undefined
			if (stickerPack) {
				// the pack's ZIP has only a directPath; its thumbnail shares the media key but has its own HKDF info
				download = stickerPack
				mediaType = 'sticker-pack'
			} else if (
				!media ||
				typeof media !== 'object' ||
				(!('url' in media) && !('directPath' in media) && !('thumbnailDirectPath' in media))
			) {
				throw new Boom('message is not a media message', { statusCode: 400 })
			} else if ('thumbnailDirectPath' in media && !('url' in media) && !('directPath' in media && media.directPath)) {
				download = {
					directPath: media.thumbnailDirectPath,
					mediaKey: media.mediaKey,
					fileSha256: 'thumbnailSha256' in media ? media.thumbnailSha256 : undefined
				}
				mediaType = 'thumbnail-link'
			} else {
				download = media
			}
		} catch (error) {
			throw isBoomRequestError(error) ? error : new Boom('Invalid message content', { statusCode: 400 })
		}

		const stream = await downloadContentFromMessage(download, mediaType, downloadOptions)
		if (type === 'buffer') {
			const bufferArray: Buffer[] = []
			for await (const chunk of stream) {
				bufferArray.push(chunk)
			}

			return Buffer.concat(bufferArray)
		}

		return stream
	}
}

/**
 * Finds the image, video, audio, sticker or file in a message.
 *
 * @param content - the content
 * @returns the media
 * @throws `Boom` 400 if there is none
 */
export const assertMediaContent = (content: proto.IMessage | null | undefined) => {
	content = extractMessageContent(content)
	const mediaContent =
		content?.documentMessage ||
		content?.imageMessage ||
		content?.videoMessage ||
		content?.ptvMessage ||
		content?.audioMessage ||
		content?.stickerMessage
	if (!mediaContent) {
		throw new Boom('given message is not a media message', { statusCode: 400 })
	}

	return mediaContent
}
