import { Boom } from '@hapi/boom'
import { promises as fs } from 'fs'
import type { proto } from 'protococktail'
import type { MessageContentGenerationOptions, WAMediaUpload } from '../Types'
import { encryptedStream, extractImageThumb, getStream, toBuffer } from './messages-media'

/** the longest side of the preview, in pixels (WAWebMediaConstants.DOC_THUMB_MAX_EDGE) */
const MAX_PREVIEW_EDGE = 480

type DocumentPreview = Pick<
	proto.Message.IDocumentMessage,
	| 'jpegThumbnail'
	| 'thumbnailDirectPath'
	| 'thumbnailSha256'
	| 'thumbnailEncSha256'
	| 'thumbnailWidth'
	| 'thumbnailHeight'
>

/**
 * Makes the two previews WA Web sends with a PDF (WAWebDocumentUploadEnrichment, WAWebMediaUploadMediaWithPrep):
 * a tiny one inside the message and a larger one that is uploaded, encrypted with the media key of the document.
 * Without a media key, as in channels, only the tiny one is made.
 */
export const prepareDocumentPreview = async (
	image: WAMediaUpload,
	mediaKey: Buffer<ArrayBuffer> | undefined,
	{ upload, logger, options, mediaUploadTimeoutMs }: MessageContentGenerationOptions
): Promise<DocumentPreview> => {
	const source = Buffer.isBuffer(image) ? image : await toBuffer((await getStream(image, options)).stream)
	const { buffer: jpegThumbnail, original } = await extractImageThumb(source)
	if (!mediaKey) {
		return { jpegThumbnail }
	}

	const scale = Math.min(1, MAX_PREVIEW_EDGE / Math.max(original.width, original.height))
	const thumbnailWidth = Math.max(1, Math.round(original.width * scale))
	const { buffer: preview } = await extractImageThumb(source, thumbnailWidth)
	const { encFilePath, fileSha256, fileEncSha256 } = await encryptedStream(preview, 'thumbnail-document', {
		logger,
		mediaKey
	})
	try {
		const { directPath } = await upload(encFilePath, {
			fileEncSha256B64: fileEncSha256.toString('base64'),
			mediaType: 'thumbnail-document',
			timeoutMs: mediaUploadTimeoutMs
		})
		if (!directPath) {
			throw new Boom('the upload of the document preview returned no directPath', { statusCode: 500 })
		}

		return {
			jpegThumbnail,
			thumbnailDirectPath: directPath,
			thumbnailSha256: fileSha256,
			thumbnailEncSha256: fileEncSha256,
			thumbnailWidth,
			thumbnailHeight: Math.max(1, Math.round((original.height * thumbnailWidth) / original.width))
		}
	} finally {
		await fs.unlink(encFilePath).catch(err => logger?.warn({ err }, 'failed to remove tmp file'))
	}
}
