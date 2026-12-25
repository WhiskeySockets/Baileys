import { Boom } from '@hapi/boom'
import { addAbortSignal } from 'stream'
import type { WAMediaUpload } from '../Types'
import { getStream } from './messages-media'

/** The bytes of a chunk. A stream of the caller can give strings or other byte views, not only Buffers */
export const chunkToBuffer = (chunk: Buffer | ArrayBufferView | Uint8Array | string): Buffer =>
	Buffer.isBuffer(chunk)
		? chunk
		: ArrayBuffer.isView(chunk)
			? Buffer.from(chunk.buffer as ArrayBuffer, chunk.byteOffset, chunk.byteLength)
			: Buffer.from(chunk)

export type ReadOptions = RequestInit & { maxContentLength?: number }

/**
 * Reads media in chunks, and stops when it is over `maxBytes`. A download is also held to `maxContentLength`,
 * as `encryptedStream` does. The signal ends the read even while the source gives nothing.
 */
export async function* readChunks(media: WAMediaUpload, opts?: ReadOptions, maxBytes = Infinity) {
	const { stream, type } = await getStream(media, opts)
	if (opts?.signal) {
		addAbortSignal(opts.signal, stream)
	}

	const limit = Math.min(maxBytes, (type === 'remote' && opts?.maxContentLength) || Infinity)
	let length = 0
	try {
		for await (const chunk of stream) {
			const data = chunkToBuffer(chunk)
			length += data.length
			if (length > limit) {
				throw new Boom(`content length exceeded: the media is over ${limit} bytes`, { statusCode: 413 })
			}

			yield data
		}
	} finally {
		stream.destroy()
	}
}
