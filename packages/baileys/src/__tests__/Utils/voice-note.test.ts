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
import { oggPage, opusHead, riffChunk, wavFile, wavFmt } from '../TestUtils/audio'

type FfmpegCallback = (error: (Error & { code?: string | number }) | null, stdout: Buffer, stderr: Buffer) => void
let runFfmpeg: (input: string, callback: FfmpegCallback) => void
const execFile = jest.fn((_file: string, args: string[], _options: object, callback: FfmpegCallback) =>
	runFfmpeg(args[args.indexOf('-i') + 1]!.replace(/^file:/, ''), callback)
)

const childProcess = await import('child_process')
jest.unstable_mockModule('child_process', () => ({ ...childProcess, execFile }))

const { prepareWAMessageMedia } = await import('../../Utils/messages')
const { getAudioDuration, getMediaKeys } = await import('../../Utils/messages-media')
const { getVoiceNoteIssues } = await import('../../Utils')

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
		['a file that ends after its headers', oggOpus([]), []]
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

/** A page whose packet doesn't end on it. Checksums are not read here */
const splitPacketPage = (payload: Buffer) => {
	const page = oggPage({ payload, granule: -1, sequence: 1 })
	// the helper ends the packet with an empty segment
	const segments = page[26]! - 1
	return Buffer.concat([page.subarray(0, 26), Buffer.from([segments]), page.subarray(27, 27 + segments), payload])
}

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
