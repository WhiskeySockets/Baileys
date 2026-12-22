import type { AnyMediaMessageContent, CacheStore, WAMediaUploadFunction } from '../../Types'
import { prepareWAMessageMedia } from '../../Utils/messages'
import {
	adtsFrame,
	amrNbFile,
	flacFile,
	id3v2,
	mp3Frame,
	oggFile,
	oggPage,
	opusHead,
	riffChunk,
	vorbisIdentification,
	wavFile,
	wavFmt
} from '../TestUtils/audio'
import { ftyp, mp4Box, mvhd, soundTrak } from '../TestUtils/mp4'

const OPUS = 'audio/ogg; codecs=opus'
const CHAT = '5550001111@s.whatsapp.net'
const CHANNEL = '120363000000000000@newsletter'

const upload: WAMediaUploadFunction = async () => ({
	mediaUrl: 'https://mmg.whatsapp.net/v/t62.7118-24/x',
	directPath: '/v/t62.7118-24/x'
})

const mp3 = Buffer.concat([mp3Frame(), mp3Frame(), mp3Frame()])
const skeleton = oggPage({ payload: Buffer.from('fishead\0'), granule: 0, serial: 9, headerType: 0x02 })

const mimetypeOf = async (content: AnyMediaMessageContent, jid = CHAT, mediaCache?: CacheStore) =>
	(await prepareWAMessageMedia(content, { upload, jid, mediaCache })).audioMessage?.mimetype

const newCache = () => {
	const rows = new Map<string, unknown>()
	const cache: CacheStore = {
		get: <T>(key: string) => rows.get(key) as T | undefined,
		set: (key, value) => void rows.set(key, value),
		del: key => void rows.delete(key),
		flushAll: () => rows.clear()
	}
	return { rows, cache }
}

describe('mimetype of audio sent without one', () => {
	it.each([
		['MP3', mp3, 'audio/mpeg'],
		['MP3 with an ID3 tag', Buffer.concat([id3v2(50), mp3]), 'audio/mpeg'],
		[
			'M4A',
			Buffer.concat([ftyp(), mp4Box('moov', mvhd({ timescale: 1000, duration: 1000 }), soundTrak({}))]),
			'audio/mp4'
		],
		['AAC', Buffer.concat([adtsFrame(), adtsFrame()]), 'audio/aac'],
		['AMR', amrNbFile(5), 'audio/amr'],
		['WAV', wavFile(wavFmt({}), riffChunk('data', Buffer.alloc(1600))), 'audio/wav'],
		['Ogg Opus', oggFile(opusHead(0), 48000), OPUS],
		['Ogg Opus after a Skeleton stream', Buffer.concat([skeleton, oggFile(opusHead(0), 48000)]), OPUS],
		// WhatsApp has no audio type for these, so they keep the default
		['Ogg Vorbis', oggFile(vorbisIdentification(44100), 44100), OPUS],
		['FLAC', flacFile(8000, 8000), OPUS],
		['a file with an ID3 tag & no MP3 frame', Buffer.concat([id3v2(50), Buffer.alloc(500, 0x11)]), OPUS],
		['an unknown file', Buffer.from('not audio at all'), OPUS]
	])('reads it from the file for %s', async (_, audio, expected) => {
		await expect(mimetypeOf({ audio })).resolves.toBe(expected)
		await expect(mimetypeOf({ audio, seconds: 3 }, CHANNEL)).resolves.toBe(expected)
	})

	it('keeps the one the caller set', async () => {
		await expect(mimetypeOf({ audio: mp3, mimetype: 'audio/mp4' })).resolves.toBe('audio/mp4')
	})

	it('keeps a voice note as Ogg Opus', async () => {
		await expect(mimetypeOf({ audio: mp3, ptt: true })).resolves.toBe(OPUS)
	})

	it('keeps the type when the message comes from the media cache', async () => {
		const { rows, cache } = newCache()
		const audio = { url: `data:audio/mpeg;base64,${mp3.toString('base64')}` }
		await expect(mimetypeOf({ audio }, CHAT, cache)).resolves.toBe('audio/mpeg')
		expect(rows.size).toBe(1)
		await expect(mimetypeOf({ audio }, CHAT, cache)).resolves.toBe('audio/mpeg')
		expect(rows.size).toBe(1)
	})

	it('caches detected & caller-set types under keys no file name can mix up', async () => {
		const { rows, cache } = newCache()
		const url = `data:audio/mpeg;base64,${mp3.toString('base64')}`
		await mimetypeOf({ audio: { url } }, CHAT, cache)
		await mimetypeOf({ audio: { url }, mimetype: 'audio/mp4' }, CHAT, cache)
		// neither prefix starts the other, so what follows them can't make two keys equal
		expect([...rows.keys()]).toEqual([`audio-detected:${url}`, `audio:${url}`])
	})

	it('does not reuse a type set by an earlier caller', async () => {
		const { cache } = newCache()
		const audio = { url: `data:audio/mpeg;base64,${mp3.toString('base64')}` }
		await expect(mimetypeOf({ audio, mimetype: 'audio/mp4' }, CHAT, cache)).resolves.toBe('audio/mp4')
		await expect(mimetypeOf({ audio }, CHAT, cache)).resolves.toBe('audio/mpeg')
	})
})
