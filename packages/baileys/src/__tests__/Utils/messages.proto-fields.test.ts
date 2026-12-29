import { jest } from '@jest/globals'
import { writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { proto } from '../../../WAProto/index.js'
import { prepareWAMessageMedia } from '../../Utils/messages'

const webp = Buffer.from('RIFF\x1a\0\0\0WEBPVP8L\x0d\0\0\0\x2f\0\0\0\x10\x07\x10\x11\x11\x88\x88\xfe\x07\0', 'latin1')

describe('media proto fields and defaults', () => {
	const upload = jest.fn(async () => ({ mediaUrl: 'https://mmg.whatsapp.net/x', directPath: '/v/x' }))
	const options = (extra: object = {}) => ({ upload, jid: '123@g.us', ...extra }) as any
	const roundtrip = (msg: proto.IMessage) => proto.Message.decode(proto.Message.encode(msg).finish())

	beforeEach(() => upload.mockClear())

	it('sets stickerSentTs for chat stickers', async () => {
		const before = Date.now()
		const msg = await prepareWAMessageMedia({ sticker: webp }, options())
		const ts = Number(msg.stickerMessage?.stickerSentTs)
		expect(ts).toBeGreaterThanOrEqual(before)
		expect(ts).toBeLessThanOrEqual(Date.now())
		expect(Number(roundtrip(msg).stickerMessage?.stickerSentTs)).toBe(ts)
	})

	it('sets stickerSentTs for newsletter stickers', async () => {
		const msg = await prepareWAMessageMedia({ sticker: webp }, options({ jid: '1@newsletter' }))
		expect(Number(msg.stickerMessage?.stickerSentTs)).toBeGreaterThan(0)
	})

	it('carries sticker fields through encode and decode', async () => {
		const msg = await prepareWAMessageMedia(
			{ sticker: webp, emojis: '😀 🔥', isAiSticker: true, isLottie: true, premium: 1 },
			options()
		)
		expect(roundtrip(msg).stickerMessage).toMatchObject({
			emojis: '😀 🔥',
			isAiSticker: true,
			isLottie: true,
			premium: 1
		})
	})

	it('carries contactVcard on documents', async () => {
		const msg = await prepareWAMessageMedia(
			{ document: Buffer.from('x'), mimetype: 'text/plain', fileName: 'card.vcf', contactVcard: true },
			options()
		)
		expect(roundtrip(msg).documentMessage).toMatchObject({ fileName: 'card.vcf', contactVcard: true })
	})

	it('defaults gifAttribution for GIFs and leaves ordinary video alone', async () => {
		const gif = await prepareWAMessageMedia(
			{ video: Buffer.from('x'), gifPlayback: true, jpegThumbnail: 'dGh1bWI=' },
			options()
		)
		expect(gif.videoMessage?.gifAttribution).toBe(proto.Message.VideoMessage.Attribution.NONE)

		const attributed = await prepareWAMessageMedia(
			{
				video: Buffer.from('x'),
				gifPlayback: true,
				gifAttribution: proto.Message.VideoMessage.Attribution.KLIPY,
				accessibilityLabel: 'a cat',
				jpegThumbnail: 'dGh1bWI='
			},
			options()
		)
		expect(roundtrip(attributed).videoMessage).toMatchObject({
			gifAttribution: proto.Message.VideoMessage.Attribution.KLIPY,
			accessibilityLabel: 'a cat'
		})

		const plain = await prepareWAMessageMedia({ video: Buffer.from('x'), jpegThumbnail: 'dGh1bWI=' }, options())
		expect(plain.videoMessage?.gifAttribution ?? null).toBeNull()
	})

	it('carries qrUrl and annotations on image and video', async () => {
		const annotations = [{ shouldSkipConfirmation: true }]
		const image = await prepareWAMessageMedia(
			{ image: Buffer.from('x'), qrUrl: 'https://example.com', annotations, jpegThumbnail: 'dGh1bWI=' },
			options()
		)
		expect(roundtrip(image).imageMessage?.qrUrl).toBe('https://example.com')
		expect(roundtrip(image).imageMessage?.annotations).toHaveLength(1)

		const video = await prepareWAMessageMedia(
			{ video: Buffer.from('x'), annotations, jpegThumbnail: 'dGh1bWI=' },
			options()
		)
		expect(roundtrip(video).videoMessage?.annotations).toHaveLength(1)
	})

	it('refreshes stickerSentTs on a media cache hit', async () => {
		const store = new Map<string, Buffer>()
		const mediaCache = {
			get: (key: string) => store.get(key),
			set: (key: string, value: Buffer) => void store.set(key, value),
			del: (key: string) => void store.delete(key),
			flushAll: () => store.clear()
		}
		const file = join(tmpdir(), `pr1-sticker-${Date.now()}.webp`)
		writeFileSync(file, webp)
		const content = { sticker: { url: file } } as any
		const first = await prepareWAMessageMedia(content, options({ mediaCache }))
		for (const [key, value] of store) {
			const obj = proto.Message.decode(value)
			obj.stickerMessage!.stickerSentTs = 1
			store.set(key, Buffer.from(proto.Message.encode(obj).finish()))
		}

		const second = await prepareWAMessageMedia(content, options({ mediaCache }))
		expect(Number(first.stickerMessage?.stickerSentTs)).toBeGreaterThan(1)
		expect(Number(second.stickerMessage?.stickerSentTs)).toBeGreaterThan(1)
		expect(upload).toHaveBeenCalledTimes(1)
	})

	it('does not leak qrUrl into a later send of the same cached file', async () => {
		const store = new Map<string, Buffer>()
		const mediaCache = {
			get: (key: string) => store.get(key),
			set: (key: string, value: Buffer) => void store.set(key, value),
			del: (key: string) => void store.delete(key),
			flushAll: () => store.clear()
		}
		const file = join(tmpdir(), `pr1-image-${Date.now()}.jpg`)
		writeFileSync(file, Buffer.from('x'))
		const first = await prepareWAMessageMedia(
			{ image: { url: file }, qrUrl: 'https://example.com', jpegThumbnail: 'dGh1bWI=' },
			options({ mediaCache })
		)
		expect(first.imageMessage?.qrUrl).toBe('https://example.com')

		const second = await prepareWAMessageMedia(
			{ image: { url: file }, jpegThumbnail: 'dGh1bWI=' },
			options({ mediaCache })
		)
		expect(second.imageMessage?.qrUrl).toBeFalsy()
		expect(upload).toHaveBeenCalledTimes(1)
	})

	it('keeps per-message fields out of the cached entry itself', async () => {
		const store = new Map<string, Buffer>()
		const mediaCache = {
			get: (key: string) => store.get(key),
			set: (key: string, value: Buffer) => void store.set(key, value),
			del: (key: string) => void store.delete(key),
			flushAll: () => store.clear()
		}
		const imageFile = join(tmpdir(), `pr1-cached-image-${Date.now()}.jpg`)
		writeFileSync(imageFile, Buffer.from('x'))
		const sent = await prepareWAMessageMedia(
			{ image: { url: imageFile }, qrUrl: 'https://example.com', caption: 'hi', jpegThumbnail: 'dGh1bWI=' },
			options({ mediaCache })
		)
		expect(sent.imageMessage?.qrUrl).toBe('https://example.com')
		const [imageEntry] = [...store.values()]
		const cachedImage = proto.Message.decode(imageEntry!).imageMessage
		expect(cachedImage?.qrUrl).toBeFalsy()
		expect(cachedImage?.caption).toBeFalsy()

		store.clear()
		const stickerFile = join(tmpdir(), `pr1-cached-sticker-${Date.now()}.webp`)
		writeFileSync(stickerFile, webp)
		const sticker = await prepareWAMessageMedia({ sticker: { url: stickerFile } }, options({ mediaCache }))
		expect(Number(sticker.stickerMessage?.stickerSentTs)).toBeGreaterThan(0)
		const [stickerEntry] = [...store.values()]
		expect(proto.Message.decode(stickerEntry!).stickerMessage?.stickerSentTs).toBeFalsy()
	})
})
