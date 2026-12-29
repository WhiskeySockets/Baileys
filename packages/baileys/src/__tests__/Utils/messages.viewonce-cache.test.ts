import { jest } from '@jest/globals'
import * as fs from 'fs'
import { mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import * as path from 'path'
import { fileURLToPath } from 'url'
import { proto } from '../../../WAProto/index.js'
import type { CacheStore, WAMediaUploadFunction } from '../../Types'
import type { ILogger } from '../../Utils/logger'
import { generateWAMessageContent, prepareWAMessageMedia } from '../../Utils/messages'

const fixturesDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/media')
const image = fs.readFileSync(path.join(fixturesDir, 'baseline.jpg'))
const video = fs.readFileSync(path.join(fixturesDir, 'sample.mp4'))

const upload: WAMediaUploadFunction = async () => ({
	mediaUrl: 'https://mmg.whatsapp.net/v/t62.7161-24/test.enc',
	directPath: '/v/t62.7161-24/test.enc'
})

const expectNoThumbnail = (media: { jpegThumbnail?: Uint8Array | string | null } | null | undefined) => {
	expect(media).toBeTruthy()
	expect(media!.jpegThumbnail?.length ?? 0).toBe(0)
}

const makeCache = () => {
	const store = new Map<string, unknown>()
	const cache: CacheStore = {
		get: <T>(key: string) => store.get(key) as T | undefined,
		set: (key: string, value: unknown) => void store.set(key, value),
		del: (key: string) => void store.delete(key),
		flushAll: () => store.clear()
	}
	return { store, cache }
}

describe('view-once media', () => {
	it('sends no thumbnail with a view-once image but keeps its dimensions', async () => {
		const { imageMessage } = await prepareWAMessageMedia({ image, viewOnce: true }, { upload })

		expectNoThumbnail(imageMessage)
		expect(imageMessage?.width).toBeGreaterThan(0)
		expect(imageMessage?.height).toBeGreaterThan(0)
		expect(imageMessage?.viewOnce).toBe(true)
	})

	it('drops a caller-supplied thumbnail on view-once media', async () => {
		const { imageMessage } = await prepareWAMessageMedia(
			{ image, viewOnce: true, jpegThumbnail: Buffer.from('preview').toString('base64') },
			{ upload }
		)

		expectNoThumbnail(imageMessage)
	})

	it('sends no thumbnail with a view-once video', async () => {
		const { videoMessage } = await prepareWAMessageMedia({ video, viewOnce: true }, { upload })

		expectNoThumbnail(videoMessage)
		expect(videoMessage?.viewOnce).toBe(true)
	})

	it('wraps view-once content without a thumbnail inside', async () => {
		const content = await generateWAMessageContent({ image, viewOnce: true }, { upload })

		expectNoThumbnail(content.viewOnceMessage?.message?.imageMessage)
		expect(content.viewOnceMessage?.message?.imageMessage?.viewOnce).toBe(true)
	})

	it('still sends a thumbnail with ordinary media', async () => {
		const { imageMessage } = await prepareWAMessageMedia({ image }, { upload })

		expect(imageMessage?.jpegThumbnail?.length).toBeGreaterThan(0)
	})

	it('sends no thumbnail with a view-once video note', async () => {
		const content = await generateWAMessageContent({ video, ptv: true, viewOnce: true } as any, { upload })

		expectNoThumbnail(content.viewOnceMessage?.message?.ptvMessage)
		expect(content.viewOnceMessage?.message?.ptvMessage?.viewOnce).toBe(true)
	})

	it('drops caller thumbnail references on view-once media', async () => {
		const { imageMessage } = await prepareWAMessageMedia(
			{
				image,
				viewOnce: true,
				thumbnailDirectPath: '/v/thumb',
				thumbnailSha256: Buffer.from('a'),
				thumbnailEncSha256: Buffer.from('b'),
				thumbnailWidth: 32,
				thumbnailHeight: 32
			} as any,
			{ upload }
		)

		expect(imageMessage?.thumbnailDirectPath).toBeFalsy()
		expect(imageMessage?.thumbnailSha256?.length).toBeFalsy()
		expect(imageMessage?.thumbnailEncSha256?.length).toBeFalsy()
		expect((imageMessage as any)?.thumbnailWidth).toBeFalsy()
		expect((imageMessage as any)?.thumbnailHeight).toBeFalsy()
	})

	it('does not attach the server thumbnail to view-once newsletter media', async () => {
		const newsletterUpload = async () => ({
			mediaUrl: 'https://mmg.whatsapp.net/v/test',
			directPath: '/v/test',
			thumbnailDirectPath: '/v/thumb',
			thumbnailSha256: Buffer.from('a').toString('base64')
		})
		const plain = await prepareWAMessageMedia({ image }, { upload: newsletterUpload, jid: '1@newsletter' })
		expect(plain.imageMessage?.thumbnailDirectPath).toBe('/v/thumb')

		const viewOnce = await prepareWAMessageMedia(
			{ image, viewOnce: true },
			{ upload: newsletterUpload, jid: '1@newsletter' }
		)
		expect(viewOnce.imageMessage?.thumbnailDirectPath).toBeFalsy()
		expect(viewOnce.imageMessage?.thumbnailSha256?.length).toBeFalsy()
		expectNoThumbnail(viewOnce.imageMessage)
	})

	const expectHeaderPicture = (media?: { jpegThumbnail?: Uint8Array | null; viewOnce?: boolean | null } | null) => {
		expect(media?.viewOnce).toBeFalsy()
		expect(media?.jpegThumbnail?.length).toBeGreaterThan(0)
	}

	it('keeps interactive media loadable inside a view-once wrapper', async () => {
		const buttons = [{ type: 'quick_reply', id: 'a', text: 'A' }] as const
		const interactiveImage = await generateWAMessageContent(
			{ interactive: { body: 'x', header: { image }, nativeFlow: { buttons: [...buttons] } }, viewOnce: true },
			{ upload }
		)
		const imageHeader = interactiveImage.viewOnceMessage?.message?.interactiveMessage?.header
		expectHeaderPicture(imageHeader?.imageMessage)

		const interactiveVideo = await generateWAMessageContent(
			{
				interactive: {
					body: 'x',
					header: { video },
					nativeFlow: { buttons: [...buttons] }
				},
				viewOnce: true
			},
			{ upload }
		)
		const videoHeader = interactiveVideo.viewOnceMessage?.message?.interactiveMessage?.header
		expect(videoHeader?.videoMessage?.viewOnce).toBeFalsy()
		expect(videoHeader?.videoMessage?.directPath).toBeTruthy()

		const interactiveDocument = await generateWAMessageContent(
			{
				interactive: {
					body: 'x',
					header: { document: Buffer.from('d'), mimetype: 'text/plain' },
					nativeFlow: { buttons: [...buttons] }
				},
				viewOnce: true
			},
			{ upload }
		)
		const documentHeader = interactiveDocument.viewOnceMessage?.message?.interactiveMessage?.header
		expect(documentHeader?.documentMessage?.directPath).toBeTruthy()
	})

	it('keeps carousel header media loadable inside a view-once wrapper', async () => {
		const carousel = await generateWAMessageContent(
			{
				interactive: {
					body: 'x',
					carousel: {
						cards: [
							{ header: { image }, body: 'A', buttons: [{ type: 'quick_reply', id: 'a', text: 'A' }] },
							{
								header: { video },
								body: 'B',
								buttons: [{ type: 'quick_reply', id: 'b', text: 'B' }]
							}
						]
					}
				},
				viewOnce: true
			},
			{ upload }
		)
		const cards = carousel.viewOnceMessage?.message?.interactiveMessage?.carouselMessage?.cards
		expectHeaderPicture(cards?.[0]?.header?.imageMessage)
		expect(cards?.[1]?.header?.videoMessage?.viewOnce).toBeFalsy()
		expect(cards?.[1]?.header?.videoMessage?.directPath).toBeTruthy()
	})

	it('keeps the replyButtons picture loadable inside a view-once wrapper', async () => {
		const replyButtons = await generateWAMessageContent(
			{ replyButtons: { body: 'x', header: { image }, buttons: [{ id: 'a', text: 'A' }] }, viewOnce: true },
			{ upload }
		)
		const replyHeader = replyButtons.viewOnceMessage?.message?.interactiveMessage?.header
		expectHeaderPicture(replyHeader?.imageMessage)
	})

	it('keeps the template picture loadable inside a view-once wrapper', async () => {
		const template = await generateWAMessageContent(
			{
				template: { body: 'x', header: { image }, buttons: [{ type: 'quick_reply', id: 'a', text: 'A' }] },
				viewOnce: true
			},
			{ upload }
		)
		const hydrated = template.viewOnceMessage?.message?.templateMessage?.hydratedTemplate
		expectHeaderPicture(hydrated?.imageMessage)
	})

	it('keeps the product picture loadable inside a view-once wrapper', async () => {
		const product = await generateWAMessageContent(
			{ product: { productImage: image, title: 'x' }, viewOnce: true },
			{ upload }
		)
		const productImage = product.viewOnceMessage?.message?.productMessage?.product?.productImage
		expectHeaderPicture(productImage)
	})

	it('skips the preview image upload and thumbnail for a view-once document', async () => {
		const uploadFn = jest.fn(upload)
		const { documentMessage } = await prepareWAMessageMedia(
			{ document: Buffer.from('d'), mimetype: 'application/pdf', previewImage: image, viewOnce: true },
			{ upload: uploadFn }
		)

		expect(uploadFn).toHaveBeenCalledTimes(1)
		expectNoThumbnail(documentMessage)
		expect(documentMessage?.thumbnailDirectPath).toBeFalsy()
		expect(documentMessage?.thumbnailSha256?.length).toBeFalsy()
		expect(documentMessage?.thumbnailEncSha256?.length).toBeFalsy()
	})

	it('drops a caller-supplied document thumbnail on view-once media', async () => {
		const { documentMessage } = await prepareWAMessageMedia(
			{
				document: Buffer.from('d'),
				mimetype: 'text/plain',
				fileName: 'd.txt',
				jpegThumbnail: Buffer.from('preview'),
				thumbnailWidth: 32,
				thumbnailHeight: 32,
				viewOnce: true
			} as any,
			{ upload }
		)

		expectNoThumbnail(documentMessage)
		expect(documentMessage?.thumbnailWidth).toBeFalsy()
		expect(documentMessage?.thumbnailHeight).toBeFalsy()
	})

	it('does not process view-once media again when its metadata is complete', async () => {
		const warn = jest.fn()
		const debug = jest.fn()
		const logger = { warn, debug, info: jest.fn() } as unknown as ILogger
		const thumbnail = Buffer.from('preview').toString('base64')
		// with and without a caller thumbnail: neither may trigger generation,
		// as the bytes would only be discarded
		for (const jpegThumbnail of [thumbnail, undefined]) {
			const { imageMessage } = await prepareWAMessageMedia(
				{ image: Buffer.from('not an image'), viewOnce: true, jpegThumbnail, width: 640, height: 480 },
				{ upload, logger }
			)
			const { videoMessage } = await prepareWAMessageMedia(
				{ video: Buffer.from('not a video'), viewOnce: true, jpegThumbnail, width: 640, height: 480, seconds: 3 },
				{ upload, logger }
			)

			expectNoThumbnail(imageMessage)
			expect(imageMessage?.width).toBe(640)
			expectNoThumbnail(videoMessage)
			expect(videoMessage?.seconds).toBe(3)
		}

		// one caller dimension with a duration: dimensions are only read as a
		// pair, so reading the metadata could not change anything either
		for (const dimensions of [{ width: 640 }, { height: 480 }]) {
			const viewOnceVideo = await prepareWAMessageMedia(
				{ video: Buffer.from('not a video'), viewOnce: true, seconds: 3, ...dimensions },
				{ upload, logger }
			)
			const plainVideo = await prepareWAMessageMedia(
				{ video: Buffer.from('not a video'), jpegThumbnail: thumbnail, seconds: 3, ...dimensions },
				{ upload, logger }
			)
			expectNoThumbnail(viewOnceVideo.videoMessage)
			expect(plainVideo.videoMessage?.jpegThumbnail?.length).toBeGreaterThan(0)
		}

		expect(warn).not.toHaveBeenCalled()
		expect(debug.mock.calls.flat()).not.toContain('generated thumbnail')

		// video dimensions come from the metadata, so a missing pair still
		// needs no thumbnail generation
		debug.mockClear()
		const { videoMessage } = await prepareWAMessageMedia({ video, viewOnce: true, seconds: 3 }, { upload, logger })
		expectNoThumbnail(videoMessage)
		expect(videoMessage?.width).toBeGreaterThan(0)
		expect(videoMessage?.height).toBeGreaterThan(0)
		expect(debug.mock.calls.flat()).not.toContain('generated thumbnail')

		// an image dimension the caller left out is still read from the file
		const { imageMessage } = await prepareWAMessageMedia({ image, viewOnce: true, width: 640 }, { upload, logger })
		expectNoThumbnail(imageMessage)
		expect(imageMessage?.width).toBe(640)
		expect(imageMessage?.height).toBeGreaterThan(0)
	})

	it('keeps a caller-supplied header thumbnail inside a view-once wrapper', async () => {
		const original = { jpegThumbnail: Buffer.from('preview') }
		const content = await generateWAMessageContent(
			{
				interactive: {
					body: 'x',
					header: original,
					nativeFlow: { buttons: [{ type: 'quick_reply', id: 'a', text: 'A' }] }
				},
				viewOnce: true
			},
			{ upload }
		)
		const header = content.viewOnceMessage?.message?.interactiveMessage?.header
		expect(original.jpegThumbnail).toEqual(Buffer.from('preview'))
		expect(header?.jpegThumbnail).toEqual(original.jpegThumbnail)
	})
})

describe('media cache', () => {
	const DAY = 24 * 60 * 60

	const setup = async (logger?: ILogger) => {
		const dir = await mkdtemp(path.join(tmpdir(), 'baileys-media-cache-'))
		const url = path.join(dir, 'image.jpg')
		await writeFile(url, image)
		const { store, cache } = makeCache()
		const uploadFn = jest.fn(upload)
		const send = (viewOnce = false) =>
			prepareWAMessageMedia({ image: { url }, viewOnce }, { upload: uploadFn, mediaCache: cache, logger })
		const ageEntry = (seconds: number | undefined) => {
			for (const [key, value] of store) {
				const obj = proto.Message.decode(value as Uint8Array)
				if (seconds === undefined) {
					delete obj.imageMessage!.mediaKeyTimestamp
				} else {
					obj.imageMessage!.mediaKeyTimestamp = Math.floor(Date.now() / 1000) - seconds
				}

				store.set(key, proto.Message.encode(obj).finish())
			}
		}

		return { dir, store, cache, uploadFn, send, ageEntry }
	}

	it('uploads again when a fresh cache entry has no direct path', async () => {
		const { dir, store, uploadFn, send } = await setup()
		try {
			await send()
			for (const [key, value] of store) {
				const obj = proto.Message.decode(value as Uint8Array)
				delete obj.imageMessage!.directPath
				store.set(key, proto.Message.encode(obj).finish())
			}

			const { imageMessage } = await send()
			expect(uploadFn).toHaveBeenCalledTimes(2)
			expect(imageMessage?.directPath).toBeTruthy()
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	})

	it('reuses a fresh entry and one exactly two days old', async () => {
		const { dir, uploadFn, send, ageEntry } = await setup()
		jest
			.useFakeTimers({
				doNotFake: [
					'setTimeout',
					'clearTimeout',
					'setInterval',
					'clearInterval',
					'setImmediate',
					'clearImmediate',
					'nextTick',
					'queueMicrotask'
				]
			})
			.setSystemTime(1_800_000_000_000)
		try {
			await send()
			ageEntry(DAY)
			await send()
			ageEntry(2 * DAY)
			await send()
			expect(uploadFn).toHaveBeenCalledTimes(1)
			ageEntry(2 * DAY + 1)
			await send()
			expect(uploadFn).toHaveBeenCalledTimes(2)
		} finally {
			jest.useRealTimers()
			await rm(dir, { recursive: true, force: true })
		}
	})

	it('re-uploads and replaces an entry older than two days', async () => {
		const { dir, store, uploadFn, send, ageEntry } = await setup()
		try {
			await send()
			ageEntry(3 * DAY)
			const { imageMessage } = await send()
			expect(uploadFn).toHaveBeenCalledTimes(2)
			expect(imageMessage?.directPath).toBeTruthy()
			const [entry] = [...store.values()]
			const obj = proto.Message.decode(entry as Uint8Array)
			expect(Number(obj.imageMessage!.mediaKeyTimestamp)).toBeGreaterThan(Math.floor(Date.now() / 1000) - 60)
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	})

	it('re-uploads an entry without a media key timestamp', async () => {
		const { dir, uploadFn, send, ageEntry } = await setup()
		try {
			await send()
			ageEntry(undefined)
			await send()
			expect(uploadFn).toHaveBeenCalledTimes(2)
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	})

	it('does not leak a cached thumbnail into a view-once send of the same url', async () => {
		const { dir, uploadFn, send } = await setup()
		try {
			const plain = await send()
			expect(plain.imageMessage?.jpegThumbnail?.length).toBeGreaterThan(0)
			const viewOnce = await send(true)
			expectNoThumbnail(viewOnce.imageMessage)
			expect(viewOnce.imageMessage?.viewOnce).toBe(true)
			const plainAgain = await send()
			expect(plainAgain.imageMessage?.jpegThumbnail?.length).toBeGreaterThan(0)
			expect(plainAgain.imageMessage?.viewOnce).toBeFalsy()
			expect(uploadFn).toHaveBeenCalledTimes(2)
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	})

	it('re-uploads an entry with a future media key timestamp', async () => {
		const { dir, uploadFn, send, ageEntry } = await setup()
		try {
			await send()
			ageEntry(-DAY)
			await send()
			expect(uploadFn).toHaveBeenCalledTimes(2)
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	})

	it('re-uploads an expired entry without deleting it first', async () => {
		const { dir, cache, uploadFn, send, ageEntry } = await setup()
		try {
			await send()
			ageEntry(3 * DAY)
			cache.del = () => {
				throw new Error('cache delete failed')
			}

			const { imageMessage } = await send()
			expect(uploadFn).toHaveBeenCalledTimes(2)
			expect(imageMessage?.directPath).toBeTruthy()
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	})

	it('strips thumbnail references from a view-once cache hit', async () => {
		const { dir, cache, store, uploadFn, send } = await setup()
		try {
			await send()
			const [key, value] = [...store.entries()][0]!
			const obj = proto.Message.decode(value as Uint8Array)
			obj.imageMessage!.thumbnailDirectPath = '/v/thumb'
			obj.imageMessage!.thumbnailSha256 = Buffer.from('a')
			obj.imageMessage!.thumbnailEncSha256 = Buffer.from('b')
			store.set(key.replace('image:', 'image-viewonce:'), proto.Message.encode(obj).finish())

			// a document entry is the one that can actually carry thumbnail dimensions
			const documentEntry = proto.Message.fromObject({
				documentMessage: {
					url: 'https://mmg.whatsapp.net/v/test.enc',
					directPath: '/v/test.enc',
					mediaKeyTimestamp: Math.floor(Date.now() / 1000),
					jpegThumbnail: Buffer.from('preview'),
					thumbnailDirectPath: '/v/thumb',
					thumbnailWidth: 32,
					thumbnailHeight: 32
				}
			})
			store.set('document-viewonce:' + path.join(dir, 'image.jpg'), proto.Message.encode(documentEntry).finish())
			const document = await prepareWAMessageMedia(
				{ document: { url: path.join(dir, 'image.jpg') }, mimetype: 'text/plain', viewOnce: true } as any,
				{ upload: uploadFn, mediaCache: cache }
			)
			expectNoThumbnail(document.documentMessage)
			expect(document.documentMessage?.thumbnailDirectPath).toBeFalsy()
			expect(document.documentMessage?.thumbnailWidth).toBeFalsy()
			expect(document.documentMessage?.thumbnailHeight).toBeFalsy()

			const { imageMessage } = await send(true)
			expect(uploadFn).toHaveBeenCalledTimes(1)
			expectNoThumbnail(imageMessage)
			expect(imageMessage?.thumbnailDirectPath).toBeFalsy()
			expect(imageMessage?.thumbnailSha256?.length).toBeFalsy()
			expect(imageMessage?.thumbnailEncSha256?.length).toBeFalsy()
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	})

	it('still sends when writing the cache fails, on a miss and after expiry', async () => {
		const { dir, cache, uploadFn, send } = await setup()
		try {
			cache.set = () => {
				throw new Error('cache write failed')
			}

			const missed = await send()
			expect(missed.imageMessage?.directPath).toBeTruthy()
			expect(uploadFn).toHaveBeenCalledTimes(1)
		} finally {
			await rm(dir, { recursive: true, force: true })
		}

		const second = await setup()
		try {
			await second.send()
			second.ageEntry(3 * DAY)
			second.cache.set = () => {
				throw new Error('cache write failed')
			}

			const resent = await second.send()
			expect(resent.imageMessage?.directPath).toBeTruthy()
			expect(second.uploadFn).toHaveBeenCalledTimes(2)
		} finally {
			await rm(second.dir, { recursive: true, force: true })
		}
	})

	it('still sends when reading the cache fails or the entry is unreadable', async () => {
		const { dir, cache, uploadFn, send } = await setup()
		try {
			cache.get = () => {
				throw new Error('cache read failed')
			}

			const unread = await send()
			expect(unread.imageMessage?.directPath).toBeTruthy()
			expect(uploadFn).toHaveBeenCalledTimes(1)
		} finally {
			await rm(dir, { recursive: true, force: true })
		}

		const second = await setup()
		try {
			await second.send()
			for (const key of second.store.keys()) {
				second.store.set(key, Buffer.from([0xff, 0xff, 0xff]))
			}

			const resent = await second.send()
			expect(resent.imageMessage?.directPath).toBeTruthy()
			expect(second.uploadFn).toHaveBeenCalledTimes(2)
		} finally {
			await rm(second.dir, { recursive: true, force: true })
		}
	})

	it('still sends when the cache rejects with a non-Error', async () => {
		const warn = jest.fn()
		const logger = { warn, debug: jest.fn() } as unknown as ILogger
		const { dir, cache, uploadFn, send } = await setup(logger)
		try {
			cache.get = () => Promise.reject(null)
			cache.set = () => Promise.reject(undefined)

			const sent = await send()
			expect(sent.imageMessage?.directPath).toBeTruthy()
			expect(uploadFn).toHaveBeenCalledTimes(1)
			expect(warn).toHaveBeenCalledTimes(2)
			expect(warn).toHaveBeenCalledWith({ err: 'unknown error' }, 'failed to read media cache')
			expect(warn).toHaveBeenCalledWith({ err: 'unknown error' }, 'failed to write media cache')
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	})
})
