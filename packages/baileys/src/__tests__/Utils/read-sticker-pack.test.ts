import type { proto } from 'protococktail'
import sharp from 'sharp'
import { deflateRawSync } from 'zlib'
import type { StickerPackOptions, WAMediaUploadFunction } from '../../Types'
import { generateWAMessageContent } from '../../Utils/messages'
import { readStickerPack } from '../../Utils/read-sticker-pack'
import { buildStoredZip, MAX_STICKER_PACK_ENTRY_BYTES } from '../../Utils/sticker-pack'

const sticker = (seed: number) => Buffer.from(`RIFF\x04\0\0\0WEBPVP8 ${seed}`, 'latin1')
const animated = Buffer.concat([
	Buffer.from('RIFF\x0a\0\0\0WEBPVP8X\x0a\0\0\0', 'latin1'),
	Buffer.from([0x02, 0, 0, 0])
])

const pack = (stickers: proto.Message.StickerPackMessage.ISticker[], more: object = {}) =>
	({
		stickerPackId: 'id-1',
		name: 'Cats',
		publisher: 'Me',
		trayIconFileName: 'tray.png',
		stickers,
		...more
	}) as proto.Message.IStickerPackMessage

const zip = buildStoredZip([
	{ name: 'b.webp', data: sticker(2) },
	{ name: 'a.webp', data: animated },
	{ name: 'tray.png', data: Buffer.from('tray') }
])
const listed = pack([{ fileName: 'a.webp', emojis: ['😺'], accessibilityLabel: 'A cat' }, { fileName: 'b.webp' }])

/** A ZIP with one compressed file, as other apps make them, with a data descriptor if asked */
const deflatedZip = (
	data: Buffer,
	{
		hasDescriptor = false,
		size = data.length,
		signature = true,
		descriptorSize = size,
		crc = 0
	}: { hasDescriptor?: boolean; size?: number; signature?: boolean; descriptorSize?: number; crc?: number } = {}
) => {
	const packed = deflateRawSync(data)
	const name = Buffer.from('a.webp')
	const flags = hasDescriptor ? 8 : 0
	const local = Buffer.alloc(30)
	local.writeUInt32LE(0x04034b50, 0)
	local.writeUInt16LE(flags, 6)
	local.writeUInt16LE(8, 8)
	local.writeUInt32LE(hasDescriptor ? 0 : packed.length, 18)
	local.writeUInt32LE(hasDescriptor ? 0 : size, 22)
	local.writeUInt16LE(name.length, 26)
	let descriptor = Buffer.alloc(hasDescriptor ? 16 : 0)
	if (hasDescriptor) {
		descriptor.writeUInt32LE(0x08074b50, 0)
		descriptor.writeUInt32LE(crc, 4)
		descriptor.writeUInt32LE(packed.length, 8)
		descriptor.writeUInt32LE(descriptorSize, 12)
		descriptor = descriptor.subarray(signature ? 0 : 4)
	}

	const central = Buffer.alloc(46)
	central.writeUInt32LE(0x02014b50, 0)
	central.writeUInt16LE(flags, 8)
	central.writeUInt16LE(8, 10)
	central.writeUInt32LE(packed.length, 20)
	central.writeUInt32LE(size, 24)
	central.writeUInt16LE(name.length, 28)
	const files = Buffer.concat([local, name, packed, descriptor])
	const end = Buffer.alloc(22)
	end.writeUInt32LE(0x06054b50, 0)
	end.writeUInt16LE(1, 8)
	end.writeUInt16LE(1, 10)
	end.writeUInt32LE(central.length + name.length, 12)
	end.writeUInt32LE(files.length, 16)
	return Buffer.concat([files, central, name, end])
}

/** Changes bytes in a copy, counted from the first place of a ZIP signature */
const patch = (file: Buffer, signature: number, change: (copy: Buffer, at: number) => void) => {
	const copy = Buffer.from(file)
	const bytes = Buffer.alloc(4)
	bytes.writeUInt32LE(signature)
	change(copy, copy.indexOf(bytes))
	return copy
}

const LOCAL = 0x04034b50
const CENTRAL = 0x02014b50
const END = 0x06054b50

describe('readStickerPack', () => {
	it('gives the stickers in the order of the message, with their details and the cover', async () => {
		expect(await readStickerPack(zip, { ...listed, packDescription: 'All cats' })).toEqual({
			packId: 'id-1',
			name: 'Cats',
			publisher: 'Me',
			description: 'All cats',
			cover: Buffer.from('tray'),
			stickers: [
				{
					data: animated,
					mimetype: 'image/webp',
					emojis: ['😺'],
					accessibilityLabel: 'A cat',
					isAnimated: true,
					isLottie: false
				},
				{ data: sticker(2), mimetype: 'image/webp', emojis: [], isAnimated: false, isLottie: false }
			]
		})
	})

	it.each([{ hasDescriptor: false }, { hasDescriptor: true }, { hasDescriptor: true, signature: false }])(
		'unpacks compressed files (%j)',
		async options => {
			const data = Buffer.concat([sticker(1), Buffer.alloc(5000, 3)])
			const { stickers, cover } = await readStickerPack(deflatedZip(data, options), pack([{ fileName: 'a.webp' }]))

			expect(stickers[0]!.data.equals(data)).toBe(true)
			expect(cover).toBeUndefined()
		}
	)

	it('adds images the message does not list, but no sounds, folders or other files', async () => {
		const archive = buildStoredZip([
			...['extra.webp', 'a.webp', 'a.ogg', 'named', 'tray.png'].map((name, i) => ({ name, data: sticker(i) })),
			{ name: 'folder/', data: Buffer.alloc(0) },
			{ name: 'full/', data: sticker(9) },
			{ name: 'contents.json', data: Buffer.from('{"stickers":[]}') }
		])
		const { stickers } = await readStickerPack(
			archive,
			pack([{ fileName: 'a.webp', audio: { fileName: 'named' } }, { fileName: 'missing.webp' }])
		)

		expect(stickers.map(({ data }) => data)).toEqual([sticker(1), sticker(0)])
	})

	it('gives at most 60 stickers, the listed ones first', async () => {
		const names = Array.from({ length: 70 }, (_, i) => `${i}.webp`)
		const archive = buildStoredZip(names.map((name, i) => ({ name, data: sticker(i) })))
		const { stickers } = await readStickerPack(archive, pack([{ fileName: '69.webp' }]))

		expect(stickers).toHaveLength(60)
		expect(stickers[0]!.data).toEqual(sticker(69))
	})

	it('does not keep the archive in memory through a sticker', async () => {
		const archive = Buffer.from(zip)
		const { stickers } = await readStickerPack(archive, listed)
		archive.fill(0)

		expect(stickers[1]!.data.equals(sticker(2))).toBe(true)
	})

	it.each<[string, Buffer]>([
		['is no ZIP', Buffer.from('not a ZIP file, but long enough to be one')],
		['is empty', Buffer.alloc(0)],
		['is cut short', zip.subarray(0, -5)],
		['is encrypted', patch(zip, CENTRAL, (copy, at) => copy.writeUInt16LE(1, at + 8))],
		['has an unknown compression', patch(zip, CENTRAL, (copy, at) => copy.writeUInt16LE(12, at + 10))],
		['points outside of the file', patch(zip, CENTRAL, (copy, at) => copy.writeUInt32LE(0xfffffff0, at + 42))],
		['has another name in the file header', patch(zip, LOCAL, (copy, at) => copy.write('c', at + 30))],
		['has another size in the file header', patch(zip, LOCAL, (copy, at) => copy.writeUInt32LE(3, at + 18))],
		[
			'has two files in one place',
			patch(zip, CENTRAL, (copy, at) => {
				// the second entry of the directory becomes the first one again, with another name
				const next = at + 46 + 6
				copy.writeUInt32LE(0, next + 42)
			})
		],
		['says there is a data descriptor that is missing', patch(zip, LOCAL, (copy, at) => copy.writeUInt16LE(8, at + 6))],
		['has another size in the data descriptor', deflatedZip(sticker(1), { hasDescriptor: true, descriptorSize: 1 })],
		['has another checksum in the data descriptor', deflatedZip(sticker(1), { hasDescriptor: true, crc: 5 })],
		['has other flags in the file header', patch(zip, LOCAL, (copy, at) => copy.writeUInt16LE(0x800, at + 6))],
		['has a file on another disk', patch(zip, CENTRAL, (copy, at) => copy.writeUInt16LE(1, at + 34))],
		['counts its files wrong', patch(zip, END, (copy, at) => copy.writeUInt32LE(0x00020002, at + 8))],
		['is ZIP64', patch(zip, END, (copy, at) => copy.writeUInt32LE(0xffffffff, at + 16))],
		['unpacks to more than it says', deflatedZip(Buffer.alloc(5000), { size: 100 })],
		['unpacks to less than it says', deflatedZip(Buffer.alloc(100), { size: 5000 })],
		[
			'has a file over 1 MB',
			buildStoredZip([{ name: 'a.webp', data: Buffer.alloc(MAX_STICKER_PACK_ENTRY_BYTES + 1) }])
		],
		['says a file is over 1 MB', deflatedZip(Buffer.alloc(100), { size: 0x7fffffff })],
		[
			'has too many files',
			buildStoredZip(Array.from({ length: 129 }, (_, i) => ({ name: `${i}.webp`, data: sticker(i) })))
		],
		['has no stickers', buildStoredZip([{ name: 'tray.png', data: Buffer.from('tray') }])],
		['has only a JSON file', buildStoredZip([{ name: 'contents.json', data: Buffer.from('{}') }])]
	])('rejects an archive that %s', async (_, archive) => {
		await expect(readStickerPack(archive, listed)).rejects.toMatchObject({ output: { statusCode: 400 } })
	})

	it('rejects a message with more stickers or emojis than WhatsApp Web takes', async () => {
		const many = pack(Array.from({ length: 61 }, () => ({ fileName: 'a.webp' })))
		const emojis = pack([{ fileName: 'a.webp', emojis: Array.from({ length: 181 }, () => '😺') }])

		await expect(readStickerPack(zip, many)).rejects.toMatchObject({ output: { statusCode: 400 } })
		await expect(readStickerPack(zip, emojis)).rejects.toMatchObject({ output: { statusCode: 400 } })
	})

	it('gives a pack that can be sent again', async () => {
		const image = (blue: number) =>
			sharp({ create: { width: 64, height: 64, channels: 4, background: { r: 0, g: 0, b: blue, alpha: 1 } } })
		const stickers = [
			{ data: await image(50).webp().toBuffer(), emojis: ['😺'] },
			{ data: await image(200).webp().toBuffer(), accessibilityLabel: 'Blue' }
		]
		const upload: WAMediaUploadFunction = async () => ({ mediaUrl: 'https://mmg.whatsapp.net/x', directPath: '/x' })
		const send = async (stickerPack: StickerPackOptions) =>
			(await generateWAMessageContent({ stickerPack }, { upload })).stickerPackMessage!
		const sent = await send({ name: 'Blue', publisher: 'Me', cover: stickers[0]!.data, stickers })

		const archive = buildStoredZip([
			...sent.stickers!.map(({ fileName }, i) => ({ name: fileName!, data: stickers[i]!.data })),
			{ name: sent.trayIconFileName!, data: await image(50).png().toBuffer() }
		])
		const read = await readStickerPack(archive, sent)
		const again = await send({ ...read, cover: read.cover! })

		expect(again).toMatchObject({ stickerPackId: sent.stickerPackId, name: 'Blue', publisher: 'Me' })
		expect(again.stickers).toEqual(sent.stickers)
	})
})
