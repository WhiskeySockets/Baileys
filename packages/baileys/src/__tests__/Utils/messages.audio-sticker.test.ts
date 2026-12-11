import { proto } from '../../../WAProto/index.js'
import { extractMessageContent, getContentType, normalizeMessageContent } from '../../Utils/messages'
import { isRealMessage } from '../../Utils/process-message'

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
