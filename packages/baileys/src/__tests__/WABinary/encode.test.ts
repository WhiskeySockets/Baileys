import { type BinaryNode, decodeBinaryNode, encodeBinaryNode } from '../../WABinary'
import { TAGS } from '../../WABinary/constants'

const roundTrip = async (value: string) => {
	const node = { tag: 'iq', attrs: { to: value }, content: undefined }
	const decoded = await decodeBinaryNode(encodeBinaryNode(node))
	return decoded.attrs.to
}

const encodeAttr = (value: string) => [...encodeBinaryNode({ tag: 'iq', attrs: { to: value } })]

describe('encodeBinaryNode string round-trips', () => {
	it.each([
		'user@',
		'a:b:1@lid',
		'x:1_2@lid',
		'x:1.5@lid',
		'x:NaN@lid',
		'x:-0@lid',
		'x@server:1',
		'x@server_name',
		'a@b@c',
		'john_doe@gmail.com',
		'123_1@s.whatsapp.net',
		'123_1:5@s.whatsapp.net',
		'123:@s.whatsapp.net',
		'123:5@g.us',
		'a:b@c',
		'note: 5 @home',
		'123:300@s.whatsapp.net',
		'123:256@s.whatsapp.net',
		'123:4:5@s.whatsapp.net',
		'123:-1@s.whatsapp.net',
		'123:05@s.whatsapp.net',
		'123: 5@s.whatsapp.net',
		'123:1e1@s.whatsapp.net'
	])('preserves %p', async value => {
		expect(await roundTrip(value)).toBe(value)
	})

	it.each([
		'123@s.whatsapp.net',
		'123:5@s.whatsapp.net',
		'123:5@lid',
		'123:5@hosted',
		'123:5@hosted.lid',
		'123:255@s.whatsapp.net',
		'12345@g.us',
		'status@broadcast',
		'@s.whatsapp.net'
	])('round-trips valid JID %p', async value => {
		expect(await roundTrip(value)).toBe(value)
	})
})

describe('encodeBinaryNode JID wire format', () => {
	const hasTag = (bytes: number[], tag: number) => bytes.includes(tag)

	it('uses JID_PAIR for plain JIDs', () => {
		for (const jid of ['123@s.whatsapp.net', '12345@g.us', 'status@broadcast', '@s.whatsapp.net']) {
			const bytes = encodeAttr(jid)
			expect(hasTag(bytes, TAGS.JID_PAIR)).toBe(true)
			expect(hasTag(bytes, TAGS.AD_JID)).toBe(false)
		}
	})

	it.each([
		['123:5@s.whatsapp.net', 0, 5],
		['123:5@lid', 1, 5],
		['123:5@hosted', 128, 5],
		['123:5@hosted.lid', 129, 5],
		['123:0@s.whatsapp.net', 0, 0]
	])('uses AD_JID for %p', (jid, domain, device) => {
		const bytes = encodeAttr(jid)
		const idx = bytes.indexOf(TAGS.AD_JID)
		expect(idx).toBeGreaterThan(-1)
		expect(bytes[idx + 1]).toBe(domain)
		expect(bytes[idx + 2]).toBe(device)
	})

	it('keeps the existing behaviour of sending user:0@s.whatsapp.net as AD_JID', async () => {
		expect(hasTag(encodeAttr('123:0@s.whatsapp.net'), TAGS.AD_JID)).toBe(true)
		expect(await roundTrip('123:0@s.whatsapp.net')).toBe('123@s.whatsapp.net')
	})

	it('falls back to raw strings for non-lossless JIDs', () => {
		for (const jid of ['user@', 'a@b@c', 'john_doe@gmail.com', '123:5@g.us', '123:300@s.whatsapp.net']) {
			const bytes = encodeAttr(jid)
			expect(hasTag(bytes, TAGS.JID_PAIR)).toBe(false)
			expect(hasTag(bytes, TAGS.AD_JID)).toBe(false)
		}
	})
})

describe('encodeBinaryNode non-string attributes', () => {
	it('omits non-string attributes without corrupting list size when content is absent', async () => {
		const node: BinaryNode = {
			tag: 'iq',
			attrs: {
				id: '1',
				count: 42,
				active: true,
				meta: { nested: true },
				empty: null,
				missing: undefined
			} as unknown as BinaryNode['attrs']
		}

		const decoded = await decodeBinaryNode(encodeBinaryNode(node))
		expect(decoded).toEqual({
			tag: 'iq',
			attrs: { id: '1' },
			content: undefined
		})
	})

	it('preserves string content when non-string attributes are skipped', async () => {
		const node: BinaryNode = {
			tag: 'message',
			attrs: {
				id: 'm1',
				retry: 2
			} as unknown as BinaryNode['attrs'],
			content: 'hello'
		}

		const decoded = await decodeBinaryNode(encodeBinaryNode(node))
		expect(decoded).toEqual({
			tag: 'message',
			attrs: { id: 'm1' },
			content: Buffer.from('hello')
		})
	})

	it('preserves child nodes when non-string attributes are skipped', async () => {
		const node: BinaryNode = {
			tag: 'iq',
			attrs: {
				id: '2',
				flag: false
			} as unknown as BinaryNode['attrs'],
			content: [{ tag: 'ping', attrs: {} }]
		}

		const decoded = await decodeBinaryNode(encodeBinaryNode(node))
		expect(decoded).toEqual({
			tag: 'iq',
			attrs: { id: '2' },
			content: [{ tag: 'ping', attrs: {}, content: undefined }]
		})
	})
})
