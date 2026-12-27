import { jest } from '@jest/globals'
import { promises as fs } from 'fs'
import { fileURLToPath } from 'url'

jest.unstable_mockModule('sharp', () => {
	throw new Error("Cannot find package 'sharp'")
})
const fromJimp = { buffer: Buffer.from('from jimp'), original: { width: 1, height: 2 } }
const read = async () => ({ ...fromJimp.original, resize: () => ({ getBuffer: async () => fromJimp.buffer }) })
const jimp = { Jimp: Object.assign(() => {}, { read }), ResizeStrategy: {} }
jest.unstable_mockModule('../../Utils/media-image', () => ({ getImageProcessingLibrary: async () => ({ jimp }) }))

const { extractImageThumb } = await import('../../Utils/messages-media')

describe('extractImageThumb without sharp and without the module, as in an app bundled into one file', () => {
	it('uses jimp, and looks for the module only once', async () => {
		const jpeg = await fs.readFile(fileURLToPath(new URL('../../../Media/cat.jpeg', import.meta.url)))
		const readFile = jest.spyOn(fs, 'readFile')
		// too many open files say nothing about the module, so that one does not count
		for (const code of ['EMFILE', 'ENOENT', 'ENOENT']) {
			readFile.mockRejectedValue(Object.assign(new Error(code), { code }))
			expect(await extractImageThumb(jpeg)).toEqual(fromJimp)
		}

		expect(readFile).toHaveBeenCalledTimes(2)
		readFile.mockRestore()
		expect(await extractImageThumb(jpeg)).toEqual(fromJimp)
	})
})
