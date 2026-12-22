/** PCM format at the package boundary: signed 16-bit little-endian, mono, 16 kHz. */
export const SAMPLE_RATE = 16_000
/** One engine frame: 60 ms. */
export const FRAME_SAMPLES = 960
export const FRAME_MS = 60
export const FRAME_BYTES = FRAME_SAMPLES * 2

/** Root mean square of a frame, 0..1. */
export function frameLevel(frame: Int16Array): number {
	let sum = 0
	for (const sample of frame) sum += sample * sample
	return Math.sqrt(sum / Math.max(1, frame.length)) / 32768
}

/** Splits a byte stream of s16le PCM into exact 960-sample frames. */
export class FrameSplitter {
	private pending: Buffer = Buffer.alloc(0)

	push(chunk: Buffer): Int16Array[] {
		this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk
		const frames: Int16Array[] = []
		while (this.pending.length >= FRAME_BYTES) {
			const bytes = this.pending.subarray(0, FRAME_BYTES)
			const frame = new Int16Array(FRAME_SAMPLES)
			for (let i = 0; i < FRAME_SAMPLES; i++) frame[i] = bytes.readInt16LE(i * 2)
			frames.push(frame)
			this.pending = this.pending.subarray(FRAME_BYTES)
		}
		return frames
	}

	/** The remainder, zero-padded to a full frame, or undefined when not even one sample is left. */
	flush(): Int16Array | undefined {
		if (this.pending.length < 2) {
			this.pending = Buffer.alloc(0)
			return undefined
		}

		const frame = new Int16Array(FRAME_SAMPLES)
		for (let i = 0; i + 1 < this.pending.length; i += 2) frame[i / 2] = this.pending.readInt16LE(i)
		this.pending = Buffer.alloc(0)
		return frame
	}
}

export function frameToBuffer(frame: Int16Array): Buffer {
	const out = Buffer.alloc(frame.length * 2)
	for (let i = 0; i < frame.length; i++) out.writeInt16LE(frame[i]!, i * 2)
	return out
}
