/** WABinary token dictionaries from WhatsApp Web (WAWapDict). */

/** Dictionary version, sent in the connection header. */
export declare const dictVersion: number
/** Tokens encoded as one byte. Token `i` is byte `i + 1`; byte 0 is the empty list. */
export declare const singleByteTokens: readonly string[]
/** Four dictionaries of 256 tokens, selected by the tags DICTIONARY_0 to DICTIONARY_3. */
export declare const doubleByteTokens: readonly (readonly string[])[]

declare const data: {
	dictVersion: typeof dictVersion
	singleByteTokens: typeof singleByteTokens
	doubleByteTokens: typeof doubleByteTokens
}
export default data
