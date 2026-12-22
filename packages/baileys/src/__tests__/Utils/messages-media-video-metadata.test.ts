import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { getVideoMetadata } from '../../Utils/messages-media'
import { ftyp, mdhd, moof, mp4Box, mp4LargeBox, mvhd, ROTATE_90_MATRIX, tkhd, trak, trex } from '../TestUtils/mp4'

const tmpFiles: string[] = []

const writeTmpFile = async (content: Buffer) => {
	const filePath = join(tmpdir(), `test-video-metadata-${Date.now()}-${tmpFiles.length}.mp4`)
	await fs.writeFile(filePath, content)
	tmpFiles.push(filePath)
	return filePath
}

afterAll(async () => {
	await Promise.all(tmpFiles.map(filePath => fs.unlink(filePath).catch(() => {})))
})

describe('getVideoMetadata', () => {
	it('reads duration & size when the moov box comes after the media data', async () => {
		const file = await writeTmpFile(
			Buffer.concat([
				ftyp(),
				mp4Box('mdat', Buffer.alloc(4096)),
				mp4Box(
					'moov',
					mvhd({ timescale: 1000, duration: 34_750 }),
					trak(tkhd({ width: 0, height: 0 }), 'soun'),
					trak(tkhd({ width: 1920, height: 1080 }), 'vide')
				)
			])
		)

		await expect(getVideoMetadata(file)).resolves.toEqual({ seconds: 35, width: 1920, height: 1080 })
	})

	it('reads version 1 mvhd & tkhd boxes', async () => {
		const file = await writeTmpFile(
			Buffer.concat([
				ftyp(),
				mp4Box(
					'moov',
					mvhd({ timescale: 90_000, duration: 90_000 * 600, version: 1 }),
					trak(tkhd({ width: 3840, height: 2160, version: 1 }), 'vide')
				)
			])
		)

		await expect(getVideoMetadata(file)).resolves.toEqual({ seconds: 600, width: 3840, height: 2160 })
	})

	it('swaps width & height of a video recorded with a 90 degree rotation', async () => {
		const file = await writeTmpFile(
			Buffer.concat([
				ftyp(),
				mp4Box(
					'moov',
					mvhd({ timescale: 600, duration: 6000 }),
					trak(tkhd({ width: 1920, height: 1080, matrix: ROTATE_90_MATRIX }), 'vide')
				)
			])
		)

		await expect(getVideoMetadata(file)).resolves.toEqual({ seconds: 10, width: 1080, height: 1920 })
	})

	it('steps over a box whose size is in the 64-bit largesize field', async () => {
		const file = await writeTmpFile(
			Buffer.concat([
				ftyp(),
				mp4LargeBox('mdat', Buffer.alloc(1024)),
				mp4Box('moov', mvhd({ timescale: 1000, duration: 2500 }), trak(tkhd({ width: 640, height: 480 }), 'vide'))
			])
		)

		await expect(getVideoMetadata(file)).resolves.toEqual({ seconds: 3, width: 640, height: 480 })
	})

	it('adds up the fragments of a fragmented video, which has no duration in its headers', async () => {
		const header = tkhd({ width: 640, height: 360 })
		// the track ID, after the version, flags & 32-bit creation and modification times
		header.writeUInt32BE(1, 8 + 12)
		const video = trak(header, 'vide', mdhd({ timescale: 30_000, duration: 0 }))
		const file = await writeTmpFile(
			Buffer.concat([
				ftyp(),
				mp4Box('moov', mvhd({ timescale: 1000, duration: 0 }), video, mp4Box('mvex', trex(1, 1000))),
				moof({ count: 30 }),
				mp4Box('mdat', Buffer.alloc(64)),
				moof({ count: 12 })
			])
		)

		await expect(getVideoMetadata(file)).resolves.toEqual({ seconds: 2, width: 640, height: 360 })
	})

	it('rounds a partial second up, as WhatsApp Web does', async () => {
		const file = await writeTmpFile(
			Buffer.concat([
				ftyp(),
				mp4Box('moov', mvhd({ timescale: 1000, duration: 10_200 }), trak(tkhd({ width: 320, height: 240 }), 'vide'))
			])
		)

		await expect(getVideoMetadata(file)).resolves.toEqual({ seconds: 11, width: 320, height: 240 })
	})

	it('rounds a video shorter than half a second up to 1 second', async () => {
		const file = await writeTmpFile(
			Buffer.concat([
				ftyp(),
				mp4Box('moov', mvhd({ timescale: 1000, duration: 300 }), trak(tkhd({ width: 320, height: 240 }), 'vide'))
			])
		)

		await expect(getVideoMetadata(file)).resolves.toEqual({ seconds: 1, width: 320, height: 240 })
	})

	it('leaves the duration out when the file does not record one', async () => {
		const file = await writeTmpFile(
			Buffer.concat([
				ftyp(),
				mp4Box('moov', mvhd({ timescale: 1000, duration: 0 }), trak(tkhd({ width: 1280, height: 720 }), 'vide'))
			])
		)

		await expect(getVideoMetadata(file)).resolves.toEqual({ width: 1280, height: 720 })
	})

	it('leaves the duration out when it would overflow the uint32 seconds field', async () => {
		const file = await writeTmpFile(
			Buffer.concat([
				ftyp(),
				mp4Box(
					'moov',
					mvhd({ timescale: 1, duration: 2 ** 40, version: 1 }),
					trak(tkhd({ width: 1280, height: 720 }), 'vide')
				)
			])
		)

		await expect(getVideoMetadata(file)).resolves.toEqual({ width: 1280, height: 720 })
	})

	it('skips mvhd & tkhd boxes of a version it does not know the layout of', async () => {
		const file = await writeTmpFile(
			Buffer.concat([
				ftyp(),
				mp4Box(
					'moov',
					mvhd({ timescale: 1000, duration: 5000, version: 2 }),
					trak(tkhd({ width: 1920, height: 1080, version: 2 }), 'vide'),
					trak(tkhd({ width: 640, height: 480 }), 'vide')
				)
			])
		)

		await expect(getVideoMetadata(file)).resolves.toEqual({ width: 640, height: 480 })
	})

	it('returns undefined for a file that is not an MP4', async () => {
		const file = await writeTmpFile(Buffer.from('this is not a video'))

		await expect(getVideoMetadata(file)).resolves.toBeUndefined()
	})

	it('returns undefined for a truncated MP4 whose moov box is cut off', async () => {
		const complete = Buffer.concat([
			ftyp(),
			mp4Box('moov', mvhd({ timescale: 1000, duration: 5000 }), trak(tkhd({ width: 640, height: 480 }), 'vide'))
		])
		const file = await writeTmpFile(complete.subarray(0, complete.length - 40))

		await expect(getVideoMetadata(file)).resolves.toBeUndefined()
	})
})
