import { DOUBLE_BYTE_TOKENS, SINGLE_BYTE_TOKENS, TAGS } from '../../WABinary/constants'
import { decodeBinaryNode, decodeDecompressedBinaryNode } from '../../WABinary/decode'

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

		const interop = [
			TAGS.LIST_8,
			3,
			...binary8('a'),
			...binary8('from'),
			TAGS.INTEROP_JID,
			...binary8('bob'),
			0,
			1,
			0,
			2
		]

		it('keeps the default when the interop server is absent', () => {
			expect(decode(interop).attrs.from).toBe('2-bob:1@interop')
		})

		it.each([TAGS.JID_PAIR, TAGS.AD_JID, TAGS.FB_JID, TAGS.INTEROP_JID])(
			'rejects a nested tag %i in the interop server',
			tag => {
				expect(() => decode([...interop, tag, ...binary8('u'), ...binary8('s')])).toThrow('unexpected nested jid tag')
			}
		)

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

describe('NIBBLE_8 strings', () => {
	// Packs nibble values the way the binary format does: two per byte, high nibble first,
	// and the high bit of the start byte set when the last value is only padding (15)
	const packed = (values: number[]) => {
		const padded = values.length % 2 === 1 ? [...values, 15] : values
		const bytes: number[] = []
		for (let i = 0; i < padded.length; i += 2) {
			bytes.push((padded[i]! << 4) | padded[i + 1]!)
		}

		return [TAGS.NIBBLE_8, (values.length % 2 === 1 ? 0x80 : 0) | bytes.length, ...bytes]
	}

	const decodeAttr = (values: number[]) =>
		decode([TAGS.LIST_8, 3, ...binary8('receipt'), ...binary8('id'), ...packed(values)])

	it('decodes digits, "-" and "."', () => {
		expect(decodeAttr([1, 2, 10, 3, 11, 4]).attrs).toEqual({ id: '12-3.4' })
	})

	it('decodes nibble 12 as ":" in an odd-length value', () => {
		// receipt IDs and <participants key> values with a ":0" suffix
		expect(decodeAttr([3, 5, 7, 0, 1, 2, 9, 12, 0]).attrs).toEqual({ id: '3570129:0' })
	})

	it('decodes nibble 12 as ":" in an even-length value', () => {
		expect(decodeAttr([1, 2, 12, 0]).attrs).toEqual({ id: '12:0' })
	})

	it('still rejects nibble values that have no character', () => {
		expect(() => decodeAttr([1, 13])).toThrow('invalid nibble: 13')
	})
})

describe('decoder state', () => {
	it('keeps the caller’s position when a token lookup throws', () => {
		const tokens = [...SINGLE_BYTE_TOKENS]
		Object.defineProperty(tokens, 1, {
			get() {
				throw new Error('token lookup failed')
			}
		})
		const cursor = { index: 1 }
		const frame = Buffer.from([0, TAGS.LIST_8, 1, 1])
		expect(() => decodeDecompressedBinaryNode(frame, { ...opts, SINGLE_BYTE_TOKENS: tokens }, cursor)).toThrow(
			'token lookup failed'
		)
		expect(cursor.index).toBe(frame.length)
	})

	it('does not wrap offsets beyond the end of the frame', () => {
		const cursor = { index: 2 ** 32 }
		expect(() => decode([TAGS.LIST_8, 1, 1], cursor)).toThrow('end of stream')
		expect(cursor.index).toBe(2 ** 32)
	})

	it('reports the first invalid nibble before a later missing byte', () => {
		const cursor = { index: 0 }
		const bytes = [TAGS.LIST_8, 2, 1, TAGS.NIBBLE_8, 0x82, 0x1e]
		expect(() => decode(bytes, cursor)).toThrow('invalid nibble: 14')
		expect(cursor.index).toBe(bytes.length)
	})

	it('keeps binary content as a view of the original frame', () => {
		const frame = Buffer.from([0, TAGS.LIST_8, 2, 1, TAGS.BINARY_8, 2, 7, 8])
		const { content } = decodeDecompressedBinaryNode(frame, opts, { index: 1 })
		frame[6] = 9
		expect(content).toEqual(Buffer.from([9, 8]))
	})

	it('preserves a packed string when an index setter decodes another node', () => {
		let pos = 0
		const cursor = {
			get index() {
				return pos
			},
			set index(value: number) {
				pos = value
				if (pos === 7) {
					decode([TAGS.LIST_8, 2, 1, TAGS.HEX_8, 2, 0xab, 0xcd])
				}
			}
		}
		const bytes = [TAGS.LIST_8, 2, 1, TAGS.NIBBLE_8, 2, 0x12, 0x34]
		expect(decode(bytes, cursor).content).toBe('1234')
		expect(pos).toBe(bytes.length)
	})

	it('defers parsing an uncompressed frame until after the current call', async () => {
		const frame = Buffer.from([0, TAGS.LIST_8, 1, 1])
		const pending = decodeBinaryNode(frame)
		frame[3] = 2
		expect((await pending).tag).toBe(SINGLE_BYTE_TOKENS[2])
	})
})
