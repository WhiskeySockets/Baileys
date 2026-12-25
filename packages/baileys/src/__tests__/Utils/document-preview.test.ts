import { jest } from '@jest/globals'
import { createDecipheriv, createHash } from 'crypto'
import { existsSync, readFileSync } from 'fs'
import sharp from 'sharp'
import type { MediaType } from '../../Defaults'
import type { AnyMessageContent, WAMediaUploadFunction } from '../../Types'
import { generateWAMessageContent } from '../../Utils/messages'
import { getMediaKeys } from '../../Utils/messages-media'

const page = (width: number, height: number) =>
	sharp({ create: { width, height, channels: 3, background: { r: 200, g: 30, b: 30 } } })
		.png()
		.toBuffer()

const pdf = Buffer.from('%PDF-1.4 test')
const sha256 = (data: Buffer) => createHash('sha256').update(data).digest()

const makeOptions = () => {
	const uploads = new Map<MediaType, Buffer>()
	const paths: string[] = []
	const upload = jest.fn<WAMediaUploadFunction>(async (path, { mediaType, fileEncSha256B64 }) => {
		const file = readFileSync(path)
		expect(sha256(file).toString('base64')).toBe(fileEncSha256B64)
		uploads.set(mediaType, file)
		paths.push(path)
		return { mediaUrl: `https://mmg.whatsapp.net/${mediaType}`, directPath: `/${mediaType}` }
	})
	const logger = { warn: jest.fn(), debug: jest.fn(), info: jest.fn(), error: jest.fn(), trace: jest.fn() }
	return { upload, logger, uploads, paths }
}

const send = async (content: object, options: ReturnType<typeof makeOptions>, more: object = {}) => {
	const message = { document: pdf, mimetype: 'application/pdf', ...content } as AnyMessageContent
	return (await generateWAMessageContent(message, { ...options, ...more } as never)).documentMessage!
}

describe('the preview of a document', () => {
	it.each<[string, [number, number], [number, number]]>([
		['a page in portrait', [1240, 1754], [339, 480]],
		['a slide', [1600, 900], [480, 270]],
		['a page that is small already', [100, 200], [100, 200]]
	])('is uploaded with the key of the document for %s', async (_, size, [width, height]) => {
		const options = makeOptions()
		const document = await send({ previewImage: await page(...size), pageCount: 3, jpegThumbnail: undefined }, options)

		expect(document).toMatchObject({
			directPath: '/document',
			pageCount: 3,
			thumbnailDirectPath: '/thumbnail-document',
			thumbnailWidth: width,
			thumbnailHeight: height
		})
		expect('previewImage' in document).toBe(false)

		const encrypted = options.uploads.get('thumbnail-document')!
		expect(sha256(encrypted).equals(document.thumbnailEncSha256!)).toBe(true)
		const { cipherKey, iv } = await getMediaKeys(document.mediaKey, 'thumbnail-document')
		const decipher = createDecipheriv('aes-256-cbc', cipherKey, iv)
		const preview = Buffer.concat([decipher.update(encrypted.subarray(0, -10)), decipher.final()])
		expect(sha256(preview).equals(document.thumbnailSha256!)).toBe(true)
		expect(await sharp(preview).metadata()).toMatchObject({ format: 'jpeg', width, height })
		expect(await sharp(document.jpegThumbnail!).metadata()).toMatchObject({ format: 'jpeg', width: 32 })
		expect(options.paths.some(existsSync)).toBe(false)
	})

	it('keeps the small thumbnail of the caller', async () => {
		const document = await send(
			{ previewImage: await page(200, 200), jpegThumbnail: Buffer.from('mine') },
			makeOptions()
		)

		expect(Buffer.from(document.jpegThumbnail!).toString()).toBe('mine')
		expect(document.thumbnailDirectPath).toBe('/thumbnail-document')
	})

	it('is left out, with a warning, when the image cannot be read', async () => {
		const options = makeOptions()
		const document = await send({ previewImage: Buffer.from('no image') }, options)

		expect(document.directPath).toBe('/document')
		expect(document.thumbnailDirectPath).toBeFalsy()
		expect(options.logger.warn).toHaveBeenCalledTimes(1)
	})

	it('has only the small one in a channel, where media has no key', async () => {
		const options = makeOptions()
		const document = await send({ previewImage: await page(200, 200) }, options, {
			jid: '120363000000000000@newsletter'
		})

		expect(document.jpegThumbnail?.length).toBeGreaterThan(0)
		expect(document.thumbnailDirectPath).toBeFalsy()
		expect([...options.uploads.keys()]).toEqual(['document'])
	})

	it('is cached with the document, but not when it failed', async () => {
		const store = new Map<string, unknown>()
		const mediaCache = {
			get: (key: string) => store.get(key),
			set: (key: string, value: unknown) => void store.set(key, value)
		}
		const document = { url: 'data:application/pdf;base64,' + pdf.toString('base64') }
		await send({ document, previewImage: Buffer.from('no image') }, makeOptions(), { mediaCache })
		expect(store.size).toBe(0)

		const previewImage = await page(200, 200)
		const first = await send({ document, previewImage }, makeOptions(), { mediaCache })
		const options = makeOptions()
		const second = await send({ document, previewImage }, options, { mediaCache })
		expect(options.upload).not.toHaveBeenCalled()
		expect(second.thumbnailDirectPath).toBe('/thumbnail-document')
		expect(Buffer.from(second.mediaKey!).equals(first.mediaKey!)).toBe(true)

		// a document without a preview is another entry
		expect((await send({ document }, makeOptions(), { mediaCache })).thumbnailDirectPath).toBeFalsy()
		expect(store.size).toBe(2)
	})
})
