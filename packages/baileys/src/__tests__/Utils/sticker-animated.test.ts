import { jest } from '@jest/globals'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Readable } from 'stream'
import { prepareWAMessageMedia } from '../../Utils/messages'
import { isAnimatedWebp } from '../../Utils/messages-media'

/** Minimal extended-format WebP header: RIFF size, WEBP, VP8X chunk with the given flags byte */
const vp8xWebp = (flags: number) => {
	const buf = Buffer.alloc(30)
	buf.write('RIFF', 0, 'latin1')
	buf.writeUInt32LE(buf.length - 8, 4)
	buf.write('WEBP', 8, 'latin1')
	buf.write('VP8X', 12, 'latin1')
	buf.writeUInt32LE(10, 16)
	buf[20] = flags
	return buf
}

/** Simple (lossy) WebP header: the first chunk is VP8, which is never animated */
const simpleWebp = () => {
	const buf = Buffer.alloc(30)
	buf.write('RIFF', 0, 'latin1')
	buf.writeUInt32LE(buf.length - 8, 4)
	buf.write('WEBP', 8, 'latin1')
	buf.write('VP8 ', 12, 'latin1')
	return buf
}

const ANIMATION_FLAG = 0x02
const ALPHA_FLAG = 0x10

describe('isAnimatedWebp', () => {
	it('detects the animation flag in a VP8X header', () => {
		expect(isAnimatedWebp(vp8xWebp(ANIMATION_FLAG))).toBe(true)
		expect(isAnimatedWebp(vp8xWebp(ANIMATION_FLAG | ALPHA_FLAG))).toBe(true)
	})

	it('returns false for static WebP files', () => {
		expect(isAnimatedWebp(vp8xWebp(ALPHA_FLAG))).toBe(false)
		expect(isAnimatedWebp(simpleWebp())).toBe(false)
	})

	it('returns false for non-WebP or truncated data', () => {
		expect(isAnimatedWebp(Buffer.from('not a webp file at all'))).toBe(false)
		expect(isAnimatedWebp(vp8xWebp(ANIMATION_FLAG).subarray(0, 20))).toBe(false)
		expect(isAnimatedWebp(Buffer.alloc(0))).toBe(false)
	})
})

describe('prepareWAMessageMedia sticker isAnimated', () => {
	const upload = jest.fn(async () => ({ mediaUrl: 'https://mmg.whatsapp.net/test', directPath: '/test' }))
	const tmpFiles: string[] = []

	beforeEach(() => upload.mockClear())
	afterAll(async () => {
		await Promise.all(tmpFiles.map(file => fs.unlink(file).catch(() => {})))
	})

	it('sets isAnimated for an animated WebP buffer', async () => {
		const msg = await prepareWAMessageMedia({ sticker: vp8xWebp(ANIMATION_FLAG) }, { upload })
		expect(upload).toHaveBeenCalledTimes(1)
		expect(msg.stickerMessage?.isAnimated).toBe(true)
	})

	it('sets isAnimated for an animated WebP passed as a stream', async () => {
		const msg = await prepareWAMessageMedia(
			{ sticker: { stream: Readable.from([vp8xWebp(ANIMATION_FLAG)]) } },
			{ upload }
		)
		expect(msg.stickerMessage?.isAnimated).toBe(true)
	})

	it('sets isAnimated for an animated WebP passed as a local file url', async () => {
		const file = join(tmpdir(), `test-sticker-${Date.now()}.webp`)
		await fs.writeFile(file, vp8xWebp(ANIMATION_FLAG))
		tmpFiles.push(file)

		const msg = await prepareWAMessageMedia({ sticker: { url: file } }, { upload })
		expect(msg.stickerMessage?.isAnimated).toBe(true)
	})

	it('sets isAnimated for an animated WebP sent to a channel', async () => {
		const msg = await prepareWAMessageMedia(
			{ sticker: vp8xWebp(ANIMATION_FLAG) },
			{ upload, jid: '120363000000000000@newsletter' }
		)
		expect(msg.stickerMessage?.isAnimated).toBe(true)
	})

	it('leaves a static WebP unanimated', async () => {
		const msg = await prepareWAMessageMedia({ sticker: vp8xWebp(ALPHA_FLAG) }, { upload })
		expect(msg.stickerMessage?.isAnimated).toBeFalsy()

		const streamed = await prepareWAMessageMedia({ sticker: { stream: Readable.from([simpleWebp()]) } }, { upload })
		expect(streamed.stickerMessage?.isAnimated).toBeFalsy()
	})

	it('keeps an explicit isAnimated from the caller', async () => {
		const msg = await prepareWAMessageMedia({ sticker: simpleWebp(), isAnimated: true }, { upload })
		expect(msg.stickerMessage?.isAnimated).toBe(true)

		const msg2 = await prepareWAMessageMedia({ sticker: vp8xWebp(ANIMATION_FLAG), isAnimated: false }, { upload })
		expect(msg2.stickerMessage?.isAnimated).toBe(false)
	})
})
