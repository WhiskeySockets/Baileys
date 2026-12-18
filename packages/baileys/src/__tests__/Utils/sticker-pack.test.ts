import { createHash } from 'crypto'
import { promises as fs } from 'fs'
import { proto } from 'protococktail'
import { MEDIA_HKDF_KEY_MAPPING, MEDIA_PATH_MAP } from '../../Defaults'
import type { WAMediaUploadFunction } from '../../Types'
import { hkdfInfoKey } from '../../Utils/messages-media'
import { newsletterMediaHandles } from '../../Utils/newsletter-media'
import { prepareStickerPackMessage } from '../../Utils/sticker-pack'

const webp = (flags = 0) => {
	const buf = Buffer.alloc(30)
	buf.write('RIFF', 0, 'latin1')
	buf.writeUInt32LE(buf.length - 8, 4)
	buf.write('WEBP', 8, 'latin1')
	buf.write('VP8X', 12, 'latin1')
	buf.writeUInt32LE(10, 16)
	buf[20] = flags
	return buf
}

const stickerFileName = (data: Buffer) =>
	`${createHash('sha256').update(data).digest('base64').replace(/\//g, '-')}.webp`

describe('sticker pack media types', () => {
	it('maps the pack and its thumbnail to their MMS paths and HKDF info', () => {
		expect(MEDIA_PATH_MAP['sticker-pack']).toBe('/mms/sticker-pack')
		expect(MEDIA_PATH_MAP['thumbnail-sticker-pack']).toBe('/mms/thumbnail-sticker-pack')
		expect(MEDIA_HKDF_KEY_MAPPING['sticker-pack']).toBe('Sticker Pack')
		expect(MEDIA_HKDF_KEY_MAPPING['thumbnail-sticker-pack']).toBe('Sticker Pack Thumbnail')
		expect(hkdfInfoKey('sticker-pack')).toBe('WhatsApp Sticker Pack Keys')
		expect(hkdfInfoKey('thumbnail-sticker-pack')).toBe('WhatsApp Sticker Pack Thumbnail Keys')
	})
})

describe('prepareStickerPackMessage', () => {
	it('uploads an encrypted pack for a chat with neutral defaults', async () => {
		const uploads: { mediaType: string; newsletter?: boolean }[] = []
		const upload: WAMediaUploadFunction = async (_filePath, opts) => {
			uploads.push(opts)
			return { mediaUrl: 'https://mmg.whatsapp.net/test', directPath: '/v/test.enc' }
		}

		const animated = webp(0x02)
		const message = await prepareStickerPackMessage(
			{
				cover: webp(),
				stickers: [
					{ data: animated, accessibilityLabel: 'wave' },
					{ data: webp(), emojis: ['🔥'], isLottie: true }
				]
			},
			{ upload }
		)

		const pack = message.stickerPackMessage!
		expect(pack.name).toBe('')
		expect(pack.publisher).toBe('')
		expect(pack.packDescription).toBe('')
		expect(pack.stickerPackOrigin).toBe(proto.Message.StickerPackMessage.StickerPackOrigin.USER_CREATED)
		expect(pack.directPath).toBe('/v/test.enc')
		expect(pack.mediaKey).toHaveLength(32)
		expect(pack.fileEncSha256).toHaveLength(32)
		expect(pack.trayIconFileName).toBe(`${pack.stickerPackId}.webp`)
		expect(pack.stickers).toEqual([
			{
				fileName: stickerFileName(animated),
				mimetype: 'image/webp',
				isAnimated: true,
				isLottie: false,
				emojis: ['✨'],
				accessibilityLabel: 'wave'
			},
			{
				fileName: stickerFileName(webp()),
				mimetype: 'image/webp',
				isAnimated: false,
				isLottie: true,
				emojis: ['🔥']
			}
		])
		// the fake cover cannot be thumbnailed, and that must not fail the pack
		expect(uploads).toEqual([expect.objectContaining({ mediaType: 'sticker-pack' })])
		expect(pack.thumbnailDirectPath).toBeFalsy()
	})

	it('uploads a raw stored zip for a newsletter and registers the handle', async () => {
		let zip: Buffer | undefined
		const upload: WAMediaUploadFunction = async (filePath, opts) => {
			expect(opts).toMatchObject({ mediaType: 'sticker-pack', newsletter: true })
			zip = await fs.readFile(filePath)
			return { mediaUrl: 'https://mmg.whatsapp.net/test', directPath: '/v/test', handle: 'handle-1' }
		}

		const sticker = webp()
		const message = await prepareStickerPackMessage(
			{ cover: webp(0x10), stickers: [{ data: sticker }], name: 'Pack', publisher: 'Me', description: 'Desc' },
			{ upload, jid: '120363000000000000@newsletter' }
		)

		const pack = message.stickerPackMessage!
		expect(pack.name).toBe('Pack')
		expect(pack.mediaKey).toBeFalsy()
		expect(pack.fileEncSha256).toBeFalsy()
		expect(newsletterMediaHandles.get(pack)?.handle).toBe('handle-1')

		expect(zip).toBeDefined()
		expect(pack.stickerPackSize).toBe(zip!.length)
		expect(pack.fileLength).toBe(zip!.length)
		// local file headers, the tray icon and the sticker entry, then the end record
		expect(zip!.readUInt32LE(0)).toBe(0x04034b50)
		expect(zip!.includes(Buffer.from(pack.trayIconFileName!))).toBe(true)
		expect(zip!.includes(Buffer.from(stickerFileName(sticker)))).toBe(true)
		expect(zip!.readUInt32LE(zip!.length - 22)).toBe(0x06054b50)
		expect(zip!.readUInt16LE(zip!.length - 22 + 10)).toBe(2)
	})

	it('rejects a pack without a cover, without stickers, or with too many', async () => {
		const upload: WAMediaUploadFunction = async () => ({ mediaUrl: '', directPath: '/v/test' })
		await expect(
			prepareStickerPackMessage({ cover: undefined as never, stickers: [{ data: webp() }] }, { upload })
		).rejects.toThrow('cover')
		await expect(prepareStickerPackMessage({ cover: webp(), stickers: [] }, { upload })).rejects.toThrow(
			'at least one sticker'
		)
		await expect(
			prepareStickerPackMessage(
				{ cover: webp(), stickers: Array.from({ length: 61 }, () => ({ data: webp() })) },
				{ upload }
			)
		).rejects.toThrow('at most 60')
	})

	it('rejects a sticker over 1 MB', async () => {
		const upload: WAMediaUploadFunction = async () => ({ mediaUrl: '', directPath: '/v/test' })
		const big = Buffer.concat([webp(), Buffer.alloc(1024 * 1024)])
		await expect(prepareStickerPackMessage({ cover: webp(), stickers: [{ data: big }] }, { upload })).rejects.toThrow(
			'1 MB'
		)
	})
})
