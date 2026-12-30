/** PCM format at the package boundary: signed 16-bit little-endian, mono, 16 kHz. */
export const SAMPLE_RATE = 16_000
/** One engine frame: 60 ms. */
export const FRAME_SAMPLES = 960
export const FRAME_MS = 60
export const FRAME_BYTES = FRAME_SAMPLES * 2

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1
const SCALE_SQ = 32768 * 32768

/** Root mean square of a frame, 0..1. */
export function frameLevel(frame: Int16Array): number {
	const len = frame.length
	if (len === 0) return 0
	let sum = 0
	for (let i = 0; i < len; i++) {
		const s = frame[i]!
		sum += s * s
	}

	return Math.sqrt(sum / len) / 32768
}

/** @internal True when `frameLevel(frame) >= threshold`, without taking a square root. */
export function isFrameLoud(frame: Int16Array, threshold: number): boolean {
	const len = frame.length
	if (len === 0) return threshold <= 0
	const limit = threshold * threshold * SCALE_SQ * len
	let sum = 0
	for (let i = 0; i < len; i++) {
		const s = frame[i]!
		sum += s * s
	}

	return sum >= limit
}

/** Splits a byte stream of s16le PCM into exact 960-sample frames. */
export class FrameSplitter {
	private pending: Buffer = Buffer.alloc(0)

	push(chunk: Buffer): Int16Array[] {
		this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk
		const frames: Int16Array[] = []
		let offset = 0
		const total = this.pending.length
		while (total - offset >= FRAME_BYTES) {
			const frame = new Int16Array(FRAME_SAMPLES)
			if (IS_LITTLE_ENDIAN) {
				new Uint8Array(frame.buffer).set(this.pending.subarray(offset, offset + FRAME_BYTES))
			} else {
				for (let i = 0; i < FRAME_SAMPLES; i++) frame[i] = this.pending.readInt16LE(offset + i * 2)
			}

			frames.push(frame)
			offset += FRAME_BYTES
		}

		if (offset > 0) {
			this.pending = offset < total ? this.pending.subarray(offset) : Buffer.alloc(0)
		}

		return frames
	}

	/** The remainder, zero-padded to a full frame, or undefined when not even one sample is left. */
	flush(): Int16Array | undefined {
		const len = this.pending.length
		if (len < 2) {
			this.pending = Buffer.alloc(0)
			return undefined
		}

		const evenBytes = len & ~1
		const frame = new Int16Array(FRAME_SAMPLES)
		if (IS_LITTLE_ENDIAN) {
			new Uint8Array(frame.buffer).set(this.pending.subarray(0, evenBytes))
		} else {
			for (let i = 0; i < evenBytes; i += 2) frame[i >> 1] = this.pending.readInt16LE(i)
		}

		this.pending = Buffer.alloc(0)
		return frame
	}
}

export function frameToBuffer(frame: Int16Array): Buffer {
	const byteLength = frame.byteLength
	const out = Buffer.allocUnsafe(byteLength)
	if (IS_LITTLE_ENDIAN) {
		out.set(new Uint8Array(frame.buffer, frame.byteOffset, byteLength))
	} else {
		for (let i = 0; i < frame.length; i++) out.writeInt16LE(frame[i]!, i * 2)
	}

	return out
}
