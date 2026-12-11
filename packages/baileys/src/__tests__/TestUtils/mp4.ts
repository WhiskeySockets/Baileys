// Builds minimal MP4 files box by box, with only the fields the metadata reader looks at filled in

export const mp4Box = (type: string, ...children: Buffer[]) => {
	const payload = Buffer.concat(children)
	const header = Buffer.alloc(8)
	header.writeUInt32BE(8 + payload.length, 0)
	header.write(type, 4, 'latin1')
	return Buffer.concat([header, payload])
}

/** a box whose size is written in the 64-bit largesize field */
export const mp4LargeBox = (type: string, payload: Buffer) => {
	const header = Buffer.alloc(16)
	header.writeUInt32BE(1, 0)
	header.write(type, 4, 'latin1')
	header.writeBigUInt64BE(BigInt(16 + payload.length), 8)
	return Buffer.concat([header, payload])
}

export const mvhd = ({
	timescale,
	duration,
	version = 0
}: {
	timescale: number
	duration: number
	/** 0 or 1 pick the layout; any other value is written with the v0 layout */
	version?: number
}) => {
	const data = Buffer.alloc(version === 1 ? 112 : 100)
	data[0] = version
	if (version === 1) {
		data.writeUInt32BE(timescale, 20)
		data.writeBigUInt64BE(BigInt(duration), 24)
	} else {
		data.writeUInt32BE(timescale, 12)
		data.writeUInt32BE(duration, 16)
	}

	return mp4Box('mvhd', data)
}

const IDENTITY_MATRIX = [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000]
export const ROTATE_90_MATRIX = [0, 0x10000, 0, -0x10000, 0, 0, 0, 0, 0x40000000]

export const tkhd = ({
	width,
	height,
	version = 0,
	matrix = IDENTITY_MATRIX
}: {
	width: number
	height: number
	/** 0 or 1 pick the layout; any other value is written with the v0 layout */
	version?: number
	matrix?: number[]
}) => {
	const data = Buffer.alloc(version === 1 ? 96 : 84)
	data[0] = version
	const matrixOffset = version === 1 ? 52 : 40
	matrix.forEach((value, i) => data.writeInt32BE(value, matrixOffset + i * 4))
	data.writeUInt32BE(width * 0x10000, matrixOffset + 36)
	data.writeUInt32BE(height * 0x10000, matrixOffset + 40)
	return mp4Box('tkhd', data)
}

export const hdlr = (handlerType: 'vide' | 'soun') => {
	const data = Buffer.alloc(25)
	data.write(handlerType, 8, 'latin1')
	return mp4Box('hdlr', data)
}

export const trak = (header: Buffer, handlerType: 'vide' | 'soun') =>
	mp4Box('trak', header, mp4Box('mdia', hdlr(handlerType)))

export const ftyp = () => mp4Box('ftyp', Buffer.from('isom\0\0\x02\0isomiso2avc1mp41', 'latin1'))
