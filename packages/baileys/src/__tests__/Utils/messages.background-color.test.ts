import type { MessageContentGenerationOptions } from '../../Types'
import { generateWAMessageContent } from '../../Utils/messages'

const options = (backgroundColor?: string | number): MessageContentGenerationOptions =>
	({
		upload: async () => ({
			mediaUrl: 'https://mmg.whatsapp.net/test',
			directPath: '/v/t62/test'
		}),
		userJid: '100000000001@s.whatsapp.net',
		backgroundColor
	}) as unknown as MessageContentGenerationOptions

// 0xFF112233
const OPAQUE_112233 = 4279312947

describe('status backgroundColor', () => {
	describe('text status', () => {
		it.each(['#112233', '112233', '#FF112233', 'ff112233'])('keeps the hex string %s', async color => {
			const content = await generateWAMessageContent({ text: 'hi' }, options(color))
			expect(content.extendedTextMessage?.backgroundArgb).toBe(OPAQUE_112233)
		})

		it('accepts a numeric ARGB color', async () => {
			const content = await generateWAMessageContent({ text: 'hi' }, options(0xff112233))
			expect(content.extendedTextMessage?.backgroundArgb).toBe(OPAQUE_112233)
		})

		it('turns a negative (signed 32-bit) numeric color into its unsigned value', async () => {
			const content = await generateWAMessageContent({ text: 'hi' }, options(-1))
			expect(content.extendedTextMessage?.backgroundArgb).toBe(0xffffffff)
		})

		it('keeps 0, fully transparent, in range', async () => {
			const content = await generateWAMessageContent({ text: 'hi' }, options(0))
			expect(content.extendedTextMessage?.backgroundArgb).toBe(0)
		})

		it('gives a numeric color the same result as the matching hex string', async () => {
			const fromNumber = await generateWAMessageContent({ text: 'hi' }, options(0xff00ff00))
			const fromString = await generateWAMessageContent({ text: 'hi' }, options('#FF00FF00'))
			expect(fromNumber.extendedTextMessage?.backgroundArgb).toBe(fromString.extendedTextMessage?.backgroundArgb)
			expect(fromNumber.extendedTextMessage?.backgroundArgb).toBe(0xff00ff00)
		})

		it('leaves backgroundArgb unset when no backgroundColor is given', async () => {
			const content = await generateWAMessageContent({ text: 'hi' }, options())
			expect(content.extendedTextMessage?.backgroundArgb ?? undefined).toBeUndefined()
		})
	})

	describe('voice note status', () => {
		const audio = Buffer.alloc(64)

		it('keeps a hex string backgroundColor', async () => {
			const content = await generateWAMessageContent(
				{ audio, ptt: true, mimetype: 'audio/ogg; codecs=opus' },
				options('#112233')
			)
			expect(content.audioMessage?.backgroundArgb).toBe(OPAQUE_112233)
		})

		it('accepts a numeric ARGB backgroundColor', async () => {
			const content = await generateWAMessageContent(
				{ audio, ptt: true, mimetype: 'audio/ogg; codecs=opus' },
				options(0xff112233)
			)
			expect(content.audioMessage?.backgroundArgb).toBe(OPAQUE_112233)
		})

		it('turns a negative numeric backgroundColor into its unsigned value', async () => {
			const content = await generateWAMessageContent(
				{ audio, ptt: true, mimetype: 'audio/ogg; codecs=opus' },
				options(0xff112233 | 0)
			)
			// 0xff112233 | 0 is 0xFF112233 as a signed 32-bit integer
			expect(content.audioMessage?.backgroundArgb).toBe(OPAQUE_112233)
		})
	})
})
