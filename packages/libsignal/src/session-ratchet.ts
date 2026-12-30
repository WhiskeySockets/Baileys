/**
 * Signal Double Ratchet step over `node:crypto` (used on Bun).
 *
 * Based on Zapo's `src/signal/session/SignalRatchet.ts`,
 * `src/crypto/curves/X25519.ts`, and `src/crypto/core/primitives.ts`
 * (https://github.com/vinikjkkj/zapo, commit f2eb31a59f47ae4dd4c88a98f8442d5a7bc8c328).
 * Copyright (c) 2026 vinikjkkj, MIT License.
 */
import * as nodeCrypto from 'node:crypto'
import { equalBytes } from './bytes.js'

export type StepKeys = [root: string, privKey: string, pubKey: string, ours: string, lastRemote: string, theirs: string]
export type StepCounters = [previous: number, ours: number, theirs: number]
export type StepResult =
	| [output: Uint8Array, keys: StepKeys, counters: StepCounters, skipped?: number | string[]]
	| [error: string]
	| undefined

const SIGNAL_VERSION_BYTE = 0x33
const SIGNAL_MAC_SIZE = 8
export const KEY_TYPE = 0x05
const MAX_SKIPPED = 2000
const MAX_MESSAGE_SIZE = 16 * 1024 * 1024

const MESSAGE_KEY_LABEL = Uint8Array.of(0x01)
const CHAIN_KEY_LABEL = Uint8Array.of(0x02)
export const ZERO_SALT_32 = new Uint8Array(32)
const WHISPER_MESSAGE_KEYS_INFO = Uint8Array.from([
	87, 104, 105, 115, 112, 101, 114, 77, 101, 115, 115, 97, 103, 101, 75, 101, 121, 115
])
const WHISPER_RATCHET_INFO = Uint8Array.from([87, 104, 105, 115, 112, 101, 114, 82, 97, 116, 99, 104, 101, 116])
// RFC 8410 DER prefixes for raw 32-byte X25519 keys.
const X25519_PKCS8_PREFIX = Uint8Array.from([
	0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20
])
export const X25519_SPKI_PREFIX = Uint8Array.from([
	0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x03, 0x21, 0x00
])

type Base64Uint8Array = Uint8ArrayConstructor & {
	fromBase64?: (input: string, options?: { alphabet?: 'base64' | 'base64url' }) => Uint8Array
}

export type X25519CryptoOps = Pick<
	typeof nodeCrypto,
	'createPrivateKey' | 'createPublicKey' | 'diffieHellman' | 'generateKeyPairSync' | 'hkdfSync'
>

type CryptoOps = X25519CryptoOps &
	Pick<typeof nodeCrypto, 'createCipheriv' | 'createDecipheriv' | 'createHmac' | 'timingSafeEqual'>

const BASE64URL_32_RE = /^[A-Za-z0-9_-]{43}$/

const decodeBase64 = (
	input: string,
	expectedLen: number,
	alphabet: 'base64' | 'base64url' = 'base64'
): Uint8Array | undefined => {
	const fromBase64 = (Uint8Array as Base64Uint8Array).fromBase64
	if (typeof fromBase64 === 'function') {
		try {
			const out = alphabet === 'base64url' ? fromBase64(input, { alphabet: 'base64url' }) : fromBase64(input)
			if (out.length === expectedLen) return out
			out.fill(0)
			return undefined
		} catch {
			return undefined
		}
	}

	if (alphabet !== 'base64url' || expectedLen !== 32 || !BASE64URL_32_RE.test(input)) return undefined
	const out = new Uint8Array(32)
	if (Buffer.from(out.buffer, out.byteOffset, 32).write(input, 'base64url') === 32) return out
	out.fill(0)
	return undefined
}

/** Base64 without touching `bytes.buffer` on JSC or copying into Buffer's pool on Node. */
export const toBase64 = (bytes: Uint8Array): string =>
	Buffer.isBuffer(bytes)
		? bytes.toString('base64')
		: typeof (bytes as Uint8Array & { toBase64?: () => string }).toBase64 === 'function'
			? (bytes as Uint8Array & { toBase64: () => string }).toBase64()
			: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')

export const hasNodeCrypto = (): boolean =>
	typeof (Uint8Array as Base64Uint8Array).fromBase64 === 'function' &&
	typeof nodeCrypto.createCipheriv === 'function' &&
	typeof nodeCrypto.createDecipheriv === 'function' &&
	typeof nodeCrypto.createHmac === 'function' &&
	typeof nodeCrypto.createPrivateKey === 'function' &&
	typeof nodeCrypto.createPublicKey === 'function' &&
	typeof nodeCrypto.diffieHellman === 'function' &&
	typeof nodeCrypto.generateKeyPairSync === 'function' &&
	typeof nodeCrypto.hkdfSync === 'function' &&
	typeof nodeCrypto.timingSafeEqual === 'function'

export const createX25519PrivateKey = (priv32: Uint8Array, crypto: X25519CryptoOps): nodeCrypto.KeyObject => {
	const der = new Uint8Array(48)
	der.set(X25519_PKCS8_PREFIX, 0)
	der.set(priv32, 16)
	try {
		return crypto.createPrivateKey({
			key: Buffer.from(der.buffer, der.byteOffset, der.byteLength),
			format: 'der',
			type: 'pkcs8'
		})
	} finally {
		der.fill(0)
	}
}

export const createX25519PublicKey = (pub33: Uint8Array, crypto: X25519CryptoOps): nodeCrypto.KeyObject => {
	const der = new Uint8Array(44)
	der.set(X25519_SPKI_PREFIX, 0)
	der.set(pub33.subarray(1, 33), 12)
	return crypto.createPublicKey({
		key: Buffer.from(der.buffer, der.byteOffset, der.byteLength),
		format: 'der',
		type: 'spki'
	})
}

export const dhAgreement = (
	privateKey: nodeCrypto.KeyObject,
	publicKey: nodeCrypto.KeyObject,
	crypto: X25519CryptoOps
): Uint8Array => {
	const raw = crypto.diffieHellman({ privateKey, publicKey })
	try {
		if (raw.length !== 32) throw new Error('invalid x25519 shared secret length')
		// Constant-time rejection of low-order points producing the all-zero secret.
		let acc = 0
		for (let i = 0; i < 32; i++) acc |= raw[i]!
		if (acc === 0) throw new Error('invalid x25519 shared secret: low-order point')
		const secret = new Uint8Array(32)
		secret.set(raw)
		return secret
	} finally {
		raw.fill(0)
	}
}

export const generateRatchetKeyPair = (crypto: X25519CryptoOps) => {
	const { privateKey } = crypto.generateKeyPairSync('x25519')
	const jwk = privateKey.export({ format: 'jwk' })
	if (typeof jwk.d !== 'string' || typeof jwk.x !== 'string') throw new Error('missing jwk coordinates')
	const priv = decodeBase64(jwk.d, 32, 'base64url')
	const rawPub = decodeBase64(jwk.x, 32, 'base64url')
	if (!priv || !rawPub) {
		priv?.fill(0)
		throw new Error('invalid jwk key length')
	}

	priv[0]! &= 248
	priv[31]! &= 127
	priv[31]! |= 64
	const pub = new Uint8Array(33)
	pub[0] = KEY_TYPE
	pub.set(rawPub, 1)
	return { pub, priv, privateKey }
}

export const calculateRatchet = (
	rootKey: Uint8Array,
	privateKey: nodeCrypto.KeyObject,
	theirPublicKey: nodeCrypto.KeyObject,
	crypto: X25519CryptoOps
): { rootKey: Uint8Array; chainKey: Uint8Array } => {
	const shared = dhAgreement(privateKey, theirPublicKey, crypto)
	try {
		const okm = new Uint8Array(crypto.hkdfSync('sha256', shared, rootKey, WHISPER_RATCHET_INFO, 64))
		try {
			const nextRoot = new Uint8Array(32)
			const nextChain = new Uint8Array(32)
			nextRoot.set(okm.subarray(0, 32))
			nextChain.set(okm.subarray(32, 64))
			return { rootKey: nextRoot, chainKey: nextChain }
		} finally {
			okm.fill(0)
		}
	} finally {
		shared.fill(0)
	}
}

const advanceChainKey = (chainKey: Uint8Array, crypto: CryptoOps): { nextChainKey: Uint8Array; seed: Uint8Array } => {
	let rawSeed: Buffer | undefined
	let rawNext: Buffer | undefined
	try {
		rawSeed = crypto.createHmac('sha256', chainKey).update(MESSAGE_KEY_LABEL).digest()
		rawNext = crypto.createHmac('sha256', chainKey).update(CHAIN_KEY_LABEL).digest()
		const seed = new Uint8Array(32)
		const nextChainKey = new Uint8Array(32)
		seed.set(rawSeed)
		nextChainKey.set(rawNext)
		return { nextChainKey, seed }
	} finally {
		rawSeed?.fill(0)
		rawNext?.fill(0)
	}
}

export const normalizeIdentity33 = (key: Uint8Array): Uint8Array | undefined => {
	if (key.length === 33 && key[0] === KEY_TYPE) return key
	if (key.length === 32) {
		const out = new Uint8Array(33)
		out[0] = KEY_TYPE
		out.set(key, 1)
		return out
	}

	return undefined
}

export const varintSize = (v: number): number =>
	v < 0x80 ? 1 : v < 0x4000 ? 2 : v < 0x200000 ? 3 : v < 0x10000000 ? 4 : 5

export const writeVarint = (out: Uint8Array, off: number, value: number): number => {
	let v = value >>> 0
	while (v >= 0x80) {
		out[off++] = (v & 0x7f) | 0x80
		v >>>= 7
	}

	out[off++] = v
	return off
}

const encodeSignalMessage = (
	ratchetPub33: Uint8Array,
	counter: number,
	previousCounter: number,
	head: Buffer,
	tail: Buffer,
	localId33: Uint8Array,
	peerId33: Uint8Array,
	macKey: Uint8Array,
	crypto: CryptoOps
): Uint8Array | undefined => {
	const ctLen = head.length + tail.length
	const bodyLen = 35 + 1 + varintSize(counter) + 1 + varintSize(previousCounter) + 1 + varintSize(ctLen) + ctLen
	if (bodyLen > MAX_MESSAGE_SIZE) return undefined
	const versionedLen = 1 + bodyLen
	const out = new Uint8Array(versionedLen + SIGNAL_MAC_SIZE)
	let off = 0
	out[off++] = SIGNAL_VERSION_BYTE
	out[off++] = 0x0a
	out[off++] = 33
	out.set(ratchetPub33, off)
	off += 33
	out[off++] = 0x10
	off = writeVarint(out, off, counter)
	out[off++] = 0x18
	off = writeVarint(out, off, previousCounter)
	out[off++] = 0x22
	off = writeVarint(out, off, ctLen)
	if (head.length) {
		out.set(head, off)
		off += head.length
	}

	if (tail.length) out.set(tail, off)
	const mac = crypto
		.createHmac('sha256', macKey)
		.update(localId33)
		.update(peerId33)
		.update(out.subarray(0, versionedLen))
		.digest()
	try {
		out.set(mac.subarray(0, SIGNAL_MAC_SIZE), versionedLen)
	} finally {
		mac.fill(0)
	}

	return out
}

const encodePreKeySignalMessage = (
	regId: number,
	preKeyId: number | undefined,
	signedPreKeyId: number,
	baseKey33: Uint8Array,
	localId33: Uint8Array,
	signalMessage: Uint8Array
): Uint8Array | undefined => {
	const bodyLen =
		(preKeyId !== undefined ? 1 + varintSize(preKeyId) : 0) +
		70 +
		1 +
		varintSize(signalMessage.length) +
		signalMessage.length +
		1 +
		varintSize(regId) +
		1 +
		varintSize(signedPreKeyId)
	if (bodyLen > MAX_MESSAGE_SIZE) return undefined
	const out = new Uint8Array(1 + bodyLen)
	let off = 0
	out[off++] = SIGNAL_VERSION_BYTE
	if (preKeyId !== undefined) {
		out[off++] = 0x08
		off = writeVarint(out, off, preKeyId)
	}

	out[off++] = 0x12
	out[off++] = 33
	out.set(baseKey33, off)
	off += 33
	out[off++] = 0x1a
	out[off++] = 33
	out.set(localId33, off)
	off += 33
	out[off++] = 0x22
	off = writeVarint(out, off, signalMessage.length)
	out.set(signalMessage, off)
	off += signalMessage.length
	out[off++] = 0x28
	off = writeVarint(out, off, regId)
	out[off++] = 0x30
	writeVarint(out, off, signedPreKeyId)
	return out
}

export type ParsedWhisper = {
	ratchetKey: Uint8Array
	counter: number
	ciphertext: Uint8Array
	versionedLen: number
}

/**
 * Decodes a v3 SignalMessage wire frame, matching `wacore_libsignal`'s `wire::Fields`
 * rules. Returns `undefined` for malformed, oversized, or non-v3 frames.
 */
export const decodeSignalMessage = (payload: Uint8Array): ParsedWhisper | undefined => {
	const len = payload.length
	if (len < 1 + SIGNAL_MAC_SIZE || payload[0]! >> 4 !== 3) return undefined
	const end = len - SIGNAL_MAC_SIZE
	if (end - 1 > MAX_MESSAGE_SIZE) return undefined
	let off = 1
	let ratchetKey: Uint8Array | undefined
	let counter = -1
	let ciphertext: Uint8Array | undefined

	const readU32 = (): number => {
		let val = 0
		let shift = 0
		for (;;) {
			if (off >= end || shift > 35) return -1
			const b = payload[off++]!
			val += (b & 0x7f) * 2 ** shift
			if (b < 0x80) return val <= 0xffff_ffff ? val : -1
			shift += 7
		}
	}

	const skipVarint = (): boolean => {
		for (let i = 0; i < 10; i++) {
			if (off >= end) return false
			const b = payload[off++]!
			if (i === 9 && b > 1) return false
			if (b < 0x80) return true
		}

		return false
	}

	while (off < end) {
		const tag = readU32()
		if (tag < 0) return undefined
		const field = tag >>> 3
		const wire = tag & 7
		if (field === 0 || field > 0x1fff_ffff) return undefined
		if (field === 1 || field === 4) {
			if (wire !== 2) return undefined
			const flen = readU32()
			if (flen < 0 || off + flen > end) return undefined
			if (field === 1) {
				if (flen !== 33 || payload[off] !== KEY_TYPE) return undefined
				ratchetKey = payload.subarray(off, off + flen)
			} else {
				ciphertext = payload.subarray(off, off + flen)
			}

			off += flen
		} else if (field === 2 || field === 3) {
			if (wire !== 0) return undefined
			const val = readU32()
			if (val < 0) return undefined
			if (field === 2) counter = val
		} else if (wire === 0) {
			if (!skipVarint()) return undefined
		} else if (wire === 1) {
			if (off + 8 > end) return undefined
			off += 8
		} else if (wire === 2) {
			const flen = readU32()
			if (flen < 0 || off + flen > end) return undefined
			off += flen
		} else if (wire === 5) {
			if (off + 4 > end) return undefined
			off += 4
		} else {
			return undefined
		}
	}

	return ratchetKey && counter >= 0 && ciphertext ? { ratchetKey, counter, ciphertext, versionedLen: end } : undefined
}

const decryptWithSeed = (
	seed: Uint8Array,
	peerId33: Uint8Array,
	localId33: Uint8Array,
	payload: Uint8Array,
	parsed: ParsedWhisper,
	crypto: CryptoOps
): Uint8Array | string | undefined => {
	const okm = new Uint8Array(crypto.hkdfSync('sha256', seed, ZERO_SALT_32, WHISPER_MESSAGE_KEYS_INFO, 80))
	let mac: Buffer | undefined
	let head: Buffer | undefined
	let tail: Buffer | undefined
	try {
		mac = crypto
			.createHmac('sha256', okm.subarray(32, 64))
			.update(peerId33)
			.update(localId33)
			.update(payload.subarray(0, parsed.versionedLen))
			.digest()
		if (!crypto.timingSafeEqual(mac.subarray(0, SIGNAL_MAC_SIZE), payload.subarray(parsed.versionedLen))) {
			return 'decryptWhisper failed: BadMac'
		}

		if (parsed.ciphertext.length === 0 || (parsed.ciphertext.length & 15) !== 0) {
			return 'decryptWhisper failed: InvalidMessage(Whisper, invalid ciphertext padding)'
		}

		// The core tells bad padding from a cipher that fails.
		try {
			const decipher = crypto.createDecipheriv('aes-256-cbc', okm.subarray(0, 32), okm.subarray(64, 80))
			head = decipher.update(parsed.ciphertext)
			tail = decipher.final()
			const out = new Uint8Array(head.length + tail.length)
			if (head.length) out.set(head, 0)
			if (tail.length) out.set(tail, head.length)
			return out
		} catch {
			return undefined
		}
	} finally {
		okm.fill(0)
		mac?.fill(0)
		head?.fill(0)
		tail?.fill(0)
	}
}

/**
 * Drop-in `advanceSession` implementation over `node:crypto` for Bun.
 * Returns `undefined` on any edge case or crypto failure so the caller falls
 * back to the core snapshot path.
 */
export const advanceSessionNodeCrypto = (
	sending: boolean,
	localIdentity: Uint8Array,
	peerIdentity: Uint8Array,
	keys: readonly string[],
	counters: readonly number[],
	older: readonly string[],
	payload: Uint8Array,
	skipped?: Record<string, string>,
	crypto: CryptoOps = nodeCrypto
): StepResult => {
	const localId33 = normalizeIdentity33(localIdentity)
	const peerId33 = normalizeIdentity33(peerIdentity)
	if (!localId33 || !peerId33) return undefined
	const [rootStr, privStr, oursStr, ourKeyStr, theirsStr, theirKeyStr] = keys as StepKeys
	const [prevCounter, ourIndex, theirIndex] = counters as StepCounters

	if (sending) {
		if (ourIndex >= 0xffff_fffe || payload.length >= MAX_MESSAGE_SIZE) return undefined
		let ourKey32: Uint8Array | undefined
		let seed: Uint8Array | undefined
		let nextChainKey: Uint8Array | undefined
		let okm: Uint8Array | undefined
		let head: Buffer | undefined
		let tail: Buffer | undefined
		try {
			const oursPub33 = decodeBase64(oursStr, 33)
			ourKey32 = decodeBase64(ourKeyStr, 32)
			const hasPending = keys.length === 7 && counters.length === 6
			const baseKey33 = hasPending ? decodeBase64(keys[6]!, 33) : undefined
			if (!oursPub33 || !ourKey32 || (hasPending && !baseKey33)) return undefined

			const step = advanceChainKey(ourKey32, crypto)
			nextChainKey = step.nextChainKey
			seed = step.seed
			okm = new Uint8Array(crypto.hkdfSync('sha256', seed, ZERO_SALT_32, WHISPER_MESSAGE_KEYS_INFO, 80))
			const cipher = crypto.createCipheriv('aes-256-cbc', okm.subarray(0, 32), okm.subarray(64, 80))
			head = cipher.update(payload)
			tail = cipher.final()
			const msg = encodeSignalMessage(
				oursPub33,
				ourIndex,
				prevCounter,
				head,
				tail,
				localId33,
				peerId33,
				okm.subarray(32, 64),
				crypto
			)
			if (!msg) return undefined
			const out = hasPending
				? encodePreKeySignalMessage(
						counters[3]!,
						counters[5]! === -1 ? undefined : counters[5]!,
						counters[4]!,
						baseKey33!,
						localId33,
						msg
					)
				: msg
			if (!out) return undefined
			return [
				out,
				[rootStr, privStr, oursStr, toBase64(nextChainKey), theirsStr, theirKeyStr],
				[prevCounter, ourIndex + 1, theirIndex]
			]
		} finally {
			ourKey32?.fill(0)
			seed?.fill(0)
			nextChainKey?.fill(0)
			okm?.fill(0)
			head?.fill(0)
			tail?.fill(0)
		}
	}

	const parsed = decodeSignalMessage(payload)
	if (!parsed || parsed.counter >= 0xffff_fffe) return undefined
	const theirsPub33 = decodeBase64(theirsStr, 33)
	if (!theirsPub33) return undefined
	const sameRatchet = equalBytes(parsed.ratchetKey, theirsPub33)
	if (!sameRatchet && older.length > 0 && older.includes(toBase64(parsed.ratchetKey))) return undefined

	let rootKey32: Uint8Array | undefined
	let privKey32: Uint8Array | undefined
	let theirKey32: Uint8Array | undefined
	let recvRootKey: Uint8Array | undefined
	let activeChainKey: Uint8Array | undefined
	let chainKey: Uint8Array | undefined
	let theirPublicKey: nodeCrypto.KeyObject | undefined
	let newSkipped: Uint8Array[] | undefined
	let finalNextChainKey: Uint8Array | undefined
	try {
		rootKey32 = decodeBase64(rootStr, 32)
		privKey32 = decodeBase64(privStr, 32)
		theirKey32 = decodeBase64(theirKeyStr, 32)
		if (!rootKey32 || !privKey32 || !theirKey32) return undefined

		activeChainKey = theirKey32
		let nextIndex = theirIndex
		if (!sameRatchet) {
			theirPublicKey = createX25519PublicKey(parsed.ratchetKey, crypto)
			const recv = calculateRatchet(rootKey32, createX25519PrivateKey(privKey32, crypto), theirPublicKey, crypto)
			recvRootKey = recv.rootKey
			activeChainKey = recv.chainKey
			nextIndex = 0
		}

		const target = parsed.counter
		if (target < nextIndex) {
			const keyStr = String(target)
			if (!skipped || !Object.hasOwn(skipped, keyStr)) {
				return [`decryptWhisper failed: DuplicatedMessage(0, ${target})`]
			}

			const seed = decodeBase64(skipped[keyStr]!, 32)
			if (!seed) return undefined
			try {
				const res = decryptWithSeed(seed, peerId33, localId33, payload, parsed, crypto)
				if (res === undefined) return undefined
				if (typeof res === 'string') return [res]
				return [
					res,
					[rootStr, privStr, oursStr, ourKeyStr, theirsStr, theirKeyStr],
					[prevCounter, ourIndex, theirIndex],
					target
				]
			} finally {
				seed.fill(0)
			}
		}

		const gap = target - nextIndex
		const kept = sameRatchet && skipped ? Object.keys(skipped).length : 0
		if (gap > MAX_SKIPPED - kept) return undefined

		chainKey = activeChainKey
		if (gap > 0) {
			newSkipped = new Array<Uint8Array>(gap)
			for (let i = 0; i < gap; i++) {
				const step = advanceChainKey(chainKey, crypto)
				if (chainKey !== theirKey32 && chainKey !== activeChainKey) chainKey.fill(0)
				newSkipped[i] = step.seed
				chainKey = step.nextChainKey
			}
		}

		const finalStep = advanceChainKey(chainKey, crypto)
		finalNextChainKey = finalStep.nextChainKey
		let plainOrErr: Uint8Array | string | undefined
		try {
			plainOrErr = decryptWithSeed(finalStep.seed, peerId33, localId33, payload, parsed, crypto)
		} finally {
			finalStep.seed.fill(0)
		}

		if (plainOrErr === undefined) return undefined
		if (typeof plainOrErr === 'string') return [plainOrErr]

		const nextTheirKeyStr = toBase64(finalNextChainKey)
		const skippedOut = newSkipped?.map(toBase64)

		if (!sameRatchet) {
			const newSend = generateRatchetKeyPair(crypto)
			let sendRatchet: { rootKey: Uint8Array; chainKey: Uint8Array } | undefined
			try {
				sendRatchet = calculateRatchet(recvRootKey!, newSend.privateKey, theirPublicKey!, crypto)
				const outKeys: StepKeys = [
					toBase64(sendRatchet.rootKey),
					toBase64(newSend.priv),
					toBase64(newSend.pub),
					toBase64(sendRatchet.chainKey),
					toBase64(parsed.ratchetKey),
					nextTheirKeyStr
				]
				const outCounters: StepCounters = [Math.max(ourIndex - 1, 0), 0, target + 1]
				return skippedOut ? [plainOrErr, outKeys, outCounters, skippedOut] : [plainOrErr, outKeys, outCounters]
			} finally {
				newSend.priv.fill(0)
				sendRatchet?.rootKey.fill(0)
				sendRatchet?.chainKey.fill(0)
			}
		}

		const outKeys: StepKeys = [rootStr, privStr, oursStr, ourKeyStr, theirsStr, nextTheirKeyStr]
		const outCounters: StepCounters = [prevCounter, ourIndex, target + 1]
		return skippedOut ? [plainOrErr, outKeys, outCounters, skippedOut] : [plainOrErr, outKeys, outCounters]
	} finally {
		rootKey32?.fill(0)
		privKey32?.fill(0)
		theirKey32?.fill(0)
		recvRootKey?.fill(0)
		if (activeChainKey && activeChainKey !== theirKey32) activeChainKey.fill(0)
		if (chainKey && chainKey !== theirKey32 && chainKey !== activeChainKey) chainKey.fill(0)
		finalNextChainKey?.fill(0)
		if (newSkipped) for (const s of newSkipped) s?.fill(0)
	}
}
