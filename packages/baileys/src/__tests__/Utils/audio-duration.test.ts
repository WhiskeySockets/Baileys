import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Readable } from 'stream'
import { fileSource, readAudioDuration } from '../../Utils/audio-duration'
import { getAudioDuration } from '../../Utils/messages-media'
import {
	ADTS_44100,
	adtsFrame,
	amrFrame,
	amrNbFile,
	amrWbFile,
	flacFile,
	id3v2,
	mp3Frame,
	mp3VbriFrame,
	mp3XingFrame,
	oggFile,
	oggFlacHead,
	oggPage,
	opusHead,
	riffChunk,
	speexHead,
	vorbisIdentification,
	wavFile,
	wavFmt
} from '../TestUtils/audio'
import { elst, ftyp, mdhd, mehd, moof, mp4Box, mp4LargeBox, mvhd, soundTrak, tkhd, trak, trex } from '../TestUtils/mp4'

const tmpFiles: string[] = []

const writeTmpFile = async (content: Buffer) => {
	const filePath = join(tmpdir(), `test-audio-duration-${process.pid}-${Date.now()}-${tmpFiles.length}`)
	await fs.writeFile(filePath, content)
	tmpFiles.push(filePath)
	return filePath
}

afterAll(async () => {
	await Promise.all(tmpFiles.map(filePath => fs.unlink(filePath).catch(() => {})))
})

/** the duration read from a buffer, after checking a file path & a stream of the same bytes give the same */
const durationOf = async (content: Buffer) => {
	const fromBuffer = await getAudioDuration(content)
	await expect(getAudioDuration(await writeTmpFile(content))).resolves.toBe(fromBuffer)
	await expect(getAudioDuration(Readable.from([content.subarray(0, 100), content.subarray(100)]))).resolves.toBe(
		fromBuffer
	)
	return fromBuffer
}

const mp3File = (...frames: Buffer[]) => Buffer.concat(frames)
const repeat = (count: number, make: () => Buffer) => Buffer.concat(Array.from({ length: count }, make))

describe('getAudioDuration', () => {
	describe('Ogg', () => {
		it('reads Opus as the last granule position minus the pre-skip, at 48 kHz', async () => {
			await expect(durationOf(oggFile(opusHead(312), 312 + 48000 * 7.5))).resolves.toBe(7.5)
		})

		it('reads Vorbis at the sample rate of its identification header', async () => {
			await expect(durationOf(oggFile(vorbisIdentification(44100), 44100 * 3))).resolves.toBe(3)
		})

		it('reads FLAC in Ogg at the sample rate of its STREAMINFO block', async () => {
			await expect(durationOf(oggFile(oggFlacHead(16000), 16000 * 2.25))).resolves.toBe(2.25)
		})

		it('reads Speex at the sample rate of its header', async () => {
			await expect(durationOf(oggFile(speexHead(16000), 16000 * 3))).resolves.toBe(3)
		})

		it('finds the audio stream after a Skeleton stream', async () => {
			const skeleton = oggPage({ payload: Buffer.from('fishead\0'), granule: 0, serial: 9, headerType: 0x02 })
			await expect(durationOf(Buffer.concat([skeleton, oggFile(opusHead(312), 48312)]))).resolves.toBe(1)
		})

		it('does not look for a stream header past the first pages', async () => {
			const start = oggPage({ payload: Buffer.from('fishead\0'), granule: 0, serial: 9, headerType: 0x02 })
			const later = oggPage({ payload: Buffer.alloc(8), granule: 1, serial: 9, sequence: 1 })
			await expect(durationOf(Buffer.concat([start, later, oggFile(opusHead(0), 48000)]))).resolves.toBeUndefined()
		})

		it('skips a last page on which no packet ends', async () => {
			const file = Buffer.concat([
				oggFile(opusHead(0), 48000 * 4),
				oggPage({ payload: Buffer.alloc(100), granule: -1, sequence: 3 })
			])
			await expect(durationOf(file)).resolves.toBe(4)
		})

		it('ignores pages of other streams & pages that fail their CRC', async () => {
			const file = Buffer.concat([
				oggFile(opusHead(0), 48000 * 4),
				oggPage({ payload: Buffer.alloc(100), granule: 48000 * 99, serial: 0x9999 }),
				oggPage({ payload: Buffer.alloc(100), granule: 48000 * 99, sequence: 3, badCrc: true })
			])
			await expect(durationOf(file)).resolves.toBe(4)
		})

		it('reads a file cut off in the middle of its last page', async () => {
			const file = oggFile(opusHead(0), 48000 * 6)
			await expect(durationOf(file.subarray(0, file.length - 50))).resolves.toBe(3)
		})

		it('returns undefined for an unknown codec, a zero sample rate or a granule below the pre-skip', async () => {
			await expect(durationOf(oggFile(Buffer.from('Speex   '), 48000))).resolves.toBeUndefined()
			await expect(durationOf(oggFile(vorbisIdentification(0), 48000))).resolves.toBeUndefined()
			await expect(durationOf(oggFile(opusHead(3840), 1000))).resolves.toBeUndefined()
		})

		it('returns undefined when every page has a granule of -1', async () => {
			const file = Buffer.concat([
				oggPage({ payload: opusHead(0), granule: -1, headerType: 0x02 }),
				oggPage({ payload: Buffer.alloc(100), granule: -1, sequence: 1 })
			])
			await expect(durationOf(file)).resolves.toBeUndefined()
		})

		it('gives up on a tail stuffed with fake page headers', async () => {
			// each fake header claims a full 64 KiB page, so checking all of their CRCs would be slow
			const fake = Buffer.alloc(27 + 255, 0xff)
			fake.write('OggS', 0, 'latin1')
			fake[4] = 0
			fake[26] = 255
			const file = Buffer.concat([oggFile(opusHead(0), 48000), repeat(1000, () => fake)])
			const started = Date.now()
			await expect(getAudioDuration(file)).resolves.toBeUndefined()
			expect(Date.now() - started).toBeLessThan(2000)
		})
	})

	describe('MP4', () => {
		const m4a = (...moovChildren: Buffer[]) =>
			Buffer.concat([ftyp(), mp4Box('mdat', Buffer.alloc(512)), mp4Box('moov', ...moovChildren)])

		it("prefers the sound track's edit list, which leaves out the encoder's priming samples", async () => {
			const file = m4a(
				mvhd({ timescale: 1000, duration: 7321 }),
				soundTrak({
					media: mdhd({ timescale: 48000, duration: 351_408 }),
					edits: elst([[7300, 1024]])
				})
			)
			await expect(durationOf(file)).resolves.toBe(7.3)
		})

		it('falls back to the media header of the sound track, then the movie header', async () => {
			await expect(
				durationOf(
					m4a(
						mvhd({ timescale: 1000, duration: 9000 }),
						soundTrak({ media: mdhd({ timescale: 44100, duration: 88200 }) })
					)
				)
			).resolves.toBe(2)
			await expect(durationOf(m4a(mvhd({ timescale: 600, duration: 1500 }), soundTrak({})))).resolves.toBe(2.5)
		})

		it('reads the sound track, not a video track before it', async () => {
			const file = m4a(
				mvhd({ timescale: 1000, duration: 10_000 }),
				trak(tkhd({ width: 640, height: 480 }), 'vide'),
				soundTrak({ trackId: 2, media: mdhd({ timescale: 1000, duration: 9500, version: 1 }) })
			)
			await expect(durationOf(file)).resolves.toBe(9.5)
		})

		it('reads the declared length of a fragmented file from mehd', async () => {
			const file = m4a(
				mvhd({ timescale: 1000, duration: 0 }),
				soundTrak({ media: mdhd({ timescale: 48000, duration: 0 }) }),
				mp4Box('mvex', mehd(4200), trex(1, 1024))
			)
			await expect(durationOf(file)).resolves.toBe(4.2)
		})

		it('adds up the fragments of a fragmented file that declares no length', async () => {
			const file = Buffer.concat([
				ftyp(),
				mp4Box(
					'moov',
					mvhd({ timescale: 1000, duration: 0 }),
					soundTrak({ trackId: 1, media: mdhd({ timescale: 48000, duration: 0 }) }),
					mp4Box('mvex', trex(1, 1024))
				),
				// samples with their own durations, with the tfhd default, and with the trex default
				moof({ durations: [1024, 1024, 960] }),
				mp4Box('mdat', Buffer.alloc(64)),
				moof({ defaultDuration: 2048, count: 10 }),
				moof({ count: 20 }),
				moof({ trackId: 7, defaultDuration: 48000, count: 100 })
			])
			await expect(durationOf(file)).resolves.toBe((1024 + 1024 + 960 + 2048 * 10 + 1024 * 20) / 48000)
		})

		it('adds the fragments to a file that starts with ordinary samples', async () => {
			const hybrid = (start: number | undefined, edits?: Buffer, before = Buffer.alloc(0)) =>
				Buffer.concat([
					ftyp(),
					mp4Box(
						'moov',
						mvhd({ timescale: 1000, duration: 2000 }),
						soundTrak({ media: mdhd({ timescale: 48000, duration: 96_000 }), edits }),
						mp4Box('mvex', trex(1, 1024))
					),
					before,
					moof({ defaultDuration: 48_000, count: 3, start })
				])
			await expect(durationOf(hybrid(96_000))).resolves.toBe(5)
			// tfdt is optional
			await expect(durationOf(hybrid(undefined))).resolves.toBe(5)
			// fragments that start before the declared end are part of it
			await expect(durationOf(hybrid(0))).resolves.toBe(2)
			// also when an empty fragment without a start time comes before them
			await expect(durationOf(hybrid(0, undefined, moof({ count: 0 })))).resolves.toBe(2)
			// an edit list that plays into the fragments covers the whole file, a shorter one only the first part
			await expect(durationOf(hybrid(96_000, elst([[4000, 48_000]])))).resolves.toBe(4)
			await expect(durationOf(hybrid(96_000, elst([[1900, 1024]])))).resolves.toBe(5)
		})

		it('reads the headers of tiny boxes in a few file reads', async () => {
			const tiny = Buffer.from('00000008667265650000000866726565', 'hex')
			const filePath = await writeTmpFile(repeat(30_000, () => tiny))
			const file = await fs.open(filePath, 'r')
			try {
				let reads = 0
				const read = file.read.bind(file) as (...args: unknown[]) => Promise<unknown>
				const counting = { stat: () => file.stat(), read: (...args: unknown[]) => (reads++, read(...args)) }
				await readAudioDuration(await fileSource(counting as unknown as fs.FileHandle))
				expect(reads).toBeLessThan(200)
			} finally {
				await file.close()
			}
		})

		it('returns undefined for a trun claiming more samples than its box holds', async () => {
			const file = Buffer.concat([
				ftyp(),
				mp4Box(
					'moov',
					mvhd({ timescale: 1000, duration: 0 }),
					soundTrak({ media: mdhd({ timescale: 48000, duration: 0 }) })
				),
				moof({ durations: [1024], declaredCount: 0xffffffff })
			])
			await expect(durationOf(file)).resolves.toBeUndefined()
		})

		it('ignores an edit list with an absurd entry count', async () => {
			const file = m4a(
				mvhd({ timescale: 1000, duration: 9000 }),
				soundTrak({ media: mdhd({ timescale: 1000, duration: 3000 }), edits: elst([[100, 0]], { count: 0xffffffff }) })
			)
			await expect(durationOf(file)).resolves.toBe(3)
		})

		it('returns undefined for a box whose 64-bit size runs past the end of the file', async () => {
			const huge = mp4LargeBox('moov', mvhd({ timescale: 1000, duration: 5000 }))
			huge.writeBigUInt64BE(0x7fffffffffffffffn, 8)
			await expect(durationOf(Buffer.concat([ftyp(), huge]))).resolves.toBeUndefined()
		})

		it('returns undefined for a zero timescale', async () => {
			await expect(durationOf(m4a(mvhd({ timescale: 0, duration: 5000 })))).resolves.toBeUndefined()
		})

		it('stops listing boxes in a file made of tiny boxes', async () => {
			const tiny = Buffer.from('00000008667265650000000866726565', 'hex')
			const file = Buffer.concat([
				ftyp(),
				mp4Box(
					'moov',
					repeat(100_000, () => tiny)
				)
			])
			await expect(durationOf(file)).resolves.toBeUndefined()
			// three passes (buffer, file, stream) over 100k boxes; slow CI runners need more than 5 s
		}, 30_000)
	})

	describe('MP3', () => {
		it('reads the frame count of a Xing header', async () => {
			const file = mp3File(mp3XingFrame(300), ...Array.from({ length: 5 }, () => mp3Frame()))
			await expect(durationOf(file)).resolves.toBeCloseTo((300 * 1152) / 44100, 6)
		})

		it('reads the frame count of an Info header after an ID3v2 tag', async () => {
			const file = mp3File(id3v2(2000), mp3XingFrame(100, 'Info'), mp3Frame(), mp3Frame())
			await expect(durationOf(file)).resolves.toBeCloseTo((100 * 1152) / 44100, 6)
		})

		it('reads the frame count of a VBRI header', async () => {
			const file = mp3File(mp3VbriFrame(250), mp3Frame(), mp3Frame())
			await expect(durationOf(file)).resolves.toBeCloseTo((250 * 1152) / 44100, 6)
		})

		it('counts the frames of a file without a frame count header, leaving out ID3 tags', async () => {
			const frames = repeat(100, () => mp3Frame())
			const id3v1 = Buffer.concat([Buffer.from('TAG', 'latin1'), Buffer.alloc(125)])
			const file = mp3File(id3v2(500), frames, id3v1)
			await expect(durationOf(file)).resolves.toBeCloseTo((100 * 1152) / 44100, 6)
		})

		it('does not take the bitrate of the first frame for that of the whole file', async () => {
			// 32 kbps frames are 104 bytes long, a quarter of the 128 kbps ones after them
			const slow = repeat(2, () => mp3Frame({ bitrateIndex: 1 }).subarray(0, 104))
			const file = Buffer.concat([slow, repeat(98, () => mp3Frame())])
			await expect(durationOf(file)).resolves.toBeCloseTo((100 * 1152) / 44100, 6)
		})

		it('estimates what follows a damaged frame from the frames before it', async () => {
			const frames = repeat(50, () => mp3Frame())
			const file = Buffer.concat([frames, Buffer.alloc(417, 0x11), frames.subarray(0, 417 * 49)])
			await expect(durationOf(file)).resolves.toBeCloseTo((100 * 1152) / 44100, 6)
		})

		it('estimates a file with too many frames to count only once', async () => {
			// 32 kbps at 44.1 kHz, 104 bytes a frame
			const frame = mp3Frame({ bitrateIndex: 1 }).subarray(0, 104)
			const frames = 2 << 20
			const block = repeat(1300, () => frame)
			const source = {
				size: frames * 104,
				read: async (offset: number, length: number) => {
					const from = offset % 104
					return block.subarray(from, from + Math.min(length, 128 * 1024, frames * 104 - offset))
				}
			}
			await expect(readAudioDuration(source)).resolves.toBeCloseTo((frames * 1152) / 44100, 3)
		})

		it('finds the first frame after junk following an ID3v2 tag', async () => {
			const file = mp3File(id3v2(100), Buffer.alloc(33, 0xff), mp3XingFrame(50), mp3Frame())
			await expect(durationOf(file)).resolves.toBeCloseTo((50 * 1152) / 44100, 6)
		})

		it('returns undefined for the free bitrate & for a lone frame sync', async () => {
			await expect(durationOf(repeat(3, () => mp3Frame({ bitrateIndex: 0 })))).resolves.toBeUndefined()
			await expect(durationOf(Buffer.concat([mp3Frame(), Buffer.alloc(5000, 0x11)]))).resolves.toBeUndefined()
		})

		it('returns undefined for an ID3v2 tag larger than the file', async () => {
			const tag = id3v2(0)
			tag.fill(0x7f, 6, 10)
			await expect(durationOf(Buffer.concat([tag, mp3Frame()]))).resolves.toBeUndefined()
		})
	})

	describe('AAC (ADTS)', () => {
		it('counts frames of 1024 samples per raw data block', async () => {
			const file = Buffer.concat([repeat(40, () => adtsFrame()), adtsFrame({ blocks: 4 })])
			await expect(durationOf(file)).resolves.toBeCloseTo(((40 + 4) * 1024) / 44100, 9)
		})

		it('skips an ID3v2 tag', async () => {
			const file = Buffer.concat([id3v2(64), repeat(10, () => adtsFrame({ sampleRateIndex: 3 }))])
			await expect(durationOf(file)).resolves.toBeCloseTo((10 * 1024) / 48000, 9)
		})

		it('stops at a frame length too short to move forward, or a frame cut short', async () => {
			const file = Buffer.concat([
				repeat(5, () => adtsFrame()),
				adtsFrame({ declaredLength: 0 }),
				repeat(5, () => adtsFrame())
			])
			await expect(durationOf(file)).resolves.toBeCloseTo((5 * 1024) / 44100, 9)
			const cut = repeat(5, () => adtsFrame())
			await expect(durationOf(cut.subarray(0, cut.length - 1))).resolves.toBeCloseTo((4 * 1024) / 44100, 9)
		})

		it('returns undefined for an invalid sample rate', async () => {
			await expect(durationOf(repeat(5, () => adtsFrame({ sampleRateIndex: 13 })))).resolves.toBeUndefined()
		})

		it('estimates the rest of a file with more frames than it walks', async () => {
			// 1.5M frames of 7 bytes each, more than the 1M walked
			const file = repeat(1_500_000 / 1000, () =>
				repeat(1000, () => adtsFrame({ sampleRateIndex: ADTS_44100, payload: 0 }))
			)
			const duration = await getAudioDuration(file)
			expect(duration).toBeCloseTo((1_500_000 * 1024) / 44100, 3)
		})
	})

	describe('WAV', () => {
		it('divides the data chunk size by the byte rate', async () => {
			const file = wavFile(
				wavFmt({ sampleRate: 8000 }),
				riffChunk('LIST', Buffer.alloc(31)),
				riffChunk('data', Buffer.alloc(16000 * 3))
			)
			await expect(durationOf(file)).resolves.toBe(3)
		})

		it('uses the bytes present when the data size is unset or larger than the file', async () => {
			await expect(
				durationOf(wavFile(wavFmt({ sampleRate: 8000 }), riffChunk('data', Buffer.alloc(8000), 0xffffffff)))
			).resolves.toBe(0.5)
			await expect(
				durationOf(wavFile(wavFmt({ sampleRate: 8000 }), riffChunk('data', Buffer.alloc(8000), 0)))
			).resolves.toBe(0.5)
		})

		it('reads the data size of an RF64 file from its ds64 chunk', async () => {
			const ds64 = Buffer.alloc(28)
			ds64.writeBigUInt64LE(8000n, 8)
			const file = wavFile(
				riffChunk('ds64', ds64),
				wavFmt({ sampleRate: 8000 }),
				riffChunk('data', Buffer.alloc(8000), 0xffffffff),
				riffChunk('LIST', Buffer.alloc(4000))
			)
			file.write('RF64', 0, 'latin1')
			await expect(durationOf(file)).resolves.toBe(0.5)
		})

		it('returns undefined for a zero byte rate or a missing fmt chunk', async () => {
			const zeroRate = wavFmt({ sampleRate: 8000 })
			zeroRate.writeUInt32LE(0, 16)
			await expect(durationOf(wavFile(zeroRate, riffChunk('data', Buffer.alloc(800))))).resolves.toBeUndefined()
			await expect(durationOf(wavFile(riffChunk('data', Buffer.alloc(800))))).resolves.toBeUndefined()
		})
	})

	describe('AMR', () => {
		it('counts 20 ms frames of AMR-NB & AMR-WB', async () => {
			await expect(durationOf(amrNbFile(250))).resolves.toBeCloseTo(5, 9)
			await expect(durationOf(amrWbFile(100))).resolves.toBeCloseTo(2, 9)
		})

		it('counts silence & "no data" frames', async () => {
			const file = Buffer.concat([amrNbFile(10), amrFrame(8, 6), amrFrame(15, 1), amrFrame(15, 1)])
			await expect(durationOf(file)).resolves.toBeCloseTo(0.26, 9)
		})

		it('stops at the first byte that is not a frame header', async () => {
			const file = Buffer.concat([amrNbFile(10), Buffer.alloc(320, 0xff)])
			await expect(durationOf(file)).resolves.toBeCloseTo(0.2, 9)
		})
	})

	describe('FLAC', () => {
		it('divides the total samples of STREAMINFO by its sample rate', async () => {
			await expect(durationOf(flacFile(44100, 44100 * 61))).resolves.toBe(61)
		})

		it('returns undefined when the total is unknown', async () => {
			await expect(durationOf(flacFile(44100, 0))).resolves.toBeUndefined()
		})
	})

	describe('any input', () => {
		it('returns undefined for unknown formats & empty input', async () => {
			await expect(durationOf(Buffer.from('%PDF-1.7 not audio at all'))).resolves.toBeUndefined()
			await expect(getAudioDuration(Buffer.alloc(0))).resolves.toBeUndefined()
		})

		it('never throws on random bytes or on any truncation of a valid file', async () => {
			let seed = 42
			const random = (length: number) =>
				Buffer.from(Array.from({ length }, () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) & 0xff))
			for (let i = 0; i < 200; i++) {
				const duration = await getAudioDuration(random(1 + ((i * 37) % 3000)))
				expect(duration === undefined || (Number.isFinite(duration) && duration > 0)).toBe(true)
			}

			const valid = [
				oggFile(opusHead(312), 48000 * 2),
				Buffer.concat([
					ftyp(),
					mp4Box('moov', mvhd({ timescale: 1000, duration: 5000 }), soundTrak({ edits: elst([[5000, 0]]) }))
				]),
				mp3File(id3v2(20), mp3XingFrame(10), mp3Frame()),
				repeat(10, () => adtsFrame()),
				wavFile(wavFmt({}), riffChunk('data', Buffer.alloc(1600))),
				amrWbFile(10),
				flacFile(8000, 8000)
			]
			for (const file of valid) {
				for (let length = 0; length < file.length; length += 7) {
					const duration = await getAudioDuration(file.subarray(0, length))
					expect(duration === undefined || (Number.isFinite(duration) && duration > 0)).toBe(true)
				}
			}
		})

		it('stops reading a stream past 64 MiB', async () => {
			const chunk = Buffer.alloc(1024 * 1024)
			let read = 0
			const stream = Readable.from(
				(function* () {
					yield amrNbFile(1)
					for (; read < 100; read++) {
						yield chunk
					}
				})()
			)
			await expect(getAudioDuration(stream)).resolves.toBeUndefined()
			expect(read).toBeLessThan(70)
		})

		it('rejects when the file cannot be opened', async () => {
			await expect(getAudioDuration(join(tmpdir(), 'no-such-audio-file.ogg'))).rejects.toThrow('ENOENT')
		})
	})
})
