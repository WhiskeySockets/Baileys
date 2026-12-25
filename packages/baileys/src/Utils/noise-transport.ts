import { createCipheriv, createDecipheriv, createSecretKey, type KeyObject } from 'crypto'

const EMPTY_BYTES = new Uint8Array(0)
const IV_LENGTH = 12
const GCM_TAG_LEN = 16
const FRAME_MAX_SIZE = 1 << 24 // 16_777_216
const MAX_NOISE_COUNTER = 0xffffffff
/** the core's text, also for data that is too short for its tag */
const DECRYPTION_FAILED = 'Decryption failed: AES-GCM decryption failed'
/** How much memory a split frame gets on the word of its length bytes. Beyond that it grows with what has arrived. */
const MAX_UNSEEN_FRAME = 64 * 1024

let cachedNodeGcmSupport: boolean | undefined

const probeNodeGcm = (): boolean => {
	try {
		const key = createSecretKey(Buffer.alloc(32))
		const iv = Buffer.alloc(IV_LENGTH)
		const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: GCM_TAG_LEN })
		const ct = cipher.update(Buffer.from([1, 2, 3]))
		const tail = cipher.final()
		const tag = cipher.getAuthTag()
		if (ct.length !== 3 || tail.length !== 0 || tag.length !== GCM_TAG_LEN) {
			return false
		}

		const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: GCM_TAG_LEN })
		decipher.setAuthTag(tag)
		const pt = decipher.update(ct)
		const decTail = decipher.final()
		return pt.length === 3 && decTail.length === 0 && pt[0] === 1 && pt[1] === 2 && pt[2] === 3
	} catch {
		return false
	}
}

/**
 * Whether Node encrypts and decrypts the frames after the handshake. Otherwise the core does it in WASM, as when Node was
 * built without AES-GCM or when `BAILEYS_CORE_NOISE_BACKEND` is `wasm`.
 */
export const shouldUseNodeNoiseTransport = (): boolean => {
	if (process.env.BAILEYS_CORE_NOISE_BACKEND?.toLowerCase() === 'wasm') {
		return false
	}

	return (cachedNodeGcmSupport ??= probeNodeGcm())
}

/**
 * Reads what a caller without types passes, as the core does: each element is one byte. An empty array is copied too,
 * because `set` throws when its memory was transferred away.
 */
export const asBytes = (data: ArrayLike<number>): Uint8Array => {
	if (data instanceof Uint8Array && data.length) {
		return data
	}

	const bytes = new Uint8Array(data.length)
	bytes.set(data)
	return bytes
}

/**
 * Splits the received bytes into frames: 3 bytes with the length, then the frame.
 *
 * A frame that arrives in one chunk is handed out as a view of that chunk. Only a frame that is split over chunks is
 * copied, once, into a buffer of its own. So nothing it hands out is written to again, a chunk with many frames is never
 * moved, and a connection that waits for its next frame holds no buffer.
 */
export class FrameCodec {
	private chunk: Uint8Array = EMPTY_BYTES
	private offset = 0
	/** whether the caller can no longer change the bytes in `chunk` and `later` */
	private isDetached = true
	/** chunks that arrived before the frames of the ones before them were read */
	private readonly later: Uint8Array[] = []
	/** how many bytes of the split frame are there, its 3 length bytes included */
	private splitBytes = 0
	private splitLength = 0
	private split: Uint8Array = EMPTY_BYTES

	feed(data: Uint8Array): void {
		data = asBytes(data)
		if (data.length === 0) {
			return
		}

		this.isDetached = false
		if (this.offset === this.chunk.length && !this.later.length) {
			this.chunk = data
			this.offset = 0
		} else {
			this.later.push(data)
		}
	}

	/** Copies what is not read yet, so that the caller can use the memory of its chunks again. */
	detach(): void {
		if (this.isDetached) {
			return
		}

		this.isDetached = true
		if (this.offset === this.chunk.length && !this.later.length) {
			return
		}

		this.chunk = Buffer.concat([this.chunk.subarray(this.offset), ...this.later])
		this.offset = 0
		this.later.length = 0
	}

	/** Goes on to the next chunk when this one is read. Returns `false` when there is none. */
	private hasBytes(): boolean {
		if (this.offset < this.chunk.length) {
			return true
		}

		this.offset = 0
		this.chunk = this.later.shift() ?? EMPTY_BYTES
		return this.chunk.length > 0
	}

	nextFrame(): Uint8Array | undefined {
		if (!this.hasBytes()) {
			return undefined
		}

		if (this.splitBytes === 0) {
			const { chunk, offset } = this
			const available = chunk.length - offset
			if (available >= 3) {
				const end = offset + 3 + ((chunk[offset]! << 16) | (chunk[offset + 1]! << 8) | chunk[offset + 2]!)
				if (end <= chunk.length) {
					this.offset = end
					if (end === chunk.length) {
						this.chunk = EMPTY_BYTES
						this.offset = 0
					}

					return chunk.subarray(offset + 3, end)
				}
			}
		}

		return this.readSplitFrame()
	}

	private readSplitFrame(): Uint8Array | undefined {
		while (this.hasBytes()) {
			if (this.splitBytes < 3) {
				this.splitLength = (this.splitLength << 8) | this.chunk[this.offset++]!
				this.splitBytes++
				if (this.splitBytes < 3 || this.splitLength > 0) {
					continue
				}
			}

			const have = this.splitBytes - 3
			const count = Math.min(this.splitLength - have, this.chunk.length - this.offset)
			const needed = have + count
			if (needed > this.split.length) {
				const size = Math.max(needed, this.split.length * 2, MAX_UNSEEN_FRAME)
				const grown = Buffer.allocUnsafeSlow(Math.min(this.splitLength, size))
				grown.set(this.split.subarray(0, have), 0)
				this.split = grown
			}

			this.split.set(this.chunk.subarray(this.offset, this.offset + count), have)
			this.offset += count
			this.splitBytes += count
			if (needed === this.splitLength) {
				const frame = this.split.subarray(0, needed)
				this.split = EMPTY_BYTES
				this.splitBytes = 0
				this.splitLength = 0
				if (this.offset === this.chunk.length) {
					this.chunk = EMPTY_BYTES
					this.offset = 0
				}

				return frame
			}
		}

		return undefined
	}
}

/**
 * Encrypts and decrypts the frames after the handshake with AES-256-GCM of `node:crypto`. Each direction numbers its
 * frames from 0, and the number is the nonce, so none may be used twice.
 */
export class NodeNoiseTransport {
	private readonly writeKey: KeyObject
	private readonly readKey: KeyObject
	// written again for each frame; the cipher copies it when it is made
	private readonly writeNonce = Buffer.alloc(IV_LENGTH)
	private readonly readNonce = Buffer.alloc(IV_LENGTH)
	private writeCounter = 0
	private readCounter = 0
	private introHeader: Uint8Array | undefined

	/** `introHeader` goes in front of the first frame. */
	constructor(writeKey: Uint8Array, readKey: Uint8Array, introHeader?: Uint8Array) {
		this.writeKey = createSecretKey(writeKey)
		this.readKey = createSecretKey(readKey)
		this.introHeader = introHeader?.length ? Buffer.from(introHeader) : undefined
	}

	encrypt(data: Uint8Array): Buffer<ArrayBuffer> {
		return this.seal(asBytes(data), 0)
	}

	/** Encrypts `data` and leaves `prefixLength` bytes in front of it for the caller to write. */
	private seal(data: Uint8Array, prefixLength: number): Buffer<ArrayBuffer> {
		if (this.writeCounter >= MAX_NOISE_COUNTER) {
			throw new Error('Noise write counter exhausted')
		}

		this.writeNonce.writeUInt32BE(this.writeCounter++, 8)
		const cipher = createCipheriv('aes-256-gcm', this.writeKey, this.writeNonce)
		const encrypted = cipher.update(data)
		cipher.final()
		const out = Buffer.allocUnsafe(prefixLength + encrypted.length + GCM_TAG_LEN)
		encrypted.copy(out, prefixLength)
		cipher.getAuthTag().copy(out, prefixLength + encrypted.length)
		return out
	}

	decrypt(data: Uint8Array): Buffer {
		data = asBytes(data)
		if (this.readCounter >= MAX_NOISE_COUNTER) {
			throw new Error('Noise read counter exhausted')
		}

		// a damaged frame uses up its number too, as the server counted it
		this.readNonce.writeUInt32BE(this.readCounter++, 8)
		const length = data.length - GCM_TAG_LEN
		if (length < 0) {
			throw new Error(DECRYPTION_FAILED)
		}

		const decipher = createDecipheriv('aes-256-gcm', this.readKey, this.readNonce, { authTagLength: GCM_TAG_LEN })
		decipher.setAuthTag(data.subarray(length))
		const decrypted = decipher.update(data.subarray(0, length))
		try {
			decipher.final()
		} catch {
			decrypted.fill(0)
			throw new Error(DECRYPTION_FAILED)
		}

		return decrypted
	}

	encodeFrame(data: Uint8Array): Buffer<ArrayBuffer> {
		data = asBytes(data)
		// before the frame gets its number: the server would miss a number that was never sent
		const length = data.length + GCM_TAG_LEN
		if (length >= FRAME_MAX_SIZE) {
			throw new Error(`Frame encoding failed: frame is too large (max: ${FRAME_MAX_SIZE}, got: ${length})`)
		}

		const header = this.introHeader ?? EMPTY_BYTES
		const frame = this.seal(data, header.length + 3)
		frame.set(header, 0)
		this.introHeader = undefined
		frame[header.length] = length >>> 16
		frame[header.length + 1] = length >>> 8
		frame[header.length + 2] = length
		return frame
	}
}
