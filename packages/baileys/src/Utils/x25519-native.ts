import type { KeyObject } from 'crypto'
import * as crypto from 'crypto'

// RFC 8410 DER prefixes for raw 32-byte X25519 keys.
const PKCS8_X25519_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex')
const SPKI_X25519_PREFIX = Buffer.from('302a300506032b656e032100', 'hex')

const pkcs8Scratch = Buffer.alloc(PKCS8_X25519_PREFIX.length + 32)
PKCS8_X25519_PREFIX.copy(pkcs8Scratch)

const spkiScratch = Buffer.alloc(SPKI_X25519_PREFIX.length + 32)
SPKI_X25519_PREFIX.copy(spkiScratch)

const hasNativeX25519 =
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

	pkcs8Scratch.set(privateKey, PKCS8_X25519_PREFIX.length)
	try {
		return crypto.createPrivateKey({ key: pkcs8Scratch, format: 'der', type: 'pkcs8' })
	} catch {
		return undefined
	} finally {
		pkcs8Scratch.fill(0, PKCS8_X25519_PREFIX.length)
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

	spkiScratch.set(raw, SPKI_X25519_PREFIX.length)
	try {
		return crypto.createPublicKey({ key: spkiScratch, format: 'der', type: 'spki' })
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
