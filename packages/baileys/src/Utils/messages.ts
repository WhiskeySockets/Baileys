import { Boom } from '@hapi/boom'
import { randomBytes } from 'crypto'
import { promises as fs } from 'fs'
import { proto } from 'protococktail'
import { type Transform } from 'stream'
import {
	CALL_AUDIO_PREFIX,
	CALL_VIDEO_PREFIX,
	MEDIA_KEYS,
	type MediaType,
	URL_REGEX,
	WA_DEFAULT_EPHEMERAL
} from '../Defaults'
import type {
	AnyMediaMessageContent,
	AnyMessageContent,
	DownloadableMessage,
	MessageContentGenerationOptions,
	MessageGenerationOptions,
	MessageGenerationOptionsFromContent,
	MessageUserReceipt,
	WAMediaUpload,
	WAMediaUploadFunction,
	WAMessage,
	WAMessageContent,
	WAMessageKey,
	WATextMessage
} from '../Types'
import { WAMessageStatus, WAProto } from '../Types'
import { isJidGroup, isJidNewsletter, isJidStatusBroadcast, jidNormalizedUser } from '../WABinary'
import { sha256 } from './crypto'
import { generateMessageIDV2, getKeyAuthor, unixTimestampSeconds } from './generics'
import { hasGroupStatusWrapper, isGroupStatusAddon, wrapGroupStatusMessage } from './group-status'
import {
	buildInteractiveMessage,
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
	getAudioWaveform,
	getRawMediaUploadData,
	getVideoMetadata,
	isAnimatedWebp,
	isAnimatedWebpFile,
	type MediaDownloadOptions
} from './messages-media'
import { registerNewsletterMediaHandle } from './newsletter-media'
import { shouldIncludeReportingToken } from './reporting-utils'
import { prepareRichResponseMessage } from './rich-message'
import { prepareStickerPackMessage } from './sticker-pack'
import { canCarryStickerSound, readStickerSound, wrapSoundSticker } from './sticker-sound'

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
	fileName?: string
	jpegThumbnail?: string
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

const assertColor = async (color: any) => {
	let assertedColor
	if (typeof color === 'number') {
		assertedColor = color > 0 ? color : 0xffffffff + Number(color) + 1
	} else {
		let hex = color.trim().replace('#', '')
		if (hex.length <= 6) {
			hex = 'FF' + hex.padStart(6, '0')
		}

		assertedColor = parseInt(hex, 16)
		return assertedColor
	}
}

export const prepareWAMessageMedia = async (
	message: AnyMediaMessageContent,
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

	const uploadData: MediaUploadData = {
		...message,
		media: (message as any)[mediaType]
	}
	delete (uploadData as any)[mediaType]
	const isNewsletter = !!options.jid && isJidNewsletter(options.jid)
	// The protobuf cache holds encrypted chat media and cannot carry a newsletter upload handle.
	const cacheableKey =
		!isNewsletter &&
		typeof uploadData.media === 'object' &&
		'url' in uploadData.media &&
		!!uploadData.media.url &&
		!!options.mediaCache &&
		mediaType + ':' + uploadData.media.url.toString()

	if (mediaType === 'document' && !uploadData.fileName) {
		uploadData.fileName = 'file'
	}

	if (!uploadData.mimetype) {
		uploadData.mimetype = MIMETYPE_MAP[mediaType]
	}

	if (cacheableKey) {
		const mediaBuff = await options.mediaCache!.get<Buffer>(cacheableKey)
		if (mediaBuff) {
			logger?.debug({ cacheableKey }, 'got media cache hit')

			const obj = proto.Message.decode(mediaBuff)
			const key = `${mediaType}Message`

			Object.assign(obj[key as keyof proto.Message]!, { ...uploadData, media: undefined })

			return obj
		}
	}

	const requiresDurationComputation = mediaType === 'audio' && typeof uploadData.seconds === 'undefined'
	const requiresThumbnailComputation =
		(mediaType === 'image' || mediaType === 'video') && typeof uploadData['jpegThumbnail'] === 'undefined'
	const requiresWaveformProcessing =
		mediaType === 'audio' && uploadData.ptt === true && typeof uploadData.waveform === 'undefined'
	const requiresAudioBackground = options.backgroundColor && mediaType === 'audio' && uploadData.ptt === true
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
			if (requiresThumbnailComputation) {
				const { thumbnail, originalImageDimensions } = await generateThumbnail(
					filePath,
					mediaType as 'image' | 'video',
					options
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

			if (requiresAudioBackground) {
				uploadData.backgroundArgb = await assertColor(options.backgroundColor)
				logger?.debug('computed backgroundColor audio status')
			}

			if (requiresAnimationDetection) {
				uploadData.isAnimated = await isAnimatedWebpFile(filePath)
				logger?.debug({ isAnimated: uploadData.isAnimated }, 'detected sticker animation')
			}
		} catch (error) {
			logger?.warn({ trace: (error as any).stack }, 'failed to obtain extra info')
		}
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
			await fs.unlink(filePath).catch(err => logger?.warn({ err }, 'failed to remove temporary newsletter media'))
		}

		const { mediaUrl, directPath, handle, thumbnailDirectPath, thumbnailSha256 } = upload
		const obj = WAProto.Message.fromObject({
			// todo: add more support here
			[`${mediaType}Message`]: MessageTypeProto[mediaType as keyof typeof MessageTypeProto].fromObject({
				url: mediaUrl,
				directPath,
				fileSha256,
				fileLength,
				// channel previews load this server-generated thumbnail (WAWebGenerateImageMessageProto)
				...(thumbnailDirectPath && thumbnailSha256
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
		requiresDurationComputation ||
		requiresThumbnailComputation ||
		requiresWaveformProcessing ||
		requiresVideoMetadata ||
		requiresAnimationDetection
	const { mediaKey, encFilePath, originalFilePath, fileEncSha256, fileSha256, fileLength } = await encryptedStream(
		uploadData.media,
		options.mediaTypeOverride || mediaType,
		{
			logger,
			saveOriginalFileIfRequired: requiresOriginalForSomeProcessing,
			opts: options.options
		}
	)

	const fileEncSha256B64 = fileEncSha256.toString('base64')
	const metadata = addMediaMetadata(originalFilePath!)
	const { mediaUrl, directPath } = await (async () => {
		const result = await options.upload(encFilePath, {
			fileEncSha256B64,
			mediaType,
			timeoutMs: options.mediaUploadTimeoutMs
		})
		logger?.debug({ mediaType, cacheableKey }, 'uploaded media')
		return result
	})().finally(async () => {
		// addMediaMetadata never rejects; let it finish reading the original before it is removed
		await metadata
		try {
			await fs.unlink(encFilePath)
			if (originalFilePath) {
				await fs.unlink(originalFilePath)
			}

			logger?.debug('removed tmp files')
		} catch (error) {
			logger?.warn('failed to remove tmp file')
		}
	})

	const obj = WAProto.Message.fromObject({
		[`${mediaType}Message`]: MessageTypeProto[mediaType as keyof typeof MessageTypeProto].fromObject({
			url: mediaUrl,
			directPath,
			mediaKey,
			fileEncSha256,
			fileSha256,
			fileLength,
			mediaKeyTimestamp: unixTimestampSeconds(),
			...uploadData,
			media: undefined
		})
	})

	if (uploadData.ptv) {
		obj.ptvMessage = obj.videoMessage
		delete obj.videoMessage
	}

	if (cacheableKey) {
		logger?.debug({ cacheableKey }, 'set cache')
		await options.mediaCache!.set(cacheableKey, WAProto.Message.encode(obj).finish())
	}

	return obj
}

export const prepareDisappearingMessageSettingContent = (ephemeralExpiration?: number) => {
	ephemeralExpiration = ephemeralExpiration || 0
	const content: WAMessageContent = {
		ephemeralMessage: {
			message: {
				protocolMessage: {
					type: WAProto.Message.ProtocolMessage.Type.EPHEMERAL_SETTING,
					ephemeralExpiration
				}
			}
		}
	}
	return WAProto.Message.fromObject(content)
}

/**
 * Generate forwarded message content like WA does
 * @param message the message to forward
 * @param options.forceForward will show the message as forwarded even if it is from you
 */
export const generateForwardMessageContent = (message: WAMessage, forceForward?: boolean) => {
	let content = message.message
	if (!content) {
		throw new Boom('no content in message', { statusCode: 400 })
	}

	// hacky copy
	content = normalizeMessageContent(content)
	content = proto.Message.decode(proto.Message.encode(content!).finish())

	let key = Object.keys(content)[0] as keyof proto.IMessage

	let score = (content?.[key] as { contextInfo: proto.IContextInfo })?.contextInfo?.forwardingScore || 0
	score += message.key.fromMe && !forceForward ? 0 : 1
	if (key === 'conversation') {
		content.extendedTextMessage = { text: content[key] }
		delete content.conversation

		key = 'extendedTextMessage'
	}

	const key_ = content?.[key] as { contextInfo: proto.IContextInfo }
	if (score > 0) {
		key_.contextInfo = { forwardingScore: score, isForwarded: true }
	} else {
		key_.contextInfo = {}
	}

	return content
}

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

/** Whether a message is view once, by wrapper or by the inner content flag */
export const isViewOnceMessage = (message: WAMessageContent | null | undefined): boolean => {
	// inspect each envelope before unwrapping it, so a view once wrapper nested
	// inside another wrapper is not removed by normalization before it is seen
	let current = message
	for (let i = 0; i < 5 && current; i++) {
		if (current.viewOnceMessage || current.viewOnceMessageV2 || current.viewOnceMessageV2Extension) {
			return true
		}

		const inner = getFutureProofMessage(current)
		if (!inner) {
			break
		}

		current = inner.message
	}

	const inner = normalizeMessageContent(message)
	const content = inner?.[getContentType(inner)!]
	return !!content && typeof content === 'object' && 'viewOnce' in content && content.viewOnce === true
}

/** Sets the inner `viewOnce` flag when the content type carries one */
export const markViewOnce = (message: WAMessageContent): WAMessageContent => {
	const inner = normalizeMessageContent(message)
	const type = getContentType(inner)
	const content = type && inner?.[type]
	if (content && typeof content === 'object') {
		// content keys are camelCase (`imageMessage`), proto classes PascalCase (`ImageMessage`)
		const className = type.charAt(0).toUpperCase() + type.slice(1)
		const protoType = (WAProto.Message as unknown as Record<string, { prototype?: object }>)[className]
		if (protoType?.prototype && 'viewOnce' in protoType.prototype) {
			;(content as { viewOnce?: boolean }).viewOnce = true
		}
	}

	return message
}

/** Whether content can be an album child */
export const hasValidAlbumMedia = (message: WAMessageContent | null | undefined): boolean =>
	!!message && (!!message.imageMessage || !!message.videoMessage)

/** Whether content can be an interactive header */
export const hasValidInteractiveHeader = (message: WAMessageContent | null | undefined): boolean =>
	!!message &&
	(!!message.imageMessage ||
		!!message.videoMessage ||
		!!message.documentMessage ||
		!!message.productMessage ||
		!!message.locationMessage)

/** Whether content can be a carousel card header */
export const hasValidCarouselHeader = (message: WAMessageContent | null | undefined): boolean =>
	!!message && (!!message.imageMessage || !!message.videoMessage || !!message.productMessage)

export const generateWAMessageContent = async (
	message: AnyMessageContent,
	options: MessageContentGenerationOptions
) => {
	if (hasNonNullishProperty(message, 'albumMedia')) {
		throw new Boom('albumMedia is only supported by sendMessage', { statusCode: 400 })
	}

	let m: WAMessageContent = {}
	const prepareInteractiveMedia: InteractiveMediaPreparer = media => prepareWAMessageMedia(media, options)
	// a raw buttonsMessage is dropped by WA Web and not rendered by the phone apps
	if ((message as { buttonsMessage?: unknown }).buttonsMessage) {
		throw new Boom('buttonsMessage is no longer sent; use replyButtons or interactive (native flow) instead', {
			statusCode: 400
		})
	} else if (hasNonNullishProperty(message, 'interactive')) {
		m.interactiveMessage = await buildInteractiveMessage(message.interactive, prepareInteractiveMedia, options.logger)
	} else if (hasNonNullishProperty(message, 'replyButtons')) {
		m.interactiveMessage = await buildInteractiveMessage(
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
			extContent.previewType = urlInfo.previewType ?? 0
			extContent.linkPreviewMetadata = urlInfo.linkPreviewMetadata
			extContent.faviconMmsMetadata = urlInfo.favicon

			const img = urlInfo.highQualityThumbnail
			if (img) {
				extContent.thumbnailDirectPath = img.directPath
				extContent.mediaKey = img.mediaKey
				extContent.mediaKeyTimestamp = img.mediaKeyTimestamp
				extContent.thumbnailWidth = img.width
				extContent.thumbnailHeight = img.height
				extContent.thumbnailSha256 = img.fileSha256
				extContent.thumbnailEncSha256 = img.fileEncSha256
			}
		}

		if (message.favicon) {
			const { imageMessage } = await prepareWAMessageMedia({ image: message.favicon }, options)
			extContent.faviconMmsMetadata = {
				thumbnailDirectPath: imageMessage?.directPath,
				thumbnailSha256: imageMessage?.fileSha256,
				thumbnailEncSha256: imageMessage?.fileEncSha256,
				mediaKey: imageMessage?.mediaKey,
				mediaKeyTimestamp: imageMessage?.mediaKeyTimestamp,
				thumbnailWidth: imageMessage?.width,
				thumbnailHeight: imageMessage?.height
			}
		}

		if (options.backgroundColor) {
			extContent.backgroundArgb = await assertColor(options.backgroundColor)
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
			options.jid && isJidStatusBroadcast(options.jid) && message.react.key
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
	} else if (hasNonNullishProperty(message, 'delete')) {
		m.protocolMessage = {
			key: message.delete,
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
		m.groupInviteMessage = {}
		m.groupInviteMessage.inviteCode = message.groupInvite.inviteCode
		m.groupInviteMessage.inviteExpiration = message.groupInvite.inviteExpiration
		m.groupInviteMessage.caption = message.groupInvite.text

		m.groupInviteMessage.groupJid = message.groupInvite.jid
		m.groupInviteMessage.groupName = message.groupInvite.subject
		//TODO: use built-in interface and get disappearing mode info etc.
		//TODO: cache / use store!?
		if (options.getProfilePicUrl) {
			const pfpUrl = await options.getProfilePicUrl(message.groupInvite.jid, 'preview')
			if (pfpUrl) {
				const resp = await fetch(pfpUrl, { method: 'GET', dispatcher: options?.options?.dispatcher })
				if (resp.ok) {
					const buf = Buffer.from(await resp.arrayBuffer())
					m.groupInviteMessage.jpegThumbnail = buf
				}
			}
		}
	} else if (hasNonNullishProperty(message, 'pin')) {
		m.pinInChatMessage = {}
		m.messageContextInfo = {}

		m.pinInChatMessage.key = message.pin
		m.pinInChatMessage.type = message.type
		m.pinInChatMessage.senderTimestampMs = Date.now()

		m.messageContextInfo.messageAddOnDurationInSecs = message.type === 1 ? message.time || 86400 : 0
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
	} else if (hasOptionalProperty(message, 'ptv') && message.ptv && !(options.jid && isJidNewsletter(options.jid))) {
		const { videoMessage } = await prepareWAMessageMedia({ video: message.video }, options)
		m.ptvMessage = videoMessage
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
		m.eventMessage = {}
		const startTime = Math.floor(message.event.startDate.getTime() / 1000)

		if (message.event.call && options.getCallLink) {
			const token = await options.getCallLink(message.event.call, { startTime })
			m.eventMessage.joinLink = (message.event.call === 'audio' ? CALL_AUDIO_PREFIX : CALL_VIDEO_PREFIX) + token
		}

		m.messageContextInfo = {
			// encKey
			messageSecret: message.event.messageSecret || randomBytes(32)
		}

		m.eventMessage.name = message.event.name
		m.eventMessage.description = message.event.description
		m.eventMessage.startTime = startTime
		m.eventMessage.endTime = message.event.endDate ? message.event.endDate.getTime() / 1000 : undefined
		m.eventMessage.isCanceled = message.event.isCancelled ?? false
		m.eventMessage.extraGuestsAllowed = message.event.extraGuestsAllowed
		m.eventMessage.isScheduleCall = message.event.isScheduleCall ?? false
		m.eventMessage.location = message.event.location
	} else if (hasNonNullishProperty(message, 'poll')) {
		message.poll.selectableCount ||= 0
		message.poll.toAnnouncementGroup ||= false

		if (!Array.isArray(message.poll.values)) {
			throw new Boom('Invalid poll values', { statusCode: 400 })
		}

		if (message.poll.selectableCount < 0 || message.poll.selectableCount > message.poll.values.length) {
			throw new Boom(`poll.selectableCount in poll should be >= 0 and <= ${message.poll.values.length}`, {
				statusCode: 400
			})
		}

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

		if (message.poll.quiz && !message.poll.values.includes(message.poll.quiz.correctAnswer)) {
			throw new Boom('The quiz correct answer must be one of the poll values', { statusCode: 400 })
		}

		const pollCreationMessage: proto.Message.IPollCreationMessage = {
			name: message.poll.name,
			selectableOptionsCount: message.poll.quiz && !message.poll.selectableCount ? 1 : message.poll.selectableCount,
			pollContentType: contentType && proto.Message.PollContentType[contentType],
			pollType: message.poll.quiz ? proto.Message.PollType.QUIZ : undefined,
			correctAnswer: message.poll.quiz ? { optionName: message.poll.quiz.correctAnswer } : undefined,
			endTime: message.poll.endDate ? message.poll.endDate.getTime() : undefined,
			hideParticipantName: message.poll.hideVoter,
			allowAddOption: message.poll.canAddOption,
			options: message.poll.values.map((optionName, index) => {
				const imageHash = optionImageHashes?.[index]
				if (!imageHash) return { optionName }

				// WhatsApp matches the option against the child's fileSha256 using this hash.
				const nameHash = sha256(Buffer.from(optionName)).toString('hex')
				const optionHash = sha256(Buffer.from(nameHash + Buffer.from(imageHash).toString('base64'))).toString('hex')
				return { optionName, optionHash }
			})
		}

		if (message.poll.quiz) {
			if (!options.jid || !isJidNewsletter(options.jid)) {
				throw new Boom('Quiz polls can only be sent to a channel', { statusCode: 400 })
			}

			m.pollCreationMessageV5 = pollCreationMessage
		} else if (message.poll.toAnnouncementGroup) {
			// poll v2 is for community announcement groups (single select and multiple)
			m.pollCreationMessageV2 = pollCreationMessage
		} else {
			if (message.poll.selectableCount === 1 || contentType === 'IMAGE') {
				// WA Web uses v3 for single-select and image polls.
				m.pollCreationMessageV3 = pollCreationMessage
			} else {
				// poll for multiple choice polls
				m.pollCreationMessage = pollCreationMessage
			}
		}
	} else if (hasNonNullishProperty(message, 'keep')) {
		m.keepInChatMessage = {
			key: message.keep,
			keepType: message.type,
			timestampMs: Date.now()
		}
	} else if (hasNonNullishProperty(message, 'pollResult')) {
		const snapshot = {
			name: message.pollResult.name,
			pollVotes: message.pollResult.votes.map(vote => ({
				optionName: vote.name,
				optionVoteCount: vote.voteCount
			})),
			pollType: message.pollResult.quiz ? proto.Message.PollType.QUIZ : proto.Message.PollType.POLL
		}
		if (message.pollResult.quiz) {
			m.pollResultSnapshotMessageV3 = snapshot
		} else {
			m.pollResultSnapshotMessage = snapshot
		}
	} else if (hasNonNullishProperty(message, 'pollUpdate')) {
		if (!message.pollUpdate.key || !message.pollUpdate.vote) {
			throw new Boom('pollUpdate needs a key and an encrypted vote', { statusCode: 400 })
		}

		m.pollUpdateMessage = {
			metadata: message.pollUpdate.metadata,
			pollCreationMessageKey: message.pollUpdate.key,
			senderTimestampMs: Date.now(),
			vote: message.pollUpdate.vote
		}
	} else if (hasNonNullishProperty(message, 'paymentInvite')) {
		m.paymentInviteMessage = {
			serviceType: message.paymentInvite.serviceType,
			expiryTimestamp: message.paymentInvite.expiry ? message.paymentInvite.expiry.getTime() : Date.now()
		}
	} else if (hasNonNullishProperty(message, 'order')) {
		if (!Buffer.isBuffer(message.order.thumbnail)) {
			throw new Boom('order.thumbnail must be a Buffer', { statusCode: 400 })
		}

		m.orderMessage = {
			thumbnail: message.order.thumbnail,
			itemCount: message.order.itemCount,
			status: proto.Message.OrderMessage.OrderStatus.INQUIRY,
			surface: proto.Message.OrderMessage.OrderSurface.CATALOG,
			message: message.order.text,
			orderTitle: message.order.title,
			sellerJid: message.order.sellerJid,
			token: message.order.token,
			totalAmount1000: message.order.totalAmount1000,
			totalCurrencyCode: message.order.currencyCode,
			messageVersion: 1
		}
	} else if (hasNonNullishProperty(message, 'invoice')) {
		const isDocument = !!message.invoice.document
		if (!isDocument && !message.invoice.image) {
			throw new Boom('invoice needs an image or a document', { statusCode: 400 })
		}

		const prepared = isDocument
			? await prepareWAMessageMedia(
					{ document: message.invoice.document!, mimetype: message.invoice.mimetype || 'application/pdf' },
					options
				)
			: await prepareWAMessageMedia({ image: message.invoice.image! }, options)
		const attachment = isDocument ? prepared.documentMessage : prepared.imageMessage
		m.invoiceMessage = {
			note: message.invoice.note,
			token: generateMessageIDV2(),
			attachmentType: isDocument
				? proto.Message.InvoiceMessage.AttachmentType.PDF
				: proto.Message.InvoiceMessage.AttachmentType.IMAGE,
			attachmentMimetype: attachment?.mimetype,
			attachmentMediaKey: attachment?.mediaKey,
			attachmentMediaKeyTimestamp: attachment?.mediaKeyTimestamp,
			attachmentFileSha256: attachment?.fileSha256,
			attachmentFileEncSha256: attachment?.fileEncSha256,
			attachmentDirectPath: attachment?.directPath,
			attachmentJpegThumbnail: attachment?.jpegThumbnail
		}
	} else if (hasNonNullishProperty(message, 'requestPayment')) {
		m.requestPaymentMessage = {
			noteMessage: { extendedTextMessage: { text: message.requestPayment.note } },
			currencyCodeIso4217: message.requestPayment.currencyCode,
			amount1000: message.requestPayment.amount1000,
			requestFrom: message.requestPayment.from,
			expiryTimestamp: message.requestPayment.expiry ? message.requestPayment.expiry.getTime() : undefined,
			amount: {
				currencyCode: message.requestPayment.currencyCode,
				offset: 1000,
				value: message.requestPayment.amount1000
			}
		}
	} else if (hasNonNullishProperty(message, 'richResponse')) {
		m = prepareRichResponseMessage(message.richResponse)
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
	} else if (hasNonNullishProperty(message, 'limitSharing')) {
		m.protocolMessage = {
			type: proto.Message.ProtocolMessage.Type.LIMIT_SHARING,
			limitSharing: {
				sharingLimited: message.limitSharing === true,
				trigger: 1,
				limitSharingSettingTimestamp: Date.now(),
				initiatedByMe: true
			}
		}
	} else if (hasNonNullishProperty(message, 'stickerPack')) {
		m.stickerPackMessage = await prepareStickerPackMessage(message.stickerPack, options)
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
	} else {
		m = await prepareWAMessageMedia(message, options)
	}

	const contextTarget = (): { contextInfo?: proto.IContextInfo } | undefined => {
		const inner = normalizeMessageContent(m)
		const type = inner && getContentType(inner)
		const target = type ? inner[type] : undefined
		if (!target || typeof target !== 'object') {
			return undefined
		}

		const className = type ? type.charAt(0).toUpperCase() + type.slice(1) : ''
		const protoType = (WAProto.Message as unknown as Record<string, { prototype?: object }>)[className]
		if (protoType?.prototype && !('contextInfo' in protoType.prototype)) {
			throw new Boom(`${type} cannot carry contextInfo, mentions or an external ad reply`, { statusCode: 400 })
		}

		return target as { contextInfo?: proto.IContextInfo }
	}

	if (hasOptionalProperty(message, 'externalAdReply') && message.externalAdReply) {
		const { url, largeThumbnail, ...adReply } = message.externalAdReply
		if (adReply.thumbnail && !(adReply.thumbnail instanceof Uint8Array)) {
			throw new Boom('externalAdReply.thumbnail must be a Buffer or Uint8Array', { statusCode: 400 })
		}

		const key = contextTarget()
		if (key) {
			key.contextInfo = {
				...key.contextInfo,
				externalAdReply: {
					...key.contextInfo?.externalAdReply,
					...adReply,
					mediaType: adReply.mediaType ?? 1,
					...(url ? { mediaUrl: url, sourceUrl: url, thumbnailUrl: url } : {}),
					...(largeThumbnail !== undefined ? { renderLargerThumbnail: largeThumbnail } : {})
				}
			}
		}
	}

	if (
		(hasOptionalProperty(message, 'mentions') && message.mentions?.length) ||
		(hasOptionalProperty(message, 'mentionAll') && message.mentionAll)
	) {
		const key = contextTarget()
		if (key && 'contextInfo' in key) {
			key.contextInfo = key.contextInfo || {}
			if (message.mentions?.length) {
				key.contextInfo.mentionedJid = message.mentions
			}

			if (message.mentionAll) {
				key.contextInfo.nonJidMentions = 1
			}
		} else if (key!) {
			key.contextInfo = {
				mentionedJid: message.mentions,
				nonJidMentions: message.mentionAll ? 1 : 0
			}
		}
	}

	if (hasOptionalProperty(message, 'contextInfo') && !!message.contextInfo) {
		const key = contextTarget()
		if ('contextInfo' in key! && !!key.contextInfo) {
			key.contextInfo = { ...key.contextInfo, ...message.contextInfo }
		} else if (key!) {
			key.contextInfo = message.contextInfo
		}
	}

	// messageContextInfo (a configured poll or event secret, for one) stays on the
	// outermost message when an envelope wraps the content, as in wrapGroupStatusMessage;
	// left inside, the reporting secret below would replace it for getMessageSecret
	const wrapEnvelope = (wrap: (inner: WAMessageContent) => WAMessageContent) => {
		const { messageContextInfo, ...inner } = m
		const wrapped = wrap(inner)
		m = messageContextInfo ? { ...wrapped, messageContextInfo } : wrapped
	}

	if (hasOptionalProperty(message, 'interactiveAsTemplate') && message.interactiveAsTemplate) {
		if (!m.interactiveMessage) {
			throw new Boom('interactiveAsTemplate needs interactive content', { statusCode: 400 })
		}

		const { templateId } = message
		wrapEnvelope(inner => ({
			templateMessage: {
				interactiveMessageTemplate: inner.interactiveMessage,
				templateId
			}
		}))
	}

	const isLottie = hasOptionalProperty(message, 'isLottie') && message.isLottie
	if (isLottie) {
		if (!m.stickerMessage) {
			throw new Boom('isLottie needs sticker content', { statusCode: 400 })
		}

		m.stickerMessage.isLottie = true
	}

	if (m.stickerMessage?.audioMessage && !canCarryStickerSound(options.jid)) {
		// only a forward gets here; WA Web forwards the sticker without its sound
		delete m.stickerMessage.audioMessage
	}

	// wrap a sound sticker before the envelopes below bury stickerMessage under them,
	// where wrapSoundSticker can no longer find it at the top level
	m = wrapSoundSticker(m)

	if (isLottie) {
		wrapEnvelope(inner => ({ lottieStickerMessage: { message: inner } }))
	}

	if (hasOptionalProperty(message, 'spoiler') && message.spoiler) {
		const key = contextTarget()
		if (key) {
			key.contextInfo = { ...key.contextInfo, isSpoiler: true }
		}

		wrapEnvelope(inner => ({ spoilerMessage: { message: inner } }))
	}

	if (hasOptionalProperty(message, 'ephemeral') && message.ephemeral) {
		wrapEnvelope(inner => ({ ephemeralMessage: { message: inner } }))
	}

	if (hasOptionalProperty(message, 'viewOnce') && !!message.viewOnce) {
		wrapEnvelope(inner => ({ viewOnceMessage: { message: markViewOnce(inner) } }))
	} else if (hasOptionalProperty(message, 'viewOnceV2') && !!message.viewOnceV2) {
		wrapEnvelope(inner => ({ viewOnceMessageV2: { message: markViewOnce(inner) } }))
	} else if (hasOptionalProperty(message, 'viewOnceV2Extension') && !!message.viewOnceV2Extension) {
		wrapEnvelope(inner => ({ viewOnceMessageV2Extension: { message: markViewOnce(inner) } }))
	}

	if (hasOptionalProperty(message, 'edit')) {
		// unlike the envelopes above, the edited payload keeps its messageContextInfo:
		// a channel edit relays only editedMessage, and a received edit exposes only it,
		// so a configured poll or event secret has to travel inside it
		m = {
			protocolMessage: {
				key: message.edit,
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

	if (shouldIncludeReportingToken(m)) {
		m.messageContextInfo = m.messageContextInfo || {}
		if (!m.messageContextInfo.messageSecret) {
			m.messageContextInfo.messageSecret = randomBytes(32)
		}
	}

	return WAProto.Message.create(m)
}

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

	const innerMessage = normalizeMessageContent(message)!
	const timestamp = unixTimestampSeconds(options.timestamp)
	const { quoted, userJid } = options

	const isNewsletter = isJidNewsletter(jid)
	const quotedChat = quoted?.key.remoteJid
	// WA Web only lets a channel post quote the same channel, so a quote from another chat is left out
	const canQuote = !isNewsletter || !quotedChat || jidNormalizedUser(quotedChat) === jidNormalizedUser(jid)

	// plain text has nowhere to carry the quote, so send it as extended text like sendMessage does
	if (quoted && canQuote && typeof innerMessage.conversation === 'string') {
		innerMessage.extendedTextMessage = { text: innerMessage.conversation }
		delete innerMessage.conversation
	}

	const key = getContentType(innerMessage)! as Exclude<keyof proto.IMessage, 'conversation'>

	if (quoted && canQuote) {
		// WAWebMsgModelUtils.getQuotedParticipantForContextInfo sets participant to the channel JID for channel posts,
		// and WAWebNewsletterSendMsgActionUtils.validateMsgDataForMsgSend rejects any other participant.
		const participant = isNewsletter
			? jid
			: isJidNewsletter(quotedChat ?? undefined)
				? quotedChat
				: quoted.key.fromMe
					? userJid // TODO: Add support for LIDs
					: quoted.participant || quoted.key.participant || quoted.key.remoteJid

		let quotedMsg = normalizeMessageContent(quoted.message)!
		const msgType = getContentType(quotedMsg)!
		// strip any redundant properties
		quotedMsg = proto.Message.create({ [msgType]: quotedMsg[msgType] })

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

		const contextInfo: proto.IContextInfo =
			('contextInfo' in innerMessage[key]! && innerMessage[key]?.contextInfo) || {}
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

		if (contextInfo && innerMessage[key]) {
			/* @ts-ignore */
			innerMessage[key].contextInfo = contextInfo
		}
	}

	if (
		// if we want to send a disappearing message
		!!options?.ephemeralExpiration &&
		// and it's not a protocol message -- delete, toggle disappear message
		key !== 'protocolMessage' &&
		// already not converted to disappearing message
		key !== 'ephemeralMessage' &&
		// newsletters don't support ephemeral messages
		!isJidNewsletter(jid)
	) {
		/* @ts-ignore */
		innerMessage[key].contextInfo = {
			...((innerMessage[key] as any).contextInfo || {}),
			expiration: options.ephemeralExpiration || WA_DEFAULT_EPHEMERAL
			//ephemeralSettingTimestamp: options.ephemeralOptions.eph_setting_ts?.toString()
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

export const generateWAMessage = async (jid: string, content: AnyMessageContent, options: MessageGenerationOptions) => {
	// ensure msg ID is with every log
	options.logger = options?.logger?.child({ msgId: options.messageId })
	// Pass jid in the options to generateWAMessageContent
	return generateWAMessageFromContent(jid, await generateWAMessageContent(content, { ...options, jid }), options)
}

/** Get the key to access the true type of content */
export const getContentType = (content: proto.IMessage | undefined) => {
	if (content) {
		const keys = Object.keys(content)
		const key = keys.find(k => (k === 'conversation' || k.includes('Message')) && k !== 'senderKeyDistributionMessage')
		return key as keyof typeof content
	}
}

/**
 * Normalizes ephemeral, view once messages to regular message content
 * Eg. image messages in ephemeral messages, in view once messages etc.
 * @param content
 * @returns
 */
export const normalizeMessageContent = (content: WAMessageContent | null | undefined): WAMessageContent | undefined => {
	if (!content) {
		return undefined
	}

	// bounded to prevent an infinite loop; the deepest stack generation produces is
	// group status, view once, ephemeral, spoiler, lottie and audio sticker (six deep),
	// so the bound leaves headroom for wrappers a received message may add around it
	for (let i = 0; i < 10; i++) {
		const inner = getFutureProofMessage(content)
		if (!inner) {
			break
		}

		content = inner.message
	}

	return content!
}

function getFutureProofMessage(message: WAMessageContent | null | undefined) {
	return (
		message?.ephemeralMessage ||
		message?.viewOnceMessage ||
		message?.documentWithCaptionMessage ||
		message?.viewOnceMessageV2 ||
		message?.viewOnceMessageV2Extension ||
		message?.editedMessage ||
		message?.associatedChildMessage ||
		message?.pollCreationOptionImageMessage ||
		message?.groupStatusMessage ||
		message?.groupStatusMessageV2 ||
		message?.spoilerMessage ||
		message?.lottieStickerMessage ||
		message?.questionMessage ||
		message?.questionReplyMessage ||
		// sound stickers: a stickerMessage carrying an audioMessage, wrapped so older clients skip it
		message?.audioStickerMessage
	)
}

/**
 * Extract the true message content from a message
 * Eg. extracts the inner message from a disappearing message/view once message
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
 * Returns the device predicted by message ID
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

/** Upserts a receipt in the message */
export const updateMessageWithReceipt = (msg: Pick<WAMessage, 'userReceipt'>, receipt: MessageUserReceipt) => {
	msg.userReceipt = msg.userReceipt || []
	const recp = msg.userReceipt.find(m => m.userJid === receipt.userJid)
	if (recp) {
		Object.assign(recp, receipt)
	} else {
		msg.userReceipt.push(receipt)
	}
}

/** Update the message with a new reaction */
export const updateMessageWithReaction = (msg: Pick<WAMessage, 'reactions'>, reaction: proto.IReaction) => {
	const authorID = getKeyAuthor(reaction.key)

	const reactions = (msg.reactions || []).filter(r => getKeyAuthor(r.key) !== authorID)
	reaction.text = reaction.text || ''
	reactions.push(reaction)
	msg.reactions = reactions
}

/** Update the message with a new poll update */
export const updateMessageWithPollUpdate = (msg: Pick<WAMessage, 'pollUpdates'>, update: proto.IPollUpdate) => {
	const authorID = getKeyAuthor(update.pollUpdateMessageKey)

	const reactions = (msg.pollUpdates || []).filter(r => getKeyAuthor(r.pollUpdateMessageKey) !== authorID)
	if (update.vote?.selectedOptions?.length) {
		reactions.push(update)
	}

	msg.pollUpdates = reactions
}

/** Update the message with a new event response */
export const updateMessageWithEventResponse = (
	msg: Pick<WAMessage, 'eventResponses'>,
	update: proto.IEventResponse
) => {
	const authorID = getKeyAuthor(update.eventResponseMessageKey)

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
 * @returns A list of options & their voters
 */
export function getAggregateVotesInPollMessage(
	{ message, pollUpdates }: Pick<WAMessage, 'pollUpdates' | 'message'>,
	meId?: string
) {
	const opts =
		message?.pollCreationMessage?.options ||
		message?.pollCreationMessageV2?.options ||
		message?.pollCreationMessageV3?.options ||
		message?.pollCreationMessageV5?.options ||
		message?.pollCreationMessageV6?.options ||
		[]
	const voteHashMap = opts.reduce(
		(acc, opt) => {
			const hash = sha256(Buffer.from(opt.optionName || '')).toString()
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
			const hash = option.toString()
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

/** Given a list of message keys, aggregates them by chat & sender. Useful for sending read receipts in bulk */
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

type DownloadMediaMessageContext = {
	reuploadRequest: (msg: WAMessage) => Promise<WAMessage>
	logger: ILogger
}

const REUPLOAD_REQUIRED_STATUS = [410, 404]

/**
 * Downloads the given message. Throws an error if it's not a media message
 */
export const downloadMediaMessage = async <Type extends 'buffer' | 'stream'>(
	message: WAMessage,
	type: Type,
	options: MediaDownloadOptions,
	ctx?: DownloadMediaMessageContext
) => {
	const result = await downloadMsg().catch(async error => {
		// the media fetch throws a Boom, which carries the HTTP status on output.statusCode
		const status = error?.output?.statusCode ?? error?.status
		if (ctx && typeof status === 'number' && REUPLOAD_REQUIRED_STATUS.includes(status)) {
			ctx.logger.info({ key: message.key }, 'sending reupload media request...')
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
		} else if (!media || typeof media !== 'object' || (!('url' in media) && !('thumbnailDirectPath' in media))) {
			throw new Boom(`"${contentType}" message is not a media message`)
		} else if ('thumbnailDirectPath' in media && !('url' in media)) {
			download = {
				directPath: media.thumbnailDirectPath,
				mediaKey: media.mediaKey
			}
			mediaType = 'thumbnail-link'
		} else {
			download = media
		}

		const stream = await downloadContentFromMessage(download, mediaType, options)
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

/** Checks whether the given message is a media message; if it is returns the inner content */
export const assertMediaContent = (content: proto.IMessage | null | undefined) => {
	content = extractMessageContent(content)
	const mediaContent =
		content?.documentMessage ||
		content?.imageMessage ||
		content?.videoMessage ||
		content?.audioMessage ||
		content?.stickerMessage
	if (!mediaContent) {
		throw new Boom('given message is not a media message', { statusCode: 400, data: content })
	}

	return mediaContent
}
