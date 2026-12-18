import { Boom } from '@hapi/boom'
import { createHash } from 'crypto'
import { promises as fs } from 'fs'
import { proto } from 'protococktail'
import type { MediaType } from '../Defaults'
import type { MessageContentGenerationOptions, StickerPackOptions, WAMediaUpload } from '../Types'
import { isJidNewsletter } from '../WABinary'
import { generateMessageIDV2, unixTimestampSeconds } from './generics'
import { convertImageToWebp } from './media-image'
import {
	encryptedStream,
	generateProfilePicture,
	getRawMediaUploadData,
	getStream,
	isAnimatedWebp,
	toBuffer
} from './messages-media'
import { registerNewsletterMediaHandle } from './newsletter-media'

const MAX_STICKERS = 60
const MAX_STICKER_BYTES = 1024 * 1024
const STICKER_SIZE = 512
const THUMBNAIL_SIZE = 252

const CRC32_TABLE = (() => {
	const table = new Uint32Array(256)
	for (let n = 0; n < 256; n++) {
		let c = n
		for (let k = 0; k < 8; k++) {
			c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
		}

		table[n] = c >>> 0
	}

	return table
})()

const crc32 = (buffer: Buffer) => {
	let crc = 0xffffffff
	for (const byte of buffer) {
		crc = CRC32_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8)
	}

	return (crc ^ 0xffffffff) >>> 0
}

type ZipEntry = { name: string; data: Buffer }

/** A ZIP archive with stored (uncompressed) entries; sticker WebPs do not compress further. */
const createStoredZip = (entries: ZipEntry[]): Buffer => {
	const localParts: Buffer[] = []
	const centralParts: Buffer[] = []
	let offset = 0
	for (const entry of entries) {
		const name = Buffer.from(entry.name, 'utf8')
		const crc = crc32(entry.data)
		const local = Buffer.alloc(30)
		local.writeUInt32LE(0x04034b50, 0)
		local.writeUInt16LE(20, 4)
		local.writeUInt16LE(0x0800, 6)
		local.writeUInt16LE(0, 8)
		// a fixed DOS date (1980-01-01) keeps the archive bytes deterministic for the same stickers
		local.writeUInt16LE(0, 10)
		local.writeUInt16LE(0x21, 12)
		local.writeUInt32LE(crc, 14)
		local.writeUInt32LE(entry.data.length, 18)
		local.writeUInt32LE(entry.data.length, 22)
		local.writeUInt16LE(name.length, 26)
		local.writeUInt16LE(0, 28)
		localParts.push(local, name, entry.data)

		const central = Buffer.alloc(46)
		central.writeUInt32LE(0x02014b50, 0)
		central.writeUInt16LE(20, 4)
		central.writeUInt16LE(20, 6)
		central.writeUInt16LE(0x0800, 8)
		central.writeUInt16LE(0, 10)
		central.writeUInt16LE(0, 12)
		central.writeUInt16LE(0x21, 14)
		central.writeUInt32LE(crc, 16)
		central.writeUInt32LE(entry.data.length, 20)
		central.writeUInt32LE(entry.data.length, 24)
		central.writeUInt16LE(name.length, 28)
		central.writeUInt32LE(offset, 42)
		centralParts.push(central, name)

		offset += local.length + name.length + entry.data.length
	}

	const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0)
	const end = Buffer.alloc(22)
	end.writeUInt32LE(0x06054b50, 0)
	end.writeUInt16LE(entries.length, 8)
	end.writeUInt16LE(entries.length, 10)
	end.writeUInt32LE(centralSize, 12)
	end.writeUInt32LE(offset, 16)
	return Buffer.concat([...localParts, ...centralParts, end])
}

const isWebp = (buffer: Buffer) =>
	buffer.length >= 12 && buffer.toString('latin1', 0, 4) === 'RIFF' && buffer.toString('latin1', 8, 12) === 'WEBP'

const readMedia = async (media: WAMediaUpload, options: MessageContentGenerationOptions): Promise<Buffer> => {
	const { stream } = await getStream(media, options.options)
	const buffer = await toBuffer(stream)
	if (!buffer.length) {
		throw new Boom('Sticker pack media is empty', { statusCode: 400 })
	}

	return buffer
}

const toStickerWebp = async (buffer: Buffer, isLottie: boolean): Promise<Buffer> => {
	// an existing WebP keeps its animation; converting it would keep only the first frame
	if (isWebp(buffer) || isLottie) {
		return buffer
	}

	return convertImageToWebp(buffer, STICKER_SIZE, STICKER_SIZE)
}

type UploadedPackMedia = {
	directPath: string
	fileSha256: Buffer
	fileEncSha256?: Buffer
	fileLength: number
	mediaKey?: Buffer
	handle?: string
}

/** Uploads pack bytes the way other media goes up: encrypted for chats, raw for newsletters. */
const uploadPackMedia = async (
	buffer: Buffer,
	mediaType: MediaType,
	options: MessageContentGenerationOptions,
	mediaKey?: Buffer
): Promise<UploadedPackMedia> => {
	const logger = options.logger
	if (options.jid && isJidNewsletter(options.jid)) {
		const { filePath, fileSha256, fileLength } = await getRawMediaUploadData(buffer, mediaType, logger)
		try {
			const upload = await options.upload(filePath, {
				fileEncSha256B64: fileSha256.toString('base64'),
				mediaType,
				timeoutMs: options.mediaUploadTimeoutMs,
				newsletter: true
			})
			return { directPath: upload.directPath, fileSha256, fileLength, handle: upload.handle }
		} finally {
			await fs.unlink(filePath).catch(err => logger?.warn({ err }, 'failed to remove temporary sticker pack media'))
		}
	}

	const encrypted = await encryptedStream(buffer, mediaType, { logger, opts: options.options, mediaKey })
	try {
		const upload = await options.upload(encrypted.encFilePath, {
			fileEncSha256B64: encrypted.fileEncSha256.toString('base64'),
			mediaType,
			timeoutMs: options.mediaUploadTimeoutMs
		})
		return {
			directPath: upload.directPath,
			fileSha256: encrypted.fileSha256,
			fileEncSha256: encrypted.fileEncSha256,
			fileLength: encrypted.fileLength,
			mediaKey: encrypted.mediaKey
		}
	} finally {
		await fs
			.unlink(encrypted.encFilePath)
			.catch(err => logger?.warn({ err }, 'failed to remove temporary sticker pack media'))
		if (encrypted.originalFilePath) {
			await fs.unlink(encrypted.originalFilePath).catch(() => undefined)
		}
	}
}

export const prepareStickerPackMessage = async (
	stickerPack: StickerPackOptions,
	options: MessageContentGenerationOptions
): Promise<proto.IMessage> => {
	if (!stickerPack?.cover) {
		throw new Boom('A sticker pack needs a cover image', { statusCode: 400 })
	}

	if (!stickerPack.stickers?.length) {
		throw new Boom('A sticker pack needs at least one sticker', { statusCode: 400 })
	}

	if (stickerPack.stickers.length > MAX_STICKERS) {
		throw new Boom(`A sticker pack holds at most ${MAX_STICKERS} stickers`, { statusCode: 400 })
	}

	const stickerPackId = generateMessageIDV2()
	const trayIconFileName = `${stickerPackId}.webp`
	const coverWebp = await toStickerWebp(await readMedia(stickerPack.cover, options), false)

	const stickers: proto.Message.StickerPackMessage.ISticker[] = []
	const entries: ZipEntry[] = [{ name: trayIconFileName, data: coverWebp }]
	const zippedNames = new Set([trayIconFileName])
	for (const sticker of stickerPack.stickers) {
		if (!sticker?.data) {
			throw new Boom('Every sticker in a sticker pack needs data', { statusCode: 400 })
		}

		const webp = await toStickerWebp(await readMedia(sticker.data, options), !!sticker.isLottie)
		if (webp.length > MAX_STICKER_BYTES) {
			throw new Boom('A sticker in a sticker pack is at most 1 MB', { statusCode: 400 })
		}

		const fileName = `${createHash('sha256').update(webp).digest('base64').replace(/\//g, '-')}.webp`
		if (!zippedNames.has(fileName)) {
			zippedNames.add(fileName)
			entries.push({ name: fileName, data: webp })
		}

		stickers.push({
			fileName,
			mimetype: 'image/webp',
			isAnimated: isAnimatedWebp(webp),
			isLottie: !!sticker.isLottie,
			emojis: sticker.emojis?.length ? sticker.emojis : ['✨'],
			...(sticker.accessibilityLabel ? { accessibilityLabel: sticker.accessibilityLabel } : {})
		})
	}

	const zip = createStoredZip(entries)
	const uploaded = await uploadPackMedia(zip, 'sticker-pack', options)

	const stickerPackMessage: proto.Message.IStickerPackMessage = {
		stickerPackId,
		name: stickerPack.name ?? '',
		publisher: stickerPack.publisher ?? '',
		packDescription: stickerPack.description ?? '',
		stickerPackOrigin: proto.Message.StickerPackMessage.StickerPackOrigin.USER_CREATED,
		stickerPackSize: zip.length,
		stickers,
		trayIconFileName,
		imageDataHash: createHash('sha256').update(coverWebp).digest('base64'),
		directPath: uploaded.directPath,
		fileSha256: uploaded.fileSha256,
		fileLength: uploaded.fileLength,
		...(uploaded.fileEncSha256 ? { fileEncSha256: uploaded.fileEncSha256 } : {}),
		...(uploaded.mediaKey
			? { mediaKey: uploaded.mediaKey, mediaKeyTimestamp: unixTimestampSeconds() }
			: {})
	}

	// the thumbnail is a preview only; the pack itself is already uploaded, so a
	// thumbnail failure must not fail the message
	try {
		const { img } = await generateProfilePicture(coverWebp, { width: THUMBNAIL_SIZE, height: THUMBNAIL_SIZE })
		const thumbnail = await uploadPackMedia(img, 'thumbnail-sticker-pack', options, uploaded.mediaKey)
		stickerPackMessage.thumbnailDirectPath = thumbnail.directPath
		stickerPackMessage.thumbnailSha256 = thumbnail.fileSha256
		if (thumbnail.fileEncSha256) {
			stickerPackMessage.thumbnailEncSha256 = thumbnail.fileEncSha256
		}

		stickerPackMessage.thumbnailWidth = THUMBNAIL_SIZE
		stickerPackMessage.thumbnailHeight = THUMBNAIL_SIZE
	} catch (error) {
		options.logger?.warn({ err: error }, 'failed to upload sticker pack thumbnail')
	}

	if (uploaded.handle) {
		registerNewsletterMediaHandle(stickerPackMessage, uploaded.handle)
	}

	return { stickerPackMessage }
}
