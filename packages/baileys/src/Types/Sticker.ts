import type { proto } from 'protococktail'

/**
 * One sticker of the account, from `getFavoriteStickers()` or `getRecentStickers()`.
 * It carries everything needed to download it or send it again.
 */
export type AccountSticker = {
	/** The base64 SHA-256 of the sticker file. WhatsApp keys stickers by it. */
	fileHash?: string
	/** The download link. It expires; `directPath` does not. */
	url?: string
	/** Where the file is on WhatsApp's media servers. */
	directPath?: string
	/** The media type, usually `'image/webp'`. */
	mimetype: string
	/** The width in pixels. */
	width?: number
	/** The height in pixels. */
	height?: number
	/** The size in bytes. */
	fileLength?: number
	/** The key that decrypts the file. */
	mediaKey?: Uint8Array
	/** The SHA-256 of the encrypted file. */
	fileEncSha256?: Uint8Array
	/** `true` for a favorite sticker. */
	isFavorite?: boolean
	/** `true` for a Lottie sticker. */
	isLottie: boolean
	/** `true` for an avatar sticker. */
	isAvatarSticker: boolean
	/** The hash of the sticker image, when WhatsApp gives it. */
	imageHash?: string
	/** How much a recent sticker is used. Higher is used more. */
	weight?: number
	/** When a recent sticker was last sent, in Unix seconds. */
	lastStickerSentTs?: number
	/** When a favorite sticker was favorited, in Unix seconds. */
	timestamp?: number
	/** The sound of a sticker with sound. */
	audio?: proto.IStickerAudio
}

/** What you can pass to `getRecentStickers()`. */
export type GetRecentStickersOptions = {
	/** Ask the phone for a fresh list, even if one already arrived in history sync. */
	refresh?: boolean
	/** How long to wait for the phone to answer, in milliseconds. The default is 15000. */
	timeoutMs?: number
}
