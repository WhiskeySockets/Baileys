import { Boom } from '@hapi/boom'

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

export const resizeImageForStandardUpload = async (image: Buffer) => {
	const maxEdge = 1600
	const lib = await getImageProcessingLibrary()
	if (lib.sharp) {
		const { data, info } = await lib.sharp
			.default(image)
			.rotate()
			.resize(maxEdge, maxEdge, { fit: 'inside', withoutEnlargement: true })
			.jpeg()
			.toBuffer({ resolveWithObject: true })
		return { buffer: data, width: info.width, height: info.height }
	}

	const standard = await lib.jimp.Jimp.read(image)
	if (Math.max(standard.width, standard.height) > maxEdge) {
		standard.scaleToFit({ w: maxEdge, h: maxEdge })
	}

	return { buffer: await standard.getBuffer('image/jpeg'), width: standard.width, height: standard.height }
}
