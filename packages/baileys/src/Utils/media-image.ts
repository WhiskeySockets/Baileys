import { Boom } from '@hapi/boom'
import type { Sharp } from 'sharp'

export const getImageProcessingLibrary = async () => {
	const [jimp, sharp] = await Promise.all([import('jimp').catch(() => {}), import('sharp').catch(() => {})])

	if (sharp) {
		return { sharp }
	}

	if (jimp) {
		return { jimp }
	}

	throw new Boom('No image processing library available')
}

/**
 * Turns an image the way its EXIF orientation says, as WhatsApp Web (WAWebImageUtils.rotateAndResize) and jimp do.
 * Phones store an upright photo lying on its side, and sharp keeps it like that unless asked.
 */
export const turnUpright = (image: Sharp) => image.rotate()
