import { Boom } from '@hapi/boom'

/** The slice of @napi-rs/image this library uses; the package is an optional peer. */
export type NapiImageTransformer = {
	metadata: () => { width: number; height: number } | Promise<{ width: number; height: number }>
	resize: (width?: number, height?: number, filter?: number, fit?: number) => NapiImageTransformer
	overlay?: (image: Buffer, x: number, y: number) => NapiImageTransformer
	jpeg: (quality?: number) => Buffer | Promise<Buffer>
	png?: () => Buffer | Promise<Buffer>
	webp: (quality?: number) => Buffer | Promise<Buffer>
}

export type NapiImageLibrary = {
	Transformer: (new (buffer: Buffer) => NapiImageTransformer) & {
		fromRgbaPixels?: (pixels: Buffer, width: number, height: number) => NapiImageTransformer
	}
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

	if (sharp && typeof sharp.default === 'function') {
		return { sharp }
	}

	// Without sharp, keep every installed backend: @napi-rs/image converts
	// stickers to WebP, but only jimp can turn a JPEG cover into the PNG
	// tray icon, so neither may hide the other.
	if (image && jimp) {
		return { image, jimp }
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
		const { Transformer } = lib.image!
		const original = await new Transformer(buffer).metadata()
		const scale = Math.min(width / original.width, height / original.height)
		const resizedWidth = Math.min(width, Math.max(1, Math.round(original.width * scale)))
		const resizedHeight = Math.min(height, Math.max(1, Math.round(original.height * scale)))
		// filter 4 is Lanczos3 and fit 2 is Inside: aspect is preserved,
		// but Inside does not pad, so a non-square image comes out smaller
		// than the requested box on one axis.
		const resized = new Transformer(buffer).resize(resizedWidth, resizedHeight, 4, 2)
		if ((resizedWidth === width && resizedHeight === height) || !Transformer.fromRgbaPixels || !resized.overlay) {
			return resized.webp(80)
		}

		// Pad with transparency to the exact requested dimensions, matching
		// the sharp branch's contain canvas. The intermediate PNG keeps the
		// single lossy step at the final WebP encode.
		const inner = resized.png ? await resized.png() : await resized.webp(80)
		const canvas = Transformer.fromRgbaPixels(Buffer.alloc(width * height * 4), width, height)
		return canvas.overlay!(
			inner,
			Math.floor((width - resizedWidth) / 2),
			Math.floor((height - resizedHeight) / 2)
		).webp(80)
	}

	throw new Boom('Converting an image to WebP requires sharp or @napi-rs/image', { statusCode: 400 })
}
