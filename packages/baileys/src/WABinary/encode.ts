import * as constants from './constants'
import { type FullJid, jidDecode } from './jid-utils'
import type { BinaryNode, BinaryNodeCodingOptions } from './types'

const AD_JID_SERVERS = new Set(['s.whatsapp.net', 'lid', 'hosted', 'hosted.lid'])

/**
 * Returns the decoded JID only if writing it as JID_PAIR / AD_JID and reading it back
 * yields the exact same string; otherwise undefined (caller falls back to a raw string).
 *
 * Note: `user:0@s.whatsapp.net` is still sent as AD_JID (device 0), which is the same
 * address as `user@s.whatsapp.net` on the wire; the decoder omits `:0`.
 */
const getLosslessJid = (str: string, sepIdx: number): FullJid | undefined => {
	const decoded = jidDecode(str)
	if (!decoded) {
		return undefined
	}

	const { user, server, device } = decoded
	// empty server makes readJidPair throw; extra '@' would nest JID tokens
	if (!server || str.indexOf('@', sepIdx + 1) !== -1) {
		return undefined
	}

	if (device === undefined) {
		// rejects dropped agent suffix ('_x') and dangling/extra ':' parts
		return `${user}@${server}` === str ? decoded : undefined
	}

	if (!AD_JID_SERVERS.has(server) || device > 255 || str[user.length] !== ':') {
		return undefined
	}

	// Only canonical decimal devices survive AD_JID encoding.
	const start = user.length + 1
	if (sepIdx - start > 3 || (sepIdx - start > 1 && str.charCodeAt(start) === 48)) {
		return undefined
	}

	for (let i = start; i < sepIdx; i++) {
		const code = str.charCodeAt(i)
		if (code < 48 || code > 57) {
			return undefined
		}
	}

	return decoded
}

const isAscii = (str: string) => {
	for (let i = 0; i < str.length; i++) {
		if (str.charCodeAt(i) > 127) {
			return false
		}
	}

	return true
}

const isPackable = (str: string, max: number, hex: boolean) => {
	if (str.length > max) {
		return false
	}

	for (let i = 0; i < str.length; i++) {
		const code = str.charCodeAt(i)
		if (code >= 48 && code <= 57) {
			continue
		}

		if (hex ? code < 65 || code > 70 : code !== 45 && code !== 46) {
			return false
		}
	}

	return true
}

type Tables = Pick<BinaryNodeCodingOptions, 'TAGS' | 'TOKEN_MAP'>

const FIRST_SCRATCH_BYTES = 4 * 1024
/** A larger node gets memory of its own, so that one big stanza does not keep its size in memory. */
const MAX_KEPT_SCRATCH_BYTES = 64 * 1024

/**
 * Shared by all sockets that use this copy of the module, in one thread. Undefined while a node is written, and after
 * a node that failed.
 */
let scratch: Buffer | undefined

const typedArrayLength = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'length')!.get!

/** How many bytes there really are. The `length` property can be replaced, and would then show bytes of another node. */
const countBytes = (bytes: Uint8Array): number => typedArrayLength.call(bytes)

// Validated digits, uppercase hex, dash or dot.
const packCode = (code: number) => {
	if (code === 45) return 10
	if (code === 46) return 11
	return code <= 57 ? code - 48 : code - 55
}

/**
 * Scratch memory contains earlier nodes. Advance `length` only after storing the bytes.
 */
class NodeWriter {
	private length = 0

	constructor(
		private memory: Buffer,
		private readonly tables: Tables
	) {}

	/** The bytes so far. They are only valid until the memory is used again, so copy them. */
	get written() {
		return this.memory.subarray(0, this.length)
	}

	/** Exact oversized buffers are never reused. */
	finish(): Buffer {
		if (this.length > MAX_KEPT_SCRATCH_BYTES && this.length === this.memory.length) {
			return this.memory
		}

		const encoded = Buffer.from(this.written)
		this.release()
		return encoded
	}

	/** Lets later nodes use the memory. Don't use the writer after this. */
	release() {
		if (this.memory.length <= MAX_KEPT_SCRATCH_BYTES) {
			scratch = this.memory
		}
	}

	private reserve(count: number) {
		const needed = this.length + count
		if (needed > this.memory.length) {
			const larger = Buffer.allocUnsafeSlow(Math.max(needed, this.memory.length * 2))
			larger.set(this.written)
			this.memory = larger
		}
	}

	pushByte(value: number) {
		if (this.length === this.memory.length) {
			this.reserve(1)
		}

		this.memory[this.length] = value
		this.length++
	}

	private pushInt(value: number, bytes: number) {
		for (let i = bytes - 1; i >= 0; i--) {
			this.pushByte(value >> (i * 8))
		}
	}

	private writeByteLength(length: number) {
		const { TAGS } = this.tables
		if (length >= 4294967296) {
			throw new Error('string too large to encode: ' + length)
		}

		if (length >= 1 << 20) {
			this.pushByte(TAGS.BINARY_32)
			this.pushInt(length, 4) // 32 bit integer
		} else if (length >= 256) {
			this.pushByte(TAGS.BINARY_20)
			this.pushInt(length, 3)
		} else {
			this.pushByte(TAGS.BINARY_8)
			this.pushByte(length)
		}
	}

	private writeBytes(bytes: Uint8Array) {
		this.writeByteLength(countBytes(bytes))
		// a getter in the caller's tables can have changed the content since
		const count = countBytes(bytes)
		this.reserve(count)
		this.memory.set(bytes, this.length)
		this.length += count
	}

	private writeStringRaw(str: string) {
		// Skip the temporary Buffer for short ASCII strings.
		if (str.length <= 128 && isAscii(str)) {
			this.writeByteLength(str.length)
			this.reserve(str.length)
			for (let i = 0; i < str.length; i++) {
				this.memory[this.length + i] = str.charCodeAt(i)
			}

			this.length += str.length
			return
		}

		this.writeBytes(Buffer.from(str, 'utf-8'))
	}

	private writeJid({ domainType, device, user, server }: FullJid) {
		const { TAGS } = this.tables
		if (typeof device !== 'undefined') {
			this.pushByte(TAGS.AD_JID)
			this.pushByte(domainType || 0)
			this.pushByte(device || 0)
			this.writeString(user)
		} else {
			this.pushByte(TAGS.JID_PAIR)
			if (user.length) {
				this.writeString(user)
			} else {
				this.pushByte(TAGS.LIST_EMPTY)
			}

			this.writeString(server)
		}
	}

	private writePackedBytes(str: string, tag: number) {
		const size = Math.ceil(str.length / 2)
		this.pushByte(tag)
		this.pushByte(size | (str.length % 2 ? 128 : 0))
		this.reserve(size)
		let pos = this.length
		for (let i = 0; i < str.length; i += 2) {
			const high = packCode(str.charCodeAt(i))
			const low = i + 1 < str.length ? packCode(str.charCodeAt(i + 1)) : 15
			this.memory[pos++] = (high << 4) | low
		}

		this.length = pos
	}

	private writeString(str?: string) {
		const { TAGS, TOKEN_MAP } = this.tables
		if (str === undefined || str === null) {
			this.pushByte(TAGS.LIST_EMPTY)
			return
		}

		if (str === '') {
			this.writeStringRaw(str)
			return
		}

		const tokenIndex = Object.prototype.hasOwnProperty.call(TOKEN_MAP, str) ? TOKEN_MAP[str] : undefined
		if (tokenIndex) {
			if (typeof tokenIndex.dict === 'number') {
				this.pushByte(TAGS.DICTIONARY_0 + tokenIndex.dict)
			}

			this.pushByte(tokenIndex.index)
		} else if (typeof str !== 'string') {
			// without this, a number or an object counts as an empty string that can be packed
			throw new TypeError('Invalid node: tag must be a string')
		} else if (isPackable(str, TAGS.PACKED_MAX, false)) {
			this.writePackedBytes(str, TAGS.NIBBLE_8)
		} else if (isPackable(str, TAGS.PACKED_MAX, true)) {
			this.writePackedBytes(str, TAGS.HEX_8)
		} else {
			const sepIdx = str.indexOf('@')
			const decodedJid = sepIdx < 0 ? undefined : getLosslessJid(str, sepIdx)
			if (decodedJid) {
				this.writeJid(decodedJid)
			} else {
				this.writeStringRaw(str)
			}
		}
	}

	private writeListStart(listSize: number) {
		const { TAGS } = this.tables
		if (listSize === 0) {
			this.pushByte(TAGS.LIST_EMPTY)
		} else if (listSize < 256) {
			this.pushByte(TAGS.LIST_8)
			this.pushByte(listSize)
		} else {
			this.pushByte(TAGS.LIST_16)
			this.pushInt(listSize, 2)
		}
	}

	writeNode({ tag, attrs, content }: BinaryNode) {
		if (!tag) {
			throw new Error('Invalid node: tag cannot be undefined')
		}

		const validAttributes = Object.keys(attrs || {})
		let count = 0
		for (let i = 0; i < validAttributes.length; i++) {
			const key = validAttributes[i]!
			if (typeof attrs[key] === 'string') {
				validAttributes[count++] = key
			}
		}

		this.writeListStart(2 * count + 1 + (typeof content !== 'undefined' ? 1 : 0))
		this.writeString(tag)

		for (let i = 0; i < count; i++) {
			const key = validAttributes[i]!
			this.writeString(key)
			this.writeString(attrs[key])
		}

		if (typeof content === 'string') {
			this.writeString(content)
		} else if (Buffer.isBuffer(content) || content instanceof Uint8Array) {
			this.writeBytes(content)
		} else if (Array.isArray(content)) {
			const validContent = content.filter(
				item => item && (item.tag || Buffer.isBuffer(item) || item instanceof Uint8Array || typeof item === 'string')
			)
			this.writeListStart(validContent.length)
			for (const item of validContent) {
				this.writeNode(item)
			}
		} else if (typeof content === 'undefined') {
			// do nothing
		} else {
			throw new Error(`invalid children for header "${tag}": ${content} (${typeof content})`)
		}
	}
}

const startWriter = (tables: Tables) => {
	const memory = scratch ?? Buffer.allocUnsafeSlow(FIRST_SCRATCH_BYTES)
	// a getter in the node may encode another node before this one is done
	scratch = undefined
	return new NodeWriter(memory, tables)
}

/** The bytes also have to end up in the caller's array, even those from before an error. */
const encodeInto = (node: BinaryNode, tables: Tables, buffer: number[]) => {
	const writer = startWriter(tables)
	try {
		writer.writeNode(node)
	} finally {
		for (const byte of writer.written) {
			buffer.push(byte)
		}

		writer.release()
	}

	return Buffer.from(buffer)
}

/**
 * Turns a node into bytes.
 *
 * @param node - the node
 * @param opts - the tables to use
 * @param buffer - what to write in front
 * @returns the bytes
 */
export const encodeBinaryNode = (
	node: BinaryNode,
	opts: Pick<BinaryNodeCodingOptions, 'TAGS' | 'TOKEN_MAP'> = constants,
	buffer?: number[]
): Buffer => {
	if (buffer !== undefined) {
		return encodeInto(node, opts, buffer)
	}

	const writer = startWriter(opts)
	writer.pushByte(0)
	writer.writeNode(node)
	return writer.finish()
}
