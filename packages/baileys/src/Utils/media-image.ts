import { Boom } from '@hapi/boom'
import type { Sharp } from 'sharp'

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

/**
 * Turns an image the way its EXIF orientation says. WhatsApp Web makes its thumbnails from the upright image too
 * (WAWebMediaDataUtils.processRawImage), and jimp does for a JPEG.
 * Phones store an upright photo lying on its side, and sharp keeps it like that unless asked.
 */
export const turnUpright = (image: Sharp) => image.rotate()
