import * as Crypto from 'crypto'
import { createReadStream } from 'fs'
import type { ILogger } from './logger'

const AES_BLOCK_SIZE = 16
const SIDECAR_ENTRY_LENGTH = 10
const STREAMING_CHUNK_SIZE = 65_536
// WA Web (WAProgressiveJpegGetPJpegDetails) rejects progressive JPEGs with fewer than 3 scans
const MIN_PROGRESSIVE_SCANS = 3

const WEBP_HEADER_LENGTH = 30
const WEBP_CHUNK_HEADER_LENGTH = 8
const WEBP_VP8X_SIZE = 10
const WEBP_ANIM_SIZE = 6
const WEBP_ANMF_MIN_SIZE = 16

const startSidecarHmac = (macKey: Uint8Array, previousBlock: Uint8Array) =>
	Crypto.createHmac('sha256', macKey).update(previousBlock)

const finishSidecarHmac = (hmac: Crypto.Hmac) => hmac.digest().subarray(0, SIDECAR_ENTRY_LENGTH)

/**
 * Computes the streaming sidecar for encrypted video and audio uploads.
 * Each 10-byte entry is HMAC-SHA256 over a 64 KiB slice of (iv || ciphertext || mac)
 * plus the 16 bytes that follow it, matching WAWebCryptoCalculateStreamingSidecar.
 */
export const createStreamingSidecar = (macKey: Uint8Array, iv: Uint8Array) => {
	const hashes: Uint8Array[] = []
	const windowSize = STREAMING_CHUNK_SIZE + AES_BLOCK_SIZE
	const overlap = Buffer.allocUnsafe(AES_BLOCK_SIZE)
	let hmac = Crypto.createHmac('sha256', macKey).update(iv)
	let chunkBytes = iv.length

	const update = (buff: Uint8Array) => {
		const buf = Buffer.isBuffer(buff) ? buff : Buffer.from(buff.buffer, buff.byteOffset, buff.byteLength)
		let pos = 0
		while (pos < buf.length) {
			const take = Math.min(windowSize - chunkBytes, buf.length - pos)
			const slice = buf.subarray(pos, pos + take)
			hmac.update(slice)

			const winEnd = chunkBytes + take
			if (winEnd > STREAMING_CHUNK_SIZE) {
				const overlapStart = Math.max(chunkBytes, STREAMING_CHUNK_SIZE)
				slice.copy(overlap, overlapStart - STREAMING_CHUNK_SIZE, overlapStart - chunkBytes, take)
			}

			chunkBytes = winEnd
			pos += take

			if (chunkBytes === windowSize) {
				hashes.push(hmac.digest().subarray(0, SIDECAR_ENTRY_LENGTH))
				hmac = Crypto.createHmac('sha256', macKey).update(overlap)
				chunkBytes = AES_BLOCK_SIZE
			}
		}
	}

	const finalize = () => {
		if (chunkBytes > AES_BLOCK_SIZE) {
			hashes.push(hmac.digest().subarray(0, SIDECAR_ENTRY_LENGTH))
		}

		return hashes.length ? Buffer.concat(hashes) : undefined
	}

	return { update, finalize }
}

/**
 * Finds out from the start of a file whether it plays while it downloads. An MP4 whose index (`moov`) comes after its
 * media (`mdat`) doesn't: with a streaming sidecar, the recipient's app tries anyway and fails to open it. WhatsApp Web
 * never sends one, as it rebuilds each video first. Any other format counts as playable.
 */
export const createStreamableCheck = () => {
	const header = Buffer.allocUnsafe(16)
	let headerBytes = 0
	let skip = 0
	let isFirst = true
	let streamable: boolean | undefined

	const update = (data: Uint8Array) => {
		let pos = 0
		while (streamable === undefined && pos < data.length) {
			if (skip > 0) {
				const skipped = Math.min(skip, data.length - pos)
				skip -= skipped
				pos += skipped
				continue
			}

			header[headerBytes++] = data[pos++]!
			if (headerBytes < 8) {
				continue
			}

			const type = header.toString('latin1', 4, 8)
			if (type === 'moov' || (isFirst && type !== 'ftyp')) {
				streamable = true
			} else if (type === 'mdat') {
				streamable = false
			} else {
				// a size of 1 means that the real one follows as 64 bits
				const size = header.readUInt32BE(0)
				if (size === 1 && headerBytes < 16) {
					continue
				}

				skip = (size === 1 ? Number(header.readBigUInt64BE(8)) : size) - headerBytes
				if (skip < 0) {
					// 0 means up to the end of the file, and anything else is broken
					streamable = true
				}

				headerBytes = 0
				isFirst = false
			}
		}
	}

	return { update, isStreamable: () => streamable ?? true }
}

export type FirstFrameSidecarResult = {
	firstFrameSidecar: Buffer
	firstFrameLength: number
}

const isAnimatedWebpHeader = (header: Buffer) =>
	header.length >= WEBP_HEADER_LENGTH &&
	header.toString('latin1', 0, 4) === 'RIFF' &&
	header.toString('latin1', 8, 12) === 'WEBP' &&
	header.toString('latin1', 12, 16) === 'VP8X' &&
	header.readUInt32LE(16) === WEBP_VP8X_SIZE &&
	(header[20]! & 0x02) !== 0

/**
 * Computes firstFrameLength and firstFrameSidecar for encrypted animated WebP stickers.
 * Walks RIFF chunk headers in O(1) memory so optional chunks (such as ICCP) before ANIM
 * are handled. Matches WAWebWebpParseWebp and WAWebCryptoCalculateFirstFrameSidecar.
 */
export const createFirstFrameSidecar = (macKey: Uint8Array, iv: Uint8Array) => {
	let active = true
	let animated = false
	let animSeen = false
	let pos = 0
	let riffEnd = Number.POSITIVE_INFINITY
	let skip = 0
	let header = Buffer.alloc(0)
	let firstFrameLength: number | undefined
	let target = 0
	let captured = 0
	let hmac: Crypto.Hmac | undefined
	const pendingCipher: Buffer[] = []

	const fail = () => {
		active = false
		pendingCipher.length = 0
	}

	const feedCipher = (buff: Buffer) => {
		if (!active || buff.length === 0) {
			return
		}

		if (!animated) {
			// Animation is decided within the first 30 plaintext bytes, so at most one AES block can queue here.
			pendingCipher.push(buff)
			return
		}

		hmac ??= startSidecarHmac(macKey, iv)
		const limit = firstFrameLength !== undefined ? Math.max(target - captured, 0) : buff.length
		if (limit === 0) {
			return
		}

		const taken = buff.subarray(0, limit)
		hmac.update(taken)
		captured += taken.length
	}

	const parseChunkHeader = () => {
		if (!animated) {
			const declaredEnd = 8 + header.readUInt32LE(4)
			if (!isAnimatedWebpHeader(header) || declaredEnd < pos) {
				fail()
				return
			}

			riffEnd = declaredEnd
			animated = true
			for (const pending of pendingCipher.splice(0)) {
				feedCipher(pending)
			}

			return
		}

		const chunkSize = header.readUInt32LE(4)
		const paddedSize = chunkSize + (chunkSize % 2)
		if (paddedSize > riffEnd - pos) {
			fail()
			return
		}

		const chunkType = header.toString('latin1', 0, 4)
		if (chunkType === 'ANIM') {
			if (animSeen || firstFrameLength !== undefined || chunkSize !== WEBP_ANIM_SIZE) {
				fail()
				return
			}

			animSeen = true
		} else if (chunkType === 'ANMF') {
			if (!animSeen || chunkSize < WEBP_ANMF_MIN_SIZE) {
				fail()
				return
			}

			if (firstFrameLength === undefined) {
				firstFrameLength = pos + paddedSize
				target = Math.ceil(firstFrameLength / AES_BLOCK_SIZE) * AES_BLOCK_SIZE
			}
		}

		skip = paddedSize
	}

	const feedPlaintext = (buff: Buffer) => {
		if (!active) {
			return
		}

		try {
			let index = 0
			while (active && pos < riffEnd && index < buff.length) {
				if (skip > 0) {
					const taken = Math.min(skip, buff.length - index)
					skip -= taken
					index += taken
					pos += taken
					continue
				}

				const needed = animated ? WEBP_CHUNK_HEADER_LENGTH : WEBP_HEADER_LENGTH
				const taken = Math.min(needed - header.length, buff.length - index)
				header = Buffer.concat([header, buff.subarray(index, index + taken)])
				index += taken
				pos += taken
				if (header.length < needed) {
					return
				}

				parseChunkHeader()
				header = Buffer.alloc(0)
			}
		} catch {
			fail()
		}
	}

	const finalize = (fileLength: number): FirstFrameSidecarResult | undefined => {
		if (
			!active ||
			firstFrameLength === undefined ||
			fileLength !== riffEnd ||
			pos !== riffEnd ||
			skip !== 0 ||
			header.length !== 0 ||
			captured !== target ||
			!hmac
		) {
			return undefined
		}

		return {
			firstFrameSidecar: finishSidecarHmac(hmac),
			firstFrameLength
		}
	}

	return { feedPlaintext, feedCipher, finalize }
}

/**
 * Aligns progressive JPEG scan lengths to AES-CBC 16-byte block boundaries over the
 * encrypted file (ciphertext || mac). Matches WAAlignChunkLengthsToMultipleOfAesBlockSize.
 */
export const alignScanLengthsToAesBlocks = (scanLengths: number[], totalEncryptedBytes: number): number[] => {
	const aligned: number[] = []
	let plainSum = 0
	let alignedSum = 0
	let prevAlignedSum = 0

	for (let i = 0; i < scanLengths.length; i++) {
		plainSum += scanLengths[i]!
		if (i === scanLengths.length - 1 && totalEncryptedBytes > 0) {
			if (plainSum > alignedSum) {
				aligned.push(totalEncryptedBytes - alignedSum)
			} else {
				aligned.pop()
				aligned.push(totalEncryptedBytes - prevAlignedSum)
			}

			break
		}

		if (plainSum > alignedSum) {
			const chunkLen = Math.ceil((plainSum - alignedSum) / AES_BLOCK_SIZE) * AES_BLOCK_SIZE
			prevAlignedSum = alignedSum
			aligned.push(chunkLen)
			alignedSum += chunkLen
		}
	}

	return aligned
}

const isProgressiveSof = (marker: number) => marker === 0xc2 || marker === 0xc6 || marker === 0xca || marker === 0xce

const isNonProgressiveSof = (marker: number) =>
	marker === 0xc0 ||
	marker === 0xc1 ||
	marker === 0xc3 ||
	marker === 0xc5 ||
	marker === 0xc7 ||
	marker === 0xc8 ||
	marker === 0xc9 ||
	marker === 0xcb ||
	marker === 0xcd ||
	marker === 0xcf

export type ScansSidecarResult = {
	scansSidecar: Buffer
	scanLengths: number[]
}

/**
 * Parses progressive JPEG scan boundaries in O(1) memory while plaintext streams past,
 * then streams the completed encrypted file to compute scansSidecar.
 * Matches WAProgressiveJpegGetScanOffsets, WAAlignChunkLengthsToMultipleOfAesBlockSize,
 * and WAProgressiveJpegGetPJpegDetails.
 */
export const createScansSidecar = (macKey: Uint8Array, iv: Uint8Array, logger?: ILogger) => {
	let valid = true
	let state: 'start' | 'entropy' | 'marker' | 'sizeHi' | 'sizeLo' | 'skip' = 'start'
	let pos = 0
	let skip = 0
	let sizeHi = 0
	let segmentMarker = 0
	let segmentLength = 0
	let header = Buffer.alloc(0)
	let headerNeeded = 0
	let frameSeen = false
	let progressive = false
	let frameComponentIds: number[] = []
	const coefficientLevels = new Map<number, (number | undefined)[]>()
	let markerStart = 0
	let entropyBytes = 0
	let inScan = false
	let ended = false
	let prevOffset = 0
	let pendingBoundary: number | undefined
	const scanLengths: number[] = []

	const fail = () => {
		valid = false
		pendingBoundary = undefined
	}

	const recordBoundary = (offset: number) => {
		if (offset <= prevOffset) {
			fail()
			return
		}

		scanLengths.push(offset - prevOffset)
		prevOffset = offset
	}

	const validateFrameHeader = () => {
		const components = header[5]!
		if (
			components < 1 ||
			components > 4 ||
			segmentLength !== 8 + components * 3 ||
			(header[0] !== 8 && header[0] !== 12) ||
			header.readUInt16BE(1) === 0 ||
			header.readUInt16BE(3) === 0
		) {
			return false
		}

		const ids: number[] = []
		for (let i = 0; i < components; i++) {
			const id = header[6 + i * 3]!
			const sampling = header[7 + i * 3]!
			const h = sampling >> 4
			const v = sampling & 0x0f
			const quantTable = header[8 + i * 3]!
			if (h < 1 || h > 4 || v < 1 || v > 4 || quantTable > 3 || ids.includes(id)) {
				return false
			}

			ids.push(id)
		}

		frameComponentIds = ids
		for (const id of ids) {
			coefficientLevels.set(id, new Array<number | undefined>(64))
		}

		return true
	}

	const validateScanHeader = () => {
		const components = header[0]!
		if (components < 1 || components > frameComponentIds.length || segmentLength !== 6 + components * 2) {
			return false
		}

		const ss = header[header.length - 3]!
		const se = header[header.length - 2]!
		const approx = header[header.length - 1]!
		const ah = approx >> 4
		const al = approx & 0x0f
		if (ss > se || se > 63 || (ss === 0 ? se !== 0 : components !== 1) || al > 13 || (ah !== 0 && al !== ah - 1)) {
			return false
		}

		const ids: number[] = []
		for (let i = 0; i < components; i++) {
			const id = header[1 + i * 2]!
			const tables = header[2 + i * 2]!
			if (!frameComponentIds.includes(id) || ids.includes(id) || tables >> 4 > 3 || (tables & 0x0f) > 3) {
				return false
			}

			ids.push(id)
		}

		// ITU-T T.81 G.1.1.1.1: each component's initial DC scan precedes its AC scans,
		// and each refinement scan (Ah > 0) requires its band to already be at bit position Ah.
		if (ss !== 0 && coefficientLevels.get(ids[0]!)![0] === undefined) {
			return false
		}

		for (const id of ids) {
			const levels = coefficientLevels.get(id)!
			for (let k = ss; k <= se; k++) {
				if (ah === 0 ? levels[k] !== undefined : levels[k] !== ah) {
					return false
				}
			}
		}

		for (const id of ids) {
			const levels = coefficientLevels.get(id)!
			for (let k = ss; k <= se; k++) {
				levels[k] = al
			}
		}

		return true
	}

	const consumeHeaderBytes = (buff: Buffer, index: number, taken: number) => {
		if (header.length >= headerNeeded) {
			return true
		}

		const headerTaken = Math.min(headerNeeded - header.length, taken)
		header = Buffer.concat([header, buff.subarray(index, index + headerTaken)])
		if (header.length < headerNeeded) {
			return true
		}

		const ok = segmentMarker === 0xda ? validateScanHeader() : validateFrameHeader()
		if (!ok) {
			fail()
			return false
		}

		return true
	}

	const handleMarker = (byte: number) => {
		if (byte === 0xff) {
			return
		}

		if (byte === 0x00 || byte === 0x01 || (byte >= 0xd0 && byte <= 0xd7)) {
			if (byte !== 0x01 && !inScan) {
				fail()
				return
			}

			if (inScan) {
				entropyBytes += pos - markerStart
			}

			state = 'entropy'
			return
		}

		if (byte === 0xd9) {
			if (inScan && entropyBytes === 0) {
				fail()
				return
			}

			if (inScan) {
				inScan = false
				recordBoundary(pos - 2)
			} else if (pendingBoundary !== undefined) {
				pendingBoundary = undefined
				recordBoundary(pos - 2)
			}

			ended = true
			state = 'entropy'
			return
		}

		if (byte === 0xd8 || byte < 0xc0 || isNonProgressiveSof(byte)) {
			fail()
			return
		}

		if (isProgressiveSof(byte)) {
			if (frameSeen) {
				fail()
				return
			}

			frameSeen = true
			progressive = true
		}

		if (inScan) {
			if (entropyBytes === 0) {
				fail()
				return
			}

			inScan = false
			if (byte === 0xda) {
				recordBoundary(markerStart)
			} else {
				pendingBoundary = markerStart
			}
		} else if (byte === 0xda && pendingBoundary !== undefined) {
			recordBoundary(pendingBoundary)
			pendingBoundary = undefined
		}

		if (!valid) {
			return
		}

		if (byte === 0xda) {
			if (!frameSeen) {
				fail()
				return
			}

			inScan = true
			entropyBytes = 0
		}

		segmentMarker = byte
		state = 'sizeHi'
	}

	const feedPlaintext = (buff: Buffer) => {
		if (!valid) {
			return
		}

		try {
			let index = 0
			while (valid && index < buff.length) {
				if (ended) {
					fail()
					return
				}

				if (state === 'skip') {
					const taken = Math.min(skip, buff.length - index)
					if (!consumeHeaderBytes(buff, index, taken)) {
						return
					}

					skip -= taken
					index += taken
					pos += taken
					if (skip === 0) {
						state = 'entropy'
					}

					continue
				}

				if (state === 'entropy') {
					const found = buff.indexOf(0xff, index)
					if (!inScan && found !== index) {
						fail()
						return
					}

					if (found === -1) {
						entropyBytes += buff.length - index
						pos += buff.length - index
						return
					}

					if (inScan) {
						entropyBytes += found - index
					}

					markerStart = pos + found - index
					pos += found - index + 1
					index = found + 1
					state = 'marker'
					continue
				}

				const byte = buff[index]!
				index += 1
				pos += 1

				if (state === 'start') {
					if ((pos === 1 && byte !== 0xff) || (pos === 2 && byte !== 0xd8)) {
						fail()
						return
					}

					if (pos === 2) {
						state = 'entropy'
					}

					continue
				}

				if (state === 'marker') {
					handleMarker(byte)
					continue
				}

				if (state === 'sizeHi') {
					sizeHi = byte
					state = 'sizeLo'
					continue
				}

				segmentLength = (sizeHi << 8) | byte
				const isFrame = isProgressiveSof(segmentMarker)
				const isScan = segmentMarker === 0xda
				if (
					segmentLength < 2 ||
					(isFrame && (segmentLength < 11 || segmentLength > 20 || (segmentLength - 8) % 3 !== 0)) ||
					(isScan && (segmentLength < 8 || segmentLength > 14 || segmentLength % 2 !== 0)) ||
					((segmentMarker === 0xdc || segmentMarker === 0xdd) && segmentLength !== 4) ||
					(segmentMarker === 0xdf && segmentLength !== 3)
				) {
					fail()
					return
				}

				header = Buffer.alloc(0)
				headerNeeded = isFrame || isScan ? segmentLength - 2 : 0
				skip = segmentLength - 2
				state = skip > 0 ? 'skip' : 'entropy'
			}
		} catch {
			fail()
		}
	}

	const finalize = async (fileLength: number, encrypted: string | Buffer): Promise<ScansSidecarResult | undefined> => {
		if (!valid || !progressive || !ended || pos !== fileLength || scanLengths.length < MIN_PROGRESSIVE_SCANS) {
			return undefined
		}

		const totalEncrypted = fileLength + (AES_BLOCK_SIZE - (fileLength % AES_BLOCK_SIZE)) + SIDECAR_ENTRY_LENGTH
		const aligned = alignScanLengthsToAesBlocks(scanLengths, totalEncrypted)
		// WAProgressiveJpegGetPJpegDetails rejects images where aligned chunks collapse below scanLengths.length
		if (aligned.length !== scanLengths.length) {
			return undefined
		}

		const entries: Buffer[] = []
		let segmentIndex = 0
		let remaining = aligned[0]!
		let totalRead = 0
		let lastBlock: Buffer = Buffer.alloc(0)
		let hmac = startSidecarHmac(macKey, iv)

		const feedEncryptedChunk = (buff: Buffer) => {
			totalRead += buff.length
			let index = 0
			while (index < buff.length && segmentIndex < aligned.length) {
				const take = Math.min(remaining, buff.length - index)
				const slice = buff.subarray(index, index + take)
				hmac.update(slice)
				lastBlock =
					slice.length >= AES_BLOCK_SIZE
						? Buffer.from(slice.subarray(slice.length - AES_BLOCK_SIZE))
						: Buffer.concat([lastBlock, slice]).subarray(-AES_BLOCK_SIZE)
				remaining -= take
				index += take

				if (remaining === 0) {
					entries.push(finishSidecarHmac(hmac))
					segmentIndex += 1
					if (segmentIndex < aligned.length) {
						remaining = aligned[segmentIndex]!
						hmac = startSidecarHmac(macKey, lastBlock)
					}
				}
			}
		}

		try {
			for await (const chunk of typeof encrypted === 'string' ? createReadStream(encrypted) : [encrypted]) {
				feedEncryptedChunk(chunk as Buffer)
			}
		} catch (err) {
			logger?.warn({ err }, 'failed computing scans sidecar')
			return undefined
		}

		if (totalRead !== totalEncrypted || entries.length !== scanLengths.length) {
			return undefined
		}

		return { scansSidecar: Buffer.concat(entries), scanLengths }
	}

	return { feedPlaintext, finalize }
}
