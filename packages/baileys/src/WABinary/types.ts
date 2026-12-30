import type * as constants from './constants'
/**
 * A stanza, or a part of one: what WhatsApp and Baileys send each other. Works like an XML element. It is a plain
 * object, so you can save it as it is.
 */
export type BinaryNode = {
	/** The name, such as `message` or `iq`. */
	tag: string
	/** The attributes. */
	attrs: { [key: string]: string }
	/** What is inside: more nodes, text or bytes. */
	content?: BinaryNode[] | string | Uint8Array
}
/** The attributes of a node. */
export type BinaryNodeAttributes = BinaryNode['attrs']
/** What is inside a node. */
export type BinaryNodeData = BinaryNode['content']

/** The tables of the binary format. */
export type BinaryNodeCodingOptions = typeof constants
