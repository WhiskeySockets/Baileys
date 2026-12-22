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

export const trak = (header: Buffer, handlerType: 'vide' | 'soun', media?: Buffer) =>
	mp4Box('trak', header, mp4Box('mdia', ...(media ? [media] : []), hdlr(handlerType)))

export const ftyp = () => mp4Box('ftyp', Buffer.from('isom\0\0\x02\0isomiso2avc1mp41', 'latin1'))

/** a full box: version, 24-bit flags, then the fields */
export const mp4FullBox = (type: string, version: number, flags: number, ...fields: Buffer[]) => {
	const header = Buffer.alloc(4)
	header.writeUInt32BE(flags & 0xffffff, 0)
	header[0] = version
	return mp4Box(type, header, ...fields)
}

const u32 = (...values: number[]) => {
	const data = Buffer.alloc(values.length * 4)
	values.forEach((value, i) => data.writeUInt32BE(value >>> 0, i * 4))
	return data
}

const u64 = (value: number) => {
	const data = Buffer.alloc(8)
	data.writeBigUInt64BE(BigInt(value))
	return data
}

/** mdhd shares mvhd's layout up to the duration */
export const mdhd = ({
	timescale,
	duration,
	version = 0
}: {
	timescale: number
	duration: number
	version?: number
}) =>
	version === 1
		? mp4FullBox('mdhd', 1, 0, u64(0), u64(0), u32(timescale), u64(duration), u32(0))
		: mp4FullBox('mdhd', 0, 0, u32(0, 0, timescale, duration, 0))

/** an edit list; each entry is [segment duration in the movie's timescale, media time] */
export const elst = (entries: [number, number][], { count = entries.length, version = 0 } = {}) =>
	mp4Box(
		'edts',
		mp4FullBox(
			'elst',
			version,
			0,
			u32(count),
			...entries.map(([duration, mediaTime]) =>
				version === 1
					? Buffer.concat([u64(duration), u64(mediaTime < 0 ? 0 : mediaTime), u32(0x10000)])
					: u32(duration, mediaTime, 0x10000)
			)
		)
	)

/** a track header carrying only the track ID */
export const trackIdTkhd = (trackId: number) => mp4FullBox('tkhd', 0, 0, u32(0, 0, trackId, 0, 0))

/** an audio track: tkhd, optional edit list, then mdia with mdhd & a 'soun' handler */
export const soundTrak = ({ trackId = 1, media, edits }: { trackId?: number; media?: Buffer; edits?: Buffer }) =>
	mp4Box(
		'trak',
		trackIdTkhd(trackId),
		...(edits ? [edits] : []),
		mp4Box('mdia', ...(media ? [media] : []), hdlr('soun'))
	)

/** the declared length of a fragmented movie */
export const mehd = (duration: number) => mp4FullBox('mehd', 0, 0, u32(duration))

export const trex = (trackId: number, defaultSampleDuration: number) =>
	mp4FullBox('trex', 0, 0, u32(trackId, 1, defaultSampleDuration, 0, 0))

/** a movie fragment of one track; `durations` gives each sample's duration, else `count` samples use the default */
export const moof = ({
	trackId = 1,
	defaultDuration,
	durations,
	count = durations?.length ?? 0,
	declaredCount = count,
	start
}: {
	trackId?: number
	defaultDuration?: number
	durations?: number[]
	count?: number
	declaredCount?: number
	/** when the fragment plays, in the track's timescale */
	start?: number
}) => {
	const tfhd =
		defaultDuration === undefined
			? mp4FullBox('tfhd', 0, 0x020000, u32(trackId))
			: mp4FullBox('tfhd', 0, 0x020008, u32(trackId, defaultDuration))
	const trun = durations
		? mp4FullBox('trun', 0, 0x000100, u32(declaredCount), u32(...durations))
		: mp4FullBox('trun', 0, 0, u32(declaredCount))
	return mp4Box(
		'moof',
		mp4FullBox('mfhd', 0, 0, u32(1)),
		mp4Box('traf', tfhd, ...(start === undefined ? [] : [mp4FullBox('tfdt', 1, 0, u64(start))]), trun)
	)
}
