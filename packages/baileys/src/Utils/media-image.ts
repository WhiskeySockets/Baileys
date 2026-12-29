import { Boom } from '@hapi/boom'

export const getImageProcessingLibrary = async () => {
	const sharp = await import('sharp').catch(() => {})
	if (sharp) {
		return { sharp }
	}

	// only loaded without sharp, because it takes much longer to load and about 20 MB of memory
	const jimp = await import('jimp').catch(() => {})
	if (jimp) {
		return { jimp }
	}

	throw new Boom('No image processing library available')
}
