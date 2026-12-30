import { Boom } from '@hapi/boom'
import type { WAMediaUpload, WAMessageContent } from '../Types'
import { isJidBot, isJidMetaAI, isJidNewsletter, isJidStatusBroadcast } from '../WABinary'
import { getAudioDuration, getStream } from './messages-media'
import { encodeOpus } from './voice-note'

/** WAWebSoundStickerUtils.MAX_STICKER_AUDIO_BYTES */
const MAX_STICKER_SOUND_BYTES = 1_000_000

/** default of WA Web's `sound_sticker_max_sound_duration_ms` */
const MAX_STICKER_SOUND_SECONDS = 30

/** WA Web never attaches a sound in channels, statuses or bot chats (WAWebSoundStickerUtils.canCarryStickerAudio) */
export const canCarryStickerSound = (jid: string | undefined) =>
	!jid || !(isJidNewsletter(jid) || isJidStatusBroadcast(jid) || isJidBot(jid) || isJidMetaAI(jid))

/** WA Web plays Opus in Ogg and MP4/M4A only; it drops every other format */
const detectSoundMimetype = (sound: Buffer) => {
	if (sound.toString('latin1', 0, 4) === 'OggS' && sound.subarray(0, 512).includes('OpusHead')) {
		return 'audio/ogg; codecs=opus'
	}

	if (sound.toString('latin1', 4, 8) === 'ftyp') {
		return 'audio/mp4'
	}
}

/** most of a sound that is read to convert it, as a WAV of the longest sticker sound is well under this */
const MAX_STICKER_SOUND_SOURCE_BYTES = 16 * 1024 * 1024

/**
 * Reads a sticker's sound and checks the limits past which WhatsApp Web would drop it.
 * A sound that is not Ogg Opus or MP4/M4A, such as an MP3 file or Buffer, is converted to
 * Ogg Opus with ffmpeg, which has to be installed.
 */
export const readStickerSound = async (
	sound: WAMediaUpload,
	opts?: RequestInit,
	limits = { maxBytes: MAX_STICKER_SOUND_BYTES, maxSeconds: MAX_STICKER_SOUND_SECONDS, maxSizeLabel: '1 MB' }
) => {
	const { stream } = await getStream(sound, opts)
	const chunks: Buffer[] = []
	let length = 0
	for await (const chunk of stream) {
		length += chunk.length
		if (length > MAX_STICKER_SOUND_SOURCE_BYTES) {
			// leaving the loop early destroys the stream
			throw new Boom('Sticker sound must not be larger than 16 MB', { statusCode: 400 })
		}

		chunks.push(Buffer.from(chunk))
	}

	let audio = Buffer.concat(chunks)
	let mimetype = detectSoundMimetype(audio)
	if (!mimetype) {
		const sourceDuration = await getAudioDuration(audio)
		// an MP3 frame count includes encoder delay and padding, so a gapless sound of exactly
		// the limit can read a few tens of milliseconds over it; let near-limit sounds convert
		// and let the strict check on the converted sound below decide
		if (sourceDuration && sourceDuration > limits.maxSeconds + 0.25) {
			throw new Boom(`Sticker sound must be readable and at most ${limits.maxSeconds} seconds long`, {
				statusCode: 400,
				data: { duration: sourceDuration }
			})
		}

		// a sticker sound is music or an effect, not speech, so it keeps stereo at 48 kHz
		audio = Buffer.from(
			await encodeOpus(
				audio,
				{
					label: 'sticker sound',
					channels: 2,
					sampleRate: 48000,
					bitrate: '64k',
					application: 'audio',
					// room past the limit, so an over-long sound is reported by the size check below
					maxOutputBytes: limits.maxBytes * 2,
					// the longest sticker sound converts in well under a second
					timeoutMs: 60_000
				},
				opts
			)
		)
		mimetype = 'audio/ogg; codecs=opus'
	}

	if (audio.length > limits.maxBytes) {
		throw new Boom(`Sticker sound must not be larger than ${limits.maxSizeLabel}`, { statusCode: 400 })
	}

	const duration = await getAudioDuration(audio)
	if (!duration || duration > limits.maxSeconds) {
		throw new Boom(`Sticker sound must be readable and at most ${limits.maxSeconds} seconds long`, {
			statusCode: 400,
			data: { duration }
		})
	}

	return { audio, mimetype, seconds: Math.ceil(duration) }
}

/** Wraps a sticker that has a sound in `audioStickerMessage`, as WAWebE2EProtoGenerator does */
export const wrapSoundSticker = (content: WAMessageContent): WAMessageContent => {
	const { stickerMessage, ...rest } = content
	return stickerMessage?.audioMessage ? { ...rest, audioStickerMessage: { message: { stickerMessage } } } : content
}

/** WhatsApp/stickers: a pack sticker's sound is at most 256 KB */
export const MAX_STICKER_PACK_SOUND_BYTES = 256 * 1024

/** WhatsApp/stickers: a pack sticker's sound is at most 10 seconds */
export const MAX_STICKER_PACK_SOUND_SECONDS = 10

/** Reads a pack sticker's sound, with the tighter limits WhatsApp takes in a pack */
export const readStickerPackSound = async (sound: WAMediaUpload, opts?: RequestInit) =>
	readStickerSound(sound, opts, {
		maxBytes: MAX_STICKER_PACK_SOUND_BYTES,
		maxSeconds: MAX_STICKER_PACK_SOUND_SECONDS,
		maxSizeLabel: '256 KB'
	})

const webpChunk = (fourcc: string, data: Buffer) => {
	const out = Buffer.alloc(8 + data.length + (data.length & 1))
	out.write(fourcc, 0, 4, 'latin1')
	out.writeUInt32LE(data.length, 4)
	data.copy(out, 8)
	return out
}

/**
 * Writes the sticker metadata WhatsApp reads from a pack sticker's WebP EXIF (tag 0x5741).
 * The `sound-sha256` entry is what links the sticker to its sound file in the pack ZIP;
 * without it the apps show the pack without any sound (WhatsApp/stickers, "Sticker sounds").
 */
export const addStickerPackSoundExif = (
	webp: Buffer,
	meta: {
		'sticker-pack-id': string
		'sticker-pack-name': string
		'sticker-pack-publisher': string
		emojis: string[]
		'sound-sha256': string
	}
) => {
	const chunks: { fourcc: string; data: Buffer }[] = []
	for (let offset = 12; offset + 8 <= webp.length; ) {
		const fourcc = webp.toString('latin1', offset, offset + 4)
		const size = webp.readUInt32LE(offset + 4)
		if (offset + 8 + size > webp.length) {
			throw new Boom('sticker is a truncated WebP', { statusCode: 400 })
		}

		chunks.push({ fourcc, data: webp.subarray(offset + 8, offset + 8 + size) })
		offset += 8 + size + (size & 1)
	}

	const json = Buffer.from(JSON.stringify(meta), 'utf8')
	const header = Buffer.alloc(26)
	header.write('MM', 0, 'latin1')
	header.writeUInt16BE(0x002a, 2)
	header.writeUInt32BE(8, 4)
	header.writeUInt16BE(1, 8)
	header.writeUInt16BE(0x5741, 10)
	header.writeUInt16BE(7, 12)
	header.writeUInt32BE(json.length, 14)
	header.writeUInt32BE(26, 18)
	const exif = webpChunk('EXIF', Buffer.concat([header, json]))
	const kept = chunks.filter(chunk => chunk.fourcc !== 'EXIF')
	const vp8x = kept.find(chunk => chunk.fourcc === 'VP8X')

	let body: Buffer
	if (vp8x) {
		const flags = Buffer.from(vp8x.data)
		flags[0] = flags[0]! | 0x08
		body = Buffer.concat([
			...kept.map(chunk => webpChunk(chunk.fourcc, chunk.fourcc === 'VP8X' ? flags : chunk.data)),
			exif
		])
	} else {
		// a simple VP8/VP8L file has no room for EXIF, so wrap it in a VP8X header carrying the canvas size
		let width = 512
		let height = 512
		const vp8l = kept.find(chunk => chunk.fourcc === 'VP8L')
		const vp8 = kept.find(chunk => chunk.fourcc === 'VP8 ')
		if (vp8l?.data[0] === 0x2f) {
			const bits = vp8l.data.readUInt32LE(1)
			width = (bits & 0x3fff) + 1
			height = ((bits >> 14) & 0x3fff) + 1
		} else if (vp8 && vp8.data.length >= 10) {
			width = vp8.data.readUInt16LE(6) & 0x3fff
			height = vp8.data.readUInt16LE(8) & 0x3fff
		}

		const extended = Buffer.alloc(10)
		extended[0] = 0x08 | (vp8l ? 0x10 : 0)
		extended.writeUIntLE(width - 1, 4, 3)
		extended.writeUIntLE(height - 1, 7, 3)
		body = Buffer.concat([webpChunk('VP8X', extended), ...kept.map(chunk => webpChunk(chunk.fourcc, chunk.data)), exif])
	}

	const riff = Buffer.alloc(12)
	riff.write('RIFF', 0, 4, 'latin1')
	riff.writeUInt32LE(4 + body.length, 4)
	riff.write('WEBP', 8, 4, 'latin1')
	return Buffer.concat([riff, body])
}
