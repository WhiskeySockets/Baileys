import { Boom } from '@hapi/boom'
import { promises as fs } from 'fs'
import type { proto } from 'protococktail'
import type { MessageContentGenerationOptions, WAMediaUpload } from '../Types'
import { getImageProcessingLibrary, turnUpright } from './media-image'
import { readChunks } from './media-stream'
import { encryptedStream } from './messages-media'

/** the longest side of the preview, in pixels (WAWebMediaConstants.DOC_THUMB_MAX_EDGE) */
const MAX_PREVIEW_EDGE = 480
/** the thumbnail inside the message is made smaller until it fits (MICRO_THUMBNAIL_MAX_FILE_SIZE_BYTES) */
const MAX_INLINE_BYTES = 1300
const INLINE_EDGES = [64, 48, 32, 16, 8]
/** the longest side of a thumbnail that has no larger version, in pixels. As wide as that of a link preview */
const THUMBNAIL_EDGE = 192
/** the largest image that is read, as for the images of a sticker pack */
const MAX_SOURCE_BYTES = 16 * 1024 * 1024
/** the document doesn't wait longer than this for its preview */
const PREVIEW_TIMEOUT_MS = 30_000
/** how long an upload that was given up on keeps its file, as it may be about to open it */
const ABANDONED_FILE_MS = 1000

/** These describe the larger version of `jpegThumbnail` */
export const largeThumbnailFields = [
	'thumbnailDirectPath',
	'thumbnailSha256',
	'thumbnailEncSha256',
	'thumbnailWidth',
	'thumbnailHeight'
] as const

type DocumentPreview = Pick<proto.Message.IDocumentMessage, 'jpegThumbnail' | (typeof largeThumbnailFields)[number]>

/** Makes a JPEG whose longest side is at most `edge`. A smaller image keeps its size */
const fitInside = async (image: Buffer, edge: number) => {
	const lib = await getImageProcessingLibrary()
	if ('sharp' in lib && typeof lib.sharp?.default === 'function') {
		const { data, info } = await turnUpright(lib.sharp.default(image))
			.resize({ width: edge, height: edge, fit: 'inside', withoutEnlargement: true })
			.jpeg({ quality: 50 })
			.toBuffer({ resolveWithObject: true })
		return { data, width: info.width, height: info.height }
	}

	if ('jimp' in lib && typeof lib.jimp?.Jimp === 'function') {
		const jimp = await lib.jimp.Jimp.read(image)
		const scale = edge / Math.max(jimp.width, jimp.height)
		if (scale < 1) {
			const w = Math.max(1, Math.round(jimp.width * scale))
			const h = Math.max(1, Math.round(jimp.height * scale))
			jimp.resize({ w, h, mode: lib.jimp.ResizeStrategy.BILINEAR })
		}

		return { data: await jimp.getBuffer('image/jpeg', { quality: 50 }), width: jimp.width, height: jimp.height }
	}

	throw new Boom('No image processing library available')
}

const makeInlineThumbnail = async (image: Buffer) => {
	for (const edge of INLINE_EDGES) {
		const { data } = await fitInside(image, edge)
		if (data.length <= MAX_INLINE_BYTES) {
			return data
		}
	}

	throw new Boom('the thumbnail of the document is too large')
}

const readImage = async (
	image: WAMediaUpload,
	options: MessageContentGenerationOptions['options'],
	signal: AbortSignal
) => {
	const chunks: Buffer[] = []
	for await (const chunk of readChunks(image, { ...options, signal }, MAX_SOURCE_BYTES)) {
		chunks.push(chunk)
	}

	return Buffer.concat(chunks)
}

const prepareDocumentPreview = async (
	image: WAMediaUpload,
	mediaKey: Buffer<ArrayBuffer> | undefined,
	{ upload, logger, options, mediaUploadTimeoutMs }: MessageContentGenerationOptions,
	signal: AbortSignal
): Promise<DocumentPreview> => {
	const source = await readImage(image, options, signal)
	const { data, width, height } = await fitInside(source, MAX_PREVIEW_EDGE)
	const jpegThumbnail = await makeInlineThumbnail(data)
	if (!mediaKey) {
		return { jpegThumbnail }
	}

	signal.throwIfAborted()
	const { encFilePath, fileSha256, fileEncSha256 } = await encryptedStream(data, 'thumbnail-document', {
		logger,
		mediaKey
	})
	try {
		signal.throwIfAborted()
		// an upload can't be stopped, and may never end; the file is removed all the same
		const abandoned = new Promise<never>((_, reject) => {
			signal.addEventListener('abort', () => setTimeout(() => reject(signal.reason), ABANDONED_FILE_MS), { once: true })
		})
		const { directPath } = await Promise.race([
			abandoned,
			// called later, so `abandoned` is always handled, also when `upload` throws right away
			Promise.resolve().then(() =>
				upload(encFilePath, {
					fileEncSha256B64: fileEncSha256.toString('base64'),
					mediaType: 'thumbnail-document',
					timeoutMs: mediaUploadTimeoutMs ?? PREVIEW_TIMEOUT_MS
				})
			)
		])
		if (!directPath) {
			throw new Boom('the upload of the document preview returned no directPath', { statusCode: 500 })
		}

		return {
			jpegThumbnail,
			thumbnailDirectPath: directPath,
			thumbnailSha256: fileSha256,
			thumbnailEncSha256: fileEncSha256,
			thumbnailWidth: width,
			thumbnailHeight: height
		}
	} finally {
		await fs.unlink(encFilePath).catch(err => logger?.warn({ err }, 'failed to remove tmp file'))
	}
}

const startPreview = (
	prepare: (signal: AbortSignal) => Promise<DocumentPreview>,
	options: MessageContentGenerationOptions,
	name: string
) => {
	const controller = new AbortController()
	const { signal } = controller
	const callerSignal = options.options?.signal
	const abortWithCaller = () => controller.abort(callerSignal?.reason)
	const timer = setTimeout(
		() => controller.abort(new Boom(`the ${name} took too long`, { statusCode: 408 })),
		PREVIEW_TIMEOUT_MS
	)
	// an upload or a decoder that hangs can't be stopped, but the document doesn't wait for it
	const aborted = new Promise<never>((_, reject) => {
		signal.addEventListener('abort', () => reject(signal.reason), { once: true })
	})
	if (callerSignal?.aborted) {
		abortWithCaller()
	} else {
		callerSignal?.addEventListener('abort', abortWithCaller, { once: true })
	}

	let isCancelled = false
	const result = Promise.race([aborted, prepare(signal)])
		.catch(err => {
			if (!isCancelled) {
				options.logger?.warn({ err }, `failed to prepare the ${name}`)
			}

			return undefined
		})
		.finally(() => {
			clearTimeout(timer)
			callerSignal?.removeEventListener('abort', abortWithCaller)
		})
	return {
		result,
		cancel: () => {
			isCancelled = true
			controller.abort()
		}
	}
}

/**
 * Starts to make the two previews WA Web sends with a PDF (WAWebDocumentUploadEnrichment,
 * WAWebMediaUploadMediaWithPrep): a tiny one inside the message and a larger one that is uploaded, encrypted with
 * the media key of the document. Without a media key, as in channels, only the tiny one is made.
 *
 * @returns `result`, which never rejects and is `undefined` if there is no preview after 30 seconds or it failed, and
 * `cancel`, for when the document itself could not be sent
 */
export const startDocumentPreview = (
	image: WAMediaUpload,
	mediaKey: Buffer<ArrayBuffer> | undefined,
	options: MessageContentGenerationOptions
) => startPreview(signal => prepareDocumentPreview(image, mediaKey, options, signal), options, 'preview of a document')

/**
 * Makes the JPEG for a `jpegThumbnail` that nothing larger goes with, such as the one of a location.
 *
 * @returns the thumbnail, or `undefined` if it took over 30 seconds or failed
 */
export const makeThumbnail = async (image: WAMediaUpload, options: MessageContentGenerationOptions) => {
	const { result } = startPreview(
		async signal => {
			const { data } = await fitInside(await readImage(image, options.options, signal), THUMBNAIL_EDGE)
			return { jpegThumbnail: data }
		},
		options,
		'thumbnail'
	)
	return (await result)?.jpegThumbnail
}
