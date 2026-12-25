import { jest } from '@jest/globals'
import { createDecipheriv, createHash, randomBytes } from 'crypto'
import { existsSync, readFileSync } from 'fs'
import { createServer } from 'http'
import type { AddressInfo } from 'net'
import sharp from 'sharp'
import { Readable } from 'stream'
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
		['a size that does not divide evenly', [600, 907], [318, 480]],
		['a very long strip', [1, 1000], [1, 480]],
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
		const inline = await sharp(document.jpegThumbnail!).metadata()
		expect(inline.format).toBe('jpeg')
		expect(Math.max(inline.width, inline.height)).toBeLessThanOrEqual(64)
		expect(document.jpegThumbnail!.length).toBeLessThanOrEqual(1300)
		expect(options.paths.some(existsSync)).toBe(false)
	})

	it('has a small thumbnail of at most 1300 bytes, however much detail there is', async () => {
		const noise = await sharp(randomBytes(800 * 800 * 3), { raw: { width: 800, height: 800, channels: 3 } })
			.png()
			.toBuffer()
		const document = await send({ previewImage: noise }, makeOptions())

		expect(document.jpegThumbnail!.length).toBeLessThanOrEqual(1300)
		expect((await sharp(document.jpegThumbnail!).metadata()).width).toBeGreaterThanOrEqual(8)
	})

	it('is left out when the image is over 16 MB, before it is decoded', async () => {
		const options = makeOptions()
		const image = Buffer.concat([await page(200, 200), Buffer.alloc(16 * 1024 * 1024)])
		const document = await send({ previewImage: image }, options)

		expect(document.thumbnailDirectPath).toBeFalsy()
		expect(options.logger.warn).toHaveBeenCalledTimes(1)
	})

	it('is held to maxContentLength when it is downloaded', async () => {
		const image = await page(200, 200)
		const server = createServer((_, res) => res.end(image)).listen(0, '127.0.0.1')
		await new Promise(resolve => server.once('listening', resolve))
		const previewImage = { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/page.png` }
		try {
			const get = (maxContentLength: number) => send({ previewImage }, makeOptions(), { options: { maxContentLength } })
			expect((await get(128)).thumbnailDirectPath).toBeFalsy()
			expect((await get(100_000)).thumbnailDirectPath).toBe('/thumbnail-document')
		} finally {
			server.closeAllConnections()
			server.close()
		}
	})

	it('does not hold back the error of an upload while its image stalls', async () => {
		const options = makeOptions()
		options.upload.mockRejectedValue(new Error('upload failed'))
		const stream = new Readable({ read() {} })

		await expect(send({ previewImage: { stream } }, options)).rejects.toThrow('upload failed')
		await new Promise(resolve => setImmediate(resolve))
		expect(stream.destroyed).toBe(true)
		expect(options.logger.warn).not.toHaveBeenCalled()
	})

	it.each(['the image', 'the upload'])('is given up on after 30 seconds when %s stalls', async stalled => {
		const options = makeOptions()
		const stream = new Readable({ read() {} })
		const upload = options.upload.getMockImplementation()!
		let isUploading: (() => void) | undefined
		const uploading = new Promise<void>(resolve => (isUploading = resolve))
		options.upload.mockImplementation(async (path, opts) => {
			if (stalled === 'the image' || opts.mediaType === 'thumbnail-document') {
				isUploading!()
			}

			if (opts.mediaType === 'thumbnail-document') {
				previewPath = path
				return new Promise(() => {})
			}

			return upload(path, opts)
		})
		let previewPath: string | undefined
		const setTimer = jest.spyOn(globalThis, 'setTimeout')
		try {
			const sent = send({ previewImage: stalled === 'the image' ? { stream } : await page(200, 200) }, options)
			await uploading
			const [giveUp] = setTimer.mock.calls.find(([, ms]) => ms === 30_000)!
			;(giveUp as () => void)()

			const document = await sent
			expect(document.directPath).toBe('/document')
			expect(document.thumbnailDirectPath).toBeFalsy()
			expect(options.logger.warn).toHaveBeenCalledTimes(1)
			if (previewPath) {
				// the upload may still open its file, so it stays for a moment
				expect(existsSync(previewPath)).toBe(true)
				await new Promise(resolve => setTimeout(resolve, 1500))
				expect(existsSync(previewPath)).toBe(false)
			}
		} finally {
			setTimer.mockRestore()
		}
	})

	it('has its file removed when the document fails, and the error of its own upload is handled', async () => {
		const options = makeOptions()
		let previewPath = ''
		let failPreview: ((error: Error) => void) | undefined
		options.upload.mockImplementation((path, { mediaType }) => {
			if (mediaType === 'thumbnail-document') {
				previewPath = path
				return new Promise((_, reject) => (failPreview = reject))
			}

			return new Promise((_, reject) => {
				const wait = setInterval(() => {
					if (previewPath) {
						clearInterval(wait)
						reject(new Error('upload failed'))
					}
				}, 5)
			})
		})
		const unhandled = jest.fn()
		process.on('unhandledRejection', unhandled)
		try {
			await expect(send({ previewImage: await page(200, 200) }, options)).rejects.toThrow('upload failed')
			await new Promise(resolve => setTimeout(resolve, 1500))
			expect(existsSync(previewPath)).toBe(false)

			failPreview!(new Error('too late'))
			await new Promise(resolve => setTimeout(resolve, 20))
			expect(unhandled).not.toHaveBeenCalled()
		} finally {
			process.off('unhandledRejection', unhandled)
		}
	})

	it('leaves no unhandled error when its upload throws right away and the document fails', async () => {
		const options = makeOptions()
		let previewPath = ''
		options.upload.mockImplementation((path, { mediaType }) => {
			if (mediaType === 'thumbnail-document') {
				previewPath = path
				throw new Error('no preview')
			}

			return new Promise((_, reject) => {
				const wait = setInterval(() => {
					if (previewPath) {
						clearInterval(wait)
						// after the preview has failed
						setTimeout(() => reject(new Error('upload failed')), 50)
					}
				}, 5)
			})
		})
		const unhandled = jest.fn()
		process.on('unhandledRejection', unhandled)
		try {
			await expect(send({ previewImage: await page(200, 200) }, options)).rejects.toThrow('upload failed')
			await new Promise(resolve => setTimeout(resolve, 1200))
			expect(existsSync(previewPath)).toBe(false)
			expect(unhandled).not.toHaveBeenCalled()
		} finally {
			process.off('unhandledRejection', unhandled)
		}
	})

	it('is made from the image as it was when it was sent', async () => {
		const previewImage = await page(100, 200)
		const options = makeOptions()
		const sent = send({ previewImage }, options)
		previewImage.fill(0)

		expect((await sent).thumbnailWidth).toBe(100)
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

	it('is never the one of another message with the same document', async () => {
		const store = new Map<string, unknown>()
		const mediaCache = {
			get: (key: string) => store.get(key),
			set: (key: string, value: unknown) => void store.set(key, value)
		}
		const document = { url: 'data:application/pdf;base64,' + pdf.toString('base64') }
		const sendWith = (content: object) => send({ document, ...content }, makeOptions(), { mediaCache })
		const [tall, wide] = [await page(100, 200), await page(200, 100)]
		const urlOf = (image: Buffer) => ({ url: 'data:image/png;base64,' + image.toString('base64') })

		for (const [a, b] of [
			[tall, wide],
			[urlOf(tall), urlOf(wide)],
			[{ stream: Readable.from([tall]) }, { stream: Readable.from([wide]) }]
		]) {
			const first = await sendWith({ previewImage: a, jpegThumbnail: Buffer.from('mine') })
			const second = await sendWith({ previewImage: b })
			expect([first.thumbnailWidth, second.thumbnailWidth]).toEqual([100, 200])
			expect(Buffer.from(first.thumbnailSha256!).equals(second.thumbnailSha256!)).toBe(false)
		}

		// from the cache, with the thumbnail that was made for it
		const again = await sendWith({ previewImage: tall, jpegThumbnail: undefined })
		expect(again.thumbnailWidth).toBe(100)
		expect((await sharp(again.jpegThumbnail!).metadata()).format).toBe('jpeg')
		expect(store.size).toBe(4)

		await sendWith({ jpegThumbnail: Buffer.from('mine') })
		expect((await sendWith({})).jpegThumbnail?.length).toBeFalsy()
	})
})
