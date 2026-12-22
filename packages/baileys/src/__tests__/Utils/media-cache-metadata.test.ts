import { proto } from 'protococktail'
import type { AnyMessageContent } from '../../Types'
import { assertMediaContent, generateWAMessageContent, prepareWAMessageMedia } from '../../Utils/messages'

const upload = async () => ({ mediaUrl: 'https://mmg.whatsapp.net/x', directPath: '/x' })

const URLS = {
	document: 'data:application/pdf;base64,' + Buffer.from('%PDF-1.4').toString('base64'),
	image: 'data:image/jpeg;base64,' + Buffer.from('not a real image').toString('base64'),
	audio: 'data:audio/ogg;base64,' + Buffer.from('not real audio').toString('base64'),
	video: 'data:video/mp4;base64,' + Buffer.from('not a real video').toString('base64')
}

const makeCache = () => {
	const store = new Map<string, unknown>()
	const mediaCache = {
		get: <T>(key: string) => store.get(key) as T | undefined,
		set: (key: string, value: unknown) => void store.set(key, value),
		del: (key: string) => void store.delete(key),
		flushAll: () => store.clear()
	}
	return { store, mediaCache }
}

/** sends the same URL twice with one media cache and returns both messages */
const sendTwice = async (first: AnyMessageContent, second: AnyMessageContent) => {
	const { store, mediaCache } = makeCache()
	const options = { upload, mediaCache, userJid: '15550000001@s.whatsapp.net' }
	const sent = await generateWAMessageContent(first, options as never)
	expect(store.size).toBe(1)
	const next = await generateWAMessageContent(second, options as never)
	return [sent, next].map(message => proto.Message.decode(proto.Message.encode(message).finish()))
}

describe('media cache', () => {
	it('does not put the caption or mentions of an earlier document in the next one', async () => {
		const document = { url: URLS.document }
		const [first, second] = await sendTwice(
			{
				document,
				mimetype: 'application/pdf',
				caption: 'for Alice',
				contextInfo: { mentionedJid: ['15550000002@s.whatsapp.net'], isForwarded: true }
			},
			{ document, mimetype: 'application/pdf' }
		)

		expect((first!.documentMessage ?? first!.documentWithCaptionMessage?.message?.documentMessage)?.caption).toBe(
			'for Alice'
		)
		const next = second!.documentMessage ?? second!.documentWithCaptionMessage?.message?.documentMessage
		expect(next?.directPath).toBe('/x')
		expect(next?.caption).toBeFalsy()
		expect(next?.contextInfo?.mentionedJid ?? []).toEqual([])
		expect(next?.contextInfo?.isForwarded).toBeFalsy()
	})

	it('does not put the caption or view once mark of an earlier image in the next one', async () => {
		const image = { url: URLS.image }
		const [, second] = await sendTwice(
			{ image, jpegThumbnail: 'AAAA', caption: 'for Alice', viewOnce: true },
			{ image, jpegThumbnail: 'AAAA' }
		)

		expect(second!.imageMessage?.caption).toBeFalsy()
		expect(second!.imageMessage?.viewOnce).toBeFalsy()
	})

	it('does not turn audio into a voice note because an earlier message was one', async () => {
		const audio = { url: URLS.audio }
		const mimetype = 'audio/ogg; codecs=opus'
		const [first, second] = await sendTwice(
			{ audio, mimetype, seconds: 1, ptt: true, waveform: new Uint8Array(64) } as AnyMessageContent,
			{ audio, mimetype, seconds: 1 }
		)

		expect(first!.audioMessage?.ptt).toBe(true)
		expect(second!.audioMessage?.directPath).toBe('/x')
		expect(second!.audioMessage?.ptt).toBeFalsy()
	})

	describe('videos', () => {
		const video = { video: { url: URLS.video }, jpegThumbnail: 'AAAA', seconds: 1, width: 1, height: 1 }

		it('does not play a video as a GIF because an earlier message did', async () => {
			const [first, second] = await sendTwice({ ...video, gifPlayback: true }, video)
			expect(first!.videoMessage?.gifPlayback).toBe(true)
			expect(second!.videoMessage?.directPath).toBe('/x')
			expect(second!.videoMessage?.gifPlayback).toBeFalsy()
		})

		it.each([
			[true, true],
			[true, false],
			[false, true]
		])('sends each one in its own shape (video note: %s, then %s)', async (firstPtv, secondPtv) => {
			const messages = await sendTwice({ ...video, ptv: firstPtv }, { ...video, ptv: secondPtv })
			for (const [i, ptv] of [firstPtv, secondPtv].entries()) {
				expect((ptv ? messages[i]!.ptvMessage : messages[i]!.videoMessage)?.directPath).toBe('/x')
				expect(ptv ? messages[i]!.videoMessage : messages[i]!.ptvMessage).toBeFalsy()
			}
		})

		it.each([
			[true, true],
			[true, false],
			[false, true]
		])('prepares each one in its own shape (video note: %s, then %s)', async (firstPtv, secondPtv) => {
			const { mediaCache } = makeCache()
			for (const ptv of [firstPtv, secondPtv]) {
				const message = await prepareWAMessageMedia({ ...video, ptv }, { upload, mediaCache })
				expect((ptv ? message.ptvMessage : message.videoMessage)?.directPath).toBe('/x')
				expect(ptv ? message.videoMessage : message.ptvMessage).toBeFalsy()
			}
		})
	})
})

it('treats a video note as media, so an expired one can be uploaded again', () => {
	const ptvMessage = { directPath: '/x', mediaKey: new Uint8Array(32) }
	expect(assertMediaContent({ ptvMessage })).toBe(ptvMessage)
})
