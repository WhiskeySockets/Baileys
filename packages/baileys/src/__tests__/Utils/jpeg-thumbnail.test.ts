import { jest } from '@jest/globals'
import { randomBytes } from 'crypto'
import { promises as fs } from 'fs'
import { createRequire } from 'module'
import { tmpdir } from 'os'
import { join } from 'path'
import { Readable } from 'stream'
import { fileURLToPath } from 'url'

const sharp: typeof import('sharp').default = createRequire(import.meta.url)('sharp')

// As if `sharp` was not installed. Instead of `jimp`, something that only notes what it is asked to do
jest.unstable_mockModule('sharp', () => {
	throw new Error("Cannot find package 'sharp'")
})
const readWithJimp = jest.fn<(image: Buffer | string) => Promise<unknown>>(async () => ({
	width: 1,
	height: 2,
	resize: () => ({ getBuffer: async () => Buffer.from('from jimp') })
}))
const jimp = { Jimp: Object.assign(() => {}, { read: readWithJimp }), ResizeStrategy: {} }
const getImageProcessingLibrary = jest.fn(async () => ({ jimp }))
jest.unstable_mockModule('../../Utils/media-image', () => ({ getImageProcessingLibrary }))

const { extractImageThumb } = await import('../../Utils/messages-media')

const media = fileURLToPath(new URL('../../../Media/', import.meta.url))
const fromJimp = { buffer: Buffer.from('from jimp'), original: { width: 1, height: 2 } }

/** How far two pictures are apart, on average, from 0 to 255 */
const difference = async (a: Buffer, b: Buffer) => {
	const [left, right] = await Promise.all([a, b].map(image => sharp(image).toColourspace('srgb').raw().toBuffer()))
	expect(left!.length).toBe(right!.length)
	return left!.reduce((sum, value, at) => sum + Math.abs(value - right![at]!), 0) / left!.length
}

/** Four fields of different colours, so that every way to turn it gives another picture */
const fields = (width: number, height: number) => {
	const colours = [
		[220, 30, 30],
		[30, 200, 30],
		[30, 30, 220],
		[240, 240, 240]
	]
	const pixels = Buffer.alloc(width * height * 3)
	for (let at = 0; at < width * height; at++) {
		const x = at % width
		const y = Math.floor(at / width)
		pixels.set(colours[(x < width / 3 ? 0 : 1) + (y < height / 3 ? 0 : 2)]!, at * 3)
	}

	return sharp(pixels, { raw: { width, height, channels: 3 } })
}

const makeBig = () => fields(90, 60).resize(3000, 2000).jpeg({ progressive: true }).toBuffer()

const segment = (marker: number, data: number[]) =>
	Buffer.from([0xff, marker, (data.length + 2) >> 8, (data.length + 2) & 0xff, ...data])

/**
 * A gray picture that goes over all its blocks again in every scan. Each scan says that the next 16384 blocks have no
 * more details, which are all of them, or it is empty. Then the decoder reads zeros, and finds all details in them
 */
const withScans = (scans: number, size = 1024, isEmpty = false) => {
	const blocks = (size / 8) ** 2
	const nothing = isEmpty ? Buffer.alloc(0) : Buffer.from([0x00, 0x01])
	return Buffer.concat([
		Buffer.from([0xff, 0xd8]),
		segment(0xdb, [0, ...Array<number>(64).fill(1)]),
		segment(0xc2, [8, size >> 8, size & 0xff, size >> 8, size & 0xff, 1, 1, 0x11, 0]),
		segment(0xc4, [0x00, 1, ...Array<number>(15).fill(0), 0]),
		segment(0xc4, [0x10, 1, ...Array<number>(15).fill(0), isEmpty ? 0x01 : 0xe0]),
		segment(0xda, [1, 1, 0, 0, 0, 0]),
		Buffer.alloc(blocks / 8),
		...Array.from({ length: scans }, () => [segment(0xda, [1, 1, 0, 1, 63, 0]), nothing]).flat(),
		Buffer.from([0xff, 0xd9])
	])
}

/** A gray picture that is not progressive, with a scan for each of its three colours */
const withSplitColours = (size: number) => {
	const none = Array<number>(15).fill(0)
	return Buffer.concat([
		Buffer.from([0xff, 0xd8]),
		segment(0xdb, [0, ...Array<number>(64).fill(1)]),
		segment(0xc0, [8, size >> 8, size & 0xff, size >> 8, size & 0xff, 3, 1, 0x11, 0, 2, 0x11, 0, 3, 0x11, 0]),
		segment(0xc4, [0x00, 1, ...none, 0]),
		segment(0xc4, [0x10, 1, ...none, 0]),
		// two bits for each block: no difference to the one before, and no details
		...[1, 2, 3].flatMap(id => [segment(0xda, [1, id, 0, 0, 63, 0]), Buffer.alloc((size / 8) ** 2 / 4)]),
		Buffer.from([0xff, 0xd9])
	])
}

/** A small picture behind 30 MB of tables that it does not need */
const withTables = async (tables: number) => {
	const table = [0x10, 1, ...Array<number>(15).fill(0), 0]
	const all = segment(0xc4, Array<number[]>(tables).fill(table).flat())
	const jpeg = await fields(90, 50).jpeg().toBuffer()
	return Buffer.concat([
		jpeg.subarray(0, 2),
		Buffer.alloc(all.length * Math.floor(3e7 / all.length), all),
		jpeg.subarray(2)
	])
}

/** For large pictures that a slow computer cannot read within the second that the module has */
const stopClock = () => jest.spyOn(performance, 'now').mockReturnValue(0)

beforeEach(() => {
	readWithJimp.mockClear()
})

afterEach(() => {
	jest.restoreAllMocks()
})

describe('extractImageThumb without sharp', () => {
	it('does not load jimp when the module can read the picture', async () => {
		const { buffer } = await extractImageThumb(await fields(90, 50).jpeg().toBuffer())
		expect(await sharp(buffer).metadata()).toMatchObject({ format: 'jpeg', width: 32, height: 18 })
		expect(getImageProcessingLibrary).not.toHaveBeenCalled()
	})

	it.each(['cat.jpeg', 'meme.jpeg'])('makes nearly the same thumbnail of %s as sharp', async name => {
		const jpeg = await fs.readFile(join(media, name))
		const { width, height } = await sharp(jpeg).metadata()
		for (const newWidth of [32, 192]) {
			const { buffer, original } = await extractImageThumb(jpeg, newWidth)
			expect(original).toEqual({ width, height })
			expect(await difference(buffer, await sharp(jpeg).resize(newWidth).png().toBuffer())).toBeLessThan(15)
		}

		expect(readWithJimp).not.toHaveBeenCalled()
	})

	it('reads a picture from a path or a stream', async () => {
		const path = join(media, 'cat.jpeg')
		const expected = await extractImageThumb(await fs.readFile(path))
		expect(await extractImageThumb(path)).toEqual(expected)
		expect(await extractImageThumb((await import('fs')).createReadStream(path))).toEqual(expected)
		expect(readWithJimp).not.toHaveBeenCalled()
	})

	it.each([1, 2, 3, 4, 5, 6, 7, 8])('turns a picture with EXIF orientation %i upright', async orientation => {
		const jpeg = await fields(120, 72).withMetadata({ orientation }).jpeg({ quality: 95 }).toBuffer()
		const { buffer, original } = await extractImageThumb(jpeg)
		expect(original).toEqual(orientation >= 5 ? { width: 72, height: 120 } : { width: 120, height: 72 })
		expect(await difference(buffer, await sharp(jpeg).autoOrient().resize(32).png().toBuffer())).toBeLessThan(15)
	})

	it.each([
		['gray', () => fields(90, 50).toColourspace('b-w').jpeg()],
		['CMYK', () => fields(90, 50).toColourspace('cmyk').jpeg()],
		['progressive', () => fields(90, 50).jpeg({ progressive: true })],
		['full colour resolution', () => fields(90, 50).jpeg({ chromaSubsampling: '4:4:4' })],
		['smaller than the thumbnail', () => fields(9, 5).jpeg()]
	])('reads a JPEG that is %s', async (_, draw) => {
		const jpeg = await draw().toBuffer()
		const { buffer } = await extractImageThumb(jpeg)
		expect(await difference(buffer, await sharp(jpeg).resize(32).png().toBuffer())).toBeLessThan(25)
		expect(readWithJimp).not.toHaveBeenCalled()
	})

	it('leaves other formats, links and damaged files to jimp', async () => {
		const jpeg = await fs.readFile(join(media, 'cat.jpeg'))
		const images = [
			await fields(90, 50).png().toBuffer(),
			Buffer.alloc(0),
			Buffer.from([0xff, 0xd8, 0xff]),
			jpeg.subarray(0, 300),
			jpeg.subarray(0, jpeg.length / 2),
			'https://example.com/cat.jpeg',
			join(media, 'missing.jpeg')
		]
		for (const image of images) {
			expect(await extractImageThumb(image)).toEqual(fromJimp)
			expect(readWithJimp).toHaveBeenLastCalledWith(image)
		}
	})

	it('leaves a size to jimp that is not one of a thumbnail', async () => {
		expect(await extractImageThumb(await fields(90, 50).jpeg().toBuffer(), 321)).toEqual(fromJimp)
	})

	it('gives up on a file that claims to be huge, without asking jimp', async () => {
		const jpeg = await fields(90, 50).jpeg().toBuffer()
		const size = jpeg.indexOf(Buffer.from([0xff, 0xc0])) + 5
		for (const [width, height] of [
			[65535, 65535],
			[1, 65535]
		] as const) {
			jpeg.writeUInt16BE(height, size)
			jpeg.writeUInt16BE(width, size + 2)
			await expect(extractImageThumb(jpeg)).rejects.toThrow('too large')
		}

		expect(readWithJimp).not.toHaveBeenCalled()
	})

	it.each([
		[380, 192],
		[600, 300],
		[16, 32]
	])('gives up on a picture %i pixels wide and 65500 high at a width of %i', async (width, newWidth) => {
		const jpeg = await fields(20, 60).resize(width, 65500, { fit: 'fill' }).jpeg().toBuffer()
		await expect(extractImageThumb(jpeg, newWidth)).rejects.toThrow('too large')
		expect(readWithJimp).not.toHaveBeenCalled()
	})

	// the decoder keeps all samples of a progressive picture, two bytes for each, and may use 128 MB for them
	it('counts the colours of a progressive picture at the size they have', async () => {
		stopClock()
		const photo = fields(90, 60).resize(6000, 4000)
		const usual = await photo.clone().jpeg({ progressive: true }).toBuffer()
		expect((await extractImageThumb(usual)).original).toEqual({ width: 6000, height: 4000 })
		const full = await photo.jpeg({ progressive: true, chromaSubsampling: '4:4:4' }).toBuffer()
		await expect(extractImageThumb(full)).rejects.toThrow('too large')
		expect(readWithJimp).not.toHaveBeenCalled()
	})

	it('reads a progressive picture up to the limit for its memory, and none over it', async () => {
		stopClock()
		expect((await extractImageThumb(withScans(1, 8192, true))).original).toEqual({ width: 8192, height: 8192 })
		await expect(extractImageThumb(withScans(1, 8200, true))).rejects.toThrow('too large')
		expect(readWithJimp).not.toHaveBeenCalled()
	})

	it('reads a picture with a scan for each colour, and none that needs too much memory', async () => {
		stopClock()
		expect((await extractImageThumb(withSplitColours(4000))).original).toEqual({ width: 4000, height: 4000 })
		await expect(extractImageThumb(withSplitColours(4600))).rejects.toThrow('too large')
		expect(readWithJimp).not.toHaveBeenCalled()
	})

	it('leaves a progressive picture to jimp that lacks the first scan of a colour', async () => {
		const jpeg = await fields(90, 50).jpeg({ progressive: true }).toBuffer()
		const scan = jpeg.indexOf(Buffer.from([0xff, 0xda]))
		// the first scan has all three colours. Now it says that it has only the brightness
		const length = jpeg.readUInt16BE(scan + 2)
		const only = Buffer.concat([
			jpeg.subarray(0, scan),
			segment(0xda, [1, ...jpeg.subarray(scan + 5, scan + 7), 0, 0, jpeg[scan + 1 + length]!]),
			jpeg.subarray(scan + 2 + length)
		])
		expect(await extractImageThumb(only)).toEqual(fromJimp)
		const next = jpeg.indexOf(Buffer.from([0xff, 0xc4]), scan)
		expect(await extractImageThumb(Buffer.concat([jpeg.subarray(0, scan), jpeg.subarray(next)]))).toEqual(fromJimp)
	})

	it('does not give jimp a file with too much work because a first scan is missing', async () => {
		// the picture says that it has two more colours, but all scans are for the first one
		const oneColour = segment(0xc2, [8, 4000 >> 8, 4000 & 0xff, 4000 >> 8, 4000 & 0xff, 1, 1, 0x11, 0])
		const threeColours = [...oneColour.subarray(4, 9), 3, 1, 0x11, 0, 2, 0x11, 0, 3, 0x11, 0]
		const missing = (scans: number) => {
			const file = withScans(scans, 4000, true)
			const at = file.indexOf(oneColour)
			return Buffer.concat([file.subarray(0, at), segment(0xc2, threeColours), file.subarray(at + oneColour.length)])
		}

		expect(await extractImageThumb(missing(1))).toEqual(fromJimp)
		readWithJimp.mockClear()
		await expect(extractImageThumb(missing(15))).rejects.toThrow('too much work')
		expect(readWithJimp).not.toHaveBeenCalled()
	})

	it('cannot use more than 256 MB of memory', async () => {
		const file = await fs.readFile(new URL('../../../thumbnail/jpeg-thumbnail.wasm', import.meta.url))
		const { instance } = await WebAssembly.instantiate(file, { baileys: { is_late: () => 0 } })
		const memory = instance.exports.memory as WebAssembly.Memory
		const pages = memory.buffer.byteLength / 65536
		expect(() => memory.grow(4097 - pages)).toThrow()
		memory.grow(4096 - pages)
		expect(memory.buffer.byteLength).toBe(256 << 20)
	})

	it('reads a file only when it is its turn', async () => {
		const small = await fields(90, 50).jpeg().toBuffer()
		const path = join(tmpdir(), 'baileys-turn-' + randomBytes(6).toString('hex'))
		await fs.writeFile(path, small)
		const read = jest.spyOn(fs, 'readFile')
		try {
			await extractImageThumb(small)
			read.mockClear()
			const seen: number[] = []
			await Promise.all(
				Array.from({ length: 5 }, () => extractImageThumb(path).then(() => seen.push(read.mock.calls.length)))
			)
			expect(seen).toEqual([1, 2, 3, 4, 5])
		} finally {
			read.mockRestore()
			await fs.unlink(path)
		}
	})

	it('gives up on a file that grows over 32 MB while it waits', async () => {
		const small = await fields(90, 50).jpeg().toBuffer()
		await extractImageThumb(small)
		const path = join(tmpdir(), 'baileys-growing-' + randomBytes(6).toString('hex'))
		await fs.writeFile(path, small)
		const { readFile } = fs
		const read = jest.spyOn(fs, 'readFile').mockImplementationOnce(async file => {
			await fs.truncate(path, (32 << 20) + 1)
			return readFile(file as string)
		})
		try {
			await expect(extractImageThumb(path)).rejects.toThrow('too large')
			expect(read).toHaveBeenCalledTimes(1)
		} finally {
			read.mockRestore()
			await fs.unlink(path)
		}

		expect(readWithJimp).not.toHaveBeenCalled()
	})

	it('gives up on a file over 32 MB, without reading it', async () => {
		const path = join(tmpdir(), 'baileys-large-' + randomBytes(6).toString('hex'))
		const file = await fs.open(path, 'w')
		await file.write(Buffer.from([0xff, 0xd8, 0xff]))
		await file.truncate((32 << 20) + 1)
		await file.close()
		try {
			await expect(extractImageThumb(path)).rejects.toThrow('too large')
			await expect(extractImageThumb(await fs.readFile(path))).rejects.toThrow('too large')
		} finally {
			await fs.unlink(path)
		}

		expect(readWithJimp).not.toHaveBeenCalled()
	})

	it('makes a thumbnail of a long screenshot and of a panorama', async () => {
		for (const [width, height, newHeight] of [
			[1080, 14000, 415],
			[9000, 700, 2]
		] as const) {
			const jpeg = await fields(30, 30).resize(width, height, { fit: 'fill' }).jpeg().toBuffer()
			const { buffer, original } = await extractImageThumb(jpeg)
			expect(original).toEqual({ width, height })
			expect(await sharp(buffer).metadata()).toMatchObject({ width: 32, height: newHeight })
		}
	})

	it('gives up on a file that takes too much work, without asking jimp', async () => {
		expect((await extractImageThumb(withScans(10))).original).toEqual({ width: 1024, height: 1024 })
		const file = withScans(5000)
		await expect(extractImageThumb(file)).rejects.toThrow('too much work')
		// damaged in front of the scans, so the module stops early, but another decoder may go on
		file[file.indexOf(Buffer.from([0xff, 0xda])) + 7] = 0x99
		await expect(extractImageThumb(file)).rejects.toThrow('too much work')
		expect(readWithJimp).not.toHaveBeenCalled()
	})

	it('gives up on a small file with empty scans, which take the most work', async () => {
		await expect(extractImageThumb(withScans(15, 4000, true))).rejects.toThrow('too much work')
		await expect(extractImageThumb(withScans(200, 8000, true))).rejects.toThrow('too much work')
		expect(readWithJimp).not.toHaveBeenCalled()
	})

	it('gives up on a small picture behind 30 MB of tables', async () => {
		await expect(extractImageThumb(await withTables(1))).rejects.toThrow('too much work')
		await expect(extractImageThumb(await withTables(3600))).rejects.toThrow('too much work')
		expect(readWithJimp).not.toHaveBeenCalled()
	})

	// the module gets one second. The rest is for a slow or busy computer, and for shrinking and writing
	it('never blocks for much longer than a second, whatever a website sends for a link preview', async () => {
		const files = {
			'one table in each part': await withTables(1),
			'as many tables as fit in each part': await withTables(3600),
			'as many empty scans as the module takes': withScans(12, 4000, true),
			'more empty scans': withScans(200, 8000, true),
			'many scans': withScans(5000),
			'the most noise': await sharp(randomBytes(4000 * 4000 * 3), { raw: { width: 4000, height: 4000, channels: 3 } })
				.jpeg({ quality: 80, chromaSubsampling: '4:4:4' })
				.toBuffer()
		}
		for (const [name, file] of Object.entries(files)) {
			const start = performance.now()
			const result = await extractImageThumb(Readable.from([file]), 192).catch((error: Error) => error.message)
			expect({ name, isSlow: performance.now() - start > 2500 }).toEqual({ name, isSlow: false })
			if (typeof result === 'string') {
				expect(result).toBe('This JPEG takes too much work for a thumbnail')
			}
		}

		expect(readWithJimp).not.toHaveBeenCalled()
	})

	it('stops in the middle of a picture when the time is over, without asking jimp', async () => {
		const file = await makeBig()
		let now = 0
		const clock = jest.spyOn(performance, 'now').mockImplementation(() => (now += 400))
		await expect(extractImageThumb(file)).rejects.toThrow('too much work')
		clock.mockRestore()
		expect(readWithJimp).not.toHaveBeenCalled()
		expect((await extractImageThumb(file)).original).toEqual({ width: 3000, height: 2000 })
	})

	it('lets other work have its turn between two pictures', async () => {
		const small = await fields(90, 50).jpeg().toBuffer()
		await extractImageThumb(small)
		let turns = 0
		let isDone = false
		const count = () => {
			turns++
			if (!isDone) setImmediate(count)
		}

		setImmediate(count)
		const seen = await Promise.all(Array.from({ length: 10 }, () => extractImageThumb(small).then(() => turns)))
		isDone = true
		expect(new Set(seen).size).toBe(10)
	})

	it('uses one instance for many pictures and lets it go after a big one', async () => {
		const small = await fields(90, 50).jpeg().toBuffer()
		const expected = await extractImageThumb(small)
		const { Instance } = WebAssembly
		const instances = jest
			.spyOn(WebAssembly, 'Instance')
			.mockImplementation((module, imports) => new Instance(module, imports))

		const all = await Promise.all(Array.from({ length: 20 }, () => extractImageThumb(small)))
		expect(all).toEqual(Array(20).fill(expected))
		await extractImageThumb(await makeBig())
		expect(instances).toHaveBeenCalledTimes(0)

		expect(await extractImageThumb(small)).toEqual(expected)
		expect(instances).toHaveBeenCalledTimes(1)
		instances.mockRestore()
	})

	it('gives up on a file that needs too much memory, without asking jimp, and takes a new instance', async () => {
		const small = await fields(90, 50).jpeg().toBuffer()
		await extractImageThumb(await makeBig())
		const memory = new WebAssembly.Memory({ initial: 16 })
		const error = new WebAssembly.RuntimeError('unreachable')
		const make = () => {
			throw error
		}

		const instances = jest.spyOn(WebAssembly, 'Instance')
		instances.mockReturnValueOnce({ exports: { memory, open: () => 0, make } })
		await expect(extractImageThumb(small)).rejects.toMatchObject({
			message: 'This JPEG needs too much memory for a thumbnail',
			data: error
		})
		instances.mockRestore()
		expect(readWithJimp).not.toHaveBeenCalled()
		expect((await extractImageThumb(small)).original).toEqual({ width: 90, height: 50 })
	})
})
