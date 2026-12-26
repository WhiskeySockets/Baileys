import { jest } from '@jest/globals'
import { randomBytes } from 'crypto'
import nodeFs, { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Readable } from 'stream'
import type { AnyMediaMessageContent, WAMediaUploadFunction } from '../../Types'
import { prepareWAMessageMedia } from '../../Utils/messages'
import { getSentUploads, rememberUploads } from '../../Utils/sent-uploads'

const mimetype = 'application/pdf'

/** an uploader like a socket's own one; `answer` can delay or fail it */
const makeUploader = (answer: (count: number) => Promise<void> | void = () => {}) => {
	const paths: string[] = []
	const upload: WAMediaUploadFunction = async path => {
		paths.push(path)
		const count = paths.length
		await answer(count)
		return { mediaUrl: `https://mmg.whatsapp.net/v/${count}`, directPath: `/v/${count}` }
	}

	return { upload: rememberUploads(upload), paths }
}

const jid = '5511999999999@s.whatsapp.net'
const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

const send = (
	content: AnyMediaMessageContent,
	upload: WAMediaUploadFunction,
	options: { jid?: string; mediaUploadTimeoutMs?: number } = {}
) => prepareWAMessageMedia(content, { upload, jid, ...options })

describe('sending the same file again', () => {
	afterEach(() => {
		jest.useRealTimers()
	})

	it('uploads a Buffer once and keeps the fields of each message', async () => {
		const { upload, paths } = makeUploader()
		const document = randomBytes(5000)
		const first = await send({ document, mimetype, fileName: 'a.pdf', caption: 'for Alice' }, upload)
		const second = await send({ document: Buffer.from(document), mimetype: 'text/plain', fileName: 'b.txt' }, upload)

		expect(paths).toHaveLength(1)
		expect(second.documentMessage!.directPath).toBe('/v/1')
		for (const field of [
			'url',
			'mediaKey',
			'fileSha256',
			'fileEncSha256',
			'fileLength',
			'mediaKeyTimestamp'
		] as const) {
			expect(second.documentMessage![field]).toEqual(first.documentMessage![field])
		}

		expect(second.documentMessage).toMatchObject({ mimetype: 'text/plain', fileName: 'b.txt' })
		expect(second.documentMessage!.caption).toBeFalsy()
	})

	it('sends the details it read for the first message, unless the message has its own', async () => {
		const { upload, paths } = makeUploader()
		const image = await fs.readFile(join(process.cwd(), 'Media/cat.jpeg'))
		const [first, second] = [await send({ image }, upload), await send({ image, caption: 'again' }, upload)]
		expect(first.imageMessage!.jpegThumbnail!.length).toBeGreaterThan(0)
		for (const field of ['jpegThumbnail', 'width', 'height', 'mimetype'] as const) {
			expect(first.imageMessage![field]).toBeTruthy()
			expect(second.imageMessage![field]).toEqual(first.imageMessage![field])
		}

		const third = await send({ image, width: 7, height: 9 }, upload)
		expect(third.imageMessage).toMatchObject({ width: 7, height: 9 })
		expect(paths).toHaveLength(1)

		const audio = { url: join(process.cwd(), 'Media/sonata.mp3') }
		const heard = [await send({ audio }, upload), await send({ audio }, upload)].map(message => message.audioMessage!)
		expect(heard[0]!.seconds).toBeGreaterThan(0)
		expect(heard[1]).toEqual(heard[0])
		expect(paths).toHaveLength(2)
	})

	it('uploads files, streams and large Buffers once, and removes their temporary files', async () => {
		const { upload, paths } = makeUploader()
		const content = randomBytes(3 * 1024 * 1024)
		const path = join(tmpdir(), `sent-uploads-${process.pid}.bin`)
		await fs.writeFile(path, content)
		const written: string[] = []
		const { open } = nodeFs
		const spy = jest.spyOn(nodeFs, 'open').mockImplementation((...args: Parameters<typeof open>) => {
			if ((args[1] as unknown) === 'w') written.push(String(args[0]))
			return open(...args)
		})
		try {
			for (const document of [{ url: path }, { stream: Readable.from([content]) }, content]) {
				const { documentMessage } = await send({ document, mimetype }, upload)
				expect(documentMessage!.directPath).toBe('/v/1')
			}
		} finally {
			spy.mockRestore()
			await fs.unlink(path)
		}

		expect(paths).toHaveLength(1)
		// they are only known after they are encrypted
		expect(written).toHaveLength(3)
		expect(written.filter(file => nodeFs.existsSync(file))).toEqual([])
	})

	it('shares one upload between messages sent at once', async () => {
		const { upload, paths } = makeUploader(() => wait(20))
		const document = randomBytes(5000)
		const sent = await Promise.all(Array.from({ length: 20 }, () => send({ document, mimetype }, upload)))
		expect(paths).toHaveLength(1)
		expect(new Set(sent.map(message => message.documentMessage!.directPath))).toEqual(new Set(['/v/1']))
	})

	it('lets waiting messages upload themselves when the shared upload fails', async () => {
		const { upload, paths } = makeUploader(async count => {
			await wait(10)
			if (count === 1) throw new Error('all hosts failed')
		})
		const document = randomBytes(5000)
		const results = await Promise.allSettled([1, 2, 3].map(() => send({ document, mimetype }, upload)))
		expect(results.map(result => result.status)).toEqual(['rejected', 'fulfilled', 'fulfilled'])

		const uploads = paths.length
		await send({ document, mimetype }, upload)
		expect(paths).toHaveLength(uploads)
	})

	it.each([
		['a Buffer', (content: Buffer) => content],
		['a stream', (content: Buffer) => ({ stream: Readable.from([content]) })]
	])('waits for the upload of another message only as long as its own may take, for %s', async (_, asMedia) => {
		let finish!: () => void
		const stalled = new Promise<void>(resolve => (finish = resolve))
		const { upload, paths } = makeUploader(count => (count === 1 ? stalled : undefined))
		const content = randomBytes(5000)
		const options = { mediaUploadTimeoutMs: 50 }
		const first = send({ document: content, mimetype }, upload, { mediaUploadTimeoutMs: 0 })
		while (!paths.length) await wait(1)
		const second = await send({ document: asMedia(content), mimetype }, upload, options)
		expect(second.documentMessage!.directPath).toBe('/v/2')

		const patient = send({ document: asMedia(content), mimetype }, upload, { mediaUploadTimeoutMs: 0 })
		await wait(80)
		finish()
		for (const { documentMessage } of await Promise.all([first, patient])) {
			expect(documentMessage!.directPath).toBe('/v/1')
		}

		expect(paths).toHaveLength(2)
	})

	it('gives the error of its own upload when that takes too long as well', async () => {
		const timedOut = new Error('Media upload failed on all hosts')
		let finish!: () => void
		const stalled = new Promise<void>(resolve => (finish = resolve))
		const { upload, paths } = makeUploader(async count => {
			if (count > 1) throw timedOut
			await stalled
		})
		const document = randomBytes(5000)
		const first = send({ document, mimetype }, upload)
		while (!paths.length) await wait(1)
		await expect(send({ document, mimetype }, upload, { mediaUploadTimeoutMs: 20 })).rejects.toBe(timedOut)
		finish()
		expect((await first).documentMessage!.directPath).toBe('/v/1')
		// the failed one doesn't drop the upload of the first
		expect((await send({ document, mimetype }, upload)).documentMessage!.directPath).toBe('/v/1')
	})

	it('sends the bytes the Buffer had, also when the app changes it at once', async () => {
		const { upload } = makeUploader()
		const document = randomBytes(5000)
		const original = Buffer.from(document)
		const sending = send({ document, mimetype }, upload)
		document.fill(0)
		const { documentMessage } = await sending
		const again = await send({ document: original, mimetype }, upload)
		expect(again.documentMessage!.fileSha256).toEqual(documentMessage!.fileSha256)
		expect(again.documentMessage!.directPath).toBe('/v/1')
	})

	it('uploads again after two days', async () => {
		jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'queueMicrotask'] })
		const { upload, paths } = makeUploader()
		const document = randomBytes(5000)
		await send({ document, mimetype }, upload)
		jest.setSystemTime(Date.now() + 47 * 60 * 60 * 1000)
		await send({ document, mimetype }, upload)
		expect(paths).toHaveLength(1)
		jest.setSystemTime(Date.now() + 2 * 60 * 60 * 1000)
		await send({ document, mimetype }, upload)
		await send({ document, mimetype }, upload)
		expect(paths).toHaveLength(2)
	})

	it('uploads again when the server lost the file', async () => {
		const { upload, paths } = makeUploader()
		const document = randomBytes(5000)
		await send({ document, mimetype }, upload)
		getSentUploads(upload)!.forget('/v/1')
		const { documentMessage } = await send({ document, mimetype }, upload)
		expect(documentMessage!.directPath).toBe('/v/2')
		expect(paths).toHaveLength(2)
	})

	it('forgets the files that were not sent for the longest time', async () => {
		const { upload, paths } = makeUploader()
		const files = Array.from({ length: 33 }, () => randomBytes(100))
		for (const document of files.slice(0, 32)) await send({ document, mimetype }, upload)
		await send({ document: files[0]!, mimetype }, upload)
		await send({ document: files[32]!, mimetype }, upload)
		expect(paths).toHaveLength(33)
		await send({ document: files[0]!, mimetype }, upload)
		expect(paths).toHaveLength(33)
		await send({ document: files[1]!, mimetype }, upload)
		expect(paths).toHaveLength(34)
	})

	it.each([
		['view-once media', { viewOnce: true }, jid],
		['a chat it is not told', {}, undefined],
		['a bot', {}, '867051314767696@bot'],
		['a hosted business', {}, '5511999999999@hosted'],
		['a hosted business by LID', {}, '100000000000001@hosted.lid'],
		['a channel', {}, '120363144038483540@newsletter']
	])('uploads every time for %s', async (_, fields, chat) => {
		const { upload, paths } = makeUploader()
		const image = { image: Buffer.alloc(500, 1), jpegThumbnail: 'AAAA' }
		await send(image, upload)
		await send({ ...image, ...fields }, upload, { jid: chat })
		await send({ ...image, ...fields }, upload, { jid: chat })
		expect(paths).toHaveLength(3)
		await send(image, upload)
		expect(paths).toHaveLength(3)
	})

	it('uploads the same bytes once for each kind of media', async () => {
		const { upload, paths } = makeUploader()
		for (let i = 0; i < 2; i++) {
			await send({ image: Buffer.alloc(500, 1), jpegThumbnail: 'AAAA' }, upload)
			await send({ sticker: Buffer.alloc(500, 1) }, upload)
		}

		expect(paths).toHaveLength(2)
	})

	it('gives each message bytes of its own', async () => {
		const { upload } = makeUploader()
		const document = randomBytes(5000)
		const seen: string[][] = []
		for (let i = 0; i < 3; i++) {
			const { mediaKey, fileSha256, fileEncSha256 } = (await send({ document, mimetype }, upload)).documentMessage!
			const fields = [mediaKey!, fileSha256!, fileEncSha256!]
			seen.push(fields.map(bytes => Buffer.from(bytes).toString('hex')))
			fields.forEach(bytes => bytes.fill(0))
		}

		expect(seen[1]).toEqual(seen[0])
		expect(seen[2]).toEqual(seen[0])
	})

	it("uploads every time with an app's own upload function", async () => {
		const { upload } = makeUploader()
		const own = jest.fn<WAMediaUploadFunction>((...args) => upload(...args))
		const document = randomBytes(5000)
		await send({ document, mimetype }, own)
		await send({ document, mimetype }, own)
		expect(own).toHaveBeenCalledTimes(2)
	})
})
