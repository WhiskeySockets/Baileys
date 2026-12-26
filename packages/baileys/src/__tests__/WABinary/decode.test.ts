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

	describe('JID decoding', () => {
		it('decodes valid JID_PAIR, AD_JID, FB_JID, and INTEROP_JID attributes', () => {
			const jidPair = decode([
				TAGS.LIST_8,
				3,
				...binary8('a'),
				...binary8('from'),
				TAGS.JID_PAIR,
				...binary8('12345'),
				...binary8('s.whatsapp.net')
			])
			expect(jidPair.attrs.from).toBe('12345@s.whatsapp.net')

			const serverOnlyPair = decode([
				TAGS.LIST_8,
				3,
				...binary8('a'),
				...binary8('from'),
				TAGS.JID_PAIR,
				TAGS.LIST_EMPTY,
				...binary8('s.whatsapp.net')
			])
			expect(serverOnlyPair.attrs.from).toBe('@s.whatsapp.net')

			const adJid = decode([
				TAGS.LIST_8,
				3,
				...binary8('a'),
				...binary8('from'),
				TAGS.AD_JID,
				0,
				2,
				...binary8('12345')
			])
			expect(adJid.attrs.from).toBe('12345:2@s.whatsapp.net')

			const fbJid = decode([
				TAGS.LIST_8,
				3,
				...binary8('a'),
				...binary8('from'),
				TAGS.FB_JID,
				...binary8('alice'),
				0,
				1,
				...binary8('msgr')
			])
			expect(fbJid.attrs.from).toBe('alice:1@msgr')

			const interopJid = decode([
				TAGS.LIST_8,
				3,
				...binary8('a'),
				...binary8('from'),
				TAGS.INTEROP_JID,
				...binary8('bob'),
				0,
				1,
				0,
				2,
				...binary8('interop')
			])
			expect(interopJid.attrs.from).toBe('2-bob:1@interop')
		})

		it.each([
			[
				'JID_PAIR in JID_PAIR user',
				[TAGS.JID_PAIR, TAGS.JID_PAIR, ...binary8('u'), ...binary8('s1'), ...binary8('s2')]
			],
			[
				'JID_PAIR in JID_PAIR server',
				[TAGS.JID_PAIR, ...binary8('u'), TAGS.JID_PAIR, ...binary8('u2'), ...binary8('s2')]
			],
			['AD_JID in AD_JID user', [TAGS.AD_JID, 0, 0, TAGS.AD_JID, 0, 0, ...binary8('u')]],
			['JID_PAIR in AD_JID user', [TAGS.AD_JID, 0, 0, TAGS.JID_PAIR, ...binary8('u'), ...binary8('s')]],
			[
				'JID_PAIR in FB_JID user',
				[TAGS.FB_JID, TAGS.JID_PAIR, ...binary8('u'), ...binary8('s1'), 0, 1, ...binary8('msgr')]
			],
			[
				'JID_PAIR in FB_JID server',
				[TAGS.FB_JID, ...binary8('u'), 0, 1, TAGS.JID_PAIR, ...binary8('u2'), ...binary8('s2')]
			],
			[
				'JID_PAIR in INTEROP_JID user',
				[TAGS.INTEROP_JID, TAGS.JID_PAIR, ...binary8('u'), ...binary8('s1'), 0, 1, 0, 2, ...binary8('interop')]
			]
		])('rejects nested %s', (_label, attrValue) => {
			const bytes = [TAGS.LIST_8, 3, ...binary8('a'), ...binary8('from'), ...attrValue]

			expect(() => decode(bytes)).toThrow('unexpected nested jid tag')
		})

		it('rejects deeply repeated JID_PAIR tokens without overflowing the call stack', () => {
			const bytes = [TAGS.LIST_8, 3, ...binary8('a'), ...binary8('from'), ...Array(20000).fill(TAGS.JID_PAIR)]

			expect(() => decode(bytes)).toThrow('unexpected nested jid tag')
		})
	})
})
