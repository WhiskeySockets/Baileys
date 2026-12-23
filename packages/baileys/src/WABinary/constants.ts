import { doubleByteTokens, singleByteTokens } from 'protococktail/binary'

/** The bytes that tell what comes next in the binary format. */
export const TAGS = {
	LIST_EMPTY: 0,
	DICTIONARY_0: 236,
	DICTIONARY_1: 237,
	DICTIONARY_2: 238,
	DICTIONARY_3: 239,
	INTEROP_JID: 245,
	FB_JID: 246,
	AD_JID: 247,
	LIST_8: 248,
	LIST_16: 249,
	JID_PAIR: 250,
	HEX_8: 251,
	BINARY_8: 252,
	BINARY_20: 253,
	BINARY_32: 254,
	NIBBLE_8: 255,
	PACKED_MAX: 127
}

/**
 * The WABinary token dictionaries come from WhatsApp Web (WAWapDict) through protococktail, which
 * refreshes them with every client revision.
 */
export const DOUBLE_BYTE_TOKENS = doubleByteTokens

/** Index 0 is the empty list tag, so token `i` of the dictionary is byte `i + 1`. */
export const SINGLE_BYTE_TOKENS: string[] = ['', ...singleByteTokens]

/** Where each common word is in the tables, so it can be written as one or two bytes. */
export const TOKEN_MAP: { [token: string]: { dict?: number; index: number } } = Object.create(null)

for (const [i, SINGLE_BYTE_TOKEN] of SINGLE_BYTE_TOKENS.entries()) {
	TOKEN_MAP[SINGLE_BYTE_TOKEN] = { index: i }
}

for (const [i, DOUBLE_BYTE_TOKEN] of DOUBLE_BYTE_TOKENS.entries()) {
	for (const [j, element] of DOUBLE_BYTE_TOKEN.entries()) {
		TOKEN_MAP[element] = { dict: i, index: j }
	}
}
