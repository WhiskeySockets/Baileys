import { Boom } from '@hapi/boom'
import { randomBytes } from 'crypto'
import { promises as fs } from 'fs'
import type Long from 'long'
import { proto } from 'protococktail'
import { type Transform } from 'stream'
import {
	CALL_AUDIO_PREFIX,
	CALL_VIDEO_PREFIX,
	MEDIA_KEYS,
	MEDIA_PATH_MAP,
	type MediaType,
	URL_REGEX,
	WA_DEFAULT_EPHEMERAL
} from '../Defaults'
import type {
	AnyMediaMessageContent,
	AnyMessageContent,
	CaptionEditOptions,
	ContentProblem,
	DownloadableMessage,
	ForwardBlockReason,
	ForwardInfo,
	MessageContentGenerationOptions,
	MessageGenerationOptions,
	MessageGenerationOptionsFromContent,
	MessageUserReceipt,
	MiscMessageGenerationOptions,
	PollAddOptionMessage,
	RawMessage,
	StickerReaction,
	StickerReactionContent,
	WAMediaUpload,
	WAMediaUploadFunction,
	WAMessage,
	WAMessageContent,
	WAMessageKey,
	WATextMessage
} from '../Types'
import { WAMessageStatus, WAProto } from '../Types'
import {
	isHostedLidUser,
	isHostedPnUser,
	isJidBot,
	isJidBroadcast,
	isJidGroup,
	isJidMetaAI,
	isJidNewsletter,
	isJidStatusBroadcast,
	isLidUser,
	jidNormalizedUser
} from '../WABinary'
import { prepareChatThemeMessage } from './chat-theme'
import { validateEvent, validatePoll } from './content-checks'
import { sha256 } from './crypto'
import { describeError } from './describe-error'
import { largeThumbnailFields, makeThumbnail, startDocumentPreview } from './document-preview'
import { getFutureProofMessage, isViewOnceContent, wrapContent } from './future-proof-message'
import { generateMessageIDV2, getKeyAuthor, toNumber, unixTimestampSeconds } from './generics'
import { hasGroupStatusWrapper, isGroupStatusAddon, wrapGroupStatusMessage } from './group-status'
import { httpFetch } from './http-request'
import {
	buildInteractiveContent,
	buildListMessage,
	buildNativeFlowResponse,
	buildTemplateMessage,
	type InteractiveMediaPreparer,
	replyButtonsToInteractive
} from './interactive-messages'
import type { ILogger } from './logger'
import { hasContent } from './message-fields'
import {
	downloadContentFromMessage,
	encryptedStream,
	extractImageThumb,
	generateThumbnail,
	getAudioDuration,
	getAudioMimetype,
	getAudioWaveform,
	getRawMediaUploadData,
	getVideoMetadata,
	isAnimatedWebp,
	isAnimatedWebpFile,
	type MediaDownloadOptions
} from './messages-media'
import { registerNewsletterMediaHandle } from './newsletter-media'
import { parseRawMessage } from './raw-message'
import { needsMessageSecret } from './reporting-utils'
import { getUnschedulableReason } from './scheduled-messages'
import { getSentUploads, type SentUpload } from './sent-uploads'
import { getStatusAudienceMetadata } from './status-audience'
import { prepareStickerPackMessage } from './sticker-pack'
import { canCarryStickerSound, readStickerSound, wrapSoundSticker } from './sticker-sound'
import { prepareVoiceNote } from './voice-note'

type ExtractByKey<T, K extends PropertyKey> = T extends Record<K, any> ? T : never
type RequireKey<T, K extends keyof T> = T & {
	[P in K]-?: Exclude<T[P], null | undefined>
}

type WithKey<T, K extends PropertyKey> = T extends unknown ? (K extends keyof T ? RequireKey<T, K> : never) : never

type MediaUploadData = {
	media: WAMediaUpload
	caption?: string
	ptt?: boolean
	ptv?: boolean
	seconds?: number
	gifPlayback?: boolean
	gifAttribution?: proto.Message.VideoMessage.Attribution
	accessibilityLabel?: string
	annotations?: proto.IInteractiveAnnotation[]
	qrUrl?: string
	fileName?: string
	title?: string
	contactVcard?: boolean
	jpegThumbnail?: string | Uint8Array
	thumbnailDirectPath?: string
	thumbnailSha256?: Uint8Array
	thumbnailEncSha256?: Uint8Array
	thumbnailWidth?: number
	thumbnailHeight?: number
	pageCount?: number
	mimetype?: string
	width?: number
	height?: number
	waveform?: Uint8Array
	backgroundArgb?: number
	isAnimated?: boolean
	emojis?: string
	isAiSticker?: boolean
	isLottie?: boolean
	premium?: number
	stickerSentTs?: number
	viewOnce?: boolean
}

/** What was read from a file; a field stays empty if it was not needed or could not be read */
type MediaDetails = {
	mimetype?: string
	thumbnail?: string
	imageSize?: { width: number; height: number }
	seconds?: number
	video?: Awaited<ReturnType<typeof getVideoMetadata>>
	waveform?: Uint8Array
	isAnimated?: boolean
}

/** Each message gets bytes of its own, so an app that changes them in one doesn't change a remembered upload */
const copyBytes = <T extends object>(fields: T) =>
	Object.fromEntries(
		Object.entries(fields).map(([name, value]) => [
			name,
			ArrayBuffer.isView(value) ? Buffer.from(value as Uint8Array) : value
		])
	) as T

/** A larger Buffer is encrypted in slices, so that it blocks nothing else; hashing it at once would */
const MAX_HASHED_AT_ONCE = 1024 * 1024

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
	'backgroundArgb',
	'qrUrl',
	'gifAttribution',
	'accessibilityLabel',
	'emojis',
	'isAiSticker',
	'isLottie',
	'premium',
	'contactVcard',
	'stickerSentTs'
]

/** Tells the pictures of a document apart in the media cache, as the same document can be sent with another one */
const previewIdOf = (preview: Exclude<WAMediaUpload, { stream: unknown }>) =>
	Buffer.isBuffer(preview)
		? 'bytes-' + sha256(preview).toString('base64')
		: 'url-' + sha256(Buffer.from(preview.url.toString())).toString('base64')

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
			logger?.warn({ trace: error.stack }, 'url generation failed')
		}
	}
}

/** ARGB value of a hex string (`#RRGGBB` or `#AARRGGBB`) or a number, as an unsigned 32 bit integer */
const assertColor = (color: string | number) => {
	if (typeof color === 'number') {
		return color >>> 0
	}

	let hex = color.trim().replace('#', '')
	if (hex.length <= 6) {
		hex = 'FF' + hex.padStart(6, '0')
	}

	return parseInt(hex, 16)
}

const hasBackgroundColor = ({ backgroundColor }: { backgroundColor?: string | number }) =>
	typeof backgroundColor === 'number' || !!backgroundColor

/** WA Web ignores a waveform of any other size (WAWebAudioMessageProtoUtils.validateWaveform) */
const isValidWaveform = (waveform: MediaUploadData['waveform']) => {
	const length = typeof waveform === 'string' ? Buffer.byteLength(waveform, 'base64') : (waveform?.length ?? 0)
	return length >= 64 && length <= 192
}

/**
 * Encrypts and uploads an image, video, audio, sticker or file.
 *
 * @param message - the media, as you would pass it to `sendMessage()`
 * @param options - how to upload it, and more
 * @returns the message content with the uploaded media
 */
export const prepareWAMessageMedia = async (
	message: AnyMediaMessageContent & { viewOnce?: boolean },
	options: MessageContentGenerationOptions
) => {
	const logger = options.logger

	let mediaType: (typeof MEDIA_KEYS)[number] | undefined
	for (const key of MEDIA_KEYS) {
		if (key in message) {
			mediaType = key
		}
	}

	if (!mediaType) {
		throw new Boom('Invalid media type', { statusCode: 400 })
	}

	const { convertAudio, previewImage, ...fields } = message as AnyMediaMessageContent & {
		convertAudio?: boolean
		previewImage?: WAMediaUpload
	}
	const uploadData: MediaUploadData = {
		...fields,
		media: (message as any)[mediaType]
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
	const encryptionMediaType = options.mediaTypeOverride || mediaType
	// WA Web uploads a gif or voice note under its own path, while its keys stay the video or audio keys.
	// An explicit override wins over the flags; a PTV keeps the video path, as no chat PTV path is proven.
	const flagUploadMediaType =
		mediaType === 'video' && uploadData.gifPlayback && !uploadData.ptv
			? 'gif'
			: mediaType === 'audio' && uploadData.ptt
				? 'ptt'
				: undefined
	const uploadMediaType = options.mediaTypeOverride
		? MEDIA_PATH_MAP[encryptionMediaType] || encryptionMediaType === 'gif' || encryptionMediaType === 'ptt'
			? encryptionMediaType
			: mediaType
		: (flagUploadMediaType ?? mediaType)
	const isVoiceNote = mediaType === 'audio' && uploadData.ptt === true
	const convertsVoiceNote = isVoiceNote && convertAudio === true
	if (convertsVoiceNote) {
		uploadData.mimetype = MIMETYPE_MAP.audio
	}

	const isViewOnce = uploadData.viewOnce === true
	const callerThumbnail = typeof uploadData.jpegThumbnail !== 'undefined'
	if (isViewOnce) {
		// WA Web sends no thumbnail with view-once media; one would preview
		// the content before the recipient opens it
		delete uploadData.jpegThumbnail
		for (const field of largeThumbnailFields) delete uploadRecord[field]
	}

	// a voice note always goes out as Ogg Opus; other audio gets the type of the file
	const requiresAudioMimetype = mediaType === 'audio' && !uploadData.mimetype && !uploadData.ptt
	// a copy, as the app may use its Buffer again before the preview is read
	const documentPreview =
		mediaType === 'document' && !isViewOnce
			? Buffer.isBuffer(previewImage)
				? Buffer.from(previewImage)
				: previewImage
			: undefined
	const cacheKind =
		(requiresAudioMimetype
			? 'audio-detected'
			: convertsVoiceNote
				? 'audio-converted'
				: documentPreview
					? 'document-preview'
					: mediaType) +
		// a gif or voice note uploads under its own path, so it cannot reuse a plain video or audio upload
		(uploadMediaType !== mediaType ? `-${uploadMediaType}` : '')
	// a stream can't be told apart from another one before it is read
	const isCacheable = !(documentPreview && 'stream' in documentPreview)
	// The protobuf cache holds encrypted chat media and cannot carry a newsletter upload handle.
	const cacheableKey =
		!isNewsletter &&
		isCacheable &&
		typeof uploadData.media === 'object' &&
		'url' in uploadData.media &&
		!!uploadData.media.url &&
		!!options.mediaCache &&
		// kept apart, as an entry of the other kind can hold a mimetype set by the caller, other bytes or no preview
		cacheKind +
			(isViewOnce ? '-viewonce' : '') +
			':' +
			(documentPreview ? previewIdOf(documentPreview) + ':' : '') +
			uploadData.media.url.toString()

	if (mediaType === 'document') {
		if (!uploadData.fileName) {
			uploadData.fileName = 'file'
		}

		// WA Web sends the file name as the title too
		uploadData.title ??= uploadData.fileName
		if (typeof uploadData.jpegThumbnail === 'string') {
			uploadData.jpegThumbnail = Buffer.from(uploadData.jpegThumbnail, 'base64')
		} else if (uploadData.jpegThumbnail === undefined) {
			// so it doesn't replace the one made from the preview
			delete uploadData.jpegThumbnail
		}

		if (uploadData.pageCount !== undefined && !Number.isFinite(uploadData.pageCount)) {
			// not deleted, so it also replaces the count of a cached upload
			uploadData.pageCount = undefined
		}
	}

	if (mediaType === 'video' && uploadData.gifPlayback && typeof uploadData.gifAttribution === 'undefined') {
		uploadData.gifAttribution = proto.Message.VideoMessage.Attribution.NONE
	}

	// set before the cache is read: the timestamp belongs to this send, not to the uploaded file
	if (mediaType === 'sticker') {
		uploadData.stickerSentTs = Date.now()
	}

	if (!uploadData.mimetype) {
		uploadData.mimetype = MIMETYPE_MAP[mediaType]
	}

	// set before the cache is read: the color belongs to this message, not to the uploaded file
	if (isVoiceNote && hasBackgroundColor(options)) {
		uploadData.backgroundArgb = assertColor(options.backgroundColor!)
	}

	// the cache is an optimisation; a broken store must not fail the send, and
	// the key can carry a signed URL, so it is never logged
	const readCachedMedia = async (): Promise<proto.Message | undefined> => {
		if (!cacheableKey) {
			return undefined
		}

		let mediaBuff: Buffer | undefined
		try {
			mediaBuff = await options.mediaCache!.get<Buffer>(cacheableKey)
		} catch (err) {
			logger?.warn({ err: err instanceof Error ? err.message : 'unknown error' }, 'failed to read media cache')
		}

		if (!mediaBuff) {
			return undefined
		}

		let obj: proto.Message
		try {
			obj = proto.Message.decode(mediaBuff)
		} catch (err) {
			logger?.warn(
				{ err: err instanceof Error ? err.message : 'unknown error' },
				'media cache entry is unreadable, re-uploading'
			)
			return undefined
		}

		// a video note is cached as `ptvMessage`
		const cached = (obj.ptvMessage ?? obj[`${mediaType}Message` as keyof proto.Message]) as
			| Record<string, unknown>
			| undefined
		const timestamp = toNumber(cached?.mediaKeyTimestamp as Long | number | undefined)
		// WA Web only reuses an upload while its media key is at most two
		// days old; past that the direct path may already be gone
		const age = unixTimestampSeconds() - timestamp
		if (!cached?.directPath || timestamp <= 0 || age < 0 || age > 2 * 24 * 60 * 60) {
			// left in place: deleting could fail the send, or remove a fresh
			// entry another sender just wrote; the re-upload overwrites it
			logger?.debug('media cache entry expired, re-uploading')
			return undefined
		}

		logger?.debug('got media cache hit')
		if (requiresAudioMimetype) {
			// the cached message has the type read from the file
			delete uploadData.mimetype
		}

		if (!isValidWaveform(uploadData.waveform) && isValidWaveform(cached.waveform as Uint8Array | undefined)) {
			// the cached one was made from the audio, or is one that WhatsApp accepts
			delete uploadData.waveform
		}

		// these belong to the message that uploaded the file, not to the file
		for (const field of CACHED_MESSAGE_FIELDS) {
			delete cached[field]
		}

		if (isViewOnce) {
			delete cached.jpegThumbnail
			for (const field of largeThumbnailFields) delete cached[field]
		}

		Object.assign(cached, { ...uploadData, media: undefined })
		if (mediaType === 'video') {
			delete obj.videoMessage
			delete obj.ptvMessage
			obj[uploadData.ptv ? 'ptvMessage' : 'videoMessage'] = cached as proto.Message.IVideoMessage
		}

		return obj
	}

	// A Buffer must be copied before the caller can change it at the first await.
	const cachedMedia = cacheableKey && (await readCachedMedia())
	if (cachedMedia) {
		return cachedMedia
	}

	if (isVoiceNote) {
		uploadData.media = await prepareVoiceNote(uploadData.media, {
			convert: convertsVoiceNote,
			logger,
			opts: options.options
		})
	}

	const requiresDurationComputation = mediaType === 'audio' && typeof uploadData.seconds === 'undefined'
	// a view-once thumbnail is dropped, so generating one is only worth it
	// for image dimensions; video dimensions come from the metadata below,
	// and with the dimensions already known the original is not staged
	const requiresThumbnailComputation = isViewOnce
		? mediaType === 'image' && (typeof uploadData.width === 'undefined' || typeof uploadData.height === 'undefined')
		: (mediaType === 'image' || mediaType === 'video') && !callerThumbnail
	const requiresWaveformProcessing = isVoiceNote && !isValidWaveform(uploadData.waveform)
	// without these the recipient sees no duration & a guessed bubble shape until the video downloads;
	// dimensions are only read as a pair, so one caller dimension with a duration needs no staging
	const requiresVideoMetadata =
		mediaType === 'video' &&
		(typeof uploadData.seconds === 'undefined' ||
			(typeof uploadData.width === 'undefined' && typeof uploadData.height === 'undefined'))
	// WA Web sets isAnimated from the file (WAWebStickerUtils); callers rarely know to pass it
	let requiresAnimationDetection = mediaType === 'sticker' && typeof uploadData.isAnimated === 'undefined'
	if (requiresAnimationDetection && Buffer.isBuffer(uploadData.media)) {
		uploadData.isAnimated = isAnimatedWebp(uploadData.media)
		requiresAnimationDetection = false
	}

	/** Reads what the receiving client needs to render the media and the caller left out */
	const readMediaDetails = async (source: string | Buffer) => {
		const details: MediaDetails = {}
		try {
			if (requiresAudioMimetype) {
				// on its own, so a failure doesn't cost the duration as well
				details.mimetype = await getAudioMimetype(source).catch(err => {
					logger?.warn({ err }, 'failed to read audio mimetype')
					return undefined
				})
				logger?.debug({ mimetype: details.mimetype }, 'read audio mimetype')
			}

			if (requiresThumbnailComputation) {
				if (Buffer.isBuffer(source) && mediaType === 'image') {
					const { buffer, original } = await extractImageThumb(source)
					details.thumbnail = buffer.toString('base64')
					if (original.width && original.height) {
						details.imageSize = { width: original.width, height: original.height }
					}
				} else {
					const { thumbnail, originalImageDimensions } = await generateThumbnail(
						source as string,
						mediaType as 'image' | 'video',
						options
					)
					details.thumbnail = thumbnail
					details.imageSize = originalImageDimensions
				}

				logger?.debug('generated thumbnail')
			}

			if (requiresDurationComputation) {
				details.seconds = await getAudioDuration(source)
				logger?.debug('computed audio duration')
			}

			if (requiresVideoMetadata) {
				details.video = await getVideoMetadata(source)
				logger?.debug({ metadata: details.video }, 'read video metadata')
			}

			if (requiresWaveformProcessing) {
				details.waveform = await getAudioWaveform(source, logger)
				logger?.debug('processed waveform')
			}

			if (requiresAnimationDetection) {
				details.isAnimated = Buffer.isBuffer(source) ? isAnimatedWebp(source) : await isAnimatedWebpFile(source)
				logger?.debug({ isAnimated: details.isAnimated }, 'detected sticker animation')
			}
		} catch (error) {
			logger?.warn({ trace: (error as any).stack }, 'failed to obtain extra info')
		}

		return details
	}

	/** Fills in the details, where the caller gave nothing */
	const addMediaDetails = ({ mimetype, thumbnail, imageSize, seconds, video, waveform, isAnimated }: MediaDetails) => {
		uploadData.mimetype = mimetype ?? uploadData.mimetype
		if (requiresThumbnailComputation && !isViewOnce) {
			uploadData.jpegThumbnail = thumbnail
		}

		if (imageSize) {
			uploadData.width ??= imageSize.width
			uploadData.height ??= imageSize.height
		}

		uploadData.seconds ??= seconds ?? video?.seconds
		// keep caller-provided dimensions together rather than mixing them with the file's
		if (video && typeof uploadData.width === 'undefined' && typeof uploadData.height === 'undefined') {
			uploadData.width = video.width
			uploadData.height = video.height
		}

		uploadData.waveform = waveform ?? uploadData.waveform
		uploadData.isAnimated ??= isAnimated
	}

	if (isNewsletter) {
		logger?.info('Preparing raw media for newsletter')
		const { filePath, fileSha256, fileLength } = await getRawMediaUploadData(
			uploadData.media,
			options.mediaTypeOverride || mediaType,
			logger
		)

		let uploadType = mediaType
		if (mediaType === 'video') {
			uploadType = uploadData.ptv ? 'ptv' : uploadData.gifPlayback ? 'gif' : 'video'
		} else if (mediaType === 'audio' && uploadData.ptt) {
			uploadType = 'ptt'
		}

		// channel media is sent unencrypted, so the uploaded file is the original
		const details = readMediaDetails(filePath)
		let upload: Awaited<ReturnType<WAMediaUploadFunction>>
		try {
			upload = await options.upload(filePath, {
				fileEncSha256B64: fileSha256.toString('base64'),
				mediaType: uploadType,
				timeoutMs: options.mediaUploadTimeoutMs,
				newsletter: true
			})
		} finally {
			// readMediaDetails never rejects; let it finish reading the file before it is removed
			addMediaDetails(await details)
			await fs.unlink(filePath).catch(err => logger?.warn({ err }, 'failed to remove temporary newsletter media'))
		}

		const { mediaUrl, directPath, handle, thumbnailDirectPath, thumbnailSha256 } = upload
		const needsPreview = documentPreview && !uploadData.jpegThumbnail
		const preview = needsPreview && (await startDocumentPreview(documentPreview, undefined, options).result)
		if (preview) {
			uploadData.jpegThumbnail = preview.jpegThumbnail!
		}

		const obj = WAProto.Message.fromObject({
			// todo: add more support here
			[`${mediaType}Message`]: MessageTypeProto[mediaType as keyof typeof MessageTypeProto].fromObject({
				url: mediaUrl,
				directPath,
				fileSha256,
				fileLength,
				// channel previews load this server-generated thumbnail (WAWebGenerateImageMessageProto)
				...(!isViewOnce && thumbnailDirectPath && thumbnailSha256
					? { thumbnailDirectPath, thumbnailSha256: Buffer.from(thumbnailSha256, 'base64') }
					: {}),
				...uploadData,
				media: undefined
			})
		})

		if (uploadData.ptv) {
			obj.ptvMessage = obj.videoMessage
			delete obj.videoMessage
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
	// all of these can read a Buffer, except ffmpeg, which makes the thumbnail of a video
	const mediaIsBuffer = Buffer.isBuffer(uploadData.media)
	const needsOriginalFileOnDisk =
		requiresOriginalForSomeProcessing && (!mediaIsBuffer || (requiresThumbnailComputation && mediaType === 'video'))
	// Like WA Web, which sends a file it has uploaded to other chats without uploading it again, but not to
	// bots and hosted businesses (WAWebMediaFastForwardUtils). Without a jid, as for a link preview, it could be one
	const needsOwnUpload =
		!options.jid || [isJidMetaAI, isJidBot, isHostedPnUser, isHostedLidUser].some(is => is(options.jid))
	const { viewOnce } = message as { viewOnce?: boolean }
	// a preview is encrypted with the key of its own message
	const sentUploads = documentPreview || viewOnce || needsOwnUpload ? undefined : getSentUploads(options.upload)
	const hashesFirst =
		!!sentUploads &&
		mediaIsBuffer &&
		!needsOriginalFileOnDisk &&
		(uploadData.media as Buffer).length <= MAX_HASHED_AT_ONCE
	// the details are read during the upload, when the app may already use its Buffer again,
	// and the hash must be of the bytes that are encrypted
	const mediaCopy =
		mediaIsBuffer && !needsOriginalFileOnDisk && (requiresOriginalForSomeProcessing || hashesFirst)
			? Buffer.from(uploadData.media as Buffer)
			: undefined
	let finishUpload: ((sent?: SentUpload<MediaDetails>) => void) | undefined
	/** The upload of the same file for an earlier message. If there is none, this one is announced as such. */
	const findSentUpload = async (hash: Buffer) => {
		const id = [
			hash.toString('base64'),
			encryptionMediaType,
			uploadMediaType,
			// a message that needs other details can't use the ones of an earlier message
			requiresAudioMimetype,
			requiresThumbnailComputation,
			requiresDurationComputation,
			requiresVideoMetadata,
			requiresWaveformProcessing,
			requiresAnimationDetection
		].join()
		const running = sentUploads!.find<MediaDetails>(id, options.mediaUploadTimeoutMs)
		// nothing may run between finding none and announcing this one
		const sent = running && (await running)
		if (!sent) {
			finishUpload = sentUploads!.start(id)
		}

		return sent
	}

	let previewUpload: ReturnType<typeof startDocumentPreview> | undefined
	const encryptAndUpload = async (knownHash?: Buffer<ArrayBuffer>): Promise<SentUpload<MediaDetails>> => {
		const encrypted = await encryptedStream(mediaCopy ?? uploadData.media, encryptionMediaType, {
			logger,
			isPrivateCopy: !!mediaCopy,
			fileSha256: knownHash,
			saveOriginalFileIfRequired: needsOriginalFileOnDisk,
			opts: options.options
		})
		const { mediaKey, encFilePath, originalFilePath, fileEncSha256, fileSha256, fileLength } = encrypted
		let details: Promise<MediaDetails> | undefined
		try {
			// only now is the hash of a stream, a URL or a large Buffer known
			const sent = sentUploads && !knownHash ? await findSentUpload(fileSha256) : undefined
			if (sent) {
				logger?.debug({ mediaType: uploadMediaType }, 'file was uploaded for an earlier message')
				return sent
			}

			const detailsSource = originalFilePath ?? mediaCopy
			details = detailsSource ? readMediaDetails(detailsSource) : Promise.resolve({})
			previewUpload = documentPreview && startDocumentPreview(documentPreview, mediaKey, options)
			const { mediaUrl, directPath } = await options.upload(encFilePath, {
				fileEncSha256B64: fileEncSha256.toString('base64'),
				mediaType: uploadMediaType,
				timeoutMs: options.mediaUploadTimeoutMs
			})
			logger?.debug({ mediaType: uploadMediaType }, 'uploaded media')
			const { streamingSidecar, firstFrameSidecar, firstFrameLength, scansSidecar, scanLengths } = encrypted
			const file = {
				url: mediaUrl,
				directPath,
				mediaKey,
				fileEncSha256,
				fileSha256,
				fileLength,
				...(streamingSidecar ? { streamingSidecar } : {}),
				...(firstFrameSidecar ? { firstFrameSidecar, firstFrameLength } : {}),
				...(scansSidecar ? { scansSidecar, scanLengths } : {}),
				mediaKeyTimestamp: unixTimestampSeconds()
			}
			return { file, details: await details }
		} catch (error) {
			previewUpload?.cancel()
			throw error
		} finally {
			// readMediaDetails never rejects; let it finish reading the original before it is removed
			await details
			// each on its own, so a failure doesn't leave the other file behind
			await Promise.all(
				[encFilePath, originalFilePath].map(
					path => path && fs.unlink(path).catch(err => logger?.warn({ err }, 'failed to remove tmp file'))
				)
			)
			logger?.debug('removed tmp files')
		}
	}

	const hash = hashesFirst ? sha256(mediaCopy!) : undefined
	let sent = hash && (await findSentUpload(hash))
	if (!sent) {
		try {
			sent = await encryptAndUpload(hash)
		} catch (error) {
			finishUpload?.()
			throw error
		}

		finishUpload?.(sent)
	}

	addMediaDetails(copyBytes(sent.details))
	const preview = await previewUpload?.result
	const obj = WAProto.Message.fromObject({
		[`${mediaType}Message`]: MessageTypeProto[mediaType as keyof typeof MessageTypeProto].fromObject({
			...copyBytes(sent.file),
			...preview,
			...uploadData,
			media: undefined
		})
	})

	if (uploadData.ptv) {
		obj.ptvMessage = obj.videoMessage
		delete obj.videoMessage
	}

	// without its preview, the next message with this document must try again
	if (cacheableKey && !documentPreview === !preview) {
		logger?.debug('set cache')
		// a thumbnail the caller set belongs to this message, not to the document
		const cached = obj.documentMessage
			? { documentMessage: { ...obj.documentMessage, jpegThumbnail: preview?.jpegThumbnail } }
			: obj
		// the upload already succeeded; failing to cache it must not fail the send
		try {
			// per-message fields stay out of the entry itself, so an older
			// reader sharing the cache cannot pass them to a later message
			const cachedObj = WAProto.Message.decode(WAProto.Message.encode(cached).finish())
			const key = getContentType(cachedObj)
			const payload = key && cachedObj[key]
			if (payload && typeof payload === 'object') {
				for (const field of CACHED_MESSAGE_FIELDS) {
					delete (payload as Record<string, unknown>)[field]
				}
			}

			await options.mediaCache!.set(cacheableKey, WAProto.Message.encode(cachedObj).finish())
		} catch (err) {
			logger?.warn({ err: err instanceof Error ? err.message : 'unknown error' }, 'failed to write media cache')
		}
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

/** The score of a message that was forwarded many times (WAWebMsgGetters.FREQUENTLY_FORWARDED_SENTINEL) */
const FREQUENTLY_FORWARDED_SCORE = 127
/** From this many times on, a copy counts as forwarded many times (WAWebForwardMediaUtils) */
const FREQUENTLY_FORWARDED_FROM = 5

/** A forwarded message without a score was forwarded once (WAWebMsgGetters.getNumTimesForwarded) */
const getForwardingScore = (contextInfo: proto.IContextInfo | null | undefined) =>
	contextInfo?.forwardingScore ?? (contextInfo?.isForwarded ? 1 : 0)

/** The score of a forwarded copy (WAWebForwardMediaUtils.getMsgForwardingScoreWhenForwarded) */
const getNextForwardingScore = (
	key: WAMessageKey,
	contextInfo: proto.IContextInfo | null | undefined,
	forceForward?: boolean
) => {
	const showsAsForwarded =
		forceForward ||
		!key.fromMe ||
		contextInfo?.isForwarded ||
		isJidNewsletter(key.remoteJid ?? undefined) ||
		!!contextInfo?.forwardedNewsletterMessageInfo
	const score = getForwardingScore(contextInfo) + (showsAsForwarded ? 1 : 0)
	return score >= FREQUENTLY_FORWARDED_FROM ? FREQUENTLY_FORWARDED_SCORE : score
}

/** Kinds the apps never forward, and messages about other messages (WAWebMsgActionCapability.canForwardMsg) */
const UNFORWARDABLE_CONTENT: ReadonlySet<keyof proto.IMessage> = new Set<keyof proto.IMessage>([
	'pollCreationMessage',
	'pollCreationMessageV2',
	'pollCreationMessageV3',
	'pollCreationMessageV5',
	'pollCreationMessageV6',
	'pollResultSnapshotMessage',
	'pollResultSnapshotMessageV3',
	'pollUpdateMessage',
	'eventMessage',
	'eventInviteMessage',
	'encEventResponseMessage',
	'groupInviteMessage',
	'newsletterAdminInviteMessage',
	'orderMessage',
	'sendPaymentMessage',
	'requestPaymentMessage',
	'declinePaymentRequestMessage',
	'cancelPaymentRequestMessage',
	'requestPhoneNumberMessage',
	'messageHistoryBundle',
	'messageHistoryNotice',
	'placeholderMessage',
	'protocolMessage',
	'reactionMessage',
	'encReactionMessage',
	'encCommentMessage',
	'secretEncryptedMessage',
	'instantImageMessage',
	'instantVideoMessage',
	'pinInChatMessage',
	'keepInChatMessage'
])

const getForwardBlockReason = (message: WAMessage): ForwardBlockReason | undefined => {
	const content = normalizeMessageContent(message.message)
	const key = getContentType(content)
	if (!content || !key) return 'no-content'
	if (isViewOnceContent(message.message)) return 'view-once'

	// it stays on the outermost level when the content is wrapped
	const contextInfo = message.message?.messageContextInfo ?? content.messageContextInfo
	const isPollMedia =
		contextInfo?.messageAssociation?.associationType === WAProto.MessageAssociation.AssociationType.MEDIA_POLL
	if (UNFORWARDABLE_CONTENT.has(key) || isPollMedia) {
		return 'kind'
	}

	if (key === 'liveLocationMessage' || content.locationMessage?.isLive) return 'live-location'
	if (key === 'ptvMessage' && !message.key.fromMe && !isJidNewsletter(message.key.remoteJid ?? undefined)) {
		return 'round-video'
	}

	const interactive = content.interactiveMessage
	const firstButton = interactive?.nativeFlowMessage?.buttons?.[0]?.name
	if (interactive?.carouselMessage || (firstButton && firstButton !== 'payment_reminder')) return 'buttons'
	if (content.listMessage && content.listMessage.listType !== WAProto.Message.ListMessage.ListType.PRODUCT_LIST) {
		return 'buttons'
	}

	if (content.interactiveResponseMessage?.nativeFlowResponseMessage?.name === 'galaxy_message') return 'kind'
}

/**
 * Tells whether the WhatsApp apps let people forward a message, and how a copy is shown.
 * `sendMessage` with `forward` does not check this. Call it first if you want to follow the same rules.
 *
 * @param message - the message to forward
 * @param forceForward - show it as forwarded even if you wrote it
 * @returns whether it can be forwarded, and its forwarding score
 */
export const getForwardInfo = (message: WAMessage, forceForward?: boolean): ForwardInfo => {
	const content = normalizeMessageContent(message.message)
	const key = getContentType(content)
	const contextInfo = key && (content![key] as { contextInfo?: proto.IContextInfo | null } | null)?.contextInfo
	const score = getForwardingScore(contextInfo || undefined)
	const reason = getForwardBlockReason(message)
	return {
		canForward: !reason,
		...(reason ? { reason } : {}),
		isForwarded: score > 0,
		isFrequentlyForwarded: score >= FREQUENTLY_FORWARDED_SCORE,
		nextScore: getNextForwardingScore(message.key, contextInfo || undefined, forceForward)
	}
}

/**
 * Copies a message so it can be forwarded.
 * It copies every kind of message. `getForwardInfo` tells whether the WhatsApp apps would forward it.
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

	const { contextInfo } = (content[key] ?? {}) as { contextInfo?: proto.IContextInfo | null }
	const score = getNextForwardingScore(message.key, contextInfo, forceForward)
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
	return (
		typeof message === 'object' &&
		message !== null &&
		key in message &&
		(message as any)[key] !== null &&
		(message as any)[key] !== undefined
	)
}

function hasOptionalProperty<T, K extends PropertyKey>(obj: T, key: K): obj is WithKey<T, K> {
	return typeof obj === 'object' && obj !== null && key in obj && (obj as any)[key] !== null
}

/** Such messages were always sent, and some apps show more than others, so the caller only gets to know */
const warnAboutProblems = (kind: 'poll' | 'event', problems: ContentProblem[], logger?: ILogger) => {
	if (problems.length) {
		logger?.warn({ problems }, `WhatsApp may not show this ${kind}`)
	}
}

/** Only the caption of the media, as WhatsApp Web edits it (WAWebBuildEditedMessageProto) */
const buildCaptionEdit = ({ key, mediaType, caption }: CaptionEditOptions): WAMessageContent => {
	if (!key?.id) {
		throw new Boom('editCaption needs the `key` of the message to edit', { statusCode: 400 })
	}

	if (!key.fromMe) {
		throw new Boom('You can only edit the caption of your own message', { statusCode: 400 })
	}

	if (!caption?.trim()) {
		throw new Boom('editCaption needs a caption; WhatsApp ignores an edit without one', { statusCode: 400 })
	}

	switch (mediaType) {
		case 'image':
			return { imageMessage: { caption } }
		case 'video':
			return { videoMessage: { caption } }
		case 'document':
			return { documentMessage: { caption } }
		default:
			throw new Boom(`editCaption can't edit the caption of "${mediaType as string}"`, { statusCode: 400 })
	}
}

/** The part of a message that carries its context info, inside any wrapper */
const getContextInfoCarrier = (content: WAMessageContent) => {
	const inner = normalizeMessageContent(content)
	const type = getContentType(inner)
	const payload = type && inner![type]
	return payload && typeof payload === 'object' ? (payload as { contextInfo?: proto.IContextInfo | null }) : undefined
}

/** The larger image of a link preview, as the fields of the text */
const toLargeThumbnail = (img: proto.Message.IImageMessage) => ({
	thumbnailDirectPath: img.directPath,
	mediaKey: img.mediaKey,
	mediaKeyTimestamp: img.mediaKeyTimestamp,
	thumbnailWidth: img.width,
	thumbnailHeight: img.height,
	thumbnailSha256: img.fileSha256,
	thumbnailEncSha256: img.fileEncSha256
})

/**
 * Makes `jpegThumbnail` and, where a message has one, the larger version that is uploaded. Channels get no larger one.
 * As with `previewImage`, a message is sent without its thumbnail if that fails.
 */
const prepareRawThumbnail = async (
	image: WAMediaUpload,
	message: object,
	options: MessageContentGenerationOptions
): Promise<Record<string, unknown> | undefined> => {
	const isNewsletter = isJidNewsletter(options.jid)
	if (message instanceof WAProto.Message.DocumentMessage && message.mediaKey?.length && !isNewsletter) {
		return startDocumentPreview(image, Buffer.from(message.mediaKey), options).result
	}

	if (!(message instanceof WAProto.Message.ExtendedTextMessage) || isNewsletter) {
		const jpegThumbnail = await makeThumbnail(image, options)
		return jpegThumbnail ? { jpegThumbnail } : undefined
	}

	try {
		// like the image of a link preview that Baileys makes: no jid and no cache, as its key is for thumbnails only
		const { imageMessage } = await prepareWAMessageMedia(
			{ image },
			{ ...options, jid: undefined, mediaCache: undefined, mediaTypeOverride: 'thumbnail-link' }
		)
		return imageMessage?.jpegThumbnail?.length
			? { jpegThumbnail: imageMessage.jpegThumbnail, ...toLargeThumbnail(imageMessage) }
			: undefined
	} catch (err) {
		options.logger?.warn({ err }, 'failed to prepare the thumbnail of a link preview')
	}
}

const prepareRawMessage = async (
	message: RawMessage,
	options: MessageContentGenerationOptions & MiscMessageGenerationOptions
) => {
	const { message: raw, uploads } = parseRawMessage(
		message,
		media => prepareWAMessageMedia(media, options),
		(image, target) => prepareRawThumbnail(image, target, options)
	)
	const inner = normalizeMessageContent(raw)
	if (!inner || !hasContent(inner)) throw new Boom('Raw message has no content', { statusCode: 400 })
	const { jid, scheduledTimestamp, quoted, statusAudience, groupStatus } = options
	if (quoted && !quoted.key) throw new Boom('A quote needs a message key', { statusCode: 400 })
	if ((groupStatus || hasGroupStatusWrapper(raw)) && ((jid && !isJidGroup(jid)) || scheduledTimestamp !== undefined)) {
		throw new Boom('A group status needs a group and cannot be scheduled', { statusCode: 400 })
	}

	if (scheduledTimestamp !== undefined) {
		const reason = getUnschedulableReason(raw)
		if (reason || raw.messageContextInfo?.messageAssociation) {
			throw new Boom(`This message cannot be scheduled: ${reason ?? 'message association'}`, { statusCode: 400 })
		}
	}

	if (inner.protocolMessage || inner.reactionMessage || inner.encReactionMessage) {
		if (isJidNewsletter(jid)) {
			throw new Boom('Use edit, delete or react for channel changes', { statusCode: 400 })
		}

		if (statusAudience) throw new Boom('Only a status post can carry statusAudience', { statusCode: 400 })
	}

	if (needsMessageSecret(inner) && !raw.messageContextInfo?.messageSecret) {
		raw.messageContextInfo = { ...raw.messageContextInfo, messageSecret: randomBytes(32) }
	}

	const { backgroundColor, font } = options
	if (hasBackgroundColor(options) || font) {
		if (typeof inner.conversation === 'string') {
			inner.extendedTextMessage = { text: inner.conversation }
			delete inner.conversation
		}

		if (inner.extendedTextMessage) {
			if (hasBackgroundColor(options)) inner.extendedTextMessage.backgroundArgb = assertColor(backgroundColor!)
			if (font) inner.extendedTextMessage.font = font
		}
	}

	await Promise.all(uploads.map(upload => upload()))
	return raw
}

/**
 * Turns what you pass to `sendMessage()` into WhatsApp's own format. Uploads media on the way.
 *
 * @param message - the content
 * @param options - how to upload media, make link previews, and more
 * @returns the message content
 */
export const generateWAMessageContent = async (
	message: AnyMessageContent,
	options: MessageContentGenerationOptions
) => {
	if ('raw' in message) return prepareRawMessage(message.raw, options)

	let m: WAMessageContent = {}
	const isViewOnce = hasOptionalProperty(message, 'viewOnce') && !!message.viewOnce
	const prepareInteractiveMedia: InteractiveMediaPreparer = media => prepareWAMessageMedia(media, options)
	// a raw buttonsMessage is dropped by WA Web and not rendered by the phone apps, only its copy button form is
	if ((message as { buttonsMessage?: unknown }).buttonsMessage) {
		throw new Boom('buttonsMessage is no longer sent; use replyButtons or interactive (native flow) instead', {
			statusCode: 400
		})
	} else if (hasNonNullishProperty(message, 'interactive')) {
		m = await buildInteractiveContent(message.interactive, prepareInteractiveMedia, options.logger)
	} else if (hasNonNullishProperty(message, 'replyButtons')) {
		m = await buildInteractiveContent(
			replyButtonsToInteractive(message.replyButtons),
			prepareInteractiveMedia,
			options.logger
		)
	} else if (hasNonNullishProperty(message, 'template')) {
		m.templateMessage = await buildTemplateMessage(message.template, prepareInteractiveMedia)
	} else if (hasNonNullishProperty(message, 'list')) {
		m.listMessage = buildListMessage(message.list)
	} else if (hasNonNullishProperty(message, 'nativeFlowResponse')) {
		m.interactiveResponseMessage = buildNativeFlowResponse(message.nativeFlowResponse)
	} else if (hasNonNullishProperty(message, 'text')) {
		const extContent = { text: message.text } as WATextMessage

		let urlInfo = message.linkPreview
		if (typeof urlInfo === 'undefined') {
			urlInfo = await generateLinkPreviewIfRequired(message.text, options.getUrlInfo, options.logger)
		}

		if (urlInfo) {
			extContent.matchedText = urlInfo['matched-text']
			extContent.jpegThumbnail = urlInfo.jpegThumbnail
			extContent.description = urlInfo.description
			extContent.title = urlInfo.title
			extContent.previewType = 0

			const img = urlInfo.highQualityThumbnail
			if (img) {
				Object.assign(extContent, toLargeThumbnail(img))
			}
		}

		if (hasBackgroundColor(options)) {
			extContent.backgroundArgb = assertColor(options.backgroundColor!)
		}

		if (options.font) {
			extContent.font = options.font
		}

		m.extendedTextMessage = extContent
	} else if (hasNonNullishProperty(message, 'contacts')) {
		const contactLen = message.contacts.contacts.length
		if (!contactLen) {
			throw new Boom('require atleast 1 contact', { statusCode: 400 })
		}

		if (contactLen === 1) {
			m.contactMessage = WAProto.Message.ContactMessage.create(message.contacts.contacts[0])
		} else {
			m.contactsArrayMessage = WAProto.Message.ContactsArrayMessage.create(message.contacts)
		}
	} else if (hasNonNullishProperty(message, 'location')) {
		m.locationMessage = WAProto.Message.LocationMessage.create(message.location)
	} else if (hasNonNullishProperty(message, 'react')) {
		if (!message.react.senderTimestampMs) {
			message.react.senderTimestampMs = Date.now()
		}

		const react =
			options.jid && (isJidStatusBroadcast(options.jid) || isJidGroup(options.jid)) && message.react.key
				? {
						...message.react,
						key: {
							...message.react.key,
							remoteJid: message.react.key.remoteJid || options.jid,
							...(message.react.key.participant
								? { participant: jidNormalizedUser(message.react.key.participant) }
								: {})
						}
					}
				: message.react

		m.reactionMessage = WAProto.Message.ReactionMessage.create(react)
	} else if (hasNonNullishProperty(message, 'stickerReaction')) {
		m = await prepareStickerReaction(message.stickerReaction, options)
	} else if (hasNonNullishProperty(message, 'delete')) {
		const deleteKey = {
			...message.delete,
			...(options.jid && !message.delete.remoteJid ? { remoteJid: options.jid } : {}),
			...(message.delete.participant ? { participant: jidNormalizedUser(message.delete.participant) } : {})
		}
		m.protocolMessage = {
			key: deleteKey,
			type: WAProto.Message.ProtocolMessage.Type.REVOKE
		}
	} else if (hasNonNullishProperty(message, 'forward')) {
		m = generateForwardMessageContent(message.forward, message.force)
	} else if (hasNonNullishProperty(message, 'disappearingMessagesInChat')) {
		const exp =
			typeof message.disappearingMessagesInChat === 'boolean'
				? message.disappearingMessagesInChat
					? WA_DEFAULT_EPHEMERAL
					: 0
				: message.disappearingMessagesInChat
		m = prepareDisappearingMessageSettingContent(exp)
	} else if (hasNonNullishProperty(message, 'groupInvite')) {
		m.groupInviteMessage = {
			inviteCode: message.groupInvite.inviteCode,
			inviteExpiration: message.groupInvite.inviteExpiration,
			caption: message.groupInvite.text,
			groupJid: message.groupInvite.jid,
			groupName: message.groupInvite.subject,
			...(message.groupInvite.groupType !== undefined ? { groupType: message.groupInvite.groupType } : {})
		}
		if (message.groupInvite.jpegThumbnail) {
			m.groupInviteMessage.jpegThumbnail =
				typeof message.groupInvite.jpegThumbnail === 'string'
					? Buffer.from(message.groupInvite.jpegThumbnail, 'base64')
					: message.groupInvite.jpegThumbnail
		} else if (options.getProfilePicUrl) {
			try {
				const pfpUrl = await options.getProfilePicUrl(message.groupInvite.jid, 'preview')
				const resp = pfpUrl
					? await httpFetch(pfpUrl, {
							method: 'GET',
							dispatcher: options.options?.dispatcher,
							agent: options.options?.agent
						})
					: undefined
				if (resp?.ok) {
					m.groupInviteMessage.jpegThumbnail = Buffer.from(await resp.arrayBuffer())
				}
			} catch (err) {
				// the query fails for a group without a picture, or when we may not see it
				options.logger?.warn({ err: describeError(err) }, 'failed to fetch group invite thumbnail')
			}
		}
	} else if (hasNonNullishProperty(message, 'pin')) {
		m.pinInChatMessage = {}
		m.messageContextInfo = {}

		m.pinInChatMessage.key = message.pin
		m.pinInChatMessage.type = message.type
		m.pinInChatMessage.senderTimestampMs = Date.now()

		m.messageContextInfo.messageAddOnDurationInSecs = message.type === 1 ? message.time || 86400 : 0
	} else if (hasNonNullishProperty(message, 'keep') || hasNonNullishProperty(message, 'unkeep')) {
		const undo = !hasNonNullishProperty(message, 'keep')
		const key = undo ? message.unkeep : message.keep
		if (!key.id || !key.remoteJid) {
			throw new Boom('keep and unkeep require the key of the message', { statusCode: 400 })
		}

		const { remoteJid, fromMe, id, participant } = key
		m.keepInChatMessage = {
			key: { remoteJid, fromMe: !!fromMe, id, ...(participant ? { participant } : {}) },
			keepType: undo ? proto.KeepType.UNDO_KEEP_FOR_ALL : proto.KeepType.KEEP_FOR_ALL,
			timestampMs: Date.now()
		}
	} else if (hasNonNullishProperty(message, 'buttonReply')) {
		switch (message.type) {
			case 'template':
				m.templateButtonReplyMessage = {
					selectedDisplayText: message.buttonReply.displayText,
					selectedId: message.buttonReply.id,
					selectedIndex: message.buttonReply.index,
					selectedCarouselCardIndex: message.buttonReply.carouselCardIndex
				}
				break
			case 'plain':
				m.buttonsResponseMessage = {
					selectedButtonId: message.buttonReply.id,
					selectedDisplayText: message.buttonReply.displayText,
					type: proto.Message.ButtonsResponseMessage.Type.DISPLAY_TEXT
				}
				break
		}
	} else if (hasNonNullishProperty(message, 'product')) {
		const { imageMessage } = await prepareWAMessageMedia({ image: message.product.productImage }, options)
		m.productMessage = WAProto.Message.ProductMessage.create({
			...message,
			product: {
				...message.product,
				productImage: imageMessage
			}
		})
	} else if (hasNonNullishProperty(message, 'listReply')) {
		m.listResponseMessage = { ...message.listReply }
	} else if (hasNonNullishProperty(message, 'event')) {
		warnAboutProblems('event', validateEvent(message.event), options.logger)
		m.eventMessage = {}
		const startTime = Math.floor(message.event.startDate.getTime() / 1000)
		const endTime = message.event.endDate ? Math.floor(message.event.endDate.getTime() / 1000) : undefined

		if (message.event.call && options.getCallLink) {
			const token = await options.getCallLink(message.event.call, { startTime })
			if (token) {
				m.eventMessage.joinLink = (message.event.call === 'audio' ? CALL_AUDIO_PREFIX : CALL_VIDEO_PREFIX) + token
			} else {
				options.logger?.warn('WhatsApp returned no call link, sending the event without one')
			}
		}

		m.messageContextInfo = {
			// encKey
			messageSecret: message.event.messageSecret || randomBytes(32)
		}

		m.eventMessage.name = message.event.name
		m.eventMessage.description = message.event.description
		m.eventMessage.startTime = startTime
		m.eventMessage.endTime = endTime
		m.eventMessage.isCanceled = message.event.isCancelled ?? false
		m.eventMessage.extraGuestsAllowed = message.event.extraGuestsAllowed
		m.eventMessage.isScheduleCall = message.event.isScheduleCall ?? false
		m.eventMessage.location = message.event.location
		if (message.event.reminderOffsetSec !== undefined) {
			if (!Number.isInteger(message.event.reminderOffsetSec) || message.event.reminderOffsetSec < 0) {
				throw new Boom('event.reminderOffsetSec must be a whole number of seconds, 0 or more', { statusCode: 400 })
			}

			m.eventMessage.hasReminder = true
			m.eventMessage.reminderOffsetSec = message.event.reminderOffsetSec
		}
	} else if (hasNonNullishProperty(message, 'poll')) {
		const { correctAnswer } = message.poll
		const isQuiz = typeof correctAnswer === 'string'
		message.poll.selectableCount ||= isQuiz ? 1 : 0
		message.poll.toAnnouncementGroup ||= false

		if (!Array.isArray(message.poll.values)) {
			throw new Boom('Invalid poll values', { statusCode: 400 })
		}

		if (message.poll.selectableCount < 0 || message.poll.selectableCount > message.poll.values.length) {
			throw new Boom(`poll.selectableCount in poll should be >= 0 and <= ${message.poll.values.length}`, {
				statusCode: 400
			})
		}

		if (isQuiz) {
			if (!message.poll.values.includes(correctAnswer)) {
				throw new Boom('poll.correctAnswer must be one of poll.values', { statusCode: 400 })
			}

			if (message.poll.selectableCount !== 1) {
				throw new Boom('A quiz lets people pick one option, so poll.selectableCount must be 1', { statusCode: 400 })
			}

			if (message.poll.allowAddOption) {
				throw new Boom('A quiz cannot use poll.allowAddOption', { statusCode: 400 })
			}
		}

		warnAboutProblems('poll', validatePoll(message.poll), options.logger)
		m.messageContextInfo = {
			// encKey
			messageSecret: message.poll.messageSecret || randomBytes(32)
		}

		const { contentType, optionImageHashes } = message.poll
		if (
			(contentType === 'IMAGE' || optionImageHashes) &&
			(contentType !== 'IMAGE' ||
				optionImageHashes?.length !== message.poll.values.length ||
				message.poll.values.some((_, index) => optionImageHashes[index]?.length !== 32))
		) {
			throw new Boom('Provide one SHA-256 image digest per image poll option', { statusCode: 400 })
		}

		const pollCreationMessage: proto.Message.IPollCreationMessage = {
			name: message.poll.name,
			selectableOptionsCount: message.poll.selectableCount,
			allowAddOption: message.poll.allowAddOption ? true : undefined,
			hideParticipantName: message.poll.hideParticipantName ? true : undefined,
			pollContentType: contentType && proto.Message.PollContentType[contentType],
			options: message.poll.values.map((optionName, index) => {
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

		if (message.poll.toAnnouncementGroup) {
			// poll v2 is for community announcement groups (single select and multiple)
			m.pollCreationMessageV2 = pollCreationMessage
		} else if (message.poll.allowAddOption || message.poll.hideParticipantName) {
			// WA Web uses v6 for polls with allowAddOption or hideParticipantName
			// (WAWebPollsGeneratePollCreationMessageProto, WAWebPollEditEncryptMsgData)
			m.pollCreationMessageV6 = pollCreationMessage
		} else {
			if (message.poll.selectableCount === 1 || contentType === 'IMAGE') {
				// WA Web uses v3 for single-select and image polls.
				m.pollCreationMessageV3 = pollCreationMessage
			} else {
				// poll for multiple choice polls
				m.pollCreationMessage = pollCreationMessage
			}
		}
	} else if (hasNonNullishProperty(message, 'album')) {
		m.albumMessage = {
			expectedImageCount: message.album.expectedImageCount,
			expectedVideoCount: message.album.expectedVideoCount
		}
	} else if (hasNonNullishProperty(message, 'sharePhoneNumber')) {
		m.protocolMessage = {
			type: proto.Message.ProtocolMessage.Type.SHARE_PHONE_NUMBER
		}
	} else if (hasNonNullishProperty(message, 'requestPhoneNumber')) {
		m.requestPhoneNumberMessage = {}
	} else if (hasNonNullishProperty(message, 'requestLocation')) {
		m.requestLocationMessage = {}
	} else if (hasNonNullishProperty(message, 'limitSharing')) {
		// WAWebGenerateProtocolLimitSharingMessageProto wraps LIMIT_SHARING in limitSharingMessage
		m.limitSharingMessage = {
			message: {
				protocolMessage: {
					type: proto.Message.ProtocolMessage.Type.LIMIT_SHARING,
					limitSharing: {
						sharingLimited: message.limitSharing === true,
						trigger: proto.LimitSharing.TriggerType.CHAT_SETTING,
						limitSharingSettingTimestamp: Date.now(),
						initiatedByMe: true
					}
				}
			}
		}
	} else if (hasNonNullishProperty(message, 'chatTheme')) {
		m.protocolMessage = await prepareChatThemeMessage(message.chatTheme, options)
	} else if (hasNonNullishProperty(message, 'stickerPack') || hasNonNullishProperty(message, 'audioStickerPack')) {
		const stickerPack = hasNonNullishProperty(message, 'audioStickerPack')
			? message.audioStickerPack
			: message.stickerPack
		if (hasNonNullishProperty(message, 'audioStickerPack') && !stickerPack.stickers?.some(sticker => sticker.audio)) {
			throw new Boom('audioStickerPack needs at least one sticker with audio', { statusCode: 400 })
		}

		const stickerPackMessage = await prepareStickerPackMessage(stickerPack, options)
		if (stickerPack.stickers?.some(sticker => sticker.audio)) {
			m.audioStickerPackMessage = { message: { stickerPackMessage } }
		} else {
			m.stickerPackMessage = stickerPackMessage
		}
	} else if (hasNonNullishProperty(message, 'sticker') && message.sound) {
		const { sound, ...sticker } = message
		if (!canCarryStickerSound(options.jid)) {
			throw new Boom('Stickers with sound cannot be sent to channels, statuses or bots', { statusCode: 400 })
		}

		const { audio, ...soundInfo } = await readStickerSound(sound, options.options)
		const [prepared, { audioMessage }] = await Promise.all([
			prepareWAMessageMedia(sticker, options),
			prepareWAMessageMedia({ audio, ...soundInfo }, options)
		])
		prepared.stickerMessage!.audioMessage = audioMessage
		m = prepared
	} else if (hasNonNullishProperty(message, 'editCaption')) {
		m = buildCaptionEdit(message.editCaption)
	} else if (hasNonNullishProperty(message, 'addPollOption')) {
		// needs the poll secret and sender JIDs, which only the socket resolves
		throw new Boom('addPollOption can only be sent through sendMessage', { statusCode: 400 })
	} else if (
		hasNonNullishProperty(message, 'pollVote') ||
		hasNonNullishProperty(message, 'eventResponse') ||
		hasNonNullishProperty(message, 'eventEdit') ||
		hasNonNullishProperty(message, 'comment')
	) {
		throw new Boom('pollVote, eventResponse, eventEdit and comment can only be sent through sendMessage', {
			statusCode: 400
		})
	} else {
		m = await prepareWAMessageMedia(message, options)
	}

	if (isViewOnce) {
		m = { viewOnceMessage: { message: m } }
	}

	const mentions = hasOptionalProperty(message, 'mentions') ? message.mentions : undefined
	const mentionAll = hasOptionalProperty(message, 'mentionAll') && message.mentionAll
	const groupMentions = hasOptionalProperty(message, 'groupMentions') ? message.groupMentions : undefined
	if (mentions?.length || mentionAll || groupMentions?.length) {
		const payload = getContextInfoCarrier(m)
		if (payload) {
			payload.contextInfo = {
				...payload.contextInfo,
				...(mentions?.length ? { mentionedJid: mentions } : {}),
				...(mentionAll ? { nonJidMentions: 1 } : {}),
				...(groupMentions?.length
					? { groupMentions: groupMentions.map(({ groupJid, groupSubject }) => ({ groupJid, groupSubject })) }
					: {})
			}
		}
	}

	if (hasOptionalProperty(message, 'contextInfo') && !!message.contextInfo) {
		const payload = getContextInfoCarrier(m)
		if (payload) {
			payload.contextInfo = { ...payload.contextInfo, ...message.contextInfo }
		}
	}

	if (m.stickerMessage?.audioMessage && !canCarryStickerSound(options.jid)) {
		// only a forward gets here; WA Web forwards the sticker without its sound
		delete m.stickerMessage.audioMessage
	}

	m = wrapSoundSticker(m)

	const isCaptionEdit = hasNonNullishProperty(message, 'editCaption')
	// WhatsApp Web sends an edited caption without this wrapper (WAWebBuildEditedMessageProto)
	if (groupMentions?.length && !isCaptionEdit) {
		m = wrapContent('groupMentionedMessage', m)
	}

	if (isCaptionEdit || hasOptionalProperty(message, 'edit')) {
		m = {
			protocolMessage: {
				key: isCaptionEdit ? message.editCaption.key : message.edit,
				editedMessage: m,
				timestampMs: Date.now(),
				type: WAProto.Message.ProtocolMessage.Type.MESSAGE_EDIT
			}
		}
	}

	if (hasOptionalProperty(message, 'albumParentKey') && !!message.albumParentKey) {
		m.messageContextInfo = {
			...m.messageContextInfo,
			messageAssociation: {
				associationType: WAProto.MessageAssociation.AssociationType.MEDIA_ALBUM,
				parentMessageKey: message.albumParentKey
			}
		}
	}

	if (needsMessageSecret(m)) {
		m.messageContextInfo = m.messageContextInfo || {}
		if (!m.messageContextInfo.messageSecret) {
			m.messageContextInfo.messageSecret = randomBytes(32)
		}
	}

	return WAProto.Message.create(m)
}

/** A sticker linked to the message it reacts to. The parent can be from anyone, as WA Web's WAWebAssociationProtoUtils allows */
const prepareStickerReaction = async (
	{ key, ...sticker }: StickerReactionContent,
	options: MessageContentGenerationOptions
): Promise<proto.IMessage> => {
	const jid = options.jid || key?.remoteJid
	if (jid && (isJidNewsletter(jid) || isJidBroadcast(jid))) {
		throw new Boom('Sticker reactions can only be sent in individual chats and groups', { statusCode: 400 })
	}

	if (!key?.id) {
		throw new Boom('A sticker reaction needs the key of the message to react to', { statusCode: 400 })
	}

	const remoteJid = key.remoteJid || jid
	// A private chat can go by a LID or a phone number, so only a group tells us the chats differ.
	if (jid && remoteJid !== jid && (isJidGroup(jid) || isJidGroup(remoteJid!))) {
		throw new Boom('A sticker reaction must go to the chat of the message it reacts to', { statusCode: 400 })
	}

	if (jid && isJidGroup(jid) && !key.fromMe && !key.participant) {
		throw new Boom('A sticker reaction in a group needs the participant in the key', { statusCode: 400 })
	}

	const content = await prepareWAMessageMedia(sticker, options)
	return {
		...content,
		messageContextInfo: {
			messageAssociation: {
				associationType: WAProto.MessageAssociation.AssociationType.STICKER_ANNOTATION,
				parentMessageKey: {
					remoteJid,
					fromMe: !!key.fromMe,
					id: key.id,
					...(key.participant ? { participant: jidNormalizedUser(key.participant) } : {})
				}
			}
		}
	}
}

/**
 * Reads a sticker someone reacted with. It arrives in `messages.upsert`, like any other sticker.
 *
 * @param message - the content of a message
 * @returns the sticker and the key of the message it reacts to, or `undefined` for anything else
 */
export const getStickerReaction = (message: WAMessageContent | null | undefined): StickerReaction | undefined => {
	const content = normalizeMessageContent(message)
	const association = content?.messageContextInfo?.messageAssociation ?? message?.messageContextInfo?.messageAssociation
	const sticker = content?.stickerMessage ?? content?.lottieStickerMessage?.message?.stickerMessage
	if (
		!sticker ||
		!association?.parentMessageKey ||
		association.associationType !== WAProto.MessageAssociation.AssociationType.STICKER_ANNOTATION
	) {
		return undefined
	}

	return { key: association.parentMessageKey, sticker }
}

/** Your JID in the addressing of the chat the quoted message is from (WAWebMsgModelUtils.getQuotedParticipantForContextInfo) */
const getOwnQuotedJid = (key: WAMessageKey, userJid: string, userLid: string | undefined) => {
	const usesLid =
		key.addressingMode === 'lid' || isLidUser(key.participant ?? undefined) || isLidUser(key.remoteJid ?? undefined)
	return usesLid && userLid ? userLid : userJid
}

/**
 * The part of a quoted message that goes into the reply. Works on a copy, so the caller's message stays as it was.
 * Of the quoted message's own context, only the names of the people and groups it mentions stay
 * (WAWebE2EProtoGenerator), so the reply can show them.
 */
const getQuotedPayload = (type: keyof proto.IMessage, payload: proto.IMessage[keyof proto.IMessage]) => {
	if (!payload || typeof payload !== 'object') {
		return payload
	}

	const { contextInfo, ...content } = payload as Record<string, unknown> & { contextInfo?: proto.IContextInfo | null }
	const kept: proto.IContextInfo = {}
	if (contextInfo?.mentionedJid?.length) kept.mentionedJid = contextInfo.mentionedJid
	if (contextInfo?.groupMentions?.length) kept.groupMentions = contextInfo.groupMentions
	const context = Object.keys(kept).length ? { contextInfo: kept } : {}

	if (type.startsWith('pollCreationMessage')) {
		// a quoted poll has its name and no options (WAWebPollsGeneratePollCreationMessageProto)
		return { name: content.name, options: [], ...context }
	}

	if (type === 'stickerMessage') {
		// WA Web quotes a sound sticker without its sound (WAWebStickersGenerateStickerMessageProto)
		delete content.audioMessage
	} else if (type === 'imageMessage') {
		// WAWebGenerateImageMessageProto
		delete content.qrUrl
	}

	return { ...content, ...context }
}

/**
 * Builds a full message from content that is already in WhatsApp's format: adds the key, the time and the quote.
 *
 * @param jid - the chat
 * @param message - the content. Quotes and timers are written into this object
 * @param options - your JID, the quote and other settings
 * @returns the message, ready for `relayMessage()`
 */
export const generateWAMessageFromContent = (
	jid: string,
	message: WAMessageContent,
	options: MessageGenerationOptionsFromContent
) => {
	// set timestamp to now
	// if not specified
	if (!options.timestamp) {
		options.timestamp = new Date()
	}

	const statusAudience = isJidStatusBroadcast(jid) ? options.statusAudience : undefined
	if (statusAudience) {
		// work on a copy, so the list's name can't leak if the caller sends the same content elsewhere
		message = WAProto.Message.decode(WAProto.Message.encode(message).finish())
	}

	const innerMessage = normalizeMessageContent(message)!
	const timestamp = unixTimestampSeconds(options.timestamp)
	const { quoted, userJid } = options
	if (quoted && !quoted.key) {
		throw new Boom('quoted needs the `key` and `message` of the message to reply to', { statusCode: 400 })
	}

	const isNewsletter = isJidNewsletter(jid)
	const quotedChat = quoted?.key.remoteJid
	// WA Web only lets a channel post quote the same channel, so a quote from another chat is left out
	const canQuote = !isNewsletter || !quotedChat || jidNormalizedUser(quotedChat) === jidNormalizedUser(jid)
	const rawEphemeral = options?.ephemeralExpiration !== undefined ? Number(options.ephemeralExpiration) : 0
	const ephemeralExpiration = Number.isFinite(rawEphemeral) && rawEphemeral > 0 ? rawEphemeral : 0
	const { ephemeralSettingTimestamp, disappearingMode } = options
	const hasTimer =
		!isNewsletter && (ephemeralExpiration > 0 || ephemeralSettingTimestamp !== undefined || !!disappearingMode)

	// plain text has nowhere to carry contextInfo (quote, timer or audience), so send it as extended text
	if (((quoted && canQuote) || hasTimer || statusAudience) && typeof innerMessage.conversation === 'string') {
		innerMessage.extendedTextMessage = { text: innerMessage.conversation }
		delete innerMessage.conversation
	}

	const key = getContentType(innerMessage)! as Exclude<keyof proto.IMessage, 'conversation'>

	if (quoted && canQuote) {
		const normalizedQuoted = normalizeMessageContent(quoted.message)
		const msgType = getContentType(normalizedQuoted)
		if (normalizedQuoted && msgType) {
			// WAWebMsgModelUtils.getQuotedParticipantForContextInfo sets participant to the channel JID for channel posts,
			// and WAWebNewsletterSendMsgActionUtils.validateMsgDataForMsgSend rejects any other participant.
			const participant = isNewsletter
				? jid
				: isJidNewsletter(quotedChat ?? undefined)
					? quotedChat
					: quoted.key.fromMe
						? getOwnQuotedJid(quoted.key, userJid, options.userLid)
						: quoted.participant || quoted.key.participant || quoted.key.remoteJid

			const quotedMsg = proto.Message.create({ [msgType]: getQuotedPayload(msgType, normalizedQuoted[msgType]) })

			const targetPayload = key ? innerMessage[key] : undefined
			if (targetPayload && typeof targetPayload === 'object') {
				const contextInfo: proto.IContextInfo = ('contextInfo' in targetPayload && targetPayload.contextInfo) || {}
				contextInfo.participant = jidNormalizedUser(participant!)
				contextInfo.stanzaId = quoted.key.id
				contextInfo.quotedMessage = quotedMsg

				// WAWebMsgModel.msgContextInfo only sets remoteJid when the quote comes from another chat
				// (a group or status quoted in a private reply). A device suffix or the LID/PN alias of
				// the same 1:1 chat is not another chat, and mobile clients drop the quote when it is set.
				const isSameChat = [quotedChat, quoted.key.remoteJidAlt].some(
					chat => !!chat && jidNormalizedUser(chat) === jidNormalizedUser(jid)
				)
				if (quotedChat && !isSameChat) {
					contextInfo.remoteJid = quotedChat
				}

				/* @ts-ignore */
				targetPayload.contextInfo = contextInfo
			}
		} else {
			options.logger?.warn(
				{ quotedId: quoted.key.id },
				'sending without the quote: `quoted` has no content in `message`; pass the whole WAMessage'
			)
		}
	}

	if (hasTimer && key !== 'protocolMessage' && key !== 'ephemeralMessage') {
		const targetPayload = key ? innerMessage[key] : undefined
		if (targetPayload && typeof targetPayload === 'object') {
			const target = targetPayload as { contextInfo?: proto.IContextInfo | null }
			const context = { ...target.contextInfo }
			if (ephemeralExpiration > 0) context.expiration = ephemeralExpiration
			// Web sends a timestamp without an expiration when the chat timer was switched off.
			else if (options.ephemeralExpiration !== undefined) delete context.expiration
			if (ephemeralSettingTimestamp !== undefined) context.ephemeralSettingTimestamp = ephemeralSettingTimestamp
			if (disappearingMode) context.disappearingMode = disappearingMode
			target.contextInfo = context
		}
	}

	if (statusAudience && key !== 'protocolMessage' && key !== 'reactionMessage') {
		const targetPayload = key ? innerMessage[key] : undefined
		if (targetPayload && typeof targetPayload === 'object') {
			const target = targetPayload as { contextInfo?: proto.IContextInfo | null }
			target.contextInfo = {
				...target.contextInfo,
				statusAudienceMetadata: getStatusAudienceMetadata(statusAudience)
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
	// ensure msg ID is with every log
	options.logger = options?.logger?.child({ msgId: options.messageId })
	// Pass jid in the options to generateWAMessageContent
	return generateWAMessageFromContent(jid, await generateWAMessageContent(content, { ...options, jid }), options)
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
	const existingTs = getEventResponseTimestampMs(existing as EventResponseEntry | undefined)
	const incomingTs = getEventResponseTimestampMs(update as EventResponseEntry)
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
	const poll = getPollCreationMessage(message)
	// a message that was stored as JSON has the name of the enum value
	const contentType: unknown = poll?.pollContentType
	const hasImages = contentType === proto.Message.PollContentType.IMAGE || contentType === 'IMAGE'
	const opts: proto.Message.PollCreationMessage.IOption[] = [
		...(poll?.options || []),
		...addedOptionNames.filter(Boolean).map(optionName => ({ optionName }))
	]
	const voteHashMap = opts.reduce(
		(acc, opt) => {
			// a vote in an image poll holds the optionHash, any other vote the hash of the name
			const hash =
				hasImages && opt.optionHash ? Buffer.from(opt.optionHash, 'hex') : sha256(Buffer.from(opt.optionName || ''))
			acc[hash.toString('base64')] = {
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
 * @see https://baileys.wiki/messaging/downloading-media
 */
export const downloadMediaMessage = async <Type extends 'buffer' | 'stream'>(
	message: WAMessage,
	type: Type,
	options: MediaDownloadOptions,
	ctx?: DownloadMediaMessageContext
) => {
	const isChannel = !!isJidNewsletter(message.key.remoteJid ?? undefined)
	const result = await downloadMsg().catch(async error => {
		// the media fetch throws a Boom, which carries the HTTP status on output.statusCode
		const status = error?.output?.statusCode ?? error?.status
		// a re-upload request is encrypted with the media key, which channel media doesn't have
		if (ctx && !isChannel && typeof status === 'number' && REUPLOAD_REQUIRED_STATUS.includes(status)) {
			ctx.logger.info({ msgId: message.key.id }, 'sending reupload media request...')
			// request reupload
			message = await ctx.reuploadRequest(message)
			const result = await downloadMsg()
			return result
		}

		throw error
	})

	return result as Type extends 'buffer' ? Buffer : Transform

	async function downloadMsg() {
		const mContent = extractMessageContent(message.message)
		if (!mContent) {
			throw new Boom('No message present', { statusCode: 400, data: message })
		}

		const contentType = getContentType(mContent)
		let mediaType = contentType?.replace('Message', '') as MediaType
		const media = mContent[contentType!]

		let download: DownloadableMessage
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
			throw new Boom(`"${contentType}" message is not a media message`)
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

		const stream = await downloadContentFromMessage(download, mediaType, {
			...options,
			// channel media has no key (WAWebMediaCryptoEligibilityUtils); anywhere else a missing key is an error
			allowUnencrypted: isChannel
		})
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
		throw new Boom('given message is not a media message', { statusCode: 400, data: content })
	}

	return mediaContent
}
