import type { KeyObject } from 'crypto'
import * as crypto from 'crypto'
import type { KeyPair } from '../Types'

// RFC 8410 DER prefixes for raw 32-byte X25519 keys.
const PKCS8_X25519_PREFIX = '302e020100300506032b656e04220420'
const SPKI_X25519_PREFIX = '302a300506032b656e032100'
const PKCS8_X25519_PREFIX_BYTES = Buffer.from(PKCS8_X25519_PREFIX, 'hex')
const SPKI_X25519_PREFIX_BYTES = Buffer.from(SPKI_X25519_PREFIX, 'hex')
const X25519_DER_OPTIONS = {
	publicKeyEncoding: { type: 'spki', format: 'der' },
	privateKeyEncoding: { type: 'pkcs8', format: 'der' }
} as const

const toDer = (prefix: Buffer, key: Uint8Array) => {
	const der = Buffer.allocUnsafe(prefix.length + 32)
	prefix.copy(der)
	der.set(key, prefix.length)
	return der
}

const isAllZero = (buf: Uint8Array) => {
	let acc = 0
	for (let i = 0; i < buf.length; i++) {
		acc |= buf[i]!
	}

	return acc === 0
}

const hasPrefix = (buf: Uint8Array, prefix: Uint8Array) => {
	for (let i = 0; i < prefix.length; i++) {
		if (buf[i] !== prefix[i]) return false
	}

	return true
}

// Only Bun: Node needs more time for the first handshake of a process this way, and keeps more memory.
const hasNativeX25519 =
	typeof process !== 'undefined' &&
	process.versions?.bun !== undefined &&
	typeof crypto.createPrivateKey === 'function' &&
	typeof crypto.createPublicKey === 'function' &&
	typeof crypto.diffieHellman === 'function'

export const hasNativeX25519KeyPair =
	typeof process !== 'undefined' &&
	process.versions?.bun !== undefined &&
	typeof crypto.generateKeyPairSync === 'function'

const defaultGenerateX25519Der = () => crypto.generateKeyPairSync('x25519', X25519_DER_OPTIONS)

export const generateNativeX25519KeyPair = (
	generate: () => { publicKey: unknown; privateKey: unknown } = defaultGenerateX25519Der
): KeyPair | undefined => {
	if (generate === defaultGenerateX25519Der && !hasNativeX25519KeyPair) {
		return undefined
	}

	let publicKey: unknown
	let privateKey: unknown
	try {
		;({ publicKey, privateKey } = generate())
		if (
			!Buffer.isBuffer(publicKey) ||
			!Buffer.isBuffer(privateKey) ||
			publicKey.byteLength !== SPKI_X25519_PREFIX_BYTES.length + 32 ||
			privateKey.byteLength !== PKCS8_X25519_PREFIX_BYTES.length + 32 ||
			!hasPrefix(publicKey, SPKI_X25519_PREFIX_BYTES) ||
			!hasPrefix(privateKey, PKCS8_X25519_PREFIX_BYTES)
		) {
			return undefined
		}

		// Own 32-byte buffers so kept keys do not pin the shared Buffer pool or the DER wrappers.
		const pub = Buffer.allocUnsafeSlow(32)
		const priv = Buffer.allocUnsafeSlow(32)
		publicKey.copy(pub, 0, SPKI_X25519_PREFIX_BYTES.length, SPKI_X25519_PREFIX_BYTES.length + 32)
		privateKey.copy(priv, 0, PKCS8_X25519_PREFIX_BYTES.length, PKCS8_X25519_PREFIX_BYTES.length + 32)
		// BoringSSL leaves Curve25519 scalar clamping bits unset; clamp them to match the core.
		priv[0]! &= 248
		priv[31]! &= 127
		priv[31]! |= 64
		return { public: pub, private: priv }
	} catch {
		return undefined
	} finally {
		if (privateKey instanceof Uint8Array) {
			privateKey.fill(0)
		}
	}
}

const rawPublicKey32 = (publicKey: Uint8Array): Uint8Array | undefined => {
	if (!(publicKey instanceof Uint8Array)) {
		return undefined
	}

	if (publicKey.byteLength === 32) {
		return publicKey
	}

	if (publicKey.byteLength === 33 && publicKey[0] === 0x05) {
		return publicKey.subarray(1)
	}

	return undefined
}

export const toX25519PrivateKey = (privateKey: Uint8Array): KeyObject | undefined => {
	if (!hasNativeX25519 || !(privateKey instanceof Uint8Array) || privateKey.byteLength !== 32) {
		return undefined
	}

	const der = toDer(PKCS8_X25519_PREFIX_BYTES, privateKey)
	try {
		return crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' })
	} catch {
		return undefined
	} finally {
		der.fill(0)
	}
}

export const toX25519PublicKey = (publicKey: Uint8Array): KeyObject | undefined => {
	if (!hasNativeX25519) {
		return undefined
	}

	const raw = rawPublicKey32(publicKey)
	if (!raw) {
		return undefined
	}

	try {
		return crypto.createPublicKey({ key: toDer(SPKI_X25519_PREFIX_BYTES, raw), format: 'der', type: 'spki' })
	} catch {
		return undefined
	}
}

// Providers can expose the crypto API without supporting X25519. Let the core
// handle failures and all-zero outputs so invalid inputs still produce the same errors.
export const nativeX25519SharedKey = (
	privateKey?: KeyObject,
	publicKey?: KeyObject
): Buffer<ArrayBuffer> | undefined => {
	if (!privateKey || !publicKey) return undefined
	try {
		const shared = crypto.diffieHellman({ privateKey, publicKey })
		if (!Buffer.isBuffer(shared) || shared.byteLength !== 32 || isAllZero(shared)) {
			return undefined
		}

		return shared
	} catch {
		return undefined
	}
}

export const sharedX25519Key = (privateKey: Uint8Array, publicKey: Uint8Array): Buffer<ArrayBuffer> | undefined => {
	const priv = toX25519PrivateKey(privateKey)
	if (!priv) return undefined
	const pub = toX25519PublicKey(publicKey)
	if (!pub) return undefined
	return nativeX25519SharedKey(priv, pub)
}
