import { Boom } from '@hapi/boom'
import { execFile } from 'child_process'
import { createWriteStream, promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Readable } from 'stream'
import { pipeline } from 'stream/promises'
import { fileURLToPath } from 'url'
import type { WAMediaUpload } from '../Types'
import { OGG_MAX_PAGE_SIZE, oggCrc, type OggPage, parseOggPage } from './audio-duration'
import { generateMessageIDV2 } from './generics'
import type { ILogger } from './logger'
import { getStream } from './messages-media'

/**
 * Why some phones may not play a file as a voice note:
 *
 * - `not-ogg-opus`: it is another kind of audio, such as MP3, M4A or WebM.
 * - `not-mono`: it has more than one channel.
 * - `not-16khz`: it isn't encoded as speech at 16 kHz or less, as WhatsApp records its voice notes.
 * - `single-frame-packets`: each Opus packet holds one frame, as `ffmpeg` writes them. iPhones can refuse these.
 */
export type VoiceNoteIssue = 'not-ogg-opus' | 'not-mono' | 'not-16khz' | 'single-frame-packets'

/** enough for the two Opus headers and the largest first page of audio, unless the tags hold a picture */
const HEAD_SIZE = 128 * 1024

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

/** Finds the issues of a voice note from its first bytes */
const findIssues = (head: Buffer): VoiceNoteIssue[] => {
	const first = parseOggPage(head, 0, false)
	const opusHead = first && head.subarray(first.payloadStart, first.end)
	if (!first || !opusHead || !isOpusHead(opusHead)) {
		return ['not-ogg-opus']
	}

	const issues: VoiceNoteIssue[] = opusHead[9] === 1 ? [] : ['not-mono']
	// the second packet has the tags, the audio starts with the third
	let packetsLeft = 1
	for (let page = parseOggPage(head, first.end, false); page; page = parseOggPage(head, page.end, false)) {
		for (const packet of splitOggPage(head, page)) {
			if (packetsLeft === 0 && packet.data.length) {
				// the first byte of a packet says how it is encoded (RFC 6716, section 3.1)
				const toc = packet.data[0]!
				if (toc >> 3 >= 12) {
					issues.push('not-16khz')
				}

				if ((toc & 3) === 0) {
					issues.push('single-frame-packets')
				}

				return issues
			}

			if (packet.isComplete) {
				packetsLeft--
			}
		}
	}

	return issues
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

const readFileHead = async (path: string) => {
	const file = await fs.open(path, 'r')
	try {
		const head = Buffer.alloc(HEAD_SIZE)
		const { bytesRead } = await file.read(head, 0, HEAD_SIZE, 0)
		return head.subarray(0, bytesRead)
	} finally {
		await file.close()
	}
}

/**
 * Tells why some phones may not play a file as a voice note. Reads only its start.
 *
 * @param audio - the bytes of the file, or its path
 * @returns the reasons. Empty if there is nothing to fix
 * @example
 * ```ts
 * const issues = await getVoiceNoteIssues('./hello.mp3') // ['not-ogg-opus']
 * ```
 */
export const getVoiceNoteIssues = async (audio: Buffer | string): Promise<VoiceNoteIssue[]> =>
	findIssues(typeof audio === 'string' ? await readFileHead(audio) : audio.subarray(0, HEAD_SIZE))

type UploadRequestOptions = RequestInit & { maxContentLength?: number }

/** Reads media in chunks, and holds a download to `maxContentLength` as `encryptedStream` does */
async function* readChunks(media: WAMediaUpload, opts?: UploadRequestOptions) {
	const { stream, type } = await getStream(media, opts)
	let length = 0
	for await (const chunk of stream) {
		const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
		length += data.length
		if (type === 'remote' && opts?.maxContentLength && length > opts.maxContentLength) {
			throw new Boom('content length exceeded when reading a voice note', { statusCode: 413 })
		}

		yield data
	}
}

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

/** Reads the start of the audio. A stream or download can be read only once, so it comes back as a new stream */
const inspect = async (media: WAMediaUpload, opts?: UploadRequestOptions) => {
	const path = localPathOf(media)
	if (Buffer.isBuffer(media) || path !== undefined) {
		return { media, issues: await getVoiceNoteIssues(path ?? (media as Buffer)) }
	}

	const chunks = readChunks(media, opts)
	const read: Buffer[] = []
	for (let length = 0; length < HEAD_SIZE; ) {
		const next = await chunks.next()
		if (next.done) {
			break
		}

		read.push(next.value)
		length += next.value.length
	}

	return {
		media: { stream: Readable.from(replay(read, chunks), { objectMode: false }) },
		issues: findIssues(Buffer.concat(read).subarray(0, HEAD_SIZE))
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

const damaged = () => new Boom('The voice note is damaged: its Ogg pages could not be read', { statusCode: 400 })

/** most bytes a frame can have (RFC 6716, section 3.2.1), and a packet that has to fit in one page */
const MAX_FRAME_SIZE = 1275
const MAX_PACKET_SIZE = 254 * 255

/** Reads the packets of an Ogg Opus stream. `index` is 0 for the Opus header, 1 for the tags, and then the audio */
async function* readOpusPackets(chunks: AsyncIterable<Buffer>) {
	let data: Buffer = Buffer.alloc(0)
	let serial: number | undefined
	let index = 0
	let open: Buffer[] = []
	for await (const chunk of chunks) {
		data = data.length ? Buffer.concat([data, chunk]) : chunk
		let offset = 0
		for (let page = parseOggPage(data, 0, false); page; page = parseOggPage(data, offset, false)) {
			const packets = splitOggPage(data, page)
			// files put one after the other have a header each; a page of any other stream is not the audio
			if (packets[0] && isOpusHead(packets[0].data)) {
				serial = page.serial
				index = 0
				open = []
			}

			for (const packet of page.serial === serial ? packets : []) {
				open.push(packet.data)
				if (packet.isComplete) {
					yield { packet: open.length === 1 ? packet.data : Buffer.concat(open), index: index++ }
					open = []
				}
			}

			offset = page.end
		}

		data = data.subarray(offset)
		if (data.length >= OGG_MAX_PAGE_SIZE || (data.length >= 4 && data.toString('latin1', 0, 4) !== 'OggS')) {
			throw damaged()
		}
	}
}

/** the tags of WA Web's voice notes: the name of the recorder and no comments (WAOpusRecorderEncoder) */
const OPUS_TAGS = Buffer.from('OpusTags\x08\0\0\0Recorder\0\0\0\0', 'latin1')

/**
 * Rewrites an Ogg Opus stream so that its packets hold several frames. The audio is not encoded again.
 * This is the layout that was confirmed to play on iPhones in WhiskeySockets/Baileys#2648: 60 ms in a
 * packet, a packet in a page, and positions that count on from the pre-skip, as WA Web's do.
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

	/** the last packet needs a mark, so each one waits here until there is another */
	let waiting: Buffer | undefined
	const push = (packet?: Buffer) => {
		if (waiting) {
			granule += samplesOf(waiting)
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

	for await (const { packet, index } of readOpusPackets(chunks)) {
		if (index < 2) {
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
			throw damaged()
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
	push()
	if (pages.length) {
		yield Buffer.concat(pages)
	}
}

// ---------------------------------------------------------------- conversion

/** the formats ffmpeg may read. Others, like playlists, can make it open more files than the one it is given */
const FFMPEG_FORMATS =
	'aac,ac3,aiff,amr,amrnb,amrwb,asf,avi,caf,flac,matroska,webm,mov,mp4,m4a,3gp,3g2,mj2,mp3,mpegts,ogg,wav,w64'

/** a voice note of 16 kbit/s and this size plays for more than 8 hours */
const MAX_FFMPEG_OUTPUT = 64 * 1024 * 1024

/** Encodes audio like WA Web's recorder: speech, mono, 16 kHz, 16 kbit/s (WAPttComposerOpusRecorder) */
const runFfmpeg = (path: string, signal?: AbortSignal | null) =>
	new Promise<Buffer>((resolve, reject) => {
		const args = [
			['-v', 'error', '-nostdin'],
			['-protocol_whitelist', 'file', '-format_whitelist', FFMPEG_FORMATS, '-i', `file:${path}`],
			['-map', '0:a:0', '-map_metadata', '-1', '-ac', '1', '-ar', '16000'],
			['-c:a', 'libopus', '-b:a', '16k', '-application', 'voip', '-f', 'ogg', 'pipe:1']
		].flat()
		const options = { encoding: 'buffer', maxBuffer: MAX_FFMPEG_OUTPUT, signal: signal ?? undefined } as const
		execFile('ffmpeg', args, options, (error, stdout, stderr) => {
			if (!error) {
				resolve(stdout)
			} else if (error.code === 'ENOENT') {
				reject(new Boom('Converting a voice note needs ffmpeg, which was not found', { statusCode: 500 }))
			} else if (error.name === 'AbortError') {
				reject(error)
			} else {
				reject(
					new Boom('ffmpeg could not convert the voice note', {
						statusCode: 400,
						data: { stderr: stderr.toString().slice(-1000) }
					})
				)
			}
		})
	})

const encodeVoiceNote = async (media: WAMediaUpload, opts?: UploadRequestOptions) => {
	const localPath = localPathOf(media)
	if (localPath !== undefined) {
		return runFfmpeg(localPath, opts?.signal)
	}

	// ffmpeg has to jump around in some files, like M4A, and can't do that in a pipe
	const path = join(tmpdir(), 'voice-note' + generateMessageIDV2())
	try {
		await pipeline(readChunks(media, opts), createWriteStream(path, { mode: 0o600 }))
		return await runFfmpeg(path, opts?.signal)
	} finally {
		await fs.unlink(path).catch(() => {})
	}
}

/**
 * Gets audio ready to be sent as a voice note.
 *
 * Without `convert` it only warns about audio that phones may not play. With it, audio that needs no
 * change still goes through as it is. Ogg Opus that only needs other packets is rewritten while it is
 * read, and everything else is encoded with ffmpeg.
 *
 * @returns the audio to send. A stream or download comes back as a new stream, as part of it was read
 */
export const prepareVoiceNote = async (
	media: WAMediaUpload,
	{ convert, logger, opts }: { convert?: boolean; logger?: ILogger; opts?: UploadRequestOptions }
): Promise<WAMediaUpload> => {
	const source = await inspect(media, opts)
	const { issues } = source
	if (!convert) {
		// WA Web's own voice notes have one frame in a packet, and 16 kHz is a matter of iPhones only
		if (issues.includes('not-ogg-opus') || issues.includes('not-mono')) {
			logger?.warn(
				{ issues },
				'this voice note may not play on every phone: it is not mono Ogg Opus. Convert it first, or set convertAudio'
			)
		}

		return source.media
	}

	if (!issues.length) {
		return source.media
	}

	logger?.debug({ issues }, 'converting voice note')
	const needsEncoding = issues.some(issue => issue !== 'single-frame-packets')
	const audio = needsEncoding ? await encodeVoiceNote(source.media, opts) : source.media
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
