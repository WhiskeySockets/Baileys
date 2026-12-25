/*
 * `Buffer.from` puts small buffers into blocks that the whole process shares, 8 KB each on Node 24. One small value that
 * stays in memory keeps its whole block. Values that are kept, such as keys and tokens, get memory of their own here.
 */

/**
 * Copies bytes into memory of their own.
 *
 * @param bytes - the bytes to copy
 * @returns the copy
 */
export const copyToKeep = (bytes: Uint8Array): Buffer => {
	const copy = Buffer.allocUnsafeSlow(bytes.length)
	copy.set(bytes)
	return copy
}

/**
 * Reads text into memory of its own, with the same result as `Buffer.from`.
 *
 * @param text - the text
 * @param encoding - how the text stands for bytes
 * @returns the bytes
 */
export const textToKeep = (text: string, encoding: 'utf8' | 'base64' = 'utf8'): Buffer => {
	const bytes = Buffer.allocUnsafeSlow(Buffer.byteLength(text, encoding))
	const length = bytes.write(text, encoding)
	// damaged base64 gives fewer bytes than its length says
	return length === bytes.length ? bytes : copyToKeep(bytes.subarray(0, length))
}
