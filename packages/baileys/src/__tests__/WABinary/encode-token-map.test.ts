import { decodeBinaryNode, encodeBinaryNode } from '../../WABinary'
import { TAGS, TOKEN_MAP } from '../../WABinary/constants'

describe('encodeBinaryNode TOKEN_MAP prototype safety', () => {
	const prototypeKeys = ['constructor', 'toString', 'valueOf', 'hasOwnProperty', 'toLocaleString', '__proto__']

	it('does not expose Object.prototype properties on TOKEN_MAP', () => {
		for (const key of prototypeKeys) {
			expect(TOKEN_MAP[key]).toBeUndefined()
		}
	})

	it('round-trips Object.prototype property names in attribute values and string content', async () => {
		for (const key of prototypeKeys) {
			const node = {
				tag: 'iq',
				attrs: { id: '1', name: key },
				content: key
			}
			const encoded = encodeBinaryNode(node)
			const decoded = await decodeBinaryNode(encoded)
			expect(decoded).toEqual({
				tag: 'iq',
				attrs: { id: '1', name: key },
				content: Buffer.from(key, 'utf-8')
			})
		}
	})

	it('round-trips Object.prototype property names as tags and attribute keys', async () => {
		const node = {
			tag: 'constructor',
			attrs: { toString: 'valueOf', hasOwnProperty: 'ok' }
		}
		const encoded = encodeBinaryNode(node)
		const decoded = await decodeBinaryNode(encoded)
		expect(decoded).toEqual(node)
	})

	it('ignores inherited prototype properties when a custom plain-object TOKEN_MAP is provided', async () => {
		const customOpts = {
			TAGS,
			TOKEN_MAP: { iq: { index: 1 } }
		}
		const node = {
			tag: 'iq',
			attrs: { name: 'toString' }
		}
		const encoded = encodeBinaryNode(node, customOpts)
		const decoded = await decodeBinaryNode(encoded)
		expect(decoded.attrs.name).toBe('toString')
	})
})
