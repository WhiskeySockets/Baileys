import { jest } from '@jest/globals'
import { promises as fs } from 'fs'
import { fileURLToPath } from 'url'

const missing = () => {
	throw new Error('Cannot find package')
}

jest.unstable_mockModule('sharp', missing)
jest.unstable_mockModule('jimp', missing)

const { extractImageThumb } = await import('../../Utils/messages-media')

describe('extractImageThumb without sharp and jimp', () => {
	it('makes a thumbnail of a JPEG', async () => {
		const jpeg = await fs.readFile(fileURLToPath(new URL('../../../Media/cat.jpeg', import.meta.url)))
		const { buffer, original } = await extractImageThumb(jpeg)
		expect(buffer.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]))
		expect(original.width).toBeGreaterThan(100)
	})

	it('gives an error for another format', async () => {
		const webp = await fs.readFile(fileURLToPath(new URL('../../../Media/octopus.webp', import.meta.url)))
		await expect(extractImageThumb(webp)).rejects.toThrow('No image processing library available')
	})
})
