import { jest } from '@jest/globals'
import { createDecipheriv, createHash, createHmac } from 'crypto'
import { promises as fs } from 'fs'
import sharp from 'sharp'
import type { MediaType } from '../../Defaults'
import type { MessageContentGenerationOptions, StickerPackOptions, WAMediaUploadFunction } from '../../Types'
import { downloadMediaMessage, generateWAMessageContent } from '../../Utils/messages'
import { getMediaKeys } from '../../Utils/messages-media'
import { buildStoredZip, MAX_STICKER_PACK_ENTRY_BYTES } from '../../Utils/sticker-pack'

type Upload = { mediaType: MediaType; fileEncSha256B64: string; enc: Buffer; directPath: string }

const makeOptions = (jid = '5550001111@s.whatsapp.net') => {
	const uploads: Upload[] = []
	const upload: WAMediaUploadFunction = async (filePath, { mediaType, fileEncSha256B64 }) => {
		const directPath = `/v/t62.${mediaType}/${uploads.length}.enc`
		uploads.push({ mediaType, fileEncSha256B64, enc: await fs.readFile(filePath), directPath })
		return { mediaUrl: `https://mmg.whatsapp.net${directPath}`, directPath }
	}

	const options = { upload, jid, mediaUploadTimeoutMs: 10_000 } as MessageContentGenerationOptions
	return { options, uploads }
}

const solid = (r: number, g: number, b: number) =>
	sharp({ create: { width: 512, height: 512, channels: 4, background: { r, g, b, alpha: 1 } } })

const webp = (r: number, g: number, b: number) => solid(r, g, b).webp().toBuffer()
const png = (r: number, g: number, b: number) => solid(r, g, b).png().toBuffer()

/** The checks on the encrypted file in WA Web's media download (HMAC over iv + ciphertext, first 10 bytes) */
const decrypt = async (enc: Buffer, mediaKey: Uint8Array, mediaType: MediaType) => {
	const { iv, cipherKey, macKey } = await getMediaKeys(mediaKey, mediaType)
	const body = enc.subarray(0, -10)
	const mac = createHmac('sha256', macKey!).update(iv).update(body).digest().subarray(0, 10)
	expect(mac.equals(enc.subarray(-10))).toBe(true)
	const decipher = createDecipheriv('aes-256-cbc', cipherKey, iv)
	return Buffer.concat([decipher.update(body), decipher.final()])
}

const sha256 = (data: Buffer) => createHash('sha256').update(data).digest()

/**
 * Reads a ZIP the way WA Web's WAWebMediaBoundedUnzip does for sticker packs: from the central
 * directory, refusing ZIP64, the encryption flag, compression other than store/deflate,
 * duplicate names, mismatched local headers and entries over 1 MiB.
 */
const readZip = (zip: Buffer) => {
	const end = zip.length - 22
	expect(zip.readUInt32LE(end)).toBe(0x06054b50)
	const count = zip.readUInt16LE(end + 10)
	expect(zip.readUInt16LE(end + 8)).toBe(count)
	const size = zip.readUInt32LE(end + 12)
	const start = zip.readUInt32LE(end + 16)
	expect(start + size).toBe(end)

	const entries = new Map<string, Buffer>()
	let offset = start
	for (let i = 0; i < count; i++) {
		expect(zip.readUInt32LE(offset)).toBe(0x02014b50)
		const flags = zip.readUInt16LE(offset + 8)
		const method = zip.readUInt16LE(offset + 10)
		const compressed = zip.readUInt32LE(offset + 20)
		const original = zip.readUInt32LE(offset + 24)
		const nameLength = zip.readUInt16LE(offset + 28)
		const local = zip.readUInt32LE(offset + 42)
		expect(flags % 2).toBe(0)
		expect(flags).toBeLessThan(4096)
		expect([0, 8]).toContain(method)
		expect(original).toBeLessThanOrEqual(MAX_STICKER_PACK_ENTRY_BYTES)
		const name = zip.toString('utf8', offset + 46, offset + 46 + nameLength)
		expect(entries.has(name)).toBe(false)

		expect(zip.readUInt32LE(local)).toBe(0x04034b50)
		expect(zip.toString('utf8', local + 30, local + 30 + nameLength)).toBe(name)
		expect(zip.readUInt32LE(local + 18)).toBe(compressed)
		expect(zip.readUInt32LE(local + 22)).toBe(original)
		const dataStart = local + 30 + nameLength + zip.readUInt16LE(local + 28)
		entries.set(name, zip.subarray(dataStart, dataStart + compressed))
		offset += 46 + nameLength + zip.readUInt16LE(offset + 30) + zip.readUInt16LE(offset + 32)
	}

	expect(offset).toBe(end)
	return entries
}

const send = async (stickerPack: StickerPackOptions, jid?: string) => {
	const { options, uploads } = makeOptions(jid)
	const message = await generateWAMessageContent({ stickerPack }, options)
	return { pack: message.stickerPackMessage!, uploads }
}

describe('sticker pack messages', () => {
	let red: Buffer, green: Buffer, blue: Buffer, yellow: Buffer, cover: Buffer

	beforeAll(async () => {
		;[red, green, blue, yellow, cover] = await Promise.all([
			webp(255, 0, 0),
			webp(0, 255, 0),
			webp(0, 0, 255),
			webp(255, 255, 0),
			png(255, 0, 255)
		])
	})

	it('uploads the pack as a ZIP encrypted with the sticker pack keys', async () => {
		const { pack, uploads } = await send({
			name: 'Colors',
			publisher: 'Baileys',
			description: 'Solid colors',
			packId: 'colors-pack',
			cover,
			stickers: [{ data: red, emojis: ['🔴'], accessibilityLabel: 'red square' }, { data: green }]
		})

		const zipUpload = uploads.find(upload => upload.mediaType === 'sticker-pack')!
		expect(zipUpload).toBeDefined()
		expect(pack.directPath).toBe(zipUpload.directPath)
		expect(Buffer.from(pack.fileEncSha256!).toString('base64')).toBe(zipUpload.fileEncSha256B64)
		expect(sha256(zipUpload.enc).equals(Buffer.from(pack.fileEncSha256!))).toBe(true)

		const zip = await decrypt(zipUpload.enc, pack.mediaKey!, 'sticker-pack')
		expect(sha256(zip).equals(Buffer.from(pack.fileSha256!))).toBe(true)
		expect(Number(pack.fileLength)).toBe(zip.length)
		expect(Number(pack.stickerPackSize)).toBe(zip.length)

		const entries = readZip(zip)
		expect([...entries.keys()].sort()).toEqual([...pack.stickers!.map(s => s.fileName!), 'colors-pack.png'].sort())
		expect(entries.get(pack.stickers![0]!.fileName!)!.equals(red)).toBe(true)
		expect(entries.get(pack.stickers![1]!.fileName!)!.equals(green)).toBe(true)

		const tray = await sharp(entries.get(pack.trayIconFileName!)).metadata()
		expect(tray).toMatchObject({ format: 'png', width: 252, height: 252 })

		expect(pack).toMatchObject({
			stickerPackId: 'colors-pack',
			name: 'Colors',
			publisher: 'Baileys',
			packDescription: 'Solid colors',
			trayIconFileName: 'colors-pack.png'
		})
		expect(pack.stickers).toEqual([
			{
				fileName: expect.stringMatching(/^[A-Za-z0-9+=-]+\.webp$/),
				isAnimated: false,
				emojis: ['🔴'],
				accessibilityLabel: 'red square',
				mimetype: 'image/webp'
			},
			{ fileName: expect.stringMatching(/\.webp$/), isAnimated: false, emojis: [], mimetype: 'image/webp' }
		])
	})

	it('uploads a thumbnail encrypted with the pack media key and the thumbnail keys', async () => {
		const { pack, uploads } = await send({
			name: 'Grid',
			publisher: 'Baileys',
			cover,
			stickers: [{ data: red }, { data: green }, { data: blue }, { data: yellow }]
		})

		const thumbUpload = uploads.find(upload => upload.mediaType === 'thumbnail-sticker-pack')!
		expect(pack.thumbnailDirectPath).toBe(thumbUpload.directPath)
		expect(sha256(thumbUpload.enc).equals(Buffer.from(pack.thumbnailEncSha256!))).toBe(true)
		const thumbnail = await decrypt(thumbUpload.enc, pack.mediaKey!, 'thumbnail-sticker-pack')
		expect(sha256(thumbnail).equals(Buffer.from(pack.thumbnailSha256!))).toBe(true)

		// WA Web's own 2x2 grid: 25px padding, 250px cells, 50px gap
		const { data, info } = await sharp(thumbnail).raw().toBuffer({ resolveWithObject: true })
		expect(info).toMatchObject({ width: 600, height: 600 })
		// lossy WebP shifts colors slightly, so round each channel
		const pixel = (x: number, y: number) =>
			[...data.subarray((y * 600 + x) * 4, (y * 600 + x) * 4 + 3)].map(value => Math.round(value / 255))
		expect(pixel(150, 150)).toEqual([1, 0, 0])
		expect(pixel(450, 150)).toEqual([0, 1, 0])
		expect(pixel(150, 450)).toEqual([0, 0, 1])
		expect(pixel(450, 450)).toEqual([1, 1, 0])
		expect(data[(10 * 600 + 10) * 4 + 3]).toBe(0)
	})

	it('sends the pack without a thumbnail when the preview upload fails', async () => {
		const { options, uploads } = makeOptions()
		const upload = options.upload
		options.upload = async (filePath, opts) => {
			if (opts.mediaType === 'thumbnail-sticker-pack') {
				throw new Error('preview upload refused')
			}

			return upload(filePath, opts)
		}

		const message = await generateWAMessageContent(
			{ stickerPack: { name: 'P', publisher: 'B', cover, stickers: [{ data: red }] } },
			options
		)

		expect(message.stickerPackMessage?.directPath).toBe(uploads[0]?.directPath)
		expect(message.stickerPackMessage?.thumbnailDirectPath).toBeUndefined()
	})

	it('sends the pack without a thumbnail when the preview path is malformed', async () => {
		const { options, uploads } = makeOptions()
		const upload = options.upload
		options.upload = async (filePath, opts) => {
			if (opts.mediaType === 'thumbnail-sticker-pack') {
				return { directPath: '//evil.example/thumb' }
			}

			return upload(filePath, opts)
		}

		const message = await generateWAMessageContent(
			{ stickerPack: { name: 'P', publisher: 'B', cover, stickers: [{ data: red }] } },
			options
		)

		expect(message.stickerPackMessage?.directPath).toBe(uploads[0]?.directPath)
		expect(message.stickerPackMessage?.thumbnailDirectPath).toBeUndefined()
	})

	it('sends the pack without a thumbnail when the preview directPath getter throws', async () => {
		const { options, uploads } = makeOptions()
		const upload = options.upload
		options.upload = async (filePath, opts) => {
			if (opts.mediaType === 'thumbnail-sticker-pack') {
				return Object.defineProperty({}, 'directPath', {
					get() {
						throw new Error('broken getter')
					}
				})
			}

			return upload(filePath, opts)
		}

		const message = await generateWAMessageContent(
			{ stickerPack: { name: 'P', publisher: 'B', cover, stickers: [{ data: red }] } },
			options
		)

		expect(message.stickerPackMessage?.directPath).toBe(uploads[0]?.directPath)
		expect(message.stickerPackMessage?.thumbnailDirectPath).toBeUndefined()
	})

	it('logs a preview failure sanitized and survives a throwing logger', async () => {
		const { options, uploads } = makeOptions()
		const upload = options.upload
		options.upload = async (filePath, opts) => {
			if (opts.mediaType === 'thumbnail-sticker-pack') {
				throw Object.assign(new Error('refused auth=secret-token'), { name: 'auth=secret-token' })
			}

			return upload(filePath, opts)
		}

		const warnObjects: unknown[] = []
		const capture =
			(channel: string) =>
			(...args: unknown[]) =>
				warnObjects.push([channel, ...args])
		const logger = {
			level: 'silent',
			child: () => logger,
			trace: capture('trace'),
			debug: capture('debug'),
			info: capture('info'),
			warn: capture('warn'),
			error: capture('error')
		}
		options.logger = logger

		const message = await generateWAMessageContent(
			{ stickerPack: { name: 'P', publisher: 'B', cover, stickers: [{ data: red }] } },
			options
		)

		expect(message.stickerPackMessage?.directPath).toBe(uploads[0]?.directPath)
		expect(message.stickerPackMessage?.thumbnailDirectPath).toBeUndefined()
		expect(warnObjects).toContainEqual([
			'warn',
			{ errorName: 'auth=[redacted]' },
			'failed to upload sticker pack preview, sending without it'
		])
		expect(JSON.stringify(warnObjects)).not.toContain('secret-token')

		options.logger = {
			...logger,
			warn: () => {
				throw new Error('logger boom')
			},
			debug: () => {
				throw new Error('logger boom')
			}
		}
		const second = await generateWAMessageContent(
			{ stickerPack: { name: 'P', publisher: 'B', cover, stickers: [{ data: red }] } },
			options
		)
		expect(second.stickerPackMessage?.directPath).toBe(uploads[1]?.directPath)
		expect(second.stickerPackMessage?.thumbnailDirectPath).toBeUndefined()
	})

	it('sends the pack when the preview cannot be rendered', async () => {
		const { options, uploads } = makeOptions()
		const corruptWebp = Buffer.concat([
			Buffer.from('RIFF'),
			Buffer.from([0x24, 0, 0, 0]),
			Buffer.from('WEBP'),
			Buffer.alloc(32, 0x41)
		])

		const message = await generateWAMessageContent(
			{ stickerPack: { name: 'P', publisher: 'B', cover, stickers: [{ data: corruptWebp }] } },
			options
		)

		expect(message.stickerPackMessage?.directPath).toBe(uploads[0]?.directPath)
		expect(message.stickerPackMessage?.thumbnailDirectPath).toBeUndefined()
		expect(uploads).toHaveLength(1)
	})

	it('sends the pack when a custom preview upload throws synchronously', async () => {
		const { options } = makeOptions()
		options.upload = (filePath: string, opts: { mediaType: MediaType }) => {
			if (opts.mediaType === 'thumbnail-sticker-pack') {
				throw new Error('preview upload refused synchronously')
			}

			return (async () => {
				// still reading the pack file when the preview throws
				await new Promise(resolve => setTimeout(resolve, 50))
				await fs.readFile(filePath)
				return { directPath: '/v/pack.enc' }
			})()
		}

		const message = await generateWAMessageContent(
			{ stickerPack: { name: 'P', publisher: 'B', cover, stickers: [{ data: red }] } },
			options
		)

		expect(message.stickerPackMessage?.directPath).toBe('/v/pack.enc')
		expect(message.stickerPackMessage?.thumbnailDirectPath).toBeUndefined()
	})

	it('does not hold a pack failure hostage to a stalled preview upload', async () => {
		const { options } = makeOptions()
		let previewPath = ''
		let releasePreview!: () => void
		options.upload = async (filePath: string, opts: { mediaType: MediaType }) => {
			if (opts.mediaType === 'thumbnail-sticker-pack') {
				previewPath = filePath
				await new Promise<void>(resolve => {
					releasePreview = resolve
				})
				return { directPath: '/v/preview.enc' }
			}

			throw new Error('pack upload refused')
		}

		const result = generateWAMessageContent(
			{ stickerPack: { name: 'P', publisher: 'B', cover, stickers: [{ data: red }] } },
			options
		).catch(error => error)
		let timeout: ReturnType<typeof setTimeout> | undefined
		try {
			const outcome = await Promise.race([
				result,
				new Promise(resolve => {
					timeout = setTimeout(() => resolve('timed out waiting for the pack error'), 2000)
				})
			])
			expect(outcome).toBeInstanceOf(Error)
			expect((outcome as Error).message).toBe('pack upload refused')
			// the preview file is still there while its upload is stalled
			await fs.access(previewPath)
		} finally {
			clearTimeout(timeout)
			releasePreview()
		}

		// the preview file is removed once its upload settles, not before
		for (let i = 0; i < 100; i++) {
			const exists = await fs
				.access(previewPath)
				.then(() => true)
				.catch(() => false)
			if (!exists) {
				break
			}

			await new Promise(resolve => setTimeout(resolve, 10))
		}

		await expect(fs.access(previewPath)).rejects.toThrow()
	})

	it('converts stickers that are not WebP', async () => {
		const { pack, uploads } = await send({ name: 'P', publisher: 'B', cover, stickers: [{ data: await png(1, 2, 3) }] })
		const zipUpload = uploads.find(upload => upload.mediaType === 'sticker-pack')!
		const entries = readZip(await decrypt(zipUpload.enc, pack.mediaKey!, 'sticker-pack'))
		const meta = await sharp(entries.get(pack.stickers![0]!.fileName!)).metadata()
		expect(meta).toMatchObject({ format: 'webp', width: 512, height: 512 })
	})

	it('marks animated stickers', async () => {
		const animated = await sharp([red, green], { join: { animated: true } })
			.webp({ loop: 0 })
			.toBuffer()
		const { pack } = await send({ name: 'A', publisher: 'B', cover, stickers: [{ data: animated }, { data: blue }] })
		expect(pack.stickers!.map(s => s.isAnimated)).toEqual([true, false])
	})

	it('can be downloaded back with downloadMediaMessage', async () => {
		const { pack, uploads } = await send({ name: 'D', publisher: 'B', cover, stickers: [{ data: red }] })
		const zipUpload = uploads.find(upload => upload.mediaType === 'sticker-pack')!
		const fetchSpy = jest
			.spyOn(globalThis, 'fetch')
			.mockImplementation(async () => new Response(new Uint8Array(zipUpload.enc)))
		try {
			const zip = await downloadMediaMessage(
				{ key: { remoteJid: '5550001111@s.whatsapp.net', id: 'X' }, message: { stickerPackMessage: pack } },
				'buffer',
				{}
			)
			expect(String(fetchSpy.mock.calls[0]?.[0])).toContain(pack.directPath!)
			expect(sha256(zip).equals(Buffer.from(pack.fileSha256!))).toBe(true)
		} finally {
			fetchSpy.mockRestore()
		}
	})

	describe('rejects what WhatsApp would not take', () => {
		const base = () => ({ name: 'N', publisher: 'P', cover, stickers: [{ data: red }] })

		it.each([
			['no stickers', () => ({ ...base(), stickers: [] }), /at least one sticker/],
			['61 stickers', () => ({ ...base(), stickers: Array.from({ length: 61 }, () => ({ data: red })) }), /at most 60/],
			[
				'more than 180 emojis',
				() => ({ ...base(), stickers: [{ data: red, emojis: Array.from({ length: 181 }, () => '😀') }] }),
				/at most 180 emojis/
			],
			['no name', () => ({ ...base(), name: ' ' }), /needs a name/],
			['no publisher', () => ({ ...base(), publisher: '' }), /needs a publisher/],
			['a pack ID with a slash', () => ({ ...base(), packId: '../x' }), /packId/],
			['the same sticker twice', () => ({ ...base(), stickers: [{ data: red }, { data: red }] }), /same image/]
		])('%s', async (_, pack, error) => {
			const { options, uploads } = makeOptions()
			await expect(generateWAMessageContent({ stickerPack: pack() }, options)).rejects.toThrow(error)
			expect(uploads).toHaveLength(0)
		})

		it('a sticker over 1 MB', async () => {
			const big = Buffer.concat([red.subarray(0, 12), Buffer.alloc(MAX_STICKER_PACK_ENTRY_BYTES)])
			big.writeUInt32LE(big.length - 8, 4)
			await expect(send({ ...base(), stickers: [{ data: big }] })).rejects.toThrow(/at most 1 MB/)
		})

		it('a pack upload without a directPath', async () => {
			const { options } = makeOptions()
			options.upload = async () => ({ mediaUrl: 'https://mmg.whatsapp.net/x', directPath: '' })
			await expect(generateWAMessageContent({ stickerPack: base() }, options)).rejects.toThrow(/no directPath/)
		})

		it('a channel as the recipient', async () => {
			await expect(send(base(), '123@newsletter')).rejects.toThrow(/channels/)
		})

		it('an error has status 400', async () => {
			const error = await send({ ...base(), stickers: [] }).catch(err => err)
			expect(error.output.statusCode).toBe(400)
		})
	})
	it('does not hold a successful pack hostage to a stalled preview upload', async () => {
		const { options } = makeOptions()
		options.mediaUploadTimeoutMs = 50
		let previewPath = ''
		let releasePreview!: () => void
		options.upload = async (filePath: string, opts: { mediaType: MediaType }) => {
			if (opts.mediaType === 'thumbnail-sticker-pack') {
				previewPath = filePath
				await new Promise<void>(resolve => {
					releasePreview = resolve
				})
				return { directPath: '/v/preview.enc' }
			}

			return { directPath: '/v/pack.enc' }
		}

		const started = Date.now()
		try {
			const message = await generateWAMessageContent(
				{ stickerPack: { name: 'P', publisher: 'B', cover, stickers: [{ data: red }] } },
				options
			)
			expect(Date.now() - started).toBeLessThan(1500)
			expect(message.stickerPackMessage?.directPath).toBe('/v/pack.enc')
			expect(message.stickerPackMessage?.thumbnailDirectPath).toBeUndefined()
			// the preview file stays while its upload is still stalled
			await fs.access(previewPath)
		} finally {
			releasePreview()
		}

		for (let i = 0; i < 100; i++) {
			try {
				await fs.access(previewPath)
				await new Promise(resolve => setTimeout(resolve, 10))
			} catch {
				break
			}
		}

		await expect(fs.access(previewPath)).rejects.toThrow()
	})

	it('sends the pack when the media upload timeout getter throws', async () => {
		const { options } = makeOptions()
		Object.defineProperty(options, 'mediaUploadTimeoutMs', {
			get() {
				throw new Error('timeout getter')
			}
		})

		const message = await generateWAMessageContent(
			{ stickerPack: { name: 'P', publisher: 'B', cover, stickers: [{ data: red }] } },
			options
		)

		expect(message.stickerPackMessage?.directPath).toBeDefined()
		expect(message.stickerPackMessage?.thumbnailDirectPath).toBeDefined()
	})

	it('does not let a huge media upload timeout overflow the preview bound', async () => {
		const { options } = makeOptions()
		options.mediaUploadTimeoutMs = 1e20
		options.upload = async (_filePath: string, opts: { mediaType: MediaType }) => {
			await new Promise(resolve => setTimeout(resolve, opts.mediaType === 'thumbnail-sticker-pack' ? 60 : 120))
			return { directPath: opts.mediaType === 'thumbnail-sticker-pack' ? '/v/preview.enc' : '/v/pack.enc' }
		}

		const message = await generateWAMessageContent(
			{ stickerPack: { name: 'P', publisher: 'B', cover, stickers: [{ data: red }] } },
			options
		)

		expect(message.stickerPackMessage?.thumbnailDirectPath).toBe('/v/preview.enc')
	})

	it('leaves out a preview that settles after the bound but before the pack', async () => {
		const { options } = makeOptions()
		options.mediaUploadTimeoutMs = 50.5
		options.upload = async (_filePath: string, opts: { mediaType: MediaType }) => {
			await new Promise(resolve => setTimeout(resolve, opts.mediaType === 'thumbnail-sticker-pack' ? 90 : 160))
			return { directPath: opts.mediaType === 'thumbnail-sticker-pack' ? '/v/preview.enc' : '/v/pack.enc' }
		}

		const message = await generateWAMessageContent(
			{ stickerPack: { name: 'P', publisher: 'B', cover, stickers: [{ data: red }] } },
			options
		)

		expect(message.stickerPackMessage?.directPath).toBe('/v/pack.enc')
		expect(message.stickerPackMessage?.thumbnailDirectPath).toBeUndefined()
	})

	it('logs a preview render failure sanitized', async () => {
		const { options, uploads } = makeOptions()
		const corruptWebp = Buffer.concat([
			Buffer.from('RIFF'),
			Buffer.from([0x24, 0, 0, 0]),
			Buffer.from('WEBP'),
			Buffer.alloc(32, 0x41)
		])
		const warnObjects: unknown[] = []
		const capture =
			(channel: string) =>
			(...args: unknown[]) =>
				warnObjects.push([channel, ...args])
		const logger = {
			level: 'silent',
			child: (bindings: Record<string, unknown>) => {
				warnObjects.push(['child', bindings])
				return logger
			},
			trace: capture('trace'),
			debug: capture('debug'),
			info: capture('info'),
			warn: capture('warn'),
			error: capture('error')
		}
		options.logger = logger

		const message = await generateWAMessageContent(
			{ stickerPack: { name: 'P', publisher: 'B', cover, stickers: [{ data: corruptWebp }] } },
			options
		)

		expect(message.stickerPackMessage?.directPath).toBe(uploads[0]?.directPath)
		const renderWarn = warnObjects.find(
			entry => Array.isArray(entry) && entry[2] === 'failed to render sticker pack preview'
		) as unknown[]
		expect(renderWarn).toBeDefined()
		expect(Object.keys(renderWarn[1] as Record<string, unknown>)).toEqual(['errorName'])
		expect(JSON.stringify(warnObjects)).not.toContain('secret-token')
	})
})

describe('buildStoredZip', () => {
	it('refuses duplicate entry names, which WA Web rejects', () => {
		expect(() =>
			buildStoredZip([
				{ name: 'a', data: Buffer.from('1') },
				{ name: 'a', data: Buffer.from('2') }
			])
		).toThrow(/duplicate/)
	})

	it('writes the standard CRC-32 of each entry', () => {
		const zip = buildStoredZip([{ name: 'x', data: Buffer.from('123456789') }])
		expect(zip.readUInt32LE(14)).toBe(0xcbf43926)
	})
})

describe('prepareStickerPackMessage pack guards', () => {
	it('maps a throwing pack name getter to a Boom, not raw', async () => {
		const pack = { publisher: 'B', cover: Buffer.from('x'), stickers: [{ data: Buffer.from('y') }] }
		Object.defineProperty(pack, 'name', {
			get: () => {
				throw new Error('name boom secret-token')
			}
		})
		const error = await generateWAMessageContent({ stickerPack: pack as never }, {
			upload: async () => ({ directPath: '/media' })
		} as never).catch(e => e)

		expect(error.message).toBe('Invalid sticker pack')
		expect(error.message).not.toContain('secret-token')
	})

	it('refuses a packId object instead of coercing it through the regex', async () => {
		const pack = {
			name: 'A',
			publisher: 'B',
			cover: Buffer.from('x'),
			stickers: [{ data: Buffer.from('y') }],
			packId: {
				toString: () => {
					throw new Error('packId secret-token')
				}
			}
		}
		const error = await generateWAMessageContent({ stickerPack: pack as never }, {
			upload: async () => ({ directPath: '/media' })
		} as never).catch(e => e)
		expect(error.output?.statusCode).toBe(400)
		expect(error.message).not.toContain('secret-token')
	})

	it.each([
		{ description: 42 },
		{ stickers: [{ data: Buffer.from('y'), accessibilityLabel: 42 }] },
		{ stickers: [{ data: Buffer.from('y'), emojis: 'smile' }] },
		{ stickers: [{ data: Buffer.from('y'), emojis: [42] }] }
	])('refuses non-string pack fields %j', async extra => {
		const pack = {
			name: 'A',
			publisher: 'B',
			cover: Buffer.from('x'),
			stickers: [{ data: Buffer.from('y') }],
			...extra
		}
		const error = await generateWAMessageContent({ stickerPack: pack as never }, {
			upload: async () => ({ directPath: '/media' })
		} as never).catch(e => e)
		expect(error.message).toBe('Invalid sticker pack')
	})
})
