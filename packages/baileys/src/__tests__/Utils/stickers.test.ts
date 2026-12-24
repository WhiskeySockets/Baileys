import { proto } from 'protococktail'
import type { ChatMutation } from '../../Types'
import { processHistoryMessage } from '../../Utils/history'
import { normalizeStickerList, parseFavoriteStickers, parseRemovedRecentStickers } from '../../Utils/stickers'

const hash = (byte: number) => Buffer.alloc(32, byte)
const hash64 = (byte: number) => hash(byte).toString('base64')

const mutation = (
	index: string[],
	value: proto.ISyncActionValue,
	operation = proto.SyncdMutation.SyncdOperation.SET
): ChatMutation => ({ index, operation, syncAction: { value } })

describe('normalizeStickerList', () => {
	it('keeps what is needed to download or resend, and dedupes by file hash', () => {
		const sticker = {
			url: 'https://example.com/sticker',
			fileSha256: hash(1),
			fileEncSha256: hash(2),
			mediaKey: hash(3),
			mimetype: 'image/webp',
			height: 512,
			width: 512,
			directPath: '/v/sticker',
			fileLength: 1234,
			weight: 2.5,
			lastStickerSentTs: 1700000000,
			isLottie: true
		}
		expect(normalizeStickerList([sticker, { ...sticker, url: 'https://example.com/newer' }])).toEqual([
			{
				fileHash: hash64(1),
				url: 'https://example.com/newer',
				directPath: '/v/sticker',
				mimetype: 'image/webp',
				width: 512,
				height: 512,
				fileLength: 1234,
				mediaKey: hash(3),
				fileEncSha256: hash(2),
				isLottie: true,
				isAvatarSticker: false,
				weight: 2.5,
				lastStickerSentTs: 1700000000
			}
		])
		expect(normalizeStickerList(undefined)).toEqual([])
		expect(normalizeStickerList([{}])).toEqual([])
	})
})

describe('parseFavoriteStickers', () => {
	it('reads favorites newest first and leaves out unfavorited and removed ones', () => {
		const favorite = (byte: number, timestamp: number, isFavorite = true) =>
			mutation(['favoriteSticker', hash64(byte)], {
				timestamp,
				stickerAction: { directPath: `/v/${byte}`, mediaKey: hash(byte), isFavorite }
			})
		const stickers = parseFavoriteStickers([
			favorite(1, 100),
			favorite(2, 200),
			favorite(3, 300, false),
			mutation(
				['favoriteSticker', hash64(4)],
				{ timestamp: 400, stickerAction: { directPath: '/v/4', isFavorite: true } },
				proto.SyncdMutation.SyncdOperation.REMOVE
			),
			mutation(['mute', '123@s.whatsapp.net'], { muteAction: { muted: true } })
		])
		expect(stickers.map(sticker => sticker.fileHash)).toEqual([hash64(2), hash64(1)])
		expect(stickers[0]).toMatchObject({ directPath: '/v/2', isFavorite: true, timestamp: 200, mimetype: 'image/webp' })
	})
})

describe('parseRemovedRecentStickers', () => {
	it('collects the removed file hashes once', () => {
		expect(
			parseRemovedRecentStickers([
				mutation(['removeRecentSticker', hash64(1)], { removeRecentStickerAction: {} }),
				mutation(['removeRecentSticker', hash64(1)], { removeRecentStickerAction: {} }),
				mutation(['favoriteSticker', hash64(2)], { stickerAction: { isFavorite: true } })
			])
		).toEqual([hash64(1)])
	})
})

describe('history sync stickers', () => {
	it('surfaces recent and favorite stickers instead of dropping them', () => {
		const history = processHistoryMessage({
			syncType: proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP,
			conversations: [],
			recentStickers: [{ fileSha256: hash(1), directPath: '/v/recent' }],
			favoriteStickers: [{ fileSha256: hash(2), directPath: '/v/favorite' }]
		})
		expect(history.recentStickers).toMatchObject([{ fileHash: hash64(1), directPath: '/v/recent' }])
		expect(history.favoriteStickers).toMatchObject([
			{ fileHash: hash64(2), directPath: '/v/favorite', isFavorite: true }
		])
	})
})
