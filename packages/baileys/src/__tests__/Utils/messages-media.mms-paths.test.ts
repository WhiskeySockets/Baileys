import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import P from 'pino'
import { MEDIA_KEYS, MEDIA_PATH_MAP, type MediaType } from '../../Defaults'
import type { MediaConnInfo, SocketConfig, WAMediaUploadFunction } from '../../Types'
import { generateWAMessageContent, prepareWAMessageMedia } from '../../Utils/messages'
import {
	downloadContentFromMessage,
	encryptedStream,
	getWAUploadToServer,
	hkdfInfoKey
} from '../../Utils/messages-media'
import { uploadThroughFetch } from '../TestUtils/runtime'

const upload: WAMediaUploadFunction = async () => ({
	mediaUrl: 'https://mmg.whatsapp.net/v/t62.7161-24/test.enc',
	directPath: '/v/t62.7161-24/test.enc'
})

const uploadedTypes = async (content: Parameters<typeof prepareWAMessageMedia>[0], options = {}) => {
	const uploaded: string[] = []
	await prepareWAMessageMedia(content, {
		...options,
		upload: async (file, opts) => {
			uploaded.push(opts.mediaType)
			return upload(file, opts)
		}
	})
	return uploaded
}

describe('MMS upload paths', () => {
	it('uploads a gif as gif and a voice note as ptt', async () => {
		expect(await uploadedTypes({ video: Buffer.alloc(64), gifPlayback: true, jpegThumbnail: '' })).toEqual(['gif'])
		expect(await uploadedTypes({ audio: Buffer.alloc(64), ptt: true, seconds: 1 })).toEqual(['ptt'])
	})

	it('keeps a plain video, audio file and PTV on their generic types', async () => {
		expect(await uploadedTypes({ video: Buffer.alloc(64), jpegThumbnail: '' })).toEqual(['video'])
		expect(await uploadedTypes({ audio: Buffer.alloc(64), seconds: 1 })).toEqual(['audio'])
		expect(await uploadedTypes({ video: Buffer.alloc(64), ptv: true, gifPlayback: true, jpegThumbnail: '' })).toEqual([
			'video'
		])
	})

	it('lets an explicit override win over the flags', async () => {
		expect(
			await uploadedTypes(
				{ video: Buffer.alloc(64), gifPlayback: true, jpegThumbnail: '' },
				{ mediaTypeOverride: 'video' }
			)
		).toEqual(['video'])
	})

	it('does not reuse a cached plain upload for a gif or voice note, or the other way round', async () => {
		const videoUrl = 'data:video/mp4;base64,' + Buffer.from('not a real video').toString('base64')
		const audioUrl = 'data:audio/ogg;base64,' + Buffer.from('not real audio').toString('base64')
		const video = { video: { url: videoUrl }, jpegThumbnail: 'AAAA', seconds: 1, width: 1, height: 1 }
		const audio = {
			audio: { url: audioUrl },
			mimetype: 'audio/ogg; codecs=opus',
			seconds: 1,
			waveform: new Uint8Array(64)
		}
		const pairs = [
			[video, { ...video, gifPlayback: true }, ['video', 'gif']],
			[{ ...video, gifPlayback: true }, video, ['gif', 'video']],
			[audio, { ...audio, ptt: true }, ['audio', 'ptt']],
			[{ ...audio, ptt: true }, audio, ['ptt', 'audio']]
		] as const
		for (const [first, second, expected] of pairs) {
			const store = new Map<string, unknown>()
			const mediaCache = {
				get: (key: string) => store.get(key),
				set: (key: string, value: unknown) => void store.set(key, value)
			}
			const uploaded: string[] = []
			const options = {
				mediaCache,
				upload: async (_file: unknown, opts: { mediaType: string }) => {
					uploaded.push(opts.mediaType)
					return { mediaUrl: 'https://mmg.whatsapp.net/test', directPath: '/test' }
				}
			}
			await prepareWAMessageMedia(first as never, options as never)
			await prepareWAMessageMedia(second as never, options as never)
			expect(uploaded).toEqual(expected)
		}
	})

	it('does not add gif or ptt to the public media keys', () => {
		expect(MEDIA_KEYS).not.toContain('gif')
		expect(MEDIA_KEYS).not.toContain('ptt')
	})

	it('uploads an interactive and reply-buttons gif header as gif', async () => {
		const uploaded: string[] = []
		const options = {
			logger: P({ level: 'silent' }),
			upload: async (_file: unknown, opts: { mediaType: string }) => {
				uploaded.push(opts.mediaType)
				return { mediaUrl: 'https://mmg.whatsapp.net/test', directPath: '/test' }
			}
		}
		const interactive = await generateWAMessageContent(
			{
				interactive: {
					body: 'Pick',
					header: { video: Buffer.alloc(64), gifPlayback: true },
					nativeFlow: { buttons: [{ type: 'quick_reply', id: 'a', text: 'A' }] }
				}
			},
			options as never
		)
		expect(interactive.interactiveMessage?.header?.videoMessage?.gifPlayback).toBe(true)

		const replyButtons = await generateWAMessageContent(
			{
				replyButtons: {
					body: 'Pick',
					header: { video: Buffer.alloc(64), gifPlayback: true },
					buttons: [{ id: 'a', text: 'A' }]
				}
			},
			options as never
		)
		expect(replyButtons.interactiveMessage?.header?.videoMessage?.gifPlayback).toBe(true)
		expect(uploaded).toEqual(['gif', 'gif'])
	})

	it('uses the sticker and md-* paths WA Web uses', () => {
		expect(MEDIA_PATH_MAP.sticker).toBe('/mms/sticker')
		expect(MEDIA_PATH_MAP['md-app-state']).toBe('/mms/md-app-state')
		expect(MEDIA_PATH_MAP['md-msg-hist']).toBe('/mms/md-msg-hist')
		expect(MEDIA_PATH_MAP['thumbnail-link']).toBe('/mms/thumbnail-link')
	})
})

describe('final upload URL paths', () => {
	uploadThroughFetch()

	const mediaConn: MediaConnInfo = {
		auth: 'auth-token',
		ttl: 60,
		hosts: [{ hostname: 'upload.example.com', maxContentLengthBytes: 1024 }],
		fetchDate: new Date()
	}

	it.each([
		['gif', false, '/mms/gif/'],
		['ptt', false, '/mms/ptt/'],
		['sticker', false, '/mms/sticker/'],
		['gif', true, '/newsletter/newsletter-gif/'],
		['ptt', true, '/newsletter/newsletter-ptt/'],
		['sticker', true, '/newsletter/newsletter-sticker/']
	] as const)('uploads %s (newsletter=%s) to %s', async (mediaType, newsletter, expectedPath) => {
		const filePath = path.join(os.tmpdir(), `mms-paths-${mediaType}-${newsletter}.bin`)
		await fs.promises.writeFile(filePath, 'x')
		const originalFetch = globalThis.fetch
		let requestedUrl = ''
		globalThis.fetch = (async (input: string | URL | Request) => {
			requestedUrl = String(input)
			return Response.json({ url: 'https://example.com/media', direct_path: '/media' })
		}) as typeof fetch

		try {
			const uploadToServer = getWAUploadToServer(
				{
					customUploadHosts: [],
					logger: P({ level: 'silent' }),
					options: {}
				} as Partial<SocketConfig> as SocketConfig,
				async () => mediaConn
			)
			await uploadToServer(filePath, { fileEncSha256B64: 'abc123', mediaType, newsletter })
			expect(new URL(requestedUrl).pathname).toContain(expectedPath)
		} finally {
			globalThis.fetch = originalFetch
			await fs.promises.unlink(filePath).catch(() => {})
		}
	})
})

describe('hkdfInfoKey guard', () => {
	it.each(['ppic', 'product-catalog-image'] as const)('throws for the unencrypted type %s', type => {
		expect(() => hkdfInfoKey(type)).toThrow()
	})

	it('throws for an unknown type', () => {
		expect(() => hkdfInfoKey('nope' as MediaType)).toThrow()
	})

	it.each(['toString', 'constructor', 'hasOwnProperty'])('throws for the inherited property %s', type => {
		expect(() => hkdfInfoKey(type as MediaType)).toThrow()
	})

	it('keeps the gif, ptt and sticker keys unchanged', () => {
		expect(hkdfInfoKey('gif')).toBe('WhatsApp Video Keys')
		expect(hkdfInfoKey('ptt')).toBe('WhatsApp Audio Keys')
		expect(hkdfInfoKey('sticker')).toBe('WhatsApp Image Keys')
	})

	it('throws before opening the media stream', async () => {
		await expect(encryptedStream({ stream: undefined as never }, 'ppic')).rejects.toThrow(/not encrypted/)
	})

	it('throws for an unknown download type before downloading', async () => {
		await expect(
			downloadContentFromMessage({ directPath: '/v/test.enc', mediaKey: Buffer.alloc(32) }, 'nope' as MediaType)
		).rejects.toThrow(/not encrypted/)
	})

	it.each(['nope', 'toString'])(
		'throws for the unknown unencrypted download type %s before downloading',
		async type => {
			await expect(
				downloadContentFromMessage({ directPath: '/v/test.enc' }, type as MediaType, {
					allowUnencrypted: true
				})
			).rejects.toThrow(/Unknown media type/)
		}
	)
})
