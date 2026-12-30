import type { WAMediaUploadFunction } from '../Types'
import { canFreeBytes } from './media-stream'

type UploadFromMemory = (
	encryptedFile: Buffer,
	options: Parameters<WAMediaUploadFunction>[1],
	onMemoryFreed?: () => void
) => ReturnType<WAMediaUploadFunction>

/** Larger files go through a temporary file. Many of them at once would need more memory without it. */
export const MAX_FILE_IN_MEMORY = 320 * 1024
/** For all uploads of the process. A slow connection or many messages at once must not fill the memory. */
export const MAX_FILES_IN_MEMORY = 25 * MAX_FILE_IN_MEMORY

let used = 0

/** The padding fills up the last block, or adds one, and the MAC takes 10 bytes. */
export const getEncryptedLength = (length: number) => length - (length % 16) + 26

/**
 * Takes memory for the encryption of a file. Gives a function that gives it back, or undefined if the file must go
 * through the disk: it is too large, too much is in use, or this runtime can't free bytes before the next garbage
 * collection, which the encryption does with its parts.
 */
export const takeUploadMemory = (length: number) => {
	const size = getEncryptedLength(length)
	if (!canFreeBytes || length > MAX_FILE_IN_MEMORY || used + size > MAX_FILES_IN_MEMORY) {
		return undefined
	}

	used += size
	let isTaken = true
	return () => {
		if (isTaken) {
			isTaken = false
			used -= size
		}
	}
}

const uploadsFromMemory = new WeakMap<WAMediaUploadFunction, () => UploadFromMemory | undefined>()

/** For a socket's own upload function only: one of an app expects the path of a file. */
export const setUploadFromMemory = (upload: WAMediaUploadFunction, get: () => UploadFromMemory | undefined) =>
	void uploadsFromMemory.set(upload, get)

export const getUploadFromMemory = (upload: WAMediaUploadFunction) => uploadsFromMemory.get(upload)?.()
