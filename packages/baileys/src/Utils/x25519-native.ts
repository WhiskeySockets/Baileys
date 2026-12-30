import type { KeyObject } from 'crypto'
import * as crypto from 'crypto'

// RFC 8410 DER prefixes for raw 32-byte X25519 keys.
const PKCS8_X25519_PREFIX = '302e020100300506032b656e04220420'
const SPKI_X25519_PREFIX = '302a300506032b656e032100'

const toDer = (prefix: string, key: Uint8Array) => {
	const start = prefix.length / 2
	const der = Buffer.alloc(start + 32)
	der.write(prefix, 'hex')
	der.set(key, start)
	return der
}

// Only Bun: Node needs more time for the first handshake of a process this way, and keeps more memory.
const hasNativeX25519 =
	typeof process !== 'undefined' &&
	process.versions?.bun !== undefined &&
	typeof crypto.createPrivateKey === 'function' &&
	typeof crypto.createPublicKey === 'function' &&
	typeof crypto.diffieHellman === 'function'

const rawPublicKey32 = (publicKey: Uint8Array): Uint8Array | undefined => {
	if (publicKey.byteLength === 32) {
		return publicKey
	}

	if (publicKey.byteLength === 33 && publicKey[0] === 0x05) {
		return publicKey.subarray(1)
	}

	return undefined
}

export const toX25519PrivateKey = (privateKey: Uint8Array): KeyObject | undefined => {
	if (!hasNativeX25519 || privateKey.byteLength !== 32) {
		return undefined
	}

	const der = toDer(PKCS8_X25519_PREFIX, privateKey)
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
		return crypto.createPublicKey({ key: toDer(SPKI_X25519_PREFIX, raw), format: 'der', type: 'spki' })
	} catch {
		return undefined
	}
}

// Providers can expose the crypto API without supporting X25519. Let the core
// handle failures so invalid inputs still produce the same errors.
export const nativeX25519SharedKey = (privateKey?: KeyObject, publicKey?: KeyObject): Buffer | undefined => {
	if (!privateKey || !publicKey) return undefined
	try {
		return crypto.diffieHellman({ privateKey, publicKey })
	} catch {
		return undefined
	}
}
