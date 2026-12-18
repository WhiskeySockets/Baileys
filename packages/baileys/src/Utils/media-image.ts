import { Boom } from '@hapi/boom'

/** The slice of @napi-rs/image this library uses; the package is an optional peer. */
export type NapiImageTransformer = {
	metadata: () => { width: number; height: number } | Promise<{ width: number; height: number }>
	resize: (width?: number, height?: number, filter?: number, fit?: number) => NapiImageTransformer
	jpeg: (quality?: number) => Buffer | Promise<Buffer>
	webp: (quality?: number) => Buffer | Promise<Buffer>
}

export type NapiImageLibrary = {
	Transformer: new (buffer: Buffer) => NapiImageTransformer
}

const isNapiImageLibrary = (value: unknown): value is NapiImageLibrary =>
	typeof value === 'object' && value !== null && typeof (value as { Transformer?: unknown }).Transformer === 'function'

const importNapiImage = async (): Promise<NapiImageLibrary | undefined> => {
	// a variable specifier keeps the optional peer out of the type checker's module resolution
	const specifier = '@napi-rs/image'
	const loaded: unknown = await import(specifier).catch(() => undefined)
	return isNapiImageLibrary(loaded) ? loaded : undefined
}

const loadImageProcessingLibrary = async () => {
	const [sharp, image, jimp] = await Promise.all([
		import('sharp').catch(() => undefined),
		importNapiImage(),
		import('jimp').catch(() => undefined)
	])

	if (sharp) {
		return { sharp }
	}

	if (image) {
		return { image }
	}

	if (jimp) {
		return { jimp }
	}

	throw new Boom('No image processing library available')
}

export type ImageProcessingLibrary = Awaited<ReturnType<typeof loadImageProcessingLibrary>>

let cachedLibrary: Promise<ImageProcessingLibrary> | undefined

export const getImageProcessingLibrary = () => {
	cachedLibrary ??= loadImageProcessingLibrary().catch(error => {
		// a missing library now does not mean it stays missing; do not cache the failure
		cachedLibrary = undefined
		throw error
	})
	return cachedLibrary
}

/** Resizes an image to fit inside the given box and encodes it as WebP, for sticker packs. */
export const convertImageToWebp = async (buffer: Buffer, width: number, height: number): Promise<Buffer> => {
	const lib = await getImageProcessingLibrary()
	if ('sharp' in lib && typeof lib.sharp?.default === 'function') {
		return lib.sharp
			.default(buffer)
			.resize(width, height, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
			.webp({ quality: 80 })
			.toBuffer()
	}

	if ('image' in lib) {
		return new lib.image!.Transformer(buffer).resize(width, height, 4, 2).webp(80)
	}

	throw new Boom('Converting an image to WebP requires sharp or @napi-rs/image', { statusCode: 400 })
}
