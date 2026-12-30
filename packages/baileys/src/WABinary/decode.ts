import { promisify } from 'util'
import { inflate } from 'zlib'
import * as constants from './constants'
import { jidEncode, type JidServer, WAJIDDomains } from './jid-utils'
import type { BinaryNode, BinaryNodeCodingOptions } from './types'

type Tables = Pick<BinaryNodeCodingOptions, 'DOUBLE_BYTE_TOKENS' | 'SINGLE_BYTE_TOKENS' | 'TAGS'>
type Cursor = { index: number }

const inflatePromise = promisify(inflate)

class NestedJidError extends Error {}

const DEFAULT_TABLES: Tables = {
	DOUBLE_BYTE_TOKENS: constants.DOUBLE_BYTE_TOKENS,
	SINGLE_BYTE_TOKENS: constants.SINGLE_BYTE_TOKENS,
	TAGS: constants.TAGS
}

const next = (buf: Buffer, cur: Cursor): number => {
	const value = buf[cur.index]
	cur.index += 1
	return value!
}

const readByte = (buf: Buffer, cur: Cursor): number => {
	if (cur.index + 1 > buf.length) throw new Error('end of stream')
	return next(buf, cur)
}

const readBytes = (buf: Buffer, cur: Cursor, n: number): Buffer => {
	if (cur.index + n > buf.length) throw new Error('end of stream')
	const value = buf.slice(cur.index, cur.index + n)
	cur.index += n
	return value
}

const readUtf8 = (buf: Buffer, cur: Cursor, n: number) => {
	if (cur.index + n > buf.length) throw new Error('end of stream')
	const start = cur.index
	const end = cur.index + n
	cur.index += n
	return buf.toString('utf-8', start, end)
}

const readInt = (buf: Buffer, cur: Cursor, n: number): number => {
	if (cur.index + n > buf.length) throw new Error('end of stream')
	let val = 0
	for (let i = 0; i < n; i++) {
		val = (val << 8) | next(buf, cur)
	}

	return val >>> 0
}

const readInt20 = (buf: Buffer, cur: Cursor): number => {
	if (cur.index + 3 > buf.length) throw new Error('end of stream')
	return ((next(buf, cur) & 15) << 16) + (next(buf, cur) << 8) + next(buf, cur)
}

const readListSize = (buf: Buffer, cur: Cursor, tag: number, tags: Tables['TAGS']): number => {
	switch (tag) {
		case tags.LIST_EMPTY:
			return 0
		case tags.LIST_8:
			return readByte(buf, cur)
		case tags.LIST_16:
			return readInt(buf, cur, 2)
		default:
			throw new Error('invalid tag for list size: ' + tag)
	}
}

const HEX = new Int8Array([48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 65, 66, 67, 68, 69, 70])
const NIBBLE = new Int8Array([48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 45, 46, 58, -1, -1, 0])

const unpackByte = (tag: number, value: number, tags: Tables['TAGS']): number => {
	if (tag === tags.NIBBLE_8) {
		if (value === 13 || value === 14) throw new Error('invalid nibble: ' + value)
		return NIBBLE[value]!
	}

	if (tag === tags.HEX_8) return HEX[value]!
	throw new Error('unknown tag: ' + tag)
}

const readPacked8 = (buf: Buffer, cur: Cursor, tag: number, tags: Tables['TAGS']): string => {
	const startByte = readByte(buf, cur)
	let value = ''
	for (let i = 0; i < (startByte & 127); i++) {
		const curByte = readByte(buf, cur)
		value += String.fromCharCode(unpackByte(tag, (curByte & 0xf0) >> 4, tags), unpackByte(tag, curByte & 0x0f, tags))
	}

	return startByte & 128 ? value.slice(0, -1) : value
}

const readString = (buf: Buffer, cur: Cursor, tag: number, tables: Tables, allowJid = true): string => {
	const { SINGLE_BYTE_TOKENS, DOUBLE_BYTE_TOKENS, TAGS } = tables
	if (tag >= 1 && tag < SINGLE_BYTE_TOKENS.length) {
		return SINGLE_BYTE_TOKENS[tag] || ''
	}

	switch (tag) {
		case TAGS.DICTIONARY_0:
		case TAGS.DICTIONARY_1:
		case TAGS.DICTIONARY_2:
		case TAGS.DICTIONARY_3: {
			const idx1 = tag - TAGS.DICTIONARY_0
			const idx2 = readByte(buf, cur)
			const dict = DOUBLE_BYTE_TOKENS[idx1]
			if (!dict) throw new Error(`Invalid double token dict (${idx1})`)
			const value = dict[idx2]
			if (typeof value === 'undefined') throw new Error(`Invalid double token (${idx2})`)
			return value
		}

		case TAGS.LIST_EMPTY:
			return ''
		case TAGS.BINARY_8:
			return readUtf8(buf, cur, readByte(buf, cur))
		case TAGS.BINARY_20:
			return readUtf8(buf, cur, readInt20(buf, cur))
		case TAGS.BINARY_32:
			return readUtf8(buf, cur, readInt(buf, cur, 4))

		case TAGS.JID_PAIR: {
			if (!allowJid) throw new NestedJidError('unexpected nested jid tag: ' + tag)
			const i = readString(buf, cur, readByte(buf, cur), tables, false)
			const j = readString(buf, cur, readByte(buf, cur), tables, false)
			if (j) return (i || '') + '@' + j
			throw new Error('invalid jid pair: ' + i + ', ' + j)
		}

		case TAGS.FB_JID: {
			if (!allowJid) throw new NestedJidError('unexpected nested jid tag: ' + tag)
			const user = readString(buf, cur, readByte(buf, cur), tables, false)
			const device = readInt(buf, cur, 2)
			const server = readString(buf, cur, readByte(buf, cur), tables, false)
			return `${user}:${device}@${server}`
		}

		case TAGS.INTEROP_JID: {
			if (!allowJid) throw new NestedJidError('unexpected nested jid tag: ' + tag)
			const user = readString(buf, cur, readByte(buf, cur), tables, false)
			const device = readInt(buf, cur, 2)
			const integrator = readInt(buf, cur, 2)
			let server = 'interop'
			const beforeServer = cur.index
			try {
				server = readString(buf, cur, readByte(buf, cur), tables, false)
			} catch (err) {
				// An omitted server is allowed, but a JID in its place is never a server name.
				if (err instanceof NestedJidError) throw err
				cur.index = beforeServer
			}

			return `${integrator}-${user}:${device}@${server}`
		}

		case TAGS.AD_JID: {
			if (!allowJid) throw new NestedJidError('unexpected nested jid tag: ' + tag)
			const domainType = readByte(buf, cur)
			const device = readByte(buf, cur)
			const user = readString(buf, cur, readByte(buf, cur), tables, false)
			let server: JidServer = 's.whatsapp.net'
			if (domainType === WAJIDDomains.LID) server = 'lid'
			else if (domainType === WAJIDDomains.HOSTED) server = 'hosted'
			else if (domainType === WAJIDDomains.HOSTED_LID) server = 'hosted.lid'
			return jidEncode(user, server, device)
		}

		case TAGS.HEX_8:
		case TAGS.NIBBLE_8:
			return readPacked8(buf, cur, tag, TAGS)
		default:
			throw new Error('invalid string with tag: ' + tag)
	}
}

const decodeNode = (buf: Buffer, opts: Tables, cur: Cursor): BinaryNode => {
	// Only the built-in tables are stable across children; custom opts can use getters that change per node.
	const tables =
		opts === constants
			? DEFAULT_TABLES
			: {
					DOUBLE_BYTE_TOKENS: opts.DOUBLE_BYTE_TOKENS,
					SINGLE_BYTE_TOKENS: opts.SINGLE_BYTE_TOKENS,
					TAGS: opts.TAGS
				}
	const { TAGS } = tables

	const listSize = readListSize(buf, cur, readByte(buf, cur), TAGS)
	const header = readString(buf, cur, readByte(buf, cur), tables)
	if (!listSize || !header.length) {
		throw new Error('invalid node')
	}

	const attrs: BinaryNode['attrs'] = {}
	let data: BinaryNode['content']

	const attributesLength = (listSize - 1) >> 1
	for (let i = 0; i < attributesLength; i++) {
		const key = readString(buf, cur, readByte(buf, cur), tables)
		const value = readString(buf, cur, readByte(buf, cur), tables)
		attrs[key] = value
	}

	if (listSize % 2 === 0) {
		const tag = readByte(buf, cur)
		if (tag === TAGS.LIST_EMPTY || tag === TAGS.LIST_8 || tag === TAGS.LIST_16) {
			const size = readListSize(buf, cur, tag, TAGS)
			const items: BinaryNode[] = []
			for (let i = 0; i < size; i++) {
				items.push(decodeNode(buf, opts, cur))
			}

			data = items
		} else if (tag === TAGS.BINARY_8) {
			data = readBytes(buf, cur, readByte(buf, cur))
		} else if (tag === TAGS.BINARY_20) {
			data = readBytes(buf, cur, readInt20(buf, cur))
		} else if (tag === TAGS.BINARY_32) {
			data = readBytes(buf, cur, readInt(buf, cur, 4))
		} else {
			data = readString(buf, cur, tag, tables)
		}
	}

	return {
		tag: header,
		attrs,
		content: data
	}
}

/**
 * Removes the first byte of a frame, and decompresses the rest if that byte says so.
 *
 * @param buffer - the frame
 * @returns the bytes of the node
 */
export const decompressingIfRequired = async (buffer: Buffer) => {
	if (2 & buffer.readUInt8()) {
		buffer = await inflatePromise(buffer.slice(1))
	} else {
		// nodes with no compression have a 0x00 prefix, we remove that
		buffer = buffer.slice(1)
	}

	return buffer
}

/**
 * Turns bytes that aren't compressed into a node.
 *
 * @param buffer - the bytes
 * @param opts - the tables to use
 * @param indexRef - where to start. Moves to the end of the node
 * @returns the node
 * @throws `Error` if the bytes end too early or are invalid
 */
export const decodeDecompressedBinaryNode = (
	buffer: Buffer,
	opts: Pick<BinaryNodeCodingOptions, 'DOUBLE_BYTE_TOKENS' | 'SINGLE_BYTE_TOKENS' | 'TAGS'>,
	indexRef: { index: number } = { index: 0 }
): BinaryNode => decodeNode(buffer, opts, indexRef)

/**
 * Turns a frame from WhatsApp into a node.
 *
 * @param buff - the frame, decrypted
 * @returns the node
 */
export const decodeBinaryNode = async (buff: Buffer): Promise<BinaryNode> => {
	const decompBuff = await decompressingIfRequired(buff)
	return decodeNode(decompBuff, constants, { index: 0 })
}
