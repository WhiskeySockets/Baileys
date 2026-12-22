import { jest } from '@jest/globals'
import { mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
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

		it('uses the color of each send when the upload comes from the media cache', async () => {
			const store = new Map<string, unknown>()
			const dir = await mkdtemp(join(tmpdir(), 'baileys-background-'))
			const url = join(dir, 'note.ogg')
			await writeFile(url, audio)
			const upload = jest.fn(async () => ({ mediaUrl: 'https://mmg.whatsapp.net/test', directPath: '/v/t62/test' }))
			const send = async (color?: string | number) => {
				const content = await generateWAMessageContent(
					{ audio: { url }, ptt: true, seconds: 1, mimetype: 'audio/ogg; codecs=opus' },
					{
						...options(color),
						upload,
						mediaCache: {
							get: <T>(key: string) => store.get(key) as T | undefined,
							set: (key: string, value: unknown) => void store.set(key, value),
							del: (key: string) => void store.delete(key),
							flushAll: () => store.clear()
						}
					} as unknown as MessageContentGenerationOptions
				)
				expect(content.audioMessage?.url).toBeTruthy()
				return content.audioMessage!.backgroundArgb ?? undefined
			}

			try {
				expect(await send('#112233')).toBe(OPAQUE_112233)
				expect(await send(0xff00ff00)).toBe(0xff00ff00)
				expect(await send()).toBeUndefined()
				expect(upload).toHaveBeenCalledTimes(1)
			} finally {
				await rm(dir, { recursive: true, force: true })
			}
		})
	})
})
