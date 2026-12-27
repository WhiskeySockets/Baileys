import { jest } from '@jest/globals'
import { promises as fs } from 'fs'
import * as nodeModule from 'module'
import { fileURLToPath } from 'url'

const missing = () => {
	throw new Error('Cannot find package')
}

jest.unstable_mockModule('sharp', missing)
jest.unstable_mockModule('jimp', missing)
jest.unstable_mockModule('module', () => ({ ...nodeModule, createRequire: () => ({ resolve: missing }) }))

const { extractImageThumb } = await import('../../Utils/messages-media')

describe('extractImageThumb without sharp and jimp', () => {
	it('gives an error', async () => {
		const jpeg = await fs.readFile(fileURLToPath(new URL('../../../Media/cat.jpeg', import.meta.url)))
		await expect(extractImageThumb(jpeg)).rejects.toThrow('No image processing library available')
	})
})
