// Builds minimal audio files, with only the headers the duration reader looks at filled in

// ---------------------------------------------------------------- Ogg

const OGG_CRC_TABLE = Array.from({ length: 256 }, (_, i) => {
	let value = i << 24
	for (let bit = 0; bit < 8; bit++) {
		value = value & 0x80000000 ? (value << 1) ^ 0x04c11db7 : value << 1
	}

	return value >>> 0
})

const oggCrc = (data: Buffer) => {
	let crc = 0
	for (const byte of data) {
		crc = ((crc << 8) ^ OGG_CRC_TABLE[((crc >>> 24) ^ byte) & 0xff]!) >>> 0
	}

	return crc
}

/** one Ogg page holding `payload` as a single packet (or the start of one, if longer than 255 * 254 bytes) */
export const oggPage = ({
	payload,
	granule,
	serial = 0x1234,
	sequence = 0,
	headerType = 0,
	badCrc = false
}: {
	payload: Buffer
	/** -1 means no packet ends on the page */
	granule: number
	serial?: number
	sequence?: number
	headerType?: number
	badCrc?: boolean
}) => {
	const lacing: number[] = []
	let left = payload.length
	while (left >= 255 && lacing.length < 254) {
		lacing.push(255)
		left -= 255
	}

	lacing.push(Math.min(left, 255))
	const header = Buffer.alloc(27 + lacing.length)
	header.write('OggS', 0, 'latin1')
	header[5] = headerType
	header.writeBigInt64LE(BigInt(granule), 6)
	header.writeUInt32LE(serial, 14)
	header.writeUInt32LE(sequence, 18)
	header[26] = lacing.length
	lacing.forEach((value, i) => (header[27 + i] = value))
	const page = Buffer.concat([
		header,
		payload.subarray(
			0,
			lacing.reduce((sum, value) => sum + value, 0)
		)
	])
	page.writeUInt32LE((oggCrc(page) ^ (badCrc ? 1 : 0)) >>> 0, 22)
	return page
}

export const opusHead = (preSkip: number) => {
	const data = Buffer.alloc(19)
	data.write('OpusHead', 0, 'latin1')
	data[8] = 1 // version
	data[9] = 1 // channels
	data.writeUInt16LE(preSkip, 10)
	data.writeUInt32LE(48000, 12) // input sample rate, informational only
	return data
}

export const vorbisIdentification = (sampleRate: number) => {
	const data = Buffer.alloc(30)
	data.write('\x01vorbis', 0, 'latin1')
	data[11] = 2 // channels
	data.writeUInt32LE(sampleRate, 12)
	return data
}

export const speexHead = (sampleRate: number) => {
	const data = Buffer.alloc(80)
	data.write('Speex   ', 0, 'latin1')
	data.writeUInt32LE(sampleRate, 36)
	return data
}

/** a FLAC STREAMINFO block body */
export const flacStreamInfo = (sampleRate: number, totalSamples: number) => {
	const data = Buffer.alloc(34)
	data[10] = (sampleRate >> 12) & 0xff
	data[11] = (sampleRate >> 4) & 0xff
	// low 4 bits of the sample rate, then channels - 1 (1) & bits per sample - 1 (15)
	data[12] = ((sampleRate & 0x0f) << 4) | (1 << 1) | 0
	data[13] = (0x0f << 4) | Math.floor(totalSamples / 0x100000000)
	data.writeUInt32BE(totalSamples % 0x100000000, 14)
	return data
}

export const oggFlacHead = (sampleRate: number) => {
	const blockHeader = Buffer.from([0x80, 0, 0, 34])
	return Buffer.concat([
		Buffer.from('\x7fFLAC\x01\x00\x00\x01fLaC', 'latin1'),
		blockHeader,
		flacStreamInfo(sampleRate, 0)
	])
}

/** an Ogg stream: the identification header page, a page of "audio", then a last page at `lastGranule` */
export const oggFile = (head: Buffer, lastGranule: number, { serial = 0x1234 } = {}) =>
	Buffer.concat([
		oggPage({ payload: head, granule: 0, serial, headerType: 0x02 }),
		oggPage({ payload: Buffer.alloc(300, 1), granule: Math.floor(lastGranule / 2), serial, sequence: 1 }),
		oggPage({ payload: Buffer.alloc(200, 2), granule: lastGranule, serial, sequence: 2, headerType: 0x04 })
	])

export const flacFile = (sampleRate: number, totalSamples: number) =>
	Buffer.concat([
		Buffer.from('fLaC', 'latin1'),
		Buffer.from([0x80, 0, 0, 34]),
		flacStreamInfo(sampleRate, totalSamples),
		Buffer.alloc(64)
	])

// ---------------------------------------------------------------- WAV

export const riffChunk = (id: string, data: Buffer, declaredSize = data.length) => {
	const header = Buffer.alloc(8)
	header.write(id, 0, 'latin1')
	header.writeUInt32LE(declaredSize >>> 0, 4)
	return Buffer.concat([header, data, Buffer.alloc(data.length % 2)])
}

export const wavFmt = ({ sampleRate = 8000, channels = 1, bitsPerSample = 16, byteRate = 0 }) => {
	const data = Buffer.alloc(16)
	data.writeUInt16LE(1, 0) // PCM
	data.writeUInt16LE(channels, 2)
	data.writeUInt32LE(sampleRate, 4)
	data.writeUInt32LE(byteRate || (sampleRate * channels * bitsPerSample) / 8, 8)
	data.writeUInt16LE((channels * bitsPerSample) / 8, 12)
	data.writeUInt16LE(bitsPerSample, 14)
	return riffChunk('fmt ', data)
}

export const wavFile = (...chunks: Buffer[]) => {
	const body = Buffer.concat(chunks)
	const header = Buffer.alloc(12)
	header.write('RIFF', 0, 'latin1')
	header.writeUInt32LE(4 + body.length, 4)
	header.write('WAVE', 8, 'latin1')
	return Buffer.concat([header, body])
}

// ---------------------------------------------------------------- MP3

/** an ID3v2.3 tag with `size` bytes of (zeroed) frames */
export const id3v2 = (size: number) => {
	const header = Buffer.from([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0])
	header[6] = (size >> 21) & 0x7f
	header[7] = (size >> 14) & 0x7f
	header[8] = (size >> 7) & 0x7f
	header[9] = size & 0x7f
	return Buffer.concat([header, Buffer.alloc(size)])
}

/** an MPEG-1 Layer III frame at 128 kbps, 44.1 kHz, stereo: 417 bytes, 1152 samples */
export const mp3Frame = ({ body, bitrateIndex = 9 }: { body?: Buffer; bitrateIndex?: number } = {}) => {
	const frame = Buffer.alloc(417)
	frame[0] = 0xff
	frame[1] = 0xfb // MPEG-1, Layer III, no CRC
	frame[2] = (bitrateIndex << 4) | (0 << 2) // 44.1 kHz, no padding
	frame[3] = 0x00 // stereo
	body?.copy(frame, 4)
	return frame
}

/** the first frame of a VBR file, with a Xing (or Info) header giving the frame count */
export const mp3XingFrame = (frames: number, tag: 'Xing' | 'Info' = 'Xing') => {
	// stereo MPEG-1 side info is 32 bytes
	const body = Buffer.alloc(32 + 12)
	body.write(tag, 32, 'latin1')
	body.writeUInt32BE(0x01, 36)
	body.writeUInt32BE(frames, 40)
	return mp3Frame({ body })
}

export const mp3VbriFrame = (frames: number) => {
	const body = Buffer.alloc(32 + 18)
	body.write('VBRI', 32, 'latin1')
	body.writeUInt32BE(frames, 32 + 14)
	return mp3Frame({ body })
}

// ---------------------------------------------------------------- AAC (ADTS)

export const ADTS_44100 = 4

/** an ADTS frame with `payload` bytes of raw data in `blocks` raw data blocks of 1024 samples */
export const adtsFrame = ({
	sampleRateIndex = ADTS_44100,
	payload = 100,
	blocks = 1,
	declaredLength
}: {
	sampleRateIndex?: number
	payload?: number
	blocks?: number
	declaredLength?: number
} = {}) => {
	const length = declaredLength ?? 7 + payload
	const header = Buffer.alloc(7)
	header[0] = 0xff
	header[1] = 0xf1 // MPEG-4, no CRC
	header[2] = (1 << 6) | (sampleRateIndex << 2) // AAC LC
	header[3] = (2 << 6) | ((length >> 11) & 0x03) // stereo
	header[4] = (length >> 3) & 0xff
	header[5] = ((length & 0x07) << 5) | 0x1f
	header[6] = 0xfc | (blocks - 1)
	return Buffer.concat([header, Buffer.alloc(payload)])
}

// ---------------------------------------------------------------- AMR

/** an AMR-NB file of `frames` frames of 12.2 kbps speech (32 bytes each) */
export const amrNbFile = (frames: number) =>
	Buffer.concat([Buffer.from('#!AMR\n', 'latin1'), ...Array.from({ length: frames }, () => amrFrame(7, 32))])

/** an AMR-WB file of `frames` frames of 23.85 kbps speech (61 bytes each) */
export const amrWbFile = (frames: number) =>
	Buffer.concat([Buffer.from('#!AMR-WB\n', 'latin1'), ...Array.from({ length: frames }, () => amrFrame(8, 61))])

/** one AMR frame of the given frame type & total size */
export const amrFrame = (frameType: number, size: number) => {
	const frame = Buffer.alloc(size)
	frame[0] = (frameType << 3) | 0x04
	return frame
}

// ---------------------------------------------------------------- real files

/** 0.3 s of a voice note made with ffmpeg, 14400 samples at 48 kHz. From alessandropcostabr's WhiskeySockets/Baileys#2648 */
export const FFMPEG_VOICE_NOTE = Buffer.from(
	'T2dnUwACAAAAAAAAAADRF8N4AAAAABrZBg4BE09wdXNIZWFkAQE4AYA+AAAAAABPZ2dTAAAAAAAAAAAAANEXw3gBAAAAKmrtQwE+T3B1c1RhZ3MNAAAATGF2ZjYwLjE2LjEwMAEAAAAdAAAAZW5jb2Rlcj1MYXZjNjAuMzEuMTAyIGxpYm9wdXNPZ2dTAAR4OQAAAAAAANEXw3gCAAAAUo0GDxBiLzIxLi8xLTAwMjIuLyokSIEXHsDRoWZDgg239q4j7Islgr8sDawhc1tUPpJ52sN/lZricaCsK74ObV0ATayeThFrbCi8fN0RQ7+gQn3pcpFMHz7pdrdBDwSaAyb07mD8CBH+/2EY/5Ajv3d2rAQo1IBInh53O+7mvuNvyHbXIFjzC9fw6ufUaPrHjdQjDgbLjeAGbw+dsws+30IlOkCAgEiZnWCUDj3hLRlFoRnFTbrC6nnd6T8Ic1Xu0hyYDGqGrJXNS2R3hgOwqD/azbC5ytzASJlJ0XVde452NkOYBQW4VQTaAE0xhK7t1MmHBp9YC/QuQ1N78inXeL91H0ZnQ9b3YEiZSdF1XXuAZN1ieKhSnbn2yKTRjbmAOrNp6USGmqUEYN1RKRgWVemWJacGz/BImUnRdV18lw6HWGFeNIEH+CyT27cW+9BAla0x3mbR+pWMJv5KkEZjayPz1aufgEiZSdF1XXxkEGZxJLtViHlHZYuNjqfIao5Z8kpf16Sa99bSSpIs+ceI8ApRpx4P7XBImUnSVtVXEC3yyATWY9V4Alm0o0/AtERLdZMYGWgwewOl8YO1vqWP0EDTSN5ImUnRdV17jnZAFEvgN0hb+Muj5oCBmOD4/tpKlBffFwlo699BH+m/FThv38V4r6hImUnRdV17gGT/PK2rwVCTVQx7vMXYv1PB400X3SvkKrp2XwZF3+eV5pVRPE2PREtImUnRdV18Wlr1hHgq8ApDJGi21HenekHDa1xNzJJW6mYssPFSNO6ZjwIDkmgFf9ubqEiZSdF1XXxiA85694XMm4E/NrQkJXE35J6XtC5yt5xv3KOlBGaXj/hdaNsrnBe9B6KASJlJ0lbVXI9iqe8CLSg/h1wcg3LqFJ0Huh0bYwJYDR0nD+bvqmWRbiM3yLxO9EiZSdF1XXuSEHfye17dfIMP6wky9BRLxmDai01yxEgYQPPLYs8LQvvYr8h+FMqASJlJ0XVde4CpWCheJ+Xvv983rkBzzxIXtgo1Xme/uOGTwJfGMSLWfJmASAVzBzhnxH0AtZdPyeuCMN4q/IcCWV97yezvZckiK4I4rUnk',
	'base64'
)

/** 1.31 s of silence made with ffmpeg, 62880 samples at 48 kHz in two pages */
export const FFMPEG_SILENCE = Buffer.from(
	'T2dnUwACAAAAAAAAAAAAAAAAAAAAAEkq9qABE09wdXNIZWFkAQE4AYA+AAAAAABPZ2dTAAAAAAAAAAAAAAAAAAABAAAASZW+VAEuT3B1c1RhZ3MGAAAAZmZtcGVnAQAAABQAAABlbmNvZGVyPUxhdmMgbGlib3B1c09nZ1MAAIC7AAAAAAAAAAAAAAIAAAAKgBc+MgcGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGCAvmOyOrYAgIrLMOxggIrLMOxggIrLMOxggIrLMOxggIrLMOxggIrLMOxggIrLMOxggIrLMOxggIrLMOxggIrLMOxggIrLMOxggIrLMOxggIrLMOxggIrLMOxggIrLMOxggIrLMOxggIrLMOxggIrLMOxggIrLMOxggIrLMOxggIrLMOxggIrLMOxggIrLMOxggIrLMOxggIrLMOxggIrLMOxggIrLMOxggIrLMOxggIrLMOxggIrLMOxggIrLMOxggIrLMOxggIrLMOxggIrLMOxggIrLMOxggIrLMOxggIrLMOxggIrLMOxggIrLMOxggIrLMOxggIrLMOxggIrLMOxggIrLMOxggIrLMOxggIrLMOxggIrLMOxggIrLMOxggIrLMOxggIrLMOxk9nZ1MABNj2AAAAAAAAAAAAAAMAAACdIgUGEAYGBgYGBgYGBgYGBgYGBgYICKyzDsYICKyzDsYICKyzDsYICKyzDsYICKyzDsYICKyzDsYICKyzDsYICKyzDsYICKyzDsYICKyzDsYICKyzDsYICKyzDsYICKyzDsYICKyzDsYICKyzDsYICKyzDsY=',
	'base64'
)
