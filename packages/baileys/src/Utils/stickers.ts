import { proto } from 'protococktail'
import type { AccountSticker, ChatMutation } from '../Types'
import { toNumber } from './generics'

type StickerSource = proto.IStickerMetadata | proto.SyncActionValue.IStickerAction

const bytes = (value: Uint8Array | null | undefined) => (value?.length ? value : undefined)
const positive = (value: Parameters<typeof toNumber>[0]) => {
	const n = toNumber(value ?? undefined)
	return Number.isFinite(n) && n > 0 ? n : undefined
}

/**
 * One shape for both sources: history sync `StickerMetadata` (recent and
 * favorite at pairing) and app-state `StickerAction` (favorite mutations).
 *
 * @param sticker - the sticker as WhatsApp sent it
 * @param extra - a file hash, favorite flag or timestamp from the mutation around it
 * @returns the sticker, or `undefined` if there was none
 */
export const normalizeSticker = (
	sticker: StickerSource | null | undefined,
	extra: { fileHash?: string; isFavorite?: boolean; timestamp?: number } = {}
): AccountSticker | undefined => {
	if (!sticker) return undefined
	const metadata = sticker as proto.IStickerMetadata
	const action = sticker as proto.SyncActionValue.IStickerAction
	const out: AccountSticker = {
		fileHash:
			extra.fileHash || (metadata.fileSha256?.length ? Buffer.from(metadata.fileSha256).toString('base64') : undefined),
		url: sticker.url || undefined,
		directPath: sticker.directPath || undefined,
		mimetype: sticker.mimetype || 'image/webp',
		width: sticker.width || undefined,
		height: sticker.height || undefined,
		fileLength: positive(sticker.fileLength),
		mediaKey: bytes(sticker.mediaKey),
		fileEncSha256: bytes(sticker.fileEncSha256),
		isFavorite: extra.isFavorite ?? action.isFavorite ?? undefined,
		isLottie: !!sticker.isLottie,
		isAvatarSticker: !!sticker.isAvatarSticker,
		imageHash: sticker.imageHash || undefined,
		weight: metadata.weight || undefined,
		lastStickerSentTs: positive(metadata.lastStickerSentTs),
		timestamp: extra.timestamp,
		audio: sticker.audio || undefined
	}
	for (const key of Object.keys(out) as (keyof AccountSticker)[]) {
		if (out[key] === undefined) delete out[key]
	}
	return out
}

const dedupe = (stickers: (AccountSticker | undefined)[]) => {
	const byHash = new Map<string, AccountSticker>()
	for (const sticker of stickers) {
		const key = sticker?.fileHash || sticker?.directPath || sticker?.url
		if (!sticker || !key) continue
		byHash.delete(key)
		byHash.set(key, sticker)
	}
	return [...byHash.values()]
}

/**
 * The stickers of a history sync list, deduplicated by file hash.
 *
 * @param stickers - the stickers as WhatsApp sent them
 * @param extra - a favorite flag for the whole list
 * @returns the stickers, one per file hash
 */
export const normalizeStickerList = (
	stickers: proto.IStickerMetadata[] | null | undefined,
	extra: { isFavorite?: boolean } = {}
) => dedupe((stickers || []).map(sticker => normalizeSticker(sticker, extra)))

/**
 * The favorite stickers in `regular_low` mutations, newest first.
 * Unfavoriting is a SET with `isFavorite: false`, never a REMOVE.
 *
 * @param mutations - the decrypted mutations of the collection
 * @returns the favorite stickers, newest first
 */
export const parseFavoriteStickers = (mutations: ChatMutation[]) => {
	const stickers: (AccountSticker | undefined)[] = []
	for (const mutation of mutations || []) {
		if (mutation.index?.[0] !== 'favoriteSticker') continue
		const action = mutation.syncAction.value?.stickerAction
		if (!action || action.isFavorite === false || mutation.operation === proto.SyncdMutation.SyncdOperation.REMOVE) {
			continue
		}
		stickers.push(
			normalizeSticker(action, {
				fileHash: mutation.index[1],
				isFavorite: true,
				timestamp: positive(mutation.syncAction.value?.timestamp)
			})
		)
	}
	return dedupe(stickers).sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0))
}

/**
 * The file hashes removed from recent stickers in `regular_low` mutations.
 * Recent stickers themselves only arrive in history sync.
 *
 * @param mutations - the decrypted mutations of the collection
 * @returns the removed file hashes, each once
 */
export const parseRemovedRecentStickers = (mutations: ChatMutation[]) => {
	const removed: string[] = []
	for (const mutation of mutations || []) {
		if (mutation.index?.[0] === 'removeRecentSticker' && mutation.index[1]) removed.push(mutation.index[1])
	}
	return [...new Set(removed)]
}
