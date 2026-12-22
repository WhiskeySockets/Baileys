import { DOUBLE_BYTE_TOKENS, SINGLE_BYTE_TOKENS, TAGS } from '../../WABinary/constants'
import { decodeDecompressedBinaryNode } from '../../WABinary/decode'

const opts = { DOUBLE_BYTE_TOKENS, SINGLE_BYTE_TOKENS, TAGS }

const binary8 = (str: string) => [TAGS.BINARY_8, str.length, ...Buffer.from(str)]
const binary32 = (length: number, payload: number[] = []) => {
	const len = Buffer.alloc(4)
	len.writeUInt32BE(length)
	return [TAGS.BINARY_32, ...len, ...payload]
}

const decode = (bytes: number[], indexRef = { index: 0 }) =>
	decodeDecompressedBinaryNode(Buffer.from(bytes), opts, indexRef)

describe('decodeDecompressedBinaryNode', () => {
	describe('BINARY_32 content', () => {
		it.each([
			['0xffffffff', 0xffffffff],
			['0x80000000', 0x80000000],
			['0x80000001', 0x80000001],
			['0x7fffffff', 0x7fffffff]
		])('throws end of stream for oversized BINARY_32 content length %s', (_label, length) => {
			const payload = [1, 2, 3]
			const bytes = [TAGS.LIST_8, 2, ...binary8('a'), ...binary32(length, payload)]
			const indexRef = { index: 0 }

			expect(() => decode(bytes, indexRef)).toThrow('end of stream')
			// header, tag and 4-byte length were consumed; cursor must not rewind
			expect(indexRef.index).toBe(bytes.length - payload.length)
		})

		it('decodes valid BINARY_32 content', () => {
			const payload = [1, 2, 3, 4, 5]
			const node = decode([TAGS.LIST_8, 2, ...binary8('a'), ...binary32(payload.length, payload)])

			expect(node.tag).toBe('a')
			expect(node.attrs).toEqual({})
			expect(node.content).toEqual(Buffer.from(payload))
		})
	})

	describe('BINARY_32 string attribute', () => {
		it.each([
			['0xffffffff', 0xffffffff],
			['0x80000000', 0x80000000],
			['0x7fffffff', 0x7fffffff]
		])('throws end of stream for oversized BINARY_32 attribute length %s', (_label, length) => {
			const payload = [0x61]
			const bytes = [TAGS.LIST_8, 3, ...binary8('a'), ...binary8('k'), ...binary32(length, payload)]
			const indexRef = { index: 0 }

			expect(() => decode(bytes, indexRef)).toThrow('end of stream')
			expect(indexRef.index).toBe(bytes.length - payload.length)
		})

		it('decodes a valid BINARY_32 attribute value', () => {
			const node = decode([TAGS.LIST_8, 3, ...binary8('a'), ...binary8('k'), ...binary32(2, [0x68, 0x69])])

			expect(node.attrs).toEqual({ k: 'hi' })
		})
	})
})
