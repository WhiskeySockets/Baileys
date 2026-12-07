import { Jimp } from 'jimp'
import type { WAMediaUploadFunction } from '../../Types'
import { prepareWAMessageMedia } from '../../Utils/messages'

const CHANNEL = '120363000000000000@newsletter'
const CHAT = '5550001111@s.whatsapp.net'

const upload: WAMediaUploadFunction = async () => ({
	mediaUrl: 'https://mmg.whatsapp.net/v/t62.7118-24/x',
	directPath: '/v/t62.7118-24/x'
})

/** a 2 second mono 16-bit PCM WAV with a rising tone */
const makeWav = (seconds: number, sampleRate = 8000) => {
	const samples = seconds * sampleRate
	const wav = Buffer.alloc(44 + samples * 2)
	wav.write('RIFF', 0)
	wav.writeUInt32LE(36 + samples * 2, 4)
	wav.write('WAVE', 8)
	wav.write('fmt ', 12)
	wav.writeUInt32LE(16, 16)
	wav.writeUInt16LE(1, 20)
	wav.writeUInt16LE(1, 22)
	wav.writeUInt32LE(sampleRate, 24)
	wav.writeUInt32LE(sampleRate * 2, 28)
	wav.writeUInt16LE(2, 32)
	wav.writeUInt16LE(16, 34)
	wav.write('data', 36)
	wav.writeUInt32LE(samples * 2, 40)
	for (let i = 0; i < samples; i++) {
		const amplitude = (i / samples) * 30000
		wav.writeInt16LE(Math.round(Math.sin(i / 4) * amplitude), 44 + i * 2)
	}

	return wav
}

describe('prepareWAMessageMedia for a channel', () => {
	let png: Buffer

	beforeAll(async () => {
		png = await new Jimp({ width: 64, height: 48, color: 0x3366ccff }).getBuffer('image/png')
	})

	it.each([CHAT, CHANNEL])('adds a thumbnail and dimensions to an image sent to %s', async jid => {
		const { imageMessage } = await prepareWAMessageMedia({ image: png }, { upload, jid })

		expect(imageMessage?.jpegThumbnail?.length).toBeGreaterThan(0)
		expect(imageMessage?.width).toBe(64)
		expect(imageMessage?.height).toBe(48)
	})

	it.each([CHAT, CHANNEL])('adds duration and waveform to a voice note sent to %s', async jid => {
		const { audioMessage } = await prepareWAMessageMedia(
			{ audio: makeWav(2), ptt: true, mimetype: 'audio/wav' },
			{ upload, jid }
		)

		expect(audioMessage?.seconds).toBe(2)
		expect(audioMessage?.waveform?.length).toBe(64)
	})

	it.each([CHAT, CHANNEL])('adds a waveform to a voice note sent to %s with its own duration', async jid => {
		const { audioMessage } = await prepareWAMessageMedia(
			{ audio: makeWav(2), ptt: true, seconds: 7, mimetype: 'audio/wav' },
			{ upload, jid }
		)

		expect(audioMessage?.seconds).toBe(7)
		expect(audioMessage?.waveform?.length).toBe(64)
	})

	it.each([CHAT, CHANNEL])('keeps a height the caller set without a width for %s', async jid => {
		const { imageMessage } = await prepareWAMessageMedia({ image: png, height: 20 }, { upload, jid })

		expect(imageMessage?.width).toBe(64)
		expect(imageMessage?.height).toBe(20)
	})

	it('keeps values the caller set', async () => {
		const { imageMessage } = await prepareWAMessageMedia(
			{ image: png, jpegThumbnail: 'AAAA', width: 10, height: 20 },
			{ upload, jid: CHANNEL }
		)

		expect(Buffer.from(imageMessage!.jpegThumbnail!).toString('base64')).toBe('AAAA')
		expect(imageMessage?.width).toBe(10)
		expect(imageMessage?.height).toBe(20)
	})
})
