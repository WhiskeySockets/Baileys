import { Boom } from '@hapi/boom'
import { execFile } from 'child_process'
import { once } from 'events'
import { createWriteStream, promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Readable } from 'stream'
import { pipeline } from 'stream/promises'
import { fileURLToPath } from 'url'
import type { WAMediaUpload } from '../Types'
import {
	bufferSource,
	type ByteSource,
	fileSource,
	OGG_MAX_PAGE_SIZE,
	oggCrc,
	type OggPage,
	parseOggPage
} from './audio-duration'
import { generateMessageIDV2 } from './generics'
import type { ILogger } from './logger'
import { readChunks, type ReadOptions } from './media-stream'

/**
 * How a file differs from the voice notes of WhatsApp's phone apps:
 *
 * - `not-ogg-opus`: it is another kind of audio, such as MP3, M4A or WebM.
 * - `not-mono`: it has more than one channel.
 * - `not-16khz`: its audio is encoded for a sample rate above 16 kHz. WhatsApp records at 16 kHz.
 * - `single-frame-packets`: its first Opus packet holds one frame, as `ffmpeg` and WhatsApp Web write them. The phone
 *   apps put several in a packet, and iPhones were reported to refuse files from `ffmpeg` for this.
 * - `damaged`: it is Ogg Opus, but no intact audio was found in it.
 */
export type VoiceNoteIssue = 'not-ogg-opus' | 'not-mono' | 'not-16khz' | 'single-frame-packets' | 'damaged'

/** the Opus packets that end or go on in one Ogg page, as slices of `data` */
const splitOggPage = (data: Buffer, page: OggPage) => {
	const packets: { data: Buffer; isComplete: boolean }[] = []
	let start = page.payloadStart
	let end = start
	for (const lacing of data.subarray(page.lacingStart, page.payloadStart)) {
		end += lacing
		// a packet ends with the first segment shorter than 255 bytes
		if (lacing < 255) {
			packets.push({ data: data.subarray(start, end), isComplete: true })
			start = end
		}
	}

	if (end > start) {
		packets.push({ data: data.subarray(start, end), isComplete: false })
	}

	return packets
}

const isOpusHead = (packet: Buffer) => packet.length >= 19 && packet.toString('latin1', 0, 8) === 'OpusHead'

/** Reads where an Ogg page has its packets, without its payload */
const readOggHeader = async (source: ByteSource, offset: number) => {
	const data = await source.read(offset, 27 + 255)
	const lacing = data.subarray(27, 27 + (data[26] ?? 0))
	if (data.toString('latin1', 0, 5) !== 'OggS\0' || data.length < 27 + lacing.length || lacing.length !== data[26]) {
		return undefined
	}

	const payloadStart = offset + 27 + lacing.length
	const size = lacing.reduce((sum, length) => sum + length, 0)
	return { serial: data.readUInt32LE(14), lacing, payloadStart, end: payloadStart + size }
}

/** The first page, with the issues that are seen from the Opus header alone */
const findHeaderIssues = async (source: ByteSource) => {
	const page = await readOggHeader(source, 0)
	const opusHead = page && (await source.read(page.payloadStart, Math.min(19, page.end - page.payloadStart)))
	if (!opusHead || !isOpusHead(opusHead)) {
		return { issues: ['not-ogg-opus'] as VoiceNoteIssue[] }
	}

	return { page, issues: (opusHead[9] === 1 ? [] : ['not-mono']) as VoiceNoteIssue[] }
}

/** the tags can hold a picture, which goes over many pages of up to 64 KB */
const MAX_HEADER_PAGES = 1024

/** Where the first audio packet starts in a page. `packetsLeft` counts the packets before it that have not ended */
const findAudio = (lacing: Buffer, packetsLeft: number) => {
	let start = 0
	let end = 0
	for (const length of lacing) {
		end += length
		if (packetsLeft === 0 && end > start) {
			return { start, packetsLeft }
		}

		if (length < 255) {
			packetsLeft = Math.max(0, packetsLeft - 1)
			start = end
		}
	}

	return { start: undefined, packetsLeft }
}

/** Finds all issues, up to those of the first audio packet. The payload of the tags is not read */
const findIssues = async (source: ByteSource): Promise<VoiceNoteIssue[]> => {
	const { page: first, issues } = await findHeaderIssues(source)
	if (!first) {
		return issues
	}

	// the second packet has the tags, the audio starts with the third
	let packetsLeft = 1
	let offset = first.end
	for (let i = 0; i < MAX_HEADER_PAGES; i++) {
		const page = await readOggHeader(source, offset)
		if (!page) {
			break
		}

		if (page.serial === first.serial) {
			const audio = findAudio(page.lacing, packetsLeft)
			if (audio.start !== undefined) {
				const data = await source.read(offset, page.end - offset)
				if (!parseOggPage(data, 0, true)) {
					break
				}

				// the first byte of a packet says how it is encoded (RFC 6716, section 3.1)
				const toc = data[page.payloadStart - offset + audio.start]!
				const config = toc >> 3
				// 12 to 15 and 24 to 31 are the modes for 24 and 48 kHz
				if (config >= 24 || (config >= 12 && config < 16)) {
					issues.push('not-16khz')
				}

				if ((toc & 3) === 0) {
					issues.push('single-frame-packets')
				}

				return issues
			}

			packetsLeft = audio.packetsLeft
		}

		offset = page.end
	}

	return [...issues, 'damaged']
}

/** The path of media that is a file on this computer */
const localPathOf = (media: WAMediaUpload) => {
	if (Buffer.isBuffer(media) || 'stream' in media) {
		return undefined
	}

	if (typeof media.url === 'string') {
		return /^(data:|https?:\/\/)/.test(media.url) ? undefined : media.url
	}

	return media.url.protocol === 'file:' ? fileURLToPath(media.url) : undefined
}

const withFile = async <T>(path: string, read: (source: ByteSource) => Promise<T>) => {
	const file = await fs.open(path, 'r')
	try {
		return await read(await fileSource(file))
	} finally {
		await file.close()
	}
}

/**
 * Tells how a file differs from the voice notes of WhatsApp's phone apps. Reads it only up to the first audio.
 *
 * @param audio - the bytes of the file, or its path
 * @returns the differences. Empty if none were found, which doesn't prove that the rest of the file is intact
 * @example
 * ```ts
 * const issues = await getVoiceNoteIssues('./hello.mp3') // ['not-ogg-opus']
 * ```
 */
export const getVoiceNoteIssues = async (audio: Buffer | string): Promise<VoiceNoteIssue[]> =>
	typeof audio === 'string' ? withFile(audio, findIssues) : findIssues(bufferSource(audio))

/** Gives the chunks that were already read, then the rest */
async function* replay(read: Buffer[], rest: AsyncGenerator<Buffer>) {
	try {
		yield* read
		yield* rest
	} finally {
		// closes the source if nobody reads to the end
		await rest.return(undefined)
	}
}

/** most of a stream that is kept in memory to look at its start */
const MAX_INSPECTED_BYTES = 1024 * 1024

/** Random access to the start of a stream. Keeps what was read, so that it can be sent afterwards */
const streamSource = (chunks: AsyncGenerator<Buffer>) => {
	const read: Buffer[] = []
	let length = 0
	const state = { read, isOverLimit: false }
	const source: ByteSource = {
		size: Infinity,
		read: async (offset, size) => {
			while (length < offset + size) {
				if (offset + size > MAX_INSPECTED_BYTES) {
					state.isOverLimit = true
					break
				}

				const next = await chunks.next()
				if (next.done) {
					break
				}

				read.push(next.value)
				length += next.value.length
			}

			const parts: Buffer[] = []
			let start = 0
			for (const chunk of read) {
				if (start < offset + size && start + chunk.length > offset) {
					parts.push(chunk.subarray(Math.max(0, offset - start), offset + size - start))
				}

				start += chunk.length
			}

			return parts.length === 1 ? parts[0]! : Buffer.concat(parts)
		}
	}
	return { source, state }
}

/**
 * Looks at the start of the audio. A stream or download can be read only once, so it comes back as a new stream.
 * Without `issues`, the audio starts too far into a stream to look at it. A stream that is not read afterwards has
 * to be closed with `close`.
 */
const inspect = async (
	media: WAMediaUpload,
	find: (source: ByteSource) => Promise<VoiceNoteIssue[]>,
	opts?: ReadOptions
): Promise<{ media: WAMediaUpload; issues?: VoiceNoteIssue[]; close?: () => Promise<unknown> }> => {
	if (Buffer.isBuffer(media)) {
		return { media, issues: await find(bufferSource(media)) }
	}

	const path = localPathOf(media)
	if (path !== undefined) {
		return { media, issues: await withFile(path, find) }
	}

	const chunks = readChunks(media, opts)
	const { source, state } = streamSource(chunks)
	const issues = await find(source)
	return {
		media: { stream: Readable.from(replay(state.read, chunks), { objectMode: false }) },
		issues: state.isOverLimit ? undefined : issues,
		close: () => chunks.return(undefined)
	}
}

// ---------------------------------------------------------------- packets with several frames

const OUTPUT_CHUNK_SIZE = 64 * 1024

/** how much audio one packet holds: 3 frames of 20 ms, as in the voice notes of WhatsApp's phone apps */
const PACKET_SAMPLES = 60 * 48

/** samples of one Opus frame at 48 kHz, from the first byte of its packet (RFC 6716, section 3.1) */
const frameSamplesOf = (toc: number) => {
	const config = toc >> 3
	if (config < 12) {
		return [480, 960, 1920, 2880][config % 4]!
	}

	return config < 16 ? [480, 960][config % 2]! : [120, 240, 480, 960][config % 4]!
}

const samplesOf = (packet: Buffer) => {
	const code = packet[0]! & 3
	return frameSamplesOf(packet[0]!) * (code === 0 ? 1 : code === 3 ? (packet[1] ?? 0) & 63 : 2)
}

/** The length of a frame, as it stands in a packet (RFC 6716, section 3.2.1) */
const encodeFrameLength = (length: number) => {
	if (length < 252) {
		return [length]
	}

	const first = 252 + (length & 3)
	return [first, (length - first) >> 2]
}

/** Puts frames of the same kind into one packet with a variable number of them (RFC 6716, section 3.2.5) */
const joinFrames = (toc: number, frames: Buffer[]) =>
	Buffer.concat([
		Buffer.from([
			toc | 3,
			0x80 | frames.length,
			...frames.slice(0, -1).flatMap(({ length }) => encodeFrameLength(length))
		]),
		...frames
	])

const OGG_CONTINUED_PAGE = 0x01
const OGG_FIRST_PAGE = 0x02
const OGG_LAST_PAGE = 0x04
/** the number of the stream. There is only one in the file, so any will do */
const OGG_SERIAL = 1

/** Writes a page with one packet (RFC 3533) */
const writeOggPage = (packet: Buffer, sequence: number, granule: number, flags: number) => {
	const segments = Math.floor(packet.length / 255) + 1
	const page = Buffer.alloc(27 + segments + packet.length, 255)
	page.write('OggS', 0, 'latin1')
	page[4] = 0
	page[5] = flags
	page.writeBigInt64LE(BigInt(granule), 6)
	page.writeUInt32LE(OGG_SERIAL, 14)
	page.writeUInt32LE(sequence, 18)
	page[26] = segments
	page[26 + segments] = packet.length % 255
	packet.copy(page, 27 + segments)
	page.writeUInt32LE(oggCrc(page), 22)
	return page
}

const damaged = (reason = 'its Ogg pages could not be read') =>
	new Boom(`The voice note is damaged: ${reason}`, { statusCode: 400 })

/** most bytes a frame can have (RFC 6716, section 3.2.1), and a packet that has to fit in one page */
const MAX_FRAME_SIZE = 1275
const MAX_PACKET_SIZE = 254 * 255
/** the longest audio a packet can hold: 120 ms */
const MAX_PACKET_SAMPLES = 120 * 48

type OpusPacket = {
	packet: Buffer
	/** 0 for the Opus header, 1 for the tags, and then the audio */
	index: number
	/** the position of the page, on the last packet that ends in it: how many samples there are up to here */
	position?: number
	/** whether the stream ends with this packet */
	isLast: boolean
}

/** Puts the packets of an Ogg Opus stream together, page by page. Throws if a page is missing */
const createPacketReader = () => {
	let serial: number | undefined
	let index = 0
	/** the packet that goes on in the next page */
	let open: { parts: Buffer[]; size: number } | undefined
	/** the number of the last page of this stream */
	let lastPage: number | undefined

	/** Checks that the page goes on where the last one ended. A page of any other stream is not the audio */
	const isNextPage = (page: OggPage, firstPacket: Buffer | undefined, isContinued: boolean, number: number) => {
		// files put one after the other have a header each
		if (firstPacket && isOpusHead(firstPacket) && !isContinued) {
			if (open) {
				throw damaged('a packet has no end')
			}

			serial = page.serial
			index = 0
			lastPage = undefined
		}

		if (page.serial !== serial) {
			return false
		}

		if ((open && !isContinued) || (lastPage !== undefined && number !== lastPage + 1)) {
			throw damaged('a page is missing')
		}

		lastPage = number

		return true
	}

	const readPage = (data: Buffer, offset: number, page: OggPage) => {
		const flags = data[offset + 5]!
		const number = data.readUInt32LE(offset + 18)
		const parts = splitOggPage(data, page)
		const packets: OpusPacket[] = []
		if (!isNextPage(page, parts[0]?.data, !!(flags & OGG_CONTINUED_PAGE), number)) {
			return packets
		}

		for (const part of parts) {
			const isTags = index === 1
			const size = (open?.size ?? 0) + part.data.length
			if (!isTags && size > MAX_PACKET_SIZE) {
				throw damaged('a packet is too large')
			}

			if (part.isComplete) {
				const packet = open ? Buffer.concat([...open.parts, part.data]) : part.data
				packets.push({ packet: isTags ? Buffer.alloc(0) : packet, index: index++, isLast: false })
				open = undefined
				continue
			}

			open ??= { parts: [], size: 0 }
			open.size = size
			if (!isTags) {
				// a copy, so that a few bytes don't keep a whole chunk in memory
				open.parts.push(Buffer.from(part.data))
			}
		}

		const last = packets.at(-1)
		if (last) {
			last.position = page.granule
			last.isLast = !!(flags & OGG_LAST_PAGE)
		}

		return packets
	}

	return { readPage, isInPacket: () => !!open }
}

/** Reads the packets of an Ogg Opus stream, and throws if a page is damaged or missing. The tags come out empty */
async function* readOpusPackets(chunks: AsyncIterable<Buffer>) {
	const reader = createPacketReader()
	let data: Buffer = Buffer.alloc(0)
	for await (const chunk of chunks) {
		data = data.length ? Buffer.concat([data, chunk]) : chunk
		let offset = 0
		for (let page = parseOggPage(data, 0, true); page; page = parseOggPage(data, offset, true)) {
			yield* reader.readPage(data, offset, page)
			offset = page.end
		}

		data = data.subarray(offset)
		if (data.length >= OGG_MAX_PAGE_SIZE || (data.length >= 4 && data.toString('latin1', 0, 4) !== 'OggS')) {
			throw damaged()
		}
	}

	if (data.length || reader.isInPacket()) {
		throw damaged('it is cut short')
	}
}

/** the tags of WA Web's voice notes: the name of the recorder and no comments (WAOpusRecorderEncoder) */
const OPUS_TAGS = Buffer.from('OpusTags\x08\0\0\0Recorder\0\0\0\0', 'latin1')

/**
 * Rewrites an Ogg Opus stream so that its packets hold several frames. The audio is not encoded again, and
 * samples the file cuts off its end stay cut off.
 * This is the layout that was reported to play on an iPhone in WhiskeySockets/Baileys#2648: 60 ms in a
 * packet, a packet in a page, and positions that count on from the pre-skip, as WA Web's do.
 *
 * @throws `Boom` 400 if the stream is damaged, cut short or holds no audio
 */
export async function* joinOpusFrames(chunks: AsyncIterable<Buffer>) {
	let sequence = 0
	let granule = 0
	/** pages are given out together, as one of 60 ms has only about 150 bytes */
	let pages: Buffer[] = []
	let size = 0
	const write = (packet: Buffer, flags: number) => {
		const page = writeOggPage(packet, sequence++, granule, flags)
		pages.push(page)
		size += page.length
	}

	/** samples that were read, the position of the first one, and how many the file cuts off at its end */
	let samples = 0
	let firstPosition: number | undefined
	let trimmed = 0

	/** the last packet needs a mark, so each one waits here until there is another */
	let waiting: Buffer | undefined
	const push = (packet?: Buffer) => {
		if (waiting) {
			// the position of the last page says how much of its audio is played (RFC 7845, section 4.4)
			granule += Math.max(0, samplesOf(waiting) - (packet ? 0 : trimmed))
			write(waiting, packet ? 0 : OGG_LAST_PAGE)
		}

		waiting = packet
	}

	let toc = 0
	let frames: Buffer[] = []
	const pushFrames = () => {
		if (frames.length) {
			push(joinFrames(toc, frames))
			frames = []
		}
	}

	for await (const { packet, index, position, isLast } of readOpusPackets(chunks)) {
		if (index < 2) {
			samples = 0
			firstPosition = undefined
			trimmed = 0
			// a file that was put after another one goes on with the headers of the first
			if (index === 0 && sequence === 0) {
				write(packet, OGG_FIRST_PAGE)
				write(OPUS_TAGS, 0)
				granule = packet.readUInt16LE(10)
			}

			continue
		}

		if (!packet.length) {
			continue
		}

		const isSingleFrame = (packet[0]! & 3) === 0
		if (packet.length > (isSingleFrame ? MAX_FRAME_SIZE + 1 : MAX_PACKET_SIZE)) {
			throw damaged('a packet is too large')
		}

		const packetSamples = samplesOf(packet)
		if (!packetSamples || packetSamples > MAX_PACKET_SAMPLES) {
			throw damaged('a packet has no valid length')
		}

		samples += packetSamples
		if (position !== undefined) {
			firstPosition ??= Math.max(0, position - samples)
			trimmed = isLast ? Math.max(0, firstPosition + samples - position) : 0
		}

		if (!isSingleFrame || packet[0] !== toc) {
			pushFrames()
		}

		if (isSingleFrame) {
			toc = packet[0]!
			frames.push(packet.subarray(1))
			// at least two, as 120 ms still fit in a packet
			if (frames.length >= Math.max(2, Math.floor(PACKET_SAMPLES / frameSamplesOf(toc)))) {
				pushFrames()
			}
		} else {
			push(packet)
		}

		if (size >= OUTPUT_CHUNK_SIZE) {
			yield Buffer.concat(pages)
			pages = []
			size = 0
		}
	}

	pushFrames()
	if (!waiting) {
		throw damaged('it holds no audio')
	}

	push()
	yield Buffer.concat(pages)
}

// ---------------------------------------------------------------- conversion

/** the formats ffmpeg may read. Others, like playlists, can make it open more files than the one it is given */
const FFMPEG_FORMATS =
	'aac,ac3,aiff,amr,amrnb,amrwb,asf,avi,caf,flac,matroska,webm,mov,mp4,m4a,3gp,3g2,mj2,mp3,mpegts,ogg,wav,w64'

/** How ffmpeg encodes audio to Ogg Opus, and how long it may take */
export type OpusEncoding = {
	/** what the audio is called in errors, for example `'voice note'` */
	label: string
	channels: number
	sampleRate: number
	bitrate: string
	application: 'voip' | 'audio'
	maxOutputBytes: number
	timeoutMs: number
}

/** WA Web's recorder: speech, mono, 16 kHz, 16 kbit/s (WAPttComposerOpusRecorder) */
const VOICE_NOTE_ENCODING: OpusEncoding = {
	label: 'voice note',
	channels: 1,
	sampleRate: 16000,
	bitrate: '16k',
	// a voice note of 16 kbit/s and this size plays for more than 8 hours
	application: 'voip',
	maxOutputBytes: 64 * 1024 * 1024,
	// an hour of audio takes about a minute on a busy computer, so ffmpeg is most likely stuck if it needs this long
	timeoutMs: 10 * 60_000
}

const runFfmpeg = (path: string, signal: AbortSignal | null | undefined, encoding: OpusEncoding) =>
	new Promise<Buffer>((resolve, reject) => {
		signal?.throwIfAborted()
		const args = [
			['-v', 'error', '-nostdin'],
			['-protocol_whitelist', 'file', '-format_whitelist', FFMPEG_FORMATS, '-i', `file:${path}`],
			['-map', '0:a:0', '-map_metadata', '-1', '-ac', String(encoding.channels), '-ar', String(encoding.sampleRate)],
			['-c:a', 'libopus', '-b:a', encoding.bitrate, '-application', encoding.application, '-f', 'ogg', 'pipe:1']
		].flat()
		const options = {
			encoding: 'buffer',
			maxBuffer: encoding.maxOutputBytes,
			timeout: encoding.timeoutMs,
			killSignal: 'SIGKILL'
		} as const
		// execFile reports an abort before the process has ended, and Windows can't delete a file that is still open.
		// After a kill it calls back once the process is gone.
		const kill = () => child.kill('SIGKILL')
		const child = execFile('ffmpeg', args, options, (error, stdout, stderr) => {
			signal?.removeEventListener('abort', kill)
			if (signal?.aborted) {
				reject(signal.reason)
			} else if (!error) {
				resolve(stdout)
			} else if (error.code === 'ENOENT') {
				reject(new Boom(`Converting a ${encoding.label} needs ffmpeg, which was not found`, { statusCode: 500 }))
			} else if (error.killed && error.signal === 'SIGKILL' && !error.code) {
				reject(new Boom(`ffmpeg took too long to convert the ${encoding.label}`, { statusCode: 408 }))
			} else {
				reject(
					new Boom(`ffmpeg could not convert the ${encoding.label}`, {
						statusCode: 400,
						data: { stderr: stderr.toString().slice(-1000) }
					})
				)
			}
		})
		signal?.addEventListener('abort', kill, { once: true })
	})

/** Encodes audio to Ogg Opus with ffmpeg, which has to be installed */
export const encodeOpus = async (media: WAMediaUpload, encoding: OpusEncoding, opts?: ReadOptions) => {
	const localPath = localPathOf(media)
	if (localPath !== undefined) {
		return runFfmpeg(localPath, opts?.signal, encoding)
	}

	// ffmpeg has to jump around in some files, like M4A, and can't do that in a pipe
	const path = join(tmpdir(), encoding.label.replace(/ /g, '-') + generateMessageIDV2())
	const file = createWriteStream(path, { mode: 0o600 })
	try {
		// readChunks ends the source when the signal is aborted, and so the pipeline
		await pipeline(readChunks(media, opts), file)
		return await runFfmpeg(path, opts?.signal, encoding)
	} finally {
		// a file that is still being opened would appear again after its removal
		if (!file.closed) {
			await once(file, 'close').catch(() => {})
		}

		await fs.unlink(path).catch(() => {})
	}
}

/** the levels at which a logger drops warnings */
const LEVELS_WITHOUT_WARNINGS = new Set(['error', 'fatal', 'silent'])

/**
 * Gets audio ready to be sent as a voice note.
 *
 * Without `convert` it only reads the first page, to warn about audio that isn't mono Ogg Opus. With it, audio that needs no
 * change still goes through as it is. Ogg Opus that only needs other packets is rewritten while it is
 * read, and everything else is encoded with ffmpeg.
 *
 * @returns the audio to send. A stream or download comes back as a new stream, as part of it was read
 */
export const prepareVoiceNote = async (
	media: WAMediaUpload,
	{ convert, logger, opts }: { convert?: boolean; logger?: ILogger; opts?: ReadOptions }
): Promise<WAMediaUpload> => {
	if (!convert) {
		if (!logger || LEVELS_WITHOUT_WARNINGS.has(logger.level)) {
			return media
		}

		// WA Web's own voice notes have one frame in a packet, and 16 kHz is a matter of iPhones only
		const { media: unchanged, issues } = await inspect(
			media,
			async source => (await findHeaderIssues(source)).issues,
			opts
		)
		if (issues?.length) {
			logger.warn(
				{ issues },
				'this voice note may not play on every phone: it is not mono Ogg Opus. Convert it first, or set convertAudio'
			)
		}

		return unchanged
	}

	const { media: source, issues, close } = await inspect(media, findIssues, opts)
	if (issues?.includes('damaged')) {
		await close?.()
		throw damaged('it holds no intact audio')
	}

	if (issues && !issues.length) {
		return source
	}

	logger?.debug({ issues }, 'converting voice note')
	const needsEncoding = !issues || issues.some(issue => issue !== 'single-frame-packets')
	const audio = needsEncoding ? await encodeOpus(source, VOICE_NOTE_ENCODING, opts) : source
	const chunks = joinOpusFrames(readChunks(audio, opts))
	if (!Buffer.isBuffer(audio)) {
		return { stream: Readable.from(chunks, { objectMode: false }) }
	}

	const parts: Buffer[] = []
	for await (const chunk of chunks) {
		parts.push(chunk)
		// a long voice note must not keep everything else waiting
		await new Promise<void>(resolve => setImmediate(resolve))
	}

	return Buffer.concat(parts)
}
