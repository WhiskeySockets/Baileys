import * as fs from 'fs'
import * as path from 'path'
import { fileURLToPath } from 'url'
import type { WAMediaUploadFunction } from '../../Types'
import { generateWAMessage, generateWAMessageContent, prepareWAMessageMedia } from '../../Utils/messages'
import { ftyp, mp4Box, mvhd, tkhd, trak } from '../TestUtils/mp4'

const upload: WAMediaUploadFunction = async () => ({
	mediaUrl: 'https://mmg.whatsapp.net/v/t62.7161-24/test.enc',
	directPath: '/v/t62.7161-24/test.enc'
})

const video = Buffer.concat([
	ftyp(),
	mp4Box('mdat', Buffer.alloc(2048)),
	mp4Box('moov', mvhd({ timescale: 1000, duration: 34_750 }), trak(tkhd({ width: 1920, height: 1080 }), 'vide'))
])

describe('prepareWAMessageMedia', () => {
	it('fills in the duration & size of a video from the file', async () => {
		const { videoMessage } = await prepareWAMessageMedia({ video }, { upload })

		expect(videoMessage).toMatchObject({ seconds: 35, width: 1920, height: 1080 })
	})

	it('fills in a video note the same way', async () => {
		const { ptvMessage } = await prepareWAMessageMedia({ video, ptv: true }, { upload })

		expect(ptvMessage).toMatchObject({ seconds: 35, width: 1920, height: 1080 })
	})

	it('fills in a video sent to a channel the same way', async () => {
		const { videoMessage } = await prepareWAMessageMedia({ video }, { upload, jid: '120363000000000000@newsletter' })

		expect(videoMessage).toMatchObject({ seconds: 35, width: 1920, height: 1080 })
	})

	it('keeps the duration & size the caller set', async () => {
		const { videoMessage } = await prepareWAMessageMedia({ video, seconds: 7, width: 480, height: 848 }, { upload })

		expect(videoMessage).toMatchObject({ seconds: 7, width: 480, height: 848 })
	})

	it('fills in only the duration when the caller set the size', async () => {
		const { videoMessage } = await prepareWAMessageMedia({ video, width: 480, height: 848 }, { upload })

		expect(videoMessage).toMatchObject({ seconds: 35, width: 480, height: 848 })
	})

	it.each([
		['thumbnail-link', 'thumbnail-link'],
		// has its own keys but no upload path
		['ptt', 'audio']
	] as const)('uploads audio with the %s override as %s', async (mediaTypeOverride, expected) => {
		const uploaded: string[] = []
		await prepareWAMessageMedia(
			{ audio: Buffer.alloc(64), seconds: 1 },
			{
				mediaTypeOverride,
				upload: async (file, opts) => {
					uploaded.push(opts.mediaType)
					return upload(file, opts)
				}
			}
		)

		expect(uploaded).toEqual([expected])
	})

	it.each(['bogus', 'constructor', 123])(
		'refuses a bogus mediaTypeOverride %s before uploading',
		async mediaTypeOverride => {
			let uploads = 0
			const error = await prepareWAMessageMedia(
				{ audio: Buffer.alloc(64), seconds: 1 },
				{
					mediaTypeOverride: mediaTypeOverride as never,
					upload: async (file, opts) => {
						uploads++
						return upload(file, opts)
					}
				}
			).catch(e => e)

			expect(error.output.statusCode).toBe(400)
			expect(uploads).toBe(0)
		}
	)

	it('still sends a video it cannot read metadata from', async () => {
		const { videoMessage } = await prepareWAMessageMedia({ video: Buffer.from('not an mp4') }, { upload })

		expect(videoMessage?.directPath).toBe('/v/t62.7161-24/test.enc')
		expect(videoMessage?.seconds).toBeFalsy()
		expect(videoMessage?.width).toBeFalsy()
	})

	it('carries a streaming sidecar on the video message', async () => {
		const { videoMessage } = await prepareWAMessageMedia({ video }, { upload })

		expect(videoMessage?.streamingSidecar?.length).toBe(10)
	})

	it('carries a streaming sidecar on the audio message', async () => {
		const { audioMessage } = await prepareWAMessageMedia({ audio: Buffer.alloc(2048), seconds: 3 }, { upload })

		expect(audioMessage?.streamingSidecar?.length).toBe(10)
	})

	it('replaces a caller-supplied streaming sidecar with the fresh one', async () => {
		const stale = Buffer.alloc(10, 9)
		const { videoMessage } = await prepareWAMessageMedia({ video, streamingSidecar: stale } as any, { upload })

		expect(videoMessage?.streamingSidecar?.length).toBe(10)
		expect(Buffer.from(videoMessage!.streamingSidecar!)).not.toEqual(stale)
	})

	it('leaves the streaming sidecar unset for channel media', async () => {
		const { videoMessage } = await prepareWAMessageMedia({ video, streamingSidecar: Buffer.alloc(10, 9) } as any, {
			upload,
			jid: '120363000000000000@newsletter'
		})

		expect(videoMessage?.streamingSidecar).toBeFalsy()
	})

	it('sets document title from fileName and carries jpegThumbnail and pageCount', async () => {
		const thumb = Buffer.from([0xff, 0xd8, 0xff, 0xd9])
		const { documentMessage } = await prepareWAMessageMedia(
			{
				document: Buffer.from('%PDF-1.4'),
				mimetype: 'application/pdf',
				fileName: 'report.pdf',
				pageCount: 12,
				jpegThumbnail: thumb
			},
			{ upload }
		)

		expect(documentMessage?.fileName).toBe('report.pdf')
		expect(documentMessage?.title).toBe('report.pdf')
		expect(documentMessage?.pageCount).toBe(12)
		expect(Buffer.from(documentMessage!.jpegThumbnail!)).toEqual(thumb)
	})

	it('accepts a base64 document jpegThumbnail and preserves an explicit title', async () => {
		const thumb = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
		const { documentMessage } = await prepareWAMessageMedia(
			{
				document: Buffer.from('%PDF-1.4'),
				mimetype: 'application/pdf',
				fileName: 'report.pdf',
				title: 'Q4 Report',
				jpegThumbnail: thumb.toString('base64')
			},
			{ upload }
		)

		expect(documentMessage?.fileName).toBe('report.pdf')
		expect(documentMessage?.title).toBe('Q4 Report')
		expect(Buffer.from(documentMessage!.jpegThumbnail!)).toEqual(thumb)
	})

	it('leaves out an invalid pageCount, also when the upload is cached', async () => {
		const store = new Map<string, unknown>()
		const mediaCache = {
			get: <T>(key: string) => store.get(key) as T | undefined,
			set: (key: string, value: unknown) => void store.set(key, value),
			del: (key: string) => void store.delete(key),
			flushAll: () => store.clear()
		}
		const url = `data:application/pdf;base64,${Buffer.from('%PDF-1.4').toString('base64')}`
		const prepare = (pageCount: number) =>
			prepareWAMessageMedia({ document: { url }, mimetype: 'application/pdf', pageCount }, { upload, mediaCache })

		expect((await prepare(12)).documentMessage?.pageCount).toBe(12)
		expect(store.size).toBe(1)
		expect((await prepare(NaN)).documentMessage?.pageCount).toBeFalsy()
	})

	it('does not log the media cache key or its source url', async () => {
		const store = new Map<string, unknown>()
		const mediaCache = {
			get: <T>(key: string) => store.get(key) as T | undefined,
			set: (key: string, value: unknown) => void store.set(key, value),
			del: (key: string) => void store.delete(key),
			flushAll: () => store.clear()
		}
		const logged: unknown[] = []
		const capture =
			(channel: string) =>
			(...args: unknown[]) =>
				logged.push([channel, ...args])
		const logger = {
			level: 'silent',
			child: () => logger,
			trace: capture('trace'),
			debug: capture('debug'),
			info: capture('info'),
			warn: capture('warn'),
			error: capture('error')
		}
		const url = `data:application/pdf;base64,${Buffer.from('%PDF-1.4').toString('base64')}?auth=secret-token`
		const prepare = () =>
			prepareWAMessageMedia({ document: { url }, mimetype: 'application/pdf' }, { upload, mediaCache, logger: logger })

		await prepare()
		await prepare()

		expect(store.size).toBe(1)
		expect(JSON.stringify(logged)).not.toContain('secret-token')
		expect(JSON.stringify(logged)).not.toContain('cacheableKey')
	})

	it('defaults both fileName and title to "file" when fileName is omitted', async () => {
		const { documentMessage } = await prepareWAMessageMedia(
			{
				document: Buffer.from('%PDF-1.4'),
				mimetype: 'application/pdf'
			},
			{ upload }
		)

		expect(documentMessage?.fileName).toBe('file')
		expect(documentMessage?.title).toBe('file')
	})
})

describe('prepareWAMessageMedia sidecars', () => {
	const mediaFixturesDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/media')
	const readFixture = (name: string) => fs.readFileSync(path.join(mediaFixturesDir, name))

	it('drops caller-supplied sidecar fields', async () => {
		const { imageMessage } = await prepareWAMessageMedia(
			{
				image: Buffer.from('not a jpeg'),
				scansSidecar: Buffer.alloc(10),
				scanLengths: [1, 2, 3],
				firstScanSidecar: Buffer.alloc(10),
				firstScanLength: 5,
				jpegThumbnail: ''
			} as never,
			{ upload }
		)
		expect(imageMessage?.scansSidecar).toBeFalsy()
		expect(imageMessage?.scanLengths?.length).toBeFalsy()
		expect(imageMessage?.firstScanSidecar).toBeFalsy()
		expect(imageMessage?.firstScanLength).toBeFalsy()
	})

	it('attaches scansSidecar and scanLengths for a real progressive JPEG and omits them for baseline', async () => {
		const prog = readFixture('progressive.jpg')
		const { imageMessage: progMsg } = await prepareWAMessageMedia({ image: prog, jpegThumbnail: '' }, { upload })
		expect(progMsg?.scanLengths?.length).toBeGreaterThanOrEqual(3)
		expect(progMsg?.scansSidecar?.length).toBe(progMsg!.scanLengths!.length * 10)

		const base = readFixture('baseline.jpg')
		const { imageMessage: baseMsg } = await prepareWAMessageMedia({ image: base, jpegThumbnail: '' }, { upload })
		expect(baseMsg?.scansSidecar).toBeFalsy()
		expect(baseMsg?.scanLengths?.length).toBeFalsy()
	})

	it('attaches firstFrameSidecar and firstFrameLength for a real animated WebP sticker and omits them for static', async () => {
		const { stickerMessage: animMsg } = await prepareWAMessageMedia(
			{ sticker: readFixture('animated.webp') },
			{ upload }
		)
		expect(animMsg?.isAnimated).toBe(true)
		expect(animMsg?.firstFrameLength).toBe(328)
		expect(animMsg?.firstFrameSidecar?.length).toBe(10)

		const { stickerMessage: staticMsg } = await prepareWAMessageMedia(
			{ sticker: readFixture('static.webp') },
			{ upload }
		)
		expect(staticMsg?.isAnimated).toBe(false)
		expect(staticMsg?.firstFrameLength).toBeFalsy()
		expect(staticMsg?.firstFrameSidecar).toBeFalsy()
	})

	it('attaches streamingSidecar and metadata for a real MP4 video', async () => {
		const { videoMessage } = await prepareWAMessageMedia(
			{ video: readFixture('sample.mp4'), jpegThumbnail: '' },
			{ upload }
		)
		expect(videoMessage?.streamingSidecar?.length).toBe(10)
		expect(videoMessage).toMatchObject({ seconds: 1, width: 32, height: 32 })
	})

	it.each([
		['chat', undefined],
		['channel', '120363000000000000@newsletter']
	])('refuses a %s upload that returns no locator', async (_name, jid) => {
		const noLocator: WAMediaUploadFunction = async () => ({})

		await expect(
			prepareWAMessageMedia({ image: Buffer.alloc(64), jpegThumbnail: '' }, { upload: noLocator, jid })
		).rejects.toMatchObject({ output: { statusCode: 502 } })
	})

	it.each([
		['chat', undefined],
		['channel', '120363000000000000@newsletter']
	])('drops a malformed directPath companion from a %s upload', async (_name, jid) => {
		const malformed: WAMediaUploadFunction = async () => ({
			mediaUrl: 'https://mmg.whatsapp.net/media',
			directPath: '//evil.example/media'
		})

		const { imageMessage } = await prepareWAMessageMedia(
			{ image: Buffer.alloc(64), jpegThumbnail: '' },
			{
				upload: malformed,
				jid
			}
		)

		expect(imageMessage?.url).toBe('https://mmg.whatsapp.net/media')
		expect(imageMessage?.directPath).toBeFalsy()
	})

	it.each([
		['chat', undefined],
		['channel', '120363000000000000@newsletter']
	])('reads a %s upload locator only once', async (_name, jid) => {
		let directPathReads = 0
		const changing: WAMediaUploadFunction = async () =>
			Object.defineProperty({ mediaUrl: 'https://mmg.whatsapp.net/media' }, 'directPath', {
				get() {
					directPathReads++
					return directPathReads === 1 ? '/media' : '//evil.example/media'
				}
			})

		const { imageMessage } = await prepareWAMessageMedia(
			{ image: Buffer.alloc(64), jpegThumbnail: '' },
			{
				upload: changing,
				jid
			}
		)

		expect(imageMessage?.url).toBe('https://mmg.whatsapp.net/media')
		expect(imageMessage?.directPath).toBe('/media')
		expect(directPathReads).toBe(1)
	})

	it('refuses a null upload result instead of crashing', async () => {
		const nullUpload = (async () => null) as unknown as WAMediaUploadFunction

		await expect(
			prepareWAMessageMedia({ image: Buffer.alloc(64), jpegThumbnail: '' }, { upload: nullUpload })
		).rejects.toMatchObject({ output: { statusCode: 502 } })
	})

	it('omits sidecars for unencrypted channel media even for progressive JPEG and animated WebP', async () => {
		const jid = '120363000000000000@newsletter'
		const { imageMessage } = await prepareWAMessageMedia(
			{
				image: readFixture('progressive.jpg'),
				scansSidecar: Buffer.alloc(10, 1),
				scanLengths: [1, 2, 3],
				jpegThumbnail: ''
			} as never,
			{ upload, jid }
		)
		expect(imageMessage?.scansSidecar).toBeFalsy()
		expect(imageMessage?.scanLengths?.length).toBeFalsy()

		const { stickerMessage } = await prepareWAMessageMedia(
			{
				sticker: readFixture('animated.webp'),
				firstFrameSidecar: Buffer.alloc(10, 1),
				firstFrameLength: 328
			} as never,
			{ upload, jid }
		)
		expect(stickerMessage?.firstFrameSidecar).toBeFalsy()
		expect(stickerMessage?.firstFrameLength).toBeFalsy()
	})

	it('drops a malformed newsletter handle and thumbnail pair from a custom upload', async () => {
		const malformed: WAMediaUploadFunction = async () => ({
			mediaUrl: 'https://mmg.whatsapp.net/media',
			directPath: '/media',
			handle: 'bad handle',
			thumbnailDirectPath: '/thumb',
			thumbnailSha256: 'not-a-sha'
		})

		const { imageMessage } = await prepareWAMessageMedia(
			{ image: Buffer.alloc(64), jpegThumbnail: '' },
			{
				upload: malformed,
				jid: '120363000000000000@newsletter'
			}
		)

		expect(imageMessage?.url).toBe('https://mmg.whatsapp.net/media')
		expect((imageMessage as { handle?: string })?.handle).toBeFalsy()
		expect(imageMessage?.thumbnailDirectPath).toBeFalsy()
		expect(imageMessage?.thumbnailSha256?.length).toBeFalsy()
	})

	it.each([
		['mediaUrl', { directPath: '/media' }],
		['directPath', { mediaUrl: 'https://mmg.whatsapp.net/media' }]
	])('drops a throwing %s getter and keeps the usable locator', async (field, valid) => {
		const throwing: WAMediaUploadFunction = async () =>
			Object.defineProperty({ ...valid }, field, {
				get() {
					throw new Error('getter auth=secret-token')
				}
			})

		const { imageMessage } = await prepareWAMessageMedia(
			{ image: Buffer.alloc(64), jpegThumbnail: '' },
			{
				upload: throwing
			}
		)

		expect(imageMessage?.url).toBe(field === 'mediaUrl' ? null : 'https://mmg.whatsapp.net/media')
		expect(imageMessage?.directPath).toBe(field === 'directPath' ? null : '/media')
		expect(JSON.stringify(imageMessage)).not.toContain('secret-token')
	})

	it('drops a throwing newsletter handle getter', async () => {
		const throwing: WAMediaUploadFunction = async () =>
			Object.defineProperty({ mediaUrl: 'https://mmg.whatsapp.net/media', directPath: '/media' }, 'handle', {
				get() {
					throw new Error('getter auth=secret-token')
				}
			})

		const { imageMessage } = await prepareWAMessageMedia(
			{ image: Buffer.alloc(64), jpegThumbnail: '' },
			{
				upload: throwing,
				jid: '120363000000000000@newsletter'
			}
		)

		expect(imageMessage?.url).toBe('https://mmg.whatsapp.net/media')
		expect((imageMessage as { handle?: string })?.handle).toBeFalsy()
	})

	it('drops a high-quality thumbnail whose directPath getter throws', async () => {
		const highQualityThumbnail = Object.defineProperty(
			{
				mediaKey: Buffer.alloc(32, 1),
				mediaKeyTimestamp: 123,
				width: 100,
				height: 100,
				fileSha256: Buffer.alloc(32, 2),
				fileEncSha256: Buffer.alloc(32, 3)
			},
			'directPath',
			{
				get() {
					throw new Error('getter auth=secret-token')
				}
			}
		)
		const message = await generateWAMessageContent(
			{
				text: 'https://example.com/article',
				linkPreview: {
					'canonical-url': 'https://example.com/article',
					'matched-text': 'https://example.com/article',
					title: 'Article',
					highQualityThumbnail
				}
			},
			{ upload }
		)

		expect(message.extendedTextMessage?.title).toBe('Article')
		expect(message.extendedTextMessage?.thumbnailDirectPath).toBeUndefined()
		expect(message.extendedTextMessage?.mediaKey?.length).toBeFalsy()
		expect(message.extendedTextMessage?.thumbnailSha256?.length).toBeFalsy()
		expect(message.extendedTextMessage?.thumbnailWidth).toBeFalsy()
	})
	it.each(['fileEncSha256', 'mediaKey'])(
		'drops a high-quality thumbnail whose %s getter throws, with no partial fields',
		async field => {
			const highQualityThumbnail = Object.defineProperty(
				{
					directPath: '/thumb',
					mediaKey: Buffer.alloc(32, 1),
					mediaKeyTimestamp: 123,
					width: 192,
					height: 108,
					fileSha256: Buffer.alloc(32, 2),
					fileEncSha256: Buffer.alloc(32, 3)
				},
				field,
				{
					get() {
						throw new Error('getter auth=secret-token')
					}
				}
			)
			const message = await generateWAMessageContent(
				{
					text: 'https://example.com/article',
					linkPreview: {
						'canonical-url': 'https://example.com/article',
						'matched-text': 'https://example.com/article',
						title: 'Article',
						highQualityThumbnail
					}
				},
				{ upload }
			)

			expect(message.extendedTextMessage?.title).toBe('Article')
			expect(message.extendedTextMessage?.thumbnailDirectPath).toBeUndefined()
			expect(message.extendedTextMessage?.mediaKey?.length).toBeFalsy()
			expect(message.extendedTextMessage?.thumbnailSha256?.length).toBeFalsy()
			expect(message.extendedTextMessage?.thumbnailEncSha256?.length).toBeFalsy()
			expect(message.extendedTextMessage?.thumbnailWidth).toBeFalsy()
			expect(message.extendedTextMessage?.thumbnailHeight).toBeFalsy()
			expect(JSON.stringify(message)).not.toContain('secret-token')
		}
	)

	it('forwards high-quality thumbnail fields exactly, without swapping them', async () => {
		const message = await generateWAMessageContent(
			{
				text: 'https://example.com/article',
				linkPreview: {
					'canonical-url': 'https://example.com/article',
					'matched-text': 'https://example.com/article',
					title: 'Article',
					highQualityThumbnail: {
						directPath: '/thumb',
						mediaKey: Buffer.alloc(32, 1),
						mediaKeyTimestamp: 123456,
						width: 192,
						height: 108,
						fileSha256: Buffer.alloc(32, 2),
						fileEncSha256: Buffer.alloc(32, 3)
					}
				}
			},
			{ upload }
		)

		expect(message.extendedTextMessage?.thumbnailDirectPath).toBe('/thumb')
		expect(message.extendedTextMessage?.thumbnailWidth).toBe(192)
		expect(message.extendedTextMessage?.thumbnailHeight).toBe(108)
		expect(Buffer.from(message.extendedTextMessage!.mediaKey!)).toEqual(Buffer.alloc(32, 1))
		expect(Buffer.from(message.extendedTextMessage!.thumbnailSha256!)).toEqual(Buffer.alloc(32, 2))
		expect(Buffer.from(message.extendedTextMessage!.thumbnailEncSha256!)).toEqual(Buffer.alloc(32, 3))
		expect(Number(message.extendedTextMessage?.mediaKeyTimestamp)).toBe(123456)
	})
})

describe('generateWAMessage logger handling', () => {
	it.each(['getter-only', 'getter-and-setter', 'setter', 'frozen'])(
		'builds a message with a %s logger options shape',
		async shape => {
			const options: Record<string, unknown> = { userJid: '15550000001@s.whatsapp.net', upload }
			if (shape === 'getter-only') {
				Object.defineProperty(options, 'logger', {
					enumerable: true,
					get() {
						throw new Error('logger-getter-secret')
					}
				})
			} else if (shape === 'getter-and-setter') {
				Object.defineProperty(options, 'logger', {
					enumerable: true,
					get() {
						throw new Error('logger-getter-secret')
					},
					set() {}
				})
			} else if (shape === 'setter') {
				Object.defineProperty(options, 'logger', {
					enumerable: true,
					get: () => undefined,
					set() {
						throw new Error('logger-setter-secret')
					}
				})
			} else {
				Object.freeze(options)
			}

			const message = await generateWAMessage('15550000002@s.whatsapp.net', { text: 'hello' }, options as never)

			expect(JSON.stringify(message.message)).toContain('hello')
		}
	)

	it('builds a message when only the prototype carries a getter-only logger', async () => {
		const prototype = {}
		Object.defineProperty(prototype, 'logger', {
			enumerable: true,
			get() {
				throw new Error('logger-getter-secret')
			}
		})
		const options = Object.assign(Object.create(prototype), {
			userJid: '15550000001@s.whatsapp.net',
			upload,
			messageId: 'MSG_PROTO'
		})

		const message = await generateWAMessage('15550000002@s.whatsapp.net', { text: 'hello' }, options as never)

		expect(JSON.stringify(message.message)).toContain('hello')
		expect(message.key.id).toBe('MSG_PROTO')
	})

	it('keeps a working caller logger and reads it once', async () => {
		let reads = 0
		const childBindings: unknown[] = []
		const logger = {
			level: 'silent',
			child: (bindings: unknown) => {
				childBindings.push(bindings)
				return logger
			},
			trace: () => {},
			debug: () => {},
			info: () => {},
			warn: () => {},
			error: () => {}
		}
		const options: Record<string, unknown> = { userJid: '15550000001@s.whatsapp.net', upload, messageId: 'MSG_LOG' }
		Object.defineProperty(options, 'logger', {
			enumerable: true,
			get() {
				reads++
				return logger
			}
		})

		const message = await generateWAMessage('15550000002@s.whatsapp.net', { text: 'hello' }, options as never)

		expect(JSON.stringify(message.message)).toContain('hello')
		expect(reads).toBe(1)
		expect(childBindings).toEqual([{ msgId: 'MSG_LOG' }])
	})
})

describe('message content guards', () => {
	it('maps a throwing discriminant getter to a Boom, not raw', async () => {
		const message = {}
		Object.defineProperty(message, 'interactive', {
			get: () => {
				throw new Error('interactive boom secret-token')
			}
		})
		const error = await generateWAMessageContent(message as never, { upload: async () => ({}) } as never).catch(e => e)

		expect(error.message).toBe('Invalid message content')
		expect(error.message).not.toContain('secret-token')
	})

	it('maps a throwing media field getter to a Boom, not raw', async () => {
		const message = { image: Buffer.from('x') }
		Object.defineProperty(message, 'caption', {
			enumerable: true,
			get: () => {
				throw new Error('caption boom secret-token')
			}
		})
		const error = await prepareWAMessageMedia(message as never, { upload: async () => ({}) } as never).catch(e => e)

		expect(error.message).toBe('Invalid message content')
		expect(error.message).not.toContain('secret-token')
	})

	it('reads a discriminant getter once, so a second read cannot throw or swap the branch', async () => {
		let reads = 0
		const message = {}
		Object.defineProperty(message, 'text', {
			enumerable: true,
			get: () => {
				reads++
				if (reads > 1) {
					throw new Error('second read secret-token')
				}

				return 'hello'
			}
		})
		const content = await generateWAMessageContent(message as never, { upload } as never)
		expect(content.extendedTextMessage?.text).toBe('hello')
		expect(reads).toBe(1)
	})

	it('reads the viewOnce wrapper getter once', async () => {
		let reads = 0
		const message: Record<string, unknown> = { text: 'hello' }
		Object.defineProperty(message, 'viewOnce', {
			enumerable: true,
			get: () => {
				reads++
				if (reads > 1) {
					throw new Error('second read secret-token')
				}

				return true
			}
		})
		const content = await generateWAMessageContent(message as never, { upload } as never)
		expect(content.viewOnceMessage?.message?.extendedTextMessage?.text).toBe('hello')
		expect(reads).toBe(1)
	})

	it('reads the stickerPack discriminant getter once', async () => {
		let reads = 0
		const message = {}
		Object.defineProperty(message, 'stickerPack', {
			enumerable: true,
			get: () => {
				reads++
				if (reads > 1) {
					throw new Error('second read secret-token')
				}

				return { publisher: 'B', cover: Buffer.from('x'), stickers: [{ data: Buffer.from('y') }] }
			}
		})
		const error = await generateWAMessageContent(message as never, { upload } as never).catch(e => e)
		expect(error.message).toBe('a sticker pack needs a name')
		expect(reads).toBe(1)
	})

	it.each([
		['backgroundColor', { backgroundColor: { toString: () => '#fff' } }],
		['font', { font: 'serif' }]
	])('refuses a non-scalar %s option instead of coercing it', async (_field, options) => {
		const error = await generateWAMessageContent({ text: 'hello' }, { upload, ...options } as never).catch(e => e)
		expect(error.output?.statusCode).toBe(400)
	})
})

describe('generateWAMessageContent nested content snapshots', () => {
	/** A field that answers once and throws on every later read */
	const onceOnly = <T>(object: object, field: string, value: T) => {
		let reads = 0
		Object.defineProperty(object, field, {
			enumerable: true,
			get: () => {
				reads++
				if (reads > 1) {
					throw new Error('second read secret-token')
				}

				return value
			}
		})
		return () => reads
	}

	it('sends a frozen poll without writing the defaults back', async () => {
		const poll = Object.freeze({ name: 'Lunch?', values: ['Pizza', 'Sushi'] })
		const content = await generateWAMessageContent({ poll } as never, { upload } as never)

		expect(content.pollCreationMessage?.selectableOptionsCount).toBe(0)
		expect(content.pollCreationMessage?.options?.map(option => option.optionName)).toEqual(['Pizza', 'Sushi'])
		expect(poll).toEqual({ name: 'Lunch?', values: ['Pizza', 'Sushi'] })
		expect('selectableCount' in poll).toBe(false)
		expect('toAnnouncementGroup' in poll).toBe(false)
	})

	it('reads poll fields once, so a second-read thrower cannot split the checks', async () => {
		const poll: Record<string, unknown> = { name: 'Lunch?' }
		const valuesReads = onceOnly(poll, 'values', ['Pizza', 'Sushi'])
		const countReads = onceOnly(poll, 'selectableCount', 1)
		const allowReads = onceOnly(poll, 'allowAddOption', true)
		const content = await generateWAMessageContent({ poll } as never, { upload } as never)

		expect(content.pollCreationMessageV6?.selectableOptionsCount).toBe(1)
		expect(content.pollCreationMessageV6?.allowAddOption).toBe(true)
		expect([valuesReads(), countReads(), allowReads()]).toEqual([1, 1, 1])
	})

	it('sends a frozen reaction without writing the timestamp back', async () => {
		const react = Object.freeze({
			text: '👍',
			key: Object.freeze({ remoteJid: '123@s.whatsapp.net', fromMe: false, id: 'ABC' })
		})
		const content = await generateWAMessageContent({ react } as never, { upload } as never)

		expect(Number(content.reactionMessage?.senderTimestampMs)).toBeGreaterThan(0)
		expect(content.reactionMessage?.key?.id).toBe('ABC')
		expect('senderTimestampMs' in react).toBe(false)
	})

	it('reads reaction and key fields once', async () => {
		const key: Record<string, unknown> = { remoteJid: '123@s.whatsapp.net', fromMe: false }
		const idReads = onceOnly(key, 'id', 'ABC')
		const react: Record<string, unknown> = { text: '👍' }
		const keyReads = onceOnly(react, 'key', key)
		const timestampReads = onceOnly(react, 'senderTimestampMs', 1234)
		const content = await generateWAMessageContent(
			{ react } as never,
			{ upload, jid: '120363000000000001@g.us' } as never
		)

		expect(content.reactionMessage?.key?.id).toBe('ABC')
		expect(Number(content.reactionMessage?.senderTimestampMs)).toBe(1234)
		expect([idReads(), keyReads(), timestampReads()]).toEqual([1, 1, 1])
	})

	it('keeps reaction server_id from the key snapshot, read once', async () => {
		const key: Record<string, unknown> = { remoteJid: '120363000000000001@newsletter', fromMe: false, id: 'ABC' }
		const serverIdReads = onceOnly(key, 'server_id', '123')
		const content = await generateWAMessageContent({ react: { text: '👍', key } } as never, { upload } as never)

		expect((content.reactionMessage?.key as { server_id?: string } | undefined)?.server_id).toBe('123')
		expect(serverIdReads()).toBe(1)
	})

	it('reads event fields once', async () => {
		const startDate = new Date('2027-01-10T15:00:00Z')
		const event: Record<string, unknown> = { name: 'Team sync' }
		const startReads = onceOnly(event, 'startDate', startDate)
		const callReads = onceOnly(event, 'call', undefined)
		const reminderReads = onceOnly(event, 'reminderOffsetSec', 60)
		const content = await generateWAMessageContent({ event } as never, { upload } as never)

		expect(content.eventMessage?.startTime).toBe(Math.floor(startDate.getTime() / 1000))
		expect(content.eventMessage?.hasReminder).toBe(true)
		expect(content.eventMessage?.reminderOffsetSec).toBe(60)
		expect([startReads(), callReads(), reminderReads()]).toEqual([1, 1, 1])
	})

	it('refuses an event whose startDate is not a usable date as a Boom', async () => {
		for (const startDate of [undefined, 'tomorrow', new Date('not a date')]) {
			const error = await generateWAMessageContent(
				{ event: { name: 'Team sync', startDate } } as never,
				{ upload } as never
			).catch(e => e)
			expect(error.output?.statusCode).toBe(400)
			expect(error.message).toBe('Invalid message content')
		}
	})

	it('reads contacts and each contact once', async () => {
		const first: Record<string, unknown> = { displayName: 'A' }
		const vcardReads = onceOnly(first, 'vcard', 'BEGIN:VCARD\nFN:A\nEND:VCARD')
		const contacts: Record<string, unknown> = { displayName: 'Both' }
		const listReads = onceOnly(contacts, 'contacts', [
			first,
			{ displayName: 'B', vcard: 'BEGIN:VCARD\nFN:B\nEND:VCARD' }
		])
		const content = await generateWAMessageContent({ contacts } as never, { upload } as never)

		expect(content.contactsArrayMessage?.displayName).toBe('Both')
		expect(content.contactsArrayMessage?.contacts?.map(contact => contact.displayName)).toEqual(['A', 'B'])
		expect([listReads(), vcardReads()]).toEqual([1, 1])
	})

	it('reads button reply and album fields once', async () => {
		const buttonReply: Record<string, unknown> = { displayText: 'Yes', index: 0 }
		const idReads = onceOnly(buttonReply, 'id', 'yes')
		const reply = await generateWAMessageContent({ buttonReply, type: 'plain' } as never, { upload } as never)
		expect(reply.buttonsResponseMessage?.selectedButtonId).toBe('yes')
		expect(idReads()).toBe(1)

		const album: Record<string, unknown> = {}
		const imageReads = onceOnly(album, 'expectedImageCount', 2)
		const videoReads = onceOnly(album, 'expectedVideoCount', 1)
		const albumContent = await generateWAMessageContent({ album } as never, { upload } as never)
		expect(albumContent.albumMessage).toMatchObject({ expectedImageCount: 2, expectedVideoCount: 1 })
		expect([imageReads(), videoReads()]).toEqual([1, 1])
	})

	it.each([
		[
			'poll',
			() => ({
				poll: {
					name: 'Lunch?',
					get values(): never {
						throw new Error('boom secret-token')
					}
				}
			})
		],
		[
			'react',
			() => ({
				react: {
					text: '👍',
					get key(): never {
						throw new Error('boom secret-token')
					}
				}
			})
		],
		[
			'event',
			() => ({
				event: {
					get name(): never {
						throw new Error('boom secret-token')
					}
				}
			})
		],
		[
			'contacts',
			() => ({
				contacts: {
					get contacts(): never {
						throw new Error('boom secret-token')
					}
				}
			})
		],
		[
			'linkPreview',
			() => ({
				text: 'https://example.com',
				linkPreview: {
					'matched-text': 'https://example.com',
					get title(): never {
						throw new Error('boom secret-token')
					}
				}
			})
		],
		[
			'buttonReply',
			() => ({
				buttonReply: {
					get id(): never {
						throw new Error('boom secret-token')
					}
				},
				type: 'plain'
			})
		],
		[
			'album',
			() => ({
				album: {
					get expectedImageCount(): never {
						throw new Error('boom secret-token')
					}
				}
			})
		]
	])('maps a throwing %s field getter to a Boom, not raw', async (_field, make) => {
		const error = await generateWAMessageContent(make() as never, { upload } as never).catch(e => e)

		expect(error.output?.statusCode).toBe(400)
		expect(error.message).toBe('Invalid message content')
		expect(error.message).not.toContain('secret-token')
	})
})
