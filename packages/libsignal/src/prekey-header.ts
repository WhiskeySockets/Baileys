/**
 * Reads the few PreKeySignalMessage fields an operation needs before it runs,
 * so the right pre-keys can be loaded into the snapshot. The core parses and
 * validates the full message itself; anything unreadable here just means no
 * pre-key is loaded and the core reports the real error.
 */
export type PreKeyHeader = {
	preKeyId?: number
	signedPreKeyId?: number
}

const PRE_KEY_ID = 1
const SIGNED_PRE_KEY_ID = 6

export const readPreKeyHeader = (message: Uint8Array): PreKeyHeader => {
	const header: PreKeyHeader = {}
	// Byte 0 is the version tuple; the protobuf follows.
	let offset = 1

	const varint = (): number => {
		let value = 0
		let shift = 0
		for (;;) {
			if (offset >= message.length || shift > 35) throw new RangeError('truncated varint')
			const byte = message[offset++]!
			value += (byte & 0x7f) * 2 ** shift
			if (byte < 0x80) return value
			shift += 7
		}
	}

	try {
		while (offset < message.length) {
			const tag = varint()
			const field = Math.floor(tag / 8)
			switch (tag & 7) {
				case 0: {
					const value = varint()
					if (field === PRE_KEY_ID) header.preKeyId = value >>> 0
					else if (field === SIGNED_PRE_KEY_ID) header.signedPreKeyId = value >>> 0
					break
				}

				case 1:
					offset += 8
					break
				case 2: {
					// Read the length before adding: `offset += varint()` would
					// add it to the offset from before the length prefix.
					const length = varint()
					offset += length
					break
				}
				case 5:
					offset += 4
					break
				default:
					return header
			}
		}
	} catch {
		// A truncated tail leaves whatever was read before it.
	}

	return header
}
