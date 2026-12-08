import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
	AnnexBSplitter,
	joinNalUnits,
	NalUnitType,
	nalType,
	splitAccessUnits,
	splitNalUnits,
	spsCodec
} from '../src/annexb.js'

const SC4 = [0, 0, 0, 1]
const SC3 = [0, 0, 1]

/** A NAL with header byte for `type` (nal_ref_idc 3) and the given payload. */
function nal(type: number, ...payload: number[]): Buffer {
	return Buffer.from([0x60 | type, ...payload])
}

const aud = nal(NalUnitType.AccessUnitDelimiter, 0x10)
const sps = nal(NalUnitType.Sps, 66, 0xc0, 31, 0xda, 0x05)
const pps = nal(NalUnitType.Pps, 0xce, 0x0f, 0xc8)
const sei = nal(NalUnitType.Sei, 0x05, 0xff)
/** A slice whose first_mb_in_slice is 0 (leading bit 1), and a continuation slice (first_mb > 0). */
const idr = (tag: number) => nal(NalUnitType.Idr, 0x88, tag)
const idrCont = (tag: number) => nal(NalUnitType.Idr, 0x40, tag)
const p = (tag: number) => nal(NalUnitType.Slice, 0x9a, tag)
const pCont = (tag: number) => nal(NalUnitType.Slice, 0x26, tag)

function stream(...parts: (Buffer | number[])[]): Buffer {
	return Buffer.concat(parts.map(part => (Buffer.isBuffer(part) ? part : Buffer.from(part))))
}

/** Annex-B with 4-byte start codes. */
function annexB(...nals: Buffer[]): Buffer {
	return stream(...nals.flatMap(n => [SC4, n]))
}

function types(nals: Buffer[]): number[] {
	return nals.map(nalType)
}

test('splitNalUnits handles 3- and 4-byte start codes, leading garbage and trailing zeros', () => {
	const data = stream([0xaa, 0xbb], SC4, sps, SC3, pps, [0, 0], SC4, idr(1), [0, 0, 0])
	assert.deepEqual(splitNalUnits(data), [sps, pps, idr(1)])
	assert.deepEqual(splitNalUnits(Buffer.from([1, 2, 3])), [])
	assert.deepEqual(splitNalUnits(Buffer.alloc(0)), [])
	assert.deepEqual(splitNalUnits(stream(SC4, SC4, sps)), [sps])
})

test('splitNalUnits keeps emulation-prevented zero runs inside a NAL', () => {
	const slice = nal(NalUnitType.Slice, 0x9a, 0, 0, 3, 1, 0, 0, 3, 0, 7)
	assert.deepEqual(splitNalUnits(annexB(slice, p(2))), [slice, p(2)])
})

test('joinNalUnits round-trips through splitNalUnits', () => {
	const nals = [aud, sps, pps, idr(1)]
	const joined = joinNalUnits(nals)
	assert.deepEqual(joined.subarray(0, 4), Buffer.from(SC4))
	assert.deepEqual(splitNalUnits(joined), nals)
})

test('groups NALs into access units at AUDs and marks IDRs', () => {
	const aus = splitAccessUnits(annexB(aud, sps, pps, idr(1), aud, p(2), aud, p(3)))
	assert.equal(aus.length, 3)
	assert.deepEqual(
		aus.map(au => types(au.nals)),
		[
			[9, 7, 8, 5],
			[9, 1],
			[9, 1]
		]
	)
	assert.deepEqual(
		aus.map(au => au.keyframe),
		[true, false, false]
	)
	assert.deepEqual(aus[0]!.data, joinNalUnits(aus[0]!.nals))
})

test('without AUDs, a slice with first_mb_in_slice == 0 starts a picture and continuation slices stay', () => {
	const aus = splitAccessUnits(annexB(sps, pps, idr(1), idrCont(2), idrCont(3), p(4), pCont(5), p(6)))
	assert.deepEqual(
		aus.map(au => types(au.nals)),
		[[7, 8, 5, 5, 5], [1, 1], [1]]
	)
	assert.deepEqual(aus[0]!.nals.slice(2), [idr(1), idrCont(2), idrCont(3)])
})

test('SPS, PPS and SEI after a slice start the next access unit', () => {
	const aus = splitAccessUnits(annexB(sps, pps, idr(1), p(2), sei, p(3), sps, pps, idr(4)))
	assert.deepEqual(
		aus.map(au => types(au.nals)),
		[[7, 8, 5], [1], [6, 1], [7, 8, 5]]
	)
	assert.deepEqual(
		aus.map(au => au.keyframe),
		[true, false, false, true]
	)
})

test('end of sequence stays with the picture before it', () => {
	const eos = nal(NalUnitType.EndOfSequence)
	const aus = splitAccessUnits(annexB(sps, pps, idr(1), eos, sps, pps, idr(2)))
	assert.deepEqual(
		aus.map(au => types(au.nals)),
		[
			[7, 8, 5, 10],
			[7, 8, 5]
		]
	)
})

test('repeats the last SPS and PPS in front of an IDR that lacks them, after its AUD', () => {
	const aus = splitAccessUnits(annexB(aud, sps, pps, idr(1), aud, p(2), aud, idr(3), aud, pps, idr(4)))
	assert.deepEqual(
		aus.map(au => types(au.nals)),
		[[9, 7, 8, 5], [9, 1], [9, 7, 8, 5], [9, 7, 8, 5]]
	)
	assert.deepEqual(aus[2]!.nals, [aud, sps, pps, idr(3)])

	const plain = splitAccessUnits(annexB(sps, pps, idr(1), idr(3)), { repeatParameterSets: false })
	assert.deepEqual(
		plain.map(au => types(au.nals)),
		[[7, 8, 5], [5]]
	)
})

test('uses the latest parameter sets when repeating them', () => {
	const sps2 = nal(NalUnitType.Sps, 66, 0xc0, 31, 0x11)
	const aus = splitAccessUnits(annexB(sps, pps, idr(1), sps2, pps, idr(2), idr(3)))
	assert.deepEqual(aus[2]!.nals, [sps2, pps, idr(3)])
})

test('streaming gives the same units for every chunking, including start codes split across chunks', () => {
	const data = stream([0xff], annexB(aud, sps, pps, idr(1), idrCont(2)), SC3, aud, SC3, p(3), [0], annexB(aud, p(4)))
	const expected = splitAccessUnits(data)
	assert.equal(expected.length, 3)

	for (const size of [1, 2, 3, 4, 5, 7, 11, data.length]) {
		const splitter = new AnnexBSplitter()
		const got = []
		for (let i = 0; i < data.length; i += size) got.push(...splitter.push(data.subarray(i, i + size)))
		// The last unit is only complete once the stream ends.
		assert.equal(got.length, 2, `chunk size ${size}`)
		got.push(...splitter.flush())
		assert.deepEqual(got, expected, `chunk size ${size}`)
	}
})

test('every byte split position of a 4-byte start code is found', () => {
	const data = annexB(sps, pps, idr(1), p(2), p(3))
	for (let cut = 1; cut < data.length; cut++) {
		const splitter = new AnnexBSplitter()
		const got = [...splitter.push(data.subarray(0, cut)), ...splitter.push(data.subarray(cut)), ...splitter.flush()]
		assert.deepEqual(
			got.map(au => types(au.nals)),
			[[7, 8, 5], [1], [1]],
			`cut at ${cut}`
		)
	}
})

test('emits a picture as soon as the next NAL header shows it is complete', () => {
	const splitter = new AnnexBSplitter()
	assert.deepEqual(splitter.push(annexB(sps, pps, idr(1))), [])
	// One byte of a slice header is not enough to know whether it continues the picture.
	assert.deepEqual(splitter.push(Buffer.from([...SC4, 0x61])), [])
	const [first] = splitter.push(Buffer.from([0x9a]))
	assert.deepEqual(
		first && types(first.nals),
		[7, 8, 5]
	)
	// An AUD header alone ends the picture.
	assert.deepEqual(
		splitter.push(Buffer.from([2, ...SC4, 0x69])).map(au => types(au.nals)),
		[[1]]
	)
	assert.deepEqual(splitter.push(Buffer.from([0x10, ...SC4])), [])
	assert.deepEqual(
		splitter.flush().map(au => types(au.nals)),
		[[9]]
	)
})

test('returned NALs do not alias the input buffer', () => {
	const data = annexB(sps, pps, idr(1), p(2))
	const splitter = new AnnexBSplitter()
	const [first] = splitter.push(data)
	data.fill(0)
	assert.deepEqual(first!.nals, [sps, pps, idr(1)])
})

test('flush resets the splitter and an empty stream yields nothing', () => {
	const splitter = new AnnexBSplitter()
	assert.deepEqual(splitter.flush(), [])
	splitter.push(annexB(sps, pps, idr(1)))
	assert.equal(splitter.flush().length, 1)
	assert.deepEqual(splitter.push(annexB(p(9))), [])
	assert.deepEqual(
		splitter.flush().map(au => types(au.nals)),
		[[1]]
	)
})

test('a stream of only parameter sets is one access unit at the end', () => {
	assert.deepEqual(
		splitAccessUnits(annexB(sps, pps)).map(au => types(au.nals)),
		[[7, 8]]
	)
})

test('spsCodec reads profile, constraint flags and level', () => {
	assert.deepEqual(spsCodec(nal(NalUnitType.Sps, 66, 0xe0, 31)), {
		profile: 66,
		constraints: 0xe0,
		level: 31,
		codec: 'avc1.42E01F'
	})
	assert.throws(() => spsCodec(pps), /not an sps/i)
})
