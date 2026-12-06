import { jest } from '@jest/globals'
import { Jimp } from 'jimp'

const sharp = jest.requireActual<typeof import('sharp').default>('sharp')
const loadSharp = jest.fn(() => {
	throw new Error('sharp unavailable')
})
jest.unstable_mockModule('sharp', loadSharp)

const { resizeImageForStandardUpload } = await import('../../Utils/media-image')

describe('resizeImageForStandardUpload with Jimp', () => {
	it('applies EXIF orientation before scaling and encoding the standard copy', async () => {
		const original = await sharp({
			create: { width: 2000, height: 1000, channels: 3, background: 'blue' }
		})
			.jpeg()
			.withMetadata({ orientation: 6 })
			.toBuffer()

		const result = await resizeImageForStandardUpload(original)
		expect(loadSharp).toHaveBeenCalled()
		expect(result).toMatchObject({ width: 800, height: 1600 })

		const encoded = await Jimp.read(result.buffer)
		expect(encoded.mime).toBe('image/jpeg')
		expect(encoded.width).toBe(result.width)
		expect(encoded.height).toBe(result.height)
	})
})
