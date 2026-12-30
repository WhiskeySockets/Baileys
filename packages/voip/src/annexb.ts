/**
 * H.264 Annex-B byte streams: start-code NAL splitting and grouping of NAL units into access units
 * (one coded picture each), as the call engine sends and delivers them.
 */

/** H.264 `nal_unit_type` values this package looks at (ITU-T H.264 table 7-1). */
export enum NalUnitType {
	Slice = 1,
	SliceDataA = 2,
	SliceDataB = 3,
	SliceDataC = 4,
	Idr = 5,
	Sei = 6,
	Sps = 7,
	Pps = 8,
	AccessUnitDelimiter = 9,
	EndOfSequence = 10,
	EndOfStream = 11,
	Filler = 12
}

/** One coded picture. */
export interface AccessUnit {
	/** NAL units without start codes, in stream order. */
	nals: Buffer[]
	/** The access unit as Annex-B, every NAL behind a 4-byte start code. */
	data: Buffer
	/** True when it holds an IDR slice. */
	keyframe: boolean
}

const START_CODE = Buffer.from([0, 0, 1])
const LONG_START_CODE = Buffer.from([0, 0, 0, 1])

export function nalType(nal: Uint8Array): number {
	return (nal[0] ?? 0) & 0x1f
}

function isVcl(type: number): boolean {
	return type >= NalUnitType.Slice && type <= NalUnitType.Idr
}

/**
 * Whether a slice NAL starts a picture: `first_mb_in_slice` is the first ue(v) of the slice header
 * and is 0 exactly when its first bit is 1. Emulation prevention cannot touch the first payload byte.
 */
function isFirstSlice(nal: Uint8Array): boolean {
	return nal.length > 1 && (nal[1]! & 0x80) !== 0
}

/** Drops the zero bytes before a start code: trailing_zero_8bits, or the lead byte of a 4-byte code. */
function trimTrailingZeros(data: Buffer): Buffer {
	let end = data.length
	while (end > 0 && data[end - 1] === 0) end--
	return end === data.length ? data : data.subarray(0, end)
}

/** Splits a complete Annex-B buffer into NAL units (start codes removed). Bytes before the first start code are dropped. */
export function splitNalUnits(data: Uint8Array): Buffer[] {
	const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength)
	const nals: Buffer[] = []
	let start = buffer.indexOf(START_CODE)
	while (start !== -1) {
		const payload = start + 3
		const next = buffer.indexOf(START_CODE, payload)
		const nal = trimTrailingZeros(buffer.subarray(payload, next === -1 ? buffer.length : next))
		if (nal.length) nals.push(nal)
		start = next
	}

	return nals
}

/** Joins NAL units into Annex-B with 4-byte start codes. */
export function joinNalUnits(nals: readonly Uint8Array[]): Buffer {
	const parts: Uint8Array[] = []
	for (const nal of nals) parts.push(LONG_START_CODE, nal)
	return Buffer.concat(parts)
}

export interface AnnexBSplitterOptions {
	/**
	 * Puts the last seen SPS and PPS in front of an IDR access unit that lacks them, so every
	 * keyframe can be decoded on its own. Defaults to true.
	 */
	repeatParameterSets?: boolean
}

/**
 * Streaming Annex-B parser: push arbitrary chunks, get whole access units back.
 *
 * A new access unit starts (H.264 7.4.1.2.3) at an access unit delimiter, SPS, PPS, SEI or
 * NAL types 14 to 18, or at a slice with `first_mb_in_slice == 0`, once the current one holds a
 * slice. Slices of one picture (several per frame with sliced threads) stay together. Pictures in
 * arbitrary slice order are not supported, which Constrained Baseline encoders do not produce.
 */
export class AnnexBSplitter {
	private pending: Buffer = Buffer.alloc(0)
	/** Offset of the current NAL's payload in `pending`, or -1 before the first start code. */
	private nalStart = -1
	private scanFrom = 0
	private current: Buffer[] = []
	private currentHasSlice = false
	private sps: Buffer | undefined
	private pps: Buffer | undefined
	private readonly repeatParameterSets: boolean

	constructor(options: AnnexBSplitterOptions = {}) {
		this.repeatParameterSets = options.repeatParameterSets ?? true
	}

	/** Feeds bytes and returns the access units completed by them. */
	push(chunk: Uint8Array): AccessUnit[] {
		const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
		this.pending = this.pending.length ? Buffer.concat([this.pending, bytes]) : bytes
		const out: AccessUnit[] = []
		for (;;) {
			const code = this.pending.indexOf(START_CODE, this.scanFrom)
			if (code === -1) break
			if (this.nalStart !== -1) {
				const nal = trimTrailingZeros(this.pending.subarray(this.nalStart, code))
				if (nal.length) this.nal(Buffer.from(nal), out)
			}

			this.nalStart = code + 3
			this.scanFrom = this.nalStart
		}

		// The NAL in progress may already show that the current picture is complete: emit it now
		// instead of a NAL later.
		if (this.nalStart !== -1 && this.startsAccessUnit(this.pending.subarray(this.nalStart, this.nalStart + 2))) {
			this.emit(out)
		}

		// Keep only the NAL in progress; a start code may straddle the next chunk, so rescan 2 bytes.
		const keepFrom = this.nalStart === -1 ? Math.max(0, this.pending.length - 2) : this.nalStart
		this.pending = this.pending.subarray(keepFrom)
		if (this.nalStart !== -1) this.nalStart = 0
		this.scanFrom = Math.max(0, this.pending.length - 2)
		return out
	}

	/** Ends the stream: returns the last NAL's access unit, if any, and resets the splitter. */
	flush(): AccessUnit[] {
		const out: AccessUnit[] = []
		if (this.nalStart !== -1) {
			const nal = trimTrailingZeros(this.pending.subarray(this.nalStart))
			if (nal.length) this.nal(Buffer.from(nal), out)
		}

		this.emit(out)
		this.pending = Buffer.alloc(0)
		this.nalStart = -1
		this.scanFrom = 0
		// The next stream must not get this one's parameter sets in front of its IDRs.
		this.sps = undefined
		this.pps = undefined
		return out
	}

	/**
	 * Whether a NAL whose first bytes are `head` begins a new access unit after the current one. A
	 * slice needs two bytes to tell; with fewer it is undecided.
	 */
	private startsAccessUnit(head: Uint8Array): boolean | undefined {
		if (!this.currentHasSlice || !head.length) return false
		const type = nalType(head)
		if (type === NalUnitType.Slice || type === NalUnitType.SliceDataA || type === NalUnitType.Idr) {
			return head.length > 1 ? isFirstSlice(head) : undefined
		}

		return (
			type === NalUnitType.AccessUnitDelimiter ||
			type === NalUnitType.Sps ||
			type === NalUnitType.Pps ||
			type === NalUnitType.Sei ||
			(type >= 14 && type <= 18)
		)
	}

	private nal(nal: Buffer, out: AccessUnit[]): void {
		const type = nalType(nal)
		if (this.startsAccessUnit(nal)) this.emit(out)

		if (type === NalUnitType.Sps) this.sps = nal
		else if (type === NalUnitType.Pps) this.pps = nal
		if (isVcl(type)) this.currentHasSlice = true
		this.current.push(nal)
	}

	private emit(out: AccessUnit[]): void {
		if (!this.current.length) return
		let nals = this.current
		this.current = []
		this.currentHasSlice = false

		const types = nals.map(nalType)
		const keyframe = types.includes(NalUnitType.Idr)
		if (keyframe && this.repeatParameterSets && this.sps && this.pps) {
			const missing: Buffer[] = []
			if (!types.includes(NalUnitType.Sps)) missing.push(this.sps)
			if (!types.includes(NalUnitType.Pps)) missing.push(this.pps)
			if (missing.length) {
				const at = types[0] === NalUnitType.AccessUnitDelimiter ? 1 : 0
				nals = [...nals.slice(0, at), ...missing, ...nals.slice(at)]
			}
		}

		out.push({ nals, data: joinNalUnits(nals), keyframe })
	}
}

/** Splits a complete Annex-B buffer into access units. */
export function splitAccessUnits(data: Uint8Array, options?: AnnexBSplitterOptions): AccessUnit[] {
	const splitter = new AnnexBSplitter(options)
	return [...splitter.push(data), ...splitter.flush()]
}

/** Profile, constraint flags and level from an SPS, as in an `avc1.PPCCLL` codec string. */
export function spsCodec(sps: Uint8Array): { profile: number; constraints: number; level: number; codec: string } {
	if (nalType(sps) !== NalUnitType.Sps || sps.length < 4) throw new Error('Not an SPS NAL unit')
	const [profile, constraints, level] = [sps[1]!, sps[2]!, sps[3]!]
	const hex = (byte: number) => byte.toString(16).toUpperCase().padStart(2, '0')
	return { profile, constraints, level, codec: `avc1.${hex(profile)}${hex(constraints)}${hex(level)}` }
}
