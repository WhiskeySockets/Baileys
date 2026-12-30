import { bytesField, encodeVarint, readFields, varintField } from '../../Utils/proto-wire'

describe('proto-wire', () => {
	it('reads varint and length-delimited fields and skips fixed-width ones', () => {
		const bytes = Buffer.concat([
			varintField(1, 300),
			Buffer.from([(2 << 3) | 1, 1, 2, 3, 4, 5, 6, 7, 8]),
			Buffer.from([(3 << 3) | 5, 1, 2, 3, 4]),
			bytesField(4, Buffer.from('hi'))
		])
		const fields = [...readFields(bytes)]
		expect(fields).toEqual([
			{ field: 1, wireType: 0, value: 300 },
			{ field: 4, wireType: 2, value: Buffer.from('hi') }
		])
	})

	it.each([
		['fixed64', Buffer.from([(2 << 3) | 1, 1, 2, 3])],
		['fixed32', Buffer.from([(3 << 3) | 5, 1, 2])],
		['length-delimited', Buffer.from([(4 << 3) | 2, 5, 1])]
	])('rejects a truncated %s field', (_, bytes) => {
		expect(() => [...readFields(bytes)]).toThrow('truncated field')
	})

	it('rejects non-finite varints', () => {
		expect(() => encodeVarint(Infinity)).toThrow()
		expect(() => encodeVarint(NaN)).toThrow()
		expect(encodeVarint(300)).toEqual(Buffer.from([0xac, 0x02]))
	})

	it('encodes and decodes valid high field numbers without 32-bit shift overflow', () => {
		const maxField = 536_870_911 // 2^29 - 1
		const bytes = Buffer.concat([varintField(maxField, 42), bytesField(268_435_456, Buffer.from('ok'))])
		expect([...readFields(bytes)]).toEqual([
			{ field: maxField, wireType: 0, value: 42 },
			{ field: 268_435_456, wireType: 2, value: Buffer.from('ok') }
		])
	})

	it('rejects field number 0 and tags exceeding uint32', () => {
		expect(() => [...readFields(Buffer.from([0x00, 0x01]))]).toThrow('invalid field tag')
		expect(() => [...readFields(Buffer.from([0x02, 0x01, 0x61]))]).toThrow('invalid field tag')
		// 0x1_0000_0000 (2^32) exceeds uint32 tag range
		expect(() => [...readFields(Buffer.from([0x80, 0x80, 0x80, 0x80, 0x10, 0x01]))]).toThrow('invalid field tag')
	})

	it('rejects overflowing 10-byte varints', () => {
		// 10th byte = 0x02 overflows uint64 (bits 63..69)
		const overflow = Buffer.from([0x08, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x02])
		expect(() => [...readFields(overflow)]).toThrow('invalid varint')
		// 10th byte = 0x01 is the maximum valid uint64 varint (2^63)
		const valid = Buffer.from([0x08, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01])
		expect([...readFields(valid)]).toEqual([{ field: 1, wireType: 0, value: 2 ** 63 }])
	})
})
