import { jest } from '@jest/globals'
import { createDecipheriv } from 'crypto'
import { existsSync, promises as fs, readFileSync } from 'fs'
import { createServer } from 'http'
import type { AddressInfo } from 'net'
import { tmpdir } from 'os'
import { join } from 'path'
import { Readable } from 'stream'
import { pathToFileURL } from 'url'
import type { AnyMediaMessageContent, WAMediaUploadFunction } from '../../Types'
import { FFMPEG_SILENCE, FFMPEG_VOICE_NOTE, oggPage, opusHead, riffChunk, wavFile, wavFmt } from '../TestUtils/audio'

type FfmpegCallback = (error: (Error & { code?: string | number }) | null, stdout: Buffer, stderr: Buffer) => void
let runFfmpeg: (input: string, callback: FfmpegCallback) => void
const kill = jest.fn<(signal: string) => void>()
const execFile = jest.fn((_file: string, args: string[], _options: object, callback: FfmpegCallback) => {
	// like the real one, it calls back later
	setImmediate(() => runFfmpeg(args[args.indexOf('-i') + 1]!.replace(/^file:/, ''), callback))
	return { kill }
})

const childProcess = await import('child_process')
jest.unstable_mockModule('child_process', () => ({ ...childProcess, execFile }))

const { prepareWAMessageMedia } = await import('../../Utils/messages')
const { oggCrc } = await import('../../Utils/audio-duration')
const { getAudioDuration, getMediaKeys } = await import('../../Utils/messages-media')
const { getVoiceNoteIssues } = await import('../../Utils')
const { prepareVoiceNote } = await import('../../Utils/voice-note')
const { default: decode } = await import('audio-decode')

/** 20 ms of speech at 16 kHz, one frame, mono: config 9, code 0 */
const TOC = 9 << 3
const PRE_SKIP = 312

const frames = (count: number, size = 40) => Array.from({ length: count }, (_, i) => Buffer.alloc(size, (i % 250) + 1))

/** one packet in each page, unless they are told to share */
const oggOpus = (packets: Buffer[], { channels = 1, serial = 7, tags = 'OpusTags' } = {}) => {
	const head = opusHead(PRE_SKIP)
	head[9] = channels
	return Buffer.concat([
		oggPage({ payload: head, granule: 0, serial, headerType: 0x02 }),
		oggPage({ payload: Buffer.from(tags), granule: 0, serial, sequence: 1 }),
		...packets.map((payload, i) => oggPage({ payload, granule: 960 * (i + 1), serial, sequence: i + 2 }))
	])
}

/** A page of full segments, so that its packet goes on in the next page */
const splitPacketPage = (payload: Buffer, sequence = 1, headerType = 0, serial = 0x1234) => {
	const page = Buffer.concat([Buffer.alloc(27), Buffer.alloc(payload.length / 255, 255), payload])
	page.write('OggS', 0, 'latin1')
	page[5] = headerType
	page.writeBigInt64LE(-1n, 6)
	page.writeUInt32LE(serial, 14)
	page.writeUInt32LE(sequence, 18)
	page[26] = payload.length / 255
	page.writeUInt32LE(oggCrc(page), 22)
	return page
}

const CONTINUED = 0x01
const FULL_PAGE = 255 * 255

/** A voice note with this much in its tags, as a picture makes them large */
const withTags = (size: number) => {
	const pages = Math.floor(size / FULL_PAGE)
	return Buffer.concat([
		oggPage({ payload: opusHead(PRE_SKIP), granule: 0, headerType: 0x02 }),
		...Array.from({ length: pages }, (_, i) => splitPacketPage(Buffer.alloc(FULL_PAGE, 1), i + 1, i ? CONTINUED : 0)),
		oggPage({ payload: Buffer.alloc(size % 60_000, 1), granule: 0, sequence: pages + 1, headerType: CONTINUED }),
		...singleFrames(frames(3)).map((payload, i) =>
			oggPage({ payload, granule: 960 * (i + 1), sequence: pages + 2 + i })
		)
	])
}

/** Changes one byte, counted from the end */
const changeByte = (file: Buffer, at: number) => {
	const copy = Buffer.from(file)
	copy[copy.length + at]! ^= 1
	return copy
}

const singleFrames = (data: Buffer[], toc = TOC) => data.map(frame => Buffer.concat([Buffer.from([toc]), frame]))
const voiceNote = (count = 7, options?: Parameters<typeof oggOpus>[1]) => oggOpus(singleFrames(frames(count)), options)
/** a packet with 3 frames, as WhatsApp's phone apps make them */
const native = oggOpus([Buffer.concat([Buffer.from([TOC | 3, 0x83, 1, 1]), Buffer.from([1, 2, 3])])])
const mp3 = Buffer.concat([Buffer.from('ID3\x03\0\0\0\0\0\0', 'latin1'), Buffer.alloc(500, 7)])

const LAST_PAGE = 0x04

/** The pages of a file: their flags, position and only packet */
const readPages = (file: Buffer) => {
	const pages: { flags: number; granule: number; sequence: number; packet: Buffer }[] = []
	for (let offset = 0; offset < file.length; ) {
		expect(file.toString('latin1', offset, offset + 4)).toBe('OggS')
		const lacing = file.subarray(offset + 27, offset + 27 + file[offset + 26]!)
		const size = lacing.reduce((sum, length) => sum + length, 0)
		const start = offset + 27 + lacing.length
		const payload = file.subarray(start, start + size)
		pages.push({
			flags: file[offset + 5]!,
			granule: Number(file.readBigInt64LE(offset + 6)),
			sequence: file.readUInt32LE(offset + 18),
			packet: payload
		})
		// the same page written by the test helper has the same checksum
		const again = oggPage({
			payload,
			granule: Number(file.readBigInt64LE(offset + 6)),
			serial: file.readUInt32LE(offset + 14),
			sequence: file.readUInt32LE(offset + 18),
			headerType: file[offset + 5]
		})
		expect(file.subarray(offset, start + size).equals(again)).toBe(true)
		offset = start + size
	}

	return pages
}

/** The frames of a packet that says how many it has (RFC 6716, section 3.2.5) */
const readFrames = (packet: Buffer) => {
	expect(packet[0]! & 3).toBe(3)
	expect(packet[1]! & 0xc0).toBe(0x80)
	const count = packet[1]! & 63
	let offset = 2
	const sizes = Array.from({ length: count - 1 }, () => {
		const first = packet[offset++]!
		return first < 252 ? first : first + 4 * packet[offset++]!
	})
	return [...sizes, undefined].map(size => {
		const frame = packet.subarray(offset, size === undefined ? undefined : offset + size)
		offset += frame.length
		return frame
	})
}

/** Prepares the audio, and gives the message, the bytes that were uploaded and the warnings */
const send = async (content: AnyMediaMessageContent, options: object = {}) => {
	let encrypted = Buffer.alloc(0)
	const upload: WAMediaUploadFunction = async path => {
		encrypted = readFileSync(path)
		return { mediaUrl: 'https://mmg.whatsapp.net/x', directPath: '/x' }
	}

	const warn = jest.fn()
	const logger = { warn, debug: jest.fn(), info: jest.fn(), error: jest.fn(), trace: jest.fn() }
	const { audioMessage } = await prepareWAMessageMedia(content, { upload, logger, ...options } as never)
	let audio = encrypted
	if (encrypted.length && audioMessage?.mediaKey?.length) {
		const { cipherKey, iv } = await getMediaKeys(audioMessage.mediaKey, 'audio')
		const decipher = createDecipheriv('aes-256-cbc', cipherKey, iv)
		audio = Buffer.concat([decipher.update(encrypted.subarray(0, -10)), decipher.final()])
	}

	const warnings = warn.mock.calls.filter(([, message]) => String(message).includes('voice note'))
	return { audioMessage: audioMessage!, audio, warnings }
}

const waveform = new Uint8Array(64).fill(50)
/** nothing is left to be read from the file */
const complete = { ptt: true, seconds: 1, waveform }

beforeEach(() => {
	execFile.mockClear()
	kill.mockReset()
	runFfmpeg = (_input, callback) => callback(null, voiceNote(), Buffer.alloc(0))
})

describe('getVoiceNoteIssues', () => {
	it.each<[string, Buffer, string[]]>([
		['a voice note from a phone', native, []],
		['MP3', mp3, ['not-ogg-opus']],
		['an empty file', Buffer.alloc(0), ['not-ogg-opus']],
		['Ogg Vorbis', oggPage({ payload: Buffer.from('\x01vorbis' + '\0'.repeat(23)), granule: 0 }), ['not-ogg-opus']],
		['one frame in a packet', voiceNote(), ['single-frame-packets']],
		['stereo', voiceNote(3, { channels: 2 }), ['not-mono', 'single-frame-packets']],
		['music at 48 kHz', oggOpus(singleFrames(frames(3), 31 << 3)), ['not-16khz', 'single-frame-packets']],
		[
			'speech or music at 16 kHz in the other mode',
			oggOpus(singleFrames(frames(3), 23 << 3)),
			['single-frame-packets']
		],
		['speech at 24 kHz', oggOpus(singleFrames(frames(3), 13 << 3)), ['not-16khz', 'single-frame-packets']],
		['a file that ends after its headers', oggOpus([]), ['damaged']],
		['a file whose first audio is cut short', voiceNote(1).subarray(0, -1), ['damaged']],
		['a file whose first audio is damaged', changeByte(voiceNote(1), -1), ['damaged']],
		['audio after 136 KB of tags', withTags(136 * 1024), ['single-frame-packets']],
		['audio after 3 MB of tags', withTags(3 * 1024 * 1024), ['single-frame-packets']]
	])('finds the issues of %s', async (_, audio, issues) => {
		expect(await getVoiceNoteIssues(audio)).toEqual(issues)
	})

	it('reads a file, with tags that go over several pages', async () => {
		const path = join(tmpdir(), 'voice-note-issues.test.ogg')
		const tags = Buffer.alloc(255 * 200 + 10, 1)
		const file = Buffer.concat([
			oggPage({ payload: opusHead(PRE_SKIP), granule: 0, headerType: 0x02 }),
			// a page of only full segments: the packet goes on in the next one
			splitPacketPage(tags.subarray(0, 255 * 200)),
			oggPage({ payload: tags.subarray(255 * 200), granule: 0, sequence: 2 }),
			oggPage({ payload: singleFrames(frames(1))[0]!, granule: 960, sequence: 3 })
		])
		await fs.writeFile(path, file)
		try {
			expect(await getVoiceNoteIssues(path)).toEqual(['single-frame-packets'])
		} finally {
			await fs.unlink(path)
		}
	})
})

describe('a voice note without convertAudio', () => {
	it.each<[string, Buffer]>([
		['MP3', mp3],
		['stereo', voiceNote(3, { channels: 2 })]
	])('is sent unchanged with a warning for %s', async (_, file) => {
		const { audio, audioMessage, warnings } = await send({ audio: file, ...complete })

		expect(audio.equals(file)).toBe(true)
		expect(audioMessage.mimetype).toBe('audio/ogg; codecs=opus')
		expect(warnings).toHaveLength(1)
		expect(execFile).not.toHaveBeenCalled()
	})

	it.each<[string, Buffer]>([
		['made by a phone', native],
		// WA Web makes them like this
		['with one frame in a packet', voiceNote()]
	])('gets no warning when it was %s', async (_, file) => {
		const { audio, warnings } = await send({ audio: file, ...complete })

		expect(audio.equals(file)).toBe(true)
		expect(warnings).toEqual([])
	})

	it('is not looked at when it is ordinary audio', async () => {
		const { warnings } = await send({ audio: mp3, seconds: 1, convertAudio: true })

		expect(warnings).toEqual([])
		expect(execFile).not.toHaveBeenCalled()
	})

	it.each(['silent', 'error'])('is not even opened when the logger drops warnings (%s)', async level => {
		const media = { stream: Readable.from([mp3]) }
		const logger = { level, warn: jest.fn() }

		expect(await prepareVoiceNote(media, { logger: logger as never })).toBe(media)
		expect(await prepareVoiceNote(media, {})).toBe(media)
		expect(logger.warn).not.toHaveBeenCalled()
	})

	it('reads no more of a stream than its first chunk', async () => {
		let chunksRead = 0
		async function* chunks() {
			for (let i = 0; i < 50; i++) {
				chunksRead++
				yield Buffer.alloc(1000, i)
			}
		}

		const stream = Readable.from(chunks(), { highWaterMark: 1 })
		await prepareVoiceNote({ stream }, { logger: { level: 'info', warn: jest.fn() } as never })

		expect(chunksRead).toBeLessThan(4)
	})

	it.each<[string, () => unknown[]]>([
		['a Uint16Array', () => [new Uint16Array([0x0102, 0x0304, 0x0506])]],
		['a DataView', () => [new DataView(Uint8Array.from([9, 2, 1, 4, 3, 6, 5, 9]).buffer, 1, 6)]],
		['strings', () => ['\x02\x01\x04', '\x03\x06\x05']]
	])('sends every byte of a stream of %s', async (_, chunksOf) => {
		const { audio } = await send({ audio: { stream: Readable.from(chunksOf()) }, ...complete })

		expect([...audio]).toEqual([2, 1, 4, 3, 6, 5])
	})

	it('sends all of a stream after its start was read', async () => {
		const file = Buffer.concat([mp3, Buffer.alloc(400_000, 9)])
		const chunks = Array.from({ length: Math.ceil(file.length / 1000) }, (_, i) =>
			file.subarray(i * 1000, (i + 1) * 1000)
		)
		const { audio, warnings } = await send({ audio: { stream: Readable.from(chunks) }, ...complete })

		expect(audio.equals(file)).toBe(true)
		expect(warnings).toHaveLength(1)
	})

	it('fails with the error of the stream, and closes it', async () => {
		const broken = new Readable({
			read() {
				this.push(Buffer.alloc(200_000))
				this.destroy(new Error('source broke'))
			}
		})

		await expect(send({ audio: { stream: broken }, ...complete })).rejects.toThrow('source broke')
		expect(broken.destroyed).toBe(true)
	})

	it('holds a download to maxContentLength', async () => {
		const server = createServer((_, res) => res.end(Buffer.alloc(300_000))).listen(0, '127.0.0.1')
		await new Promise(resolve => server.once('listening', resolve))
		const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/a.mp3`
		try {
			await expect(
				send({ audio: { url }, ...complete }, { options: { maxContentLength: 200_000 } })
			).rejects.toMatchObject({ output: { statusCode: 413 } })
			const { audio } = await send({ audio: { url }, ...complete }, { options: { maxContentLength: 400_000 } })
			expect(audio).toHaveLength(300_000)
		} finally {
			server.closeAllConnections()
			server.close()
		}
	})
})

describe('a voice note with convertAudio', () => {
	it('is sent as it is when nothing has to change', async () => {
		const { audio, audioMessage } = await send({
			audio: native,
			...complete,
			convertAudio: true,
			mimetype: 'audio/mp4'
		})

		expect(audio.equals(native)).toBe(true)
		expect(audioMessage.mimetype).toBe('audio/ogg; codecs=opus')
		expect('convertAudio' in audioMessage).toBe(false)
		expect(execFile).not.toHaveBeenCalled()
	})

	it.each<[string, (file: Buffer) => Promise<AnyMediaMessageContent>]>([
		['a Buffer', async audio => ({ audio })],
		['a stream', async audio => ({ audio: { stream: Readable.from([audio.subarray(0, 90), audio.subarray(90)]) } })]
	])('puts 3 frames in a packet of %s without ffmpeg', async (_, contentOf) => {
		const data = [...frames(3), ...frames(3, 300), ...frames(1, 1275)]
		const file = oggOpus(singleFrames(data), { tags: 'OpusTags with a title' })
		const { audio, audioMessage } = await send({
			...((await contentOf(file)) as { audio: Buffer }),
			ptt: true,
			convertAudio: true
		})

		const [head, tags, ...packets] = readPages(audio)
		expect(head).toMatchObject({ flags: 0x02, granule: 0, sequence: 0 })
		expect(head!.packet.equals(opusHead(PRE_SKIP))).toBe(true)
		expect(tags!.packet.toString('latin1')).toBe('OpusTags\x08\0\0\0Recorder\0\0\0\0')
		expect(packets.map(({ packet }) => readFrames(packet).length)).toEqual([3, 3, 1])
		expect(packets.flatMap(({ packet }) => readFrames(packet))).toEqual(data)
		expect(packets.every(({ packet }) => packet[0] === (TOC | 3))).toBe(true)
		expect(packets.map(({ granule }) => granule)).toEqual([3, 6, 7].map(count => PRE_SKIP + count * 960))
		expect(packets.map(({ flags }) => flags)).toEqual([0, 0, LAST_PAGE])
		expect(packets.map(({ sequence }) => sequence)).toEqual([2, 3, 4])

		expect(await getAudioDuration(audio)).toBeCloseTo(0.14)
		expect(await getVoiceNoteIssues(audio)).toEqual([])
		expect(execFile).not.toHaveBeenCalled()
		expect(Number(audioMessage.fileLength)).toBe(audio.length)
	})

	it('keeps packets apart that are encoded differently, or already hold more frames', async () => {
		const [a, b, c, d] = frames(4)
		const twoFrames = Buffer.from([TOC | 1, 5, 6])
		const file = oggOpus([
			...singleFrames([a!, b!]),
			...singleFrames([c!], 8 << 3),
			twoFrames,
			// frames of 60 ms: two of them fill a packet
			...singleFrames([a!, b!, d!], 11 << 3)
		])
		const { audio } = await send({ audio: file, ...complete, convertAudio: true })

		const packets = readPages(audio).slice(2)
		expect(packets.map(({ packet }) => packet[0]! >> 3)).toEqual([9, 8, 9, 11, 11])
		expect(packets[2]!.packet.equals(twoFrames)).toBe(true)
		expect(readFrames(packets[3]!.packet)).toEqual([a, b])
		// 40 ms, 10 ms, 40 ms, 120 ms and 60 ms
		const ends = [40, 50, 90, 210, 270].map(ms => PRE_SKIP + ms * 48)
		expect(packets.map(({ granule }) => granule)).toEqual(ends)
	})

	it('joins files that were put one after the other', async () => {
		const file = Buffer.concat([voiceNote(3), voiceNote(3, { serial: 8 })])
		const { audio } = await send({ audio: file, ...complete, convertAudio: true })

		expect(readPages(audio).map(({ flags }) => flags)).toEqual([0x02, 0, 0, LAST_PAGE])
		expect(await getAudioDuration(audio)).toBeCloseTo(0.12)
	})

	it('rejects Ogg pages that are damaged', async () => {
		const file = Buffer.concat([voiceNote(3), Buffer.alloc(500, 1)])

		await expect(send({ audio: file, ...complete, convertAudio: true })).rejects.toMatchObject({
			output: { statusCode: 400 }
		})
	})

	const headers = (tags = Buffer.from('OpusTags')) => [
		oggPage({ payload: opusHead(PRE_SKIP), granule: 0, headerType: 0x02 }),
		oggPage({ payload: tags, granule: 0, sequence: 1 })
	]
	const first = oggPage({ payload: singleFrames(frames(1))[0]!, granule: 960, sequence: 2 })
	/** a packet with two frames, too long for one page */
	const start = Buffer.concat([Buffer.from([TOC | 1]), Buffer.alloc(509, 1)])

	it.each<[string, Buffer]>([
		['is cut short', voiceNote(7).subarray(0, -1)],
		['misses a byte', Buffer.concat([voiceNote(7).subarray(0, 300), voiceNote(7).subarray(301)])],
		['has a wrong checksum', changeByte(voiceNote(7), -1)],
		['has a packet with no end', Buffer.concat([...headers(), first, splitPacketPage(start, 3)])],
		[
			'misses the page with the end of a packet',
			Buffer.concat([
				...headers(),
				first,
				splitPacketPage(start, 3),
				oggPage({ payload: first, granule: 1920, sequence: 4 })
			])
		],
		[
			'misses a page inside a packet',
			Buffer.concat([
				...headers(),
				first,
				splitPacketPage(start, 3),
				oggPage({ payload: Buffer.alloc(9), granule: 1920, sequence: 5, headerType: CONTINUED })
			])
		],
		[
			'has a packet that goes on and on',
			Buffer.concat([
				...headers(),
				first,
				...Array.from({ length: 10 }, (_, i) => splitPacketPage(Buffer.alloc(FULL_PAGE, 1), i + 3, i ? CONTINUED : 0))
			])
		],
		[
			'misses a page between two packets',
			Buffer.concat([
				...headers(),
				first,
				oggPage({ payload: singleFrames(frames(1))[0]!, granule: 2880, sequence: 4 })
			])
		],
		[
			'has a packet that says it holds no frames',
			Buffer.concat([...headers(), first, oggPage({ payload: Buffer.from([TOC | 3, 0]), granule: 960, sequence: 3 })])
		],
		['holds no audio', oggOpus([])]
	])('is rejected when it %s', async (_, file) => {
		const upload = jest.fn<WAMediaUploadFunction>()
		for (const audio of [file, { stream: Readable.from([file.subarray(0, 200), file.subarray(200)]) }]) {
			await expect(send({ audio, ...complete, convertAudio: true }, { upload })).rejects.toMatchObject({
				output: { statusCode: 400 }
			})
		}

		expect(upload).not.toHaveBeenCalled()
		expect(execFile).not.toHaveBeenCalled()
	})

	it('closes a stream whose start is damaged', async () => {
		const stream = new Readable({ read() {} })
		stream.push(changeByte(voiceNote(1), -1))
		stream.push(Buffer.alloc(200_000))

		await expect(send({ audio: { stream }, ...complete, convertAudio: true })).rejects.toThrow('damaged')
		expect(stream.destroyed).toBe(true)
	})

	it('stops reading a packet that is too large before it ends', async () => {
		let pagesRead = 0
		async function* chunks() {
			yield Buffer.concat([...headers(), first])
			for (let i = 0; i < 100; i++) {
				pagesRead++
				yield splitPacketPage(Buffer.alloc(FULL_PAGE, 1), i + 3, i ? CONTINUED : 0)
			}
		}

		const audio = { stream: Readable.from(chunks(), { highWaterMark: 1 }) }
		await expect(send({ audio, ...complete, convertAudio: true })).rejects.toThrow('too large')
		expect(pagesRead).toBeLessThan(5)
	})

	it('joins a packet that goes over two pages', async () => {
		const file = Buffer.concat([
			...headers(),
			first,
			splitPacketPage(start, 3),
			oggPage({ payload: Buffer.from([7, 7]), granule: 2880, sequence: 4, headerType: CONTINUED })
		])
		const { audio } = await send({ audio: file, ...complete, convertAudio: true })

		expect(readPages(audio)[3]!.packet.equals(Buffer.concat([start, Buffer.from([7, 7])]))).toBe(true)
	})

	it('drops large tags, and has ffmpeg read a stream whose audio starts too late', async () => {
		const file = withTags(136 * 1024)
		const { audio } = await send({ audio: { stream: Readable.from([file]) }, ...complete, convertAudio: true })
		expect(audio.length).toBeLessThan(500)
		expect(execFile).not.toHaveBeenCalled()

		const chunks = (size: number) => {
			const large = withTags(size)
			return Array.from({ length: Math.ceil(large.length / 60_000) }, (_, i) =>
				large.subarray(i * 60_000, (i + 1) * 60_000)
			)
		}

		runFfmpeg = (input, callback) => {
			expect(readFileSync(input).equals(withTags(3 * 1024 * 1024))).toBe(true)
			callback(null, voiceNote(), Buffer.alloc(0))
		}

		await send({ audio: { stream: Readable.from(chunks(3 * 1024 * 1024)) }, ...complete, convertAudio: true })
		expect(execFile).toHaveBeenCalledTimes(1)
	})

	it.each<[string, Buffer, number]>([
		['0.3 s in one page', FFMPEG_VOICE_NOTE, 14_400],
		['1.31 s in two pages', FFMPEG_SILENCE, 62_880]
	])('plays as long as before for a file of %s', async (_, file, samples) => {
		expect(await getAudioDuration(file)).toBe(samples / 48_000)
		const { audio } = await send({ audio: file, ...complete, convertAudio: true })

		const decoded = await decode(new Uint8Array(audio).buffer)
		expect(decoded.getChannelData(0)).toHaveLength(samples)
		// the first position is the pre-skip, as in the voice notes of WhatsApp Web
		expect(readPages(audio).at(-1)!.granule).toBe(PRE_SKIP + PRE_SKIP + samples)
	})

	it('keeps the position of a file that does not start at zero', async () => {
		const pages = [3840 + 960, 3840 + 1920 - 100].map((granule, i) =>
			oggPage({
				payload: singleFrames(frames(1))[0]!,
				granule,
				sequence: i + 2,
				headerType: i ? LAST_PAGE : 0
			})
		)
		const { audio } = await send({ audio: Buffer.concat([...headers(), ...pages]), ...complete, convertAudio: true })

		expect(readPages(audio).at(-1)!.granule).toBe(PRE_SKIP + 1920 - 100)
	})

	it.each<[string, () => unknown[]]>([
		['a Uint8Array', () => [new Uint8Array(voiceNote(3))]],
		['a DataView', () => [new DataView(new Uint8Array(voiceNote(3)).buffer)]]
	])('reads every byte of a stream of %s', async (_, chunksOf) => {
		const { audio } = await send({
			audio: { stream: Readable.from(chunksOf()) },
			...complete,
			convertAudio: true
		})

		expect(readFrames(readPages(audio)[2]!.packet)).toEqual(frames(3))
	})

	it('has ffmpeg read a file where it is', async () => {
		const path = join(tmpdir(), 'voice note; test.mp3')
		await fs.writeFile(path, mp3)
		const inputs: string[] = []
		runFfmpeg = (input, callback) => {
			inputs.push(input)
			callback(null, voiceNote(6), Buffer.alloc(0))
		}

		try {
			for (const url of [path, pathToFileURL(path)]) {
				const { audio, audioMessage } = await send({
					audio: { url },
					ptt: true,
					convertAudio: true,
					mimetype: 'audio/mpeg'
				})
				expect(
					readPages(audio)
						.slice(2)
						.map(({ packet }) => readFrames(packet).length)
				).toEqual([3, 3])
				expect(audioMessage).toMatchObject({ mimetype: 'audio/ogg; codecs=opus', ptt: true })
			}

			expect(inputs).toEqual([path, path])
			expect(existsSync(path)).toBe(true)
		} finally {
			await fs.unlink(path)
		}

		const args = execFile.mock.calls[0]![1].join(' ')
		expect(args).toContain('-protocol_whitelist file -format_whitelist ')
		expect(args).not.toMatch(/hls|concat/)
		expect(args).toContain('-ac 1 -ar 16000 -c:a libopus -b:a 16k -application voip -f ogg pipe:1')
	})

	it.each<[string, () => AnyMediaMessageContent]>([
		['a Buffer', () => ({ audio: mp3 })],
		['a stream', () => ({ audio: { stream: Readable.from([mp3]) } })],
		['a data link', () => ({ audio: { url: 'data:audio/mpeg;base64,' + mp3.toString('base64') } })]
	])('gives ffmpeg a private copy of %s, and removes it', async (_, contentOf) => {
		let copy = ''
		runFfmpeg = (input, callback) => {
			copy = input
			expect(readFileSync(input).equals(mp3)).toBe(true)
			callback(null, voiceNote(), Buffer.alloc(0))
		}

		const { audio } = await send({ ...(contentOf() as { audio: Buffer }), ...complete, convertAudio: true })

		expect(await getVoiceNoteIssues(audio)).toEqual([])
		expect(existsSync(copy)).toBe(false)
	})

	it.each<[string, Error & { code?: string | number }, number]>([
		['ffmpeg is missing', Object.assign(new Error('spawn ffmpeg ENOENT'), { code: 'ENOENT' }), 500],
		['ffmpeg fails', Object.assign(new Error('Command failed'), { code: 1 }), 400]
	])('sends nothing when %s', async (_, error, statusCode) => {
		let copy = ''
		runFfmpeg = (input, callback) => {
			copy = input
			callback(error, Buffer.alloc(0), Buffer.from('Invalid data'))
		}

		const upload = jest.fn<WAMediaUploadFunction>()
		await expect(send({ audio: mp3, ...complete, convertAudio: true }, { upload })).rejects.toMatchObject({
			output: { statusCode }
		})
		expect(upload).not.toHaveBeenCalled()
		expect(existsSync(copy)).toBe(false)
	})

	it('sends nothing when ffmpeg finds no audio', async () => {
		runFfmpeg = (_input, callback) => callback(null, oggOpus([]), Buffer.alloc(0))

		await expect(send({ audio: mp3, ...complete, convertAudio: true })).rejects.toThrow('holds no audio')
	})

	it('stops ffmpeg when it takes too long', async () => {
		runFfmpeg = (_input, callback) =>
			callback(
				Object.assign(new Error('killed'), { killed: true, signal: 'SIGKILL' }),
				Buffer.alloc(0),
				Buffer.alloc(0)
			)

		await expect(send({ audio: mp3, ...complete, convertAudio: true })).rejects.toMatchObject({
			output: { statusCode: 408 }
		})
		expect(execFile.mock.calls[0]![2]).toMatchObject({ timeout: 600_000, killSignal: 'SIGKILL' })
	})

	it('waits for ffmpeg to be gone before its file is deleted when it is aborted', async () => {
		const controller = new AbortController()
		let copy = ''
		let existedAtExit = false
		runFfmpeg = (input, callback) => {
			copy = input
			kill.mockImplementation(() => {
				setTimeout(() => {
					existedAtExit = existsSync(copy)
					callback(Object.assign(new Error('killed'), { killed: true }), Buffer.alloc(0), Buffer.alloc(0))
				}, 50)
			})
			controller.abort(new Error('stop'))
		}

		await expect(
			send({ audio: mp3, ...complete, convertAudio: true }, { options: { signal: controller.signal } })
		).rejects.toThrow('stop')
		expect(kill).toHaveBeenCalledWith('SIGKILL')
		expect(existedAtExit).toBe(true)
		expect(existsSync(copy)).toBe(false)
	})

	it.each([
		['at the start', []],
		['after a part', [mp3, Buffer.alloc(200_000)]]
	])('can be aborted while a stream gives nothing %s', async (_, chunks) => {
		const controller = new AbortController()
		const stream = new Readable({ read() {} })
		chunks.forEach(chunk => stream.push(chunk))
		setTimeout(() => controller.abort(), 100)

		await expect(
			send({ audio: { stream }, ...complete, convertAudio: true }, { options: { signal: controller.signal } })
		).rejects.toMatchObject({ name: 'AbortError' })
		expect(stream.destroyed).toBe(true)
		expect(execFile).not.toHaveBeenCalled()
		expect((await fs.readdir(tmpdir())).filter(name => name.startsWith('voice-note3EB'))).toEqual([])
	})

	it('is converted for channels too', async () => {
		const { audio, audioMessage } = await send(
			{ audio: mp3, ...complete, convertAudio: true },
			{ jid: '120363000000000000@newsletter' }
		)

		expect(await getVoiceNoteIssues(audio)).toEqual([])
		expect(audioMessage.mediaKey?.length).toBeFalsy()
	})

	it('is cached apart from the file it was made from', async () => {
		const store = new Map<string, unknown>()
		const mediaCache = {
			get: (key: string) => store.get(key),
			set: (key: string, value: unknown) => void store.set(key, value)
		}
		const audio = { url: 'data:audio/mpeg;base64,' + mp3.toString('base64') }
		await send({ audio, ...complete }, { mediaCache })
		await send({ audio, ...complete, convertAudio: true }, { mediaCache })
		const again = await send({ audio, ...complete, convertAudio: true }, { mediaCache })

		expect(store.size).toBe(2)
		expect(execFile).toHaveBeenCalledTimes(1)
		// nothing was uploaded for the third message
		expect(again.audio).toHaveLength(0)
		expect(again.audioMessage).toMatchObject({ mimetype: 'audio/ogg; codecs=opus', ptt: true })
	})
})

describe('the waveform of a voice note', () => {
	it.each([64, 192])('is kept with %i values', async length => {
		const { audioMessage } = await send({ audio: native, ptt: true, seconds: 1, waveform: new Uint8Array(length) })

		expect(audioMessage.waveform).toHaveLength(length)
	})

	it.each<[string, object]>([
		['an invalid one', { waveform: new Uint8Array(10) }],
		['none', {}]
	])('stays the cached one when the next message has %s', async (_, next) => {
		const store = new Map<string, unknown>()
		const mediaCache = {
			get: (key: string) => store.get(key),
			set: (key: string, value: unknown) => void store.set(key, value)
		}
		const audio = { url: 'data:audio/ogg;base64,' + native.toString('base64') }
		await send({ audio, ...complete }, { mediaCache })
		const { audioMessage } = await send({ audio, ptt: true, seconds: 1, ...next }, { mediaCache })
		expect([...audioMessage.waveform!]).toEqual([...waveform])

		const other = new Uint8Array(64).fill(9)
		const replaced = await send({ audio, ptt: true, seconds: 1, waveform: other }, { mediaCache })
		expect([...replaced.audioMessage.waveform!]).toEqual([...other])
	})

	it('is made from the audio when WhatsApp would ignore the one it got', async () => {
		const wav = wavFile(wavFmt({ sampleRate: 8000, byteRate: 16000 }), riffChunk('data', Buffer.alloc(16000, 1)))
		const { audioMessage } = await send({ audio: wav, ptt: true, seconds: 1, waveform: new Uint8Array(10) })

		expect(audioMessage.waveform).toHaveLength(64)
	})

	it('stays as it is when none can be made from the audio', async () => {
		const { audioMessage } = await send({ audio: mp3, ptt: true, seconds: 1, waveform: new Uint8Array(10) })

		expect(audioMessage.waveform).toHaveLength(10)
	})
})
