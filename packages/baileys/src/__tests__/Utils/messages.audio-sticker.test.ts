import { jest } from '@jest/globals'
import { proto } from '../../../WAProto/index.js'
import {
	extractMessageContent,
	generateWAMessageContent,
	generateWAMessageFromContent,
	getContentType,
	normalizeMessageContent
} from '../../Utils/messages'
import { isRealMessage } from '../../Utils/process-message'
import { oggFile, opusHead } from '../TestUtils/audio'

const soundSticker = (): proto.IMessage =>
	proto.Message.decode(
		proto.Message.encode({
			messageContextInfo: { messageSecret: new Uint8Array(32) },
			audioStickerMessage: {
				message: {
					stickerMessage: {
						url: 'https://mmg.whatsapp.net/sticker',
						mimetype: 'image/webp',
						directPath: '/v/sticker',
						mediaKey: new Uint8Array(32),
						audioMessage: {
							url: 'https://mmg.whatsapp.net/audio',
							mimetype: 'audio/ogg; codecs=opus',
							directPath: '/v/audio',
							mediaKey: new Uint8Array(32),
							seconds: 5
						}
					}
				}
			}
		}).finish()
	)

describe('sound sticker (audioStickerMessage)', () => {
	it('unwraps to the inner stickerMessage when normalizing', () => {
		const content = normalizeMessageContent(soundSticker())

		expect(getContentType(content)).toBe('stickerMessage')
		expect(content?.stickerMessage?.mimetype).toBe('image/webp')
		expect(content?.stickerMessage?.audioMessage?.mimetype).toBe('audio/ogg; codecs=opus')
		expect(content?.stickerMessage?.audioMessage?.seconds).toBe(5)
	})

	it('exposes the sticker as downloadable media content', () => {
		const content = extractMessageContent(soundSticker())

		expect(getContentType(content)).toBe('stickerMessage')
		expect(content?.stickerMessage?.directPath).toBe('/v/sticker')
	})

	it('counts as a real message', () => {
		expect(isRealMessage({ key: { remoteJid: '123@g.us', id: 'ABC' }, message: soundSticker() })).toBe(true)
	})
})

const webp = Buffer.from('RIFF\x1a\0\0\0WEBPVP8L\x0d\0\0\0\x2f\0\0\0\x10\x07\x10\x11\x11\x88\x88\xfe\x07\0', 'latin1')

const opus = (seconds: number) => oggFile(opusHead(0), 48000 * seconds)

describe('sending a sticker with sound', () => {
	const jid = '123@g.us'
	const upload = jest.fn(async (_: unknown, { mediaType }: { mediaType: string }) => ({
		mediaUrl: `https://mmg.whatsapp.net/${mediaType}`,
		directPath: `/${mediaType}`
	}))
	const options = (to = jid) => ({ upload, jid: to, userJid: '1@s.whatsapp.net' }) as any

	beforeEach(() => upload.mockClear())

	it('uploads both files and wraps the sticker in audioStickerMessage', async () => {
		const content = await generateWAMessageContent({ sticker: webp, sound: opus(2.5) }, options())

		expect(upload.mock.calls.map(([, { mediaType }]) => mediaType).sort()).toEqual(['audio', 'sticker'])
		expect(content.stickerMessage).toBeFalsy()
		const sticker = content.audioStickerMessage?.message?.stickerMessage
		expect(sticker?.directPath).toBe('/sticker')
		expect(sticker?.audioMessage).toMatchObject({
			directPath: '/audio',
			mimetype: 'audio/ogg; codecs=opus',
			seconds: 3
		})
		expect(sticker?.audioMessage?.mediaKey).toHaveLength(32)
		expect(sticker?.audioMessage?.mediaKey).not.toEqual(sticker?.mediaKey)
	})

	it('keeps mentions and quotes on the sticker', async () => {
		const content = await generateWAMessageContent(
			{ sticker: webp, sound: opus(1), contextInfo: { mentionedJid: ['2@s.whatsapp.net'] } },
			options()
		)
		const quoted = {
			key: { remoteJid: jid, id: 'Q', participant: '2@s.whatsapp.net' },
			message: { conversation: 'hi' }
		}
		const msg = generateWAMessageFromContent(jid, content, { ...options(), quoted })
		const context = msg.message?.audioStickerMessage?.message?.stickerMessage?.contextInfo
		expect(context?.mentionedJid).toEqual(['2@s.whatsapp.net'])
		expect(context?.stanzaId).toBe('Q')
	})

	it('keeps the audioStickerMessage wrapper inside spoiler, ephemeral, view once and lottie envelopes', async () => {
		const spoiler = await generateWAMessageContent({ sticker: webp, sound: opus(1), spoiler: true }, options())
		expect(spoiler.spoilerMessage?.message?.stickerMessage).toBeFalsy()
		expect(
			spoiler.spoilerMessage?.message?.audioStickerMessage?.message?.stickerMessage?.audioMessage?.directPath
		).toBe('/audio')
		expect(spoiler.spoilerMessage?.message?.audioStickerMessage?.message?.stickerMessage?.contextInfo?.isSpoiler).toBe(
			true
		)

		const ephemeral = await generateWAMessageContent({ sticker: webp, sound: opus(1), ephemeral: true }, options())
		expect(
			ephemeral.ephemeralMessage?.message?.audioStickerMessage?.message?.stickerMessage?.audioMessage?.directPath
		).toBe('/audio')

		const viewOnce = await generateWAMessageContent({ sticker: webp, sound: opus(1), viewOnceV2: true }, options())
		expect(
			viewOnce.viewOnceMessageV2?.message?.audioStickerMessage?.message?.stickerMessage?.audioMessage?.directPath
		).toBe('/audio')

		const lottie = await generateWAMessageContent({ sticker: webp, sound: opus(1), isLottie: true }, options())
		const lottieSticker = lottie.lottieStickerMessage?.message?.audioStickerMessage?.message?.stickerMessage
		expect(lottieSticker?.isLottie).toBe(true)
		expect(lottieSticker?.audioMessage?.directPath).toBe('/audio')

		const combined = await generateWAMessageContent(
			{ sticker: webp, sound: opus(1), spoiler: true, ephemeral: true, viewOnce: true },
			options()
		)
		expect(
			combined.viewOnceMessage?.message?.ephemeralMessage?.message?.spoilerMessage?.message?.audioStickerMessage
				?.message?.stickerMessage?.audioMessage?.directPath
		).toBe('/audio')
		expect(normalizeMessageContent(combined)?.stickerMessage?.audioMessage?.directPath).toBe('/audio')
	})

	it('normalizes a sound sticker in a group status post through every envelope', async () => {
		// group status, view once, ephemeral, spoiler, lottie and audio sticker stack six deep
		const content = await generateWAMessageContent(
			{ sticker: webp, sound: opus(1), isLottie: true, spoiler: true, ephemeral: true, viewOnceV2: true },
			options()
		)
		const msg = generateWAMessageFromContent(jid, content, { userJid: '1@s.whatsapp.net', groupStatus: true })

		expect(msg.message?.groupStatusMessageV2?.message?.viewOnceMessageV2).toBeTruthy()
		const normalized = normalizeMessageContent(msg.message)
		expect(getContentType(normalized)).toBe('stickerMessage')
		expect(normalized?.stickerMessage?.isLottie).toBe(true)
		expect(normalized?.stickerMessage?.audioMessage?.directPath).toBe('/audio')
	})

	it('still drops the sound when forwarding a sound sticker to a status inside an envelope', async () => {
		const forward = { key: { remoteJid: jid, id: 'F' }, message: soundSticker() }
		const toStatus = await generateWAMessageContent({ forward, spoiler: true }, options('status@broadcast'))
		expect(toStatus.spoilerMessage?.message?.audioStickerMessage).toBeFalsy()
		expect(toStatus.spoilerMessage?.message?.stickerMessage?.directPath).toBe('/v/sticker')
		expect(toStatus.spoilerMessage?.message?.stickerMessage?.audioMessage).toBeFalsy()
	})

	it('sends a sticker without sound unwrapped', async () => {
		const content = await generateWAMessageContent({ sticker: webp }, options())
		expect(getContentType(content)).toBe('stickerMessage')
	})

	it.each([
		['another format', Buffer.from('ID3 not a supported format'), 'must be Ogg Opus'],
		['a sound over 30 seconds', opus(31), 'at most 30 seconds'],
		['a file over 1 MB', Buffer.concat([opus(1), Buffer.alloc(1_000_000)]), 'larger than 1 MB'],
		['an unreadable file', Buffer.from('\0\0\0\x08ftyp', 'latin1'), 'must be readable']
	])('rejects %s before uploading', async (_, sound, error) => {
		await expect(generateWAMessageContent({ sticker: webp, sound }, options())).rejects.toThrow(error)
		expect(upload).not.toHaveBeenCalled()
	})

	it.each(['1@newsletter', 'status@broadcast', '1@bot'])('rejects a sound for %s', async to => {
		await expect(generateWAMessageContent({ sticker: webp, sound: opus(1) }, options(to))).rejects.toThrow(
			'cannot be sent'
		)
		expect(upload).not.toHaveBeenCalled()
	})

	it('forwards a sound sticker wrapped, and without its sound to a status', async () => {
		const forward = { key: { remoteJid: jid, id: 'F' }, message: soundSticker() }
		const toGroup = await generateWAMessageContent({ forward }, options())
		expect(toGroup.audioStickerMessage?.message?.stickerMessage?.audioMessage?.directPath).toBe('/v/audio')

		const toStatus = await generateWAMessageContent({ forward }, options('status@broadcast'))
		expect(toStatus.audioStickerMessage).toBeFalsy()
		expect(toStatus.stickerMessage?.directPath).toBe('/v/sticker')
		expect(toStatus.stickerMessage?.audioMessage).toBeFalsy()
	})

	it('quotes a sound sticker without its sound and leaves the original alone', () => {
		const quoted = { key: { remoteJid: jid, id: 'Q', participant: '2@s.whatsapp.net' }, message: soundSticker() }
		const msg = generateWAMessageFromContent(jid, { extendedTextMessage: { text: 'x' } }, { ...options(), quoted })
		const quote = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage
		expect(quote?.stickerMessage?.directPath).toBe('/v/sticker')
		expect(quote?.stickerMessage?.audioMessage).toBeFalsy()
		expect(quoted.message.audioStickerMessage?.message?.stickerMessage?.audioMessage).toBeTruthy()
	})
})
