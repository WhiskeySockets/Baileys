import { Boom } from '@hapi/boom'
import { execFile } from 'child_process'
import * as Crypto from 'crypto'
import { once } from 'events'
import { createReadStream, createWriteStream, promises as fs, WriteStream } from 'fs'
import type { IncomingMessage } from 'http'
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
import type { ILogger } from './logger'
import { getImageProcessingLibrary } from './media-image'

const getTmpFilesDirectory = () => tmpdir()

export const hkdfInfoKey = (type: MediaType) => {
	const override = MEDIA_HKDF_INFO_OVERRIDES[type]
	if (override) {
		return override
	}

	const hkdfInfo = MEDIA_HKDF_KEY_MAPPING[type]
	return `WhatsApp ${hkdfInfo} Keys`
}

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

/** generates all the keys required to encrypt/decrypt & sign a media message */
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
 * Same check as WA Web's WAWebWebp.isAnimatedWebp: a RIFF/WEBP file whose first
 * chunk is VP8X, with the animation bit (0x02) set in the VP8X flags byte.
 */
export const isAnimatedWebp = (buffer: Buffer) =>
	buffer.length >= WEBP_ANIMATION_HEADER_LENGTH &&
	buffer.toString('latin1', 0, 4) === 'RIFF' &&
	buffer.toString('latin1', 8, 12) === 'WEBP' &&
	buffer.toString('latin1', 12, 16) === 'VP8X' &&
	(buffer[20]! & 0x02) !== 0

/** Reads the WebP header of a file on disk and checks it with {@link isAnimatedWebp} */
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

export const encodeBase64EncodedStringForUpload = (b64: string) =>
	encodeURIComponent(b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/\=+$/, ''))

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

/** gets the SHA256 of the given media message */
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

/** the mimetype of an audio file from its headers, or undefined if it isn't one WhatsApp takes as audio */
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
  referenced from and modifying https://github.com/wppconnect-team/wa-js/blob/main/src/chat/functions/prepareAudioWaveform.ts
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

export const toReadable = (buffer: Buffer) => {
	const readable = new Readable({ read: () => {} })
	readable.push(buffer)
	readable.push(null)
	return readable
}

export const toBuffer = async (stream: Readable) => {
	const chunks: Buffer[] = []
	for await (const chunk of stream) {
		chunks.push(chunk)
	}

	stream.destroy()
	return Buffer.concat(chunks)
}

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

/** generates a thumbnail for a given media, if required */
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

const isFetchDispatcher = (agent: unknown): boolean =>
	typeof (agent as { dispatch?: unknown } | undefined)?.dispatch === 'function'

const getHttpStreamWithNodeHttp = async (
	url: string | URL,
	options: RequestInit & {
		agent: Agent
		isAllowedRedirect?: (url: URL) => boolean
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

		const httpModule = current.protocol === 'https:' ? await import('https') : await import('http')
		const res = await new Promise<IncomingMessage>((resolve, reject) => {
			let settled = false
			let responseRef: IncomingMessage | undefined
			const request = httpModule.request(
				current,
				{
					method: 'GET',
					headers: requestHeaders,
					agent,
					signal: options.signal ?? undefined
				},
				response => {
					settled = true
					responseRef = response
					response.on('close', () => {
						if (!response.complete) {
							request.destroy()
						}
					})
					resolve(response)
				}
			)

			request.on('error', err => {
				if (!settled) {
					settled = true
					reject(err)
				} else if (responseRef && !responseRef.destroyed) {
					responseRef.destroy(err)
				}
			})
			request.on('close', () => {
				if (!settled) {
					settled = true
					reject(new Boom('Media request closed without a response', { statusCode: 502 }))
				}
			})
			request.end()
		})

		const status = res.statusCode ?? 0
		const locationHeader = res.headers.location
		const location = Array.isArray(locationHeader) ? locationHeader[0] : locationHeader
		// only fetch's redirect statuses; a 304 with a Location is not a redirect
		if ([301, 302, 303, 307, 308].includes(status) && location) {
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

		return res
	}
}

export const getHttpStream = async (
	url: string | URL,
	options: RequestInit & {
		isStream?: true
		/** Node http/https Agent (e.g. SocksProxyAgent). Uses node:http(s) since native fetch only accepts undici dispatchers. */
		agent?: Agent
		/** when set, redirects are followed only to URLs this accepts; others throw */
		isAllowedRedirect?: (url: URL) => boolean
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

		response = await fetch(current.toString(), {
			dispatcher,
			method: 'GET',
			headers,
			signal: options.signal,
			redirect: isAllowedRedirect ? 'manual' : 'follow'
		})
		const location = response.headers.get('location')
		// only fetch's redirect statuses; a 304 with a Location is not a redirect
		if (!isAllowedRedirect || ![301, 302, 303, 307, 308].includes(response.status) || !location) {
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
	// Receivers verify each 64 KiB slice of iv + ciphertext + mac against
	// the sidecar, which lets them play video and audio before the whole
	// file has downloaded. Each entry covers its slice plus the 16 bytes
	// that follow it, matching WhatsApp Web.
	const sidecarHashes: Uint8Array[] = []
	let sidecarPending: Buffer = Buffer.alloc(0)
	let sidecarOffset = 0
	const feedSidecar = (buff: Uint8Array) => {
		if (mediaType !== 'video' && mediaType !== 'audio') {
			return
		}

		// Advance an offset over the buffered bytes instead of copying the
		// remainder after every slice: a Buffer input arrives as one chunk,
		// so copying per slice would be quadratic in the file size. Only the
		// sub-slice remainder is copied, when the next chunk is appended.
		const remainder = sidecarPending.subarray(sidecarOffset)
		if (remainder.length) {
			sidecarPending = Buffer.concat([remainder, buff])
		} else if (Buffer.isBuffer(buff)) {
			sidecarPending = buff
		} else {
			sidecarPending = Buffer.from(buff)
		}

		sidecarOffset = 0
		while (sidecarPending.length - sidecarOffset >= 65536 + 16) {
			sidecarHashes.push(
				Crypto.createHmac('sha256', macKey!)
					.update(sidecarPending.subarray(sidecarOffset, sidecarOffset + 65536 + 16))
					.digest()
					.subarray(0, 10)
			)
			sidecarOffset += 65536
		}
	}

	feedSidecar(iv)

	// Media sidecars let a recipient verify and render a prefix of the encrypted
	// file before the whole download finishes. Each entry is the first 10 bytes
	// of HMAC-SHA256(macKey, previousBlock || ciphertextSegment), where the
	// previous block is the IV for the first segment and the last ciphertext
	// block before the next segment after that.
	const SIDECAR_ENTRY_LENGTH = 10
	const startSidecarHmac = (previousBlock: Uint8Array) => Crypto.createHmac('sha256', macKey!).update(previousBlock)
	const finishSidecarHmac = (hmac: Crypto.Hmac) => hmac.digest().subarray(0, SIDECAR_ENTRY_LENGTH)

	// First-frame sidecar: animated stickers only. The first frame length comes
	// from the first ANMF chunk, located by walking the RIFF chunk headers so
	// optional chunks (for example ICCP) before ANIM do not hide it. Only the
	// current chunk header is buffered; payloads are skipped by counting.
	let firstFrameLength: number | undefined
	let firstFrameTarget = 0
	let firstFrameCaptured = 0
	let firstFrameHmac: Crypto.Hmac | undefined
	let firstFrameActive = mediaType === 'sticker'
	let firstFrameAnimated = false
	let firstFramePos = 0
	let firstFrameHeader = Buffer.alloc(0)
	let firstFrameSkip = 0
	let firstFrameRiffEnd = 0
	let firstFrameAnimSeen = false
	const firstFramePendingCipher: Buffer[] = []
	const feedFirstFrameCipher = (buff: Buffer) => {
		if (!firstFrameActive) {
			return
		}

		if (!firstFrameAnimated) {
			// animation is decided within the first 30 plaintext bytes, so only
			// the ciphertext produced from those can be waiting here
			firstFramePendingCipher.push(buff)
			return
		}

		firstFrameHmac ??= startSidecarHmac(iv)
		const limit = firstFrameLength ? Math.max(firstFrameTarget - firstFrameCaptured, 0) : buff.length
		const taken = buff.subarray(0, limit)
		firstFrameHmac.update(taken)
		firstFrameCaptured += taken.length
	}

	const firstFrameRiffEndOrInfinity = () => (firstFrameAnimated ? firstFrameRiffEnd : Number.POSITIVE_INFINITY)

	const feedFirstFramePlaintext = (buff: Buffer) => {
		let index = 0
		while (firstFrameActive && firstFramePos < firstFrameRiffEndOrInfinity() && index < buff.length) {
			if (firstFrameSkip > 0) {
				const taken = Math.min(firstFrameSkip, buff.length - index)
				firstFrameSkip -= taken
				index += taken
				firstFramePos += taken
				continue
			}

			// the RIFF header plus the fixed-size VP8X chunk is 30 bytes; every
			// chunk header after that is 8 bytes
			const needed = firstFrameAnimated ? 8 : 30
			const taken = Math.min(needed - firstFrameHeader.length, buff.length - index)
			firstFrameHeader = Buffer.concat([firstFrameHeader, buff.subarray(index, index + taken)])
			index += taken
			firstFramePos += taken
			if (firstFrameHeader.length < needed) {
				return
			}

			if (needed === 30) {
				// the declared RIFF size is the file extent; a size that does not
				// cover the VP8X chunk means the chunks after it cannot be trusted
				firstFrameRiffEnd = 8 + firstFrameHeader.readUInt32LE(4)
				if (
					!isAnimatedWebp(firstFrameHeader) ||
					firstFrameHeader.readUInt32LE(16) !== 10 ||
					firstFrameRiffEnd < firstFramePos
				) {
					firstFrameActive = false
					firstFramePendingCipher.length = 0
					return
				}

				firstFrameAnimated = true
				for (const pending of firstFramePendingCipher.splice(0)) {
					feedFirstFrameCipher(pending)
				}
			} else {
				const chunkSize = firstFrameHeader.readUInt32LE(4)
				const chunkEnd = firstFramePos + chunkSize + (chunkSize % 2)
				if (chunkEnd > firstFrameRiffEnd) {
					firstFrameActive = false
					return
				}

				const chunkType = firstFrameHeader.toString('latin1', 0, 4)
				if (chunkType === 'ANIM') {
					if (firstFrameAnimSeen || firstFrameLength || chunkSize !== 6) {
						firstFrameActive = false
						return
					}

					firstFrameAnimSeen = true
				} else if (chunkType === 'ANMF') {
					if (!firstFrameAnimSeen || chunkSize < 16) {
						firstFrameActive = false
						return
					}

					if (!firstFrameLength) {
						firstFrameLength = chunkEnd
						// the sidecar covers the IV plus the first frame padded to whole AES blocks
						firstFrameTarget = Math.ceil(firstFrameLength / AES_CHUNK_SIZE) * AES_CHUNK_SIZE
					}
				}

				firstFrameSkip = chunkSize + (chunkSize % 2)
			}

			firstFrameHeader = Buffer.alloc(0)
		}
	}

	// Scans sidecar: progressive JPEG images only. Scan boundaries are read from
	// the plaintext while it streams past; anything that is not a well-formed
	// progressive JPEG simply gets no sidecar.
	let scansValid = mediaType === 'image'
	let scansState: 'start' | 'entropy' | 'marker' | 'sizeHi' | 'sizeLo' | 'skip' = 'start'
	let scansPos = 0
	let scansSkip = 0
	let scansSizeHi = 0
	let scansSegmentMarker = 0
	let scansSegmentLength = 0
	let scansHeader = Buffer.alloc(0)
	let scansHeaderNeeded = 0
	let scansFrameComponents = 0
	let scansFrameComponentIds: number[] = []
	const scansCoefficientLevels = new Map<number, (number | undefined)[]>()
	let scansProgressive = false
	let scansFrameSeen = false
	let scansMarkerStart = 0
	let scansEntropyBytes = 0
	let scansInScan = false
	let scansEnded = false
	const scanLengths: number[] = []
	let scansPrevOffset = 0
	let scansAlignedEnd = 0
	const scansBoundaries: number[] = []
	let scansPendingBoundary: number | undefined
	const scansFail = () => {
		scansValid = false
		scansPendingBoundary = undefined
	}

	const validateScansHeader = () => {
		// frame headers carry the component count before the component ids,
		// scan headers start with it; both fix the segment length exactly
		const isScan = scansSegmentMarker === 0xda
		const components = isScan ? scansHeader[0]! : scansHeader[5]!
		const expectedLength = isScan ? 6 + components * 2 : 8 + components * 3
		if (components < 1 || components > 4 || scansSegmentLength !== expectedLength) {
			return false
		}

		if (!isScan) {
			const componentIds = Array.from({ length: components }, (_, index) => scansHeader[6 + index * 3]!)
			if (
				(scansHeader[0] !== 8 && scansHeader[0] !== 12) ||
				scansHeader.readUInt16BE(1) === 0 ||
				scansHeader.readUInt16BE(3) === 0 ||
				new Set(componentIds).size !== components ||
				componentIds.some((_, index) => {
					const sampling = scansHeader[7 + index * 3]!
					const horizontal = sampling >> 4
					const vertical = sampling & 0x0f
					return horizontal < 1 || horizontal > 4 || vertical < 1 || vertical > 4 || scansHeader[8 + index * 3]! > 3
				})
			) {
				return false
			}

			scansFrameComponents = components
			scansFrameComponentIds = componentIds
			for (const id of componentIds) {
				scansCoefficientLevels.set(
					id,
					Array.from({ length: 64 }, () => undefined)
				)
			}

			return true
		}

		// a DC scan covers coefficient 0 alone and may interleave components;
		// an AC scan covers a band above 0 for a single component
		const spectralStart = scansHeader[scansHeader.length - 3]!
		const spectralEnd = scansHeader[scansHeader.length - 2]!
		const approximation = scansHeader[scansHeader.length - 1]!
		const componentIds = Array.from({ length: components }, (_, index) => scansHeader[1 + index * 2]!)
		if (
			components > scansFrameComponents ||
			spectralStart > spectralEnd ||
			spectralEnd > 63 ||
			(spectralStart !== 0 && spectralEnd === 0) ||
			(spectralStart === 0 && spectralEnd !== 0) ||
			(spectralStart !== 0 && components !== 1) ||
			(approximation >> 4 !== 0 && (approximation & 0x0f) !== (approximation >> 4) - 1) ||
			(approximation & 0x0f) > 13 ||
			new Set(componentIds).size !== components ||
			componentIds.some((_, index) => {
				const tables = scansHeader[2 + index * 2]!
				return tables >> 4 > 3 || (tables & 0x0f) > 3
			}) ||
			!componentIds.every(id => scansFrameComponentIds.includes(id))
		) {
			return false
		}

		// an initial scan (Ah = 0) introduces its coefficients; a refinement
		// scan (Ah > 0) requires every coefficient it covers to already be at
		// bit position Ah from an earlier scan
		const approximationHigh = approximation >> 4
		const approximationLow = approximation & 0x0f
		// an AC scan is only valid after the component's initial DC scan
		if (spectralStart !== 0 && scansCoefficientLevels.get(componentIds[0]!)![0] === undefined) {
			return false
		}

		for (const id of componentIds) {
			const levels = scansCoefficientLevels.get(id)!
			for (let coefficient = spectralStart; coefficient <= spectralEnd; coefficient++) {
				const level = levels[coefficient]
				if (approximationHigh === 0 ? level !== undefined : level !== approximationHigh) {
					return false
				}
			}
		}

		for (const id of componentIds) {
			const levels = scansCoefficientLevels.get(id)!
			for (let coefficient = spectralStart; coefficient <= spectralEnd; coefficient++) {
				levels[coefficient] = approximationLow
			}
		}

		return true
	}

	const scansBoundary = (offset: number, isLast: boolean) => {
		if (offset <= scansPrevOffset) {
			scansFail()
			return
		}

		scanLengths.push(offset - scansPrevOffset)
		scansPrevOffset = offset
		if (isLast) {
			return
		}

		// distinct scan endpoints can round to the same AES block boundary;
		// that entry then covers an empty ciphertext segment
		scansAlignedEnd = Math.max(scansAlignedEnd, Math.ceil(offset / AES_CHUNK_SIZE) * AES_CHUNK_SIZE)
		scansBoundaries.push(scansAlignedEnd)
	}

	const feedScansPlaintext = (buff: Buffer) => {
		if (!scansValid) {
			return
		}

		let index = 0
		while (index < buff.length) {
			if (scansEnded) {
				// trailing bytes after EOI mean the scan lengths would not add up
				scansFail()
				return
			}

			if (scansState === 'skip') {
				const taken = Math.min(scansSkip, buff.length - index)
				if (scansHeader.length < scansHeaderNeeded) {
					const headerTaken = Math.min(scansHeaderNeeded - scansHeader.length, taken)
					scansHeader = Buffer.concat([scansHeader, buff.subarray(index, index + headerTaken)])
					if (scansHeader.length === scansHeaderNeeded && !validateScansHeader()) {
						scansFail()
						return
					}
				}

				scansSkip -= taken
				index += taken
				scansPos += taken
				if (scansSkip === 0) {
					scansState = 'entropy'
				}

				continue
			}

			if (scansState === 'entropy') {
				const found = buff.indexOf(0xff, index)
				if (!scansInScan && found !== index) {
					// between segments only marker syntax may appear
					scansFail()
					return
				}

				if (found === -1) {
					scansEntropyBytes += buff.length - index
					scansPos += buff.length - index
					return
				}

				if (scansInScan) {
					scansEntropyBytes += found - index
				}

				scansMarkerStart = scansPos + found - index
				scansPos += found - index + 1
				index = found + 1
				scansState = 'marker'
				continue
			}

			const byte = buff[index]!
			index += 1
			scansPos += 1
			if (scansState === 'start') {
				if (scansPos === 1 && byte !== 0xff) {
					scansFail()
					return
				}

				if (scansPos === 2) {
					if (byte !== 0xd8) {
						scansFail()
						return
					}

					scansState = 'entropy'
				}

				continue
			}

			if (scansState === 'marker') {
				if (byte === 0xff) {
					continue
				}

				if (byte === 0x00 || byte === 0x01 || (byte >= 0xd0 && byte <= 0xd7)) {
					if ((byte === 0x00 || (byte >= 0xd0 && byte <= 0xd7)) && !scansInScan) {
						scansFail()
						return
					}

					if (scansInScan) {
						scansEntropyBytes += scansPos - scansMarkerStart
					}

					scansState = 'entropy'

					continue
				}

				if (byte === 0xd9) {
					if (scansInScan && scansEntropyBytes === 0) {
						scansFail()
						return
					}

					// fill bytes and segments after the final scan belong to its
					// entry, which ends at the EOI marker itself
					if (scansInScan) {
						scansInScan = false
						scansBoundary(scansPos - 2, true)
					} else if (scansPendingBoundary !== undefined) {
						scansPendingBoundary = undefined
						scansBoundary(scansPos - 2, true)
					}

					scansEnded = true
					scansState = 'entropy'
					continue
				}

				if (byte === 0xd8 || byte < 0xc0) {
					// a second SOI, or a reserved marker without parameters
					scansFail()
					return
				}

				const progressiveMarker = byte === 0xc2 || byte === 0xc6 || byte === 0xca || byte === 0xce
				const nonProgressiveMarker =
					byte === 0xc0 ||
					byte === 0xc1 ||
					byte === 0xc3 ||
					byte === 0xc5 ||
					byte === 0xc7 ||
					byte === 0xc8 ||
					byte === 0xc9 ||
					byte === 0xcb ||
					byte === 0xcd ||
					byte === 0xcf
				if (!scansProgressive && nonProgressiveMarker) {
					scansFail()
					return
				}

				if (progressiveMarker || nonProgressiveMarker) {
					if (scansFrameSeen) {
						scansFail()
						return
					}

					scansFrameSeen = true
				}

				if (progressiveMarker) {
					scansProgressive = true
				}

				if (scansInScan) {
					if (scansEntropyBytes === 0) {
						scansFail()
						return
					}

					scansInScan = false
					if (byte === 0xda) {
						scansBoundary(scansMarkerStart, false)
					} else {
						// the scan ends here only if another scan follows
						scansPendingBoundary = scansMarkerStart
					}
				} else if (byte === 0xda && scansPendingBoundary !== undefined) {
					scansBoundary(scansPendingBoundary, false)
					scansPendingBoundary = undefined
				}

				if (!scansValid) {
					return
				}

				if (byte === 0xda) {
					if (!scansFrameSeen) {
						scansFail()
						return
					}

					scansInScan = true
					scansEntropyBytes = 0
				}

				scansSegmentMarker = byte
				scansState = 'sizeHi'

				continue
			}

			if (scansState === 'sizeHi') {
				scansSizeHi = byte
				scansState = 'sizeLo'
				continue
			}

			const segmentLength = scansSizeHi * 256 + byte
			const isFrameMarker =
				scansSegmentMarker >= 0xc0 &&
				scansSegmentMarker <= 0xcf &&
				scansSegmentMarker !== 0xc4 &&
				scansSegmentMarker !== 0xc8 &&
				scansSegmentMarker !== 0xcc
			if (
				segmentLength < 2 ||
				(isFrameMarker && (segmentLength < 11 || (segmentLength - 8) % 3 !== 0)) ||
				(scansSegmentMarker === 0xda && (segmentLength < 8 || segmentLength > 14 || segmentLength % 2 !== 0)) ||
				((scansSegmentMarker === 0xdc || scansSegmentMarker === 0xdd) && segmentLength !== 4) ||
				(scansSegmentMarker === 0xdf && segmentLength !== 3)
			) {
				scansFail()
				return
			}

			scansSegmentLength = segmentLength
			scansHeader = Buffer.alloc(0)
			// a frame header holds at most four components, so a longer segment
			// fails validation without being buffered whole
			scansHeaderNeeded = isFrameMarker
				? Math.min(scansSegmentLength - 2, 18)
				: scansSegmentMarker === 0xda
					? scansSegmentLength - 2
					: 0
			scansSkip = segmentLength - 2
			scansState = scansSkip > 0 ? 'skip' : 'entropy'
		}
	}

	// The sidecar is derived from the completed encrypted file, so eligibility
	// and entry values cannot depend on how the plaintext stream was chunked,
	// and memory stays bounded however large a segment between scans is.
	const finishScansSidecar = async () => {
		if (!scansValid || !scansProgressive || !scansEnded || scanLengths.length < 3) {
			return undefined
		}

		// the final entry covers the remaining ciphertext plus the MAC, so it is
		// validated in encrypted coordinates, not against the plaintext offset
		const totalEncrypted = fileLength + (AES_CHUNK_SIZE - (fileLength % AES_CHUNK_SIZE)) + SIDECAR_ENTRY_LENGTH
		if (
			scansPos !== fileLength ||
			totalEncrypted <= scansAlignedEnd ||
			scansBoundaries.length !== scanLengths.length - 1 ||
			scanLengths.some(length => length <= 0)
		) {
			return undefined
		}

		const entries: Buffer[] = []
		let boundaryIndex = 0
		let cipherPos = 0
		let previousBlock: Uint8Array = iv
		let lastBlock: Uint8Array = Buffer.alloc(0)
		let scansHmac = startSidecarHmac(previousBlock)
		try {
			for await (const chunk of createReadStream(encFilePath)) {
				const buff = chunk as Buffer
				let index = 0
				while (index < buff.length) {
					const boundary = scansBoundaries[boundaryIndex]
					const limit = boundary === undefined ? buff.length : Math.min(buff.length, index + boundary - cipherPos)
					if (limit <= index) {
						// coincident rounded boundaries: this entry covers an empty
						// segment and the previous block carries over unchanged
						entries.push(finishSidecarHmac(scansHmac))
						previousBlock = lastBlock
						scansHmac = startSidecarHmac(previousBlock)
						boundaryIndex += 1
						continue
					}

					const taken = buff.subarray(index, limit)
					scansHmac.update(taken)
					lastBlock =
						taken.length >= AES_CHUNK_SIZE
							? Buffer.from(taken.subarray(taken.length - AES_CHUNK_SIZE))
							: Buffer.concat([lastBlock, taken]).subarray(-AES_CHUNK_SIZE)
					cipherPos += taken.length
					index = limit
					if (boundary !== undefined && cipherPos === boundary) {
						entries.push(finishSidecarHmac(scansHmac))
						previousBlock = lastBlock
						scansHmac = startSidecarHmac(previousBlock)
						boundaryIndex += 1
					}
				}
			}
		} catch (err) {
			logger?.warn({ err }, 'failed computing scans sidecar')
			return undefined
		}

		if (cipherPos !== totalEncrypted || boundaryIndex < scansBoundaries.length) {
			return undefined
		}

		entries.push(finishSidecarHmac(scansHmac))
		if (entries.length !== scanLengths.length) {
			return undefined
		}

		return { scansSidecar: Buffer.concat(entries), scanLengths }
	}

	const onChunk = async (buff: Buffer) => {
		sha256Enc.update(buff)
		hmac.update(buff)
		feedFirstFrameCipher(buff)
		feedSidecar(buff)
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
			feedFirstFramePlaintext(data)
			feedScansPlaintext(data)
			await onChunk(aes.update(data))
		}
	}

	try {
		await Promise.race([encryptChunks(), fileFailed])
		await onChunk(aes.final())

		const mac = hmac.digest().slice(0, 10)
		feedFirstFrameCipher(mac)
		const firstFrameSidecar =
			firstFrameActive &&
			firstFrameLength &&
			fileLength === firstFrameRiffEnd &&
			firstFramePos === firstFrameRiffEnd &&
			firstFrameSkip === 0 &&
			firstFrameHeader.length === 0 &&
			fileLength >= Math.max(firstFrameLength, 67) &&
			firstFrameCaptured >= firstFrameTarget &&
			firstFrameHmac
				? finishSidecarHmac(firstFrameHmac)
				: undefined
		sha256Enc.update(mac)
		feedSidecar(mac)
		const sidecarRemainder = sidecarPending.subarray(sidecarOffset)
		if (sidecarRemainder.length > 16) {
			sidecarHashes.push(Crypto.createHmac('sha256', macKey!).update(sidecarRemainder).digest().subarray(0, 10))
		}

		const streamingSidecar = sidecarHashes.length ? Buffer.concat(sidecarHashes) : undefined

		const fileSha256 = sha256Plain.digest()
		const fileEncSha256 = sha256Enc.digest()

		encFileWriteStream.write(mac)
		files.forEach(file => file.end())
		stream.destroy()

		// Wait for write streams to fully flush to disk
		// This helps reduce memory pressure by allowing OS to release buffers
		await Promise.all(files.map(file => finished(file)))

		const scansDetails = await finishScansSidecar()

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
			firstFrameSidecar,
			firstFrameLength: firstFrameSidecar ? firstFrameLength : undefined,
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

export const DEF_MEDIA_HOST = 'mmg.whatsapp.net'

const AES_CHUNK_SIZE = 16

const toSmallestChunkSize = (num: number) => {
	return Math.floor(num / AES_CHUNK_SIZE) * AES_CHUNK_SIZE
}

export type MediaDownloadOptions = {
	startByte?: number
	endByte?: number
	options?: RequestInit
	/** Optional Node http/https Agent (e.g. SocksProxyAgent) for downloading media. */
	agent?: Agent
	/** Optional media host override; falls back to DEF_MEDIA_HOST when not provided. */
	host?: string
}

const invalidMediaUrl = (message: string) => new Boom(message, { statusCode: 400 })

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

/** Whether a host may serve WhatsApp media. Only WhatsApp's own domain is accepted. */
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

export const downloadContentFromMessage = async (
	{ mediaKey, directPath, url }: DownloadableMessage,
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

	const keys = await getMediaKeys(mediaKey, type)

	return downloadEncryptedContent(downloadUrl, keys, opts)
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
 * */
export const downloadEncryptedContent = async (
	downloadUrl: string,
	{ cipherKey, iv, macKey }: MediaDecryptionKeyInfo,
	{ startByte, endByte, options, agent }: MediaDownloadOptions = {}
) => {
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

	// download the message. Redirects must stay on the same host or a WhatsApp media
	// host, so a redirect can't take the download somewhere the URL check refused.
	const initialHost = new URL(downloadUrl).host
	const fetched = await getHttpStream(downloadUrl, {
		...(options || {}),
		...(agent ? { agent } : {}),
		headers,
		isAllowedRedirect: next =>
			next.protocol === 'https:' &&
			!next.username &&
			!next.password &&
			(next.host === initialHost || (!next.port && isWhatsAppMediaHost(next.hostname)))
	})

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

const isNodeRuntime = (): boolean => {
	return (
		typeof process !== 'undefined' &&
		process.versions?.node !== null &&
		typeof process.versions.bun === 'undefined' &&
		typeof (globalThis as any).Deno === 'undefined'
	)
}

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

export type UploadParams = {
	url: string
	filePath: string
	headers: Record<string, string>
	timeoutMs?: number
	agent?: Agent
}

// A node socket timeout fires after this long without network activity, so it ends an upload
// to a host that went silent but not a large upload that is still moving. Without it a stalled
// host kept sendMessage pending forever and the next host was never tried.
const DEFAULT_UPLOAD_IDLE_TIMEOUT_MS = 60_000

export const uploadWithNodeHttp = async (
	{ url, filePath, headers, timeoutMs = DEFAULT_UPLOAD_IDLE_TIMEOUT_MS, agent }: UploadParams,
	redirectCount = 0
): Promise<MediaUploadResult | undefined> => {
	if (redirectCount > 5) {
		throw new Error('Too many redirects')
	}

	const parsedUrl = new URL(url)
	const httpModule = parsedUrl.protocol === 'https:' ? await import('https') : await import('http')

	// Get file size for Content-Length header (required for Node.js streaming)
	const fileStats = await fs.stat(filePath)
	const fileSize = fileStats.size

	return new Promise((resolve, reject) => {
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
				// Handle redirects (3xx)
				if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
					res.resume() // Consume response to free resources
					const newUrl = new URL(res.headers.location, url).toString()
					resolve(
						uploadWithNodeHttp(
							{
								url: newUrl,
								filePath,
								headers: toHeaderRecord(headersForRedirect(headers, url, newUrl)),
								timeoutMs,
								agent
							},
							redirectCount + 1
						)
					)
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

		req.on('error', reject)
		req.on('timeout', () => {
			req.destroy()
			reject(new Error('Upload timeout'))
		})

		const stream = createReadStream(filePath)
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

const uploadWithFetch = async ({
	url,
	filePath,
	headers,
	timeoutMs,
	agent
}: UploadParams): Promise<MediaUploadResult | undefined> => {
	// Convert Node.js Readable to Web ReadableStream
	const nodeStream = createReadStream(filePath)
	const webStream = Readable.toWeb(nodeStream) as ReadableStream
	const dispatcher = isFetchDispatcher(agent) ? agent : undefined

	const response = await fetch(url, {
		...(dispatcher ? { dispatcher } : {}),
		method: 'POST',
		body: webStream,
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
 * ## Why we have two upload implementations:
 *
 * Node.js's native `fetch` (powered by undici) has a known bug where it buffers
 * the entire request body in memory before sending, even when using streams.
 * This causes memory issues with large files (e.g., 1GB file = 1GB+ memory usage).
 * See: https://github.com/nodejs/undici/issues/4058
 *
 * Other runtimes (Bun, Deno, browsers) correctly stream the request body without
 * buffering, so we can use the web-standard Fetch API there — unless a generic
 * https Agent (e.g. a proxy agent passed as `fetchAgent`) is set. fetch can't use
 * those, so the upload would silently skip the proxy; node:https honors them.
 *
 * ## Future considerations:
 * Once the undici bug is fixed, we can simplify this to use only the Fetch API
 * across all runtimes. Monitor the GitHub issue for updates.
 */
const uploadMedia = async (params: UploadParams, logger?: ILogger): Promise<MediaUploadResult | undefined> => {
	const hasHttpsAgent = !!params.agent && !isFetchDispatcher(params.agent)
	if (isNodeRuntime() || hasHttpsAgent) {
		logger?.debug({ hasHttpsAgent }, 'Using Node.js https module for upload')
		return uploadWithNodeHttp(params)
	} else {
		logger?.debug('Using web-standard Fetch API for upload')
		return uploadWithFetch(params)
	}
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

export const getWAUploadToServer = (
	{ customUploadHosts, fetchAgent, logger, options }: SocketConfig,
	refreshMediaConn: (force: boolean) => Promise<MediaConnInfo>
): WAMediaUploadFunction => {
	return async (filePath, { mediaType, fileEncSha256B64, timeoutMs, newsletter }) => {
		// send a query JSON to obtain the url & auth token to upload our media
		let uploadInfo = await refreshMediaConn(false)

		let urls: Awaited<ReturnType<WAMediaUploadFunction>> | undefined
		const hosts = [...customUploadHosts, ...uploadInfo.hosts]
		const mediaPath = (newsletter ? NEWSLETTER_MEDIA_PATHS[mediaType] : undefined) ?? MEDIA_PATH_MAP[mediaType]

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

		for (const { hostname } of hosts) {
			logger.debug(`uploading to "${hostname}"`)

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
						agent: fetchAgent
					},
					logger
				)

				if (result?.url || result?.direct_path) {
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
				logger.warn(
					{ trace: error?.stack, uploadResult: result },
					`Error in uploading to ${hostname} ${isLast ? '' : ', retrying...'}`
				)
			}
		}

		if (!urls) {
			throw new Boom('Media upload failed on all hosts', { statusCode: 500 })
		}

		return urls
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
 * Generate a binary node that will request the phone to re-upload the media & return the newly uploaded URL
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

export const decryptMediaRetryData = (
	{ ciphertext, iv }: { ciphertext: Uint8Array; iv: Uint8Array },
	mediaKey: Uint8Array | string,
	msgId: string
) => {
	const retryKey = getMediaRetryKey(mediaKey)
	const plaintext = aesDecryptGCM(ciphertext, retryKey, iv, Buffer.from(msgId))
	return proto.MediaRetryNotification.decode(plaintext)
}

export const getStatusCodeForMediaRetry = (code: number) =>
	// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- the cast is required at runtime; eslint disagrees with tsc here
	MEDIA_RETRY_STATUS_MAP[code as proto.MediaRetryNotification.ResultType]

const MEDIA_RETRY_STATUS_MAP = {
	[proto.MediaRetryNotification.ResultType.SUCCESS]: 200,
	[proto.MediaRetryNotification.ResultType.DECRYPTION_ERROR]: 412,
	[proto.MediaRetryNotification.ResultType.NOT_FOUND]: 404,
	[proto.MediaRetryNotification.ResultType.GENERAL_ERROR]: 418
} as const
