import { randomBytes } from 'crypto'
import * as fs from 'fs'
import { tmpdir } from 'os'
import * as path from 'path'
import { Readable } from 'stream'
import { fileURLToPath } from 'url'
import type { AnyMediaMessageContent, WAMediaUploadFunction } from '../../Types'
import { generateWAMessageContent, prepareWAMessageMedia } from '../../Utils/messages'
import { riffChunk, wavFile, wavFmt } from '../TestUtils/audio'
import { ftyp, mp4Box, mvhd, tkhd, trak } from '../TestUtils/mp4'

const upload: WAMediaUploadFunction = async () => ({
	mediaUrl: 'https://mmg.whatsapp.net/v/t62.7161-24/test.enc',
	directPath: '/v/t62.7161-24/test.enc'
})

const mdat = mp4Box('mdat', Buffer.alloc(2048))
const moov = mp4Box(
	'moov',
	mvhd({ timescale: 1000, duration: 34_750 }),
	trak(tkhd({ width: 1920, height: 1080 }), 'vide')
)
const video = Buffer.concat([ftyp(), mdat, moov])
const streamableVideo = Buffer.concat([ftyp(), moov, mdat])

describe('prepareWAMessageMedia', () => {
	it('fills in the duration & size of a video from the file', async () => {
		const { videoMessage } = await prepareWAMessageMedia({ video }, { upload })

		expect(videoMessage).toMatchObject({ seconds: 35, width: 1920, height: 1080 })
	})

	it('fills in a video note the same way', async () => {
		const { ptvMessage } = await prepareWAMessageMedia({ video, ptv: true }, { upload })

		expect(ptvMessage).toMatchObject({ seconds: 35, width: 1920, height: 1080 })
	})

	it('keeps what the caller set on a video note', async () => {
		const content = {
			video,
			seconds: 7,
			width: 480,
			height: 480,
			jpegThumbnail: Buffer.from('thumb').toString('base64'),
			mimetype: 'video/quicktime',
			contextInfo: { isForwarded: true }
		}
		const { ptvMessage, videoMessage } = await generateWAMessageContent({ ...content, ptv: true }, { upload })
		const ordinary = await generateWAMessageContent(content, { upload })

		expect(videoMessage).toBeFalsy()
		expect(Buffer.from(ptvMessage!.jpegThumbnail!).toString()).toBe('thumb')
		// the same fields as an ordinary video, except those of this one upload
		const upload1 = { mediaKey: 0, fileEncSha256: 0, streamingSidecar: 0, mediaKeyTimestamp: 0 }
		expect({ ...ptvMessage, ...upload1 }).toEqual({ ...ordinary.videoMessage, ...upload1 })
	})

	it('fills in a video sent to a channel the same way', async () => {
		const { videoMessage } = await prepareWAMessageMedia({ video }, { upload, jid: '120363000000000000@newsletter' })

		expect(videoMessage).toMatchObject({ seconds: 35, width: 1920, height: 1080 })
	})

	it('keeps the duration & size the caller set', async () => {
		const { videoMessage } = await prepareWAMessageMedia({ video, seconds: 7, width: 480, height: 848 }, { upload })

		expect(videoMessage).toMatchObject({ seconds: 7, width: 480, height: 848 })
	})

	it('fills in only the duration when the caller set the size', async () => {
		const { videoMessage } = await prepareWAMessageMedia({ video, width: 480, height: 848 }, { upload })

		expect(videoMessage).toMatchObject({ seconds: 35, width: 480, height: 848 })
	})

	describe('the unencrypted copy of the media', () => {
		/** the copies of `media` that are there while it is uploaded; other tests have files in the same folder */
		const copiesDuring = async (content: AnyMediaMessageContent, media: Buffer) => {
			let copies: string[] = []
			const message = await prepareWAMessageMedia(content, {
				upload: async (file, opts) => {
					copies = fs.readdirSync(tmpdir()).filter(name => {
						if (!name.endsWith('-original')) return false
						try {
							return fs.readFileSync(path.join(tmpdir(), name)).equals(media)
						} catch {
							// deleted in the meantime
							return false
						}
					})
					return upload(file, opts)
				}
			})
			return { message, copies }
		}

		const uniqueVideo = () => Buffer.concat([video, mp4Box('free', randomBytes(32))])

		it('is not made for a Buffer, and the details are still filled in', async () => {
			const media = uniqueVideo()
			const sentVideo = await copiesDuring({ video: media, jpegThumbnail: '' }, media)
			expect(sentVideo.copies).toEqual([])
			expect(sentVideo.message.videoMessage).toMatchObject({ seconds: 35, width: 1920, height: 1080 })

			const wav = wavFile(wavFmt({}), riffChunk('data', randomBytes(48_000)))
			const sentAudio = await copiesDuring({ audio: wav }, wav)
			expect(sentAudio.copies).toEqual([])
			expect(sentAudio.message.audioMessage?.mimetype).toBe('audio/wav')
			expect(sentAudio.message.audioMessage?.seconds).toBeGreaterThan(0)
		})

		it('is not needed when the app uses the Buffer again during the upload', async () => {
			const media = uniqueVideo()
			const { videoMessage } = await prepareWAMessageMedia(
				{ video: media, jpegThumbnail: '' },
				{
					upload: async (file, opts) => {
						media.fill(0)
						return upload(file, opts)
					}
				}
			)
			expect(videoMessage).toMatchObject({ seconds: 35, width: 1920, height: 1080 })
		})

		it('is made for a video in a Buffer that needs a thumbnail, as ffmpeg reads a file', async () => {
			const media = uniqueVideo()
			const { copies } = await copiesDuring({ video: media }, media)
			expect(copies).toHaveLength(1)
		})

		it('is made for a stream, which can only be read once', async () => {
			const media = uniqueVideo()
			const { message, copies } = await copiesDuring(
				{ video: { stream: Readable.from([media]) }, jpegThumbnail: '' },
				media
			)
			expect(copies).toHaveLength(1)
			expect(message.videoMessage).toMatchObject({ seconds: 35, width: 1920, height: 1080 })
		})
	})

	it.each([
		['thumbnail-link', 'thumbnail-link'],
		// has its own keys but no upload path
		['ptt', 'audio']
	] as const)('uploads audio with the %s override as %s', async (mediaTypeOverride, expected) => {
		const uploaded: string[] = []
		await prepareWAMessageMedia(
			{ audio: Buffer.alloc(64), seconds: 1 },
			{
				mediaTypeOverride,
				upload: async (file, opts) => {
					uploaded.push(opts.mediaType)
					return upload(file, opts)
				}
			}
		)

		expect(uploaded).toEqual([expected])
	})

	it('still sends a video it cannot read metadata from', async () => {
		const { videoMessage } = await prepareWAMessageMedia({ video: Buffer.from('not an mp4') }, { upload })

		expect(videoMessage?.directPath).toBe('/v/t62.7161-24/test.enc')
		expect(videoMessage?.seconds).toBeFalsy()
		expect(videoMessage?.width).toBeFalsy()
	})

	it('carries a streaming sidecar on the video message', async () => {
		const { videoMessage } = await prepareWAMessageMedia({ video: streamableVideo }, { upload })

		expect(videoMessage?.streamingSidecar?.length).toBe(10)
	})

	it('leaves the streaming sidecar out for a video that cannot play while it downloads', async () => {
		const { videoMessage } = await prepareWAMessageMedia({ video }, { upload })

		expect(videoMessage?.seconds).toBe(35)
		expect(videoMessage?.streamingSidecar).toBeFalsy()
	})

	it('carries a streaming sidecar on the audio message', async () => {
		const { audioMessage } = await prepareWAMessageMedia({ audio: Buffer.alloc(2048), seconds: 3 }, { upload })

		expect(audioMessage?.streamingSidecar?.length).toBe(10)
	})

	it('replaces a caller-supplied streaming sidecar with the fresh one', async () => {
		const stale = Buffer.alloc(10, 9)
		const { videoMessage } = await prepareWAMessageMedia({ video: streamableVideo, streamingSidecar: stale } as any, {
			upload
		})

		expect(videoMessage?.streamingSidecar?.length).toBe(10)
		expect(Buffer.from(videoMessage!.streamingSidecar!)).not.toEqual(stale)
	})

	it('leaves the streaming sidecar unset for channel media', async () => {
		const { videoMessage } = await prepareWAMessageMedia({ video, streamingSidecar: Buffer.alloc(10, 9) } as any, {
			upload,
			jid: '120363000000000000@newsletter'
		})

		expect(videoMessage?.streamingSidecar).toBeFalsy()
	})

	it('sets document title from fileName and carries jpegThumbnail and pageCount', async () => {
		const thumb = Buffer.from([0xff, 0xd8, 0xff, 0xd9])
		const { documentMessage } = await prepareWAMessageMedia(
			{
				document: Buffer.from('%PDF-1.4'),
				mimetype: 'application/pdf',
				fileName: 'report.pdf',
				pageCount: 12,
				jpegThumbnail: thumb
			},
			{ upload }
		)

		expect(documentMessage?.fileName).toBe('report.pdf')
		expect(documentMessage?.title).toBe('report.pdf')
		expect(documentMessage?.pageCount).toBe(12)
		expect(Buffer.from(documentMessage!.jpegThumbnail!)).toEqual(thumb)
	})

	it('accepts a base64 document jpegThumbnail and preserves an explicit title', async () => {
		const thumb = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
		const { documentMessage } = await prepareWAMessageMedia(
			{
				document: Buffer.from('%PDF-1.4'),
				mimetype: 'application/pdf',
				fileName: 'report.pdf',
				title: 'Q4 Report',
				jpegThumbnail: thumb.toString('base64')
			},
			{ upload }
		)

		expect(documentMessage?.fileName).toBe('report.pdf')
		expect(documentMessage?.title).toBe('Q4 Report')
		expect(Buffer.from(documentMessage!.jpegThumbnail!)).toEqual(thumb)
	})

	it('leaves out an invalid pageCount, also when the upload is cached', async () => {
		const store = new Map<string, unknown>()
		const mediaCache = {
			get: <T>(key: string) => store.get(key) as T | undefined,
			set: (key: string, value: unknown) => void store.set(key, value),
			del: (key: string) => void store.delete(key),
			flushAll: () => store.clear()
		}
		const url = `data:application/pdf;base64,${Buffer.from('%PDF-1.4').toString('base64')}`
		const prepare = (pageCount: number) =>
			prepareWAMessageMedia({ document: { url }, mimetype: 'application/pdf', pageCount }, { upload, mediaCache })

		expect((await prepare(12)).documentMessage?.pageCount).toBe(12)
		expect(store.size).toBe(1)
		expect((await prepare(NaN)).documentMessage?.pageCount).toBeFalsy()
	})

	it('defaults both fileName and title to "file" when fileName is omitted', async () => {
		const { documentMessage } = await prepareWAMessageMedia(
			{
				document: Buffer.from('%PDF-1.4'),
				mimetype: 'application/pdf'
			},
			{ upload }
		)

		expect(documentMessage?.fileName).toBe('file')
		expect(documentMessage?.title).toBe('file')
	})
})

describe('prepareWAMessageMedia sidecars', () => {
	const mediaFixturesDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/media')
	const readFixture = (name: string) => fs.readFileSync(path.join(mediaFixturesDir, name))

	it('drops caller-supplied sidecar fields', async () => {
		const { imageMessage } = await prepareWAMessageMedia(
			{
				image: Buffer.from('not a jpeg'),
				scansSidecar: Buffer.alloc(10),
				scanLengths: [1, 2, 3],
				firstScanSidecar: Buffer.alloc(10),
				firstScanLength: 5,
				jpegThumbnail: ''
			} as never,
			{ upload }
		)
		expect(imageMessage?.scansSidecar).toBeFalsy()
		expect(imageMessage?.scanLengths?.length).toBeFalsy()
		expect(imageMessage?.firstScanSidecar).toBeFalsy()
		expect(imageMessage?.firstScanLength).toBeFalsy()
	})

	it('attaches scansSidecar and scanLengths for a real progressive JPEG and omits them for baseline', async () => {
		const prog = readFixture('progressive.jpg')
		const { imageMessage: progMsg } = await prepareWAMessageMedia({ image: prog, jpegThumbnail: '' }, { upload })
		expect(progMsg?.scanLengths?.length).toBeGreaterThanOrEqual(3)
		expect(progMsg?.scansSidecar?.length).toBe(progMsg!.scanLengths!.length * 10)

		const base = readFixture('baseline.jpg')
		const { imageMessage: baseMsg } = await prepareWAMessageMedia({ image: base, jpegThumbnail: '' }, { upload })
		expect(baseMsg?.scansSidecar).toBeFalsy()
		expect(baseMsg?.scanLengths?.length).toBeFalsy()
	})

	it('attaches firstFrameSidecar and firstFrameLength for a real animated WebP sticker and omits them for static', async () => {
		const { stickerMessage: animMsg } = await prepareWAMessageMedia(
			{ sticker: readFixture('animated.webp') },
			{ upload }
		)
		expect(animMsg?.isAnimated).toBe(true)
		expect(animMsg?.firstFrameLength).toBe(328)
		expect(animMsg?.firstFrameSidecar?.length).toBe(10)

		const { stickerMessage: staticMsg } = await prepareWAMessageMedia(
			{ sticker: readFixture('static.webp') },
			{ upload }
		)
		expect(staticMsg?.isAnimated).toBe(false)
		expect(staticMsg?.firstFrameLength).toBeFalsy()
		expect(staticMsg?.firstFrameSidecar).toBeFalsy()
	})

	it('attaches streamingSidecar and metadata for a real MP4 video', async () => {
		const { videoMessage } = await prepareWAMessageMedia(
			{ video: readFixture('sample.mp4'), jpegThumbnail: '' },
			{ upload }
		)
		expect(videoMessage?.streamingSidecar?.length).toBe(10)
		expect(videoMessage).toMatchObject({ seconds: 1, width: 32, height: 32 })
	})

	it('omits sidecars for unencrypted channel media even for progressive JPEG and animated WebP', async () => {
		const jid = '120363000000000000@newsletter'
		const { imageMessage } = await prepareWAMessageMedia(
			{
				image: readFixture('progressive.jpg'),
				scansSidecar: Buffer.alloc(10, 1),
				scanLengths: [1, 2, 3],
				jpegThumbnail: ''
			} as never,
			{ upload, jid }
		)
		expect(imageMessage?.scansSidecar).toBeFalsy()
		expect(imageMessage?.scanLengths?.length).toBeFalsy()

		const { stickerMessage } = await prepareWAMessageMedia(
			{
				sticker: readFixture('animated.webp'),
				firstFrameSidecar: Buffer.alloc(10, 1),
				firstFrameLength: 328
			} as never,
			{ upload, jid }
		)
		expect(stickerMessage?.firstFrameSidecar).toBeFalsy()
		expect(stickerMessage?.firstFrameLength).toBeFalsy()
	})
})
