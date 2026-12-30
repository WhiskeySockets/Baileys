import { proto } from 'protococktail'
import type { WAMessageContent } from '../../Types'
import { getContentType, normalizeMessageContent } from '../../Utils/messages'
import { isRealMessage } from '../../Utils/process-message'

describe('normalizeMessageContent', () => {
	const text: WAMessageContent = { extendedTextMessage: { text: 'hello' } }
	const sticker: WAMessageContent = { stickerMessage: { mimetype: 'image/webp', isLottie: true } }
	const stickerPack: WAMessageContent = { stickerPackMessage: { name: 'Pack', publisher: 'Me' } }
	const limitSharingProto: WAMessageContent = {
		protocolMessage: {
			type: proto.Message.ProtocolMessage.Type.LIMIT_SHARING,
			limitSharing: { sharingLimited: true }
		}
	}
	const acp2Proto: WAMessageContent = {
		protocolMessage: {
			type: proto.Message.ProtocolMessage.Type.ACP2_SETTING
		}
	}

	it.each<[string, WAMessageContent, WAMessageContent]>([
		['groupMentionedMessage', { groupMentionedMessage: { message: text } }, text],
		['botInvokeMessage', { botInvokeMessage: { message: text } }, text],
		['lottieStickerMessage', { lottieStickerMessage: { message: sticker } }, sticker],
		[
			'pollCreationMessageV4',
			{ pollCreationMessageV4: { message: { pollCreationMessage: { name: 'P' } } } },
			{ pollCreationMessage: { name: 'P' } }
		],
		['limitSharingMessage', { limitSharingMessage: { message: limitSharingProto } }, limitSharingProto],
		['questionMessage', { questionMessage: { message: text } }, text],
		['botForwardedMessage', { botForwardedMessage: { message: text } }, text],
		['questionReplyMessage', { questionReplyMessage: { message: text } }, text],
		['newsletterAdminProfileMessage', { newsletterAdminProfileMessage: { message: text } }, text],
		['spoilerMessage', { spoilerMessage: { message: text } }, text],
		['newsletterAdminProfileStatusMessage', { newsletterAdminProfileStatusMessage: { message: text } }, text],
		['newsletterScheduledMessage', { newsletterScheduledMessage: { message: text } }, text],
		['acp2SettingMessage', { acp2SettingMessage: { message: acp2Proto } }, acp2Proto],
		['botGroupParticipantMessage', { botGroupParticipantMessage: { message: text } }, text],
		['audioStickerPackMessage', { audioStickerPackMessage: { message: stickerPack } }, stickerPack],
		['forwardedInteractiveA2UiMessage', { forwardedInteractiveA2UiMessage: { message: text } }, text]
	])('unwraps %s', (_, wrapped, expected) => {
		expect(normalizeMessageContent(wrapped)).toEqual(expected)
	})

	it('unwraps nested future-proof wrappers', () => {
		const nested: WAMessageContent = {
			ephemeralMessage: {
				message: {
					spoilerMessage: {
						message: {
							documentWithCaptionMessage: {
								message: { documentMessage: { fileName: 'report.pdf', caption: 'see attached' } }
							}
						}
					}
				}
			}
		}

		expect(normalizeMessageContent(nested)).toEqual({
			documentMessage: { fileName: 'report.pdf', caption: 'see attached' }
		})
	})

	it('finds no content in an empty wrapper, so it does not count as a new message', () => {
		for (const message of [{ viewOnceMessage: {} }, { ephemeralMessage: {} }, { spoilerMessage: {} }]) {
			expect(normalizeMessageContent(message)).toBeUndefined()
			expect(isRealMessage({ key: { remoteJid: '15550000001@s.whatsapp.net', id: 'A' }, message })).toBe(false)
		}
	})

	it('leaves conditionalRevealMessage wrapped because its payload is encrypted', () => {
		const scheduled: WAMessageContent = {
			conditionalRevealMessage: {
				revealKeyId: 'rk-1',
				encIv: new Uint8Array(12),
				encPayload: new Uint8Array(16)
			}
		}
		expect(normalizeMessageContent(scheduled)).toEqual(scheduled)
	})
})

describe('getContentType', () => {
	it('skips fastRatchetKeySenderKeyDistributionMessage just like senderKeyDistributionMessage', () => {
		const msg: WAMessageContent = {
			fastRatchetKeySenderKeyDistributionMessage: { groupId: '123@g.us' },
			imageMessage: { mimetype: 'image/jpeg' }
		}
		expect(getContentType(msg)).toBe('imageMessage')
	})

	it('skips nullish fields and returns the populated content key', () => {
		const msg: WAMessageContent = {
			imageMessage: undefined,
			videoMessage: null,
			conversation: 'hello'
		}
		expect(getContentType(msg)).toBe('conversation')
	})
})
