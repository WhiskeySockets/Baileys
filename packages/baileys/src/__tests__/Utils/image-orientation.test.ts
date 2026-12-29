import sharp from 'sharp'
import type { WAMediaUploadFunction } from '../../Types'
import { prepareWAMessageMedia } from '../../Utils/messages'
import { extractImageThumb, generateProfilePicture } from '../../Utils/messages-media'

/** 120×200 when seen upright: red above, blue below. Stored as a phone does it, with the EXIF orientation given */
const photo = async (orientation: number) => {
	const top = await sharp({ create: { width: 120, height: 100, channels: 3, background: 'red' } })
		.png()
		.toBuffer()
	const upright = await sharp({ create: { width: 120, height: 200, channels: 3, background: 'blue' } })
		.composite([{ input: top, left: 0, top: 0 }])
		.png()
		.toBuffer()
	const angle = { 1: 0, 3: 180, 6: 270, 8: 90 }[orientation]
	return sharp(upright).rotate(angle).withMetadata({ orientation }).jpeg().toBuffer()
}

/** the color at a height between 0 (top) and 1 */
const colorAt = async (image: Uint8Array, height: number) => {
	const { data, info } = await sharp(image).raw().toBuffer({ resolveWithObject: true })
	const at = (Math.floor(info.height * height) * info.width + (info.width >> 1)) * info.channels
	return data[at]! > data[at + 2]! ? 'red' : 'blue'
}

describe.each([1, 3, 6, 8])('a photo with EXIF orientation %i', orientation => {
	it('gets an upright thumbnail and the size it is seen in', async () => {
		const { buffer, original } = await extractImageThumb(await photo(orientation))
		expect(original).toEqual({ width: 120, height: 200 })
		expect(await sharp(buffer).metadata()).toMatchObject({ width: 32, height: 53 })
		expect(await colorAt(buffer, 0.2)).toBe('red')
		expect(await colorAt(buffer, 0.8)).toBe('blue')
	})

	it('gives an upright profile picture', async () => {
		const { img } = await generateProfilePicture(await photo(orientation))
		expect(await sharp(img).metadata()).toMatchObject({ width: 640, height: 640 })
		expect(await colorAt(img, 0.2)).toBe('red')
		expect(await colorAt(img, 0.8)).toBe('blue')
	})

	it('is sent as it is, with the size and thumbnail of the upright photo', async () => {
		const upload: WAMediaUploadFunction = async () => ({ mediaUrl: 'https://mmg.whatsapp.net/v/1', directPath: '/v/1' })
		const image = await photo(orientation)
		const { imageMessage } = await prepareWAMessageMedia({ image }, { upload })
		expect(imageMessage).toMatchObject({ width: 120, height: 200 })
		expect(Number(imageMessage!.fileLength)).toBe(image.length)
		expect(await colorAt(imageMessage!.jpegThumbnail!, 0.2)).toBe('red')
	})
})

it('gives an upright preview of a document', async () => {
	const upload: WAMediaUploadFunction = async () => ({ mediaUrl: 'https://mmg.whatsapp.net/v/1', directPath: '/v/1' })
	const document = { document: Buffer.from('%PDF'), mimetype: 'application/pdf', previewImage: await photo(6) }
	const { documentMessage } = await prepareWAMessageMedia(document, { upload })
	expect(documentMessage).toMatchObject({ thumbnailWidth: 120, thumbnailHeight: 200 })
	expect(await colorAt(documentMessage!.jpegThumbnail!, 0.2)).toBe('red')
})
