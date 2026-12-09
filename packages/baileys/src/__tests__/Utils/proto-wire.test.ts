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
})
