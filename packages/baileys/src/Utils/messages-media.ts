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
	httpFetch,
	isFetchDispatcher,
	REDIRECT_STATUSES,
	requestWithAgent,
	requestWithDispatcher
} from './http-request'
import type { ILogger } from './logger'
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
		if (REDIRECT_STATUSES.has(status) && usableRedirectLocation(location)) {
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
	{ logger, saveOriginalFileIfRequired, opts, mediaKey: givenMediaKey }: EncryptedStreamOptions = {}
) => {
	const { stream, type } = await getStream(media, opts)

	logger?.debug('fetched media stream')

	const mediaKey = givenMediaKey ?? Crypto.randomBytes(32)
	const { cipherKey, iv, macKey } = await getMediaKeys(mediaKey, mediaType)

	const encFilePath = join(getTmpFilesDirectory(), mediaType + generateMessageIDV2() + '-enc')
	const encFileWriteStream = createWriteStream(encFilePath)

	let originalFileStream: WriteStream | undefined
	let originalFilePath: string | undefined

	if (saveOriginalFileIfRequired) {
		originalFilePath = join(getTmpFilesDirectory(), mediaType + generateMessageIDV2() + '-original')
		// unencrypted, so only this user may read it
		originalFileStream = createWriteStream(originalFilePath, { mode: 0o600 })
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
	const scansSidecarBuilder = mediaType === 'image' ? createScansSidecar(macKey!, iv, logger) : undefined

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

			if (type === 'remote' && (opts as any)?.maxContentLength && fileLength > (opts as any).maxContentLength) {
				throw new Boom(`content length exceeded when encrypting "${type}"`, {
					data: { media, type }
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
 * @see https://baileys.wiki/messaging/media-messages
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
		headers.set('Range', `bytes=${startChunk}-${endChunk ?? ''}`)
	}

	// download the message
	const fetched = await getMediaStream(downloadUrl, headers, opts)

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

const MAX_UPLOAD_RESPONSE_BYTES = 1024 * 1024
const MAX_UPLOAD_ERROR_BODY_BYTES = 16 * 1024
const MAX_UPLOAD_REDIRECTS = 5
const MAX_UPLOAD_TIMEOUT_MS = 2_147_483_647
const NON_RETRYABLE_UPLOAD_ERROR = Symbol('nonRetryableUploadError')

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

const uploadErrorCode = (error: unknown): string | number | undefined => {
	let current: unknown = error
	for (let depth = 0; depth < 5 && current && typeof current === 'object'; depth++) {
		const { code, cause } = current as { code?: unknown; cause?: unknown }
		if (typeof code === 'string' || typeof code === 'number') {
			return code
		}

		current = cause
	}

	return undefined
}

const isNonRetryableUploadError = (error: unknown): boolean => {
	if (error && typeof error === 'object' && NON_RETRYABLE_UPLOAD_ERROR in error) {
		return true
	}

	const code = uploadErrorCode(error)
	return typeof code === 'string' && LOCAL_UPLOAD_ERROR_CODES.has(code)
}

const uploadErrorName = (error: unknown): string | undefined =>
	error instanceof Error ? error.name : error && typeof error === 'object' ? error.constructor?.name : undefined

// A server-offered host must not point the upload, with its auth, at this machine
// or the local network, and neither may a redirect from one. Custom hosts are the
// caller's own choice and may. Only literal addresses and localhost names are
// recognized: a public name that resolves to a private address is not caught here.
const parseIpv4 = (host: string): [number, number, number, number] | undefined => {
	const parts = host.split('.')
	if (parts.length !== 4 || parts.some(part => !/^\d+$/.test(part))) {
		return undefined
	}

	const octets = parts.map(Number)
	return octets.every(octet => octet <= 255) ? (octets as [number, number, number, number]) : undefined
}

const isPrivateIpv4 = ([a, b, c]: [number, number, number, number]): boolean =>
	a === 0 ||
	a === 10 ||
	a === 127 ||
	(a === 100 && b >= 64 && b <= 127) ||
	(a === 169 && b === 254) ||
	(a === 172 && b >= 16 && b <= 31) ||
	(a === 192 && b === 0 && c === 0) ||
	(a === 192 && b === 0 && c === 2) ||
	(a === 192 && b === 168) ||
	(a === 198 && (b === 18 || b === 19)) ||
	(a === 198 && b === 51 && c === 100) ||
	(a === 203 && b === 0 && c === 113) ||
	a >= 224

const parseIpv6 = (host: string): number[] | undefined => {
	let rest = host
	const embedded = rest.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/)
	if (embedded) {
		const octets = parseIpv4(embedded[2]!)
		if (!octets) {
			return undefined
		}

		rest = `${embedded[1]}${((octets[0]! << 8) | octets[1]!).toString(16)}:${((octets[2]! << 8) | octets[3]!).toString(16)}`
	}

	const halves = rest.split('::')
	if (halves.length > 2) {
		return undefined
	}

	const parseHalf = (half: string): number[] | undefined => {
		if (!half) {
			return []
		}

		const groups = half.split(':')
		return groups.every(group => /^[0-9a-f]{1,4}$/.test(group)) ? groups.map(group => parseInt(group, 16)) : undefined
	}

	const head = parseHalf(halves[0]!)
	const tail = halves.length === 2 ? parseHalf(halves[1]!) : []
	if (!head || !tail || head.length + tail.length > 8 || (halves.length === 1 && head.length !== 8)) {
		return undefined
	}

	return [...head, ...Array(8 - head.length - tail.length).fill(0), ...tail]
}

const isPrivateIpv6 = (groups: number[]): boolean => {
	const [a, b, c, d, e, f, g, h] = groups as [number, number, number, number, number, number, number, number]
	if (groups.every(group => group === 0)) {
		return true
	}

	// IPv4-mapped, SIIT and well-known NAT64 addresses carry the IPv4 address
	// in the last 32 bits, and 6to4 carries it in the second and third groups
	if (
		(a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && (f === 0xffff || f === 0)) ||
		(a === 0x0064 && b === 0xff9b && c === 0 && d === 0 && e === 0 && f === 0)
	) {
		return isPrivateIpv4([g >> 8, g & 0xff, h >> 8, h & 0xff])
	}

	if (a === 0x2002) {
		return isPrivateIpv4([b >> 8, b & 0xff, c >> 8, c & 0xff])
	}

	return (
		(a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && f === 0 && g === 0 && h === 1) ||
		(a & 0xfe00) === 0xfc00 ||
		(a & 0xffc0) === 0xfe80 ||
		(a & 0xff00) === 0xff00 ||
		(a === 0x0100 && b === 0 && c === 0 && d === 0) ||
		(a === 0x2001 && b === 0x0db8) ||
		(a === 0x2001 && (b & 0xfff0) === 0x0010) ||
		(a === 0x2001 && (b & 0xfff0) === 0x0020) ||
		(a === 0x0064 && b === 0xff9b && c === 0x0001)
	)
}

const isPrivateUploadHostname = (hostname: string): boolean => {
	let host = hostname.trim().toLowerCase()
	if (host.startsWith('[')) {
		const end = host.indexOf(']')
		host = (end > 0 ? host.slice(1, end) : host).replace(/%.*$/, '')
	} else {
		// the root dot sits before the port in 'localhost.:8443', so the port
		// comes off first; stripping dots first would leave 'localhost.:8443'
		// looking like a public name
		if ((host.match(/:/g) ?? []).length === 1) {
			host = host.slice(0, host.indexOf(':'))
		}

		host = host.replace(/\.+$/, '')
	}

	if (host === 'localhost' || host.endsWith('.localhost')) {
		return true
	}

	const ipv4 = parseIpv4(host)
	if (ipv4) {
		return isPrivateIpv4(ipv4)
	}

	const ipv6 = host.includes(':') ? parseIpv6(host) : undefined
	return !!ipv6 && isPrivateIpv6(ipv6)
}

// Upload URLs carry the media-connection auth, so neither a server reason nor a transport
// message may echo one into an error or a log line. This is best-effort redaction of the
// credential names an upload itself carries, in their compound spellings too
// (auth_token, media-id), not a guarantee against arbitrary obfuscation.
// A control character can split a name ('Cook\x01ie:') or stand where a separator
// belongs ('Bearer\x01<token>'), so runs of them become a sentinel the patterns
// treat as both an intra-name joiner and a separator, instead of a plain space
// that would put the name beyond matching.
const SANITIZE_SENTINEL = '\u0001'
const sanitizeStem = (word: string) => word.split('').join(`[${SANITIZE_SENTINEL}\\t]*`)
const sanitizeName = (stems: string) =>
	`["']?[\\w.\\-${SANITIZE_SENTINEL}]{0,64}?(?:${stems})[\\w.\\-${SANITIZE_SENTINEL}]*["']?`
const SANITIZE_BEARER = new RegExp(
	`\\b(${sanitizeStem('bearer')}|${sanitizeStem('basic')})(?:[\\s${SANITIZE_SENTINEL}]+)["']?[^\\s"',;]+`,
	'gi'
)
const SANITIZE_HEADER = new RegExp(
	`(${sanitizeName(`${sanitizeStem('cookie')}|${sanitizeStem('authorization')}`)}\\s*(?:=|:|[${SANITIZE_SENTINEL}\\t])\\s*)(?:[^\\r\\n]|\\r?\\n[ \\t][^\\r\\n]*)*`,
	'gi'
)
const SANITIZE_KEY_VALUE = new RegExp(
	`(${sanitizeName(
		`${sanitizeStem('auth')}|${sanitizeStem('token')}|${sanitizeStem('authorization')}|${sanitizeStem('cookie')}|${sanitizeStem('media')}[-_.${SANITIZE_SENTINEL}\\t]*${sanitizeStem('id')}`
	)}\\s*(?:=|:|%(?:25)*3d|[${SANITIZE_SENTINEL}\\t]+)\\s*)(?:"[^"]*"|'[^']*'|[^\\s"',;&]+)`,
	'gi'
)

const sanitizeUploadText = (text: string): string =>
	text
		// only the first slice can reach the 200 character output, and capping
		// the input bounds the patterns on a long server reason
		.slice(0, 4096)
		.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g, SANITIZE_SENTINEL)
		.replace(/https?:\/\/\S+/gi, '[url]')
		// the scheme goes first, quoted or not: "Authorization: Bearer <token>"
		// would otherwise redact only the word Bearer and leave the token behind
		.replace(SANITIZE_BEARER, '$1 [redacted]')
		// a cookie or authorization value is the rest of its line, folded
		// continuation lines included, not just the first pair or word:
		// 'Cookie: a="1"; b=2' and 'Authorization: Digest response="..."' must
		// not leave the tail behind, so same-line text after it goes too
		.replace(SANITIZE_HEADER, '$1[redacted]')
		.replace(SANITIZE_KEY_VALUE, '$1[redacted]')
		.replace(/[\u0000-\u001f\u007f]+/g, ' ')
		.trim()
		.slice(0, 200)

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

	if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || !parsed.hostname) {
		throw markNonRetryableUploadError(
			new Boom('Invalid media upload URL', {
				statusCode: 400,
				data: { status: 400, hostname: parsed.hostname || undefined }
			})
		)
	}

	return parsed
}

// a transient local failure (EMFILE, EAGAIN) may clear a moment later, so the
// stat is retried in place a few times instead of failing the upload outright
// or burning a host and a media-connection refresh on it
const TRANSIENT_UPLOAD_ERROR_CODES = new Set(['EAGAIN', 'EBUSY', 'EIO', 'EMFILE', 'ENFILE', 'ENOMEM', 'ESTALE'])

const statUploadFile = async (filePath: string) => {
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
			const code = uploadErrorCode(error)
			if (typeof code === 'string' && TRANSIENT_UPLOAD_ERROR_CODES.has(code) && attempt < 2) {
				await delay(100 * (attempt + 1))
				continue
			}

			throw typeof code === 'string' && LOCAL_UPLOAD_ERROR_CODES.has(code) ? markNonRetryableUploadError(error) : error
		}
	}
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	!!value && typeof value === 'object' && !Array.isArray(value)

const nonEmptyString = (value: unknown): string | undefined =>
	typeof value === 'string' && value.trim() && !/[\s\u0000-\u001f\u007f]/.test(value.trim()) ? value.trim() : undefined

// fbid is a 64-bit ID; quoting the top-level number token before JSON.parse keeps every digit,
// as WA Web does. The scan skips string contents, so a lookalike inside another value is untouched,
// and a negative or exponent token is quoted whole instead of being rounded by the parser.
const quoteFbidNumbers = (body: string): string => {
	let result = ''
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
			result += token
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
				result += body.slice(index, cursor) + '"' + match[0] + '"'
				index = cursor + match[0].length
			}

			continue
		}

		if (char === '{' || char === '[') {
			depth++
		} else if (char === '}' || char === ']') {
			depth--
		}

		result += char
		index++
	}

	return result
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
	return {
		url: nonEmptyString(parsed.url),
		direct_path: nonEmptyString(parsed.direct_path),
		handle: nonEmptyString(parsed.handle),
		metadata_url: nonEmptyString(parsed.metadata_url),
		dash_manifest_url: nonEmptyString(parsed.dash_manifest_url),
		thumbnail_info:
			thumbnailDirectPath && thumbnailSha256
				? { thumbnail_direct_path: thumbnailDirectPath, thumbnail_sha256: thumbnailSha256 }
				: undefined,
		meta_hmac: nonEmptyString(parsed.meta_hmac),
		ts: typeof parsed.ts === 'number' && Number.isInteger(parsed.ts) && parsed.ts >= 0 ? parsed.ts : undefined,
		fbid: nonEmptyString(parsed.fbid)
	}
}

// The status decides whether another host is worth trying, so it travels with the error
// instead of being dropped the way a resolved error body dropped it. Boom only carries
// 400+, so a redirect without a Location keeps its real status in data.
const mediaUploadStatusError = (status: number, hostname?: string, reason?: string) =>
	new Boom(`Media upload failed with status ${status}`, {
		statusCode: status >= 400 ? status : 502,
		data: {
			status,
			...(hostname ? { hostname } : {}),
			...(reason ? { reason } : {})
		}
	})

const uploadStatusOf = (error: unknown): number | undefined =>
	error instanceof Boom
		? ((error.data as { status?: number } | undefined)?.status ?? error.output.statusCode)
		: undefined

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
	} catch {
		// a plain-text reason is handled below
	}

	const text = body.trim()
	return text.startsWith('<') ? undefined : sanitizeUploadText(text) || undefined
}

type BoundedUploadBody = { text: string; truncated: boolean; timedOut: boolean }

const readReadableUploadBody = async (
	stream: Readable,
	maxBytes: number,
	deadlineMs?: number,
	idle = false
): Promise<BoundedUploadBody> => {
	// a destroy() at the cap or the deadline must not surface as an unhandled
	// error when the socket resets afterwards; the iterator still sees failures
	stream.on('error', () => {})
	const chunks: Buffer[] = []
	let total = 0
	let timedOut = false
	let timer: ReturnType<typeof setTimeout> | undefined
	const armTimer = () => {
		if (!deadlineMs) {
			return
		}

		if (timer) {
			clearTimeout(timer)
		}

		timer = setTimeout(() => {
			timedOut = true
			stream.destroy()
		}, deadlineMs)
		timer.unref?.()
	}

	armTimer()
	try {
		for await (const chunk of stream) {
			if (idle) {
				armTimer()
			}

			const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
			if (total + buffer.length > maxBytes) {
				chunks.push(buffer.subarray(0, maxBytes - total))
				stream.destroy()
				return { text: Buffer.concat(chunks).toString(), truncated: true, timedOut: false }
			}

			chunks.push(buffer)
			total += buffer.length
		}
	} catch (error) {
		if (!timedOut) {
			throw error
		}
	} finally {
		if (timer) {
			clearTimeout(timer)
		}
	}

	return { text: Buffer.concat(chunks).toString(), truncated: false, timedOut }
}

const readFetchUploadBody = async (
	response: Response,
	maxBytes: number,
	deadlineMs?: number
): Promise<BoundedUploadBody> => {
	if (!response.body) {
		return { text: '', truncated: false, timedOut: false }
	}

	if (typeof response.body.getReader !== 'function') {
		const text = await response.text()
		const bytes = Buffer.from(text)
		return bytes.length > maxBytes
			? { text: bytes.subarray(0, maxBytes).toString(), truncated: true, timedOut: false }
			: { text, truncated: false, timedOut: false }
	}

	const reader = response.body.getReader()
	const chunks: Buffer[] = []
	let total = 0
	let timedOut = false
	const timer = deadlineMs
		? setTimeout(() => {
				timedOut = true
				void reader.cancel().catch(() => {})
			}, deadlineMs)
		: undefined
	timer?.unref?.()
	try {
		for (;;) {
			const { done, value } = await reader.read()
			if (done) {
				break
			}

			const buffer = Buffer.from(value)
			if (total + buffer.length > maxBytes) {
				chunks.push(buffer.subarray(0, maxBytes - total))
				await reader.cancel().catch(() => {})
				return { text: Buffer.concat(chunks).toString(), truncated: true, timedOut: false }
			}

			chunks.push(buffer)
			total += buffer.length
		}
	} catch (error) {
		if (!timedOut) {
			throw error
		}
	} finally {
		if (timer) {
			clearTimeout(timer)
		}

		reader.releaseLock()
	}

	return { text: Buffer.concat(chunks).toString(), truncated: false, timedOut }
}

const discardReadableUploadBody = (stream: Readable) => {
	stream.on('error', () => {})
	stream.destroy()
}

const discardFetchUploadBody = (response: Response) => {
	void response.body?.cancel().catch(() => {})
}

// A broken redirect is this host's failure, not the upload's: it carries a 502 so the
// host loop moves on to the next host instead of giving up on all of them.
const redirectUploadUrl = (location: string, from: string): string => {
	const hostname = (() => {
		try {
			return new URL(from).hostname
		} catch {
			return undefined
		}
	})()
	let next: URL
	try {
		next = parseUploadUrl(new URL(location, from).toString())
	} catch {
		throw new Boom('Media upload redirect has an invalid Location', {
			statusCode: 502,
			data: { status: 502, hostname }
		})
	}

	// userinfo in a redirect is handled differently by each transport, and no
	// upload host needs it, so it is refused rather than forwarded
	if (next.username || next.password) {
		throw new Boom('Media upload redirect carries userinfo', {
			statusCode: 502,
			data: { status: 502, hostname }
		})
	}

	// a public host must not redirect the file, with its auth, at this machine
	// or the local network; a caller who chose a private custom host may be
	// redirected within it, since that choice was already theirs
	if (isPrivateUploadHostname(next.hostname) && !(hostname && isPrivateUploadHostname(hostname))) {
		throw new Boom('Media upload redirect points at a private host', {
			statusCode: 502,
			data: { status: 502, hostname }
		})
	}

	// the file must not be re-POSTed in plaintext because a host asked for it
	if (new URL(from).protocol === 'https:' && next.protocol === 'http:') {
		throw new Boom('Media upload redirect downgrades https to http', {
			statusCode: 502,
			data: { status: 502, hostname }
		})
	}

	return next.toString()
}

const tooManyUploadRedirects = (hostname: string) =>
	new Boom('Too many redirects', { statusCode: 502, data: { status: 502, hostname } })

const usableRedirectLocation = (location: string | null | undefined): location is string =>
	!!location && !!location.trim() && !location.trim().startsWith('#')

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

/**
 * Uploads a file without loading it into memory. Works on Node.js and Bun.
 *
 * @param params - the file, and where to upload it
 * @param redirectCount - how many redirects were already followed
 * @returns WhatsApp's answer
 */
export const uploadWithNodeHttp = async (
	{ url, filePath, headers, timeoutMs: givenTimeoutMs, agent, fileSize: givenFileSize }: UploadParams,
	redirectCount = 0
): Promise<MediaUploadResult | undefined> => {
	const timeoutMs = assertUploadTimeout(givenTimeoutMs)
	const parsedUrl = parseUploadUrl(url)
	if (redirectCount > MAX_UPLOAD_REDIRECTS) {
		throw tooManyUploadRedirects(parsedUrl.hostname)
	}

	const httpModule = parsedUrl.protocol === 'https:' ? await import('https') : await import('http')

	// Get file size for Content-Length header (required for Node.js streaming)
	const fileSize = givenFileSize ?? (await statUploadFile(filePath)).size

	return new Promise((resolve, reject) => {
		let settled = false
		let responseReceived = false
		let req: ReturnType<typeof httpModule.request> | undefined
		const stream = createReadStream(filePath)
		// an early response settles the upload while the file may still be
		// sending; nothing else would stop that stream or close the request
		const teardown = () => {
			if (!stream.readableEnded) {
				stream.destroy()
			}

			if (req && !req.writableFinished) {
				req.destroy()
			}
		}

		const settleResolve = (value: MediaUploadResult | undefined) => {
			if (!settled) {
				settled = true
				teardown()
				resolve(value)
			}
		}

		const settleReject = (error: unknown) => {
			if (!settled) {
				settled = true
				teardown()
				reject(error)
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
					headers: {
						...headers,
						'Content-Length': fileSize
					},
					agent,
					timeout: timeoutMs
				},
				res => {
					responseReceived = true
					// the server has answered, so sending the rest of the file is
					// pointless; the response handler owns the outcome from here
					if (!stream.readableEnded) {
						stream.unpipe(req)
						stream.destroy()
					}

					void (async () => {
						const status = res.statusCode ?? 0
						const locationHeader = res.headers.location
						const location = Array.isArray(locationHeader) ? locationHeader[0] : locationHeader
						if (REDIRECT_STATUSES.has(status) && usableRedirectLocation(location)) {
							discardReadableUploadBody(res)
							if (redirectCount >= MAX_UPLOAD_REDIRECTS) {
								settleReject(tooManyUploadRedirects(parsedUrl.hostname))
								return
							}

							const newUrl = redirectUploadUrl(location, url)
							settleResolve(
								await uploadWithNodeHttp(
									{
										url: newUrl,
										filePath,
										headers: toHeaderRecord(headersForRedirect(headers, url, newUrl)),
										timeoutMs,
										agent,
										fileSize
									},
									redirectCount + 1
								)
							)
							return
						}

						if (status < 200 || status >= 300) {
							// The status is known before the body is read, so a body that
							// breaks or stalls cannot turn a 401/413/507 into a network error.
							let body = ''
							try {
								body = (await readReadableUploadBody(res, MAX_UPLOAD_ERROR_BODY_BYTES, 1000)).text
							} catch {
								// the status, not the broken body, decides what happens next
							}

							settleReject(mediaUploadStatusError(status, parsedUrl.hostname, uploadErrorReason(body)))
							return
						}

						const { text, truncated, timedOut } = await readReadableUploadBody(
							res,
							MAX_UPLOAD_RESPONSE_BYTES,
							timeoutMs || undefined,
							true
						)
						if (timedOut) {
							throw new Error('Upload timeout')
						}

						settleResolve(truncated ? undefined : parseMediaUploadResult(text))
					})().catch(settleReject)
				}
			)
		} catch (error) {
			settleReject(markNonRetryableUploadError(error))
			return
		}

		req.on('error', error => {
			// Once a response arrives, its handler owns the outcome; a socket error
			// while the body drains must not replace the status or the parsed result.
			if (!responseReceived) {
				settleReject(error)
			}
		})
		req.on('timeout', () => {
			// after a response the handler's own body deadlines decide; this
			// socket timeout must not settle over the status it is reading
			if (!responseReceived) {
				req.destroy()
				settleReject(new Error('Upload timeout'))
			}
		})
		// pipe() leaves the source open when the request closes early (timeout, error), so a
		// stalled upload would keep its file descriptor and buffered data
		req.on('close', () => {
			if (!stream.readableEnded) {
				stream.destroy()
			}
		})
		stream.on('error', error => {
			// a file error after an early response must not beat its status,
			// and destroying the request would truncate the body being read
			if (responseReceived) {
				return
			}

			req.destroy()
			const code = uploadErrorCode(error)
			settleReject(
				typeof code === 'string' && LOCAL_UPLOAD_ERROR_CODES.has(code) ? markNonRetryableUploadError(error) : error
			)
		})
		stream.pipe(req)
	})
}

/** Upload through an undici dispatcher, for example a ProxyAgent, which node:https cannot use */
const uploadWithDispatcher = async (
	{ url, filePath, headers, timeoutMs: givenTimeoutMs, agent, fileSize }: UploadParams,
	redirectCount = 0
): Promise<MediaUploadResult | undefined> => {
	const timeoutMs = assertUploadTimeout(givenTimeoutMs)
	const parsedUrl = parseUploadUrl(url)
	if (redirectCount > MAX_UPLOAD_REDIRECTS) {
		throw tooManyUploadRedirects(parsedUrl.hostname)
	}

	assertUsableDispatcher(agent)
	const size = fileSize ?? (await statUploadFile(filePath)).size
	const body = createReadStream(filePath)
	let bodyError: unknown
	// undici's headersTimeout bounds a blocked socket and a silent server, but not
	// a file stream that stalls before the socket does; an idle watchdog reset by
	// file progress covers that gap, and is cleared once headers arrive. Progress
	// is observed through a pass-through transform: a 'data' listener on the file
	// stream would switch it to flowing mode and consume the file before the
	// dispatcher is ready to send it, while the transform only sees chunks the
	// dispatcher actually pulls, with backpressure pausing the file meanwhile.
	const controller = new AbortController()
	let watchdog: ReturnType<typeof setTimeout> | undefined
	const armWatchdog = () => {
		if (!timeoutMs) {
			return
		}

		if (watchdog) {
			clearTimeout(watchdog)
		}

		watchdog = setTimeout(() => controller.abort(new Error('Upload timeout')), timeoutMs)
		watchdog.unref?.()
	}

	const progress = new Transform({
		transform(chunk, _encoding, callback) {
			armWatchdog()
			callback(null, chunk)
		}
	})
	body.on('error', error => {
		bodyError = error
		progress.destroy(error instanceof Error ? error : undefined)
	})
	progress.on('error', error => {
		bodyError ??= error
	})
	body.pipe(progress)
	armWatchdog()
	try {
		const response = await requestWithDispatcher(parsedUrl, agent, {
			method: 'POST',
			headers: { ...headers, 'Content-Length': size.toString() },
			body: progress,
			signal: controller.signal,
			headersTimeoutMs: timeoutMs,
			bodyTimeoutMs: timeoutMs
		})
		if (watchdog) {
			clearTimeout(watchdog)
		}

		const { location } = response.headers
		const locationValue = Array.isArray(location) ? location[0] : location
		if (REDIRECT_STATUSES.has(response.status) && usableRedirectLocation(locationValue)) {
			discardReadableUploadBody(response.body)
			if (redirectCount >= MAX_UPLOAD_REDIRECTS) {
				throw tooManyUploadRedirects(parsedUrl.hostname)
			}

			const newUrl = redirectUploadUrl(locationValue, url)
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
			)
		}

		if (response.status < 200 || response.status >= 300) {
			let errorBody = ''
			try {
				errorBody = (await readReadableUploadBody(response.body, MAX_UPLOAD_ERROR_BODY_BYTES, 1000)).text
			} catch {
				// the status, not the broken body, decides what happens next
			}

			throw mediaUploadStatusError(response.status, parsedUrl.hostname, uploadErrorReason(errorBody))
		}

		const { text, truncated, timedOut } = await readReadableUploadBody(
			response.body,
			MAX_UPLOAD_RESPONSE_BYTES,
			timeoutMs || undefined,
			true
		)
		if (timedOut) {
			throw new Error('Upload timeout')
		}

		return truncated ? undefined : parseMediaUploadResult(text)
	} catch (error) {
		// a status the server answered with decides what happens next, even if the
		// file stream also failed; a 501 from the server is a retryable 5xx, and
		// only an unusable dispatcher (checked above, before the request) stops here
		const failure = uploadStatusOf(error) !== undefined ? error : (bodyError ?? error)
		const code = uploadErrorCode(failure)
		throw typeof code === 'string' && LOCAL_UPLOAD_ERROR_CODES.has(code)
			? markNonRetryableUploadError(failure)
			: failure
	} finally {
		if (watchdog) {
			clearTimeout(watchdog)
		}

		progress.destroy()
		body.destroy()
	}
}

const uploadWithFetch = async (
	{ url, filePath, headers, timeoutMs: givenTimeoutMs, fileSize }: UploadParams,
	redirectCount = 0,
	deadlineAt?: number
): Promise<MediaUploadResult | undefined> => {
	const timeoutMs = assertUploadTimeout(givenTimeoutMs)
	const parsedUrl = parseUploadUrl(url)
	if (redirectCount > MAX_UPLOAD_REDIRECTS) {
		throw tooManyUploadRedirects(parsedUrl.hostname)
	}

	const size = fileSize ?? (await statUploadFile(filePath)).size
	const stream = createReadStream(filePath)
	let streamError: unknown
	stream.on('error', error => {
		streamError = error
	})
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

		const response = await fetch(url, {
			method: 'POST',
			body: Readable.toWeb(stream) as ReadableStream,
			// without a length some hosts and proxies answer 411, which would stop the upload
			headers: { ...headers, 'Content-Length': size.toString() },
			duplex: 'half',
			redirect: 'manual',
			signal: remaining !== undefined ? AbortSignal.timeout(remaining) : undefined
		})

		const location = response.headers.get('location')
		if (REDIRECT_STATUSES.has(response.status) && usableRedirectLocation(location)) {
			discardFetchUploadBody(response)
			if (redirectCount >= MAX_UPLOAD_REDIRECTS) {
				throw tooManyUploadRedirects(parsedUrl.hostname)
			}

			const newUrl = redirectUploadUrl(location, url)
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
			)
		}

		if (response.status < 200 || response.status >= 300) {
			let errorBody = ''
			try {
				errorBody = (await readFetchUploadBody(response, MAX_UPLOAD_ERROR_BODY_BYTES, 1000)).text
			} catch {
				// the status, not the broken body, decides what happens next
			}

			throw mediaUploadStatusError(response.status, parsedUrl.hostname, uploadErrorReason(errorBody))
		}

		const { text, truncated, timedOut } = await readFetchUploadBody(response, MAX_UPLOAD_RESPONSE_BYTES, remainingMs())
		if (timedOut) {
			throw new Error('Upload timeout')
		}

		return truncated ? undefined : parseMediaUploadResult(text)
	} catch (error) {
		const failure =
			uploadStatusOf(error) !== undefined
				? error
				: (streamError ?? (deadline !== undefined && Date.now() >= deadline ? new Error('Upload timeout') : error))
		const code = uploadErrorCode(failure)
		throw typeof code === 'string' && LOCAL_UPLOAD_ERROR_CODES.has(code)
			? markNonRetryableUploadError(failure)
			: failure
	} finally {
		stream.destroy()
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
const uploadMedia = async (params: UploadParams, logger?: ILogger): Promise<MediaUploadResult | undefined> => {
	if (isFetchDispatcher(params.agent)) {
		assertUsableDispatcher(params.agent)
		logger?.debug('Using the undici dispatcher for upload')
		return uploadWithDispatcher(params)
	}

	if (hasNodeHttpClient() || params.agent) {
		assertUsableAgent(params.agent)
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

const normalizeUploadHostname = (hostname: unknown): string | undefined => {
	if (typeof hostname !== 'string') {
		return undefined
	}

	// the result is the dedup key, the custom-host suppression key and the URL
	// authority at once, so equivalent spellings must canonicalize here:
	// case, one root dot and the explicit https default port name the same
	// host, and an IPv6 literal names the same host expanded or compressed
	const normalized = hostname.trim().toLowerCase()
	if (!normalized || /[\s/@?#]/.test(normalized)) {
		return undefined
	}

	if (normalized.startsWith('[')) {
		// only the bracketed form may take URL's rewriting (compression,
		// embedded dotted-quad to hex groups); a zone id, a leading-zero or
		// empty port, or anything after the bracket is not a host we accept.
		// One root dot after the bracket or port is the same host, as before
		const bracketCandidate = normalized.replace(/\.$/, '')
		const bracketed = bracketCandidate.match(/^\[[^\]]+\](?::(\d+))?$/)
		if (
			!bracketed ||
			bracketCandidate.includes('%') ||
			(bracketed[1] && bracketed[1] !== String(Number(bracketed[1])))
		) {
			return undefined
		}

		try {
			return new URL(`https://${bracketCandidate}`).host
		} catch {
			return undefined
		}
	}

	// a root dot after the port ('example.com:8443.') names the same host too;
	// strip it before looking for the port, or the dots before the port in
	// 'example.com..:8443.' would escape the repeated-dot rejection below
	const withoutPortDot = /:\d+\.$/.test(normalized) ? normalized.slice(0, -1) : normalized

	// strip exactly one root dot from the host portion, which sits before the
	// port in 'example.com.:8443'; a second one ('example.com..') is rejected
	// rather than canonicalized, as are alternate IPv4 forms, unicode dots,
	// IDNA and percent-encoded names, which the strict comparison below
	// catches because URL would rewrite them into a different host string
	const withPort = withoutPortDot.match(/^(.*):(\d+)$/)
	let hostPart = withPort ? withPort[1]! : withoutPortDot
	if (hostPart.endsWith('.')) {
		hostPart = hostPart.slice(0, -1)
	}

	if (!hostPart || hostPart.endsWith('.')) {
		return undefined
	}

	const candidate = withPort ? `${hostPart}:${withPort[2]}` : hostPart
	try {
		const { host } = new URL(`https://${candidate}`)
		// URL drops the explicit https default port, so host:443 canonicalizes to host
		return host === candidate || `${host}:443` === candidate ? host : undefined
	} catch {
		return undefined
	}
}

const isValidUploadHostname = (hostname: unknown): hostname is string => !!normalizeUploadHostname(hostname)

const MAX_UPLOAD_HOSTS = 32

const assertMediaConnInfo = (info: MediaConnInfo): MediaConnInfo => {
	if (!info || typeof info.auth !== 'string' || !info.auth || !Array.isArray(info.hosts)) {
		throw new Boom('Media connection returned an invalid response', { statusCode: 502, data: { status: 502 } })
	}

	return info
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
	return async (filePath, { mediaType, fileEncSha256B64, timeoutMs, newsletter }) => {
		assertUploadTimeout(timeoutMs)
		const agent = fetchAgent ?? options?.agent
		assertUsableAgent(agent)
		if (isFetchDispatcher(agent)) {
			assertUsableDispatcher(agent)
		}

		const mediaPath = (newsletter ? NEWSLETTER_MEDIA_PATHS[mediaType] : undefined) ?? MEDIA_PATH_MAP[mediaType]
		if (!mediaPath || typeof fileEncSha256B64 !== 'string') {
			throw markNonRetryableUploadError(
				new Boom('Invalid media upload request', { statusCode: 400, data: { status: 400 } })
			)
		}

		for (const host of customUploadHosts) {
			if (!isValidUploadHostname(host?.hostname)) {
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
		try {
			uploadInfo = assertMediaConnInfo(await refreshMediaConn(false))
		} catch {
			uploadInfo = assertMediaConnInfo(await refreshMediaConn(true))
		}

		fileEncSha256B64 = encodeBase64EncodedStringForUpload(fileEncSha256B64)

		// PPS cover uploads need a media_id or the business_profile IQ rejects the upload receipt as bad-request
		const mediaId = mediaType === 'biz-cover-photo' ? `&media_id=${Crypto.randomInt(0, 281474976710655)}` : ''

		// Prepare common headers
		const requestHeaders = new Headers(options?.headers)
		requestHeaders.set('Content-Type', 'application/octet-stream')
		requestHeaders.set('Origin', DEFAULT_ORIGIN)
		// set from the file by each uploader
		requestHeaders.delete('Content-Length')
		const headers = toHeaderRecord(requestHeaders)

		// WA Web waits 1, then 2, then 4 seconds between upload attempts
		const backoffMs = (attempt: number) => Math.min(1000 * 2 ** (attempt - 1), 4000)
		const triedHosts = new Set<string>()
		const customHostnames = new Set(
			customUploadHosts.map(host => normalizeUploadHostname(host?.hostname)).filter((h): h is string => !!h)
		)
		const usableServerHosts = () => [
			...new Set(
				uploadInfo.hosts
					.map(host => normalizeUploadHostname(host?.hostname))
					.filter((h): h is string => !!h && !isPrivateUploadHostname(h) && !customHostnames.has(h))
			)
		]
		const offeredHosts = () => {
			const serverHosts = usableServerHosts()
			// custom hosts go first, but they may not crowd out every server host
			// behind them: room is reserved for the handful WA offers
			const reservedServerHosts = Math.min(serverHosts.length, 8)
			const customHosts = [...customHostnames].slice(0, MAX_UPLOAD_HOSTS - reservedServerHosts)
			return [...customHosts, ...serverHosts.slice(0, MAX_UPLOAD_HOSTS - customHosts.length)]
		}

		const remainingHosts = () => offeredHosts().filter(hostname => !triedHosts.has(hostname))
		let queue = remainingHosts()
		if (!usableServerHosts().length) {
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
		let lastHostname: string | undefined
		let attempt = 0
		let refreshedAfterAuthError = false
		let refreshedAfterInvalidResponse = false

		// The queue is rebuilt from the refreshed host list before any fallback is
		// chosen, so a host the server no longer offers is not tried ahead of a new
		// one, and a refresh that empties the list still leaves a way forward.
		const refreshHosts = async (hostname: string, reason: 'auth' | 'invalid') => {
			let refreshed = false
			try {
				uploadInfo = assertMediaConnInfo(await refreshMediaConn(true))
				refreshed = true
			} catch (error) {
				logger.warn(
					{ hostname, errorName: uploadErrorName(error), errorCode: uploadErrorCode(error) },
					'failed to refresh media connection during upload, keeping the current hosts'
				)
			}

			if (reason === 'invalid') {
				queue = remainingHosts()
				const offered = offeredHosts()
				// retrying this host is the fallback only while the refresh still
				// offers it, or offers nothing at all; a de-listed host is not
				// retried with the fresh auth just because the rest were tried
				if (!queue.length && (!offered.length || offered.includes(hostname))) {
					queue = [hostname]
				}

				return
			}

			if (!refreshed) {
				// the auth that was just rejected is still the only one there is,
				// so the same host is not retried with it; other hosts still can be
				queue = remainingHosts()
				return
			}

			// the same host goes first again only while the refreshed connection
			// still offers it (custom hosts always count as offered); a host the
			// refresh no longer offers is not retried with the fresh auth just
			// because every offered host was already tried, but a refresh that
			// offers nothing at all still leaves the current host as a fallback
			const offered = offeredHosts()
			queue = offered.filter(host => host === hostname || !triedHosts.has(host))
			if (queue.includes(hostname)) {
				queue = [hostname, ...queue.filter(host => host !== hostname)]
			} else if (!offered.length) {
				queue = [hostname]
			}
		}

		while (queue.length) {
			const hostname = queue.shift()!
			if (attempt > 0) {
				await delay(backoffMs(attempt))
			}

			attempt++
			triedHosts.add(hostname)
			logger.debug({ hostname }, 'uploading media')

			const auth = encodeURIComponent(uploadInfo.auth)
			const serverThumb = newsletter && NEWSLETTER_SERVER_THUMB_MEDIA_TYPES.has(mediaType) ? '&server_thumb_gen=1' : ''
			const url = `https://${hostname}${mediaPath}/${fileEncSha256B64}?auth=${auth}&token=${fileEncSha256B64}${serverThumb}${mediaId}`

			let result: MediaUploadResult | undefined
			try {
				result = await uploadMedia(
					{
						url,
						filePath,
						headers,
						timeoutMs,
						agent,
						fileSize
					},
					logger
				)
			} catch (error) {
				lastError = error
				lastHostname = hostname
				if (isNonRetryableUploadError(error)) {
					throw error
				}

				const status = uploadStatusOf(error)
				// an expired auth token is the one failure a fresh media connection can fix,
				// so refresh once and try again with the new auth before moving on
				if (status === 401 && !refreshedAfterAuthError) {
					refreshedAfterAuthError = true
					logger.warn({ hostname, status }, 'media upload was rejected as unauthorized, refreshing and retrying')
					await refreshHosts(hostname, 'auth')
					continue
				}

				// WA Web only retries network errors, 401 and 5xx; 413/415 will fail the same
				// way on every server host, and 507 is a throttle that retrying only makes
				// worse. A custom host is an addition, not a replacement, so its 4xx/507
				// still leaves the server hosts behind it worth trying, and a second 401
				// after the one refresh does not discard hosts that were never tried.
				const stopEarly = status !== undefined && (status === 507 || (status < 500 && status !== 401 && status !== 408))
				if (stopEarly && queue.length && !customHostnames.has(hostname)) {
					// hosts remain untried, so this failure's own shape is the honest
					// one; with none left, every host has failed and the final
					// wrapper below applies, as it does for a 5xx on the last host
					throw error
				}

				if (!queue.length && (stopEarly || status === 401)) {
					break
				}

				logger.warn(
					{ hostname, status, errorName: uploadErrorName(error), errorCode: uploadErrorCode(error) },
					`Error in uploading to ${hostname}${queue.length ? ', retrying...' : ''}`
				)
				continue
			}

			// WAWebMmsClientMmsUpload: /pps/biz-cover-photo returns { fbid, meta_hmac, ts } without url or direct_path.
			// Only that receipt completes a cover upload; a url/direct_path answer without it
			// cannot update the cover, so another host gets to answer instead of the caller failing.
			const isCoverPhotoReceipt =
				mediaType === 'biz-cover-photo' &&
				!!result?.fbid &&
				/^\d+$/.test(result.fbid) &&
				!!result?.meta_hmac &&
				result?.ts !== undefined
			// getUrlFromDirectPath only accepts a path starting with a single slash,
			// so anything else would be sent as a success recipients cannot download
			const isMediaResult =
				mediaType !== 'biz-cover-photo' &&
				!!result?.url &&
				!!result?.direct_path?.startsWith('/') &&
				!result.direct_path.startsWith('//')

			if (result && (isMediaResult || isCoverPhotoReceipt)) {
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
			lastError = new Boom('Media upload returned an invalid response', {
				statusCode: 502,
				data: { status: 502, hostname }
			})
			lastHostname = hostname
			logger.warn({ hostname }, `Invalid media upload response from ${hostname}`)
			if (!refreshedAfterInvalidResponse) {
				refreshedAfterInvalidResponse = true
				await refreshHosts(hostname, 'invalid')
			}
		}

		const status = uploadStatusOf(lastError)
		const lastData =
			lastError instanceof Boom && isRecord(lastError.data) ? (lastError.data as Record<string, unknown>) : undefined
		throw new Boom('Media upload failed on all hosts', {
			statusCode: status !== undefined && status >= 400 ? status : 500,
			data: {
				...(status !== undefined ? { status } : {}),
				...(lastHostname ? { hostname: lastHostname } : {}),
				...(typeof lastData?.reason === 'string' ? { reason: lastData.reason } : {}),
				...(uploadErrorCode(lastError) !== undefined ? { code: uploadErrorCode(lastError) } : {}),
				cause: lastError instanceof Error ? sanitizeUploadText(lastError.message) : undefined
			}
		})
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
	// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- the cast is required at runtime; eslint disagrees with tsc here
	MEDIA_RETRY_STATUS_MAP[code as proto.MediaRetryNotification.ResultType]

const MEDIA_RETRY_STATUS_MAP = {
	[proto.MediaRetryNotification.ResultType.SUCCESS]: 200,
	[proto.MediaRetryNotification.ResultType.DECRYPTION_ERROR]: 412,
	[proto.MediaRetryNotification.ResultType.NOT_FOUND]: 404,
	[proto.MediaRetryNotification.ResultType.GENERAL_ERROR]: 418
} as const
