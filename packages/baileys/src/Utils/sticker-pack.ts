import { Boom } from '@hapi/boom'
import { randomUUID } from 'crypto'
import { promises as fs } from 'fs'
import type { proto } from 'protococktail'
import type { MessageContentGenerationOptions, StickerPackOptions, WAMediaUpload } from '../Types'
import { isJidNewsletter } from '../WABinary'
import { sha256 } from './crypto'
import { unixTimestampSeconds } from './generics'
import { getImageProcessingLibrary, turnUpright } from './media-image'
import { encryptedStream, getStream, isAnimatedWebp } from './messages-media'
import { addStickerPackSoundExif, canCarryStickerSound, readStickerPackSound } from './sticker-sound'

/** WA Web: WAWebStickerPackLimits.MAX_STICKERS_PER_PACK */
export const MAX_STICKERS_PER_PACK = 60
/** WA Web drops a pack with more emojis than this (WAWebParseStickerPackMessageProto: 3 per sticker) */
export const MAX_STICKER_PACK_EMOJIS = MAX_STICKERS_PER_PACK * 3
/** largest file WA Web unpacks from the pack's ZIP (WAWebMediaBoundedUnzip.STICKER_PACK_ZIP_LIMITS.maxEntryBytes) */
export const MAX_STICKER_PACK_ENTRY_BYTES = 1024 * 1024
/** the limits WA Web unpacks a sticker pack with (WAWebMediaBoundedUnzip.STICKER_PACK_ZIP_LIMITS) */
export const MAX_STICKER_PACK_ARCHIVE_BYTES = 64 * 1024 * 1024
export const MAX_STICKER_PACK_UNPACKED_BYTES = 61 * 1024 * 1024

/** largest non-WebP image Baileys reads to convert into a sticker or the tray icon */
export const MAX_STICKER_PACK_SOURCE_BYTES = 16 * 1024 * 1024

/** WA Web draws its pack preview as a 2x2 grid of the first stickers (WAWebStickerPackConstants) */
const PREVIEW_SIZE = 600
const PREVIEW_CELL = 250
const PREVIEW_PADDING = 25
const PREVIEW_GAP = 50
const PREVIEW_GRID_COUNT = 4

// Not in WA Web's bundle: the size of the tray icon comes from what WhatsApp for Android
// was reported to accept in WhiskeySockets/Baileys#1561.
const TRAY_ICON_SIZE = 252
/** stickers converted from other formats get WhatsApp's usual sticker size */
const STICKER_SIZE = 512

const PACK_ID_REGEX = /^[A-Za-z0-9._-]{1,128}$/
const TRANSPARENT = { r: 0, g: 0, b: 0, alpha: 0 }

export const isWebp = (buffer: Buffer) =>
	buffer.length >= 12 && buffer.toString('latin1', 0, 4) === 'RIFF' && buffer.toString('latin1', 8, 12) === 'WEBP'

const isPng = (buffer: Buffer) =>
	buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))

type ImageLibrary = Awaited<ReturnType<typeof getImageProcessingLibrary>>

const loadImageLibrary = async (): Promise<ImageLibrary | undefined> =>
	getImageProcessingLibrary().catch(() => undefined)

const getSharp = (lib: ImageLibrary | undefined) =>
	lib && 'sharp' in lib && typeof lib.sharp?.default === 'function' ? lib.sharp.default : undefined

/**
 * Reads an input, stopping as soon as it passes `maxBytes`, or `maxWebpBytes` for a WebP.
 * A WebP sticker is sent unchanged, so it can stop at the 1 MB sticker limit.
 */
const readMedia = async (
	label: string,
	media: WAMediaUpload,
	options: MessageContentGenerationOptions,
	maxBytes: number,
	maxWebpBytes = maxBytes
) => {
	const { stream } = await getStream(media, options.options)
	const chunks: Buffer[] = []
	let length = 0
	let limit = maxBytes
	let sniffed = false
	try {
		for await (const chunk of stream) {
			const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
			chunks.push(buffer)
			length += buffer.length
			if (!sniffed && length >= 12) {
				sniffed = true
				if (isWebp(Buffer.concat(chunks).subarray(0, 12))) {
					limit = Math.min(limit, maxWebpBytes)
				}
			}

			if (length > limit) {
				throw new Boom(`${label} is over ${limit} bytes; at most ${limit / (1024 * 1024)} MB is read`, {
					statusCode: 400
				})
			}
		}
	} finally {
		stream.destroy()
	}

	return Buffer.concat(chunks, length)
}

let crcTable: Uint32Array | undefined

const crc32 = (data: Uint8Array) => {
	if (!crcTable) {
		crcTable = new Uint32Array(256)
		for (let n = 0; n < 256; n++) {
			let c = n
			for (let k = 0; k < 8; k++) {
				c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
			}

			crcTable[n] = c >>> 0
		}
	}

	let crc = 0xffffffff
	for (const byte of data) {
		crc = crcTable[(crc ^ byte) & 0xff]! ^ (crc >>> 8)
	}

	return (crc ^ 0xffffffff) >>> 0
}

/** 1980-01-01, the earliest MS-DOS date a ZIP entry can carry */
const DOS_DATE = (1 << 5) | 1

/**
 * Builds a ZIP with every entry stored (not deflated): WebP and PNG files are already compressed.
 * Stays inside what WA Web's WAWebMediaBoundedUnzip accepts: no ZIP64, no data descriptors,
 * no encryption flag and unique entry names.
 */
export const buildStoredZip = (entries: { name: string; data: Buffer }[]) => {
	const locals: Buffer[] = []
	const centrals: Buffer[] = []
	const names = new Set<string>()
	let offset = 0

	for (const { name, data } of entries) {
		if (names.has(name)) {
			throw new Boom(`duplicate ZIP entry "${name}"`, { statusCode: 400 })
		}

		names.add(name)
		const nameBytes = Buffer.from(name, 'utf8')
		const crc = crc32(data)

		const local = Buffer.alloc(30)
		local.writeUInt32LE(0x04034b50, 0)
		local.writeUInt16LE(20, 4)
		local.writeUInt16LE(0, 6)
		local.writeUInt16LE(0, 8)
		local.writeUInt16LE(0, 10)
		local.writeUInt16LE(DOS_DATE, 12)
		local.writeUInt32LE(crc, 14)
		local.writeUInt32LE(data.length, 18)
		local.writeUInt32LE(data.length, 22)
		local.writeUInt16LE(nameBytes.length, 26)
		local.writeUInt16LE(0, 28)

		const central = Buffer.alloc(46)
		central.writeUInt32LE(0x02014b50, 0)
		central.writeUInt16LE(20, 4)
		central.writeUInt16LE(20, 6)
		central.writeUInt16LE(0, 8)
		central.writeUInt16LE(0, 10)
		central.writeUInt16LE(0, 12)
		central.writeUInt16LE(DOS_DATE, 14)
		central.writeUInt32LE(crc, 16)
		central.writeUInt32LE(data.length, 20)
		central.writeUInt32LE(data.length, 24)
		central.writeUInt16LE(nameBytes.length, 28)
		central.writeUInt32LE(offset, 42)

		locals.push(local, nameBytes, data)
		centrals.push(central, nameBytes)
		offset += local.length + nameBytes.length + data.length
	}

	const centralDirectory = Buffer.concat(centrals)
	const end = Buffer.alloc(22)
	end.writeUInt32LE(0x06054b50, 0)
	end.writeUInt16LE(entries.length, 8)
	end.writeUInt16LE(entries.length, 10)
	end.writeUInt32LE(centralDirectory.length, 12)
	end.writeUInt32LE(offset, 16)

	return Buffer.concat([...locals, centralDirectory, end])
}

const toStickerWebp = async (data: Buffer, index: number, lib: ImageLibrary | undefined) => {
	if (isWebp(data)) {
		// kept byte for byte, so animation and EXIF sticker metadata survive
		return data
	}

	const sharp = getSharp(lib)
	if (!sharp) {
		throw new Boom(`sticker ${index} is not a WebP image; install sharp to convert other formats`, {
			statusCode: 400
		})
	}

	try {
		return await turnUpright(sharp(data, { animated: true }))
			.resize(STICKER_SIZE, STICKER_SIZE, { fit: 'contain', background: TRANSPARENT })
			.webp()
			.toBuffer()
	} catch (error) {
		throw new Boom(`sticker ${index} could not be read as an image`, { statusCode: 400, data: error })
	}
}

const toTrayIcon = async (cover: Buffer, lib: ImageLibrary | undefined) => {
	const sharp = getSharp(lib)
	if (sharp) {
		return turnUpright(sharp(cover))
			.resize(TRAY_ICON_SIZE, TRAY_ICON_SIZE, { fit: 'contain', background: TRANSPARENT })
			.png()
			.toBuffer()
	}

	if (lib && 'jimp' in lib && typeof lib.jimp?.Jimp === 'function') {
		try {
			const image = await lib.jimp.Jimp.read(cover)
			return await image.contain({ w: TRAY_ICON_SIZE, h: TRAY_ICON_SIZE }).getBuffer('image/png')
		} catch (error) {
			if (!isPng(cover)) {
				throw new Boom('the sticker pack cover could not be read as an image', { statusCode: 400, data: error })
			}
		}
	}

	if (isPng(cover)) {
		return cover
	}

	throw new Boom('the sticker pack cover must be a PNG unless sharp or jimp is installed', { statusCode: 400 })
}

/** The 2x2 grid WA Web draws itself when a pack comes without a thumbnail (WAWebStickerPackUtils) */
const renderPreview = async (stickers: Buffer[], lib: ImageLibrary | undefined) => {
	const sharp = getSharp(lib)
	const [first] = stickers
	if (!sharp || !first) {
		return undefined
	}

	if (stickers.length < PREVIEW_GRID_COUNT) {
		return sharp(first).resize(PREVIEW_SIZE, PREVIEW_SIZE, { fit: 'contain', background: TRANSPARENT }).png().toBuffer()
	}

	const cells = await Promise.all(
		stickers.slice(0, PREVIEW_GRID_COUNT).map(async (sticker, index) => ({
			input: await sharp(sticker)
				.resize(PREVIEW_CELL, PREVIEW_CELL, { fit: 'contain', background: TRANSPARENT })
				.png()
				.toBuffer(),
			left: PREVIEW_PADDING + (index % 2) * (PREVIEW_CELL + PREVIEW_GAP),
			top: PREVIEW_PADDING + Math.floor(index / 2) * (PREVIEW_CELL + PREVIEW_GAP)
		}))
	)

	return sharp({ create: { width: PREVIEW_SIZE, height: PREVIEW_SIZE, channels: 4, background: TRANSPARENT } })
		.composite(cells)
		.png()
		.toBuffer()
}

const validate = (pack: StickerPackOptions, jid: string | undefined) => {
	if (jid && isJidNewsletter(jid)) {
		throw new Boom('sticker packs cannot be sent to channels', { statusCode: 400 })
	}

	if (typeof pack.name !== 'string' || !pack.name.trim()) {
		throw new Boom('a sticker pack needs a name', { statusCode: 400 })
	}

	if (typeof pack.publisher !== 'string' || !pack.publisher.trim()) {
		throw new Boom('a sticker pack needs a publisher', { statusCode: 400 })
	}

	if (!pack.cover) {
		throw new Boom('a sticker pack needs a cover', { statusCode: 400 })
	}

	if (!Array.isArray(pack.stickers) || !pack.stickers.length) {
		throw new Boom('a sticker pack needs at least one sticker', { statusCode: 400 })
	}

	if (pack.stickers.length > MAX_STICKERS_PER_PACK) {
		throw new Boom(`a sticker pack holds at most ${MAX_STICKERS_PER_PACK} stickers, got ${pack.stickers.length}`, {
			statusCode: 400
		})
	}

	const emojis = pack.stickers.reduce((total, sticker) => total + (sticker.emojis?.length ?? 0), 0)
	if (emojis > MAX_STICKER_PACK_EMOJIS) {
		throw new Boom(`a sticker pack holds at most ${MAX_STICKER_PACK_EMOJIS} emojis in total, got ${emojis}`, {
			statusCode: 400
		})
	}

	if (pack.packId !== undefined && !PACK_ID_REGEX.test(pack.packId)) {
		throw new Boom('packId may only use letters, digits, ".", "_" and "-", up to 128 characters', {
			statusCode: 400
		})
	}
}

/** Zips, encrypts and uploads a sticker pack, and returns the `stickerPackMessage` that points at it */
export const prepareStickerPackMessage = async (
	pack: StickerPackOptions,
	options: MessageContentGenerationOptions
): Promise<proto.Message.IStickerPackMessage> => {
	validate(pack, options.jid)
	if (pack.stickers?.some(sticker => sticker.audio) && !canCarryStickerSound(options.jid)) {
		throw new Boom('Sticker packs with audio cannot be sent to channels, statuses or bots', { statusCode: 400 })
	}

	const { logger } = options
	const lib = await loadImageLibrary()

	const stickerPackId = pack.packId ?? randomUUID()
	const coverData = await readMedia('the sticker pack cover', pack.cover, options, MAX_STICKER_PACK_SOURCE_BYTES)
	// one sticker at a time, so only its source is held while it is converted
	const webps: Buffer[] = []
	const sounds: ({ name: string; data: Buffer; audio: proto.Message.StickerPackMessage.Sticker.IAudio } | undefined)[] =
		[]
	for (const [index, sticker] of pack.stickers.entries()) {
		const data = await readMedia(
			`sticker ${index}`,
			sticker.data,
			options,
			MAX_STICKER_PACK_SOURCE_BYTES,
			MAX_STICKER_PACK_ENTRY_BYTES
		)
		let webp = await toStickerWebp(data, index, lib)
		let sound: (typeof sounds)[number]
		if (sticker.audio) {
			const { audio, mimetype } = await readStickerPackSound(sticker.audio, options.options)
			const hash = sha256(audio)
			const name = `${hash.toString('base64').replace(/\//g, '-')}.${mimetype === 'audio/mp4' ? 'm4a' : 'opus'}`
			sound = { name, data: audio, audio: { fileName: name, fileSha256: hash, mimetype } }
			webp = addStickerPackSoundExif(webp, {
				'sticker-pack-id': stickerPackId,
				'sticker-pack-name': pack.name,
				'sticker-pack-publisher': pack.publisher,
				emojis: sticker.emojis?.length ? sticker.emojis : ['🔊'],
				'sound-sha256': hash.toString('base64')
			})
		}

		webps.push(webp)
		sounds.push(sound)
	}

	const fileNames = new Map<string, number>()
	const stickers = webps.map((webp, index): proto.Message.StickerPackMessage.ISticker => {
		if (webp.length > MAX_STICKER_PACK_ENTRY_BYTES) {
			throw new Boom(`sticker ${index} is ${webp.length} bytes; WhatsApp takes at most 1 MB per sticker`, {
				statusCode: 400
			})
		}

		// WA Web only needs each name to match a ZIP entry; this form is what WhatsApp for Android
		// was reported to accept in WhiskeySockets/Baileys#1561
		const fileName = `${sha256(webp).toString('base64').replace(/\//g, '-')}.webp`
		const duplicateOf = fileNames.get(fileName)
		if (duplicateOf !== undefined) {
			throw new Boom(`sticker ${index} is the same image as sticker ${duplicateOf}`, { statusCode: 400 })
		}

		fileNames.set(fileName, index)
		const { emojis, accessibilityLabel } = pack.stickers[index]!
		return {
			fileName,
			isAnimated: isAnimatedWebp(webp),
			emojis: emojis ?? [],
			...(accessibilityLabel ? { accessibilityLabel } : {}),
			mimetype: 'image/webp',
			...(sounds[index] ? { audio: sounds[index].audio } : {})
		}
	})

	const trayIconFileName = `${stickerPackId}.png`
	const trayIcon = await toTrayIcon(coverData, lib)
	if (trayIcon.length > MAX_STICKER_PACK_ENTRY_BYTES) {
		throw new Boom('the sticker pack cover is larger than 1 MB', { statusCode: 400 })
	}

	// stickers can share one sound file; the ZIP holds it once
	const soundFiles = new Map(sounds.flatMap(sound => (sound ? [[sound.name, sound.data] as const] : [])))
	const unpackedBytes =
		webps.reduce((total, webp) => total + webp.length, trayIcon.length) +
		[...soundFiles.values()].reduce((total, sound) => total + sound.length, 0)
	if (unpackedBytes > MAX_STICKER_PACK_UNPACKED_BYTES) {
		throw new Boom('the sticker pack is larger than 61 MB unpacked, which WhatsApp will not take', {
			statusCode: 400
		})
	}

	const zip = buildStoredZip([
		...stickers.map((sticker, index) => ({ name: sticker.fileName!, data: webps[index]! })),
		...[...soundFiles].map(([name, data]) => ({ name, data })),
		{ name: trayIconFileName, data: trayIcon }
	])
	if (zip.length > MAX_STICKER_PACK_ARCHIVE_BYTES) {
		throw new Boom('the sticker pack archive is larger than 64 MB, which WhatsApp will not take', {
			statusCode: 400
		})
	}

	const preview = await renderPreview(webps, lib).catch(error => {
		logger?.warn({ err: error }, 'failed to render sticker pack preview')
		return undefined
	})

	const packUpload = await encryptedStream(zip, 'sticker-pack', { logger, opts: options.options })
	const previewUpload = preview
		? await encryptedStream(preview, 'thumbnail-sticker-pack', {
				logger,
				opts: options.options,
				// WA Web downloads the thumbnail with the pack's own media key (WAWebMediaDownloadMmsThumbnail)
				mediaKey: packUpload.mediaKey
			}).catch(async error => {
				await fs.unlink(packUpload.encFilePath).catch(() => {})
				throw error
			})
		: undefined

	try {
		const [packResult, previewResult] = await Promise.all([
			options.upload(packUpload.encFilePath, {
				fileEncSha256B64: packUpload.fileEncSha256.toString('base64'),
				mediaType: 'sticker-pack',
				timeoutMs: options.mediaUploadTimeoutMs
			}),
			previewUpload &&
				options.upload(previewUpload.encFilePath, {
					fileEncSha256B64: previewUpload.fileEncSha256.toString('base64'),
					mediaType: 'thumbnail-sticker-pack',
					timeoutMs: options.mediaUploadTimeoutMs
				})
		])
		logger?.debug({ stickerPackId, stickers: stickers.length }, 'uploaded sticker pack')
		if (!packResult.directPath) {
			throw new Boom('the sticker pack upload returned no directPath', { statusCode: 500 })
		}

		const thumbnailDirectPath = previewResult?.directPath
		if (previewResult && !thumbnailDirectPath) {
			logger?.warn({ stickerPackId }, 'sticker pack preview upload returned no directPath, sending without it')
		}

		// the fields WA Web fills in WAWebGenerateStickerPackMessageProto
		return {
			stickerPackId,
			name: pack.name,
			publisher: pack.publisher,
			stickers,
			fileLength: packUpload.fileLength,
			fileSha256: packUpload.fileSha256,
			fileEncSha256: packUpload.fileEncSha256,
			mediaKey: packUpload.mediaKey,
			directPath: packResult.directPath,
			mediaKeyTimestamp: unixTimestampSeconds(),
			...(pack.description ? { packDescription: pack.description } : {}),
			trayIconFileName,
			...(previewUpload && thumbnailDirectPath
				? {
						thumbnailDirectPath,
						thumbnailSha256: previewUpload.fileSha256,
						thumbnailEncSha256: previewUpload.fileEncSha256
					}
				: {}),
			// shown as the pack's file size (WAWebStickerPackInfoDetailsDrawerModal)
			stickerPackSize: zip.length
		}
	} finally {
		await Promise.all(
			[packUpload.encFilePath, previewUpload?.encFilePath].map(
				path => path && fs.unlink(path).catch(err => logger?.warn({ err }, 'failed to remove tmp file'))
			)
		)
	}
}
