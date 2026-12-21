import { jest } from '@jest/globals'
import { readFileSync } from 'fs'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import type { WAMediaUploadFunction } from '../../Types'
import type { ILogger } from '../../Utils/logger'
import { prepareWAMessageMedia } from '../../Utils/messages'
import { ftyp, mp4Box, mvhd, tkhd, trak } from '../TestUtils/mp4'

const here = dirname(fileURLToPath(import.meta.url))
const fixture = (name: string) => readFileSync(join(here, '../fixtures/media', name))
const repoMedia = (name: string) => readFileSync(join(here, '../../../Media', name))

const CHANNEL = '120363000000000000@newsletter'

const upload: WAMediaUploadFunction = async () => ({
	mediaUrl: 'https://mmg.whatsapp.net/v/t62.7114-24/test.enc',
	directPath: '/v/t62.7114-24/test.enc'
})

const makeLogger = () => {
	const warn = jest.fn()
	const logger = { debug: jest.fn(), trace: jest.fn(), info: jest.fn(), warn, error: jest.fn() } as unknown as ILogger
	/** the problems of the "may not play" warning, if it was logged */
	const problems = () =>
		(warn.mock.calls as [{ problems: string[] }, string][]).find(([, message]) => /may not play/.test(message))?.[0]
			.problems
	return { logger, problems }
}

describe('prepareWAMessageMedia reads the type of audio from the file', () => {
	it.each([
		['an MP3', () => repoMedia('sonata.mp3'), 'audio/mpeg'],
		['an M4A', () => fixture('tone.m4a'), 'audio/mp4'],
		['an Ogg Opus file', () => fixture('voice.ogg'), 'audio/ogg; codecs=opus']
	])('labels %s sent without a mimetype as %s', async (_, audio, mimetype) => {
		const { logger, problems } = makeLogger()
		const { audioMessage } = await prepareWAMessageMedia({ audio: audio() }, { upload, logger })

		expect(audioMessage?.mimetype).toBe(mimetype)
		expect(problems()).toBeUndefined()
	})

	it('labels an MP3 sent to a channel', async () => {
		const { audioMessage } = await prepareWAMessageMedia({ audio: repoMedia('sonata.mp3') }, { upload, jid: CHANNEL })

		expect(audioMessage?.mimetype).toBe('audio/mpeg')
	})

	it('keeps the mimetype the caller set, and warns when the file is something else', async () => {
		const { logger, problems } = makeLogger()
		const { audioMessage } = await prepareWAMessageMedia(
			{ audio: repoMedia('sonata.mp3'), mimetype: 'audio/ogg; codecs=opus' },
			{ upload, logger }
		)

		expect(audioMessage?.mimetype).toBe('audio/ogg; codecs=opus')
		expect(problems()).toEqual(['the file is audio/mpeg, but is sent as audio/ogg; codecs=opus'])
	})

	it('reads the duration with the type', async () => {
		const { audioMessage } = await prepareWAMessageMedia({ audio: fixture('voice.ogg') }, { upload })

		expect(audioMessage?.seconds).toBe(1)
	})
})

describe('prepareWAMessageMedia warns about voice notes that may not play', () => {
	it('accepts an Ogg Opus voice note', async () => {
		const { logger, problems } = makeLogger()
		await prepareWAMessageMedia({ audio: fixture('voice.ogg'), ptt: true }, { upload, logger })

		expect(problems()).toBeUndefined()
	})

	it('warns about an MP3 voice note, and keeps its Ogg Opus label', async () => {
		const { logger, problems } = makeLogger()
		const { audioMessage } = await prepareWAMessageMedia(
			{ audio: repoMedia('sonata.mp3'), ptt: true },
			{ upload, logger }
		)

		expect(audioMessage?.mimetype).toBe('audio/ogg; codecs=opus')
		expect(problems()).toEqual(['a voice note must be Ogg Opus, this is MPEG 1 Layer 3'])
	})

	it('warns about a voice note with chapters', async () => {
		const { logger, problems } = makeLogger()
		await prepareWAMessageMedia({ audio: fixture('voice-chapters.ogg'), ptt: true }, { upload, logger })

		expect(problems()).toEqual([
			'the voice note has chapters, which WhatsApp on iPhone refuses to download; remove them'
		])
	})
})

describe('prepareWAMessageMedia reads video with music-metadata', () => {
	it('reads the duration of a fragmented MP4, which has none in its movie header', async () => {
		const { videoMessage } = await prepareWAMessageMedia({ video: fixture('fragmented.mp4') }, { upload })

		// 1.4 s, rounded up like WA Web
		expect(videoMessage?.seconds).toBe(2)
	})

	it('accepts an H.264 MP4', async () => {
		const { logger, problems } = makeLogger()
		const { videoMessage } = await prepareWAMessageMedia({ video: repoMedia('ma_gif.mp4') }, { upload, logger })

		expect(videoMessage?.seconds).toBe(2)
		expect(problems()).toBeUndefined()
	})

	it('turns the size of a portrait phone video, stored as landscape with a rotation', async () => {
		const { videoMessage } = await prepareWAMessageMedia({ video: fixture('portrait.mp4') }, { upload })

		expect(videoMessage?.width).toBe(48)
		expect(videoMessage?.height).toBe(64)
	})

	it('turns the size of a mirrored quarter turn, which music-metadata does not report as a rotation', async () => {
		const mirroredQuarterTurn = [0, 0x10000, 0, 0x10000, 0, 0, 0, 0, 0x40000000]
		const video = Buffer.concat([
			ftyp(),
			mp4Box('mdat', Buffer.alloc(64)),
			mp4Box(
				'moov',
				mvhd({ timescale: 1000, duration: 2000 }),
				trak(tkhd({ width: 64, height: 48, matrix: mirroredQuarterTurn }), 'vide')
			)
		])
		const { videoMessage } = await prepareWAMessageMedia({ video }, { upload })

		expect(videoMessage?.width).toBe(48)
		expect(videoMessage?.height).toBe(64)
	})

	it('keeps the size the caller set', async () => {
		const { videoMessage } = await prepareWAMessageMedia(
			{ video: fixture('portrait.mp4'), width: 480, height: 848 },
			{ upload }
		)

		expect(videoMessage?.width).toBe(480)
		expect(videoMessage?.height).toBe(848)
	})

	it('warns about a WebM video', async () => {
		const { logger, problems } = makeLogger()
		const { videoMessage } = await prepareWAMessageMedia({ video: fixture('clip.webm') }, { upload, logger })

		expect(videoMessage?.mimetype).toBe('video/mp4')
		expect(videoMessage?.width).toBe(64)
		expect(videoMessage?.height).toBe(48)
		expect(problems()).toEqual([
			'EBML/webm is not an MP4 video; convert it to MP4 with H.264',
			'the video codec VP8 may not play; convert it to H.264'
		])
	})
})
