import type { WAMediaUploadFunction } from '../Types'
import { canFreeBytes } from './media-stream'

/** An encrypted file that is uploaded from memory, without a temporary file. */
export type FileInMemory = {
	bytes: Buffer<ArrayBuffer>
	/** how many requests may still hold the bytes */
	holders: number
}

type UploadFromMemory = (
	file: FileInMemory,
	options: Parameters<WAMediaUploadFunction>[1]
) => ReturnType<WAMediaUploadFunction>

/** Larger files go through a temporary file. Many of them at once would need more memory without it. */
export const MAX_FILE_IN_MEMORY = 320 * 1024
/** For all uploads of the process. A slow connection or many messages at once must not fill the memory. */
export const MAX_FILES_IN_MEMORY = 25 * MAX_FILE_IN_MEMORY

let used = 0

/**
 * Takes memory for a file. Gives a function that gives it back, or undefined if the file must go through the disk:
 * it is too large, too much is in use, or this runtime can't free bytes before the next garbage collection.
 */
export const takeUploadMemory = (size: number) => {
	if (!canFreeBytes || size > MAX_FILE_IN_MEMORY || used + size > MAX_FILES_IN_MEMORY) {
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
