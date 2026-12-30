import { type BinaryNode, decodeBinaryNode, encodeBinaryNode } from '../../WABinary'
import { TAGS, TOKEN_MAP } from '../../WABinary/constants'
import { encodeWithArray } from '../TestUtils/array-encoder'

const TOKENS = Object.keys(TOKEN_MAP)

/** The same numbers in every run */
const makeRandom = () => {
	let state = 42
	return (limit: number) => {
		state = (Math.imul(state, 1103515245) + 12345) >>> 0
		return (state >>> 8) % limit
	}
}

const makeNodes = (count: number) => {
	const random = makeRandom()
	const pick = <T>(values: T[]) => values[random(values.length)]!
	const chars = (alphabet: string, length: number) => {
		const all = [...alphabet]
		return Array.from({ length }, () => pick(all)).join('')
	}

	const string = (): string =>
		pick([
			() => '',
			() => pick(TOKENS),
			() => 'toString',
			() => chars('0123456789-.', 1 + random(140)),
			() => chars('0123456789ABCDEF', 1 + random(140)),
			() => chars('abcdef0123456789', 1 + random(20)),
			() => chars('aZ é€😀@:_ ', 1 + random(300)),
			() => `${chars('0123456789', 5 + random(12))}@${pick(['s.whatsapp.net', 'lid', 'g.us', 'hosted'])}`,
			() => `${chars('0123456789', 12)}:${random(300)}@${pick(['s.whatsapp.net', 'lid', 'g.us'])}`
		])()
	const bytes = () => Uint8Array.from({ length: pick([0, 1, 33, 255, 256, 5000]) }, () => random(256))
	const node = (depth: number): BinaryNode => ({
		tag: string() || 'iq',
		attrs: Object.fromEntries(Array.from({ length: random(5) }, () => [string(), string()])),
		content: pick<() => BinaryNode['content']>([
			() => undefined,
			string,
			bytes,
			() => (depth ? Array.from({ length: pick([0, 1, 3, 8]) }, () => node(depth - 1)) : [])
		])()
	})
	return Array.from({ length: count }, () => node(3))
}

const bytesNode = (length: number): BinaryNode => ({
	tag: 'enc',
	attrs: { v: '2' },
	content: new Uint8Array(length).fill(7)
})

/** Fails after some of it is written */
const BAD_NODE = {
	tag: 'message',
	attrs: {},
	content: [bytesNode(50), { tag: 'to', attrs: {}, content: 5 }]
} as unknown as BinaryNode

describe('encodeBinaryNode', () => {
	it('writes the same bytes as the encoder before', () => {
		const different = makeNodes(2000).filter(node => !encodeBinaryNode(node).equals(encodeWithArray(node)))

		expect(different).toEqual([])
	})

	it('fails with the same error, and leaves the same bytes in the array of the caller', () => {
		const buffer = [9]
		const before = [9]

		expect(() => encodeBinaryNode(BAD_NODE, undefined, buffer)).toThrow('invalid children for header "to"')
		expect(() => encodeWithArray(BAD_NODE, undefined, before)).toThrow('invalid children for header "to"')

		expect(buffer.length).toBeGreaterThan(50)
		expect(buffer).toEqual(before)
	})

	it.each([0, 1, 255, 256, 4080, 4096, 65_536, (1 << 20) - 1, 1 << 20])('writes %i bytes of content', async length => {
		const node = bytesNode(length)

		const encoded = encodeBinaryNode(node)

		const decoded = await decodeBinaryNode(encoded)
		expect(decoded.attrs).toEqual(node.attrs)
		expect(Buffer.compare(decoded.content as Uint8Array, node.content as Uint8Array)).toBe(0)
	})

	it.each([127, 128, 129, 255, 256, (1 << 20) - 1, 1 << 20])('writes UTF-8 byte lengths around %i', length => {
		for (const content of ['x'.repeat(length), 'x'.repeat(length - 3) + '\ud800']) {
			const node = { tag: 'body', attrs: {}, content }
			const expected = encodeBinaryNode({ ...node, content: Buffer.from(content) })
			expect(encodeBinaryNode(node).equals(expected)).toBe(true)
		}
	})

	it('uses the token table at the time a string is written', () => {
		const node = { tag: 'iq', attrs: {}, content: 'temporary-token' }
		const expected = encodeBinaryNode({ ...node, content: 'message' })
		try {
			TOKEN_MAP['temporary-token'] = TOKEN_MAP.message!
			expect(encodeBinaryNode(node)).toEqual(expected)
		} finally {
			delete TOKEN_MAP['temporary-token']
		}
	})

	it('keeps the original child count when a getter appends another child', () => {
		const child = bytesNode(1)
		const children: BinaryNode[] = [
			{
				...child,
				get tag() {
					if (children.length === 1) children.push(bytesNode(2))
					return child.tag
				}
			}
		]
		const node = { tag: 'list', attrs: {}, content: children }
		expect(encodeBinaryNode(node)).toEqual(encodeBinaryNode({ ...node, content: [child] }))
	})

	it.each(['1-.', 'AB9', 'A.'.repeat(63), 'F'.repeat(127), '-'.repeat(128), 'A'.repeat(129)])(
		'preserves packing and padding for %s',
		content => {
			const node = { tag: 'iq', attrs: {}, content }
			expect(encodeBinaryNode(node)).toEqual(encodeWithArray(node))
		}
	)

	it('writes lists of more than 255 nodes', async () => {
		const node = { tag: 'list', attrs: {}, content: Array.from({ length: 300 }, (_, i) => bytesNode(i)) }

		const { content } = await decodeBinaryNode(encodeBinaryNode(node))

		expect((content as BinaryNode[]).map(child => child.content!.length)).toEqual(node.content.map((_, i) => i))
	})

	it('does not change bytes it returned before', () => {
		const nodes = [bytesNode(40), bytesNode(3000), bytesNode(100_000)]
		const results = nodes.map(node => encodeBinaryNode(node))
		const copies = results.map(result => Buffer.from(result))

		for (let i = 0; i < 50; i++) encodeBinaryNode({ tag: 'iq', attrs: {}, content: new Uint8Array(i * 200).fill(255) })

		expect(results.map((result, i) => result.equals(copies[i]!))).toEqual([true, true, true])
	})

	it('writes in front of and into the array of the caller', () => {
		const node = bytesNode(5000)
		const buffer = [1, 2, 3]

		const encoded = encodeBinaryNode(node, undefined, buffer)

		// a normal call starts with a zero
		expect([...encoded]).toEqual([1, 2, 3, ...encodeBinaryNode(node).subarray(1)])
		expect(buffer).toEqual([...encoded])
	})

	it('can be called while another node is written', () => {
		const inner = bytesNode(6000)
		const expected = encodeBinaryNode(inner)
		let encodedInside: Buffer | undefined
		const outer = {
			tag: 'message',
			attrs: { to: '123@lid' },
			get content() {
				encodedInside = encodeBinaryNode(inner)
				return [bytesNode(20)]
			}
		}

		const encoded = encodeBinaryNode(outer)

		expect(encoded).toEqual(encodeBinaryNode({ tag: 'message', attrs: { to: '123@lid' }, content: [bytesNode(20)] }))
		expect(encodedInside).toEqual(expected)
	})

	it.each([
		['longer', 6],
		['shorter', 1]
	])('writes the real bytes if their length property says %s', (_, length) => {
		const bytes = () => Object.defineProperty(new Uint8Array([1, 2]), 'length', { value: length })
		const node = (content: Uint8Array): BinaryNode => ({ tag: 'enc', attrs: {}, content })
		const expected = encodeBinaryNode(node(new Uint8Array([1, 2])))
		// what must not show up in the next node
		encodeBinaryNode(bytesNode(200))

		expect(encodeBinaryNode(node(bytes()))).toEqual(expected)
		expect(encodeBinaryNode(node(bytes()), undefined, [0])).toEqual(expected)
	})

	it('writes only what is left if the content shrinks while its length is written', () => {
		const encode = (encoder: typeof encodeBinaryNode) => {
			const options = { maxByteLength: 100 }
			const memory = new (ArrayBuffer as new (length: number, options: object) => ArrayBuffer)(100, options)
			const tables = {
				TOKEN_MAP,
				TAGS: {
					...TAGS,
					get BINARY_8() {
						;(memory as ArrayBuffer & { resize(length: number): void }).resize(10)
						return TAGS.BINARY_8
					}
				}
			} as unknown as Parameters<typeof encodeBinaryNode>[1]
			return encoder({ tag: 'enc', attrs: {}, content: new Uint8Array(memory) }, tables)
		}

		encodeBinaryNode(bytesNode(200))

		expect(encode(encodeBinaryNode)).toEqual(encode(encodeWithArray))
	})

	it('adds nothing to the array of the caller for a byte that cannot be stored', () => {
		const notANumber = {
			valueOf: () => {
				throw new TypeError('not a number')
			}
		}
		const tables = { TOKEN_MAP, TAGS: { ...TAGS, BINARY_8: notANumber } } as unknown as Parameters<
			typeof encodeBinaryNode
		>[1]
		const buffer: number[] = []
		const before: number[] = []
		encodeBinaryNode({ tag: 'enc', attrs: {}, content: new Uint8Array(200).fill(255) })

		expect(() => encodeBinaryNode(bytesNode(5), tables, buffer)).toThrow('not a number')
		expect(() => encodeWithArray(bytesNode(5), tables, before)).toThrow('not a number')

		expect(buffer).toEqual(before)
	})

	it.each([123456789, {}, () => {}])('rejects a tag that is not a string: %p', tag => {
		const node = { tag, attrs: {} } as unknown as BinaryNode

		expect(() => encodeBinaryNode(node)).toThrow(TypeError)
		expect(() => encodeWithArray(node)).toThrow(TypeError)
	})

	it.each([null, false, 0, ''])('rejects %p as the array of the caller', value => {
		const buffer = value as unknown as number[]

		expect(() => encodeBinaryNode(bytesNode(5), undefined, buffer)).toThrow(TypeError)
		expect(() => encodeWithArray(bytesNode(5), undefined, buffer)).toThrow(TypeError)
	})

	it('works after a node that could not be written', () => {
		const good = bytesNode(100)
		const expected = encodeBinaryNode(good)

		expect(() => encodeBinaryNode(BAD_NODE)).toThrow('invalid children for header "to"')
		expect(encodeBinaryNode(good)).toEqual(expected)
		expect(() => encodeBinaryNode(BAD_NODE, undefined, [])).toThrow()
		expect(encodeBinaryNode(good)).toEqual(expected)
	})
})
