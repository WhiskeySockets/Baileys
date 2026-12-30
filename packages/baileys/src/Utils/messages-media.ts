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
import { generateMessageIDV2 } from './generics'
import { headersForRedirect, toHeaderRecord } from './headers'
import {
	assertUsableAgent,
	httpFetch,
	isFetchDispatcher,
	REDIRECT_STATUSES,
	requestWithAgent,
	requestWithDispatcher
} from './http-request'
import type { ILogger } from './logger'
import { getImageProcessingLibrary, turnUpright } from './media-image'
import {
	createFirstFrameSidecar,
	createScansSidecar,
	createStreamableCheck,
	createStreamingSidecar
} from './media-sidecar'
import { chunkToBuffer, freeBytes } from './media-stream'
import { getEncryptedLength, setUploadFromMemory } from './upload-memory'

const getTmpFilesDirectory = () => tmpdir()

/**
 * Gives the text WhatsApp uses to make a file's keys.
 *
 * @param type - the kind of media
 * @returns the text, for example `'WhatsApp Image Keys'`
 */
export const hkdfInfoKey = (type: MediaType) => {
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
 * @param logger - gets debug messages
 * @returns the path, hash and size. Delete the file when you are done
 */
export const getRawMediaUploadData = async (media: WAMediaUpload, mediaType: MediaType, logger?: ILogger) => {
	const { stream } = await getStream(media)
	logger?.debug('got stream for raw upload')

	const hasher = Crypto.createHash('sha256')
	const filePath = join(tmpdir(), mediaType + generateMessageIDV2())
	const fileWriteStream = createWriteStream(filePath)

	let fileLength = 0
	try {
		for await (const data of stream) {
			fileLength += data.length
			hasher.update(data)
			if (!fileWriteStream.write(data)) {
				await once(fileWriteStream, 'drain')
			}
		}

		fileWriteStream.end()
		await once(fileWriteStream, 'finish')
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
		try {
			await fs.unlink(filePath)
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

/** the formats ffmpeg may read. Others, like playlists, can make it open more files than the one it is given */
const FFMPEG_VIDEO_FORMATS =
	'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,asf,flv,mpeg,mpegts,mpegvideo,m4v,h264,hevc,ogg,gif,dv,mxf,rm,wtv'

/** the first frame takes well under a second, so ffmpeg is stuck if it needs this long */
const FFMPEG_THUMB_TIMEOUT_MS = 60_000

/** Extracts video thumb using FFMPEG */
const extractVideoThumb = async (
	path: string,
	destPath: string,
	time: string,
	size: { width: number; height: number }
) =>
	new Promise<void>((resolve, reject) => {
		// Baileys always gives a local path, but apps may call `generateThumbnail` with a link
		const isLink = /^https?:\/\//i.test(path)
		const args = [
			'-nostdin',
			'-protocol_whitelist',
			isLink ? 'http,https,tcp,tls' : 'file',
			'-format_whitelist',
			FFMPEG_VIDEO_FORMATS,
			'-ss',
			time,
			'-i',
			isLink || path.startsWith('file:') ? path : `file:${path}`,
			'-y',
			'-vf',
			`scale=${size.width}:-1`,
			'-vframes',
			'1',
			'-f',
			'image2',
			destPath
		]
		execFile('ffmpeg', args, { timeout: FFMPEG_THUMB_TIMEOUT_MS, killSignal: 'SIGKILL' }, err => {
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
 * @returns the JPEG, and the size of the original as it is seen, so after turning it as its EXIF orientation says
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
		const { width: storedWidth, height: storedHeight, orientation = 1 } = await img.metadata()

		const buffer = await turnUpright(img).resize(width).jpeg({ quality: 50 }).toBuffer()
		// from 5 on, the image is stored lying on its side
		const [originalWidth, originalHeight] = orientation >= 5 ? [storedHeight, storedWidth] : [storedWidth, storedHeight]
		return {
			buffer,
			original: { width: originalWidth, height: originalHeight }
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
		img = turnUpright(lib.sharp.default(buffer))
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
 * @param filePath - the file, or its content
 * @returns the MIME type, or `undefined` if WhatsApp doesn't take it as audio
 */
export const getAudioMimetype = async (filePath: string | Buffer) => {
	if (typeof filePath !== 'string') {
		return readAudioMimetype(bufferSource(filePath))
	}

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
		if (blockSize === 0) {
			// shorter than the waveform: spread the samples we have across the bars
			for (let i = 0; i < samples; i++) {
				filteredData.push(Math.abs(rawData[Math.floor((i * rawData.length) / samples)]!))
			}
		} else {
			for (let i = 0; i < samples; i++) {
				const blockStart = blockSize * i // the location of the first sample in the block
				let sum = 0
				for (let j = 0; j < blockSize; j++) {
					sum = sum + Math.abs(rawData[blockStart + j]!) // find the sum of all the samples in the block
				}

				filteredData.push(sum / blockSize) // divide the sum by the block size to get the average
			}
		}

		// This guarantees that the largest data point will be set to 1, and the rest of the data will scale proportionally.
		const multiplier = Math.pow(Math.max(...filteredData), -1)
		const normalizedData = filteredData.map(n => n * multiplier)

		// Generate waveform like WhatsApp
		const waveform = new Uint8Array(normalizedData.map(n => Math.floor(100 * n)))

		return waveform
	} catch (e) {
		logger?.debug('Failed to generate waveform: ' + e)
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

	if ('stream' in item) {
		return { stream: item.stream, type: 'readable' } as const
	}

	const urlStr = item.url.toString()

	if (urlStr.startsWith('data:')) {
		const buffer = Buffer.from(urlStr.split(',')[1]!, 'base64')
		return { stream: toReadable(buffer), type: 'buffer' } as const
	}

	if (urlStr.startsWith('http://') || urlStr.startsWith('https://')) {
		return { stream: await getHttpStream(item.url, opts), type: 'remote' } as const
	}

	return { stream: createReadStream(item.url), type: 'file' } as const
}

/**
 * Makes the small image that shows before an image or video is downloaded. Videos need `ffmpeg`, images `sharp` or
 * `jimp`.
 *
 * @param file - the path of the image or video
 * @param mediaType - which of them it is
 * @param options - a logger
 * @returns the JPEG as base64, and the size of the original image as it is seen, so after turning it as its EXIF
 * orientation says. For a video that failed, without a thumbnail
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
		try {
			await extractVideoThumb(file, imgFilename, '00:00:00', { width: 32, height: 32 })
			const buff = await fs.readFile(imgFilename)
			thumbnail = buff.toString('base64')

			await fs.unlink(imgFilename)
		} catch (err) {
			options.logger?.debug('could not generate video thumb: ' + err)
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
 * @param filePath - the video, or its content
 * @returns the seconds, width and height, or `undefined`
 */
export async function getVideoMetadata(filePath: string | Buffer) {
	const file = typeof filePath === 'string' ? await fs.open(filePath, 'r') : undefined
	try {
		const source = file ? await fileSource(file) : bufferSource(filePath as Buffer)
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
		await file?.close()
	}
}

const MAX_MEDIA_REDIRECTS = 5
const MAX_DEFAULT_REDIRECTS = 20

const rangeIgnoredError = (url: string | URL) =>
	new Boom('The server ignored the requested byte range', { statusCode: 502, data: { url } })

const getHttpStreamWithNodeHttp = async (
	url: string | URL,
	options: RequestInit & {
		agent: Agent
		isAllowedRedirect?: (url: URL) => boolean
		requirePartial?: boolean
	}
): Promise<Readable> => {
	const { agent, isAllowedRedirect } = options
	let current = new URL(url.toString())
	const maxRedirects = isAllowedRedirect ? MAX_MEDIA_REDIRECTS : MAX_DEFAULT_REDIRECTS

	for (let redirects = 0; ; redirects++) {
		if (current.protocol !== 'https:' && current.protocol !== 'http:') {
			throw new Boom(`Unsupported protocol in ${current.protocol}`, { statusCode: 400, data: { url } })
		}

		const requestHeaders = toHeaderRecord(headersForRedirect(options.headers as HeadersInit, url, current))

		const res = await requestWithAgent(current, agent, {
			method: 'GET',
			headers: requestHeaders,
			signal: options.signal ?? undefined
		})

		const status = res.statusCode ?? 0
		const locationHeader = res.headers.location
		const location = Array.isArray(locationHeader) ? locationHeader[0] : locationHeader
		// only fetch's redirect statuses; a 304 with a Location is not a redirect
		if (REDIRECT_STATUSES.has(status) && location) {
			res.resume()
			const next = new URL(location, current)
			if (redirects >= maxRedirects || (isAllowedRedirect && !isAllowedRedirect(next))) {
				throw new Boom(isAllowedRedirect ? 'Media redirect is not allowed' : `Too many redirects fetching ${url}`, {
					statusCode: 400,
					data: { url: next.host }
				})
			}

			current = next
			continue
		}

		if (status < 200 || status >= 300) {
			res.resume()
			// Boom only accepts error status codes (400+); report other non-2xx statuses (e.g. 304) as 502
			throw new Boom(`Failed to fetch stream from ${url}`, {
				statusCode: status >= 400 ? status : 502,
				data: { url, status }
			})
		}

		if (options.requirePartial && status !== 206) {
			res.destroy()
			throw rangeIgnoredError(url)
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
	const { isAllowedRedirect, agent } = options
	if (agent && !isFetchDispatcher(agent)) {
		return getHttpStreamWithNodeHttp(url, { ...options, agent })
	}

	const dispatcher = options.dispatcher ?? (isFetchDispatcher(agent) ? agent : undefined)
	let current = new URL(url.toString())
	let response: Response
	for (let redirects = 0; ; redirects++) {
		const headers = headersForRedirect(options.headers as HeadersInit, url, current)

		response = await httpFetch(current, {
			dispatcher,
			method: 'GET',
			headers,
			signal: options.signal,
			redirect: isAllowedRedirect ? 'manual' : 'follow'
		})
		const location = response.headers.get('location')
		// only fetch's redirect statuses; a 304 with a Location is not a redirect
		if (!isAllowedRedirect || !REDIRECT_STATUSES.has(response.status) || !location) {
			break
		}

		await response.body?.cancel()
		const next = new URL(location, current)
		if (redirects >= MAX_MEDIA_REDIRECTS || !isAllowedRedirect(next)) {
			throw new Boom('Media redirect is not allowed', { statusCode: 400, data: { url: next.host } })
		}

		current = next
	}

	if (!response.ok) {
		throw new Boom(`Failed to fetch stream from ${url}`, { statusCode: response.status, data: { url } })
	}

	if (options.requirePartial && response.status !== 206) {
		await response.body?.cancel()
		throw rangeIgnoredError(url)
	}

	// @ts-ignore Node18+ Readable.fromWeb exists
	return response.body instanceof Readable ? response.body : Readable.fromWeb(response.body as any)
}

type EncryptedStreamOptions = {
	saveOriginalFileIfRequired?: boolean
	logger?: ILogger
	opts?: RequestInit
	/** encrypt with this key instead of a new random one, e.g. for a thumbnail that shares its message's key */
	mediaKey?: Buffer<ArrayBuffer>
	/** nobody else can change the Buffer in `media`, so no copy of it is needed */
	isPrivateCopy?: boolean
	/** give the encrypted file as `encrypted` instead of writing it to a file; for a Buffer only */
	inMemory?: boolean
	/** the SHA-256 of the file, if it is known already */
	fileSha256?: Buffer<ArrayBuffer>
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
	{
		logger,
		saveOriginalFileIfRequired,
		opts,
		mediaKey: givenMediaKey,
		isPrivateCopy,
		inMemory,
		fileSha256: knownSha256
	}: EncryptedStreamOptions = {}
) => {
	const { stream, type } = await getStream(media, opts)

	logger?.debug('fetched media stream')

	const mediaKey = givenMediaKey ?? Crypto.randomBytes(32)
	const { cipherKey, iv, macKey } = await getMediaKeys(mediaKey, mediaType)

	const encrypted =
		inMemory && Buffer.isBuffer(media) ? Buffer.allocUnsafeSlow(getEncryptedLength(media.length)) : undefined
	let encryptedLength = 0
	const encFilePath = encrypted ? '' : join(getTmpFilesDirectory(), mediaType + generateMessageIDV2() + '-enc')
	const encFileWriteStream = encrypted ? undefined : createWriteStream(encFilePath)

	let originalFileStream: WriteStream | undefined
	let originalFilePath: string | undefined

	if (saveOriginalFileIfRequired) {
		originalFilePath = join(getTmpFilesDirectory(), mediaType + generateMessageIDV2() + '-original')
		// unencrypted, so only this user may read it
		originalFileStream = createWriteStream(originalFilePath, { mode: 0o600 })
	}

	const files = [encFileWriteStream, originalFileStream].filter(file => file !== undefined)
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
	const sha256Plain = knownSha256 ? undefined : Crypto.createHash('sha256')
	const sha256Enc = Crypto.createHash('sha256')
	const isPlayable = mediaType === 'video' || mediaType === 'audio'
	const streamingSidecarBuilder = isPlayable ? createStreamingSidecar(macKey!, iv) : undefined
	const streamableCheck = isPlayable ? createStreamableCheck() : undefined
	const firstFrameSidecarBuilder = mediaType === 'sticker' ? createFirstFrameSidecar(macKey!, iv) : undefined
	const scansSidecarBuilder = mediaType === 'image' ? createScansSidecar(macKey!, iv, logger) : undefined

	const onChunk = async (buff: Buffer) => {
		sha256Enc.update(buff)
		hmac.update(buff)
		firstFrameSidecarBuilder?.feedCipher(buff)
		streamingSidecarBuilder?.update(buff)
		if (encrypted) {
			encryptedLength += buff.copy(encrypted, encryptedLength)
			freeBytes(buff)
		} else {
			await writeTo(encFileWriteStream!, buff)
		}
	}

	// A Buffer comes as one chunk. In slices, a large one doesn't block everything else for as long as its
	// encryption takes. Other code runs in between and may use the Buffer again, so the slices are of a copy.
	// That takes no more memory than encrypting it at once, which needs a second Buffer of its size for the result.
	const ENCRYPT_SLICE_SIZE = 1024 * 1024
	const ENCRYPT_YIELD_MS = 4

	const encryptSlice = async (slice: Buffer) => {
		if (originalFileStream) {
			await writeTo(originalFileStream, slice)
		}

		sha256Plain?.update(slice)
		streamableCheck?.update(slice)
		firstFrameSidecarBuilder?.feedPlaintext(slice)
		scansSidecarBuilder?.feedPlaintext(slice)
		await onChunk(aes.update(slice))
	}

	const encryptChunks = async () => {
		let sliceStart = performance.now()
		for await (const chunk of stream) {
			// a caller-supplied Readable can yield strings or other byte views;
			// counting, hashing, encryption and the parsers all work on bytes
			const data = chunkToBuffer(chunk)
			fileLength += data.length

			if (type === 'remote' && (opts as any)?.maxContentLength && fileLength > (opts as any).maxContentLength) {
				throw new Boom(`content length exceeded when encrypting "${type}"`, {
					data: { media, type }
				})
			}

			if (data.length <= ENCRYPT_SLICE_SIZE) {
				await encryptSlice(data)
			} else {
				const content = isPrivateCopy ? data : Buffer.from(data)
				for (let off = 0; off < data.length; off += ENCRYPT_SLICE_SIZE) {
					const end = Math.min(off + ENCRYPT_SLICE_SIZE, data.length)
					await encryptSlice(content.subarray(off, end))
					if (end < data.length && performance.now() - sliceStart >= ENCRYPT_YIELD_MS) {
						await new Promise<void>(resolve => setImmediate(resolve))
						sliceStart = performance.now()
					}
				}
			}
		}
	}

	try {
		await Promise.race([encryptChunks(), fileFailed])
		await onChunk(aes.final())

		const mac = hmac.digest().slice(0, 10)
		const firstFrameDetails = firstFrameSidecarBuilder?.finalize(fileLength)
		sha256Enc.update(mac)
		streamingSidecarBuilder?.update(mac)
		const streamingSidecar = streamableCheck?.isStreamable() ? streamingSidecarBuilder?.finalize() : undefined

		const fileSha256 = knownSha256 ?? sha256Plain!.digest()
		const fileEncSha256 = sha256Enc.digest()

		encFileWriteStream?.write(mac)
		if (encrypted && encryptedLength + mac.copy(encrypted, encryptedLength) !== encrypted.length) {
			throw new Boom('the encrypted file has an unexpected size', { data: { encryptedLength } })
		}

		files.forEach(file => file.end())
		stream.destroy()

		// Wait for write streams to fully flush to disk
		// This helps reduce memory pressure by allowing OS to release buffers
		await Promise.all(files.map(file => finished(file)))

		const scansDetails = await scansSidecarBuilder?.finalize(fileLength, encrypted ?? encFilePath)

		logger?.debug('encrypted data successfully')

		return {
			mediaKey,
			originalFilePath,
			encFilePath,
			encrypted,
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
		sha256Plain?.destroy()
		sha256Enc.destroy()
		stream.destroy()

		// a file that is still being opened would appear again after its removal
		await Promise.all(files.map(file => file.closed || once(file, 'close').catch(() => {})))
		// each on its own, so a failure doesn't leave the other file behind
		await Promise.all(
			[encFilePath, originalFilePath].map(
				path => path && fs.unlink(path).catch(err => logger?.error({ err }, 'failed deleting tmp files'))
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
	if (typeof directPath !== 'string' || !directPath.startsWith('/') || directPath.startsWith('//')) {
		throw invalidMediaUrl('Invalid media directPath')
	}

	const url = `https://${host}${directPath}`
	let parsed: URL
	let expectedHost: string
	try {
		parsed = new URL(url)
		expectedHost = new URL(`https://${host}`).host
	} catch {
		throw invalidMediaUrl('Invalid media URL')
	}

	if (parsed.protocol !== 'https:' || parsed.host !== expectedHost) {
		throw invalidMediaUrl('Invalid media URL')
	}

	return url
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
	const hostname = host.toLowerCase()
	return hostname !== PLACEHOLDER_MEDIA_HOST && hostname.endsWith(`.${MEDIA_HOST_DOMAIN}`)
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
 * @param content - the media, for example `imageMessage` of a message
 * @param type - the kind of media
 * @param opts - which part to download, and how
 * @returns the file as a stream
 * @throws `Boom` if there is no media key or link
 * @see https://baileys.wiki/messaging/downloading-media
 */
export const downloadContentFromMessage = async (
	{ mediaKey, directPath, url, fileSha256 }: DownloadableMessage,
	type: MediaType,
	opts: MediaDownloadOptions = {}
) => {
	// Host: explicit opt > WhatsApp media host parsed from `url` > DEF_MEDIA_HOST.
	// `url` and `directPath` come from the sender, so neither may pick an arbitrary host.
	// a host the caller passed explicitly (for example its own upload host) is trusted too
	const trustedUrl = parseTrustedMediaUrl(url, opts.host)
	let downloadUrl: string | undefined
	if (directPath) {
		downloadUrl = getUrlFromDirectPath(directPath, opts.host ?? trustedUrl?.host)
	} else if (url) {
		if (!trustedUrl) {
			throw invalidMediaUrl('Media URL is not on a WhatsApp media host')
		}

		downloadUrl = trustedUrl.toString()
	}

	if (!downloadUrl) {
		throw invalidMediaUrl('No valid media URL or directPath present in message')
	}

	if (!mediaKey?.length && opts.allowUnencrypted) {
		return downloadUnencryptedContent(downloadUrl, fileSha256, opts)
	}

	const keys = await getMediaKeys(mediaKey, type)

	return downloadEncryptedContent(downloadUrl, keys, opts)
}

/** Redirects must stay on the same host or a WhatsApp media host, so they can't go where the URL check refused. */
const getMediaStream = (
	downloadUrl: string,
	headers: Headers,
	{ options, agent }: MediaDownloadOptions,
	requirePartial = false
) => {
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
	{ cipherKey, iv, macKey }: MediaDecryptionKeyInfo,
	opts: MediaDownloadOptions = {}
) => {
	const { startByte, endByte, options } = opts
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
		// the MAC follows the last block, and one byte more follows any other: this tells whether the file ends here
		headers.set('Range', `bytes=${startChunk}-${endChunk ? endChunk + MEDIA_MAC_LENGTH : ''}`)
	}

	// download the message
	const fetched = await getMediaStream(downloadUrl, headers, opts)

	let remainingBytes = Buffer.from([])
	// held back until the end of a download with an `endByte`, as it may contain the padding of the file
	let lastBlock = Buffer.alloc(0)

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
				let decrypted = aes.update(data)
				if (endByte) {
					decrypted = Buffer.concat([lastBlock, decrypted])
					lastBlock = decrypted.subarray(-AES_CHUNK_SIZE)
					decrypted = decrypted.subarray(0, -AES_CHUNK_SIZE)
				}

				pushBytes(decrypted, b => this.push(b))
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

				if (lastBlock.length && remainingBytes.length === MEDIA_MAC_LENGTH) {
					const padding = lastBlock[AES_CHUNK_SIZE - 1]!
					const isValid = padding >= 1 && padding <= AES_CHUNK_SIZE
					if (!isValid || lastBlock.subarray(-padding).some(byte => byte !== padding)) {
						throw new Boom('Media file is truncated or malformed', { statusCode: 400 })
					}

					lastBlock = lastBlock.subarray(0, -padding)
				}

				pushBytes(lastBlock, b => this.push(b))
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
	thumbnail_info?: {
		thumbnail_direct_path?: string
		thumbnail_sha256?: string
	}
	meta_hmac?: string
	ts?: number
	fbid?: number
}

/** What {@link uploadWithNodeHttp} uploads, and where. */
export type UploadParams = {
	/** Where to upload to. */
	url: string
	/** The file. */
	filePath: string
	/** The file, if it is in memory. `filePath` is not used then. */
	memory?: Buffer
	/** The headers of the request. */
	headers: Record<string, string>
	/** How long nothing may happen before the upload fails, in milliseconds. 60 seconds by default. */
	timeoutMs?: number
	/** The proxy to use. */
	agent?: Agent
}

type NodeHttpUploadParams = UploadParams & {
	spillMemory?: () => Promise<string>
	onMemoryFreed?: () => void
}

// A node socket timeout fires after this long without network activity, so it ends an upload
// to a host that went silent but not a large upload that is still moving. Without it a stalled
// host kept sendMessage pending forever and the next host was never tried.
const DEFAULT_UPLOAD_IDLE_TIMEOUT_MS = 60_000

// If an in-memory upload has not completed after this long, spill its ciphertext to disk and
// detach the buffer so stalled uploads retain no more memory than disk-backed uploads.
const MEMORY_UPLOAD_SPILL_MS = 500

/** Where a redirect leads. Throws if the address is broken or goes from https to http, which browsers refuse too. */
const getUploadRedirect = (location: string, from: string) => {
	const to = new URL(location, from)
	if (new URL(from).protocol === 'https:' && to.protocol !== 'https:') {
		throw new Error('Upload redirect is not allowed')
	}

	return to.toString()
}

/**
 * Uploads a file without loading it into memory. Works on Node.js and Bun.
 *
 * @param params - the file, and where to upload it
 * @param redirectCount - how many redirects were already followed
 * @returns WhatsApp's answer
 */
export const uploadWithNodeHttp = async (
	{
		url,
		filePath,
		memory,
		spillMemory,
		onMemoryFreed,
		headers,
		timeoutMs = DEFAULT_UPLOAD_IDLE_TIMEOUT_MS,
		agent
	}: NodeHttpUploadParams,
	redirectCount = 0
): Promise<MediaUploadResult | undefined> => {
	if (redirectCount > 5) {
		throw new Error('Too many redirects')
	}

	const parsedUrl = new URL(url)
	const httpModule = parsedUrl.protocol === 'https:' ? await import('https') : await import('http')

	// Get file size for Content-Length header (required for Node.js streaming)
	const fileSize = memory ? memory.length : (await fs.stat(filePath)).size

	return new Promise((resolve, reject) => {
		let hasReadAll = () => true
		let spilledPath: string | undefined
		let spillTimer: ReturnType<typeof setTimeout> | undefined
		let finishedRequest = false
		const cancelSpillTimer = () => {
			if (spillTimer) {
				clearTimeout(spillTimer)
				spillTimer = undefined
			}
		}

		const req = httpModule.request(
			{
				hostname: parsedUrl.hostname,
				port: parsedUrl.port || (parsedUrl.protocol === 'https:' ? 443 : 80),
				path: parsedUrl.pathname + parsedUrl.search,
				method: 'POST',
				headers: {
					...headers,
					'Content-Length': fileSize
				},
				agent,
				timeout: timeoutMs
			},
			res => {
				finishedRequest = true
				cancelSpillTimer()
				// an answer that breaks off has no end
				res.on('error', reject)
				// a host can answer before it has the whole file, and then nobody needs the rest. After the last
				// byte the connection can be used again, but its answer can come before `req.writableFinished` is set
				const stopSending = () => {
					const hasSentAll = hasReadAll() && !req.writableLength
					if (!hasSentAll) {
						req.destroy()
					}
				}

				res.on('end', stopSending)

				// Handle redirects (3xx)
				if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
					res.resume() // Consume response to free resources
					let newUrl: string
					try {
						newUrl = getUploadRedirect(res.headers.location, url)
					} catch (error) {
						// nothing catches what this callback throws
						reject(error)
						stopSending()
						return
					}

					resolve(
						uploadWithNodeHttp(
							{
								url: newUrl,
								...(spilledPath ? { filePath: spilledPath } : { filePath, memory, spillMemory, onMemoryFreed }),
								headers: toHeaderRecord(headersForRedirect(headers, url, newUrl)),
								timeoutMs,
								agent
							},
							redirectCount + 1
						)
					)
					stopSending()
					return
				}

				let body = ''
				res.on('data', chunk => (body += chunk))
				res.on('end', () => {
					try {
						resolve(JSON.parse(body))
					} catch {
						resolve(undefined)
					}
				})
			}
		)

		req.on('error', err => {
			finishedRequest = true
			cancelSpillTimer()
			reject(err)
		})
		req.on('timeout', () => {
			finishedRequest = true
			cancelSpillTimer()
			req.destroy()
			reject(new Error('Upload timeout'))
		})
		req.on('close', () => {
			finishedRequest = true
			cancelSpillTimer()
		})

		if (memory) {
			const PART_SIZE = 64 * 1024
			let offset = 0
			let sentAll = false
			let freed = false
			let spillStream: ReturnType<typeof createReadStream> | undefined

			const releaseMemory = () => {
				if (!freed) {
					freed = true
					freeBytes(memory)
					onMemoryFreed?.()
				}
			}

			hasReadAll = () =>
				spillStream ? offset + spillStream.bytesRead >= fileSize && !spillStream.readableLength : sentAll

			req.on('close', () => {
				if (spillStream && !spillStream.readableEnded) {
					spillStream.destroy()
				}
			})

			const writeNext = () => {
				if (req.destroyed || sentAll) return
				if (spilledPath) {
					releaseMemory()
					spillStream = createReadStream(spilledPath, { start: offset })
					spillStream.pipe(req)
					spillStream.on('error', err => {
						req.destroy()
						reject(err)
					})
					return
				}

				while (!req.destroyed && offset < memory.length) {
					const end = Math.min(offset + PART_SIZE, memory.length)
					// Copy each chunk into its own Buffer so detaching `memory` on spill
					// never affects a chunk still queued in Node's TLS/socket write buffer.
					const chunk = Buffer.allocUnsafeSlow(end - offset)
					memory.copy(chunk, 0, offset, end)
					offset = end
					if (!req.write(chunk)) {
						req.once('drain', writeNext)
						return
					}
				}

				sentAll = true
				req.end()
			}

			if (spillMemory) {
				spillTimer = setTimeout(() => {
					spillTimer = undefined
					if (finishedRequest || req.destroyed) return
					void spillMemory()
						.then(path => {
							spilledPath = path
							if (finishedRequest || req.destroyed) return
							releaseMemory()
						})
						.catch(() => {})
				}, MEMORY_UPLOAD_SPILL_MS)
				spillTimer.unref?.()
			}

			writeNext()
			return
		}

		const stream = createReadStream(filePath)
		hasReadAll = () => stream.bytesRead >= fileSize && !stream.readableLength
		// pipe() leaves the source open when the request closes early (timeout, error), so a
		// stalled upload would keep its file descriptor and buffered data
		req.on('close', () => {
			if (!stream.readableEnded) {
				stream.destroy()
			}
		})
		stream.pipe(req)
		stream.on('error', err => {
			req.destroy()
			reject(err)
		})
	})
}

/** Upload through an undici dispatcher, for example a ProxyAgent, which node:https cannot use */
const uploadWithDispatcher = async (
	{ url, filePath, headers, timeoutMs = DEFAULT_UPLOAD_IDLE_TIMEOUT_MS, agent }: UploadParams,
	redirectCount = 0
): Promise<MediaUploadResult | undefined> => {
	if (redirectCount > 5) {
		throw new Error('Too many redirects')
	}

	const { size } = await fs.stat(filePath)
	const body = createReadStream(filePath)
	try {
		const response = await requestWithDispatcher(new URL(url), agent, {
			method: 'POST',
			headers: { ...headers, 'Content-Length': size.toString() },
			body,
			idleTimeoutMs: timeoutMs
		})
		const { location } = response.headers
		if (response.status >= 300 && response.status < 400 && typeof location === 'string') {
			// nobody reads this answer, so nothing else would catch it breaking off
			response.body.on('error', () => {})
			response.body.resume()
			body.destroy()
			const newUrl = getUploadRedirect(location, url)
			return await uploadWithDispatcher(
				{
					url: newUrl,
					filePath,
					headers: toHeaderRecord(headersForRedirect(headers, url, newUrl)),
					timeoutMs,
					agent
				},
				redirectCount + 1
			)
		}

		const text = (await toBuffer(response.body)).toString()
		try {
			return JSON.parse(text) as MediaUploadResult
		} catch {
			return undefined
		}
	} finally {
		body.destroy()
	}
}

const uploadWithFetch = async ({
	url,
	filePath,
	headers,
	timeoutMs
}: UploadParams): Promise<MediaUploadResult | undefined> => {
	const response = await fetch(url, {
		method: 'POST',
		body: Readable.toWeb(createReadStream(filePath)) as ReadableStream,
		headers,
		duplex: 'half',
		signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined
	})

	try {
		return (await response.json()) as MediaUploadResult
	} catch {
		return undefined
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
const uploadMedia = async (params: NodeHttpUploadParams, logger?: ILogger): Promise<MediaUploadResult | undefined> => {
	if (isFetchDispatcher(params.agent)) {
		logger?.debug('Using the undici dispatcher for upload')
		return uploadWithDispatcher(params)
	}

	if (hasNodeHttpClient() || params.agent) {
		logger?.debug({ hasHttpsAgent: !!params.agent }, 'Using Node.js https module for upload')
		return uploadWithNodeHttp(params)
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

const uploadHeaders = (headers: HeadersInit | undefined) => {
	// Default Node uploads can skip loading undici. Keep Headers' iteration order for supplied headers and Bun.
	if (headers === undefined && hasNodeHttpClient() && process.versions.bun === undefined) {
		return { 'content-type': 'application/octet-stream', origin: DEFAULT_ORIGIN }
	}

	const requestHeaders = new Headers(headers)
	requestHeaders.set('Content-Type', 'application/octet-stream')
	requestHeaders.set('Origin', DEFAULT_ORIGIN)
	requestHeaders.delete('Content-Length')
	return toHeaderRecord(requestHeaders)
}

/**
 * Makes the function that uploads files to WhatsApp.
 *
 * @param config - the socket's config
 * @param refreshMediaConn - gets permission to upload, again if asked to
 * @returns the function
 */
export const getWAUploadToServer = (
	{ customUploadHosts, fetchAgent, logger, options }: SocketConfig,
	refreshMediaConn: (force: boolean) => Promise<MediaConnInfo>
): WAMediaUploadFunction => {
	const send = async (
		file: string | Buffer,
		{ mediaType, fileEncSha256B64, timeoutMs, newsletter }: Parameters<WAMediaUploadFunction>[1],
		onMemoryFreed?: () => void
	): ReturnType<WAMediaUploadFunction> => {
		const agent = fetchAgent ?? options?.agent
		assertUsableAgent(agent)
		// send a query JSON to obtain the url & auth token to upload our media
		let uploadInfo = await refreshMediaConn(false)

		let urls: Awaited<ReturnType<WAMediaUploadFunction>> | undefined
		const hosts = [...customUploadHosts, ...uploadInfo.hosts]
		const mediaPath = (newsletter ? NEWSLETTER_MEDIA_PATHS[mediaType] : undefined) ?? MEDIA_PATH_MAP[mediaType]

		fileEncSha256B64 = encodeBase64EncodedStringForUpload(fileEncSha256B64)

		// PPS cover uploads need a media_id or the business_profile IQ rejects the upload receipt as bad-request
		const mediaId = mediaType === 'biz-cover-photo' ? `&media_id=${Crypto.randomInt(0, 281474976710655)}` : ''

		const headers = uploadHeaders(options?.headers)

		let spilledPath: string | undefined
		let createdSpillPath: string | undefined
		let spillPromise: Promise<string> | undefined
		const spillMemory =
			typeof file === 'string'
				? undefined
				: () => {
						if (spilledPath) return Promise.resolve(spilledPath)
						if (!spillPromise) {
							const target = join(getTmpFilesDirectory(), mediaType + generateMessageIDV2() + '-enc-spill')
							createdSpillPath = target
							spillPromise = fs.writeFile(target, file, { mode: 0o600 }).then(() => {
								spilledPath = target
								return target
							})
						}

						return spillPromise
					}

		try {
			for (const { hostname } of hosts) {
				if (spillPromise && !spilledPath) {
					await spillPromise.catch(() => {})
				}

				logger.debug(`uploading to "${hostname}"`)

				const auth = encodeURIComponent(uploadInfo.auth)
				const serverThumb =
					newsletter && NEWSLETTER_SERVER_THUMB_MEDIA_TYPES.has(mediaType) ? '&server_thumb_gen=1' : ''
				const url = `https://${hostname}${mediaPath}/${fileEncSha256B64}?auth=${auth}&token=${fileEncSha256B64}${serverThumb}${mediaId}`

				let result: MediaUploadResult | undefined
				try {
					result = await uploadMedia(
						{
							url,
							...(typeof file === 'string'
								? { filePath: file }
								: spilledPath
									? { filePath: spilledPath }
									: { filePath: '', memory: file, spillMemory, onMemoryFreed }),
							headers,
							timeoutMs,
							agent
						},
						logger
					)

					// WAWebMmsClientMmsUpload: /pps/biz-cover-photo returns { fbid, meta_hmac, ts } without url or direct_path
					const isCoverPhotoReceipt =
						mediaType === 'biz-cover-photo' &&
						result?.fbid !== undefined &&
						!!result?.meta_hmac &&
						result?.ts !== undefined

					if (result && (result.url || result.direct_path || isCoverPhotoReceipt)) {
						urls = {
							mediaUrl: result.url!,
							directPath: result.direct_path!,
							meta_hmac: result.meta_hmac,
							fbid: result.fbid,
							ts: result.ts,
							...(typeof result.handle === 'string' && result.handle ? { handle: result.handle } : {}),
							...(result.thumbnail_info?.thumbnail_direct_path
								? {
										thumbnailDirectPath: result.thumbnail_info.thumbnail_direct_path,
										thumbnailSha256: result.thumbnail_info.thumbnail_sha256
									}
								: {})
						}
						break
					} else {
						uploadInfo = await refreshMediaConn(true)
						throw new Error(`upload failed, reason: ${JSON.stringify(result)}`)
					}
				} catch (error: any) {
					const isLast = hostname === hosts[uploadInfo.hosts.length - 1]?.hostname
					logger.warn({ trace: error?.stack }, `Error in uploading to ${hostname} ${isLast ? '' : ', retrying...'}`)
				}
			}
		} finally {
			if (spillPromise) {
				await spillPromise.catch(() => {})
			}

			if (createdSpillPath) {
				await fs.unlink(createdSpillPath).catch(err => {
					if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
						logger.warn({ err }, 'failed deleting spilled upload file')
					}
				})
			}
		}

		if (!urls) {
			throw new Boom('Media upload failed on all hosts', { statusCode: 500 })
		}

		return urls
	}

	const upload: WAMediaUploadFunction = send
	// undici's dispatchers and fetch send a file from disk
	setUploadFromMemory(upload, () =>
		hasNodeHttpClient() && !isFetchDispatcher(fetchAgent ?? options?.agent) ? send : undefined
	)
	return upload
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
	// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- the cast is required at runtime; eslint disagrees with tsc here
	MEDIA_RETRY_STATUS_MAP[code as proto.MediaRetryNotification.ResultType]

const MEDIA_RETRY_STATUS_MAP = {
	[proto.MediaRetryNotification.ResultType.SUCCESS]: 200,
	[proto.MediaRetryNotification.ResultType.DECRYPTION_ERROR]: 412,
	[proto.MediaRetryNotification.ResultType.NOT_FOUND]: 404,
	[proto.MediaRetryNotification.ResultType.GENERAL_ERROR]: 418
} as const
