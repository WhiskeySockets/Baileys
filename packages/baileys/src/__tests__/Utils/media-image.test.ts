import { jest } from '@jest/globals'

// Bun cannot load a module anew, so only the first case runs there
const itAnew = process.versions.bun ? it.skip : it

/** Loads the module anew, with both libraries replaced. A missing one throws, as an import of it would */
const load = async (installed: { sharp: boolean; jimp: boolean }) => {
	if (!process.versions.bun) {
		jest.resetModules()
	}

	const loaded: string[] = []
	for (const name of ['sharp', 'jimp'] as const) {
		jest.unstable_mockModule(name, () => {
			if (!installed[name]) {
				throw new Error(`Cannot find package '${name}'`)
			}

			loaded.push(name)
			return { default: name }
		})
	}

	const { getImageProcessingLibrary } = await import('../../Utils/media-image')
	return { getImageProcessingLibrary, loaded }
}

describe('getImageProcessingLibrary', () => {
	it('uses sharp without loading jimp when both are installed', async () => {
		const { getImageProcessingLibrary, loaded } = await load({ sharp: true, jimp: true })
		expect(Object.keys(await getImageProcessingLibrary())).toEqual(['sharp'])
		expect(loaded).toEqual(['sharp'])
	})

	itAnew('uses jimp when sharp cannot be loaded', async () => {
		const { getImageProcessingLibrary, loaded } = await load({ sharp: false, jimp: true })
		expect(Object.keys(await getImageProcessingLibrary())).toEqual(['jimp'])
		expect(loaded).toEqual(['jimp'])
	})

	itAnew('gives an error when neither is installed', async () => {
		const { getImageProcessingLibrary } = await load({ sharp: false, jimp: false })
		await expect(getImageProcessingLibrary()).rejects.toThrow('No image processing library available')
	})
})
