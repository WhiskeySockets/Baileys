import { jest } from '@jest/globals'
import { Transformer } from '@napi-rs/image'

// Simulate an install with @napi-rs/image and jimp but no sharp: the
// sticker converter must not hide jimp, which cover conversion still needs.
jest.unstable_mockModule('sharp', () => ({}))
jest.unstable_mockModule('jimp', () => ({
	Jimp: {
		read: async () => {
			throw new Error('jimp is only checked for presence in this test')
		}
	}
}))

const { convertImageToWebp, getImageProcessingLibrary } = await import('../../Utils/media-image')

describe('image backend selection without sharp', () => {
	it('keeps both @napi-rs/image and jimp available', async () => {
		const lib = await getImageProcessingLibrary()
		expect('sharp' in lib).toBe(false)
		expect('image' in lib).toBe(true)
		expect('jimp' in lib).toBe(true)
	})

	it('pads a non-square image to the requested dimensions', async () => {
		const pixels = Buffer.alloc(1024 * 512 * 4, 255)
		const png = await Transformer.fromRgbaPixels(pixels, 1024, 512).png()

		const webp = await convertImageToWebp(png, 512, 512)
		const metadata = await new Transformer(webp).metadata()
		expect(metadata.width).toBe(512)
		expect(metadata.height).toBe(512)
	})
})
