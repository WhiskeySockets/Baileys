import { jest } from '@jest/globals'
import { createDecipheriv, createHash, createHmac } from 'crypto'
import { promises as fs } from 'fs'
import sharp from 'sharp'
import type { MediaType } from '../../Defaults'
import type { MessageContentGenerationOptions, StickerPackOptions, WAMediaUploadFunction } from '../../Types'
import { downloadMediaMessage, generateWAMessageContent } from '../../Utils/messages'
import { getMediaKeys } from '../../Utils/messages-media'
import { buildStoredZip, MAX_STICKER_PACK_ENTRY_BYTES } from '../../Utils/sticker-pack'
import { oggFile, opusHead } from '../TestUtils/audio'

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

	it('converts stickers that are not WebP', async () => {
		const { pack, uploads } = await send({ name: 'P', publisher: 'B', cover, stickers: [{ data: await png(1, 2, 3) }] })
		const zipUpload = uploads.find(upload => upload.mediaType === 'sticker-pack')!
		const entries = readZip(await decrypt(zipUpload.enc, pack.mediaKey!, 'sticker-pack'))
		const meta = await sharp(entries.get(pack.stickers![0]!.fileName!)).metadata()
		expect(meta).toMatchObject({ format: 'webp', width: 512, height: 512 })
	})

	it('turns photos upright as their EXIF orientation says, for a sticker and the cover', async () => {
		// red above, blue below. Orientation 6 is how a phone stores an upright photo
		const top = await sharp({ create: { width: 200, height: 200, channels: 3, background: 'red' } })
			.png()
			.toBuffer()
		const upright = await sharp({ create: { width: 200, height: 400, channels: 3, background: 'blue' } })
			.composite([{ input: top, left: 0, top: 0 }])
			.png()
			.toBuffer()
		const photo = await sharp(upright).rotate(270).withMetadata({ orientation: 6 }).jpeg().toBuffer()
		const { pack, uploads } = await send({ name: 'P', publisher: 'B', cover: photo, stickers: [{ data: photo }] })
		const zipUpload = uploads.find(upload => upload.mediaType === 'sticker-pack')!
		const entries = readZip(await decrypt(zipUpload.enc, pack.mediaKey!, 'sticker-pack'))
		for (const name of [pack.stickers![0]!.fileName!, pack.trayIconFileName!]) {
			const { data, info } = await sharp(entries.get(name)!).raw().toBuffer({ resolveWithObject: true })
			const colorAt = (height: number) => {
				const at = (Math.floor(info.height * height) * info.width + info.width / 2) * info.channels
				return [...data.subarray(at, at + 3)].map(value => Math.round(value / 255))
			}

			expect([colorAt(0.2), colorAt(0.8)]).toEqual([
				[1, 0, 0],
				[0, 0, 1]
			])
		}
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

describe('sticker pack with audio', () => {
	let red: Buffer, green: Buffer, cover: Buffer
	const audio = oggFile(opusHead(0), 48000 * 2)

	beforeAll(async () => {
		;[red, green, cover] = await Promise.all([webp(255, 0, 0), webp(0, 255, 0), png(255, 0, 255)])
	})

	const sendAudio = async (stickerPack: StickerPackOptions, jid?: string) => {
		const { options, uploads } = makeOptions(jid)
		const message = await generateWAMessageContent({ stickerPack }, options)
		return { message, pack: message.audioStickerPackMessage!.message!.stickerPackMessage!, uploads }
	}

	it('wraps a pack with audio in audioStickerPackMessage and zips the sound with its sticker', async () => {
		const { message, pack, uploads } = await sendAudio({
			name: 'Sounds',
			publisher: 'Baileys',
			packId: 'sounds-pack',
			cover,
			stickers: [
				{ data: red, audio, emojis: ['🔴'] },
				{ data: green, audio }
			]
		})

		expect(message.stickerPackMessage).toBeFalsy()
		expect(message.audioStickerPackMessage?.message?.stickerPackMessage).toBe(pack)
		const zipUpload = uploads.find(upload => upload.mediaType === 'sticker-pack')!
		const zip = await decrypt(zipUpload.enc, pack.mediaKey!, 'sticker-pack')
		const entries = readZip(zip)

		// both stickers share the one sound file
		const soundName = pack.stickers![0]!.audio!.fileName!
		expect(soundName).toMatch(/\.opus$/)
		expect(pack.stickers![1]!.audio!.fileName).toBe(soundName)
		expect([...entries.keys()].filter(name => name.endsWith('.opus'))).toEqual([soundName])
		expect(entries.get(soundName)!.equals(audio)).toBe(true)
		expect(pack.stickers![0]!.audio).toMatchObject({ mimetype: 'audio/ogg; codecs=opus' })
		expect(pack.stickers![0]!.emojis).toEqual(['🔴'])
		expect(Buffer.from(pack.stickers![0]!.audio!.fileSha256!).equals(sha256(audio))).toBe(true)

		// the sticker itself carries the link to its sound, and stays a readable WebP
		const sticker = entries.get(pack.stickers![0]!.fileName!)!
		expect(sticker.includes(Buffer.from(`"sound-sha256":"${sha256(audio).toString('base64')}"`))).toBe(true)
		expect(await sharp(sticker).metadata()).toMatchObject({ format: 'webp', width: 512, height: 512 })
	})

	it('accepts audioStickerPack in the same shape as stickerPack', async () => {
		const { options } = makeOptions()
		const message = await generateWAMessageContent(
			{
				audioStickerPack: {
					name: 'Sounds',
					publisher: 'Baileys',
					cover,
					stickers: [{ data: red, audio }, { data: green }]
				}
			},
			options
		)
		expect(message.stickerPackMessage).toBeFalsy()
		expect(
			message.audioStickerPackMessage?.message?.stickerPackMessage?.stickers?.map(sticker => !!sticker.audio)
		).toEqual([true, false])
	})

	it('rejects audioStickerPack without any audio before uploading', async () => {
		const { options, uploads } = makeOptions()
		await expect(
			generateWAMessageContent(
				{ audioStickerPack: { name: 'Plain', publisher: 'Baileys', cover, stickers: [{ data: red }] } },
				options
			)
		).rejects.toThrow(/at least one sticker with audio/)
		expect(uploads).toHaveLength(0)
	})

	it('sends a pack without audio as a plain stickerPackMessage', async () => {
		const { options } = makeOptions()
		const message = await generateWAMessageContent(
			{ stickerPack: { name: 'Plain', publisher: 'Baileys', cover, stickers: [{ data: red }] } },
			options
		)
		expect(message.stickerPackMessage).toBeTruthy()
		expect(message.audioStickerPackMessage).toBeFalsy()
	})

	it('keeps stickers without audio in the same pack', async () => {
		const { pack } = await sendAudio({
			name: 'Mixed',
			publisher: 'Baileys',
			cover,
			stickers: [{ data: red, audio }, { data: green }]
		})
		expect(pack.stickers!.map(sticker => !!sticker.audio)).toEqual([true, false])
	})

	it.each([
		[
			'audio over 10 seconds',
			() => ({ stickers: [{ data: red, audio: oggFile(opusHead(0), 48000 * 11) }] }),
			/at most 10 seconds/
		],
		[
			'audio over 256 KB',
			() => ({ stickers: [{ data: red, audio: Buffer.concat([audio, Buffer.alloc(256 * 1024)]) }] }),
			/larger than 256 KB/
		]
	])('rejects %s before uploading', async (_, pack, error) => {
		const { options, uploads } = makeOptions()
		await expect(
			generateWAMessageContent({ stickerPack: { name: 'N', publisher: 'P', cover, ...pack() } }, options)
		).rejects.toThrow(error)
		expect(uploads).toHaveLength(0)
	})

	it('rejects a pack whose stickers and sounds together pass the unpacked limit', async () => {
		const stickers = Array.from({ length: 60 }, (_, index) => {
			const junk = Buffer.alloc(1_048_000 - red.length, index)
			junk.write('JUNK', 0, 'latin1')
			junk.writeUInt32LE(junk.length - 8, 4)
			const data = Buffer.concat([red.subarray(0, 12), junk, red.subarray(12)])
			data.writeUInt32LE(data.length - 8, 4)
			return { data, audio: Buffer.concat([audio, Buffer.alloc(20_000, index)]) }
		})
		const { options, uploads } = makeOptions()
		await expect(
			generateWAMessageContent({ stickerPack: { name: 'Big', publisher: 'Baileys', cover, stickers } }, options)
		).rejects.toThrow(/61 MB unpacked/)
		expect(uploads).toHaveLength(0)
	})

	it.each(['123@newsletter', 'status@broadcast', '123@bot'])('rejects a pack with audio for %s', async jid => {
		await expect(
			sendAudio({ name: 'N', publisher: 'P', cover, stickers: [{ data: red, audio }] }, jid)
		).rejects.toThrow(/cannot be sent/)
	})
})
