import { getImageProcessingLibrary } from '../../Utils/media-image'
import { extractImageThumb, generateProfilePicture, getAudioData } from '../../Utils/messages-media'
import { riffChunk, wavFile, wavFmt } from '../TestUtils/audio'

const png1x1 = Buffer.from(
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
	'base64'
)

describe('getImageProcessingLibrary', () => {
	it('resolves one backend and caches it', async () => {
		const first = await getImageProcessingLibrary()
		const second = await getImageProcessingLibrary()
		expect(second).toBe(first)
		expect('sharp' in first || 'image' in first || 'jimp' in first).toBe(true)
	})
})

describe('image thumbnails', () => {
	it('extracts a JPEG thumbnail with the original dimensions', async () => {
		const { buffer, original } = await extractImageThumb(png1x1, 32)
		expect(buffer[0]).toBe(0xff)
		expect(buffer[1]).toBe(0xd8)
		expect(original).toEqual({ width: 1, height: 1 })
	})

	it('generates a JPEG profile picture', async () => {
		const { img } = await generateProfilePicture(png1x1, { width: 64, height: 64 })
		expect(img[0]).toBe(0xff)
		expect(img[1]).toBe(0xd8)
	})
})

describe('getAudioData', () => {
	it('returns the duration of a readable audio buffer', async () => {
		const wav = wavFile(wavFmt({ sampleRate: 8000 }), riffChunk('data', Buffer.alloc(16000)))
		const data = await getAudioData(wav)
		expect(data?.durationSeconds).toBeGreaterThan(0)
	})

	it('returns undefined for audio it cannot read', async () => {
		await expect(getAudioData(Buffer.from('not audio at all'))).resolves.toBeUndefined()
	})
})
