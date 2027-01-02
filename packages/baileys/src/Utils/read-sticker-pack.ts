import { Boom } from '@hapi/boom'
import type { proto } from 'protococktail'
import { promisify } from 'util'
import { inflateRaw } from 'zlib'
import { isAnimatedWebp } from './messages-media'
import {
	isWebp,
	MAX_STICKER_PACK_ARCHIVE_BYTES,
	MAX_STICKER_PACK_EMOJIS,
	MAX_STICKER_PACK_ENTRY_BYTES,
	MAX_STICKER_PACK_UNPACKED_BYTES,
	MAX_STICKERS_PER_PACK
} from './sticker-pack'

const inflate = promisify(inflateRaw)

/** the limits WA Web unpacks a sticker pack with (WAWebMediaBoundedUnzip.STICKER_PACK_ZIP_LIMITS) */
const MAX_ENTRIES = 128

/** the sounds in a pack, which are not stickers (WAWebStickerPackSoundEntries) */
const SOUND_FILE = /\.(?:opus|ogg|m4a|mp4)$/i

/** One sticker of a pack you received. */
export type ReceivedStickerPackSticker = {
	/** The image. WebP, unless `isLottie` is set. */
	data: Buffer
	/** What kind of file `data` is, for example `'image/webp'`. */
	mimetype: string
	/** The emojis the sticker stands for. */
	emojis: string[]
	/** What the sticker shows, for screen readers. */
	accessibilityLabel?: string
	/** Whether the sticker moves. */
	isAnimated: boolean
	/** Whether the sticker is a Lottie animation. Such a sticker can't be sent in a pack of your own. */
	isLottie: boolean
}

/** A sticker pack you received, unpacked. */
export type ReceivedStickerPack = {
	/** The ID of the pack. */
	packId?: string
	/** The pack's name. */
	name: string
	/** Who made the pack. */
	publisher: string
	/** The pack's description. */
	description?: string
	/** The pack's tray icon, if the archive has it. */
	cover?: Buffer
	/** The stickers, in the order of the pack. */
	stickers: ReceivedStickerPackSticker[]
}

const invalid = (reason: string, data?: unknown) =>
	new Boom(`the sticker pack could not be read: ${reason}`, { statusCode: 400, data })

type ZipEntry = { name: string; isDeflated: boolean; start: number; end: number; size: number }

/** Where the directory of the ZIP ends. A comment of up to 64 KiB can follow it */
const findDirectoryEnd = (zip: Buffer) => {
	const last = zip.length - 22
	for (let offset = last; offset >= Math.max(0, last - 0xffff); offset--) {
		if (zip.readUInt32LE(offset) === 0x06054b50 && offset + 22 + zip.readUInt16LE(offset + 20) === zip.length) {
			return offset
		}
	}

	throw invalid('it is not a ZIP file')
}

/** Where a file ends that has its sizes after its content. They must repeat those of the directory entry */
const readDataDescriptor = (zip: Buffer, start: number, entry: number, directoryStart: number) => {
	const fields = start + 4 <= directoryStart && zip.readUInt32LE(start) === 0x08074b50 ? start + 4 : start
	// the checksum and the two sizes
	const end = fields + 12
	if (end > directoryStart || !zip.subarray(fields, end).equals(zip.subarray(entry + 16, entry + 28))) {
		throw invalid('the headers of a file in it do not match')
	}

	return end
}

/**
 * Lists the files of a ZIP and checks them like WA Web does (WAWebMediaBoundedUnzip), before anything is
 * unpacked: no ZIP64, encryption, repeated names, files that overlap, or headers that contradict each other.
 */
const listZipEntries = (zip: Buffer) => {
	const directoryEnd = findDirectoryEnd(zip)
	const count = zip.readUInt16LE(directoryEnd + 10)
	const directoryStart = zip.readUInt32LE(directoryEnd + 16)
	if (
		zip.readUInt32LE(directoryEnd + 4) !== 0 ||
		zip.readUInt16LE(directoryEnd + 8) !== count ||
		directoryStart + zip.readUInt32LE(directoryEnd + 12) !== directoryEnd
	) {
		throw invalid('its ZIP directory is not supported')
	}

	if (count > MAX_ENTRIES) {
		throw invalid(`it holds more than ${MAX_ENTRIES} files`)
	}

	const entries: ZipEntry[] = []
	const ranges: { start: number; end: number }[] = []
	const names = new Set<string>()
	let unpackedBytes = 0
	let offset = directoryStart
	for (let i = 0; i < count; i++) {
		const flags = zip.readUInt16LE(offset + 8)
		const method = zip.readUInt16LE(offset + 10)
		const packedSize = zip.readUInt32LE(offset + 20)
		const size = zip.readUInt32LE(offset + 24)
		const nameLength = zip.readUInt16LE(offset + 28)
		const local = zip.readUInt32LE(offset + 42)
		const nameBytes = zip.subarray(offset + 46, offset + 46 + nameLength)
		// only the compression level, a data descriptor (0x08) and UTF-8 names (0x800) are allowed
		if (
			zip.readUInt32LE(offset) !== 0x02014b50 ||
			(flags & ~0x80e) !== 0 ||
			// a file that starts on another disk
			zip.readUInt16LE(offset + 34) !== 0 ||
			(method !== 0 && method !== 8) ||
			(method === 0 && packedSize !== size)
		) {
			throw invalid('a file in it is not supported')
		}

		const name = nameBytes.toString(flags & 0x800 ? 'utf8' : 'latin1')
		if (names.has(name)) {
			throw invalid('two files in it have the same name')
		}

		names.add(name)
		unpackedBytes += size
		if (size > MAX_STICKER_PACK_ENTRY_BYTES || unpackedBytes > MAX_STICKER_PACK_UNPACKED_BYTES) {
			throw invalid('its files are too large')
		}

		const localFlags = zip.readUInt16LE(local + 6)
		const hasDescriptor = !!(localFlags & 0x08)
		const start = local + 30 + nameLength + zip.readUInt16LE(local + 28)
		const end = start + packedSize
		if (
			zip.readUInt32LE(local) !== 0x04034b50 ||
			(localFlags & ~0x08) !== (flags & ~0x08) ||
			zip.readUInt16LE(local + 8) !== method ||
			zip.readUInt16LE(local + 26) !== nameLength ||
			// ZIP64
			zip.readUInt32LE(local + 18) === 0xffffffff ||
			zip.readUInt32LE(local + 22) === 0xffffffff ||
			!zip.subarray(local + 30, local + 30 + nameLength).equals(nameBytes) ||
			(!hasDescriptor && (zip.readUInt32LE(local + 18) !== packedSize || zip.readUInt32LE(local + 22) !== size)) ||
			end > directoryStart
		) {
			throw invalid('the headers of a file in it do not match')
		}

		ranges.push({ start: local, end: hasDescriptor ? readDataDescriptor(zip, end, offset, directoryStart) : end })
		entries.push({ name, isDeflated: method === 8, start, end, size })
		offset += 46 + nameLength + zip.readUInt16LE(offset + 30) + zip.readUInt16LE(offset + 32)
	}

	ranges.sort((a, b) => a.start - b.start)
	if (offset !== directoryEnd || ranges.some(({ start }, i) => i > 0 && start < ranges[i - 1]!.end)) {
		throw invalid('its files overlap')
	}

	return entries
}

const unzip = async (zip: Buffer) => {
	let entries: ZipEntry[]
	try {
		entries = listZipEntries(zip)
	} catch (error) {
		// reading at an offset outside of the file throws a RangeError
		throw error instanceof Boom ? error : invalid('its ZIP headers are damaged', error)
	}

	const files = new Map<string, Buffer>()
	for (const { name, isDeflated, start, end, size } of entries) {
		const packed = zip.subarray(start, end)
		// a copy, so keeping one sticker doesn't keep the whole archive in memory
		const data = isDeflated
			? await inflate(packed, { maxOutputLength: Math.max(size, 1) }).catch(error => {
					throw invalid('a file in it is damaged', error)
				})
			: Buffer.from(packed)
		if (data.length !== size) {
			throw invalid('a file in it is damaged')
		}

		files.set(name, data)
	}

	return files
}

/**
 * Unpacks a sticker pack you received. Everything stays in memory, and the limits are those of WhatsApp Web:
 * 60 stickers of at most 1 MB each.
 *
 * @param archive - the file of the message, from `downloadMediaMessage()`
 * @param message - the `stickerPackMessage`
 * @returns the pack. To send it as `stickerPack`, it has to meet the rules for a pack of your own
 * @throws `Boom` 400 if the archive can't be unpacked, holds no stickers or is over a limit
 * @example
 * ```ts
 * const content = normalizeMessageContent(msg.message)
 * if (content?.stickerPackMessage) {
 * 	const archive = await sock.downloadMediaMessage(msg, 'buffer', {})
 * 	const pack = await readStickerPack(archive, content.stickerPackMessage)
 * 	console.log(pack.name, pack.stickers.length)
 * }
 * ```
 */
export const readStickerPack = async (
	archive: Buffer,
	message: proto.Message.IStickerPackMessage
): Promise<ReceivedStickerPack> => {
	const listed = message.stickers ?? []
	const emojis = listed.reduce((total, sticker) => total + (sticker.emojis?.length ?? 0), 0)
	if (listed.length > MAX_STICKERS_PER_PACK || emojis > MAX_STICKER_PACK_EMOJIS) {
		throw invalid('it has too many stickers or emojis')
	}

	if (archive.length > MAX_STICKER_PACK_ARCHIVE_BYTES) {
		throw invalid('it is too large')
	}

	const files = await unzip(archive)
	const cover = message.trayIconFileName ? files.get(message.trayIconFileName) : undefined

	const others = new Set(files.keys())
	for (const name of [
		message.trayIconFileName,
		...listed.flatMap(({ fileName, audio }) => [fileName, audio?.fileName])
	]) {
		others.delete(name ?? '')
	}

	const candidates = [
		...listed,
		// WA Web takes any file the message doesn't list for a WebP sticker (WAWebStickerPackUtils), so check that it is one
		...[...others]
			.filter(name => !name.endsWith('/') && !SOUND_FILE.test(name) && isWebp(files.get(name)!))
			.map(fileName => ({ fileName }))
	]
	const stickers = candidates.flatMap(
		(sticker: proto.Message.StickerPackMessage.ISticker): ReceivedStickerPackSticker[] => {
			const data = files.get(sticker.fileName ?? '')
			return data
				? [
						{
							data,
							mimetype: sticker.mimetype || 'image/webp',
							emojis: sticker.emojis ?? [],
							...(sticker.accessibilityLabel ? { accessibilityLabel: sticker.accessibilityLabel } : {}),
							isAnimated: sticker.isAnimated || isAnimatedWebp(data),
							isLottie: !!sticker.isLottie
						}
					]
				: []
		}
	)
	if (!stickers.length) {
		throw invalid('it has no stickers')
	}

	// the listed ones come first, so only images the message doesn't list are left out
	stickers.splice(MAX_STICKERS_PER_PACK)

	return {
		...(message.stickerPackId ? { packId: message.stickerPackId } : {}),
		name: message.name ?? '',
		publisher: message.publisher ?? '',
		...(message.packDescription ? { description: message.packDescription } : {}),
		...(cover ? { cover } : {}),
		stickers
	}
}
