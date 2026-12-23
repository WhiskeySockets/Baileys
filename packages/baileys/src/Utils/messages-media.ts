import { Boom } from '@hapi/boom'
import { execFile } from 'child_process'
import * as Crypto from 'crypto'
import { once } from 'events'
import { createReadStream, createWriteStream, promises as fs, WriteStream } from 'fs'
import type { Agent } from 'https'
import { tmpdir } from 'os'
import { join } from 'path'
import { proto } from 'protococktail'
import { pipeline, Readable, Transform } from 'stream'
import { finished } from 'stream/promises'
import { URL } from 'url'
import {
	DEFAULT_ORIGIN,
	MEDIA_HKDF_INFO_OVERRIDES,
	MEDIA_HKDF_KEY_MAPPING,
	MEDIA_PATH_MAP,
	type MediaType
} from '../Defaults'
import type {
	BaileysEventMap,
	DownloadableMessage,
	MediaConnInfo,
	MediaDecryptionKeyInfo,
	MessageType,
	SocketConfig,
	WAGenericMediaMessage,
	WAMediaUpload,
	WAMediaUploadFunction,
	WAMessageContent,
	WAMessageKey
} from '../Types'
import { type BinaryNode, getBinaryNodeChild, getBinaryNodeChildBuffer, jidNormalizedUser } from '../WABinary'
import {
	bufferSource,
	type ByteSource,
	fileSource,
	newMp4BoxBudget,
	readAudioDuration,
	readAudioMimetype,
	readMp4BoxData,
	readMp4Boxes,
	readMp4TimedHeader,
	readMp4TrackDuration
} from './audio-duration'
import { aesDecryptGCM, aesEncryptGCM, hkdf } from './crypto'
import { delay, generateMessageIDV2 } from './generics'
import { headersForRedirect, toHeaderRecord } from './headers'
import {
	assertUsableAgent,
	assertUsableDispatcher,
	discardRawBody,
	httpFetch,
	isFetchDispatcher,
	isSanitizedRequestFailure,
	REDIRECT_STATUSES,
	requestWithAgent,
	requestWithDispatcher
} from './http-request'
import type { ILogger } from './logger'
import { isPrivateUploadHostname, isValidUploadHostname, normalizeUploadHostname } from './media-host'
import { getImageProcessingLibrary } from './media-image'
import { createFirstFrameSidecar, createScansSidecar, createStreamingSidecar } from './media-sidecar'

const getTmpFilesDirectory = () => tmpdir()

/**
 * Gives the text WhatsApp uses to make a file's keys.
 *
 * @param type - the kind of media
 * @returns the text, for example `'WhatsApp Image Keys'`
 */
export const hkdfInfoKey = (type: MediaType) => {
	if (typeof type !== 'string' || !Object.prototype.hasOwnProperty.call(MEDIA_HKDF_KEY_MAPPING, type)) {
		throw new Boom('Unknown media type', { statusCode: 400 })
	}

	const override = MEDIA_HKDF_INFO_OVERRIDES[type]
	if (override) {
		return override
	}

	const hkdfInfo = MEDIA_HKDF_KEY_MAPPING[type]
	return `WhatsApp ${hkdfInfo} Keys`
}

/**
 * Saves a file to a temporary folder without encrypting it, as channels need.
 *
 * @param media - the file
 * @param mediaType - the kind of media
 * @param rawLogger - gets debug messages
 * @returns the path, hash and size. Delete the file when you are done
 */
export const getRawMediaUploadData = async (media: WAMediaUpload, mediaType: MediaType, rawLogger?: ILogger) => {
	if (typeof mediaType !== 'string' || !Object.prototype.hasOwnProperty.call(MEDIA_HKDF_KEY_MAPPING, mediaType)) {
		throw new Boom('Unknown media type', { statusCode: 400 })
	}

	const logger = safeUploadLogger(rawLogger)
	const { stream } = await getStream(media)
	logger?.debug('got stream for raw upload')

	const hasher = Crypto.createHash('sha256')
	const filePath = join(tmpdir(), mediaType + generateMessageIDV2())
	// unencrypted, so only this user may read it; 'wx' refuses a
	// pre-planted file or symlink at the random name
	const fileWriteStream = createWriteStream(filePath, { mode: 0o600, flags: 'wx' })
	// only a file this stream actually opened may be unlinked below:
	// on EEXIST the name was pre-planted and is not ours to delete
	let fileCreated = false
	fileWriteStream.on('open', () => {
		fileCreated = true
	})
	// a write can fail while we wait for the next chunk, and the source may not give one for a long time
	const fileFailed = new Promise<never>((_, reject) => fileWriteStream.on('error', reject))
	fileFailed.catch(() => {})

	let fileLength = 0
	const copyChunks = async () => {
		for await (const chunk of stream) {
			// a caller-supplied Readable can yield strings or other byte views;
			// counting, hashing and writing all work on bytes
			const data = Buffer.isBuffer(chunk)
				? chunk
				: ArrayBuffer.isView(chunk)
					? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
					: Buffer.from(chunk)
			fileLength += data.length
			hasher.update(data)
			if (fileWriteStream.errored) {
				throw fileWriteStream.errored
			}

			if (!fileWriteStream.write(data)) {
				await once(fileWriteStream, 'drain')
			}
		}

		fileWriteStream.end()
		await finished(fileWriteStream)
	}

	try {
		await Promise.race([copyChunks(), fileFailed])
		stream.destroy()
		const fileSha256 = hasher.digest()
		logger?.debug('hashed data for raw upload')
		return {
			filePath: filePath,
			fileSha256,
			fileLength
		}
	} catch (error) {
		fileWriteStream.destroy()
		stream.destroy()
		// unlink only once the file is closed: a still-opening stream
		// could otherwise create it after the unlink and leak it
		if (!fileWriteStream.closed) {
			await once(fileWriteStream, 'close').catch(() => {})
		}

		try {
			if (fileCreated) {
				await fs.unlink(filePath)
			}
		} catch {
			//
		}

		throw error
	}
}

/**
 * Makes the keys that encrypt a file from its `mediaKey`.
 *
 * @param buffer - the media key, as bytes or base64
 * @param mediaType - the kind of media
 * @returns the keys
 * @throws `Boom` if there is no media key
 */
export async function getMediaKeys(
	buffer: Uint8Array | string | null | undefined,
	mediaType: MediaType
): Promise<MediaDecryptionKeyInfo> {
	if (!buffer) {
		throw new Boom('Cannot derive from empty media key')
	}

	if (typeof buffer === 'string') {
		buffer = Buffer.from(buffer.replace('data:;base64,', ''), 'base64')
	}

	// expand using HKDF to 112 bytes, also pass in the relevant app info
	const expandedMediaKey = hkdf(buffer, 112, { info: hkdfInfoKey(mediaType) })
	return {
		iv: expandedMediaKey.slice(0, 16),
		cipherKey: expandedMediaKey.slice(16, 48),
		macKey: expandedMediaKey.slice(48, 80)
	}
}

/** Extracts video thumb using FFMPEG */
const extractVideoThumb = async (
	path: string,
	destPath: string,
	time: string,
	size: { width: number; height: number }
) =>
	new Promise<void>((resolve, reject) => {
		const args = [
			'-ss',
			time,
			'-i',
			path,
			'-y',
			'-vf',
			`scale=${size.width}:-1`,
			'-vframes',
			'1',
			'-f',
			'image2',
			destPath
		]
		execFile('ffmpeg', args, err => {
			if (err) {
				reject(err)
			} else {
				resolve()
			}
		})
	})

/** WebP header bytes needed to tell whether the file is animated */
const WEBP_ANIMATION_HEADER_LENGTH = 21

/**
 * Tells whether a WebP image moves. Checks it like WhatsApp Web (`WAWebWebp.isAnimatedWebp`).
 *
 * @param buffer - the start of the image
 * @returns whether it is an animated WebP
 */
export const isAnimatedWebp = (buffer: Buffer) =>
	buffer.length >= WEBP_ANIMATION_HEADER_LENGTH &&
	buffer.toString('latin1', 0, 4) === 'RIFF' &&
	buffer.toString('latin1', 8, 12) === 'WEBP' &&
	buffer.toString('latin1', 12, 16) === 'VP8X' &&
	(buffer[20]! & 0x02) !== 0

/**
 * Tells whether a WebP file moves. Reads only its start.
 *
 * @param filePath - the file
 * @returns whether it is an animated WebP
 */
export const isAnimatedWebpFile = async (filePath: string) => {
	const file = await fs.open(filePath, 'r')
	try {
		const header = Buffer.alloc(WEBP_ANIMATION_HEADER_LENGTH)
		const { bytesRead } = await file.read(header, 0, header.length, 0)
		return isAnimatedWebp(header.subarray(0, bytesRead))
	} finally {
		await file.close()
	}
}

/**
 * Makes a small JPEG of an image. Needs `sharp` or `jimp`.
 *
 * @param bufferOrFilePath - the image
 * @param width - its new width, in pixels
 * @returns the JPEG, and the size of the original
 */
export const extractImageThumb = async (bufferOrFilePath: Readable | Buffer | string, width = 32) => {
	// TODO: Move entirely to sharp, removing jimp as it supports readable streams
	// This will have positive speed and performance impacts as well as minimizing RAM usage.
	if (bufferOrFilePath instanceof Readable) {
		bufferOrFilePath = await toBuffer(bufferOrFilePath)
	}

	const lib = await getImageProcessingLibrary()
	if ('sharp' in lib && typeof lib.sharp?.default === 'function') {
		const img = lib.sharp.default(bufferOrFilePath)
		const dimensions = await img.metadata()

		const buffer = await img.resize(width).jpeg({ quality: 50 }).toBuffer()
		return {
			buffer,
			original: {
				width: dimensions.width,
				height: dimensions.height
			}
		}
	} else if ('jimp' in lib && typeof lib.jimp?.Jimp === 'function') {
		const jimp = await (lib.jimp.Jimp as any).read(bufferOrFilePath)
		const dimensions = {
			width: jimp.width,
			height: jimp.height
		}
		const buffer = await jimp
			.resize({ w: width, mode: lib.jimp.ResizeStrategy.BILINEAR })
			.getBuffer('image/jpeg', { quality: 50 })
		return {
			buffer,
			original: dimensions
		}
	} else {
		throw new Boom('No image processing library available')
	}
}

/**
 * Makes base64 safe to use in a link.
 *
 * @param b64 - the base64
 * @returns the text for the link
 */
export const encodeBase64EncodedStringForUpload = (b64: string) =>
	encodeURIComponent(b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/\=+$/, ''))

/**
 * Cuts and scales an image for a profile picture. Needs `sharp` or `jimp`.
 *
 * @param mediaUpload - the image
 * @param dimensions - the new size; 640×640 by default
 * @returns the JPEG
 */
export const generateProfilePicture = async (
	mediaUpload: WAMediaUpload,
	dimensions?: { width: number; height: number }
) => {
	let buffer: Buffer

	const { width: w = 640, height: h = 640 } = dimensions || {}

	if (Buffer.isBuffer(mediaUpload)) {
		buffer = mediaUpload
	} else {
		// Use getStream to handle all WAMediaUpload types (Buffer, Stream, URL)
		const { stream } = await getStream(mediaUpload)
		// Convert the resulting stream to a buffer
		buffer = await toBuffer(stream)
	}

	const lib = await getImageProcessingLibrary()
	let img: Promise<Buffer>
	if ('sharp' in lib && typeof lib.sharp?.default === 'function') {
		img = lib.sharp
			.default(buffer)
			.resize(w, h)
			.jpeg({
				quality: 50
			})
			.toBuffer()
	} else if ('jimp' in lib && typeof lib.jimp?.Jimp === 'function') {
		const jimp = await (lib.jimp.Jimp as any).read(buffer)
		const min = Math.min(jimp.width, jimp.height)
		const cropped = jimp.crop({ x: 0, y: 0, w: min, h: min })

		img = cropped.resize({ w, h, mode: lib.jimp.ResizeStrategy.BILINEAR }).getBuffer('image/jpeg', { quality: 50 })
	} else {
		throw new Boom('No image processing library available')
	}

	return {
		img: await img
	}
}

/**
 * Gives the SHA-256 hash of a message's file.
 *
 * @param message - the content
 * @returns the hash as base64, or `undefined` if there is none
 */
export const mediaMessageSHA256B64 = (message: WAMessageContent) => {
	const media = Object.values(message)[0] as WAGenericMediaMessage
	return media?.fileSha256 && Buffer.from(media.fileSha256).toString('base64')
}

/** a stream longer than this is not read to the end, and its duration is reported as unknown */
const MAX_AUDIO_STREAM_BYTES = 64 * 1024 * 1024

/** parse errors from malformed input mean "unknown duration"; I/O errors still reach the caller */
const readAudioDurationSafely = async (source: ByteSource) => {
	try {
		return await readAudioDuration(source)
	} catch (error) {
		if (error instanceof RangeError) {
			return undefined
		}

		throw error
	}
}

/**
 * Tells what kind of audio a file is, from its first bytes.
 *
 * @param filePath - the file
 * @returns the MIME type, or `undefined` if WhatsApp doesn't take it as audio
 */
export const getAudioMimetype = async (filePath: string) => {
	const file = await fs.open(filePath, 'r')
	try {
		return await readAudioMimetype(await fileSource(file))
	} finally {
		await file.close()
	}
}

/**
 * Reads the duration in seconds of an Ogg (Opus, Vorbis, FLAC, Speex), MP4/M4A, MP3, AAC (ADTS), WAV, AMR or FLAC file
 * from its headers, without decoding it. A file path is read in place, only the parts that are needed;
 * a stream is buffered, and if it runs past 64 MiB it is not read further and the result is undefined.
 * Returns undefined for other formats & files whose duration can't be read.
 *
 * @param buffer - the audio: its bytes, its path or a stream
 * @returns the seconds, or `undefined`
 */
export async function getAudioDuration(buffer: Buffer | string | Readable): Promise<number | undefined> {
	if (Buffer.isBuffer(buffer)) {
		return readAudioDurationSafely(bufferSource(buffer))
	}

	if (typeof buffer === 'string') {
		const file = await fs.open(buffer, 'r')
		try {
			return await readAudioDurationSafely(await fileSource(file))
		} finally {
			await file.close()
		}
	}

	const chunks: Buffer[] = []
	let length = 0
	for await (const chunk of buffer) {
		const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
		length += data.length
		if (length > MAX_AUDIO_STREAM_BYTES) {
			// leaving the loop early destroys the stream
			return undefined
		}

		chunks.push(data)
	}

	return readAudioDurationSafely(bufferSource(Buffer.concat(chunks)))
}

/**
 * Makes the waveform that voice notes show. Needs `audio-decode`.
 * Based on https://github.com/wppconnect-team/wa-js/blob/main/src/chat/functions/prepareAudioWaveform.ts
 *
 * @param buffer - the audio: its bytes, its path or a stream
 * @param logger - gets a debug message when it fails
 * @returns 64 values from 0 to 100, or `undefined` if it failed
 */
export async function getAudioWaveform(buffer: Buffer | string | Readable, logger?: ILogger) {
	try {
		// @ts-ignore
		const { default: decoder } = await import('audio-decode')
		let audioData: Buffer
		if (Buffer.isBuffer(buffer)) {
			audioData = buffer
		} else if (typeof buffer === 'string') {
			const rStream = createReadStream(buffer)
			audioData = await toBuffer(rStream)
		} else {
			audioData = await toBuffer(buffer)
		}

		// audio-decode 2.x returns an AudioBuffer; 3.x and later return { channelData, sampleRate }
		// it reads the whole ArrayBuffer behind a view, so pass a copy that starts at the audio:
		// a Buffer can be a slice of Node's shared pool, with other bytes in front of it
		const decoded: { getChannelData?: (channel: number) => Float32Array; channelData?: Float32Array[] } = await decoder(
			new Uint8Array(audioData)
		)
		const rawData =
			typeof decoded?.getChannelData === 'function' ? decoded.getChannelData(0) : decoded?.channelData?.[0]
		if (!rawData?.length) {
			throw new Error('decoded audio has no channel data')
		}

		const samples = 64 // Number of samples we want to have in our final data set
		const blockSize = Math.floor(rawData.length / samples) // the number of samples in each subdivision
		const filteredData: number[] = []
		for (let i = 0; i < samples; i++) {
			const blockStart = blockSize * i // the location of the first sample in the block
			let sum = 0
			for (let j = 0; j < blockSize; j++) {
				sum = sum + Math.abs(rawData[blockStart + j]!) // find the sum of all the samples in the block
			}

			filteredData.push(sum / blockSize) // divide the sum by the block size to get the average
		}

		// This guarantees that the largest data point will be set to 1, and the rest of the data will scale proportionally.
		const multiplier = Math.pow(Math.max(...filteredData), -1)
		const normalizedData = filteredData.map(n => n * multiplier)

		// Generate waveform like WhatsApp
		const waveform = new Uint8Array(normalizedData.map(n => Math.floor(100 * n)))

		return waveform
	} catch (e) {
		safeUploadLogger(logger)?.debug({ errorName: uploadErrorName(e) }, 'Failed to generate waveform')
	}
}

/**
 * Turns bytes into a stream.
 *
 * @param buffer - the bytes
 * @returns the stream
 */
export const toReadable = (buffer: Buffer) => {
	const readable = new Readable({ read: () => {} })
	readable.push(buffer)
	readable.push(null)
	return readable
}

/**
 * Reads a stream to the end.
 *
 * @param stream - the stream
 * @returns all of its bytes
 */
export const toBuffer = async (stream: Readable) => {
	const chunks: Buffer[] = []
	for await (const chunk of stream) {
		chunks.push(chunk)
	}

	stream.destroy()
	return Buffer.concat(chunks)
}

/**
 * Opens a file to send as a stream.
 *
 * @param item - its bytes, its path or link, or a stream
 * @param opts - options for the request. `maxContentLength` isn't checked here
 * @returns the stream, and where it comes from in `type`
 */
export const getStream = async (item: WAMediaUpload, opts?: RequestInit & { maxContentLength?: number }) => {
	if (Buffer.isBuffer(item)) {
		return { stream: toReadable(item), type: 'buffer' } as const
	}

	// read once: a mutating getter must not validate one source and
	// stream another
	let itemStream: unknown
	let itemUrl: unknown
	try {
		itemStream = 'stream' in item ? item.stream : undefined
		itemUrl = itemStream === undefined ? (item as { url?: unknown }).url : undefined
	} catch (error) {
		throw safeTerminalUploadError(error, '')
	}

	if (itemStream !== undefined) {
		let isReadable = false
		try {
			isReadable = itemStream instanceof Readable
		} catch {}

		if (!isReadable) {
			throw safeTerminalUploadError(new Error('invalid'), '')
		}

		return { stream: itemStream as Readable, type: 'readable' } as const
	}

	let urlStr: string
	try {
		if (typeof itemUrl !== 'string' && !(itemUrl instanceof URL)) {
			throw new Error('invalid')
		}

		urlStr = itemUrl.toString()
		if (typeof urlStr !== 'string') {
			throw new Error('invalid')
		}
	} catch (error) {
		throw safeTerminalUploadError(error, '')
	}

	if (urlStr.startsWith('data:')) {
		const buffer = Buffer.from(urlStr.split(',')[1]!, 'base64')
		return { stream: toReadable(buffer), type: 'buffer' } as const
	}

	if (urlStr.startsWith('http://') || urlStr.startsWith('https://')) {
		return { stream: await getHttpStream(urlStr, opts), type: 'remote' } as const
	}

	let fileStream: Readable
	try {
		fileStream = createReadStream(urlStr)
	} catch (error) {
		// a NUL path throws synchronously on Node with the path in the
		// message; the sanitized shape keeps only the code
		throw sanitizedLocalFileError(error)
	}

	// a missing source file must not leak its local path either: the
	// fs error is replaced on its way through, before a consumer can
	// see it raw. Only fs-shaped errors are mapped; a caller's own
	// stream error content is theirs and propagates unchanged
	const mapped = new Transform({
		transform(chunk, _encoding, callback) {
			callback(null, chunk)
		}
	})
	fileStream.on('error', error => {
		const code = (error as { code?: unknown })?.code
		mapped.destroy(
			typeof code === 'string' && LOCAL_FILE_ERROR_CODES.has(code) ? sanitizedLocalFileError(error) : error
		)
	})
	mapped.on('close', () => fileStream.destroy())
	fileStream.pipe(mapped)
	return { stream: mapped, type: 'file' } as const
}

/**
 * Makes the small image that shows before an image or video is downloaded. Videos need `ffmpeg`, images `sharp` or
 * `jimp`.
 *
 * @param file - the path of the image or video
 * @param mediaType - which of them it is
 * @param options - a logger
 * @returns the JPEG as base64, and the size of the original image. For a video that failed, without a thumbnail
 * @throws if the image can't be read
 */
export async function generateThumbnail(
	file: string,
	mediaType: 'video' | 'image',
	options: {
		logger?: ILogger
	}
) {
	let thumbnail: string | undefined
	let originalImageDimensions: { width: number; height: number } | undefined
	if (mediaType === 'image') {
		const { buffer, original } = await extractImageThumb(file)
		thumbnail = buffer.toString('base64')
		if (original.width && original.height) {
			originalImageDimensions = {
				width: original.width,
				height: original.height
			}
		}
	} else if (mediaType === 'video') {
		const imgFilename = join(getTmpFilesDirectory(), generateMessageIDV2() + '.jpg')
		let thumbCreated = false
		try {
			// create it owner-only first: ffmpeg truncates an existing
			// file without changing its mode, and 'wx' refuses a
			// pre-planted file or symlink at the random name
			const thumbFile = await fs.open(imgFilename, 'wx', 0o600)
			thumbCreated = true
			await thumbFile.close()
			await extractVideoThumb(file, imgFilename, '00:00:00', { width: 32, height: 32 })
			const buff = await fs.readFile(imgFilename)
			thumbnail = buff.toString('base64')

			await fs.unlink(imgFilename)
		} catch (err) {
			if (thumbCreated) {
				await fs.unlink(imgFilename).catch(() => {})
			}

			safeUploadLoggerFrom(options)?.debug({ errorName: uploadErrorName(err) }, 'could not generate video thumb')
		}
	}

	return {
		thumbnail,
		originalImageDimensions
	}
}

/**
 * Reads the duration & display size of an MP4/MOV video from its `moov` box,
 * without loading the file into memory or needing ffmpeg.
 * Returns undefined if the file is not an MP4/MOV or carries neither value.
 *
 * @param filePath - the video
 * @returns the seconds, width and height, or `undefined`
 */
export async function getVideoMetadata(filePath: string) {
	const file = await fs.open(filePath, 'r')
	try {
		const source = await fileSource(file)
		const budget = newMp4BoxBudget()
		const moov = (await readMp4Boxes(source, 0, source.size, budget)).find(box => box.type === 'moov')
		if (!moov) {
			return undefined
		}

		const moovChildren = await readMp4Boxes(source, moov.start, moov.end, budget)
		const metadata: { seconds?: number; width?: number; height?: number } = {}

		const mvhd = await readMp4TimedHeader(
			source,
			moovChildren.find(box => box.type === 'mvhd')
		)
		// a fragmented video has no duration in its movie header, or one that only covers its first part
		const isFragmented = moovChildren.some(box => box.type === 'mvex')
		const durations = [
			// the display size below is still worth reading if this fails
			isFragmented ? await readMp4TrackDuration(source, 'vide').catch(() => undefined) : undefined,
			mvhd && mvhd.duration / mvhd.timescale
		]
		// WA Web rounds the duration up (WAWebMediaGatherAndSetMetadataNoOpaque)
		// the proto field is a uint32, which would wrap a larger value from a corrupt v1 box
		const seconds = durations.map(duration => Math.ceil(duration ?? 0)).find(s => s > 0 && s <= 0xffffffff)
		if (seconds) {
			metadata.seconds = seconds
		}

		for (const trak of moovChildren.filter(box => box.type === 'trak')) {
			const trakChildren = await readMp4Boxes(source, trak.start, trak.end, budget)
			const mdia = trakChildren.find(box => box.type === 'mdia')
			const hdlr = mdia && (await readMp4Boxes(source, mdia.start, mdia.end, budget)).find(box => box.type === 'hdlr')
			const tkhd = trakChildren.find(box => box.type === 'tkhd')
			if (!hdlr || !tkhd) {
				continue
			}

			const handlerType = (await readMp4BoxData(source, hdlr, 12)).toString('latin1', 8, 12)
			if (handlerType !== 'vide') {
				continue
			}

			const data = await readMp4BoxData(source, tkhd, 96)
			const isV1 = data[0] === 1
			const matrixOffset = isV1 ? 52 : 40
			if ((data[0] !== 0 && !isV1) || data.length < matrixOffset + 44) {
				continue
			}

			// width & height follow the 3x3 matrix, as 16.16 fixed point
			const width = Math.round(data.readUInt32BE(matrixOffset + 36) / 0x10000)
			const height = Math.round(data.readUInt32BE(matrixOffset + 40) / 0x10000)
			if (!width || !height) {
				continue
			}

			// phones record portrait video as landscape plus a 90/270 degree rotation matrix,
			// which zeroes the matrix's a & d entries; the display size is then the stored one swapped
			const isRotated = data.readInt32BE(matrixOffset) === 0 && data.readInt32BE(matrixOffset + 16) === 0
			metadata.width = isRotated ? height : width
			metadata.height = isRotated ? width : height
			break
		}

		return metadata.seconds || metadata.width ? metadata : undefined
	} finally {
		await file.close()
	}
}

const MAX_MEDIA_REDIRECTS = 5
const MAX_DEFAULT_REDIRECTS = 20

// download errors report the host only, never the full URL: a media
// URL's query carries its auth, and callers log these errors
const downloadErrorHost = (url: URL) => reportedUploadHostname(url.hostname)
const rangeIgnoredError = (url: URL) =>
	new Boom('The server ignored the requested byte range', {
		statusCode: 502,
		data: { url: downloadErrorHost(url) }
	})

type HttpStreamOptions = {
	agent?: Agent
	dispatcher?: unknown
	headers?: Headers
	signal?: AbortSignal | null
	isAllowedRedirect?: (url: URL) => boolean
	requirePartial?: boolean
}

const getHttpStreamWithNodeHttp = async (
	current: URL,
	options: HttpStreamOptions & { agent: Agent }
): Promise<Readable> => {
	const { agent, isAllowedRedirect } = options
	const maxRedirects = isAllowedRedirect ? MAX_MEDIA_REDIRECTS : MAX_DEFAULT_REDIRECTS
	// carried leg by leg, not recomputed from the original headers: a
	// chain that returns to the first origin (A->B->A) must not restore
	// the credentials dropped on the cross-origin leg
	let carriedHeaders: HeadersInit | undefined = options.headers
	let previous = current

	for (let redirects = 0; ; redirects++) {
		if (current.protocol !== 'https:' && current.protocol !== 'http:') {
			throw new Boom('Unsupported protocol in URL', { statusCode: 400 })
		}

		carriedHeaders = headersForRedirect(carriedHeaders, previous, current)
		previous = current
		const requestHeaders = toHeaderRecord(carriedHeaders)

		const res = await requestWithAgent(current, agent, {
			method: 'GET',
			headers: requestHeaders,
			signal: options.signal ?? undefined
		})
		// requestWithAgent refuses userinfo/port 0/empty-label legs

		let status: unknown
		let location: string | undefined
		try {
			status = res.statusCode
			const locationHeader = res.headers.location
			location = Array.isArray(locationHeader) ? locationHeader[0] : locationHeader
		} catch {
			discardRawBody(res)
			throw new Boom('Media download returned an invalid response', { statusCode: 502, data: { status: 502 } })
		}

		if (!isValidUploadStatus(status)) {
			discardRawBody(res)
			throw new Boom('Media download returned an invalid response', { statusCode: 502, data: { status: 502 } })
		}

		// only fetch's redirect statuses; a 304 with a Location is not a redirect
		if (REDIRECT_STATUSES.has(status) && location) {
			discardRawBody(res)
			let next: URL
			try {
				next = new URL(location, current)
			} catch {
				// the platform message echoes the Location, userinfo included
				throw new Boom('Invalid redirect location', { statusCode: 400 })
			}

			let allowed = true
			if (isAllowedRedirect) {
				try {
					allowed = !!isAllowedRedirect(next)
				} catch {
					allowed = false
				}
			}

			if (redirects >= maxRedirects || !allowed) {
				throw new Boom(isAllowedRedirect ? 'Media redirect is not allowed' : 'Too many redirects', {
					statusCode: 400,
					data: { url: downloadErrorHost(next) }
				})
			}

			current = next
			continue
		}

		if (status < 200 || status >= 300) {
			discardRawBody(res)

			// Boom only accepts error status codes (400+); report other non-2xx statuses (e.g. 304) as 502
			throw new Boom('Failed to fetch stream', {
				statusCode: status >= 400 ? status : 502,
				data: { url: downloadErrorHost(current), status }
			})
		}

		if (options.requirePartial && status !== 206) {
			discardRawBody(res)

			throw rangeIgnoredError(current)
		}

		if (status === 204 || status === 205) {
			discardRawBody(res)
			return Readable.from([])
		}

		return res
	}
}

/**
 * Downloads a link as a stream.
 *
 * @param url - the link
 * @param options - options for the request. `maxContentLength` isn't checked here
 * @returns the stream
 * @throws `Boom` with the status code if the server answers with an error
 */
export const getHttpStream = async (
	url: string | URL,
	options: RequestInit & {
		isStream?: true
		/** Node http/https Agent (e.g. SocksProxyAgent). Uses node:http(s) since native fetch only accepts undici dispatchers. */
		agent?: Agent
		/** when set, redirects are followed only to URLs this accepts; others throw */
		isAllowedRedirect?: (url: URL) => boolean
		/** throw unless the server answers with only the bytes the `Range` header asks for */
		requirePartial?: boolean
	} = {}
) => {
	// options are read once into a snapshot, in a guard: a throwing or
	// mutating getter must not escape raw, or switch the transport,
	// headers or signal between redirect legs
	let snapshot: HttpStreamOptions
	let current: URL
	try {
		const headers = options.headers === undefined ? undefined : new Headers(options.headers)
		const signal = options.signal
		if (signal !== undefined && signal !== null && !(signal instanceof AbortSignal)) {
			throw new Error('invalid')
		}

		snapshot = {
			agent: options.agent,
			dispatcher: options.dispatcher,
			headers,
			signal,
			isAllowedRedirect: options.isAllowedRedirect,
			requirePartial: options.requirePartial
		}
		current = new URL(url.toString())
	} catch {
		throw new Boom('Invalid request options', { statusCode: 400 })
	}

	const { isAllowedRedirect, agent } = snapshot
	if (agent && !isFetchDispatcher(agent)) {
		return getHttpStreamWithNodeHttp(current, { ...snapshot, agent })
	}

	const dispatcher = snapshot.dispatcher ?? (isFetchDispatcher(agent) ? agent : undefined)
	const maxRedirects = isAllowedRedirect ? MAX_MEDIA_REDIRECTS : MAX_DEFAULT_REDIRECTS
	let carriedHeaders: HeadersInit | undefined = snapshot.headers
	let previous = current
	let response: Response
	let responseStatus = 0
	// redirects are driven leg by leg on every transport, never by
	// fetch's own follow: each leg re-enters httpFetch, so a redirect
	// to userinfo, port 0 or an empty-label host is refused the same
	// way the initial URL is, instead of echoing or sending Basic auth
	for (let redirects = 0; ; redirects++) {
		carriedHeaders = headersForRedirect(carriedHeaders, previous, current)
		previous = current

		response = await httpFetch(current, {
			dispatcher,
			method: 'GET',
			headers: carriedHeaders,
			signal: snapshot.signal,
			redirect: 'manual'
		})
		let location: string | null
		try {
			const status: unknown = response.status
			if (!isValidUploadStatus(status)) {
				discardFetchUploadBody(response)
				throw new Boom('Media download returned an invalid response', {
					statusCode: 502,
					data: { status: 502 }
				})
			}

			responseStatus = status
			location = response.headers.get('location')
		} catch (error) {
			if (isBoomUploadError(error)) {
				throw error
			}

			discardFetchUploadBody(response)
			throw new Boom('Media download returned an invalid response', { statusCode: 502, data: { status: 502 } })
		}

		// only fetch's redirect statuses; a 304 with a Location is not a redirect
		if (!REDIRECT_STATUSES.has(responseStatus) || !location) {
			break
		}

		// discarded without awaiting: a rejecting or hanging cancel
		// must not mask the redirect or hold the download
		discardFetchUploadBody(response)
		let next: URL
		try {
			next = new URL(location, current)
		} catch {
			throw new Boom('Invalid redirect location', { statusCode: 400 })
		}

		let allowed = true
		if (isAllowedRedirect) {
			try {
				allowed = !!isAllowedRedirect(next)
			} catch {
				allowed = false
			}
		}

		if (!allowed) {
			throw new Boom('Media redirect is not allowed', {
				statusCode: 400,
				data: { url: downloadErrorHost(next) }
			})
		}

		if (redirects >= maxRedirects) {
			throw new Boom('Too many redirects', { statusCode: 400, data: { url: downloadErrorHost(next) } })
		}

		current = next
	}

	if (responseStatus < 200 || responseStatus >= 300) {
		// the error body is discarded, not left holding its socket,
		// as on the Node path
		discardFetchUploadBody(response)
		// Boom only accepts error status codes (400+); a 304 or a
		// redirect without a Location is a 502 here, as on the Node path
		throw new Boom('Failed to fetch stream', {
			statusCode: responseStatus >= 400 ? responseStatus : 502,
			data: { url: downloadErrorHost(current), status: responseStatus }
		})
	}

	if (snapshot.requirePartial && responseStatus !== 206) {
		discardFetchUploadBody(response)
		throw rangeIgnoredError(current)
	}

	if (responseStatus === 204 || responseStatus === 205) {
		// a null-body status carries no answer, whatever a malformed
		// peer put after the headers, as on the Node path
		discardFetchUploadBody(response)
		return Readable.from([])
	}

	let body: ReadableStream | Readable | null
	try {
		body = response.body
	} catch {
		discardFetchUploadBody(response)
		throw new Boom('Media download returned an invalid response', { statusCode: 502, data: { status: 502 } })
	}

	if (!body) {
		// a 204 or 205 answer carries no body; the Node path returns
		// its empty response stream the same way
		return Readable.from([])
	}

	try {
		// @ts-ignore Node18+ Readable.fromWeb exists
		return body instanceof Readable ? body : Readable.fromWeb(body as any)
	} catch {
		discardFetchUploadBody(response)
		throw new Boom('Media download returned an invalid response', { statusCode: 502, data: { status: 502 } })
	}
}

type EncryptedStreamOptions = {
	saveOriginalFileIfRequired?: boolean
	logger?: ILogger
	opts?: RequestInit
	/** encrypt with this key instead of a new random one, e.g. for a thumbnail that shares its message's key */
	mediaKey?: Buffer<ArrayBuffer>
}

/**
 * Encrypts a file and saves the result to a temporary folder.
 *
 * @param media - the file
 * @param mediaType - the kind of media
 * @param options - a logger, a media key to use, and whether to keep the original file
 * @returns the path of the encrypted file, its keys, hashes and size. Delete the file when you are done
 */
export const encryptedStream = async (
	media: WAMediaUpload,
	mediaType: MediaType,
	options: EncryptedStreamOptions = {}
) => {
	// guarded here, at the entry every caller shares: a throwing
	// logger must not turn a finished encryption into a failure
	const logger = safeUploadLoggerFrom(options)
	let saveOriginalFileIfRequired: EncryptedStreamOptions['saveOriginalFileIfRequired']
	let opts: EncryptedStreamOptions['opts']
	let givenMediaKey: EncryptedStreamOptions['mediaKey']
	try {
		saveOriginalFileIfRequired = options.saveOriginalFileIfRequired
		opts = options.opts
		givenMediaKey = options.mediaKey
	} catch (error) {
		throw safeTerminalUploadError(error, '')
	}

	// captured once, before the stream opens: a mutating getter must
	// not raise the cap mid-download, and an object that would coerce
	// to a number is not a cap the caller actually set
	let maxContentLength: number | undefined
	try {
		maxContentLength = (opts as { maxContentLength?: unknown } | undefined)?.maxContentLength as number | undefined
	} catch {
		throw new Boom('Invalid maxContentLength', { statusCode: 400 })
	}

	if (
		maxContentLength !== undefined &&
		(typeof maxContentLength !== 'number' || !Number.isFinite(maxContentLength) || maxContentLength < 0)
	) {
		throw new Boom('Invalid maxContentLength', { statusCode: 400 })
	}

	const { stream, type } = await getStream(media, opts)

	logger?.debug('fetched media stream')

	const mediaKey = givenMediaKey ?? Crypto.randomBytes(32)
	const { cipherKey, iv, macKey } = await getMediaKeys(mediaKey, mediaType)

	const encFilePath = join(getTmpFilesDirectory(), mediaType + generateMessageIDV2() + '-enc')
	const encFileWriteStream = createWriteStream(encFilePath, { mode: 0o600, flags: 'wx' })
	// only files these streams actually opened may be unlinked below:
	// on EEXIST the name was pre-planted and is not ours to delete
	let encFileCreated = false
	encFileWriteStream.on('open', () => {
		encFileCreated = true
	})

	let originalFileStream: WriteStream | undefined
	let originalFilePath: string | undefined
	let originalFileCreated = false

	if (saveOriginalFileIfRequired) {
		originalFilePath = join(getTmpFilesDirectory(), mediaType + generateMessageIDV2() + '-original')
		// unencrypted, so only this user may read it
		originalFileStream = createWriteStream(originalFilePath, { mode: 0o600, flags: 'wx' })
		originalFileStream.on('open', () => {
			originalFileCreated = true
		})
	}

	const files = [encFileWriteStream, ...(originalFileStream ? [originalFileStream] : [])]
	// a write can fail while we wait for the next chunk, and the source may not give one for a long time
	const fileFailed = new Promise<never>((_, reject) => files.forEach(file => file.on('error', reject)))
	fileFailed.catch(() => {})

	const writeTo = async (file: WriteStream, data: Uint8Array) => {
		if (file.errored) {
			throw file.errored
		}

		// Handle backpressure: if write returns false, wait for drain
		if (!file.write(data)) {
			await once(file, 'drain')
		}
	}

	let fileLength = 0
	const aes = Crypto.createCipheriv('aes-256-cbc', cipherKey, iv)
	const hmac = Crypto.createHmac('sha256', macKey!).update(iv)
	const sha256Plain = Crypto.createHash('sha256')
	const sha256Enc = Crypto.createHash('sha256')
	const streamingSidecarBuilder =
		mediaType === 'video' || mediaType === 'audio' ? createStreamingSidecar(macKey!, iv) : undefined
	const firstFrameSidecarBuilder = mediaType === 'sticker' ? createFirstFrameSidecar(macKey!, iv) : undefined
	const scansSidecarBuilder =
		mediaType === 'image' ? createScansSidecar(macKey!, iv, logger, uploadErrorLogFields) : undefined

	const onChunk = async (buff: Buffer) => {
		sha256Enc.update(buff)
		hmac.update(buff)
		firstFrameSidecarBuilder?.feedCipher(buff)
		streamingSidecarBuilder?.update(buff)
		await writeTo(encFileWriteStream, buff)
	}

	const encryptChunks = async () => {
		for await (const chunk of stream) {
			// a caller-supplied Readable can yield strings or other byte views;
			// counting, hashing, encryption and the parsers all work on bytes
			const data = Buffer.isBuffer(chunk)
				? chunk
				: ArrayBuffer.isView(chunk)
					? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
					: Buffer.from(chunk)
			fileLength += data.length

			if (type === 'remote' && maxContentLength !== undefined && fileLength > maxContentLength) {
				// the media itself may be a credential-bearing URL, so
				// only the source kind travels with the error
				throw new Boom(`content length exceeded when encrypting "${type}"`, {
					statusCode: 413,
					data: { type }
				})
			}

			if (originalFileStream) {
				await writeTo(originalFileStream, data)
			}

			sha256Plain.update(data)
			firstFrameSidecarBuilder?.feedPlaintext(data)
			scansSidecarBuilder?.feedPlaintext(data)
			await onChunk(aes.update(data))
		}
	}

	try {
		await Promise.race([encryptChunks(), fileFailed])
		await onChunk(aes.final())

		const mac = hmac.digest().slice(0, 10)
		const firstFrameDetails = firstFrameSidecarBuilder?.finalize(fileLength)
		sha256Enc.update(mac)
		streamingSidecarBuilder?.update(mac)
		const streamingSidecar = streamingSidecarBuilder?.finalize()

		const fileSha256 = sha256Plain.digest()
		const fileEncSha256 = sha256Enc.digest()

		encFileWriteStream.write(mac)
		files.forEach(file => file.end())
		stream.destroy()

		// Wait for write streams to fully flush to disk
		// This helps reduce memory pressure by allowing OS to release buffers
		await Promise.all(files.map(file => finished(file)))

		const scansDetails = await scansSidecarBuilder?.finalize(fileLength, encFilePath)

		logger?.debug('encrypted data successfully')

		return {
			mediaKey,
			originalFilePath,
			encFilePath,
			mac,
			fileEncSha256,
			fileSha256,
			fileLength,
			streamingSidecar,
			firstFrameSidecar: firstFrameDetails?.firstFrameSidecar,
			firstFrameLength: firstFrameDetails?.firstFrameLength,
			scansSidecar: scansDetails?.scansSidecar,
			scanLengths: scansDetails?.scanLengths
		}
	} catch (error) {
		// destroy all streams with error
		files.forEach(file => file.destroy())
		aes.destroy()
		hmac.destroy()
		sha256Plain.destroy()
		sha256Enc.destroy()
		stream.destroy()

		// a file that is still being opened would appear again after its removal
		await Promise.all(files.map(file => file.closed || once(file, 'close').catch(() => {})))
		// each on its own, so a failure doesn't leave the other file behind
		await Promise.all(
			(
				[
					[encFilePath, encFileCreated],
					[originalFilePath, originalFileCreated]
				] as const
			).map(
				([path, created]) =>
					path &&
					created &&
					fs.unlink(path).catch(err => logger?.error(uploadErrorLogFields(err), 'failed deleting tmp files'))
			)
		)

		throw error
	}
}

/** The server files are downloaded from. */
export const DEF_MEDIA_HOST = 'mmg.whatsapp.net'

const AES_CHUNK_SIZE = 16

const toSmallestChunkSize = (num: number) => {
	return Math.floor(num / AES_CHUNK_SIZE) * AES_CHUNK_SIZE
}

/** How to download a file. */
export type MediaDownloadOptions = {
	/** The first byte to download. */
	startByte?: number
	/** Where to stop. */
	endByte?: number
	/** Options for the request. */
	options?: RequestInit
	/** Optional Node http/https Agent (e.g. SocksProxyAgent) for downloading media. */
	agent?: Agent
	/** Optional media host override; falls back to DEF_MEDIA_HOST when not provided. */
	host?: string
	/**
	 * Download media without a `mediaKey` as it is. Only channel media is stored unencrypted, so
	 * don't set this for anything else. `downloadMediaMessage` ignores it and goes by the message's chat.
	 */
	allowUnencrypted?: boolean
}

const invalidMediaUrl = (message: string) => new Boom(message, { statusCode: 400 })

// each field is read once into a plain snapshot: a throwing or mutating
// getter must not escape raw, answer the host check one way and the
// request another, or be spread into the request options downstream.
// The nested request options are copied by field list for the same
// reason, keeping only the fields the download actually reads; the
// host fields are read only where the caller decides the host, so a
// download that never consults them cannot fail on their getters
const snapshotDownloadOptions = (opts: MediaDownloadOptions = {}, hostFields = false): MediaDownloadOptions => {
	try {
		if (!opts || (typeof opts !== 'object' && typeof opts !== 'function')) {
			throw new Error('invalid')
		}

		const host = hostFields ? opts.host : undefined
		const allowUnencrypted = hostFields ? opts.allowUnencrypted : undefined
		const startByte = opts.startByte
		const endByte = opts.endByte
		// a value that would coerce to a number is not a byte offset the
		// caller actually set, and a negative or non-finite one names no range
		for (const byte of [startByte, endByte]) {
			if (byte !== undefined && (typeof byte !== 'number' || !Number.isFinite(byte) || byte < 0)) {
				throw new Error('invalid')
			}
		}

		const options = opts.options
		const agent = opts.agent
		let optionsSnapshot: MediaDownloadOptions['options']
		if (options !== undefined && options !== null) {
			if (typeof options !== 'object' && typeof options !== 'function') {
				throw new Error('invalid')
			}

			optionsSnapshot = {
				headers: options.headers,
				signal: options.signal,
				agent: (options as { agent?: Agent }).agent,
				dispatcher: (options as { dispatcher?: unknown }).dispatcher
			} as MediaDownloadOptions['options']
		}

		return { host, allowUnencrypted, startByte, endByte, options: optionsSnapshot, agent }
	} catch {
		throw invalidMediaUrl('Invalid download options')
	}
}

// a many-segment locator is attacker-shaped input, so each segment
// is decided from its first characters alone
const hasUsableUploadPathSegments = (pathname: string): boolean => {
	let hasFileSegment = false
	let segmentStart = 0
	for (let index = 0; index <= pathname.length; index++) {
		if (index < pathname.length && pathname[index] !== '/') {
			continue
		}

		const segment = pathname.slice(segmentStart, index)
		segmentStart = index + 1
		if (!segment) {
			continue
		}

		// a segment can only normalize to a dot segment or to parameters
		// alone when its first character is '.', '%' or a parameter
		// marker, and then only its first nine characters decide: count
		// the dot tokens ('.', '%2e') there and require a marker or the
		// segment end behind them, without slicing or normalizing the
		// segment ('/.a', '/a;', '/%a' are file segments at once)
		const first = segment[0]!
		if (first !== '.' && first !== '%' && first !== ';' && first !== '?' && first !== '#') {
			hasFileSegment = true
			continue
		}

		let at = 0
		let dots = 0
		while (at < segment.length && dots <= 2) {
			if (segment[at] === '.') {
				dots++
				at++
			} else if (segment[at] === '%' && segment.slice(at + 1, at + 3).toLowerCase() === '2e') {
				dots++
				at += 3
			} else {
				break
			}
		}

		const marker =
			at >= segment.length ||
			';?#'.includes(segment[at]!) ||
			(segment[at] === '%' && ['3b', '3f', '23'].includes(segment.slice(at + 1, at + 3).toLowerCase()))
		if (marker && dots <= 2) {
			// '.'/'..' name the root, and parameters alone name no file
			return false
		}

		hasFileSegment = true
	}

	return hasFileSegment
}

/**
 * A direct path is usable only as a plain path on the media host, never as an authority.
 *
 * @param value - the candidate direct path
 * @returns whether it can be sent as a direct path
 */
export const isUsableUploadDirectPath = (value: unknown): value is string => {
	if (
		typeof value !== 'string' ||
		value.length <= 1 ||
		!value.startsWith('/') ||
		value.startsWith('//') ||
		value.startsWith('/\\') ||
		value.startsWith('/?') ||
		value.startsWith('/#') ||
		/[\s\\\u0000-\u001f\u007f-\u009f\p{Cf}]/u.test(value) ||
		/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(value) ||
		/%(?:2f|5c|00)/i.test(value)
	) {
		return false
	}

	// a dot segment resolves against the media host, so '/..' and '/a/..'
	// name its root just as '/' does, not a file on it; encoded dots and
	// parameter markers ('%2e', ';x', '%3b') spell the same segment
	const pathname = value.split(/[?#]/, 1)[0]!
	return hasUsableUploadPathSegments(pathname)
}

/**
 * An upload URL is usable only as an absolute http(s) URL without whitespace or controls.
 *
 * @param value - the candidate upload URL
 * @returns whether it can be sent as a media URL
 */
export const isUsableUploadUrl = (value: unknown): value is string => {
	if (
		typeof value !== 'string' ||
		!/^https?:\/\/[^/?#]/i.test(value) ||
		/[\s\\\u0000-\u001f\u007f-\u009f\p{Cf}]/u.test(value) ||
		/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(value)
	) {
		return false
	}

	try {
		const parsed = new URL(value)
		// a path made only of separators and dot segments, however they are
		// encoded, names the host root rather than a file on it. The raw
		// path decides, not parsed.pathname: the URL parser has already
		// collapsed plain dot segments ('/a/../b' -> '/b') before a check
		// on the parsed form could refuse them, while the direct-path
		// twin refuses a dot segment anywhere
		const authorityEnd = value.indexOf('://') + 3
		const pathStart = value.slice(authorityEnd).search(/[/?#]/)
		const rawPath =
			pathStart >= 0 && value[authorityEnd + pathStart] === '/'
				? value.slice(authorityEnd + pathStart).split(/[?#]/, 1)[0]!
				: ''
		// an empty label ('..', '.example.com', 'example..com') names no
		// host that can resolve; one trailing root dot is the same host
		const hostname = parsed.hostname.startsWith('[') ? parsed.hostname : parsed.hostname.replace(/\.$/, '')
		return (
			!!hostname &&
			hostname.split('.').every(label => !!label) &&
			!/^https?:\/\/[^/?#]*@/i.test(value) &&
			!parsed.username &&
			!parsed.password &&
			parsed.port !== '0' &&
			!/%(?:5c|00)/i.test(value) &&
			hasUsableUploadPathSegments(rawPath.replace(/%2f|%5c/gi, '/'))
		)
	} catch {
		return false
	}
}

/**
 * Makes the full link of a file.
 *
 * @param directPath - `directPath` of the media
 * @param host - the server
 * @returns the link
 */
export const getUrlFromDirectPath = (directPath: string, host: string = DEF_MEDIA_HOST) => {
	// directPath comes from the message. It must be a path, or it could change the
	// host the request goes to (for example "@attacker.example/x" or ".attacker.example/x").
	if (!isUsableUploadDirectPath(directPath)) {
		throw invalidMediaUrl('Invalid media directPath')
	}

	// the host is an authority, not a URL fragment: userinfo, a path,
	// query or fragment, port 0 or an empty label in it must not
	// redirect the directPath somewhere else
	const normalizedHost = normalizeUploadHostname(host)
	if (!normalizedHost) {
		throw invalidMediaUrl('Invalid media URL')
	}

	return `https://${normalizedHost}${directPath}`
}

// Some media messages (stickers, voice notes, images) carry a `url` on `a.whatsapp.net`,
// which doesn't resolve. Their `directPath` is valid, so it must go to the default host.
const PLACEHOLDER_MEDIA_HOST = 'a.whatsapp.net'
const MEDIA_HOST_DOMAIN = 'whatsapp.net'

/**
 * Tells whether a server belongs to WhatsApp, so files may be downloaded from it.
 *
 * @param host - the server's name
 * @returns whether it is WhatsApp's
 */
export const isWhatsAppMediaHost = (host: string) => {
	// lowercasing first would fold the Kelvin sign to an ASCII 'k' and
	// let a non-ASCII spelling pass as a WhatsApp host
	if (/[^\x00-\x7f]/.test(host)) {
		return false
	}

	const hostname = host.toLowerCase()
	return (
		hostname !== PLACEHOLDER_MEDIA_HOST &&
		hostname.endsWith(`.${MEDIA_HOST_DOMAIN}`) &&
		/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/.test(hostname)
	)
}

/**
 * Parses a media URL carried by a message and returns it only if it is an https URL
 * on a WhatsApp media host, with no port and no credentials.
 * Message content is controlled by the sender, so anything else is ignored.
 */
const parseTrustedMediaUrl = (url: string | null | undefined, trustedHost?: string): URL | undefined => {
	if (!url) return undefined
	try {
		const parsed = new URL(url)
		if (
			parsed.protocol !== 'https:' ||
			parsed.port ||
			parsed.username ||
			parsed.password ||
			(!isWhatsAppMediaHost(parsed.hostname) && parsed.host !== trustedHost)
		) {
			return undefined
		}

		return parsed
	} catch {
		return undefined
	}
}

/**
 * Downloads and decrypts a file from its keys.
 *
 * @param message - the media, for example `imageMessage` of a message
 * @param type - the kind of media
 * @param opts - which part to download, and how
 * @returns the file as a stream
 * @throws `Boom` if there is no media key or link
 * @see https://baileys.wiki/messaging/media-messages
 */
export const downloadContentFromMessage = async (
	message: DownloadableMessage,
	type: MediaType,
	opts: MediaDownloadOptions = {}
) => {
	// the message fields are read once, guarded: a throwing or mutating
	// getter must not escape raw or answer the host check one way and
	// the download another
	let mediaKey: DownloadableMessage['mediaKey']
	let directPath: DownloadableMessage['directPath']
	let url: DownloadableMessage['url']
	let fileSha256: DownloadableMessage['fileSha256']
	try {
		if (!message || (typeof message !== 'object' && typeof message !== 'function')) {
			throw new Error('invalid')
		}

		mediaKey = message.mediaKey
		directPath = message.directPath
		url = message.url
		fileSha256 = message.fileSha256
	} catch {
		throw invalidMediaUrl('Invalid media message')
	}

	const options = snapshotDownloadOptions(opts, true)
	const { host, allowUnencrypted } = options
	// Host: explicit opt > WhatsApp media host parsed from `url` > DEF_MEDIA_HOST.
	// `url` and `directPath` come from the sender, so neither may pick an arbitrary host.
	// a host the caller passed explicitly (for example its own upload host) is trusted too
	const trustedUrl = parseTrustedMediaUrl(url, host)
	let downloadUrl: string | undefined
	if (directPath) {
		downloadUrl = getUrlFromDirectPath(directPath, host ?? trustedUrl?.host)
	} else if (url) {
		if (!trustedUrl) {
			throw invalidMediaUrl('Media URL is not on a WhatsApp media host')
		}

		downloadUrl = trustedUrl.toString()
	}

	if (!downloadUrl) {
		throw invalidMediaUrl('No valid media URL or directPath present in message')
	}

	let hasMediaKey: boolean
	try {
		hasMediaKey = !!mediaKey?.length
	} catch {
		throw invalidMediaUrl('Invalid media message')
	}

	if (!hasMediaKey && allowUnencrypted) {
		return downloadUnencryptedContent(downloadUrl, fileSha256, options)
	}

	const keys = await getMediaKeys(mediaKey, type)

	return downloadEncryptedContent(downloadUrl, keys, options)
}

/** Redirects must stay on the same host or a WhatsApp media host, so they can't go where the URL check refused. */
const getMediaStream = (downloadUrl: string, headers: Headers, opts: MediaDownloadOptions, requirePartial = false) => {
	// the field-list snapshot is what is spread, never the caller's
	// nested options object with whatever getters it carries
	const { options, agent } = snapshotDownloadOptions(opts)
	const initialHost = new URL(downloadUrl).host
	return getHttpStream(downloadUrl, {
		...(options || {}),
		...(agent ? { agent } : {}),
		headers,
		requirePartial,
		isAllowedRedirect: next =>
			next.protocol === 'https:' &&
			!next.username &&
			!next.password &&
			(next.host === initialHost || (!next.port && isWhatsAppMediaHost(next.hostname)))
	})
}

/**
 * Downloads media stored without encryption. A full download is checked against `fileSha256`
 * when there is one, and the stream errors at the end if it does not match.
 */
const downloadUnencryptedContent = async (
	downloadUrl: string,
	fileSha256: Uint8Array | null | undefined,
	opts: MediaDownloadOptions
) => {
	const { startByte, endByte, options } = opts
	const headers = new Headers(options?.headers)
	headers.set('Origin', DEFAULT_ORIGIN)
	if (startByte || endByte) {
		// endByte is exclusive, the header's last byte is not
		headers.set('Range', `bytes=${startByte || 0}-${endByte ? endByte - 1 : ''}`)
	}

	// a caller can also set the Range header itself
	const isPartial = headers.has('range')
	const fetched = await getMediaStream(downloadUrl, headers, opts, isPartial)
	const hash = fileSha256?.length && !isPartial ? Crypto.createHash('sha256') : undefined
	const output = new Transform({
		transform(chunk, _, callback) {
			hash?.update(chunk)
			callback(null, chunk)
		},
		flush(callback) {
			const matches = !hash || hash.digest().equals(fileSha256!)
			callback(matches ? null : new Boom('Media SHA-256 mismatch', { statusCode: 400 }))
		}
	})
	pipeline(fetched, output, () => {})
	return output
}

/** WhatsApp media ends with the first 10 bytes of HMAC-SHA256(macKey, iv || ciphertext) */
const MEDIA_MAC_LENGTH = 10

/**
 * Decrypts and downloads an AES256-CBC encrypted file given the keys.
 * The file is the ciphertext followed by a 10 byte MAC.
 *
 * When the whole file is downloaded and `macKey` is given, the MAC is checked and the
 * stream errors if it does not match. Decrypted bytes are streamed as they arrive, so
 * a consumer reading the stream must treat its data as untrusted until the stream ends
 * without an error. Range downloads (`startByte`/`endByte`) cannot check the MAC.
 *
 * @param downloadUrl - the link of the encrypted file
 * @param keys - the keys from {@link getMediaKeys}
 * @param opts - which part to download, and how
 * @returns the decrypted file as a stream
 */
export const downloadEncryptedContent = async (
	downloadUrl: string,
	keys: MediaDecryptionKeyInfo,
	opts: MediaDownloadOptions = {}
) => {
	let cipherKey: MediaDecryptionKeyInfo['cipherKey']
	let iv: MediaDecryptionKeyInfo['iv']
	let macKey: MediaDecryptionKeyInfo['macKey']
	try {
		if (!keys || (typeof keys !== 'object' && typeof keys !== 'function')) {
			throw new Error('invalid')
		}

		cipherKey = keys.cipherKey
		iv = keys.iv
		macKey = keys.macKey
	} catch {
		throw invalidMediaUrl('Invalid media keys')
	}

	const optionsSnapshot = snapshotDownloadOptions(opts)
	const { startByte, endByte, options } = optionsSnapshot
	let bytesFetched = 0
	let startChunk = 0
	let firstBlockIsIV = false
	// if a start byte is specified -- then we need to fetch the previous chunk as that will form the IV
	if (startByte) {
		const chunk = toSmallestChunkSize(startByte || 0)
		if (chunk) {
			startChunk = chunk - AES_CHUNK_SIZE
			bytesFetched = chunk

			firstBlockIsIV = true
		}
	}

	const endChunk = endByte ? toSmallestChunkSize(endByte || 0) + AES_CHUNK_SIZE : undefined

	const headers = new Headers(options?.headers)
	headers.set('Origin', DEFAULT_ORIGIN)
	if (startChunk || endChunk) {
		headers.set('Range', `bytes=${startChunk}-${endChunk ?? ''}`)
	}

	// download the message
	const fetched = await getMediaStream(downloadUrl, headers, optionsSnapshot)

	let remainingBytes = Buffer.from([])

	let aes: Crypto.Decipher | undefined
	// the MAC covers the whole file, so it can only be checked on a full download.
	// A Range header the caller set itself also makes this a partial download.
	const isPartial = Boolean(startByte || endByte || headers.has('range'))
	const hmac = !isPartial && macKey ? Crypto.createHmac('sha256', macKey).update(iv) : undefined

	const pushBytes = (bytes: Buffer, push: (bytes: Buffer) => void) => {
		if (startByte || endByte) {
			const start = bytesFetched >= startByte! ? undefined : Math.max(startByte! - bytesFetched, 0)
			const end = !endByte || bytesFetched + bytes.length < endByte ? undefined : Math.max(endByte - bytesFetched, 0)

			push(bytes.slice(start, end))

			bytesFetched += bytes.length
		} else {
			push(bytes)
		}
	}

	const output = new Transform({
		transform(chunk, _, callback) {
			let data = remainingBytes.length ? Buffer.concat([remainingBytes, chunk]) : chunk

			// when checking the MAC, hold back the last bytes: they may be the MAC itself
			const reserved = hmac ? MEDIA_MAC_LENGTH : 0
			const decryptLength = toSmallestChunkSize(Math.max(data.length - reserved, 0))
			remainingBytes = data.slice(decryptLength)
			data = data.slice(0, decryptLength)
			hmac?.update(data)

			if (!aes) {
				if (firstBlockIsIV && data.length < AES_CHUNK_SIZE) {
					// the IV block has not fully arrived; its bytes wait in remainingBytes
					callback()
					return
				}

				let ivValue = iv
				if (firstBlockIsIV) {
					ivValue = data.slice(0, AES_CHUNK_SIZE)
					data = data.slice(AES_CHUNK_SIZE)
				}

				aes = Crypto.createDecipheriv('aes-256-cbc', cipherKey, ivValue)
				// if an end byte that is not EOF is specified
				// stop auto padding (PKCS7) -- otherwise throws an error for decryption
				if (endByte) {
					aes.setAutoPadding(false)
				}
			}

			try {
				pushBytes(aes.update(data), b => this.push(b))
				callback()
			} catch (error: any) {
				callback(error)
			}
		},
		final(callback) {
			try {
				if (hmac) {
					if (remainingBytes.length !== MEDIA_MAC_LENGTH) {
						throw new Boom('Media file is truncated or malformed', { statusCode: 400 })
					}

					const expectedMac = hmac.digest().subarray(0, MEDIA_MAC_LENGTH)
					if (!Crypto.timingSafeEqual(expectedMac, remainingBytes)) {
						throw new Boom('Media MAC mismatch', { statusCode: 400 })
					}
				}

				if (!aes) {
					throw new Boom('Media file is empty', { statusCode: 400 })
				}

				pushBytes(aes.final(), b => this.push(b))
				callback()
			} catch (error: any) {
				callback(error)
			}
		}
	})
	// pipeline, not pipe: pipe() does not forward a source error, so a connection that
	// drops mid-download raised an 'error' nobody listens to and crashed the process.
	// pipeline() passes it to `output`, where the consumer sees it.
	pipeline(fetched, output, () => {})
	return output
}

/**
 * Gives the file extension for a message's file.
 *
 * @param message - the content
 * @returns the extension: `'.jpeg'` for locations and products, otherwise the end of the MIME type without a dot,
 * for example `'mp4'`
 */
export function extensionForMediaMessage(message: WAMessageContent) {
	const getExtension = (mimetype: string) => mimetype.split(';')[0]?.split('/')[1]
	const type = Object.keys(message)[0] as Exclude<MessageType, 'toJSON'>
	let extension: string
	if (type === 'locationMessage' || type === 'liveLocationMessage' || type === 'productMessage') {
		extension = '.jpeg'
	} else {
		const messageContent = message[type] as WAGenericMediaMessage
		extension = getExtension(messageContent.mimetype!)!
	}

	return extension
}

/** Node and Bun, whose node:https streams a request body with a Content-Length and an idle timeout */
const hasNodeHttpClient = (): boolean =>
	typeof process !== 'undefined' && !!process.versions?.node && typeof (globalThis as any).Deno === 'undefined'

type MediaUploadResult = {
	url?: string
	direct_path?: string
	handle?: string
	metadata_url?: string
	dash_manifest_url?: string
	thumbnail_info?: {
		thumbnail_direct_path?: string
		thumbnail_sha256?: string
	}
	meta_hmac?: string
	ts?: number
	fbid?: string
}

// a resolved answer still has an answering authority: a 204, a
// truncated body or a half-valid result resolves without a usable
// locator, and the host loop's refresh decision belongs to the host
// that answered, not the offered host that redirected to it. The
// authority stays internal; a direct caller sees only the result
type UploadOutcome = {
	result: MediaUploadResult | undefined
	answeringAuthority: string | undefined
}

const uploadOutcome = (result: MediaUploadResult | undefined, authority: string): UploadOutcome => ({
	result,
	answeringAuthority: normalizeUploadHostname(authority)
})

const MAX_UPLOAD_RESPONSE_BYTES = 1024 * 1024
const MAX_UPLOAD_ERROR_BODY_BYTES = 16 * 1024
// hop-by-hop and authority headers are handled differently by each
// transport (undici refuses some, Node forwards them), and a non-ASCII
// value is encoded differently (UTF-8 vs latin1), so neither may be
// caller-supplied on an upload
const BLOCKED_UPLOAD_HEADERS = new Set([
	'expect',
	'transfer-encoding',
	'host',
	'keep-alive',
	'upgrade',
	'trailer',
	'connection',
	'te',
	'proxy-connection'
])
const isInvalidUploadHeader = (name: string, value: unknown): boolean =>
	!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name) ||
	BLOCKED_UPLOAD_HEADERS.has(name.toLowerCase()) ||
	(Array.isArray(value)
		? value.some(item => typeof item !== 'string' || /[\u0000-\u0008\u000a-\u001f\u007f-\uffff]/.test(item))
		: typeof value === 'string'
			? /[\u0000-\u0008\u000a-\u001f\u007f-\uffff]/.test(value)
			: typeof value !== 'number')

const MAX_UPLOAD_REDIRECTS = 5
const MAX_UPLOAD_TIMEOUT_MS = 2_147_483_647
const NON_RETRYABLE_UPLOAD_ERROR = Symbol('nonRetryableUploadError')
const REDIRECTED_UPLOAD_FAILURE = Symbol('redirectedUploadFailure')
const INVALID_UPLOAD_RESPONSE = Symbol('invalidUploadResponse')
const CLASSIFIED_UPLOAD_FAILURE = Symbol('classifiedUploadFailure')
const SANITIZED_UPLOAD_REASON = Symbol('sanitizedUploadReason')

// a reason this module already sanitized must not be sanitized again:
// the second pass reads its own '[redacted]' as a header value and
// consumes the prose after it. The mark is how a later snapshot tells
// that reason from a custom transport's, which is sanitized as before
const markSanitizedUploadReason = <T>(error: T): T => {
	if (error && (typeof error === 'object' || typeof error === 'function')) {
		try {
			Object.defineProperty(error, SANITIZED_UPLOAD_REASON, { value: true })
		} catch {
			// a frozen error's reason is sanitized again, as before
		}
	}

	return error
}

const hasSanitizedUploadReasonMark = (error: unknown): boolean => {
	try {
		return !!(error && (typeof error === 'object' || typeof error === 'function') && SANITIZED_UPLOAD_REASON in error)
	} catch {
		return false
	}
}

// a cut through a surrogate pair would leave a lone high surrogate in
// the reported text, which later encoding turns into a replacement
const sliceWithoutLoneSurrogate = (text: string, length: number): string => {
	const sliced = text.slice(0, length)
	const last = sliced.charCodeAt(sliced.length - 1)
	return last >= 0xd800 && last <= 0xdbff ? sliced.slice(0, -1) : sliced
}

const markNonRetryableUploadError = <T>(error: T): T => {
	if (error && (typeof error === 'object' || typeof error === 'function')) {
		try {
			Object.defineProperty(error, NON_RETRYABLE_UPLOAD_ERROR, { value: true })
		} catch {
			// a frozen error still carries its status or code for the caller to classify
		}
	}

	return error
}

const LOCAL_UPLOAD_ERROR_CODES = new Set([
	'EACCES',
	'EISDIR',
	'ELOOP',
	'ENAMETOOLONG',
	'ENOENT',
	'ENOTDIR',
	'EPERM',
	'ERR_INVALID_ARG_TYPE',
	'ERR_INVALID_ARG_VALUE',
	'ERR_INVALID_URL',
	'ERR_OUT_OF_RANGE'
])

// a custom transport error can carry throwing getters; each field is read
// once, on its own, so one bad field cannot discard the valid ones beside it
// instanceof itself can throw on a hostile error (a revoked Proxy, a
// throwing getPrototypeOf trap); classification must not escape through it
const isUploadErrorInstance = (error: unknown, constructor: abstract new (...args: never[]) => object): boolean => {
	try {
		return error instanceof constructor
	} catch {
		return false
	}
}

const readUploadErrorField = (error: unknown, field: string): unknown => {
	try {
		return error && (typeof error === 'object' || typeof error === 'function')
			? (error as Record<string, unknown>)[field]
			: undefined
	} catch {
		return undefined
	}
}

const uploadErrorCode = (error: unknown): string | number | undefined => {
	let current: unknown = error
	for (let depth = 0; depth < 5 && current && (typeof current === 'object' || typeof current === 'function'); depth++) {
		const code = readUploadErrorField(current, 'code')
		if (typeof code === 'string' || (typeof code === 'number' && Number.isSafeInteger(code))) {
			// a custom transport can put anything in code; what is logged and
			// copied into error data stays short and credential-free
			const safeCode = typeof code === 'string' ? sanitizeUploadText(sliceWithoutLoneSurrogate(code, 64)) : code
			if (safeCode !== undefined && safeCode !== '') {
				return safeCode
			}
		}

		current = readUploadErrorField(current, 'cause')
	}

	return undefined
}

const uploadErrorOwnCode = (error: unknown): string | number | undefined => {
	const code = readUploadErrorField(error, 'code')
	return typeof code === 'string' || (typeof code === 'number' && Number.isSafeInteger(code)) ? code : undefined
}

const hasNonRetryableUploadMark = (error: unknown): boolean => {
	try {
		return !!(
			error &&
			(typeof error === 'object' || typeof error === 'function') &&
			NON_RETRYABLE_UPLOAD_ERROR in error
		)
	} catch {
		return false
	}
}

// a failure past a redirect to another hostname is that host's answer,
// not the offered host's: the mark keeps the host loop from stopping on
// it, or reporting it, as if the offered host had answered
const markRedirectedUploadFailure = <T>(error: T, fromAuthority: string, toAuthority: string): T => {
	// authorities, not hostnames: one.example.com and
	// one.example.com:8443 are different hosts to the queue, so a
	// redirect between them is a redirect to a host that may never
	// have been offered, while a root dot or the explicit default
	// port names the same authority and is not
	const canonical = (authority: string) =>
		normalizeUploadHostname(authority) ?? authority.toLowerCase().replace(/\.(:\d+)?$/, '$1')
	if (
		canonical(fromAuthority) !== canonical(toAuthority) &&
		error &&
		(typeof error === 'object' || typeof error === 'function')
	) {
		try {
			Object.defineProperty(error, REDIRECTED_UPLOAD_FAILURE, { value: true })
		} catch {}
	}

	return error
}

const hasRedirectedUploadFailureMark = (error: unknown): boolean => {
	try {
		return !!(error && (typeof error === 'object' || typeof error === 'function') && REDIRECTED_UPLOAD_FAILURE in error)
	} catch {
		return false
	}
}

// the authority that answered (host, with its port) is decision
// provenance, not report material: it travels on an internal mark
// only this module sets, so a reported hostname the sanitizer
// suppressed, or a port the report drops, cannot change whether
// the answering host was offered or custom, and a custom
// transport cannot fake it through error data
// a WeakMap, not a symbol property: a symbol mark is readable by
// anyone holding the error through getOwnPropertySymbols, and the
// raw authority is exactly what reporting suppresses for a
// credential-shaped host, so it must not travel on the error at all
const ANSWERING_UPLOAD_AUTHORITIES = new WeakMap<object, string>()

const markAnsweringUploadAuthority = <T>(error: T, authority: string | undefined): T => {
	const normalized = authority ? normalizeUploadHostname(authority) : undefined
	if (normalized && error && (typeof error === 'object' || typeof error === 'function')) {
		try {
			ANSWERING_UPLOAD_AUTHORITIES.set(error as object, normalized)
		} catch {}
	}

	return error
}

const answeringUploadAuthority = (error: unknown): string | undefined => {
	try {
		return error && (typeof error === 'object' || typeof error === 'function')
			? ANSWERING_UPLOAD_AUTHORITIES.get(error as object)
			: undefined
	} catch {
		return undefined
	}
}

// resource failures while opening or streaming the local file fail the same
// way on every host; they are only local when they come from the file side,
// since the same codes can also arrive from a socket
const LOCAL_FILE_ERROR_CODES = new Set([
	...LOCAL_UPLOAD_ERROR_CODES,
	'EAGAIN',
	'EBUSY',
	'EIO',
	'EMFILE',
	'ENFILE',
	'ENOMEM',
	'ESTALE'
])

// the raw fs error carries the local path; only its code is kept.
// Bun reports a NUL path as an async stream error where Node throws
// synchronously, so the file-stream handlers map it the same way
const asLocalFileStreamError = (error: unknown): unknown => {
	const code = (error as { code?: unknown })?.code
	return typeof code === 'string' && LOCAL_FILE_ERROR_CODES.has(code) ? sanitizedLocalFileError(error) : error
}

const sanitizedLocalFileError = (error: unknown) => {
	const safe = new Error('Media upload file is not readable') as Error & { code?: string | number }
	const code = uploadErrorCode(error)
	if (code !== undefined) {
		safe.code = code
	}

	return safe
}

/**
 * The name of an upload error, safe to log: a custom transport can put a
 * server reason, a credential or anything else in `name`, so only a short
 * sanitized form is ever reported.
 *
 * @param error - the error
 * @returns the sanitized name, if there is one
 */
export const uploadErrorName = (error: unknown): string | undefined => {
	const ownName = isUploadErrorInstance(error, Error) ? readUploadErrorField(error, 'name') : undefined
	const constructor = readUploadErrorField(error, 'constructor')
	const name = typeof ownName === 'string' && ownName ? ownName : readUploadErrorField(constructor, 'name')
	return typeof name === 'string' && name
		? sanitizeUploadText(sliceWithoutLoneSurrogate(name, 64)) || undefined
		: undefined
}

/**
 * The fields of an upload error that are safe to log together: a custom
 * transport can put a credential in the name or code, so both are
 * sanitized, and only a real HTTP status is reported.
 *
 * @param error - the error
 * @returns the sanitized name, status and code, each when there is one
 */
export const uploadErrorLogFields = (
	error: unknown
): { errorName: string | undefined; errorStatus: number | undefined; errorCode: string | number | undefined } => ({
	errorName: uploadErrorName(error),
	errorStatus: uploadStatusOf(error),
	errorCode: uploadErrorCode(error)
})

/**
 * A logger whose every call is best-effort: a throwing logger (or a
 * throwing getter on it) must not stop an upload, a retry, or a preview
 * that only failed to report itself. Built without spreading the raw
 * logger, whose own getters would run before the guards exist.
 *
 * @param logger - the caller's logger
 * @returns the guarded logger, or undefined
 */
const guardUploadLogger = (logger: ILogger | undefined): { safe: ILogger; hasWarn: boolean } | undefined => {
	if (!logger || (typeof logger !== 'object' && typeof logger !== 'function')) {
		return undefined
	}

	// a child() that returns a non-logger keeps the parent, so a value
	// with no callable log method at all is no logger; a child() that
	// answers asynchronously is no logger either, and its rejection is
	// swallowed like a log call's, or it could take the process down
	const swallowThenable = (value: unknown) => {
		if (value && (typeof value === 'object' || typeof value === 'function')) {
			try {
				void Promise.resolve(value as PromiseLike<unknown>).catch(() => {})
			} catch {}
		}
	}

	// each method and child() is captured once, guarded on its own: a
	// mutating getter must not validate one function and call another,
	// and the captured function still runs with the logger as `this`
	type LogMethod = (obj: unknown, msg?: string) => unknown
	const capture = (read: () => unknown): LogMethod | undefined => {
		try {
			const value = read()
			return typeof value === 'function' ? (value as LogMethod) : undefined
		} catch {
			return undefined
		}
	}

	const methods = {
		trace: capture(() => logger.trace),
		debug: capture(() => logger.debug),
		info: capture(() => logger.info),
		warn: capture(() => logger.warn),
		error: capture(() => logger.error)
	}
	const childMethod = capture(() => logger.child) as ILogger['child'] | undefined
	const hasMethod = Object.values(methods).some(method => !!method)
	// a thenable logger with methods attached is wrapped like any
	// other, so its rejection is swallowed either way
	swallowThenable(logger)
	if (!hasMethod) {
		return undefined
	}

	const call = (method: LogMethod | undefined) => (obj: unknown, msg?: string) => {
		try {
			if (!method) {
				return
			}

			const result: unknown = method.call(logger, obj, msg)
			// a logger that rejects asynchronously must not surface as an
			// unhandled rejection that can take the process down
			if (result && (typeof result === 'object' || typeof result === 'function')) {
				void Promise.resolve(result as PromiseLike<unknown>).catch(() => {})
			}
		} catch {}
	}

	let level = 'silent'
	try {
		const rawLevel: unknown = logger.level
		if (typeof rawLevel === 'string') {
			level = rawLevel
		}
	} catch {}

	const safe: ILogger = {
		level,
		child: bindings => {
			try {
				if (!childMethod) {
					return safe
				}

				const raw: unknown = childMethod.call(logger, bindings)
				swallowThenable(raw)
				// an asynchronously answered child is no logger yet,
				// however many methods ride on the promise: the parent
				// keeps logging instead of the promise's stand-ins
				let thenable = false
				try {
					thenable =
						!!raw &&
						(typeof raw === 'object' || typeof raw === 'function') &&
						typeof (raw as { then?: unknown }).then === 'function'
				} catch {
					thenable = true
				}

				if (thenable) {
					return safe
				}

				const wrapped = guardUploadLogger(raw as ILogger)
				// a partial child without warn would silently eat the
				// parent's warnings instead of keeping its bindings;
				// presence is the captured one, never a re-read
				if (!wrapped?.hasWarn) {
					return safe
				}

				return wrapped.safe
			} catch {
				return safe
			}
		},
		trace: call(methods.trace),
		debug: call(methods.debug),
		info: call(methods.info),
		warn: call(methods.warn),
		error: call(methods.error)
	}
	return { safe, hasWarn: !!methods.warn }
}

/**
 * A best-effort wrapper around a logger: a throwing or asynchronously
 * rejecting logger method never masks the operation it only reports.
 *
 * @param logger - the logger to guard
 * @returns the guarded logger, or undefined when there is no usable logger
 */
export const safeUploadLogger = (logger: ILogger | undefined): ILogger | undefined => guardUploadLogger(logger)?.safe

/**
 * The guarded logger on a holder whose `logger` getter may itself throw:
 * evaluating `options.logger` before the guard exists would let that
 * getter mask the outcome the log call only reports.
 *
 * @param holder - the options or context carrying the logger
 * @returns the guarded logger, or undefined
 */
export const safeUploadLoggerFrom = (holder: { logger?: ILogger } | undefined | null): ILogger => {
	try {
		return (
			safeUploadLogger(holder?.logger) ??
			safeUploadLogger({
				level: 'silent',
				child: () => safeUploadLoggerFrom(undefined),
				trace: () => {},
				debug: () => {},
				info: () => {},
				warn: () => {},
				error: () => {}
			})!
		)
	} catch {
		return safeUploadLoggerFrom(undefined)
	}
}

// a terminal failure is reported in a shape built here, not rethrown as the
// transport made it: a custom dispatcher can put a credential in the message,
// the data or the stack of the error it throws for a status that stops here
type UploadErrorSnapshot = {
	status: number | undefined
	code: string | number | undefined
	ownCode: string | number | undefined
	name: string | undefined
	hostname: string | undefined
	answeringAuthority: string | undefined
	reason: string | undefined
	message: string | undefined
}

// every field is read once, here: a mutating getter must not be able to
// change the status or code between the decision and the report
// Boom's Symbol.hasInstance reads err.isBoom, so a throwing or mutating
// isBoom getter must not discard a real Boom's status; the prototype
// 'typeof' marker Boom sets on its instances decides first, and a
// Boom-shaped plain error still counts
const isBoomUploadError = (error: unknown): boolean =>
	readUploadErrorField(error, 'typeof') === Boom || readUploadErrorField(error, 'isBoom') === true

// one stem list for every credential check: a list copied per site
// drifted, and the reported-hostname filter missed stems the
// sanitizer already knew
const UPLOAD_CREDENTIAL_STEMS: readonly string[] = [
	'auth',
	'token',
	'cookie',
	'authorization',
	'bearer',
	'basic',
	'digest',
	'secret',
	'password',
	'session',
	'apikey',
	'mediaid',
	'metahmac',
	'handle',
	'directpath'
]

// digit and symbol substitutions spell the same credential name
// ('t0ken', '4uth', '$ecret') in text and in a host label, so the
// stem check reads those skeletons too; '1' is both 'i' and 'l'
const leetFoldUploadName = (value: string, one: 'i' | 'l'): string =>
	value.replace(/[01345678@$]/g, char =>
		char === '0'
			? 'o'
			: char === '1'
				? one
				: char === '3'
					? 'e'
					: char === '4' || char === '@'
						? 'a'
						: char === '5' || char === '$'
							? 's'
							: char === '6'
								? 'g'
								: char === '8'
									? 'b'
									: 't'
	)
const leetUploadSkeletons = (value: string): string[] => [
	leetFoldUploadName(value, 'i'),
	leetFoldUploadName(value, 'l')
]

// a hostname can hide a credential in a label
// ('auth-<secret>.example.com'), whether an untrusted error carries it,
// a redirect points at it or the media connection offered it as a host to
// try; only a plain host name is ever reported, in an error or a log
const reportedUploadHostname = (hostname: unknown): string | undefined => {
	const normalized = typeof hostname === 'string' ? normalizeUploadHostname(hostname) : undefined
	if (!normalized) {
		return undefined
	}

	// a punycode label is an opaque encoding channel the stem check
	// cannot see into ('xn--uth-<secret>-…' for a homoglyph stem), so
	// an IDN host is tried but never reported
	if (
		normalized
			.replace(/:\d+$/, '')
			.split('.')
			.some(label => label.startsWith('xn--'))
	) {
		return undefined
	}

	// separators come out before the stem check, so a stem split across
	// labels ('media-id-<secret>', 'media.id.<secret>') is still caught
	const stripped = normalized.replace(/:\d+$/, '').replace(/[^a-z0-9]/g, '')
	const credentialLabel = leetUploadSkeletons(stripped).some(skeleton =>
		UPLOAD_CREDENTIAL_STEMS.some(stem => skeleton.includes(stem))
	)
	return credentialLabel ? undefined : normalized.replace(/:\d+$/, '')
}

const snapshotUploadError = (error: unknown): UploadErrorSnapshot => {
	const isBoom = isBoomUploadError(error)
	const data = isBoom ? readUploadErrorField(error, 'data') : undefined
	const rawReason = readUploadErrorField(data, 'reason')
	const rawMessage = readUploadErrorField(error, 'message')
	const ownCode = uploadErrorOwnCode(error)
	return {
		status: uploadStatusOf(error, { data, isBoom }),
		// the own code is read once, here: a mutating getter must not
		// answer ENOENT to the snapshot and ECONNREFUSED to the
		// terminality decision beside it
		code:
			typeof ownCode === 'string' && ownCode
				? sanitizeUploadText(sliceWithoutLoneSurrogate(ownCode, 64)) ||
					uploadErrorCode(readUploadErrorField(error, 'cause'))
				: ownCode !== undefined
					? ownCode
					: uploadErrorCode(readUploadErrorField(error, 'cause')),
		ownCode,
		name: uploadErrorName(error),
		// reported from the answering authority's provenance alone: a
		// hostname in error data is whatever a custom transport put
		// there, and must not name a host that never answered
		hostname: reportedUploadHostname(answeringUploadAuthority(error)),
		answeringAuthority: answeringUploadAuthority(error),
		reason:
			typeof rawReason === 'string'
				? hasSanitizedUploadReasonMark(error)
					? rawReason || undefined
					: sanitizeUploadText(rawReason) || undefined
				: undefined,
		message: typeof rawMessage === 'string' ? sanitizeUploadText(rawMessage) || undefined : undefined
	}
}

const safeTerminalUploadError = (
	error: unknown,
	hostname: string,
	snapshot: UploadErrorSnapshot = snapshotUploadError(error)
): Boom => {
	const { status, code, reason } = snapshot
	// past a cross-host redirect the answering host is the snapshot's, or
	// unreportable; the offered host beside it did not answer
	const reportedHostname =
		snapshot.answeringAuthority !== undefined || hasRedirectedUploadFailureMark(error)
			? snapshot.hostname
			: reportedUploadHostname(hostname)
	const message =
		snapshot.message || (status !== undefined ? `Media upload failed with status ${status}` : 'Media upload failed')
	const safe = new Boom(message, {
		statusCode: status !== undefined && status >= 400 ? status : status !== undefined ? 502 : 500,
		data: {
			...(status !== undefined ? { status } : {}),
			...(reportedHostname ? { hostname: reportedHostname } : {}),
			...(reason ? { reason } : {}),
			...(code !== undefined ? { code } : {})
		}
	})
	if (code !== undefined) {
		;(safe as Boom & { code?: string | number }).code = code
	}

	return reason ? markSanitizedUploadReason(safe) : safe
}

// A transport failure is snapshotted once, here, and carried on a wrapper
// built from that snapshot: the host loop then decides and reports from the
// same values, and a mutating getter cannot split the two. A status the
// server answered with wins over a stream failure beside it.
const classifyTransportFailure = (
	error: unknown,
	streamError: unknown,
	timedOut = false,
	authority?: string
): unknown => {
	// classification is final: a redirect leg re-entering here with the
	// wrapper an inner leg built must not re-decide it, or a code the
	// inner leg only adopted from a cause chain for reporting would
	// become the wrapper's own code and stop every host
	try {
		if (error && (typeof error === 'object' || typeof error === 'function') && CLASSIFIED_UPLOAD_FAILURE in error) {
			return error
		}
	} catch {}

	const rawSnapshot = snapshotUploadError(error)
	// a 502 invented while sanitizing a transport failure is not a
	// status the host answered with: it must not outrank the file
	// stream failure beside it, or a local EMFILE would fail over
	const errorSnapshot = isSanitizedRequestFailure(error) ? { ...rawSnapshot, status: undefined } : rawSnapshot
	const fromStream = errorSnapshot.status === undefined && streamError !== undefined && streamError !== error
	const snapshot =
		errorSnapshot.status === undefined && timedOut && !fromStream
			? snapshotUploadError(new Error('Upload timeout'))
			: fromStream
				? snapshotUploadError(streamError)
				: errorSnapshot
	// a mark an inner redirect leg already set survives this leg's
	// classification: the file stream failure it classified (EMFILE
	// while re-POSTing) is local however many legs wrap it, and the
	// outer leg's own code check would not see it as one
	// a local code adopted from a cause chain is reporting material, not
	// proof the local file failed: only the outer or stream error's own
	// code stops every host
	const ownCode = snapshot.ownCode
	const local =
		hasNonRetryableUploadMark(error) ||
		(typeof ownCode === 'string' &&
			(fromStream || streamError === error
				? LOCAL_FILE_ERROR_CODES.has(ownCode)
				: LOCAL_UPLOAD_ERROR_CODES.has(ownCode)))
	const message =
		snapshot.message ||
		(snapshot.status !== undefined ? `Media upload failed with status ${snapshot.status}` : 'Media upload failed')
	const wrapper =
		snapshot.status !== undefined
			? new Boom(message, {
					statusCode: snapshot.status >= 400 ? snapshot.status : 502,
					data: {
						status: snapshot.status,
						...(snapshot.hostname ? { hostname: snapshot.hostname } : {}),
						...(snapshot.reason ? { reason: snapshot.reason } : {}),
						...(snapshot.code !== undefined ? { code: snapshot.code } : {})
					}
				})
			: new Error(message)
	if (snapshot.code !== undefined) {
		;(wrapper as Error & { code?: string | number }).code = snapshot.code
	}

	if (snapshot.name) {
		wrapper.name = snapshot.name
	}

	if (isInvalidUploadResponse(error)) {
		Object.defineProperty(wrapper, INVALID_UPLOAD_RESPONSE, { value: true })
	}

	if (hasRedirectedUploadFailureMark(error)) {
		Object.defineProperty(wrapper, REDIRECTED_UPLOAD_FAILURE, { value: true })
	}

	// an inner redirect leg's answering authority survives this leg's
	// classification; only a failure with none yet takes this leg's
	markAnsweringUploadAuthority(wrapper, answeringUploadAuthority(error) ?? authority)

	Object.defineProperty(wrapper, CLASSIFIED_UPLOAD_FAILURE, { value: true })
	if (snapshot.status !== undefined && snapshot.reason) {
		markSanitizedUploadReason(wrapper)
	}

	return local ? markNonRetryableUploadError(wrapper) : wrapper
}

// Upload URLs carry the media-connection auth, so neither a server reason nor a transport
// message may echo one into an error or a log line. This is best-effort redaction of the
// credential names an upload itself carries, in their compound spellings too
// (auth_token, media-id), not a guarantee against arbitrary obfuscation.
// A control character can split a name ('Cook\x01ie:') or stand where a separator
// belongs ('Bearer\x01<token>'), so runs of them become a sentinel the scanner
// treats as both an intra-name joiner and a separator, instead of a plain space
// that would put the name beyond matching.
const SANITIZE_SENTINEL = '\u0001'
const isSanitizeNameChar = (char: string | undefined): boolean => !!char && /[A-Za-z0-9_.\-]/.test(char)
const isSanitizeSpace = (char: string | undefined): boolean => char === ' ' || char === '\r' || char === '\n'
// one delimiter set for every spacing loop: a delimiter spelled raw,
// percent-encoded or inside an empty-quoted token is the same spacing,
// so no loop may recognize a narrower set than the others
const SANITIZE_DELIMITERS = ';,&=:@#()[]{}<>|/\\!?*+~^$`%-_.'

// A linear scan, not a regex: a server reason is attacker-shaped input, and the
// previous patterns backtracked for tens of seconds on a long tab run or a
// repeated credential stem inside the admitted slice. Each character is
// visited once; a credential name is one token (control characters and tabs
// have already collapsed to the sentinel, which joins a split name), and its
// value is consumed to its closing quote, to the end of the slice when that
// quote never comes, or to the next delimiter when unquoted.
// an empty or delimiter-only quoted token ('""', '"%3D"', '"\t"') is
// a percent-encoded separator or joiner is the character it encodes,
// however it is spelled: the raw scanner treats every control, format
// character, unicode space and delimiter as spacing, so the encoded
// spelling ('auth%00…', 'au%01th=', 'auth%c2%a0…', 'auth%2500…') is
// spacing too, not a short allowlist of hex pairs. One recognizer for
// every loop, bounded by the admitted slice
const sanitizeUtf8Decoder = new TextDecoder('utf-8', { fatal: true })
const percentSanitizeSeparatorEnd = (text: string, from: number): number | undefined => {
	if (text[from] !== '%') {
		return undefined
	}

	// layered encoding ('%2500' for '%00') names the same separator,
	// per byte: a layered multi-byte character ('%25c2%25a0' for NBSP)
	// decodes to the same separator under repeated percent-decoding
	const byteAt = (at: number): { byte: number; end: number } | undefined => {
		let pairAt = at
		// '%25' is a layered separator only when a hex pair follows
		// it ('%2500'); before a name ('%25key') it is an encoded
		// '%' delimiter itself
		while (
			text.slice(pairAt, pairAt + 2).toLowerCase() === '25' &&
			/^[0-9a-fA-F]{2}$/.test(text.slice(pairAt + 2, pairAt + 4))
		) {
			pairAt += 2
		}

		const hex = text.slice(pairAt, pairAt + 2)
		return /^[0-9a-fA-F]{2}$/.test(hex) ? { byte: parseInt(hex, 16), end: pairAt + 2 } : undefined
	}

	const firstByte = byteAt(from + 1)
	if (firstByte === undefined) {
		return undefined
	}

	const first = firstByte.byte

	const byteCount = first < 0x80 ? 1 : first < 0xe0 ? 2 : first < 0xf0 ? 3 : first < 0xf8 ? 4 : 0
	if (!byteCount) {
		return undefined
	}

	const bytes = [first]
	let end = firstByte.end
	while (bytes.length < byteCount) {
		if (text[end] !== '%') {
			return undefined
		}

		const next = byteAt(end + 1)
		if (next === undefined) {
			return undefined
		}

		bytes.push(next.byte)
		end = next.end
	}

	let decoded: string
	if (byteCount === 1) {
		decoded = String.fromCharCode(first)
	} else {
		try {
			decoded = sanitizeUtf8Decoder.decode(new Uint8Array(bytes))
		} catch {
			return undefined
		}
	}

	const code = decoded.codePointAt(0)!
	// a percent-encoded fullwidth or small-form delimiter ('%ef%bc%9a'
	// for a fullwidth colon) is the ASCII delimiter it folds to
	const foldedPunctuation = decoded.normalize('NFKC')
	const isSeparator =
		(foldedPunctuation.length === 1 && ';,&=:@#()[]{}<>|/\\!?*+~^$`%\'\"-_.'.includes(foldedPunctuation)) ||
		code <= 0x20 ||
		(code >= 0x7f && code <= 0x9f) ||
		/[\p{Cf}\p{M}]/u.test(decoded) ||
		'\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000'.includes(
			decoded
		) ||
		';,&=:@#()[]{}<>|/\\!?*+~^$`%\'"-_.'.includes(decoded)
	return isSeparator ? end : undefined
}

// spacing like a stacked delimiter, wherever spacing is skipped; one
// recognizer for every loop, bounded by the admitted slice
const emptyQuotedSanitizeEnd = (text: string, from: number): number | undefined => {
	// an escaped opening quote ('\""', "\''") is the same empty token, as
	// are literal line breaks inside it ('"\n"'), which spacing elsewhere
	// already treats as a separator
	const escapedOpening = text[from] === '\\' && (text[from + 1] === '"' || text[from + 1] === "'")
	const openingAt = escapedOpening ? from + 1 : from
	if (text[openingAt] !== '"' && text[openingAt] !== "'") {
		return undefined
	}

	let index = openingAt + 1
	for (;;) {
		const char = text[index]
		if (char === '"' || char === "'") {
			return index + 1
		}

		// an escaped closing quote closes a plain opening too, when
		// everything before it was spacing ('"\n\\"')
		if (char === '\\' && (text[index + 1] === '"' || text[index + 1] === "'")) {
			return index + 2
		}

		// a literal escape for whitespace ('"\\n"', '"\\t"') is the same
		// spacing as the character it names
		if (char === '\\' && !!text[index + 1] && 'nrtvf'.includes(text[index + 1]!)) {
			index += 2
			continue
		}

		const percentSeparator = percentSanitizeSeparatorEnd(text, index)
		if (percentSeparator !== undefined) {
			index = percentSeparator
			continue
		}

		if (
			char === ' ' ||
			char === '\r' ||
			char === '\n' ||
			char === SANITIZE_SENTINEL ||
			(!!char && SANITIZE_DELIMITERS.includes(char)) ||
			(!!char && /\p{M}/u.test(char))
		) {
			index++
			continue
		}

		return undefined
	}
}

// index scans, not anchored regexes: a long delimiter run followed by a
// non-delimiter made the trailing-delimiter replace quadratic
const isAllSanitizeDelimiters = (token: string): boolean => {
	if (!token) {
		return false
	}

	for (const char of token) {
		if (!';,&=:'.includes(char)) {
			return false
		}
	}

	return true
}

const isPercentSanitizeSeparator = (token: string): boolean => percentSanitizeSeparatorEnd(token, 0) === token.length

// spacing in every spelling the scanner already treats as spacing,
// stacked in any order: spaces, sentinels, empty-quoted tokens and
// percent-encoded separators, plus plain delimiters where they count
const skipSanitizeSpacing = (text: string, from: number, delimiters = false): number => {
	let index = from
	for (;;) {
		// a percent-encoded separator is consumed whole before its
		// '%' can be spent as a raw delimiter ('auth %25 <secret>')
		const emptyQuoted = emptyQuotedSanitizeEnd(text, index)
		if (emptyQuoted !== undefined) {
			index = emptyQuoted
			continue
		}

		const percentSeparator = percentSanitizeSeparatorEnd(text, index)
		if (percentSeparator !== undefined) {
			index = percentSeparator
			continue
		}

		if (
			isSanitizeSpace(text[index]) ||
			text[index] === SANITIZE_SENTINEL ||
			(delimiters && !!text[index] && SANITIZE_DELIMITERS.includes(text[index]!))
		) {
			index++
			continue
		}

		return index
	}
}

// a plain space joins a split name only inside a run that also carries
// a recognized joiner spelling ('au\n th=', 'au ""th='): spaces alone
// never join ('au th='), so the run is accepted only when a sentinel,
// line break, empty-quoted token or percent separator is in it. The
// memo remembers each visited boundary's run end and whether the run
// from there was recognized, so rescanning a run that joined nothing
// stays one lookup instead of quadratic in the admitted slice
type SanitizeJoinerRun = { end: number; recognized: boolean }
const sanitizeJoinerRun = (text: string, from: number, memo?: Map<number, SanitizeJoinerRun>): SanitizeJoinerRun => {
	let end = from
	let recognizedCount = 0
	const visited: { at: number; recognizedCount: number }[] = []
	for (;;) {
		const memoized = memo?.get(end)
		if (memoized) {
			if (memoized.recognized) {
				recognizedCount++
			}

			end = memoized.end
			break
		}

		visited.push({ at: end, recognizedCount })
		let progressed = false
		while (text[end] === ' ' || text[end] === SANITIZE_SENTINEL || text[end] === '\r' || text[end] === '\n') {
			if (text[end] !== ' ') {
				recognizedCount++
			}

			end++
			progressed = true
		}

		if (progressed) {
			continue
		}

		const emptyQuoted = emptyQuotedSanitizeEnd(text, end)
		if (emptyQuoted !== undefined) {
			recognizedCount++
			end = emptyQuoted
			continue
		}

		const percentJoiner = percentSanitizeSeparatorEnd(text, end)
		if (percentJoiner !== undefined) {
			recognizedCount++
			end = percentJoiner
			continue
		}

		break
	}

	if (memo) {
		for (const visitedAt of visited) {
			memo.set(visitedAt.at, { end, recognized: recognizedCount > visitedAt.recognizedCount })
		}
	}

	return { end, recognized: recognizedCount > 0 }
}

const trimSanitizeDelimiters = (token: string): string => {
	let end = token.length
	while (end > 0 && ':;,&='.includes(token[end - 1]!)) {
		end--
	}

	return token.slice(0, end)
}

const redactUploadCredentials = (text: string): string => {
	type CredentialKind = { isScheme: boolean; isHeader: boolean; isCredential: boolean }
	// the kind of a name is tracked incrementally as sentinel-joined segments
	// arrive: rescanning the joined prefix per segment made a name split by
	// single control characters quadratic inside the admitted slice
	type KindState = CredentialKind & { tail: string; strippedTail: string; strippedLength: number }
	const emptyKind = (): KindState => ({
		isScheme: false,
		isHeader: false,
		isCredential: false,
		tail: '',
		strippedTail: '',
		strippedLength: 0
	})
	const extendKind = (state: KindState, segment: string): KindState => {
		const chunk = segment.toLowerCase()
		const combined = state.tail + chunk
		const stripped = state.strippedTail + chunk.replace(/[-_.]/g, '')
		const isScheme =
			state.isScheme || combined.includes('bearer') || combined.includes('basic') || combined.includes('digest')
		const isHeader = state.isHeader || combined.includes('cookie') || combined.includes('authorization')
		return {
			isScheme,
			isHeader,
			isCredential:
				state.isCredential ||
				isScheme ||
				isHeader ||
				// separators come out before the stem check, so a stem
				// split across them ('au-th-<secret>.example.com') is
				// still the credential label it spells
				UPLOAD_CREDENTIAL_STEMS.some(stem => stripped.includes(stem)),
			tail: combined.slice(-16),
			strippedTail: stripped.slice(-16),
			strippedLength: state.strippedLength + chunk.replace(/[-_.]/g, '').length
		}
	}

	let result = ''
	let index = 0
	// a joiner run that joins nothing is rescanned from every segment
	// inside it ('x %3d%3d…'), which is quadratic in the admitted
	// slice; remembering where each visited run ends makes the next
	// scan of the same run one lookup
	const joinerRunEnds = new Map<number, SanitizeJoinerRun>()
	while (index < text.length) {
		const char = text[index]!
		const quotedName = (char === '"' || char === "'") && isSanitizeNameChar(text[index + 1])
		if (!quotedName && !isSanitizeNameChar(char)) {
			result += char
			index++
			continue
		}

		const nameStart = index
		if (quotedName) {
			index++
		}

		let segmentEnd = index
		while (isSanitizeNameChar(text[segmentEnd])) {
			segmentEnd++
		}

		let kind = extendKind(emptyKind(), text.slice(index, segmentEnd))
		let joinedTaint = false
		index = segmentEnd

		// a sentinel, a line break or an empty-quoted token joins a split
		// name only until the name is already a credential; after that it
		// is the separator ('auth\x01<secret>', 'au\nth=<secret>',
		// 'auth""<secret>'), and a run mixing them ('au\u200b\x01th=')
		// is one joiner, not two. The token may carry spacing of its own
		// ('media"\n"id', 'med";"ia id', 'author""ization:') and still
		// join, under the same newly/progresses rule below, so the '":"'
		// of '"cookie":"<value>"' never swallows the value as a segment
		for (;;) {
			const joinerRun = sanitizeJoinerRun(text, index, joinerRunEnds)
			const joinerEnd = joinerRun.end
			if (!joinerRun.recognized || joinerEnd === index || !isSanitizeNameChar(text[joinerEnd])) {
				break
			}

			segmentEnd = joinerEnd
			while (isSanitizeNameChar(text[segmentEnd])) {
				segmentEnd++
			}

			const segment = text.slice(joinerEnd, segmentEnd)
			const joined = extendKind(kind, segment)
			// a segment can also complete a split stem ('bea\x01rer')
			const completes = (stem: string) =>
				segment.length < stem.length &&
				joined.tail.endsWith(stem) &&
				kind.tail.endsWith(stem.slice(0, stem.length - segment.length))
			const completesStem =
				completes('bearer') ||
				completes('basic') ||
				completes('digest') ||
				completes('cookie') ||
				completes('authorization') ||
				['bearer', 'basic', 'digest', 'cookie', 'authorization'].includes(segment.toLowerCase())
			if (completes('bearer') || completes('basic') || completes('digest')) {
				joined.isScheme = true
				joined.isCredential = true
			}

			if (completes('cookie') || completes('authorization')) {
				joined.isHeader = true
				joined.isCredential = true
			}

			// 'Author\x01ization' still joins: the joined name is a header,
			// even though its first half already contains a credential stem,
			// and so does a segment that is on its way to one
			// ('token\x01author\x01ization:')
			// the segment itself must be on its way to a stem
			// ('token\x01author\x01ization:'): a joined tail merely ending
			// in a stem's first letter is a secret that ends in a/b/c/d
			// behind a separator ('auth\u200b<secret>a'), not a split name
			const segmentLower = segment.toLowerCase()
			const progresses = ['cookie', 'authorization', 'bearer', 'basic', 'digest'].some(
				stem => segmentLower.length >= 2 && segmentLower.length < stem.length && stem.startsWith(segmentLower)
			)
			const newly = completesStem || (joined.isHeader && !kind.isHeader) || (joined.isScheme && !kind.isScheme)
			if (kind.isCredential && !newly && !progresses) {
				break
			}

			// a joined segment that is not clean stem material may be
			// a secret glued to a stem ('auth\u200b<secret>bearer'):
			// the whole token is then the credential, not a name
			const cleanSegment =
				completesStem ||
				progresses ||
				segmentLower
					.split(/[-_.]/)
					.every(part =>
						[
							'auth',
							'token',
							'cookie',
							'authorization',
							'bearer',
							'basic',
							'digest',
							'media',
							'id',
							'secret',
							'password',
							'session',
							'api',
							'key',
							'meta',
							'hmac',
							'handle',
							'direct',
							'path'
						].includes(part)
					)
			if (kind.isCredential && !cleanSegment) {
				joinedTaint = true
			}

			kind = joined
			index = segmentEnd
		}

		// an empty quoted token glued to the name ('auth"" <secret>') is
		// spacing, not the name's closing quote followed by a stray one;
		// a quoted name's closing quote is just that, though: in
		// '"cookie":"<value>"' the '":"' is closing quote, separator and
		// opening value quote, not an empty token swallowing all three
		const gluedEmptyQuoted = quotedName ? undefined : emptyQuotedSanitizeEnd(text, index)
		let quoteAfterName = false
		if (gluedEmptyQuoted !== undefined) {
			index = gluedEmptyQuoted
		} else if (text[index] === '"' || text[index] === "'") {
			// a quote after the name closes it whichever kind opened it, or
			// none: '"auth\'=...' and 'auth"=...' name the same credential,
			// and glued to the value ('Bearer"<secret>"', 'media"id" …')
			// it is the separator itself
			quoteAfterName = true
			index++
		}

		// 'media id' is the one compound whose halves are not stems alone;
		// the space spelling names the same credential as 'media-id', and
		// either half may itself be split, with empty-quoted spacing in
		// any position ('media""id', 'media "\n" id', 'media id""<secret>')
		let compoundSpacerAfter = false
		let compoundGluedSuffix = false
		// the joined name itself decides, not the raw slice: an
		// empty-quoted token glued to the first half may carry spacing
		// inside it ('media"\n" id'), which the slice would keep and
		// the endsWith check would then miss. Every spaced compound
		// ('media id', 'api key', 'direct path', 'meta hmac') is read
		// the same way, with any spacing or delimiter spelling between
		// or inside its halves and a quoted half either side
		const compound = (
			[
				['media', 'id'],
				['api', 'key'],
				['direct', 'path'],
				['meta', 'hmac']
			] as const
		).find(
			([first]) =>
				kind.tail.endsWith(first) ||
				kind.strippedTail.endsWith(first) ||
				// a short glued suffix still names the compound
				// ('apix key=…', 'directx path: …'); a longer head is
				// a word of its own ('apiculture key=…', 'capital key=…')
				(kind.strippedLength <= first.length + 2 && kind.strippedTail.startsWith(first))
		)
		if (!kind.isCredential && compound) {
			const second = compound[1]
			let secondStart = index
			for (;;) {
				secondStart = skipSanitizeSpacing(text, secondStart, true)
				const quoteAt =
					text[secondStart] === '\\' && (text[secondStart + 1] === '"' || text[secondStart + 1] === "'")
						? secondStart + 1
						: text[secondStart] === '"' || text[secondStart] === "'"
							? secondStart
							: undefined
				if (quoteAt !== undefined && text[skipSanitizeSpacing(text, quoteAt + 1, true)]?.toLowerCase() === second[0]) {
					secondStart = quoteAt + 1
					continue
				}

				break
			}

			let secondEnd = secondStart
			for (const letter of second) {
				if (secondEnd > secondStart) {
					secondEnd = skipSanitizeSpacing(text, secondEnd, true)
				}

				if (text[secondEnd]?.toLowerCase() !== letter) {
					secondEnd = secondStart
					break
				}

				secondEnd++
			}

			const spacerEvidence = gluedEmptyQuoted !== undefined || quoteAfterName || secondStart > index
			if (spacerEvidence && secondEnd > secondStart) {
				kind = { ...kind, isCredential: true }
				index = secondEnd
				// a glued suffix ('media id-token', 'api keys=',
				// 'api key<secret>') is part of the name; a quote after
				// the second half is spacing before the value, not a
				// suffix that swallows the secret glued behind it
				const suffixStart = index
				while (isSanitizeNameChar(text[index])) {
					index++
				}

				compoundGluedSuffix = index > suffixStart

				compoundSpacerAfter = skipSanitizeSpacing(text, index, true) > index
				if (!compoundSpacerAfter && (text[index] === '"' || text[index] === "'")) {
					while (text[index] === '"' || text[index] === "'") {
						index++
					}

					compoundSpacerAfter = true
				}
			}
		}

		const { isHeader, isCredential } = kind
		if (!isCredential) {
			result += text.slice(nameStart, index)
			continue
		}

		// a credential-shaped host name in the text itself
		// ('auth-<secret>.example.com') is the credential, not a name
		// whose value follows it, so the token is redacted whole. The
		// root-dot, underscore, empty-label and leading-separator
		// spellings ('auth-<secret>.example.com.', 'auth_<secret>…',
		// 'auth-<secret>..example.com', '_<secret>.auth…') name the
		// same host, and so does a single label whose stem carries a
		// suffix that is not itself a credential name ('auth-<secret>',
		// where 'auth-token' is a name whose value follows it)
		// every joiner spelling the scanner joined the name across comes
		// out before the host-shape check, or a stem completed across
		// CR/LF or a percent separator ('au\r\nth-<secret>.example.com',
		// 'au%01th-…') fails the shape gate and the host is echoed whole
		let nameText = ''
		for (let at = nameStart; at < index; ) {
			const percentJoiner = percentSanitizeSeparatorEnd(text, at)
			const emptyQuoted = emptyQuotedSanitizeEnd(text, at)
			if (percentJoiner !== undefined && percentJoiner <= index) {
				at = percentJoiner
			} else if (emptyQuoted !== undefined && emptyQuoted <= index) {
				at = emptyQuoted
			} else {
				if (!['"', "'", SANITIZE_SENTINEL, '\r', '\n', ' '].includes(text[at]!)) {
					nameText += text[at]
				}

				at++
			}
		}

		nameText = nameText.toLowerCase()
		const credentialStems = UPLOAD_CREDENTIAL_STEMS
		// a stem part with a non-stem suffix after it ('foo-auth-<secret>',
		// 'media-id-<secret>'); 'auth-token' and 'media-id-token' are
		// credential names, whose value is what follows them
		const labelParts = nameText.split(/[-_.]/)
		const singleLabelHost = labelParts.some((part, partIndex) => {
			const stemParts = part === 'media' && labelParts[partIndex + 1] === 'id' ? 2 : 1
			// a stem glued inside a part ('xbearer-<secret>',
			// 'media id-<secret>') labels the host the same way
			const stemmed = stemParts === 2 || credentialStems.some(stem => part.replace(/ /g, '').includes(stem))
			if (!stemmed) {
				return false
			}

			const suffix = labelParts.slice(partIndex + stemParts).join('')
			return !!suffix && !credentialStems.includes(suffix)
		})
		// a glued token is a pure name only when it segments wholly into
		// name pieces ('authToken', 'mediaId'); glued to anything else
		// ('auth<secret>', 'authentication') it is the credential, the
		// same as its separated spelling ('auth-<secret>')
		const namePieces = [
			...credentialStems,
			'media',
			'id',
			'refresh',
			'access',
			'api',
			'key',
			'meta',
			'hmac',
			'direct',
			'path'
		]
		const strippedName = nameText.replace(/[^a-z0-9]/g, '')
		const segmentable = (() => {
			const reachable = new Array<boolean>(strippedName.length + 1).fill(false)
			reachable[0] = true
			for (let at = 0; at < strippedName.length; at++) {
				if (!reachable[at]) continue
				for (const piece of namePieces) {
					if (strippedName.startsWith(piece, at)) reachable[at + piece.length] = true
				}
			}

			return reachable[strippedName.length]
		})()
		const pureName =
			labelParts.filter(Boolean).length <= 1
				? segmentable
				: labelParts.filter(Boolean).every(part => namePieces.includes(part))
		const redactName =
			compoundGluedSuffix ||
			joinedTaint ||
			(credentialStems.some(stem => nameText.replace(/[^a-z0-9]/g, '').includes(stem)) &&
				/^[a-z0-9_. -]+$/.test(nameText) &&
				(nameText.includes('.') || singleLabelHost || !pureName))

		// spacing and stacked delimiters in any spelling sit between the
		// name and its value ('auth\t: <secret>', 'auth @ <secret>',
		// 'media id""<secret>'); the value is the token after all of it
		const spacedEnd = skipSanitizeSpacing(text, index, true)
		let separatorEnd: number | undefined
		if (
			(spacedEnd > index || gluedEmptyQuoted !== undefined || quoteAfterName || compoundSpacerAfter) &&
			spacedEnd < text.length
		) {
			separatorEnd = spacedEnd
		} else if (text[index] === '"' || text[index] === "'" || text[index] === '\\') {
			// escaped quotes from a truncated JSON body sit between the
			// name and its value: '\"auth\":\"<secret>\"'
			separatorEnd = index
		}

		if (separatorEnd === undefined) {
			result += redactName ? '[redacted]' : text.slice(nameStart, index)
			continue
		}

		const valueStart = skipSanitizeSpacing(text, separatorEnd, true)
		const redactedPrefix =
			text.slice(valueStart, valueStart + 8) === 'redacted' &&
			text[valueStart + 8] === ']' &&
			text[separatorEnd - 1] === '['

		if (
			!isHeader &&
			redactedPrefix &&
			(text[valueStart + 9] === undefined || ';, &\r\n'.includes(text[valueStart + 9]!))
		) {
			// already redacted by an earlier pass; keep it stable instead
			// of stacking another bracket pair on every pass. A secret
			// glued to the bracket ('auth: [redacted]<secret>') or a
			// header value behind it ('cookie: [redacted]a; b=…') is
			// not that earlier pass, so it is consumed as a value below
			result += redactName ? '[redacted]' : `${text.slice(nameStart, separatorEnd)}redacted]`
			index = valueStart + 9
			continue
		}

		if (valueStart >= text.length) {
			result += redactName ? '[redacted]' : text.slice(nameStart, index)
			continue
		}

		const quotedValueEnd = (from: number): number | undefined => {
			const quoteAt =
				text[from] === '\\' && (text[from + 1] === '"' || text[from + 1] === "'")
					? from + 1
					: text[from] === '"' || text[from] === "'"
						? from
						: undefined
			if (quoteAt === undefined) {
				return undefined
			}

			const quote = text[quoteAt]!
			let end = quoteAt + 1
			while (end < text.length && text[end] !== quote) {
				// an escaped quote is part of the value, so the tail after it
				// cannot leak; a quote that never closes consumes the rest
				// of the slice, which the input cap may itself have cut off
				end += text[end] === '\\' ? 2 : 1
			}

			return end < text.length ? end + 1 : end
		}

		// a cookie or authorization value is the rest of its line, folded
		// continuation lines included, not just the first pair or word; a
		// quoted pair value may itself span lines, and the newline inside
		// the quotes is not a fold boundary
		const headerLineEnd = (from: number): number => {
			let end = from
			while (end < text.length) {
				const quotedEnd = quotedValueEnd(end)
				if (quotedEnd !== undefined) {
					end = quotedEnd
					continue
				}

				if (text[end] === '\n') {
					// a folded continuation may be led by any spacing
					// spelling the scanner treats as spacing, not only
					// a plain space ('\n""b=…', '\n%20b=…', '\n; b=…').
					// Jump over the run instead of rescanning it from
					// every newline, which is quadratic in a fold run
					const spacingEnd = skipSanitizeSpacing(text, end + 1, true)
					if (spacingEnd === end + 1) {
						break
					}

					end = spacingEnd
					continue
				}

				end++
			}

			return end
		}

		let valueEnd = valueStart
		if (isHeader) {
			valueEnd = headerLineEnd(valueEnd)
		} else {
			valueEnd = quotedValueEnd(valueStart) ?? valueStart
			// a tail glued to a quoted value, or a quote inside an unquoted
			// one, is still the same credential; a scheme value that starts
			// with a delimiter ('Bearer &<secret>') is consumed whole too
			const quotedDelimiter =
				valueEnd > valueStart + 1 &&
				(text[valueStart] === '"' || text[valueStart] === "'") &&
				[...text.slice(valueStart + 1, valueEnd - 1)].every(char => SANITIZE_DELIMITERS.includes(char))
			const delimiterValue = quotedDelimiter || [';', ',', '&', '=', ':'].includes(text[valueStart]!)
			while (
				valueEnd < text.length &&
				!isSanitizeSpace(text[valueEnd]) &&
				(delimiterValue || (text[valueEnd] !== ';' && text[valueEnd] !== ',' && text[valueEnd] !== '&'))
			) {
				valueEnd++
			}

			if (delimiterValue) {
				// 'Bearer & <secret>': the token after the delimiter is the
				// value, and stacked delimiters ('auth: ; ; <secret>') do not
				// spend that token on another delimiter
				for (;;) {
					let tokenStart = valueEnd
					while (isSanitizeSpace(text[tokenStart]) || text[tokenStart] === SANITIZE_SENTINEL) {
						tokenStart++
					}

					if (tokenStart === valueEnd || tokenStart >= text.length) {
						break
					}

					valueEnd = quotedValueEnd(tokenStart) ?? tokenStart
					while (valueEnd < text.length && !isSanitizeSpace(text[valueEnd])) {
						valueEnd++
					}

					if (
						!isAllSanitizeDelimiters(text.slice(tokenStart, valueEnd)) &&
						!isPercentSanitizeSeparator(text.slice(tokenStart, valueEnd)) &&
						emptyQuotedSanitizeEnd(text, tokenStart) !== valueEnd
					) {
						break
					}
				}
			}
		}

		// a compound suffix behind any joiner spelling ('auth\x01y:',
		// 'auth""y:', 'auth%01y:', 'auth\ny:') leaves the secret as the
		// token after the value; consume it too, unless the value is
		// itself a nested name the loop below handles. The glued and
		// quote flags cover the joiner already consumed before index
		const separatorText = text.slice(index, separatorEnd)
		let joinedCompound = gluedEmptyQuoted !== undefined || quoteAfterName
		for (let at = 0; !joinedCompound && at < separatorText.length; at++) {
			joinedCompound =
				separatorText[at] === SANITIZE_SENTINEL ||
				separatorText[at] === '\r' ||
				separatorText[at] === '\n' ||
				emptyQuotedSanitizeEnd(separatorText, at) !== undefined ||
				percentSanitizeSeparatorEnd(separatorText, at) !== undefined
		}

		if (!isHeader && joinedCompound) {
			const valueToken = text
				.slice(valueStart, valueEnd)
				.toLowerCase()
				.replace(/%(?:25)*[0-9a-f]{2}/g, '')
				.replace(/[^a-z0-9]/g, '')
			const nestedValue = UPLOAD_CREDENTIAL_STEMS.some(stem => valueToken.includes(stem))
			let nextStart = valueEnd
			while (isSanitizeSpace(text[nextStart]) || text[nextStart] === SANITIZE_SENTINEL) {
				nextStart++
			}

			if (!nestedValue && nextStart < text.length) {
				// a scheme, delimiter or 'media' token after the value is
				// not the secret itself; the token after it is
				for (;;) {
					const tokenStart = nextStart
					valueEnd = quotedValueEnd(tokenStart) ?? tokenStart
					while (valueEnd < text.length && !isSanitizeSpace(text[valueEnd])) {
						valueEnd++
					}

					const rawConsumed = text.slice(tokenStart, valueEnd).toLowerCase()
					const consumed = trimSanitizeDelimiters(rawConsumed)
					nextStart = valueEnd
					while (isSanitizeSpace(text[nextStart]) || text[nextStart] === SANITIZE_SENTINEL) {
						nextStart++
					}

					let peekEnd = nextStart
					while (peekEnd < text.length && !isSanitizeSpace(text[peekEnd])) {
						peekEnd++
					}

					const peekIsNameSegment = /[:=]["']?$/.test(text.slice(nextStart, peekEnd))
					if (
						nextStart >= text.length ||
						!(
							peekIsNameSegment ||
							/[:=]$/.test(rawConsumed) ||
							['bearer', 'basic', 'digest', 'media', 'id'].includes(consumed.replace(/["']/g, '').split('%')[0]!) ||
							isAllSanitizeDelimiters(rawConsumed) ||
							isPercentSanitizeSeparator(rawConsumed) ||
							emptyQuotedSanitizeEnd(rawConsumed, 0) === rawConsumed.length
						)
					) {
						break
					}
				}
			}
		}

		if (!isHeader) {
			// a nested credential name is not the value itself:
			// 'auth: Bearer <secret>' and 'token=Bearer <secret>' carry the
			// secret in the token after the scheme or name
			let tokenStart = valueStart
			let forceConsume = false
			for (;;) {
				// a nested name split across CR/LF is the same name a primary
				// scan joins ('auth: Bea\r\nrer <secret>'): the value token
				// stops at the line break, so extend it across joiner runs
				// while the joined segments are on their way to a stem
				{
					const stems = UPLOAD_CREDENTIAL_STEMS
					let joined = text
						.slice(tokenStart, valueEnd)
						.toLowerCase()
						.replace(/[^a-z0-9]/g, '')
					let scanEnd = valueEnd
					for (;;) {
						let joinerEnd = scanEnd
						let joinerRecognized = false
						// 'media id' is the one compound whose halves are
						// separated by spacing, so a split 'medi\na' still
						// reaches its 'id' across the space
						if (joined.endsWith('media')) {
							joinerEnd = skipSanitizeSpacing(text, joinerEnd, true)
							joinerRecognized = joinerEnd > scanEnd
						}

						const joinerRun = sanitizeJoinerRun(text, joinerEnd)
						joinerEnd = joinerRun.end
						joinerRecognized = joinerRecognized || joinerRun.recognized
						if (!isSanitizeNameChar(text[joinerEnd])) {
							// the value token stops at the space inside an
							// empty-quoted joiner ('Bea" "rer'), so the token
							// whose opening quote ends the value is retried
							const emptyQuoted =
								text[scanEnd - 1] === '"' || text[scanEnd - 1] === "'"
									? emptyQuotedSanitizeEnd(text, text[scanEnd - 2] === '\\' ? scanEnd - 2 : scanEnd - 1)
									: undefined
							if (emptyQuoted !== undefined && emptyQuoted > scanEnd) {
								joinerRecognized = true
								joinerEnd = sanitizeJoinerRun(text, emptyQuoted).end
							}
						}

						if (!joinerRecognized && joinerEnd > scanEnd && isSanitizeNameChar(text[joinerEnd])) {
							// spaces alone after a joiner spelling the value
							// token already ends with ('Bea"" rer', 'Bea%01 rer')
							// are part of that joiner run, as in a primary name
							let at = tokenStart
							while (at < scanEnd && !joinerRecognized) {
								const spellingEnd = emptyQuotedSanitizeEnd(text, at) ?? percentSanitizeSeparatorEnd(text, at)
								if (spellingEnd !== undefined && spellingEnd > at) {
									joinerRecognized = spellingEnd === scanEnd
									at = spellingEnd
								} else {
									joinerRecognized = text[at] === SANITIZE_SENTINEL && at === scanEnd - 1
									at++
								}
							}
						}

						if (!joinerRecognized || joinerEnd === scanEnd || !isSanitizeNameChar(text[joinerEnd])) {
							break
						}

						let segmentEnd = joinerEnd
						while (isSanitizeNameChar(text[segmentEnd])) {
							segmentEnd++
						}

						const segment = text
							.slice(joinerEnd, segmentEnd)
							.toLowerCase()
							.replace(/[^a-z0-9]/g, '')
						const candidate = joined + segment
						const progresses = stems.some(
							stem =>
								candidate.includes(stem) ||
								(segment.length >= 2 && stem.startsWith(candidate.slice(-stem.length + 1)) && stem.includes(segment))
						)
						if (!progresses && !stems.some(stem => stem.startsWith(candidate))) {
							break
						}

						joined = candidate
						scanEnd = segmentEnd
						if (stems.some(stem => joined.includes(stem))) {
							// a glued suffix after the completed stem ('kie:') is
							// part of the nested token, not the secret
							while (
								scanEnd < text.length &&
								!isSanitizeSpace(text[scanEnd]) &&
								text[scanEnd] !== ';' &&
								text[scanEnd] !== ',' &&
								text[scanEnd] !== '&'
							) {
								scanEnd++
							}

							break
						}
					}

					if (scanEnd > valueEnd && stems.some(stem => joined.includes(stem))) {
						valueEnd = scanEnd
					}
				}

				// a nested name is recognized the way a primary one is: a
				// sentinel-split or compound spelling ('Bear\x01er', 'xauth',
				// 'mytoken') is still the name, not the value. A delimiter or
				// space before it ('auth: & Bearer …'), a percent separator
				// glued after it ('Bearer%3A …') and a sentinel between two
				// names ('Bearer\x01Bearer …') do not hide it either. The
				// strip is an index scan: a regex over a punctuation run
				// backtracked quadratically inside the admitted slice.
				const rawToken = text.slice(tokenStart, valueEnd).toLowerCase()
				const isStripChar = (char: string | undefined) => !!char && '\\"\'`=:;, &'.includes(char)
				let tokenFrom = 0
				let tokenTo = rawToken.length
				while (tokenFrom < tokenTo && isStripChar(rawToken[tokenFrom])) {
					tokenFrom++
				}

				while (tokenTo > tokenFrom && isStripChar(rawToken[tokenTo - 1])) {
					tokenTo--
				}

				const token = rawToken.slice(tokenFrom, tokenTo)
				// normalize a nested name the way a primary one is read:
				// empty-quoted and percent-encoded joiners inside it
				// ('Bear""er', 'Bea%01rer', 'Bear%40er') do not hide it
				let joinedToken = ''
				for (let at = 0; at < token.length; ) {
					const emptyQuoted = emptyQuotedSanitizeEnd(token, at)
					const percentSeparator = percentSanitizeSeparatorEnd(token, at)
					if (emptyQuoted !== undefined) {
						at = emptyQuoted
					} else if (percentSeparator !== undefined) {
						at = percentSeparator
					} else {
						if (![SANITIZE_SENTINEL, '"', "'", '\r', '\n', ' '].includes(token[at]!)) {
							joinedToken += token[at]
						}

						at++
					}
				}

				// every stem the primary scanner recognizes is a nested
				// name too ('auth: secret <secret>'), not the value itself
				const nestedStripped = joinedToken.replace(/[^a-z0-9@$]/g, '')
				const nestedSkeletons = leetUploadSkeletons(nestedStripped)
				const nestedFirstHalf = ['media', 'api', 'direct', 'meta'].some(first =>
					nestedSkeletons.some(
						skeleton =>
							skeleton === first ||
							skeleton.endsWith(first) ||
							(skeleton.startsWith(first) && skeleton.length <= first.length + 2)
					)
				)
				const nestedName =
					forceConsume ||
					nestedFirstHalf ||
					nestedSkeletons.some(skeleton => UPLOAD_CREDENTIAL_STEMS.some(stem => skeleton.includes(stem)))
				if (!nestedName) {
					break
				}

				if (forceConsume && /^(id|key|path|hmac)[:=]/.test(nestedStripped)) {
					break
				}

				if (joinedToken.includes('cookie') || joinedToken.includes('authorization')) {
					// a nested header is a header: its value is the rest
					// of the line ('auth: cookie: a=…; b=…'), not the
					// first pair or word after the nested name
					valueEnd = headerLineEnd(skipSanitizeSpacing(text, valueEnd, true))
					break
				}

				const nextStart = skipSanitizeSpacing(text, valueEnd, true)

				if (nextStart >= text.length || nextStart === valueEnd) {
					break
				}

				forceConsume =
					nestedFirstHalf &&
					!nestedSkeletons.some(skeleton => UPLOAD_CREDENTIAL_STEMS.some(stem => skeleton.includes(stem)))
				tokenStart = nextStart
				valueEnd = quotedValueEnd(nextStart) ?? nextStart
				while (
					valueEnd < text.length &&
					!isSanitizeSpace(text[valueEnd]) &&
					text[valueEnd] !== ';' &&
					text[valueEnd] !== ',' &&
					text[valueEnd] !== '&'
				) {
					valueEnd++
				}
			}
		}

		result += redactName
			? '[redacted]'
			: redactedPrefix
				? `${text.slice(nameStart, separatorEnd)}redacted]`
				: text.slice(nameStart, valueStart) + '[redacted]'
		index = valueEnd
	}

	return result
}

const sanitizeUploadText = (text: string): string =>
	sliceWithoutLoneSurrogate(
		redactUploadCredentials(
			sliceWithoutLoneSurrogate(text, 4096)
				// only the first slice can reach the 200 character output
				// tabs and C0/C1 controls collapse to one sentinel: they can split
				// a name ('Cook\x01ie:', 'au\x85th=') or stand where a separator
				// belongs, and a run of them must not cost more than one
				.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\t]+/g, SANITIZE_SENTINEL)
				// unicode spaces and every format character split or separate
				// a credential name the same way ('auth\u00a0<secret>',
				// 'au\u200bth='), so they collapse to the sentinel too; a
				// run mixing them with controls is one sentinel, not two
				.replace(
					/[\p{Cf}\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\u034f\u180b-\u180f\ufe00-\ufe0f\u{e0100}-\u{e01ef}]+/gu,
					SANITIZE_SENTINEL
				)
				.replace(/\u0001+/g, SANITIZE_SENTINEL)
				// fullwidth, small-form and curly punctuation is the ASCII
				// delimiter it folds to ('auth\uff1a<secret>', a standalone
				// '\uff1d' token, 'auth\uff02\uff02<secret>'): mapping only
				// punctuation, never letters, lets the ASCII scanner see the
				// separator instead of spending it as the value
				.replace(
					/[\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65\ufe10-\ufe19\ufe50-\ufe6b\u2010-\u201f\u2032\u2033\u2035\u2039\u203a\u3001\u3002\u3008-\u3011\u00ab\u00bb\u00a6\u00b7\u02bc\u02d0\u02f8\u2022\u2024\u2044\u2215\u2216\u2223\u2236\u29f5\u29f8\u30fb\ua789]/g,
					char => {
						const folded = char.normalize('NFKC')
						return folded.length === 1 && folded.charCodeAt(0) < 0x80
							? folded
							: char === '\u3001'
								? ','
								: char === '\u3002'
									? '.'
									: '\u3008\u300a\u300c\u300e\u3010'.includes(char)
										? '('
										: '\u3009\u300b\u300d\u300f\u3011'.includes(char)
											? ')'
											: char === '\u00ab' || char === '\u00bb'
												? '"'
												: '\u2010\u2011\u2012\u2013\u2014\u2015\ufe58\ufe63'.includes(char)
													? '-'
													: '\u00b7\u2024\u30fb\ufe52'.includes(char)
														? '.'
														: '\u2044\u2215\u29f8'.includes(char)
															? '/'
															: char === '\u2216' || char === '\u29f5'
																? '\\'
																: '\u00a6\u2223'.includes(char)
																	? '|'
																	: '\u2236\ua789\u02d0'.includes(char)
																		? ':'
																		: char === '\u2022'
																			? '*'
																			: '\u2032\u2035\u02bc\u2039'.includes(char)
																				? "'"
																				: char === '\u2033' || char === '\u203a'
																					? '"'
																					: char === '\u02f8'
																						? '/'
																						: char >= '\u2018' && char <= '\u201b'
																							? "'"
																							: '"'
					}
				)
				.replace(/https?:\/\/\S+/gi, '[url]')
				// a punycode host echoed in the text is the same opaque
				// encoding channel as in a reported hostname, and a host name
				// spelled with homoglyph or fullwidth letters or a unicode
				// dot ('\u0430uth-<secret>.example.com', 'auth\u3002<secret>\u2026')
				// labels the same credential host as its ASCII spelling
				.replace(/\\[nt](?=[\s\S])|\\(?=\s)/g, SANITIZE_SENTINEL)
				.replace(/\S*?\\?["'][\s\u0001]+\\?["']\S*|\S+/gu, token => {
					// one folded reading for every spelling: NFKC, accents and
					// homoglyphs folded to the ASCII letter they label, unicode
					// dashes and dots to their ASCII forms, layered percent
					// decoding, so a joiner or confusable spelling of a
					// punycode or credential host ('xn\--…', 'хn--…',
					// 'toкen-…', 'auth－…') is checked as the host it names
					// an encoded spelling is read as the text it encodes before
					// any other folding: HTML entities (numeric, layered through
					// '&amp;', and the named separators) and layered percent
					// bytes, UTF-8 sequences included, so '&#97;uth=',
					// 'auth&#61;' and '%61uth=' name the same credential as
					// their plain spelling instead of presenting as fragments
					let decoded = token
					// either spelling can produce the other (a percent-encoded
					// entity, '&#37;61' for '%61'), so entity and percent decoding
					// alternate for a bounded number of rounds; the percent pass
					// keeps entity punctuation for the round that reads it
					for (let round = 0; round < 4; round++) {
						const beforeRound = decoded
						for (let pass = 0; pass < 4 && decoded.includes('&'); pass++) {
							const next = decoded
								.replace(/&#(\d+);?/g, (_match, digits: string) => {
									const code = Number(digits)
									return code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
										? String.fromCodePoint(code)
										: SANITIZE_SENTINEL
								})
								.replace(/&#[xX]([0-9a-fA-F]+);?/g, (_match, hex: string) => {
									const code = parseInt(hex, 16)
									return code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
										? String.fromCodePoint(code)
										: SANITIZE_SENTINEL
								})
								.replace(
									/&(tab|newline|equals|colon|semi|comma|period|hyphen|lowbar|sol|bsol|amp|lt|gt|quot|apos|commat|dollar|percnt|num|quest|excl|lpar|rpar|lsqb|rsqb|lcub|rcub|verbar|grave|hat|tilde|ast|plus|minus|nbsp);/gi,
									(_match, name: string) =>
										({
											tab: '\t',
											newline: '\n',
											equals: '=',
											colon: ':',
											semi: ';',
											comma: ',',
											period: '.',
											hyphen: '-',
											lowbar: '_',
											sol: '/',
											bsol: '\\',
											amp: '&',
											lt: '<',
											gt: '>',
											quot: '"',
											apos: "'",
											commat: '@',
											dollar: '$',
											percnt: '%',
											num: '#',
											quest: '?',
											excl: '!',
											lpar: '(',
											rpar: ')',
											lsqb: '[',
											rsqb: ']',
											lcub: '{',
											rcub: '}',
											verbar: '|',
											grave: '`',
											hat: '^',
											tilde: '~',
											ast: '*',
											plus: '+',
											minus: '-',
											nbsp: '\u00a0'
										})[name.toLowerCase()] ?? _match
								)
							if (next === decoded) break
							decoded = next
						}

						decoded = decoded.replace(/(?:%(?:25)*[0-9a-f]{2})+/gi, run => {
							const bytes = [...run.matchAll(/%(?:25)*([0-9a-f]{2})/gi)].map(match => parseInt(match[1]!, 16))
							let text: string
							try {
								text = new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(bytes))
							} catch {
								text = bytes.map(byte => String.fromCharCode(byte)).join('')
							}

							return [...text]
								.map(char => {
									const lower = char.toLowerCase()
									return /[a-z0-9._\-"'=:@ &#;]/.test(lower) || /\p{L}/u.test(lower) ? lower : SANITIZE_SENTINEL
								})
								.join('')
						})
						if (decoded === beforeRound) {
							break
						}
					}

					let folded = decoded
						.replace(/[\u03f2\u03f9]/g, 'c')
						.replace(/[\u0439\u0419]/g, 'i')
						.normalize('NFKC')
						.toLowerCase()
						.normalize('NFD')
						.replace(/\p{M}/gu, '')
						.replace(/\(([a-z])\)/g, '$1')
						.replace(/[\u{1f1e6}-\u{1f1ff}\u{1f150}-\u{1f169}\u{1f170}-\u{1f189}]/gu, char => {
							const code = char.codePointAt(0)!
							const base = code >= 0x1f1e6 ? 0x1f1e6 : code >= 0x1f170 ? 0x1f170 : 0x1f150
							return String.fromCharCode(97 + code - base)
						})
						.replace(
							/[\u0430\u0432\u0441\u0435\u0433\u043d\u0456\u0131\u043a\u043c\u043e\u0440\u0433\u0442\u0443\u0445\u0443\u0455\u0458\u04bb\u0434\u0437\u043b\u043f\u0444\u0446\u0447\u0448\u0449\u044a\u044b\u044c\u044d\u044e\u044f\u03b1\u03b2\u03b3\u03b4\u03b5\u03b7\u03b9\u03ba\u03bc\u03bd\u03bf\u03c1\u03c4\u03c5\u03c7\u03c9\u0251\u0261\u00f8\u0111\u0142\u1d00\u1d04\u1d05\u1d07\u0262\u029c\u026a\u1d0a\u1d0b\u029f\u1d0d\u0274\u1d0f\u1d18\u0280\u1d1b\u1d1c\u1d20\u1d21\u028f\u1d22\u0585\u0561\u0565\u056b\u0578\u057d\u0581\uab7a\uab70\uab7c\uab83\uab90\uab92\uaba0\uaba2\uaba4\uabaa\uabb6\uabbb\u13fc\u0299\ua731\ua730\ua7af\u0570\u0574\u057f\u057a\u0564\u0562\u0576\u056f\u056c\u056d\u057e\u0575\u0586\u0580\u057c\u0563\u0582\u0566\u057b\u0584\uab8b\uab9f\uabaf\uab73\uab72\uab75\uab74\uab9d\uaba9\u03c0\u03c3\u03c2\u03b6\u03bb\u03c6\u03c8\u03be\u0431\u04cf\u04ca\u0493\u04ad\u04af\u04b3\u0491\u0438\u0127\u0167\u00f0\u00fe\u0259\u0254\u025b\u0269\u028a\u014b\u0278]/g,
							char =>
								({
									'\u0430': 'a',
									'\u0432': 'b',
									'\u0441': 'c',
									'\u0435': 'e',
									'\u0433': 'r',
									'\u043d': 'h',
									'\u0456': 'i',
									'\u0131': 'i',
									'\u043a': 'k',
									'\u043c': 'm',
									'\u043e': 'o',
									'\u0440': 'p',
									'\u0442': 't',
									'\u0443': 'y',
									'\u0445': 'x',
									'\u0455': 's',
									'\u0458': 'j',
									'\u04bb': 'h',
									'\u0434': 'd',
									'\u0437': '3',
									'\u043b': 'n',
									'\u043f': 'n',
									'\u0444': 'o',
									'\u0446': 'u',
									'\u0447': '4',
									'\u0448': 'w',
									'\u0449': 'w',
									'\u044a': 'b',
									'\u044b': 'b',
									'\u044c': 'b',
									'\u044d': 'e',
									'\u044e': 'io',
									'\u044f': 'r',
									'\u03b1': 'a',
									'\u03b2': 'b',
									'\u03b3': 'y',
									'\u03b4': 'd',
									'\u03b5': 'e',
									'\u03b7': 'n',
									'\u03b9': 'i',
									'\u03ba': 'k',
									'\u03bc': 'm',
									'\u03bd': 'v',
									'\u03bf': 'o',
									'\u03c1': 'p',
									'\u03c4': 't',
									'\u03c5': 'u',
									'\u03c7': 'x',
									'\u03c9': 'w',
									'\u0251': 'a',
									'\u0261': 'g',
									'\u00f8': 'o',
									'\u0111': 'd',
									'\u0142': 'l',
									'\u1d00': 'a',
									'\u1d04': 'c',
									'\u1d05': 'd',
									'\u1d07': 'e',
									'\u0262': 'g',
									'\u029c': 'h',
									'\u026a': 'i',
									'\u1d0a': 'j',
									'\u1d0b': 'k',
									'\u029f': 'l',
									'\u1d0d': 'm',
									'\u0274': 'n',
									'\u1d0f': 'o',
									'\u1d18': 'p',
									'\u0280': 'r',
									'\u1d1b': 't',
									'\u1d1c': 'u',
									'\u1d20': 'v',
									'\u1d21': 'w',
									'\u028f': 'y',
									'\u1d22': 'z',
									'\u0585': 'o',
									'\u0561': 'a',
									'\u0565': 'e',
									'\u056b': 'i',
									'\u0578': 'n',
									'\u057d': 's',
									'\u0581': 'g',
									'\uab7a': 'a',
									'\uab70': 'd',
									'\uab7c': 'e',
									'\uab83': 'h',
									'\uab90': 'k',
									'\uab92': 'l',
									'\uaba0': 'm',
									'\uaba2': 'n',
									'\uaba4': 'o',
									'\uabaa': 'p',
									'\uabb6': 'r',
									'\uabbb': 's',
									'\u13fc': 't',
									'\u0299': 'b',
									'\ua731': 's',
									'\ua730': 'f',
									'\ua7af': 'q',
									'\u0570': 'h',
									'\u0574': 'm',
									'\u057f': 't',
									'\u057a': 'p',
									'\u0564': 'd',
									'\u0562': 'b',
									'\u0576': 'n',
									'\u056f': 'k',
									'\u056c': 'l',
									'\u056d': 'x',
									'\u057e': 'v',
									'\u0575': 'y',
									'\u0586': 'f',
									'\u0580': 'r',
									'\u057c': 'r',
									'\u0563': 'g',
									'\u0582': 'u',
									'\u0566': 'z',
									'\u057b': 'j',
									'\u0584': 'q',
									'\uab8b': 'h',
									'\uab9f': 'b',
									'\uabaf': 'c',
									'\uab73': 'o',
									'\uab72': 't',
									'\uab75': 'i',
									'\uab74': 'u',
									'\uab9d': 's',
									'\uaba9': 'v',
									'\u03c0': 'p',
									'\u03c3': 's',
									'\u03c2': 's',
									'\u03b6': 'z',
									'\u03bb': 'l',
									'\u03c6': 'p',
									'\u03c8': 'y',
									'\u03be': 'x',
									'\u0431': 'b',
									'\u04cf': 'l',
									'\u04ca': 'n',
									'\u0493': 'g',
									'\u04ad': 't',
									'\u04af': 'y',
									'\u04b3': 'h',
									'\u0491': 'g',
									'\u0438': 'n',
									'\u0127': 'h',
									'\u0167': 't',
									'\u00f0': 'd',
									'\u00fe': 'p',
									'\u0259': 'e',
									'\u0254': 'o',
									'\u025b': 'e',
									'\u0269': 'i',
									'\u028a': 'u',
									'\u014b': 'n',
									'\u0278': 'p'
								})[char] ?? char
						)
						.replace(/[\u2010-\u2015\u2212\uff0d\ufe58\ufe63]/g, '-')
						.replace(/[\u3002\uff0e\u2024\u00b7\u0387\u2027\uff61\u30fb\u22c5\u2219\ufe52]/g, '.')
					const namePieces = [
						...UPLOAD_CREDENTIAL_STEMS,
						'media',
						'id',
						'refresh',
						'access',
						'api',
						'key',
						'meta',
						'hmac',
						'direct',
						'path'
					]
					const stripped = folded.replace(/[^a-z0-9]/g, '')
					// a lone quote inside a name piece is a joiner, not
					// punctuation ('au'th=', 'au%27th='): dropping it
					// hands the scanner the name it spells. A quote
					// after a complete piece is the separator it
					// already was ('Bearer"secret"', 'media"id"'), an
					// empty-quoted pair is spacing already, and a word
					// that names no credential piece ('don't',
					// "l'identité") keeps its quote untouched
					let quoteDropped = false
					if (/[a-z0-9]['"][a-z0-9]/.test(folded)) {
						const readings = [stripped, ...leetUploadSkeletons(stripped)]
						const spans: [number, number][] = []
						for (const reading of readings) {
							// a compound stem's span would swallow the
							// quote between its halves ('media"id"')
							for (const piece of namePieces.filter(
								piece => !['apikey', 'mediaid', 'directpath', 'metahmac'].includes(piece)
							)) {
								for (let at = reading.indexOf(piece); at >= 0; at = reading.indexOf(piece, at + 1)) {
									spans.push([at, at + piece.length])
								}
							}
						}

						let alnum = 0
						let out = ''
						for (let at = 0; at < folded.length; at++) {
							const char = folded[at]!
							if (/[a-z0-9]/.test(char)) {
								alnum++
								out += char
							} else if (
								(char === "'" || char === '"') &&
								/[a-z0-9]/.test(folded[at - 1] ?? '') &&
								/[a-z0-9]/.test(folded[at + 1] ?? '') &&
								spans.some(([from, to]) => alnum > from && alnum < to)
							) {
								quoteDropped = true
							} else {
								out += char
							}
						}

						if (quoteDropped) {
							folded = out
						}
					}

					// an '=' or ':' inside a name piece is a joiner
					// spelling ('a%3dpi key=', 'a%3duth='); one between
					// pieces or after the name is the separator it
					// already was ('media=id', 'auth=…') and stays
					const pieceSpans: [number, number][] = []
					for (const piece of namePieces.filter(
						piece => !['apikey', 'mediaid', 'directpath', 'metahmac'].includes(piece)
					)) {
						for (let at = stripped.indexOf(piece); at >= 0; at = stripped.indexOf(piece, at + 1)) {
							pieceSpans.push([at, at + piece.length])
						}
					}

					const stripNameSeparators = (value: string): string => {
						let alnum = 0
						let out = ''
						for (const char of value) {
							if (/[a-z0-9]/.test(char)) {
								alnum++
							} else if (
								(char === '=' || char === ':') &&
								pieceSpans.some(([from, to]) => alnum > from && alnum < to)
							) {
								continue
							}

							out += char
						}

						return out
					}

					// whether a value rides inside this token behind a
					// separator, as opposed to a trailing separator whose
					// value is the next token
					const separatorAt = folded.search(/[=:]/)
					const hasSeparatorValue = separatorAt >= 0 && /[^\s=:"'\u0001]/.test(folded.slice(separatorAt + 1))
					// the skeleton keeps only where the alphanumeric runs are:
					// every joiner, quote, escape or separator spelling between
					// them is one boundary, so no spelling of the label hides
					const skeleton = folded.replace(/[^a-z0-9]+/g, '-')
					if (/(^|-)x-?n-[a-z0-9]/.test(skeleton)) {
						return '[redacted]'
					}

					// a leet spelling ('t0ken=', '4uth-<secret>.example.com',
					// '$ecret=') is handed to the scanner in its ASCII reading
					const leetStripped = folded.replace(/[^a-z0-9@$]/g, '')
					const leetOne = (['i', 'l'] as const).find(one =>
						UPLOAD_CREDENTIAL_STEMS.some(stem => leetFoldUploadName(leetStripped, one).includes(stem))
					)
					if (
						leetOne &&
						/[01345678@$]/.test(folded) &&
						!UPLOAD_CREDENTIAL_STEMS.some(stem => leetStripped.includes(stem))
					) {
						return leetFoldUploadName(folded, leetOne)
					}

					// a leet half of a spaced compound name ('4pi key=',
					// 'api k3y=', 'media 1d=') is handed over in its ASCII
					// reading like a homoglyph half, or the compound scanner
					// never sees the name the two tokens spell
					// the leet character must be in the name, not the value:
					// a plain 'key=' whose secret happens to hold a digit is
					// not a leet spelling
					const leetNamePart = folded.split(/[=:]/)[0]!
					const leetNameStripped = leetNamePart.replace(/[^a-z0-9@$]/g, '')
					// a glued prefix or suffix still names the half
					// ('x4pi key=', '4pix key=', 'api k3yx …'); a second
					// half glued to a value inside the token is left to
					// the compound-half rule below, which discards it
					const leetHalf = (['api', 'key', 'media', 'id', 'direct', 'path', 'meta', 'hmac'] as const).find(half =>
						leetUploadSkeletons(leetNameStripped).some(skeleton => skeleton.endsWith(half) || skeleton.startsWith(half))
					)
					const leetHalfGluedValue =
						hasSeparatorValue &&
						leetHalf !== undefined &&
						['id', 'key', 'path', 'hmac'].includes(leetHalf) &&
						leetUploadSkeletons(leetNameStripped).some(
							skeleton => skeleton.startsWith(leetHalf) && skeleton.length > leetHalf.length
						)
					if (leetHalf && !leetHalfGluedValue && /[01345678@$]/.test(leetNamePart)) {
						return leetFoldUploadName(folded, 'i')
					}

					const leetCompoundHalf = (['id', 'key', 'path', 'hmac'] as const).find(half =>
						leetUploadSkeletons(leetStripped).some(
							skeleton => skeleton.startsWith(half) && skeleton.length > half.length
						)
					)
					if (
						leetCompoundHalf &&
						/[01345678@$]/.test(leetNamePart.replace(/[^a-z0-9@$]/g, '').slice(0, leetCompoundHalf.length))
					) {
						return hasSeparatorValue ? `${leetCompoundHalf}=[redacted]` : leetFoldUploadName(folded, 'i')
					}

					// a parenthesized letter is folded away below ('(a)uth='), so
					// an ASCII token carrying one is not plain text to pass through
					if (!quoteDropped && !/[^\x00-\x7f]/.test(token) && decoded === token && !/\([a-z]\)/i.test(token)) {
						return token
					}

					// a standalone token of only marks, punctuation or symbols
					// between a name and its value is spacing, not the value
					// ('auth \ufe13 <secret>', 'auth \u0301 <secret>')
					if (!stripped) {
						return SANITIZE_SENTINEL
					}

					// a pure credential name spelled with homoglyphs is handed
					// to the scanner in its ASCII spelling, so the value after
					// it is redacted like any other ('сookie: a=…'); the halves
					// of a spaced name are handed over the same way, so the
					// scanner sees 'media' and 'id' however they were spelled
					if (namePieces.some(piece => stripped === piece)) {
						return stripNameSeparators(folded.replace(/[^a-z0-9:=]/g, ''))
					}

					const leadingStem = UPLOAD_CREDENTIAL_STEMS.filter(stem => stripped.startsWith(stem)).sort(
						(a, b) => b.length - a.length
					)[0]
					if ((folded.includes('=') || folded.includes(':')) && leadingStem) {
						return stripNameSeparators(folded)
					}

					// the second half of a spaced compound name glued to a
					// suffix ('api kеyx …') or to its value
					// ('media \uff49\uff44=…') is the value's label. With
					// no value inside the token the folded reading goes to
					// the scanner, which alone can see the first half
					// before it ('identité' alone is a word, after
					// 'media' it is the compound); a value inside the
					// token is discarded with its label instead
					const compoundHalf = ['id', 'key', 'path', 'hmac'].find(
						half => stripped.startsWith(half) && stripped.length > half.length
					)
					if (compoundHalf) {
						return hasSeparatorValue ? `${compoundHalf}=[redacted]` : stripNameSeparators(folded)
					}

					// a name that segments wholly into name pieces is handed
					// to the scanner folded, so its value is redacted; glued
					// to anything else the token is the credential itself,
					// the same as its ASCII spelling ('auth<secret>')
					const reachable = new Array<boolean>(stripped.length + 1).fill(false)
					reachable[0] = true
					for (let at = 0; at < stripped.length; at++) {
						if (!reachable[at]) continue
						for (const piece of namePieces) {
							if (stripped.startsWith(piece, at)) reachable[at + piece.length] = true
						}
					}

					if (
						reachable[stripped.length] &&
						(UPLOAD_CREDENTIAL_STEMS.some(stem => stripped.includes(stem)) || stripped.includes('media'))
					) {
						return folded
					}

					// a glued name is handed to the scanner in its folded
					// reading, never replaced by a bare '[redacted]' the
					// value after it would survive ('xаuth: …', 'аuthx …',
					// a nested 'xсookie: …'): the scanner redacts the
					// whole token when the secret is glued inside it and
					// the separate value when it follows. The same holds
					// for a compound first half glued at either edge
					// ('xаpi key=…', 'аpix key=…')
					const stemEnds = UPLOAD_CREDENTIAL_STEMS.filter(stem => stripped.includes(stem)).map(
						stem => stripped.indexOf(stem) + stem.length
					)
					if (stemEnds.length) {
						return stripNameSeparators(folded)
					}

					const firstHalf = ['media', 'api', 'direct', 'meta'].find(
						first => stripped.endsWith(first) || (stripped.startsWith(first) && stripped.length <= first.length + 2)
					)
					if (firstHalf) {
						return stripNameSeparators(folded)
					}

					return token
				})
				// a spaced compound name is the glued stem it spells
				// ('api key=…', 'direct path: …', 'meta hmac=…'); a
				// cross pair is prose ('api path is /v1'), not a name
				.replace(
					/\b(api|direct|meta)([ \u0001]+)(key|path|hmac)\b/gi,
					(match, first: string, _space: string, second: string) =>
						({ api: 'key', direct: 'path', meta: 'hmac' })[first.toLowerCase()] === second.toLowerCase()
							? first + second
							: match
				)
		)
			.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
			.trim(),
		200
	)

const assertUploadTimeout = (timeoutMs: number | undefined): number => {
	if (timeoutMs === undefined) {
		return DEFAULT_UPLOAD_IDLE_TIMEOUT_MS
	}

	if (
		typeof timeoutMs !== 'number' ||
		!Number.isFinite(timeoutMs) ||
		timeoutMs < 0 ||
		!Number.isInteger(timeoutMs) ||
		timeoutMs > MAX_UPLOAD_TIMEOUT_MS
	) {
		throw markNonRetryableUploadError(
			new Boom('Invalid media upload timeout', { statusCode: 400, data: { status: 400 } })
		)
	}

	return timeoutMs
}

const parseUploadUrl = (url: string): URL => {
	let parsed: URL
	try {
		parsed = new URL(url)
	} catch {
		throw markNonRetryableUploadError(new Boom('Invalid media upload URL', { statusCode: 400, data: { status: 400 } }))
	}

	if (
		(parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
		!parsed.hostname ||
		parsed.port === '0' ||
		parsed.username ||
		parsed.password
	) {
		throw markNonRetryableUploadError(
			new Boom('Invalid media upload URL', {
				statusCode: 400,
				data: { status: 400, hostname: reportedUploadHostname(parsed.hostname) }
			})
		)
	}

	return parsed
}

// a transient local failure (EMFILE, EAGAIN) may clear a moment later, so the
// stat is retried in place a few times instead of failing the upload outright
// or burning a host and a media-connection refresh on it
const TRANSIENT_UPLOAD_ERROR_CODES = new Set(['EAGAIN', 'EBUSY', 'EIO', 'EMFILE', 'ENFILE', 'ENOMEM', 'ESTALE'])

const assertUploadFileSize = (fileSize: number | undefined): number | undefined => {
	if (fileSize !== undefined && (!Number.isSafeInteger(fileSize) || fileSize < 0)) {
		throw markNonRetryableUploadError(
			new Boom('Invalid media upload file size', { statusCode: 400, data: { status: 400 } })
		)
	}

	return fileSize
}

const assertUploadFilePath = (filePath: unknown): string => {
	if (typeof filePath !== 'string' || !filePath) {
		throw markNonRetryableUploadError(
			new Boom('Invalid media upload file path', { statusCode: 400, data: { status: 400 } })
		)
	}

	return filePath
}

const statUploadFile = async (filePath: string) => {
	assertUploadFilePath(filePath)
	for (let attempt = 0; ; attempt++) {
		try {
			const stats = await fs.stat(filePath)
			if (!stats.isFile()) {
				throw markNonRetryableUploadError(
					new Boom('Media upload path is not a file', { statusCode: 400, data: { status: 400 } })
				)
			}

			return stats
		} catch (error) {
			if (isBoomUploadError(error)) {
				throw error
			}

			const code = uploadErrorCode(error)
			if (typeof code === 'string' && TRANSIENT_UPLOAD_ERROR_CODES.has(code) && attempt < 2) {
				await delay(100 * (attempt + 1))
				continue
			}

			// the raw fs error carries the local path; report the code in
			// a shape built here, marked local when the file side failed
			const safe = new Error('Media upload file is not readable') as Error & { code?: string | number }
			if (code !== undefined) {
				safe.code = code
			}

			throw typeof code === 'string' && LOCAL_FILE_ERROR_CODES.has(code) ? markNonRetryableUploadError(safe) : safe
		}
	}
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	!!value && typeof value === 'object' && !Array.isArray(value)

// opaque tokens never carry format characters or lone surrogates; a
// Cf-only token is empty in effect and must not complete an upload
const nonEmptyString = (value: unknown): string | undefined =>
	typeof value === 'string' &&
	value.trim() &&
	!/[\s\u0000-\u001f\u007f-\u009f\p{Cf}]/u.test(value.trim()) &&
	!/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(value.trim())
		? value.trim()
		: undefined

// fbid is a 64-bit ID; quoting the top-level number token before JSON.parse keeps every digit,
// as WA Web does. The scan skips string contents, so a lookalike inside another value is untouched,
// and a negative or exponent token is quoted whole instead of being rounded by the parser.
const quoteFbidNumbers = (body: string): string => {
	// copy in slices between quoted tokens, not character by character: a
	// near-cap body otherwise costs hundreds of milliseconds per host
	const chunks: string[] = []
	let copiedUntil = 0
	let depth = 0
	let index = 0
	while (index < body.length) {
		const char = body[index]!
		if (char === '"') {
			let end = index + 1
			while (end < body.length) {
				if (body[end] === '\\') {
					end += 2
				} else if (body[end] === '"') {
					end++
					break
				} else {
					end++
				}
			}

			const token = body.slice(index, end)
			index = end

			if (depth !== 1) {
				continue
			}

			let key: unknown
			try {
				key = JSON.parse(token)
			} catch {
				continue
			}

			if (key !== 'fbid') {
				continue
			}

			let cursor = index
			while (cursor < body.length && /\s/.test(body[cursor]!)) {
				cursor++
			}

			if (body[cursor] !== ':') {
				continue
			}

			cursor++
			while (cursor < body.length && /\s/.test(body[cursor]!)) {
				cursor++
			}

			const number = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y
			number.lastIndex = cursor
			const match = number.exec(body)
			if (match) {
				chunks.push(body.slice(copiedUntil, cursor) + '"' + match[0] + '"')
				index = cursor + match[0].length
				copiedUntil = index
			}

			continue
		}

		if (char === '{' || char === '[') {
			depth++
		} else if (char === '}' || char === ']') {
			depth--
		}

		index++
	}

	chunks.push(body.slice(copiedUntil))
	return chunks.join('')
}

const isUploadSha256 = (value: string | undefined): value is string => {
	// 32 bytes are 43 base64 characters plus padding; anything longer is
	// refused before it is decoded
	if (!value || value.length > 44 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
		return false
	}

	const decoded = Buffer.from(value, 'base64')
	return decoded.length === 32 && decoded.toString('base64').replace(/=+$/, '') === value.replace(/=+$/, '')
}

const parseMediaUploadResult = (body: string): MediaUploadResult | undefined => {
	let parsed: unknown
	try {
		parsed = JSON.parse(quoteFbidNumbers(body))
	} catch {
		return undefined
	}

	if (!isRecord(parsed)) {
		return undefined
	}

	const thumbnailInfo = isRecord(parsed.thumbnail_info) ? parsed.thumbnail_info : undefined
	const thumbnailDirectPath = nonEmptyString(thumbnailInfo?.thumbnail_direct_path)
	const thumbnailSha256 = nonEmptyString(thumbnailInfo?.thumbnail_sha256)
	const url = nonEmptyString(parsed.url)
	const directPath = nonEmptyString(parsed.direct_path)
	const metadataUrl = nonEmptyString(parsed.metadata_url)
	const dashManifestUrl = nonEmptyString(parsed.dash_manifest_url)
	return {
		url: isUsableUploadUrl(url) ? url : undefined,
		direct_path: isUsableUploadDirectPath(directPath) ? directPath : undefined,
		handle: nonEmptyString(parsed.handle),
		metadata_url: isUsableUploadUrl(metadataUrl) ? metadataUrl : undefined,
		dash_manifest_url: isUsableUploadUrl(dashManifestUrl) ? dashManifestUrl : undefined,
		thumbnail_info:
			isUsableUploadDirectPath(thumbnailDirectPath) && isUploadSha256(thumbnailSha256)
				? { thumbnail_direct_path: thumbnailDirectPath, thumbnail_sha256: thumbnailSha256 }
				: undefined,
		meta_hmac: nonEmptyString(parsed.meta_hmac),
		ts:
			typeof parsed.ts === 'number' && Number.isSafeInteger(parsed.ts) && parsed.ts > 0 && parsed.ts <= 4_102_444_800
				? parsed.ts
				: undefined,
		fbid: (() => {
			const fbid = nonEmptyString(parsed.fbid)
			return fbid && /^[1-9]\d{0,19}$/.test(fbid) && BigInt(fbid) <= 18_446_744_073_709_551_615n ? fbid : undefined
		})()
	}
}

// The status decides whether another host is worth trying, so it travels with the error
// instead of being dropped the way a resolved error body dropped it. Boom only carries
// 400+, so a redirect without a Location keeps its real status in data.
const mediaUploadStatusError = (status: number, hostname?: string, reason?: string) => {
	// a redirect can point at a credential-shaped host name; what is
	// reported is the normalized form, or nothing
	const normalizedHostname = reportedUploadHostname(hostname)
	const error = new Boom(`Media upload failed with status ${status}`, {
		statusCode: status >= 400 ? status : 502,
		data: {
			status,
			...(normalizedHostname ? { hostname: normalizedHostname } : {}),
			...(reason ? { reason } : {})
		}
	})
	markAnsweringUploadAuthority(error, hostname)
	// the reason arrives already sanitized from uploadErrorReason
	return reason ? markSanitizedUploadReason(error) : error
}

const isValidUploadStatus = (status: unknown): status is number =>
	typeof status === 'number' && Number.isInteger(status) && status >= 99 && status <= 999

const invalidUploadResponseError = (hostname?: string) => {
	const error = new Boom('Media upload returned an invalid response', {
		statusCode: 502,
		data: { status: 502, ...(reportedUploadHostname(hostname) ? { hostname: reportedUploadHostname(hostname) } : {}) }
	})
	// a malformed status is an invalid response like a 204 or a half-valid
	// body, so the host loop refreshes the media connection once for it
	// instead of treating it as a plain retryable 5xx
	Object.defineProperty(error, INVALID_UPLOAD_RESPONSE, { value: true })
	return markAnsweringUploadAuthority(error, hostname)
}

const isInvalidUploadResponse = (error: unknown): boolean => {
	try {
		return !!(error && (typeof error === 'object' || typeof error === 'function') && INVALID_UPLOAD_RESPONSE in error)
	} catch {
		return false
	}
}

const uploadStatusOf = (error: unknown, given?: { data: unknown; isBoom: boolean }): number | undefined => {
	// not instanceof: Boom's Symbol.hasInstance reads the isBoom getter, so
	// a hostile or false one would erase a real Boom's status from logs
	if (!(given ? given.isBoom : isBoomUploadError(error))) {
		return undefined
	}

	// a custom transport can put anything in error data; only a real
	// HTTP status is classified, logged or copied into the final error
	let status: unknown
	try {
		const data = given ? given.data : (error as { data?: unknown }).data
		status =
			data && (typeof data === 'object' || typeof data === 'function')
				? (data as { status?: unknown }).status
				: undefined
	} catch {}

	if (typeof status === 'number' && Number.isInteger(status) && status >= 99 && status <= 999) {
		return status
	}

	// an invalid supplementary status does not erase the Boom status
	// beside it; only a valid one (a sub-400 status Boom cannot carry)
	// takes precedence

	const output = readUploadErrorField(error, 'output')
	const statusCode = readUploadErrorField(output, 'statusCode')
	return typeof statusCode === 'number' && Number.isInteger(statusCode) && statusCode >= 99 && statusCode <= 999
		? statusCode
		: undefined
}

const uploadErrorReason = (body: string): string | undefined => {
	if (!body.trim()) {
		return undefined
	}

	try {
		const parsed: unknown = JSON.parse(body)
		if (isRecord(parsed)) {
			for (const field of ['error', 'message', 'reason', 'detail']) {
				const value = parsed[field]
				if (typeof value === 'string' && value.trim()) {
					return sanitizeUploadText(value) || undefined
				}

				if (isRecord(value) && typeof value.message === 'string' && value.message.trim()) {
					return sanitizeUploadText(value.message) || undefined
				}
			}

			return undefined
		}

		// a body that parses as JSON but not as a record ('"meta_hmac: …"')
		// is not a plain-text reason either
		return undefined
	} catch {
		// a plain-text reason is handled below
	}

	const text = body.trim()
	// a JSON-looking body that did not parse as a record is not a
	// plain-text reason: falling back would echo fields the record
	// path never extracts ('{"meta_hmac":"…","error":"refused"')
	// a prefix before the brace ('Refused: {"meta_hmac":…}') is the
	// same JSON-looking body, so the brace anywhere refuses the echo
	return text.startsWith('<') || text.includes('{') || text.includes('[')
		? undefined
		: sanitizeUploadText(text) || undefined
}

type BoundedUploadBody = { text: string; truncated: boolean; timedOut: boolean; invalidUtf8?: boolean }

// a body whose shape is not bytes at all (a chunk that is not bytes, a
// reader result that is not an object, a throwing body/read/next
// getter) is a malformed answer, not a network failure: on a 2xx the
// transports report it as an invalid response, so the media
// connection refreshes once instead of the next host being tried with
// the same stale auth. A read that merely rejects keeps its own
// classification, and an error status keeps its status either way.
const UPLOAD_BODY_SHAPE_ERROR = Symbol('uploadBodyShapeError')

const uploadBodyShapeError = (message: string): TypeError => {
	const error = new TypeError(message)
	Object.defineProperty(error, UPLOAD_BODY_SHAPE_ERROR, { value: true })
	return error
}

const isUploadBodyShapeError = (error: unknown): boolean => {
	try {
		return !!(error && (typeof error === 'object' || typeof error === 'function') && UPLOAD_BODY_SHAPE_ERROR in error)
	} catch {
		return false
	}
}

// chunks are written into one cap-sized accumulator at the running offset:
// a string or view chunk from a custom transport must not bypass the cap
// (a string has no byteLength to compare), be copied whole first, or cost
// more than its own size however small the chunks arrive
// intrinsic lengths: a chunk whose byteLength getter lies (small first,
// then 0) must not smuggle more than the cap past the accumulator
const intrinsicGetter = (proto: object, name: string) =>
	Object.getOwnPropertyDescriptor(proto, name)?.get as ((this: unknown) => unknown) | undefined
const typedArrayByteLength = intrinsicGetter(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')
const typedArrayBuffer = intrinsicGetter(Object.getPrototypeOf(Uint8Array.prototype), 'buffer')
const typedArrayByteOffset = intrinsicGetter(Object.getPrototypeOf(Uint8Array.prototype), 'byteOffset')
const dataViewByteLength = intrinsicGetter(DataView.prototype, 'byteLength')
const dataViewBuffer = intrinsicGetter(DataView.prototype, 'buffer')
const dataViewByteOffset = intrinsicGetter(DataView.prototype, 'byteOffset')
const arrayBufferByteLength = intrinsicGetter(ArrayBuffer.prototype, 'byteLength')

const uploadBodyAccumulator = (maxBytes: number) => {
	const buffer = Buffer.alloc(maxBytes)
	let total = 0
	let pendingSurrogate = ''
	let loneSurrogate = false
	return {
		push(chunk: unknown): boolean {
			const remaining = maxBytes - total
			if (typeof chunk === 'string') {
				// a surrogate pair split across chunks is one character, not
				// two replacement characters
				let text = pendingSurrogate + chunk
				pendingSurrogate = ''
				const last = text.charCodeAt(text.length - 1)
				if (last >= 0xd800 && last <= 0xdbff) {
					pendingSurrogate = text.slice(-1)
					text = text.slice(0, -1)
				}

				if (/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(text)) {
					loneSurrogate = true
				}

				const { read, written } = new TextEncoder().encodeInto(text, buffer.subarray(total))
				total += written
				return read < text.length || (!!pendingSurrogate && total >= maxBytes)
			}

			if (ArrayBuffer.isView(chunk)) {
				const isDataView = chunk instanceof DataView
				const length = (isDataView ? dataViewByteLength : typedArrayByteLength)?.call(chunk) as number
				const backing = (isDataView ? dataViewBuffer : typedArrayBuffer)?.call(chunk) as ArrayBuffer
				const offset = (isDataView ? dataViewByteOffset : typedArrayByteOffset)?.call(chunk) as number
				const view = new Uint8Array(backing, offset, Math.min(length, remaining))
				buffer.set(view, total)
				total += view.length
				return length > remaining
			}

			if (chunk instanceof ArrayBuffer) {
				const length = arrayBufferByteLength?.call(chunk) as number
				const view = new Uint8Array(chunk, 0, Math.min(length, remaining))
				buffer.set(view, total)
				total += view.length
				return length > remaining
			}

			throw uploadBodyShapeError('Upload response body chunk is not bytes')
		},
		text: () => buffer.subarray(0, total).toString() + (pendingSurrogate ? '\ufffd' : ''),
		// a success body is decoded strictly: invalid bytes mutated to
		// U+FFFD would otherwise complete an upload with a locator,
		// handle or meta_hmac the server never sent. The lossy text is
		// still returned for an error reason, where it is only reported
		finish: (): { text: string; invalidUtf8: boolean } => {
			let invalidUtf8 = loneSurrogate || !!pendingSurrogate
			let text: string
			try {
				text = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, total))
			} catch {
				invalidUtf8 = true
				text = buffer.subarray(0, total).toString()
			}

			return { text: text + (pendingSurrogate ? '\ufffd' : ''), invalidUtf8 }
		}
	}
}

// empty chunks resolve as microtasks, which starve the deadline timer;
// a wall-clock check plus a periodic macrotask yield bounds every shape
const yieldUploadBodyLoop = () => new Promise<void>(resolve => setImmediate(resolve))

const UPLOAD_BODY_TIMEOUT = Symbol('uploadBodyTimeout')

// One timer for the whole body, raced against each pending read: a
// transport that ignores cancel/destroy must not hold the attempt past
// its deadline, and a fresh timer per chunk is churn a body of many
// small chunks should not cost. The sentinel is per read, so no shared
// promise accumulates a reaction per chunk.
const uploadBodyDeadline = (deadlineMs: number | undefined, onTimeout: () => void) => {
	let timedOut = false
	let deadlineAt = deadlineMs === undefined ? undefined : Date.now() + Math.max(deadlineMs, 0)
	let resolveSentinel: ((value: typeof UPLOAD_BODY_TIMEOUT) => void) | undefined
	let timer: ReturnType<typeof setTimeout> | undefined
	const fire = () => {
		timedOut = true
		try {
			onTimeout()
		} catch {}

		resolveSentinel?.(UPLOAD_BODY_TIMEOUT)
	}

	const arm = () => {
		if (deadlineMs === undefined) {
			return
		}

		if (timer) {
			clearTimeout(timer)
		}

		timer = setTimeout(fire, Math.max(deadlineMs, 0))
	}

	arm()
	return {
		get timedOut() {
			return timedOut
		},
		expired: () => timedOut || (deadlineAt !== undefined && Date.now() >= deadlineAt),
		resetIdle: () => {
			if (deadlineMs === undefined) {
				return
			}

			deadlineAt = Date.now() + Math.max(deadlineMs, 0)
			const refresh = (timer as { refresh?: () => void } | undefined)?.refresh
			if (typeof refresh === 'function') {
				refresh.call(timer)
			} else {
				arm()
			}
		},
		race: <T>(pending: Promise<T>): Promise<T | typeof UPLOAD_BODY_TIMEOUT> => {
			if (deadlineMs === undefined) {
				return pending
			}

			if (timedOut) {
				return Promise.resolve(UPLOAD_BODY_TIMEOUT)
			}

			return Promise.race([
				pending,
				new Promise<typeof UPLOAD_BODY_TIMEOUT>(resolve => {
					resolveSentinel = resolve
				})
			])
		},
		clear: () => {
			if (timer) {
				clearTimeout(timer)
			}
		}
	}
}

const readReadableUploadBody = async (
	stream: Readable,
	maxBytes: number,
	deadlineMs?: number,
	idle = false
): Promise<BoundedUploadBody> => {
	// a destroy() at the cap or the deadline must not surface as an unhandled
	// error when the socket resets afterwards; the iterator still sees failures
	try {
		stream.on('error', () => {})
	} catch {}

	const destroyStream = () => {
		try {
			stream.destroy()
		} catch {}
	}

	let iterator: AsyncIterator<unknown>
	let iteratorNext: AsyncIterator<unknown>['next']
	try {
		iterator = stream[Symbol.asyncIterator]()
		// read once: a mutating next getter must not throw raw on the
		// second access, after the shape check already passed it
		iteratorNext = iterator?.next
		if (!iterator || typeof iteratorNext !== 'function') {
			throw uploadBodyShapeError('Upload response body iterator is not usable')
		}
	} catch (error) {
		// a throwing next getter is the same malformed shape, and the
		// stream is discarded either way instead of being left flowing
		discardRawBody(stream)
		throw isUploadBodyShapeError(error) ? error : uploadBodyShapeError('Upload response body iterator is not usable')
	}

	// cleanup is best-effort and never awaited: a hostile return() that
	// never settles must not hold the attempt past the cap or deadline
	const stopIterator = () => {
		destroyStream()
		try {
			void Promise.resolve(iterator.return?.()).catch(() => {})
		} catch {}
	}

	const body = uploadBodyAccumulator(maxBytes)
	const deadline = uploadBodyDeadline(deadlineMs, destroyStream)
	let chunksSinceYield = 0
	try {
		for (;;) {
			if (deadline.expired()) {
				stopIterator()
				return { ...body.finish(), truncated: false, timedOut: true }
			}

			let nextPromise: Promise<IteratorResult<unknown>>
			try {
				nextPromise = iteratorNext.call(iterator)
			} catch (error) {
				stopIterator()
				if (deadline.timedOut) {
					return { ...body.finish(), truncated: false, timedOut: true }
				}

				throw error
			}

			const next = await deadline.race(nextPromise)
			if (next === UPLOAD_BODY_TIMEOUT) {
				stopIterator()
				return { ...body.finish(), truncated: false, timedOut: true }
			}

			if (!next || typeof next !== 'object') {
				stopIterator()
				throw uploadBodyShapeError('Upload response body iterator result is not usable')
			}

			let done: boolean
			let chunk: unknown
			try {
				done = next.done === true
				// a complete body is not masked by a value getter on
				// the done result, which carries no chunk to read
				chunk = done ? undefined : next.value
			} catch {
				stopIterator()
				throw uploadBodyShapeError('Upload response body iterator result is not usable')
			}

			if (done) {
				break
			}

			let empty = false
			try {
				empty =
					(typeof chunk === 'string' && !chunk) ||
					(ArrayBuffer.isView(chunk) &&
						!((chunk instanceof DataView ? dataViewByteLength : typedArrayByteLength)?.call(chunk) as number)) ||
					(chunk instanceof ArrayBuffer && !(arrayBufferByteLength?.call(chunk) as number))
			} catch {
				// a detached view is the same malformed shape push reports
				stopIterator()
				throw uploadBodyShapeError('Upload response body chunk is not usable')
			}

			if (idle && !empty) {
				deadline.resetIdle()
			}

			let truncated: boolean
			try {
				truncated = body.push(chunk)
			} catch (error) {
				stopIterator()
				throw isUploadBodyShapeError(error) ? error : uploadBodyShapeError('Upload response body chunk is not usable')
			}

			if (truncated) {
				stopIterator()
				return { ...body.finish(), truncated: true, timedOut: false }
			}

			if (++chunksSinceYield >= 1024) {
				chunksSinceYield = 0
				await yieldUploadBodyLoop()
			}
		}
	} catch (error) {
		stopIterator()
		if (deadline.timedOut) {
			return { ...body.finish(), truncated: false, timedOut: true }
		}

		throw error
	} finally {
		deadline.clear()
	}

	return { ...body.finish(), truncated: false, timedOut: deadline.timedOut }
}

const readAsyncIterableUploadBody = async (
	body: AsyncIterable<unknown>,
	maxBytes: number,
	deadlineMs?: number
): Promise<BoundedUploadBody> => {
	let iterator: AsyncIterator<unknown>
	try {
		iterator = body[Symbol.asyncIterator]()
	} catch {
		discardRawBody(body)
		throw uploadBodyShapeError('Upload response body iterator is not usable')
	}

	const accumulated = uploadBodyAccumulator(maxBytes)
	let chunksSinceYield = 0
	const stop = () => {
		try {
			void Promise.resolve(iterator.return?.()).catch(() => {})
		} catch {}

		discardRawBody(body)
	}

	let iteratorNext: AsyncIterator<unknown>['next']
	try {
		iteratorNext = iterator?.next
		if (!iterator || typeof iteratorNext !== 'function') {
			throw uploadBodyShapeError('Upload response body iterator is not usable')
		}
	} catch (error) {
		stop()
		throw isUploadBodyShapeError(error) ? error : uploadBodyShapeError('Upload response body iterator is not usable')
	}

	const deadline = uploadBodyDeadline(deadlineMs, stop)
	try {
		for (;;) {
			if (deadline.expired()) {
				stop()
				return { ...accumulated.finish(), truncated: false, timedOut: true }
			}

			let nextPromise: Promise<IteratorResult<unknown>>
			try {
				nextPromise = iteratorNext.call(iterator)
			} catch (error) {
				stop()
				throw error
			}

			const next = await deadline.race(nextPromise)
			if (next === UPLOAD_BODY_TIMEOUT) {
				stop()
				return { ...accumulated.finish(), truncated: false, timedOut: true }
			}

			if (!next || typeof next !== 'object') {
				stop()
				throw uploadBodyShapeError('Upload response body iterator result is not usable')
			}

			let done: boolean
			let value: unknown
			try {
				done = next.done === true
				value = done ? undefined : next.value
			} catch {
				stop()
				throw uploadBodyShapeError('Upload response body iterator result is not usable')
			}

			if (done) {
				break
			}

			let truncated: boolean
			try {
				truncated = accumulated.push(value)
			} catch (error) {
				stop()
				throw isUploadBodyShapeError(error) ? error : uploadBodyShapeError('Upload response body chunk is not usable')
			}

			if (truncated) {
				stop()
				return { ...accumulated.finish(), truncated: true, timedOut: false }
			}

			if (++chunksSinceYield >= 1024) {
				chunksSinceYield = 0
				await yieldUploadBodyLoop()
			}
		}
	} catch (error) {
		stop()
		if (deadline.timedOut) {
			return { ...accumulated.finish(), truncated: false, timedOut: true }
		}

		throw error
	} finally {
		deadline.clear()
	}

	return { ...accumulated.finish(), truncated: false, timedOut: false }
}

const readFetchUploadBody = async (
	response: Response,
	maxBytes: number,
	deadlineMs?: number
): Promise<BoundedUploadBody> => {
	let body: ReadableStream | null
	try {
		body = response.body
	} catch {
		discardFetchUploadBody(response)
		throw uploadBodyShapeError('Upload response body is not usable')
	}

	if (!body) {
		return { text: '', truncated: false, timedOut: false }
	}

	if (deadlineMs !== undefined && deadlineMs <= 0) {
		discardFetchUploadBody(body)
		return { text: '', truncated: false, timedOut: true }
	}

	let getReader: unknown
	try {
		getReader = body.getReader
	} catch {
		discardFetchUploadBody(body)
		throw uploadBodyShapeError('Upload response body reader is not usable')
	}

	if (typeof getReader !== 'function') {
		// a declared length over the cap is refused before any buffering;
		// an async-iterable body is capped chunk by chunk like a reader
		try {
			const declared = Number(response.headers.get('content-length'))
			if (Number.isFinite(declared) && declared > maxBytes) {
				discardFetchUploadBody(body)
				return { text: '', truncated: true, timedOut: false }
			}
		} catch {}

		let asyncIterator: unknown
		try {
			asyncIterator = (body as unknown as AsyncIterable<unknown>)[Symbol.asyncIterator]
		} catch {
			discardFetchUploadBody(body)
			throw uploadBodyShapeError('Upload response body iterator is not usable')
		}

		if (typeof asyncIterator === 'function') {
			return readAsyncIterableUploadBody(body as unknown as AsyncIterable<unknown>, maxBytes, deadlineMs)
		}

		// a text-only body cannot be capped while it arrives, but the
		// deadline still bounds how long the caller waits for it
		let textPromise: Promise<string>
		try {
			textPromise = response.text()
		} catch {
			// a text accessor that throws outright is a malformed
			// shape; a text() that merely rejects is not
			discardFetchUploadBody(body)
			throw uploadBodyShapeError('Upload response body is not text')
		}

		const textDeadline = uploadBodyDeadline(deadlineMs, () => discardFetchUploadBody(body))
		let text: string | typeof UPLOAD_BODY_TIMEOUT
		try {
			text = await textDeadline.race(textPromise)
		} catch (error) {
			// a rejecting text() is a network-shaped failure, but the
			// body behind it is still discarded like every other shape
			discardFetchUploadBody(body)
			throw error
		} finally {
			textDeadline.clear()
		}

		if (text === UPLOAD_BODY_TIMEOUT) {
			return { text: '', truncated: false, timedOut: true }
		}

		if (typeof text !== 'string') {
			discardFetchUploadBody(body)
			throw uploadBodyShapeError('Upload response body is not text')
		}

		// slice before encoding, so an oversized string is not copied whole
		// into a buffer just to be truncated back to the cap; the cap is
		// accounted on the original text, BOM included
		const bytes = Buffer.from(sliceWithoutLoneSurrogate(text, maxBytes))
		const invalidUtf8 = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(text)
		// a BOM is not JSON, and the reader path never surfaces one:
		// strip exactly one, or the reason and the result are both lost
		const bodyText = text.startsWith('\ufeff') ? text.slice(1) : text
		if (bytes.length > maxBytes || text.length > maxBytes) {
			discardFetchUploadBody(body)
			const truncatedText = bytes.subarray(0, maxBytes).toString()
			return {
				text: truncatedText.startsWith('\ufeff') ? truncatedText.slice(1) : truncatedText,
				truncated: true,
				timedOut: false,
				invalidUtf8
			}
		}

		return { text: bodyText, truncated: false, timedOut: false, invalidUtf8 }
	}

	let reader: ReadableStreamDefaultReader<Uint8Array>
	try {
		reader = (getReader as ReadableStream['getReader']).call(body) as ReadableStreamDefaultReader<Uint8Array>
	} catch {
		discardFetchUploadBody(body)
		throw uploadBodyShapeError('Upload response body reader is not usable')
	}

	let readerCancelRequested = false
	const cancelReader = () => {
		readerCancelRequested = true
		try {
			void Promise.resolve(reader.cancel()).catch(() => {})
		} catch {}

		discardFetchUploadBody(body)
	}

	let readerRead: ReadableStreamDefaultReader<Uint8Array>['read']
	try {
		readerRead = reader?.read
		if (!reader || typeof readerRead !== 'function') {
			throw uploadBodyShapeError('Upload response body reader is not usable')
		}
	} catch (error) {
		// a throwing read getter must not skip the cancel behind it
		cancelReader()
		throw isUploadBodyShapeError(error) ? error : uploadBodyShapeError('Upload response body reader is not usable')
	}

	const accumulated = uploadBodyAccumulator(maxBytes)
	let chunksSinceYield = 0
	// the deadline races each pending read and cancels the reader: a
	// reader whose cancel() does not settle its read() must not hold
	// the attempt past the deadline
	const deadline = uploadBodyDeadline(deadlineMs, cancelReader)
	try {
		for (;;) {
			if (deadline.expired()) {
				cancelReader()
				return { ...accumulated.finish(), truncated: false, timedOut: true }
			}

			let readPromise: Promise<ReadableStreamReadResult<Uint8Array>>
			try {
				readPromise = readerRead.call(reader)
			} catch (error) {
				if (deadline.timedOut) {
					return { ...accumulated.finish(), truncated: false, timedOut: true }
				}

				cancelReader()
				throw error
			}

			let result: ReadableStreamReadResult<Uint8Array> | typeof UPLOAD_BODY_TIMEOUT
			try {
				result = await deadline.race(readPromise)
			} catch (error) {
				if (deadline.timedOut) {
					return { ...accumulated.finish(), truncated: false, timedOut: true }
				}

				cancelReader()
				throw error
			}

			if (result === UPLOAD_BODY_TIMEOUT) {
				cancelReader()
				return { ...accumulated.finish(), truncated: false, timedOut: true }
			}

			if (!result || typeof result !== 'object') {
				cancelReader()
				throw uploadBodyShapeError('Upload response body reader result is not usable')
			}

			let done: boolean
			let value: unknown
			try {
				done = result.done
				value = done ? undefined : result.value
			} catch {
				cancelReader()
				throw uploadBodyShapeError('Upload response body reader result is not usable')
			}

			if (done) {
				break
			}

			let truncated: boolean
			try {
				truncated = accumulated.push(value)
			} catch (error) {
				cancelReader()
				// a chunk that makes push throw a non-shape error (a
				// detached view, a throwing byteLength getter) is the
				// same malformed body the other transports report as a
				// shape error, so it refreshes once instead of failing
				// over with the same stale auth
				throw isUploadBodyShapeError(error) ? error : uploadBodyShapeError('Upload response body chunk is not usable')
			}

			if (truncated) {
				cancelReader()
				return { ...accumulated.finish(), truncated: true, timedOut: false }
			}

			if (++chunksSinceYield >= 1024) {
				chunksSinceYield = 0
				await yieldUploadBodyLoop()
			}
		}
	} finally {
		deadline.clear()
		try {
			reader.releaseLock()
		} catch {}

		// the body was locked while the reader held it, so a cancel
		// that rejected there is retried now that the lock is released
		if (readerCancelRequested) {
			discardFetchUploadBody(body)
		}
	}

	return { ...accumulated.finish(), truncated: false, timedOut: deadline.timedOut }
}

const discardReadableUploadBody = (stream: Readable) => discardRawBody(stream)

const discardFetchUploadBody = (response: Response | ReadableStream | null | undefined) => {
	// a cancel that never settles must not block the fallbacks behind
	// it; each step gets a short grace, then the next one runs anyway
	const settleWithin = async (pending: Promise<unknown>): Promise<boolean> => {
		let timer: ReturnType<typeof setTimeout> | undefined
		try {
			return await Promise.race([
				Promise.resolve(pending).then(
					() => true,
					() => false
				),
				new Promise<boolean>(resolve => {
					timer = setTimeout(() => resolve(false), 250)
					// discarding a body must not keep the process alive
					// for the grace period on its own
					try {
						const unref = (timer as { unref?: unknown }).unref
						if (typeof unref === 'function') {
							unref.call(timer)
						}
					} catch {}
				})
			])
		} finally {
			if (timer) {
				clearTimeout(timer)
			}
		}
	}

	const cancelStream = async (stream: unknown): Promise<boolean> => {
		try {
			const cancel = (stream as ReadableStream)?.cancel
			if (typeof cancel === 'function') {
				return await settleWithin(cancel.call(stream))
			}
		} catch {}

		return false
	}

	const cancelViaReader = async (stream: unknown): Promise<boolean> => {
		try {
			const getReader = (stream as ReadableStream)?.getReader
			if (typeof getReader !== 'function') {
				return false
			}

			const reader = getReader.call(stream)
			try {
				return await settleWithin(reader.cancel())
			} finally {
				try {
					reader.releaseLock()
				} catch {}
			}
		} catch {}

		return false
	}

	// each fallback runs when the one before it is missing or rejects: a
	// rejected response-level cancel must not leave the body flowing
	void (async () => {
		if (await cancelStream(response)) {
			return
		}

		let body: unknown
		try {
			body = (response as Response)?.body
		} catch {}

		if (body && body !== response && (await cancelStream(body))) {
			return
		}

		if (await cancelViaReader(body ?? response)) {
			return
		}

		if (body && body !== response && (await cancelViaReader(response))) {
			return
		}

		// a destroy-only (Node Readable) or async-iterable-only body
		// has no cancel or reader to reach it through
		discardRawBody(body ?? response)
		if (body && body !== response) {
			discardRawBody(response)
		}
	})().catch(() => {})
}

// A broken redirect is this host's failure, not the upload's: it carries a 502 so the
// host loop moves on to the next host instead of giving up on all of them.
const redirectUploadUrl = (location: string, from: string): string => {
	// a Location is server-shaped input; nothing legitimate is this long,
	// and parsing an unbounded one costs per attempt
	if (location.length > 8192) {
		throw markAnsweringUploadAuthority(
			new Boom('Media upload redirect has an invalid Location', {
				statusCode: 502,
				data: { status: 502, hostname: reportedUploadHostname(new URL(from).host) }
			}),
			new URL(from).host
		)
	}

	const fromHostname = (() => {
		try {
			return normalizeUploadHostname(new URL(from).hostname)
		} catch {
			return undefined
		}
	})()
	const hostname = reportedUploadHostname(fromHostname)
	let next: URL
	try {
		next = parseUploadUrl(new URL(location, from).toString())
	} catch {
		throw markAnsweringUploadAuthority(
			new Boom('Media upload redirect has an invalid Location', {
				statusCode: 502,
				data: { status: 502, hostname }
			}),
			new URL(from).host
		)
	}

	// userinfo in a redirect is handled differently by each transport, and no
	// upload host needs it, so it is refused rather than forwarded
	if (next.username || next.password) {
		throw markAnsweringUploadAuthority(
			new Boom('Media upload redirect carries userinfo', {
				statusCode: 502,
				data: { status: 502, hostname }
			}),
			new URL(from).host
		)
	}

	// an authority the queue could never name (an underscore host, say)
	// carries no answering provenance the host loop can decide from, so
	// the redirect is refused here instead of its answer being
	// attributed to the offered host
	if (!normalizeUploadHostname(next.host)) {
		throw markAnsweringUploadAuthority(
			new Boom('Media upload redirect has an invalid Location', {
				statusCode: 502,
				data: { status: 502, hostname }
			}),
			new URL(from).host
		)
	}

	// a public host must not redirect the file, with its auth, at this machine
	// or the local network; a caller who chose a private custom host may be
	// redirected within it, since that choice was already theirs
	if (isPrivateUploadHostname(next.hostname) && !(fromHostname && isPrivateUploadHostname(fromHostname))) {
		throw markAnsweringUploadAuthority(
			new Boom('Media upload redirect points at a private host', {
				statusCode: 502,
				data: { status: 502, hostname }
			}),
			new URL(from).host
		)
	}

	// the file must not be re-POSTed in plaintext because a host asked for it
	if (new URL(from).protocol === 'https:' && next.protocol === 'http:') {
		throw markAnsweringUploadAuthority(
			new Boom('Media upload redirect downgrades https to http', {
				statusCode: 502,
				data: { status: 502, hostname }
			}),
			new URL(from).host
		)
	}

	return next.toString()
}

// an unreadable Location is a broken redirect from this host, so it
// fails over like an invalid one instead of stopping every host on
// the bare 3xx status a Location-less answer keeps
const unreadableRedirectLocation = (hostname: string) =>
	markAnsweringUploadAuthority(
		new Boom('Media upload redirect has an unreadable Location', {
			statusCode: 502,
			data: { status: 502, hostname: reportedUploadHostname(hostname) }
		}),
		hostname
	)

const tooManyUploadRedirects = (hostname: string) =>
	markAnsweringUploadAuthority(
		new Boom('Too many redirects', {
			statusCode: 502,
			data: { status: 502, hostname: reportedUploadHostname(hostname) }
		}),
		hostname
	)

const usableRedirectLocation = (location: unknown): location is string =>
	typeof location === 'string' && !!location.trim() && !location.trim().startsWith('#')

/** What {@link uploadWithNodeHttp} uploads, and where. */
export type UploadParams = {
	/** Where to upload to. */
	url: string
	/** The file. */
	filePath: string
	/** The headers of the request. */
	headers: Record<string, string>
	/**
	 * How long nothing may happen before the upload fails, in milliseconds. The Node, Bun and
	 * undici-dispatcher transports treat it as idle time; fetch treats it as total time.
	 * 60 seconds by default, and 0 turns it off.
	 */
	timeoutMs?: number
	/** The proxy to use. */
	agent?: Agent
	/** The file's size, when the caller already knows it. */
	fileSize?: number
}

// A node socket timeout fires after this long without network activity, so it ends an upload
// to a host that went silent but not a large upload that is still moving. Without it a stalled
// host kept sendMessage pending forever and the next host was never tried.
const DEFAULT_UPLOAD_IDLE_TIMEOUT_MS = 60_000

// the file can change between the stat and the send; sending more bytes
// than the Content-Length promises, or waiting out the idle timeout for
// bytes that will never come, are both worse than failing here, the
// same way on every transport
const uploadFileCounter = (size: number, onProgress?: () => void, onEnd?: () => void) => {
	let sent = 0
	const mismatch = () => {
		const error = new Error('Media upload file size changed while uploading') as Error & { code: string }
		error.code = 'ERR_INVALID_ARG_VALUE'
		return error
	}

	return new Transform({
		transform(chunk: Buffer, _encoding, callback) {
			sent += chunk.length
			if (sent > size) {
				callback(mismatch())
				return
			}

			onProgress?.()
			callback(null, chunk)
		},
		flush(callback) {
			if (sent !== size) {
				callback(mismatch())
				return
			}

			onEnd?.()
			callback()
		}
	})
}

// a caller 'content-length' in any case spelling is a second key beside
// the canonical one: node:http happens to deduplicate it, fetch merges
// it into an invalid value and a dispatcher refuses it outright, so
// every transport sends exactly the length it counted
const withUploadContentLength = <T extends Record<string, string | string[] | number>>(headers: T, size: number): T =>
	({
		...Object.fromEntries(Object.entries(headers).filter(([name]) => name.toLowerCase() !== 'content-length')),
		'Content-Length': size.toString()
	}) as unknown as T

/**
 * Uploads a file without loading it into memory. Works on Node.js and Bun.
 *
 * @param params - the file, and where to upload it
 * @param redirectCount - how many redirects were already followed
 * @returns WhatsApp's answer
 */
// each field is read once inside a guard: a throwing params getter
// reports in the same sanitized shape as the field it hid, never raw
const snapshotUploadParams = (params: UploadParams): UploadParams => {
	const snapshot = {} as Record<string, unknown>
	for (const field of ['url', 'filePath', 'headers', 'timeoutMs', 'agent', 'fileSize'] as const) {
		try {
			snapshot[field] = params?.[field]
		} catch (error) {
			if (field === 'headers') {
				throw markNonRetryableUploadError(
					new Boom('Invalid media upload headers', { statusCode: 400, data: { status: 400 } })
				)
			}

			if (field === 'timeoutMs') {
				throw markNonRetryableUploadError(
					new Boom('Invalid media upload timeout', { statusCode: 400, data: { status: 400 } })
				)
			}

			throw safeTerminalUploadError(error, '')
		}
	}

	return snapshot as UploadParams
}

/**
 * Uploads an encrypted media file over Node's http/https stack.
 *
 * @param givenParams - the upload URL, file and headers
 * @param redirectCount - how many redirects have already been followed
 * @returns the server's upload answer, or nothing on a redirect with no location
 */
const uploadWithNodeHttpOutcome = async (givenParams: UploadParams, redirectCount = 0): Promise<UploadOutcome> => {
	const {
		url,
		filePath,
		headers,
		timeoutMs: givenTimeoutMs,
		agent,
		fileSize: givenFileSize
	} = snapshotUploadParams(givenParams)
	assertUploadFilePath(filePath)
	const timeoutMs = assertUploadTimeout(givenTimeoutMs)
	const parsedUrl = parseUploadUrl(url)
	if (!Number.isSafeInteger(redirectCount) || redirectCount < 0) {
		throw markNonRetryableUploadError(
			new Boom('Invalid media upload redirect count', { statusCode: 400, data: { status: 400 } })
		)
	}

	if (redirectCount > MAX_UPLOAD_REDIRECTS) {
		throw tooManyUploadRedirects(parsedUrl.host)
	}

	// the same header class the host loop refuses: a direct caller must not
	// reach node:http with a trailer header, which throws uncaught on write.
	// Entries are read once and the snapshot is what is sent: a mutating
	// getter must not validate one value and send another, and a Boom a
	// getter throws is not rethrown with whatever it carries
	let headerRecord: Record<string, string>
	try {
		const entries = Object.entries(headers)
		// array values are copied first, then validated: the snapshot
		// that is sent is the snapshot that was checked, not an alias a
		// caller can mutate, and a sparse hole becomes the undefined
		// value the check refuses instead of reaching node:http
		const snapshot = entries.map(
			([name, value]) => [name, Array.isArray(value) ? [...value] : value] as [string, unknown]
		)
		if (snapshot.some(([name, value]) => isInvalidUploadHeader(name, value))) {
			throw new Error('invalid')
		}

		headerRecord = Object.fromEntries(snapshot) as Record<string, string>
	} catch {
		throw markNonRetryableUploadError(
			new Boom('Invalid media upload headers', { statusCode: 400, data: { status: 400 } })
		)
	}

	const httpModule = parsedUrl.protocol === 'https:' ? await import('https') : await import('http')

	// Get file size for Content-Length header (required for Node.js streaming)
	const fileSize = assertUploadFileSize(givenFileSize) ?? (await statUploadFile(filePath)).size

	let stream: Readable
	try {
		stream = createReadStream(filePath)
	} catch (error) {
		// a NUL path with a given fileSize skips the stat and throws
		// synchronously here on Node, with the path in the message
		throw markNonRetryableUploadError(sanitizedLocalFileError(error))
	}

	return new Promise((resolve, reject) => {
		let settled = false
		let responseReceived = false
		let req: ReturnType<typeof httpModule.request> | undefined
		let preSocketTimer: ReturnType<typeof setTimeout> | undefined
		const counter = uploadFileCounter(fileSize)
		let streamError: unknown
		const onStreamError = (givenError: unknown, fromFile = false) => {
			const error = fromFile ? asLocalFileStreamError(givenError) : givenError
			streamError = error
			if (responseReceived || !req) {
				return
			}

			try {
				req.destroy()
			} catch {}

			settleReject(classifyTransportFailure(error, error, false, parsedUrl.host))
		}

		stream.on('error', error => onStreamError(error, true))
		counter.on('error', onStreamError)
		// an early response settles the upload while the file may still be
		// sending; nothing else would stop that stream or close the request
		// each step best-effort: a custom agent that replaced a method
		// on the request must not turn teardown into a hang or a raw
		// throw out of a stream-error handler
		const teardown = () => {
			if (preSocketTimer) {
				clearTimeout(preSocketTimer)
			}

			try {
				if (!stream.readableEnded) {
					stream.destroy()
				}
			} catch {}

			try {
				counter.destroy()
			} catch {}

			try {
				if (req && !req.writableFinished) {
					req.destroy()
				}
			} catch {}
		}

		const settleResolve = (value: UploadOutcome) => {
			if (!settled) {
				settled = true
				try {
					teardown()
				} finally {
					resolve(value)
				}
			}
		}

		const settleReject = (error: unknown) => {
			if (!settled) {
				settled = true
				try {
					teardown()
				} finally {
					reject(error)
				}
			}
		}

		try {
			req = httpModule.request(
				{
					// URL.hostname keeps the brackets of an IPv6 literal, which
					// node:http would look up as a DNS name and never connect to
					hostname: parsedUrl.hostname.replace(/^\[(.*)\]$/, '$1'),
					port: parsedUrl.port || (parsedUrl.protocol === 'https:' ? 443 : 80),
					path: parsedUrl.pathname + parsedUrl.search,
					method: 'POST',
					headers: withUploadContentLength(headerRecord, fileSize),
					agent,
					timeout: timeoutMs
				},
				res => {
					responseReceived = true
					if (preSocketTimer) {
						clearTimeout(preSocketTimer)
					}

					// the server has answered, so sending the rest of the file is
					// pointless; the response handler owns the outcome from here
					try {
						if (!stream.readableEnded) {
							stream.unpipe(counter)
							counter.unpipe(req)
							stream.destroy()
							counter.destroy()
						}
					} catch {}

					void (async () => {
						let status: number
						try {
							status = res.statusCode ?? 0
						} catch {
							discardReadableUploadBody(res)
							settleReject(invalidUploadResponseError(parsedUrl.host))
							return
						}

						if (!isValidUploadStatus(status)) {
							discardReadableUploadBody(res)
							settleReject(invalidUploadResponseError(parsedUrl.host))
							return
						}

						let location: string | undefined
						try {
							const locationHeader = res.headers.location
							location = Array.isArray(locationHeader) ? locationHeader[0] : locationHeader
						} catch {
							if (REDIRECT_STATUSES.has(status)) {
								discardReadableUploadBody(res)
								settleReject(unreadableRedirectLocation(parsedUrl.host))
								return
							}
						}

						if (REDIRECT_STATUSES.has(status) && usableRedirectLocation(location)) {
							discardReadableUploadBody(res)
							if (redirectCount >= MAX_UPLOAD_REDIRECTS) {
								settleReject(tooManyUploadRedirects(parsedUrl.host))
								return
							}

							const newUrl = redirectUploadUrl(location, url)
							// this leg's request still holds its agent socket: the
							// file stopped when the redirect answered, so it never
							// finishes, and a maxSockets:1 agent would queue the
							// target leg behind it forever
							try {
								if (req && !req.writableFinished) {
									req.destroy()
								}
							} catch {}

							settleResolve(
								await uploadWithNodeHttpOutcome(
									{
										url: newUrl,
										filePath,
										headers: toHeaderRecord(headersForRedirect(headerRecord, url, newUrl)),
										timeoutMs,
										agent,
										fileSize
									},
									redirectCount + 1
								).catch(error => {
									throw markRedirectedUploadFailure(error, parsedUrl.host, new URL(newUrl).host)
								})
							)
							return
						}

						if (status === 204 || status === 205) {
							// a null-body status carries no answer, whatever a
							// malformed peer put after the headers; fetch discards
							// it the same way
							discardReadableUploadBody(res)
							settleResolve(uploadOutcome(undefined, parsedUrl.host))
							return
						}

						if (status < 200 || status >= 300) {
							// The status is known before the body is read, so a body that
							// breaks or stalls cannot turn a 401/413/507 into a network error.
							let body = ''
							try {
								body = (
									await readReadableUploadBody(
										res,
										MAX_UPLOAD_ERROR_BODY_BYTES,
										timeoutMs ? Math.min(1000, timeoutMs) : 1000
									)
								).text
							} catch {
								// the status, not the broken body, decides what happens next
							}

							settleReject(mediaUploadStatusError(status, parsedUrl.host, uploadErrorReason(body)))
							return
						}

						let successBody: BoundedUploadBody
						try {
							successBody = await readReadableUploadBody(res, MAX_UPLOAD_RESPONSE_BYTES, timeoutMs || undefined, true)
						} catch (error) {
							throw isUploadBodyShapeError(error) ? invalidUploadResponseError(parsedUrl.host) : error
						}

						const { text, truncated, timedOut, invalidUtf8 } = successBody
						if (timedOut) {
							throw new Error('Upload timeout')
						}

						if (invalidUtf8 && !truncated) {
							throw invalidUploadResponseError(parsedUrl.host)
						}

						settleResolve(uploadOutcome(truncated ? undefined : parseMediaUploadResult(text), parsedUrl.host))
					})().catch(error => settleReject(classifyTransportFailure(error, streamError, false, parsedUrl.host)))
				}
			)
		} catch (error) {
			settleReject(
				streamError !== undefined
					? classifyTransportFailure(streamError, streamError, false, parsedUrl.host)
					: classifyTransportFailure(error, undefined, false, parsedUrl.host)
			)
			return
		}

		try {
			// the socket idle timeout only starts once the connection is
			// established: a request queued behind a stalled one, held
			// by a proxy agent's async handshake, or stuck in DNS, TCP
			// connect or the TLS handshake would wait unbounded (on Bun
			// the socket timeout starts at secureConnect for https).
			// This watchdog bounds that establishment phase only, as
			// idle time per phase; once the connection is established
			// the socket timeout owns the idle semantics, so a
			// progressing upload is never killed by it
			let assignedSocket: { destroy?: unknown } | undefined
			const armEstablishmentWatchdog = () => {
				if (!timeoutMs || settled || responseReceived) {
					return
				}

				if (preSocketTimer) {
					clearTimeout(preSocketTimer)
				}

				preSocketTimer = setTimeout(() => {
					if (!responseReceived) {
						try {
							;(assignedSocket as { destroy?: () => void } | undefined)?.destroy?.()
						} catch {}

						settleReject(new Error('Upload timeout'))
					}
				}, timeoutMs)
			}

			const clearEstablishmentWatchdog = () => {
				if (preSocketTimer) {
					clearTimeout(preSocketTimer)
					preSocketTimer = undefined
				}
			}

			armEstablishmentWatchdog()

			let socketHandled = false
			const onAssignedSocket = (socket: any) => {
				if (socketHandled) {
					return
				}

				socketHandled = true
				assignedSocket = socket
				if (settled) {
					// the queue entry outlived the watchdog: a late socket
					// must not start a zombie upload beside the next host
					clearEstablishmentWatchdog()
					try {
						socket.destroy()
					} catch {}

					try {
						req.destroy()
					} catch {}

					return
				}

				// a pooled or proxy-established socket never re-fires
				// connect/secureConnect, and an exotic socket without
				// the establishing shape keeps the old behavior: only a
				// socket still establishing extends the watchdog. A
				// socket assigned after TCP connect but before the TLS
				// handshake finishes is no longer connecting, yet it is
				// not established either: secureConnecting says so, and
				// clearing here would leave that handshake unbounded.
				// Each field is read on its own, so one throwing getter
				// cannot hide the establishing state beside it
				let connecting: unknown
				let encrypted: unknown
				let secureConnecting: unknown
				try {
					connecting = socket.connecting
				} catch {}

				try {
					encrypted = socket.encrypted
				} catch {}

				try {
					secureConnecting = socket.secureConnecting
				} catch {}

				if (connecting !== true && secureConnecting !== true) {
					clearEstablishmentWatchdog()
					return
				}

				// assignment ends the queue phase: the phase that starts
				// here gets its own idle bound, not what is left of the
				// queue's
				armEstablishmentWatchdog()
				try {
					if (connecting === true) {
						socket.once?.('lookup', armEstablishmentWatchdog)
					}

					if ((parsedUrl.protocol === 'https:' && encrypted === true) || secureConnecting === true) {
						if (connecting === true) {
							socket.once?.('connect', armEstablishmentWatchdog)
						}

						socket.once?.('secureConnect', clearEstablishmentWatchdog)
					} else if (connecting === true) {
						socket.once?.('connect', clearEstablishmentWatchdog)
					}
				} catch {
					clearEstablishmentWatchdog()
				}
			}

			req.on('socket', onAssignedSocket)
			// a custom agent may assign the socket synchronously during
			// request(), before the handler above was attached
			try {
				const existing = (req as { socket?: unknown }).socket
				if (existing) {
					onAssignedSocket(existing)
				}
			} catch {}

			req.on('error', error => {
				// Once a response arrives, its handler owns the outcome; a socket error
				// while the body drains must not replace the status or the parsed result.
				if (!responseReceived) {
					settleReject(classifyTransportFailure(error, undefined, false, parsedUrl.host))
				}
			})
			req.on('upgrade', (_res, socket) => {
				try {
					socket.destroy()
				} catch {}

				if (!responseReceived) {
					settleReject(mediaUploadStatusError(101, parsedUrl.host))
				}
			})
			req.on('connect', (_res, socket) => {
				try {
					socket.destroy()
				} catch {}

				if (!responseReceived) {
					settleReject(mediaUploadStatusError(101, parsedUrl.host))
				}
			})
			req.on('timeout', () => {
				// after a response the handler's own body deadlines decide; this
				// socket timeout must not settle over the status it is reading
				if (!responseReceived) {
					try {
						req.destroy()
					} catch {}

					settleReject(new Error('Upload timeout'))
				}
			})
			// pipe() leaves the source open when the request closes early (timeout, error), so a
			// stalled upload would keep its file descriptor and buffered data
			req.on('close', () => {
				try {
					if (!stream.readableEnded) {
						stream.destroy()
					}
				} catch {}

				try {
					counter.destroy()
				} catch {}
			})
			stream.pipe(counter).pipe(req)
		} catch (error) {
			settleReject(
				streamError !== undefined
					? classifyTransportFailure(streamError, streamError, false, parsedUrl.host)
					: classifyTransportFailure(error, undefined, false, parsedUrl.host)
			)
		}
	})
}

export const uploadWithNodeHttp = async (
	givenParams: UploadParams,
	redirectCount = 0
): Promise<MediaUploadResult | undefined> => (await uploadWithNodeHttpOutcome(givenParams, redirectCount)).result

/** Upload through an undici dispatcher, for example a ProxyAgent, which node:https cannot use */
const uploadWithDispatcher = async (givenParams: UploadParams, redirectCount = 0): Promise<UploadOutcome> => {
	const { url, filePath, headers, timeoutMs: givenTimeoutMs, agent, fileSize } = snapshotUploadParams(givenParams)
	assertUploadFilePath(filePath)
	const timeoutMs = assertUploadTimeout(givenTimeoutMs)
	const parsedUrl = parseUploadUrl(url)
	if (redirectCount > MAX_UPLOAD_REDIRECTS) {
		throw tooManyUploadRedirects(parsedUrl.host)
	}

	assertUsableDispatcher(agent)
	const size = assertUploadFileSize(fileSize) ?? (await statUploadFile(filePath)).size
	let body: Readable
	try {
		body = createReadStream(filePath)
	} catch (error) {
		throw markNonRetryableUploadError(sanitizedLocalFileError(error))
	}

	let bodyError: unknown
	let superseded = false
	// undici's headersTimeout bounds a blocked socket and a silent server, but not
	// a file stream that stalls before the socket does; an idle watchdog reset by
	// file progress covers that gap, and is cleared once headers arrive. Progress
	// is observed through a pass-through transform: a 'data' listener on the file
	// stream would switch it to flowing mode and consume the file before the
	// dispatcher is ready to send it, while the transform only sees chunks the
	// dispatcher actually pulls, with backpressure pausing the file meanwhile.
	const controller = new AbortController()
	let headersReceived = false
	let watchdog: ReturnType<typeof setTimeout> | undefined
	let watchdogReject: ((error: Error) => void) | undefined
	const watchdogPromise = new Promise<never>((_resolve, reject) => {
		watchdogReject = reject
	})
	// a dispatcher that ignores the abort signal must not outlive the
	// watchdog; the race below settles the upload either way
	void watchdogPromise.catch(() => {})
	const armWatchdog = () => {
		// once headers arrive the response body deadlines decide; a file
		// chunk pulled after that must not re-arm the watchdog and abort
		// the body read beside it
		if (!timeoutMs || headersReceived) {
			return
		}

		if (watchdog) {
			clearTimeout(watchdog)
		}

		watchdog = setTimeout(() => {
			controller.abort(new Error('Upload timeout'))
			watchdogReject?.(new Error('Upload timeout'))
		}, timeoutMs)
	}

	// the watchdog bounds a stalled file, not a slow wire: undici pulls
	// chunks ahead of the socket, so the last pull can precede the
	// headers by more than the timeout on a throttled upload that is
	// progressing fine. Once the file is fully pulled the watchdog is
	// re-armed once, so the wait for the answer is bounded the same way
	// the dispatcher's headersTimeout bounds it.
	const progress = uploadFileCounter(size, armWatchdog)
	// 'end' is the readable side: the dispatcher has pulled every byte.
	// The transform's flush would fire earlier, as soon as the file
	// stream filled its buffer, even if nothing ever pulled it
	progress.once('end', () => {
		// a custom dispatcher that ignores headersTimeout must not hold
		// the attempt forever once it has pulled the whole file
		armWatchdog()
	})
	body.on('error', givenError => {
		const error = asLocalFileStreamError(givenError)
		if (!superseded) {
			bodyError = error
		}

		progress.destroy(isUploadErrorInstance(error, Error) ? (error as Error) : undefined)
	})
	progress.on('error', error => {
		if (!superseded) {
			bodyError ??= error
		}
	})
	body.pipe(progress)
	armWatchdog()
	// a body getter that throws must not replace the status beside it
	const discardDispatcherBody = (response: { body: Readable }) => {
		try {
			discardReadableUploadBody(response.body)
		} catch {}
	}

	try {
		const requestPromise = requestWithDispatcher(parsedUrl, agent, {
			method: 'POST',
			headers: withUploadContentLength(headers, size),
			body: progress,
			signal: controller.signal,
			headersTimeoutMs: timeoutMs,
			bodyTimeoutMs: timeoutMs,
			preserveFailure: true
		})
		// a response that arrives after the watchdog fired is discarded,
		// not left holding its body open
		void requestPromise.then(
			late => {
				if (controller.signal.aborted) {
					try {
						discardReadableUploadBody(late.body)
					} catch {}
				}
			},
			() => {}
		)
		const response = timeoutMs ? await Promise.race([requestPromise, watchdogPromise]) : await requestPromise
		headersReceived = true
		if (watchdog) {
			clearTimeout(watchdog)
		}

		// the server has answered, so sending the rest of the file is
		// pointless; unpipe and pause rather than destroy, which could
		// abort the response body the dispatcher is still delivering.
		// Pause alone does not stop a flowing progress stream pulling
		// the file through the pipe
		body.unpipe(progress)
		body.pause()
		progress.pause()

		let status: number
		try {
			status = response.status
		} catch {
			try {
				discardDispatcherBody(response)
			} catch {}

			throw invalidUploadResponseError(parsedUrl.host)
		}

		// a malformed status is not a 2xx answer: NaN, a fraction or a
		// string satisfies neither comparison below and would otherwise
		// fall through to the success-body parse
		if (!isValidUploadStatus(status)) {
			discardDispatcherBody(response)
			throw invalidUploadResponseError(parsedUrl.host)
		}

		let locationValue: string | undefined
		if (REDIRECT_STATUSES.has(status)) {
			try {
				const { location } = response.headers
				locationValue = Array.isArray(location) ? location[0] : location
			} catch {
				discardDispatcherBody(response)
				throw unreadableRedirectLocation(parsedUrl.host)
			}
		}

		if (REDIRECT_STATUSES.has(status) && usableRedirectLocation(locationValue)) {
			discardDispatcherBody(response)
			if (redirectCount >= MAX_UPLOAD_REDIRECTS) {
				throw tooManyUploadRedirects(parsedUrl.host)
			}

			const newUrl = redirectUploadUrl(locationValue, url)
			// the redirect answer supersedes this leg, as on Node: its stream
			// is stopped before recursing so a late failure cannot mask the
			// target leg's own, and the two streams do not run together
			superseded = true
			bodyError = undefined
			progress.destroy()
			body.destroy()
			return await uploadWithDispatcher(
				{
					url: newUrl,
					filePath,
					headers: toHeaderRecord(headersForRedirect(headers, url, newUrl)),
					timeoutMs,
					agent,
					fileSize
				},
				redirectCount + 1
			).catch(error => {
				throw markRedirectedUploadFailure(error, parsedUrl.host, new URL(newUrl).host)
			})
		}

		if (status === 204 || status === 205) {
			discardDispatcherBody(response)
			return uploadOutcome(undefined, parsedUrl.host)
		}

		if (status < 200 || status >= 300) {
			let errorBody = ''
			try {
				errorBody = (
					await readReadableUploadBody(
						response.body,
						MAX_UPLOAD_ERROR_BODY_BYTES,
						timeoutMs ? Math.min(1000, timeoutMs) : 1000
					)
				).text
			} catch {
				// the status, not the broken body, decides what happens next
			}

			throw mediaUploadStatusError(status, parsedUrl.host, uploadErrorReason(errorBody))
		}

		// a throwing body getter on a 2xx is the same malformed shape
		// as a chunk that is not bytes; on an error status it is
		// swallowed above and the status decides
		let responseBody: Readable
		try {
			responseBody = response.body
		} catch {
			throw invalidUploadResponseError(parsedUrl.host)
		}

		let successBody: BoundedUploadBody
		try {
			successBody = await readReadableUploadBody(responseBody, MAX_UPLOAD_RESPONSE_BYTES, timeoutMs || undefined, true)
		} catch (error) {
			throw isUploadBodyShapeError(error) ? invalidUploadResponseError(parsedUrl.host) : error
		}

		const { text, truncated, timedOut, invalidUtf8 } = successBody
		if (timedOut) {
			throw new Error('Upload timeout')
		}

		if (invalidUtf8 && !truncated) {
			throw invalidUploadResponseError(parsedUrl.host)
		}

		return uploadOutcome(truncated ? undefined : parseMediaUploadResult(text), parsedUrl.host)
	} catch (error) {
		// a status the server answered with decides what happens next, even if the
		// file stream also failed; a 501 from the server is a retryable 5xx, and
		// only an unusable dispatcher (checked above, before the request) stops here
		throw classifyTransportFailure(error, bodyError, false, parsedUrl.host)
	} finally {
		if (watchdog) {
			clearTimeout(watchdog)
		}

		progress.destroy()
		body.destroy()
	}
}

const uploadWithFetch = async (
	givenParams: UploadParams,
	redirectCount = 0,
	deadlineAt?: number
): Promise<UploadOutcome> => {
	const { url, filePath, headers, timeoutMs: givenTimeoutMs, fileSize } = snapshotUploadParams(givenParams)
	assertUploadFilePath(filePath)
	const timeoutMs = assertUploadTimeout(givenTimeoutMs)
	const parsedUrl = parseUploadUrl(url)
	if (redirectCount > MAX_UPLOAD_REDIRECTS) {
		throw tooManyUploadRedirects(parsedUrl.host)
	}

	const size = assertUploadFileSize(fileSize) ?? (await statUploadFile(filePath)).size
	let stream: Readable
	try {
		stream = createReadStream(filePath)
	} catch (error) {
		throw markNonRetryableUploadError(sanitizedLocalFileError(error))
	}

	const counter = uploadFileCounter(size)
	let streamError: unknown
	let superseded = false
	let responseReceived = false
	const onStreamError = (givenError: unknown, fromFile = false) => {
		if (superseded) {
			return
		}

		streamError ??= fromFile ? asLocalFileStreamError(givenError) : givenError
		// pipe does not forward source errors, so the web body would
		// never settle; after headers the response body is delivering
		// and the counter must not be destroyed under it
		if (fromFile && !responseReceived) {
			counter.destroy(streamError instanceof Error ? streamError : new Error('Upload file stream failed'))
		}
	}

	stream.on('error', error => onStreamError(error, true))
	counter.on('error', onStreamError)
	stream.pipe(counter)
	// one total deadline for the whole attempt, redirects included, so following
	// five of them cannot stretch the limit sixfold
	const deadline = deadlineAt ?? (timeoutMs ? Date.now() + timeoutMs : undefined)
	const remainingMs = () => (deadline === undefined ? undefined : deadline - Date.now())
	try {
		// fetch has no idle timeout, so the limit is total here; 0 turns it off, as on Node.
		// Redirects are followed by hand so a 301/302/303 re-POSTs the file instead of
		// fetch turning the request into a bodyless GET, as the other transports do.
		const remaining = remainingMs()
		if (remaining !== undefined && remaining <= 0) {
			throw new Error('Upload timeout')
		}

		const fetchPromise = fetch(url, {
			method: 'POST',
			body: Readable.toWeb(counter) as ReadableStream,
			// without a length some hosts and proxies answer 411, which would stop the upload
			headers: withUploadContentLength(headers, size),
			duplex: 'half',
			redirect: 'manual',
			signal: remaining !== undefined ? AbortSignal.timeout(remaining) : undefined
		})
		// the deadline races the request itself, not only its signal: a
		// fetch that ignores the signal must not hold the attempt, and a
		// response that arrives after it is discarded, not left open
		let fetchTimedOut = false
		void fetchPromise.then(
			late => {
				if (fetchTimedOut) {
					discardFetchUploadBody(late)
				}
			},
			() => {}
		)
		let response: Response
		if (remaining === undefined) {
			response = await fetchPromise
		} else {
			let timer: ReturnType<typeof setTimeout> | undefined
			try {
				const raced = await Promise.race([
					fetchPromise,
					new Promise<typeof UPLOAD_BODY_TIMEOUT>(resolve => {
						timer = setTimeout(() => {
							fetchTimedOut = true
							resolve(UPLOAD_BODY_TIMEOUT)
						}, remaining)
					})
				])
				if (raced === UPLOAD_BODY_TIMEOUT) {
					throw new Error('Upload timeout')
				}

				response = raced
			} finally {
				if (timer) {
					clearTimeout(timer)
				}
			}
		}

		// the server has answered, so sending the rest of the file is
		// pointless; unpipe and pause rather than destroy, which could
		// abort the response body fetch is still delivering. Pause
		// alone does not stop the counter pulling through the pipe
		responseReceived = true
		stream.unpipe(counter)
		stream.pause()
		counter.pause()
		let status: number
		try {
			status = response.status
		} catch {
			discardFetchUploadBody(response)
			throw invalidUploadResponseError(parsedUrl.host)
		}

		if (!isValidUploadStatus(status)) {
			discardFetchUploadBody(response)
			throw invalidUploadResponseError(parsedUrl.host)
		}

		let location: string | null = null
		if (REDIRECT_STATUSES.has(status)) {
			try {
				location = response.headers.get('location')
			} catch {
				discardFetchUploadBody(response)
				throw unreadableRedirectLocation(parsedUrl.host)
			}
		}

		if (REDIRECT_STATUSES.has(status) && usableRedirectLocation(location)) {
			discardFetchUploadBody(response)
			if (redirectCount >= MAX_UPLOAD_REDIRECTS) {
				throw tooManyUploadRedirects(parsedUrl.host)
			}

			const newUrl = redirectUploadUrl(location, url)
			superseded = true
			streamError = undefined
			stream.destroy()
			counter.destroy()
			return await uploadWithFetch(
				{
					url: newUrl,
					filePath,
					headers: toHeaderRecord(headersForRedirect(headers, url, newUrl)),
					timeoutMs,
					fileSize
				},
				redirectCount + 1,
				deadline
			).catch(error => {
				throw markRedirectedUploadFailure(error, parsedUrl.host, new URL(newUrl).host)
			})
		}

		if (status === 204 || status === 205) {
			discardFetchUploadBody(response)
			return uploadOutcome(undefined, parsedUrl.host)
		}

		if (status < 200 || status >= 300) {
			let errorBody = ''
			try {
				errorBody = (
					await readFetchUploadBody(
						response,
						MAX_UPLOAD_ERROR_BODY_BYTES,
						remainingMs() === undefined ? 1000 : Math.max(0, Math.min(1000, remainingMs()!))
					)
				).text
			} catch {
				// the status, not the broken body, decides what happens next
			}

			throw mediaUploadStatusError(status, parsedUrl.host, uploadErrorReason(errorBody))
		}

		let successBody: BoundedUploadBody
		try {
			successBody = await readFetchUploadBody(response, MAX_UPLOAD_RESPONSE_BYTES, remainingMs())
		} catch (error) {
			throw isUploadBodyShapeError(error) ? invalidUploadResponseError(parsedUrl.host) : error
		}

		const { text, truncated, timedOut, invalidUtf8 } = successBody
		if (timedOut) {
			throw new Error('Upload timeout')
		}

		if (invalidUtf8 && !truncated) {
			throw invalidUploadResponseError(parsedUrl.host)
		}

		return uploadOutcome(truncated ? undefined : parseMediaUploadResult(text), parsedUrl.host)
	} catch (error) {
		throw classifyTransportFailure(
			error,
			streamError,
			streamError === undefined && deadline !== undefined && Date.now() >= deadline,
			parsedUrl.host
		)
	} finally {
		stream.destroy()
		counter.destroy()
	}
}

/**
 * Uploads media to WhatsApp servers.
 *
 * Node and Bun upload through node:https. Node's fetch buffers the entire request body in memory
 * (https://github.com/nodejs/undici/issues/4058), and Bun's sends a file stream without a
 * Content-Length and never gives up on a host that stops responding.
 *
 * An undici dispatcher passed as `fetchAgent` sends the upload itself, since node:https cannot use one
 * and Bun's fetch ignores it. Other runtimes use fetch unless there is a Node agent to honor.
 */
const uploadMedia = async (
	params: UploadParams,
	rawLogger?: ILogger,
	classified?: 'dispatcher' | 'node' | 'fetch'
): Promise<UploadOutcome> => {
	const logger = safeUploadLogger(rawLogger)
	// the host loop classified the agent once and captured it; reading
	// a mutating dispatch getter again here could reclassify a Node
	// agent as a dispatcher (or the reverse) and bypass the proxy
	const agent = params.agent
	const transport =
		classified ?? (isFetchDispatcher(agent) ? 'dispatcher' : hasNodeHttpClient() || agent ? 'node' : 'fetch')
	if (transport === 'dispatcher') {
		assertUsableDispatcher(agent)
		logger?.debug('Using the undici dispatcher for upload')
		return uploadWithDispatcher(params)
	}

	if (transport === 'node') {
		assertUsableAgent(agent)
		logger?.debug({ hasHttpsAgent: !!agent }, 'Using Node.js https module for upload')
		return uploadWithNodeHttpOutcome(params)
	}

	logger?.debug('Using web-standard Fetch API for upload')
	return uploadWithFetch(params)
}

// Same mapping as WA Web (WAWebMmsMediaTypes): channel documents keep /mms/document.
const NEWSLETTER_MEDIA_PATHS: Partial<Record<MediaType, string>> = {
	audio: '/newsletter/newsletter-audio',
	gif: '/newsletter/newsletter-gif',
	image: '/newsletter/newsletter-image',
	ptt: '/newsletter/newsletter-ptt',
	ptv: '/newsletter/newsletter-ptv',
	sticker: '/newsletter/newsletter-sticker',
	video: '/newsletter/newsletter-video'
}

// WA Web only asks the server to generate thumbnails for channel images and videos
// (WAWebMediaGatingUtils.isThumbnailGenerationOnServerEnabledForMediaType), not for gifs or PTVs.
const NEWSLETTER_SERVER_THUMB_MEDIA_TYPES: ReadonlySet<MediaType> = new Set(['image', 'video'])

const MAX_UPLOAD_HOSTS = 32

const assertMediaConnInfo = (info: MediaConnInfo): MediaConnInfo => {
	// read once: a mutating getter must not validate one auth and send another
	let auth: unknown
	let hosts: unknown
	let ttl: unknown
	let fetchDate: unknown
	let hostsIsArray = false
	try {
		auth = info?.auth
		hosts = info?.hosts
		ttl = info?.ttl
		fetchDate = info?.fetchDate
		hostsIsArray = Array.isArray(hosts)
	} catch {}

	if (
		typeof auth !== 'string' ||
		!auth ||
		/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(auth) ||
		!hostsIsArray
	) {
		throw new Boom('Media connection returned an invalid response', { statusCode: 502, data: { status: 502 } })
	}

	return { auth, hosts: hosts as MediaConnInfo['hosts'], ttl: ttl as number, fetchDate: fetchDate as Date }
}

/**
 * Makes the function that uploads files to WhatsApp.
 *
 * @param config - the socket's config
 * @param refreshMediaConn - gets permission to upload, again if asked to
 * @returns the function
 */
export const getWAUploadToServer = (
	config: SocketConfig,
	refreshMediaConn: (force: boolean) => Promise<MediaConnInfo>
): WAMediaUploadFunction => {
	const logger = safeUploadLoggerFrom(config)
	return async (filePath, givenOpts) => {
		// read once inside a guard: a throwing opts getter reports
		// sanitized, not raw, and cannot swap the media type after
		// the path for it was chosen
		let mediaType: MediaType
		let fileEncSha256B64: string
		let timeoutMs: number | undefined
		let newsletter: boolean | undefined
		try {
			mediaType = givenOpts?.mediaType
			fileEncSha256B64 = givenOpts?.fileEncSha256B64
			timeoutMs = givenOpts?.timeoutMs
			newsletter = givenOpts?.newsletter
		} catch (error) {
			throw safeTerminalUploadError(error, '')
		}

		if (newsletter !== undefined && typeof newsletter !== 'boolean') {
			throw markNonRetryableUploadError(
				new Boom('Invalid media upload request', { statusCode: 400, data: { status: 400 } })
			)
		}

		let customUploadHosts: SocketConfig['customUploadHosts']
		let fetchAgent: SocketConfig['fetchAgent']
		let options: SocketConfig['options']
		try {
			customUploadHosts = config.customUploadHosts
			fetchAgent = config.fetchAgent
			options = config.options
		} catch (error) {
			throw safeTerminalUploadError(error, '')
		}

		assertUploadTimeout(timeoutMs)
		let agent: SocketConfig['fetchAgent']
		try {
			agent = fetchAgent ?? options?.agent
		} catch (error) {
			throw safeTerminalUploadError(error, '')
		}

		let agentKind: 'dispatcher' | 'node' | 'fetch'
		try {
			if (!isFetchDispatcher(agent)) {
				assertUsableAgent(agent)
				agentKind = hasNodeHttpClient() || agent ? 'node' : 'fetch'
			} else {
				agentKind = 'dispatcher'
				// classify once and capture the validated functions: a
				// mutating dispatch/request getter must not answer
				// differently on each later read and send the upload
				// through node:https as an agent, or the reverse
				const dispatcher = agent as unknown as {
					dispatch: (...args: never[]) => unknown
					request: (...args: never[]) => unknown
				}
				const dispatch = dispatcher.dispatch
				const request = dispatcher.request
				if (typeof dispatch !== 'function' || typeof request !== 'function') {
					assertUsableDispatcher({ dispatch, request })
				}

				agent = {
					dispatch: dispatch.bind(agent),
					request: request.bind(agent)
				} as unknown as SocketConfig['fetchAgent']
			}
		} catch (error) {
			throw safeTerminalUploadError(error, '')
		}

		// own keys only: a prototype key ('constructor', '__proto__') is
		// not a media type and must not name a path
		const mediaPath =
			typeof mediaType !== 'string'
				? undefined
				: ((newsletter && Object.prototype.hasOwnProperty.call(NEWSLETTER_MEDIA_PATHS, mediaType)
						? NEWSLETTER_MEDIA_PATHS[mediaType]
						: undefined) ??
					(Object.prototype.hasOwnProperty.call(MEDIA_PATH_MAP, mediaType) ? MEDIA_PATH_MAP[mediaType] : undefined))
		if (
			!mediaPath ||
			typeof fileEncSha256B64 !== 'string' ||
			/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(fileEncSha256B64)
		) {
			throw markNonRetryableUploadError(
				new Boom('Invalid media upload request', { statusCode: 400, data: { status: 400 } })
			)
		}

		// read once: a getter must not validate one hostname and queue another
		let customHostEntries: unknown[]
		try {
			if (!Array.isArray(customUploadHosts)) {
				throw new Error('invalid')
			}

			// bounded index loop, not a caller map/iterator: a hostile
			// map answer or element getter is the same invalid host, and
			// a huge list is refused before it is validated whole
			// the length is captured once: a length trap or an element
			// getter that grows the list must not extend the loop past
			// the bound that was checked
			const customHostCount: unknown = customUploadHosts.length
			if (
				typeof customHostCount !== 'number' ||
				!Number.isSafeInteger(customHostCount) ||
				customHostCount < 0 ||
				customHostCount > 4096
			) {
				throw new Error('invalid')
			}

			customHostEntries = []
			for (let hostIndex = 0; hostIndex < customHostCount; hostIndex++) {
				customHostEntries.push(customUploadHosts[hostIndex]?.hostname)
			}
		} catch {
			throw markNonRetryableUploadError(
				new Boom('Invalid custom media upload host', { statusCode: 400, data: { status: 400 } })
			)
		}

		for (const hostname of customHostEntries) {
			if (!isValidUploadHostname(hostname)) {
				throw markNonRetryableUploadError(
					new Boom('Invalid custom media upload host', { statusCode: 400, data: { status: 400 } })
				)
			}
		}

		// a missing or unreadable file fails the same way on every host, so it is
		// checked once here instead of being retried host by host
		const { size: fileSize } = await statUploadFile(filePath)

		// send a query JSON to obtain the url & auth token to upload our media; a
		// cached connection without auth is refreshed once instead of failing uploads
		let uploadInfo: MediaConnInfo
		let forcedInitialRefresh = false
		try {
			uploadInfo = assertMediaConnInfo(await refreshMediaConn(false))
		} catch {
			forcedInitialRefresh = true
			try {
				uploadInfo = assertMediaConnInfo(await refreshMediaConn(true))
			} catch (error) {
				// reported in the sanitized shape, not as the refresh threw it
				throw safeTerminalUploadError(error, '')
			}
		}

		fileEncSha256B64 = encodeBase64EncodedStringForUpload(fileEncSha256B64)

		// PPS cover uploads need a media_id or the business_profile IQ rejects the upload receipt as bad-request
		const mediaId = mediaType === 'biz-cover-photo' ? `&media_id=${Crypto.randomInt(0, 281474976710655)}` : ''

		// Prepare common headers
		let requestHeaders: Headers
		try {
			requestHeaders = new Headers(options?.headers)
		} catch {
			// the platform message can embed the offending header value
			throw markNonRetryableUploadError(
				new Boom('Invalid media upload headers', { statusCode: 400, data: { status: 400 } })
			)
		}

		let invalidHeader = false
		requestHeaders.forEach((value, name) => {
			if (isInvalidUploadHeader(name, value)) {
				invalidHeader = true
			}
		})
		if (invalidHeader) {
			throw markNonRetryableUploadError(
				new Boom('Invalid media upload headers', { statusCode: 400, data: { status: 400 } })
			)
		}

		requestHeaders.set('Content-Type', 'application/octet-stream')
		requestHeaders.set('Origin', DEFAULT_ORIGIN)
		// set from the file by each uploader
		requestHeaders.delete('Content-Length')
		const headers = toHeaderRecord(requestHeaders)

		// WA Web waits 1, then 2, then 4 seconds between upload attempts
		const backoffMs = (attempt: number) => Math.min(1000 * 2 ** (attempt - 1), 4000)
		const triedHosts = new Set<string>()
		const customHostnames = new Set(
			customHostEntries.map(hostname => normalizeUploadHostname(hostname)).filter((h): h is string => !!h)
		)
		// the server list is server-shaped input too: scan a bounded prefix
		// for every usable host in it, and compute it once per media
		// connection instead of on every rebuild.
		// A server host a custom host already names is still a usable server
		// host; it is only deduplicated out of the queue, not out of this check
		let cachedServerHosts: { info: MediaConnInfo; hosts: string[] } | undefined
		const usableServerHosts = (): string[] => {
			if (cachedServerHosts?.info === uploadInfo) {
				return cachedServerHosts.hosts
			}

			const hosts = new Set<string>()
			let offeredList: unknown[]
			let scanCount = 0
			try {
				// a hosts array whose slice answers a non-array is an
				// empty offer, not a raw TypeError out of the loop; the
				// length is read here too, once, so a throwing or
				// non-numeric length trap is the same empty offer
				const sliced: unknown = uploadInfo.hosts.slice(0, 4096)
				offeredList = Array.isArray(sliced) ? sliced : []
				const length: unknown = offeredList.length
				scanCount =
					typeof length === 'number' && Number.isFinite(length) ? Math.min(Math.max(Math.floor(length), 0), 4096) : 0
			} catch {
				offeredList = []
				scanCount = 0
			}

			// index-bounded, not iterator-trusting: a slice answer with
			// an overridden iterator must not scan past the cap
			for (let hostIndex = 0; hostIndex < scanCount; hostIndex++) {
				let hostname: unknown
				try {
					hostname = (offeredList[hostIndex] as { hostname?: unknown } | undefined)?.hostname
				} catch {}

				const normalized = normalizeUploadHostname(hostname)
				if (normalized && !isPrivateUploadHostname(normalized)) {
					hosts.add(normalized)
				}
			}

			cachedServerHosts = { info: uploadInfo, hosts: [...hosts] }
			return cachedServerHosts.hosts
		}

		const remainingHosts = () => {
			// tried hosts come off before the cap, so a refresh that newly
			// offers a host past the cap position can still reach it. The
			// reserved server slots are computed from every usable server
			// host, including one a custom host also names: deduplicating
			// it out first let a long custom list crowd out the only
			// server host there was
			const serverHosts = usableServerHosts().filter(hostname => !triedHosts.has(hostname))
			const reservedServerHosts = serverHosts.slice(0, 8)
			const untriedCustomHosts = [...customHostnames].filter(hostname => !triedHosts.has(hostname))
			// the custom slice leaves room for the reserved server hosts,
			// then the fill below backfills untried custom hosts behind
			// the slice when a reserved host was already inside it, so an
			// overlap at the head or straddling the slice cannot shrink
			// the queue below the cap
			const queue = untriedCustomHosts.slice(0, MAX_UPLOAD_HOSTS - reservedServerHosts.length)
			for (const hostname of [...reservedServerHosts, ...serverHosts, ...untriedCustomHosts]) {
				if (queue.length >= MAX_UPLOAD_HOSTS) {
					break
				}

				if (!queue.includes(hostname)) {
					queue.push(hostname)
				}
			}

			return queue
		}

		let queue = remainingHosts()
		if (!usableServerHosts().length && !forcedInitialRefresh) {
			// the cached connection may simply have no usable server hosts; ask
			// once more even when a custom host is queued, since a custom host is
			// an addition rather than a replacement for the server hosts
			try {
				uploadInfo = assertMediaConnInfo(await refreshMediaConn(true))
				queue = remainingHosts()
			} catch {
				// reported as no hosts below
			}
		}

		if (!queue.length) {
			throw new Boom('Media upload failed on all hosts', {
				statusCode: 500,
				data: { cause: 'No upload hosts available' }
			})
		}

		let lastError: unknown
		let lastSnapshot: UploadErrorSnapshot | undefined
		let lastHostname: string | undefined
		let attempt = 0
		let refreshedAfterAuthError = false
		let refreshedAfterInvalidResponse = false
		// a fallback queued behind untried hosts survives a later refresh
		// rebuild; only a refreshed server host supersedes it
		let pendingFallback: string | undefined

		// The queue is rebuilt from the refreshed host list before any fallback is
		// chosen, so a host the server no longer offers is not tried ahead of a new
		// one, and a refresh that empties the list still leaves a way forward.
		const isOffered = (hostname: string) => customHostnames.has(hostname) || usableServerHosts().includes(hostname)
		const withPendingFallback = (hosts: string[]): string[] => {
			if (!pendingFallback || hosts.includes(pendingFallback)) {
				return hosts
			}

			if (!usableServerHosts().length || isOffered(pendingFallback)) {
				return [...hosts, pendingFallback]
			}

			// a refresh that offers other server hosts supersedes the pending
			// fallback, so it no longer blocks a newer fallback from queueing
			pendingFallback = undefined
			return hosts
		}

		const refreshHosts = async (
			attemptedHostname: string,
			answeringAuthority: string | undefined,
			reason: 'auth' | 'invalid'
		) => {
			// the refresh decision belongs to the host that answered: a
			// redirect target's invalid answer or 401 is not the offered
			// host's, and retrying the offered host would only redirect
			// to the same target again
			const hostname = answeringAuthority ?? attemptedHostname
			const wasOffered = isOffered(hostname)
			const fallbackEligible = () =>
				isOffered(hostname) || (!usableServerHosts().length && (hostname === attemptedHostname || wasOffered))
			let refreshed = false
			try {
				uploadInfo = assertMediaConnInfo(await refreshMediaConn(true))
				refreshed = true
			} catch (error) {
				logger.warn(
					{
						hostname: reportedUploadHostname(hostname),
						errorName: uploadErrorName(error),
						errorCode: uploadErrorCode(error)
					},
					'failed to refresh media connection during upload, keeping the current hosts'
				)
			}

			if (reason === 'invalid') {
				queue = withPendingFallback(remainingHosts())
				if (queue.length && fallbackEligible() && !queue.includes(hostname)) {
					// untried custom hosts go first, but the invalid-response
					// fallback stays behind them when no usable server host is
					// left, as it does on the auth path
					queue = [...queue, hostname]
				}

				// retrying this host is the fallback only while the refresh still
				// offers it, or offers no usable server host at all (a custom
				// host in the list does not count); a de-listed host is not
				// retried with the fresh auth just because the rest were tried
				if (!queue.length && fallbackEligible()) {
					queue = [hostname]
				}

				if (!pendingFallback && fallbackEligible() && queue.length > 1 && queue[queue.length - 1] === hostname) {
					pendingFallback = hostname
				}

				return
			}

			if (!refreshed) {
				// the auth that was just rejected is still the only one there is,
				// so the same host is not retried with it; other hosts still can be
				queue = withPendingFallback(remainingHosts())
				return
			}

			// the same host goes first again only while the refreshed connection
			// still offers it (custom hosts always count as offered); a host the
			// refresh no longer offers is not retried with the fresh auth just
			// because every offered host was already tried, but a refresh that
			// offers nothing at all still leaves the current host as a fallback
			queue = remainingHosts().filter(host => host !== hostname)
			if (!usableServerHosts().length && fallbackEligible()) {
				// untried hosts the refresh still offers go first; this host
				// stays as the fallback behind them, not instead of them
				queue = [...queue, hostname]
			} else if (isOffered(hostname) && hostname !== attemptedHostname) {
				// a redirect recipient that answered 401 goes behind the
				// hosts never tried, as on the invalid path: retrying it
				// first could answer terminally and discard them untried
				queue = [...queue, hostname]
			} else if (isOffered(hostname)) {
				queue = [hostname, ...queue]
			}

			queue = withPendingFallback(queue)
			if (
				!pendingFallback &&
				(!usableServerHosts().length || hostname !== attemptedHostname) &&
				fallbackEligible() &&
				queue.length > 1 &&
				queue[queue.length - 1] === hostname
			) {
				pendingFallback = hostname
			}
		}

		// an answering authority has been tried, wherever it sits in
		// the queue: a redirect to a queued host must not try it again
		// directly, and only a refresh fallback may requeue it
		const consumeAnsweringAuthority = (authority: string | undefined) => {
			if (authority) {
				triedHosts.add(authority)
				queue = queue.filter(host => host !== authority)
				if (pendingFallback === authority) {
					pendingFallback = undefined
				}
			}
		}

		while (queue.length) {
			const hostname = queue.shift()!
			if (pendingFallback === hostname) {
				pendingFallback = undefined
			}

			if (attempt > 0) {
				await delay(backoffMs(attempt))
			}

			attempt++
			triedHosts.add(hostname)
			logger.debug({ hostname: reportedUploadHostname(hostname) }, 'uploading media')

			const auth = encodeURIComponent(uploadInfo.auth)
			const serverThumb = newsletter && NEWSLETTER_SERVER_THUMB_MEDIA_TYPES.has(mediaType) ? '&server_thumb_gen=1' : ''
			const url = `https://${hostname}${mediaPath}/${fileEncSha256B64}?auth=${auth}&token=${fileEncSha256B64}${serverThumb}${mediaId}`

			let result: MediaUploadResult | undefined
			let answeringAuthority: string | undefined
			try {
				const outcome = await uploadMedia(
					{
						url,
						filePath,
						headers,
						timeoutMs,
						agent,
						fileSize
					},
					logger,
					agentKind
				)
				result = outcome.result
				answeringAuthority = outcome.answeringAuthority
			} catch (error) {
				lastError = error
				lastSnapshot = snapshotUploadError(error)
				lastHostname = hostname
				// decided from the snapshot, not a second read a mutating
				// getter could answer differently
				if (hasNonRetryableUploadMark(error)) {
					throw safeTerminalUploadError(error, hostname, lastSnapshot)
				}

				const status = lastSnapshot.status
				consumeAnsweringAuthority(lastSnapshot.answeringAuthority)
				// an expired auth token is the one failure a fresh media connection can fix,
				// so refresh once and try again with the new auth before moving on
				if (status === 401 && !refreshedAfterAuthError) {
					refreshedAfterAuthError = true
					logger.warn(
						{ hostname: lastSnapshot.hostname, status },
						'media upload was rejected as unauthorized, refreshing and retrying'
					)
					await refreshHosts(hostname, lastSnapshot.answeringAuthority, 'auth')
					continue
				}

				if (isInvalidUploadResponse(error) && !refreshedAfterInvalidResponse) {
					refreshedAfterInvalidResponse = true
					logger.warn(
						{ hostname: lastSnapshot.hostname, status },
						'media upload returned an invalid response, refreshing and retrying'
					)
					await refreshHosts(hostname, lastSnapshot.answeringAuthority, 'invalid')
					continue
				}

				// WA Web only retries network errors, 401 and 5xx; 413/415 will fail the same
				// way on every server host, and 507 is a throttle that retrying only makes
				// worse. A custom host is an addition, not a replacement, so its 4xx/507
				// still leaves the server hosts behind it worth trying, and a second 401
				// after the one refresh does not discard hosts that were never tried. A
				// terminal answer from a redirect target the connection never offered
				// stops nothing either: the offered hosts behind it were never asked.
				const redirected = hasRedirectedUploadFailureMark(error)
				const answeringHostname = lastSnapshot.hostname
				// decided by the answering authority's provenance, never
				// the reported hostname beside it: the report drops the
				// port and suppresses credential-shaped names, and
				// neither may turn an offered or custom answer into a
				// stranger's, or a stranger's into theirs
				const answeringAuthority = lastSnapshot.answeringAuthority
				const stopEarly =
					status !== undefined &&
					(status === 507 || (status < 500 && status !== 401 && status !== 408)) &&
					(!redirected || (answeringAuthority !== undefined && isOffered(answeringAuthority)))
				if (stopEarly && queue.length && !customHostnames.has(answeringAuthority ?? hostname)) {
					// hosts remain untried, so this failure's own shape is the honest
					// one; with none left, every host has failed and the final
					// wrapper below applies, as it does for a 5xx on the last host
					throw safeTerminalUploadError(error, hostname, lastSnapshot)
				}

				if (!queue.length && (stopEarly || status === 401)) {
					break
				}

				const failedHostname =
					lastSnapshot.answeringAuthority !== undefined ? answeringHostname : reportedUploadHostname(hostname)
				logger.warn(
					{
						hostname: failedHostname,
						status,
						errorName: lastSnapshot.name,
						errorCode: lastSnapshot.code
					},
					`Error in uploading to ${failedHostname ?? 'host'}${queue.length ? ', retrying...' : ''}`
				)
				continue
			}

			// WAWebMmsClientMmsUpload: /pps/biz-cover-photo returns { fbid, meta_hmac, ts } without url or direct_path.
			// Only that receipt completes a cover upload; a url/direct_path answer without it
			// cannot update the cover, so another host gets to answer instead of the caller failing.
			const isCoverPhotoReceipt =
				mediaType === 'biz-cover-photo' &&
				!!result?.fbid &&
				/^[1-9]\d{0,19}$/.test(result.fbid) &&
				BigInt(result.fbid) <= 18_446_744_073_709_551_615n &&
				!!result?.meta_hmac &&
				result?.ts !== undefined
			// getUrlFromDirectPath only accepts a path starting with a single slash,
			// so anything else would be sent as a success recipients cannot download
			const isMediaResult =
				mediaType !== 'biz-cover-photo' && !!result?.url && isUsableUploadDirectPath(result?.direct_path)

			if (result && isCoverPhotoReceipt) {
				// only the receipt completes a cover upload, so locator or
				// thumbnail fields riding along with it are not forwarded
				return { meta_hmac: result.meta_hmac, fbid: result.fbid, ts: result.ts }
			}

			if (result && isMediaResult) {
				return {
					...(result.url ? { mediaUrl: result.url } : {}),
					...(result.direct_path ? { directPath: result.direct_path } : {}),
					...(result.meta_hmac ? { meta_hmac: result.meta_hmac } : {}),
					...(result.fbid ? { fbid: result.fbid } : {}),
					...(result.ts !== undefined ? { ts: result.ts } : {}),
					...(result.handle ? { handle: result.handle } : {}),
					...(result.metadata_url ? { metadataUrl: result.metadata_url } : {}),
					...(result.dash_manifest_url ? { dashManifestUrl: result.dash_manifest_url } : {}),
					...(result.thumbnail_info?.thumbnail_direct_path
						? {
								thumbnailDirectPath: result.thumbnail_info.thumbnail_direct_path,
								thumbnailSha256: result.thumbnail_info.thumbnail_sha256
							}
						: {})
				}
			}

			// a 200 without both url and direct_path cannot be sent; the auth may be stale,
			// so refresh once and let the remaining hosts answer with the new one
			consumeAnsweringAuthority(answeringAuthority)
			lastError = markAnsweringUploadAuthority(
				new Boom('Media upload returned an invalid response', {
					statusCode: 502,
					data: {
						status: 502,
						...(reportedUploadHostname(answeringAuthority ?? hostname)
							? { hostname: reportedUploadHostname(answeringAuthority ?? hostname) }
							: {})
					}
				}),
				answeringAuthority
			)

			if (answeringAuthority && answeringAuthority !== hostname) {
				markRedirectedUploadFailure(lastError, hostname, answeringAuthority)
			}

			lastSnapshot = snapshotUploadError(lastError)
			lastHostname = hostname
			logger.warn(
				{ hostname: lastSnapshot.hostname },
				`Invalid media upload response from ${lastSnapshot.hostname ?? 'host'}`
			)
			if (!refreshedAfterInvalidResponse) {
				refreshedAfterInvalidResponse = true
				await refreshHosts(hostname, answeringAuthority, 'invalid')
			}
		}

		const status = lastSnapshot?.status
		const code = lastSnapshot?.code
		const hostname =
			lastSnapshot?.answeringAuthority !== undefined || hasRedirectedUploadFailureMark(lastError)
				? lastSnapshot?.hostname
				: reportedUploadHostname(lastHostname)
		const reason = lastSnapshot?.reason
		const cause = lastSnapshot?.message
		const finalError = new Boom('Media upload failed on all hosts', {
			statusCode: status !== undefined && status >= 400 ? status : status !== undefined ? 502 : 500,
			data: {
				...(status !== undefined ? { status } : {}),
				...(hostname ? { hostname } : {}),
				...(reason ? { reason } : {}),
				...(code !== undefined ? { code } : {}),
				...(cause ? { cause } : {})
			}
		})
		if (code !== undefined) {
			;(finalError as Boom & { code?: string | number }).code = code
		}

		throw reason ? markSanitizedUploadReason(finalError) : finalError
	}
}

const getMediaRetryKey = (mediaKey: Uint8Array | string) => {
	// a message stored as JSON carries the media key as base64, which getMediaKeys also accepts
	if (typeof mediaKey === 'string') {
		mediaKey = Buffer.from(mediaKey.replace('data:;base64,', ''), 'base64')
	}

	return hkdf(mediaKey, 32, { info: 'WhatsApp Media Retry Notification' })
}

/**
 * Builds the stanza that asks the phone to upload a file again.
 *
 * @param key - the message
 * @param mediaKey - the media key
 * @param meId - your own JID
 * @returns the stanza
 */
export const encryptMediaRetryRequest = (key: WAMessageKey, mediaKey: Uint8Array | string, meId: string) => {
	const recp: proto.IServerErrorReceipt = { stanzaId: key.id }
	const recpBuffer = proto.ServerErrorReceipt.encode(recp).finish()

	const iv = Crypto.randomBytes(12)
	const retryKey = getMediaRetryKey(mediaKey)
	const ciphertext = aesEncryptGCM(recpBuffer, retryKey, iv, Buffer.from(key.id!))

	const req: BinaryNode = {
		tag: 'receipt',
		attrs: {
			id: key.id!,
			to: jidNormalizedUser(meId),
			type: 'server-error'
		},
		content: [
			// this encrypt node is actually pretty useless
			// the media is returned even without this node
			// keeping it here to maintain parity with WA Web
			{
				tag: 'encrypt',
				attrs: {},
				content: [
					{ tag: 'enc_p', attrs: {}, content: ciphertext },
					{ tag: 'enc_iv', attrs: {}, content: iv }
				]
			},
			{
				tag: 'rmr',
				attrs: {
					jid: key.remoteJid!,
					from_me: (!!key.fromMe).toString(),
					// @ts-ignore
					participant: key.participant || undefined
				}
			}
		]
	}

	return req
}

/**
 * Reads the phone's answer to a request to upload a file again.
 *
 * @param node - the stanza
 * @returns the message, with the encrypted answer or an error
 */
export const decodeMediaRetryNode = (node: BinaryNode) => {
	const rmrNode = getBinaryNodeChild(node, 'rmr')!

	const event: BaileysEventMap['messages.media-update'][number] = {
		key: {
			id: node.attrs.id,
			remoteJid: rmrNode.attrs.jid,
			fromMe: rmrNode.attrs.from_me === 'true',
			participant: rmrNode.attrs.participant
		}
	}

	const errorNode = getBinaryNodeChild(node, 'error')
	if (errorNode) {
		const errorCode = +errorNode.attrs.code!
		event.error = new Boom(`Failed to re-upload media (${errorCode})`, {
			data: errorNode.attrs,
			statusCode: getStatusCodeForMediaRetry(errorCode)
		})
	} else {
		const encryptedInfoNode = getBinaryNodeChild(node, 'encrypt')
		const ciphertext = getBinaryNodeChildBuffer(encryptedInfoNode, 'enc_p')
		const iv = getBinaryNodeChildBuffer(encryptedInfoNode, 'enc_iv')
		if (ciphertext && iv) {
			event.media = { ciphertext, iv }
		} else {
			event.error = new Boom('Failed to re-upload media (missing ciphertext)', { statusCode: 404 })
		}
	}

	return event
}

/**
 * Decrypts the phone's answer to a request to upload a file again.
 *
 * @param media - the encrypted answer
 * @param mediaKey - the media key
 * @param msgId - the message's ID
 * @returns the answer, with the file's new path
 */
export const decryptMediaRetryData = (
	{ ciphertext, iv }: { ciphertext: Uint8Array; iv: Uint8Array },
	mediaKey: Uint8Array | string,
	msgId: string
) => {
	const retryKey = getMediaRetryKey(mediaKey)
	const plaintext = aesDecryptGCM(ciphertext, retryKey, iv, Buffer.from(msgId))
	return proto.MediaRetryNotification.decode(plaintext)
}

/**
 * Turns the phone's result code into an HTTP status code.
 *
 * @param code - the result
 * @returns the status code
 */
export const getStatusCodeForMediaRetry = (code: number) =>
	MEDIA_RETRY_STATUS_MAP[code as proto.MediaRetryNotification.ResultType]

const MEDIA_RETRY_STATUS_MAP = {
	[proto.MediaRetryNotification.ResultType.SUCCESS]: 200,
	[proto.MediaRetryNotification.ResultType.DECRYPTION_ERROR]: 412,
	[proto.MediaRetryNotification.ResultType.NOT_FOUND]: 404,
	[proto.MediaRetryNotification.ResultType.GENERAL_ERROR]: 418
} as const
