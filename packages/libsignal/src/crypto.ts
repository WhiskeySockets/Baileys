/**
 * Symmetric primitives the Signal protocol is built from: AES-256-CBC,
 * HMAC-SHA256, SHA-512 and HKDF-SHA256. Implemented on `node:crypto`.
 */
import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, timingSafeEqual } from 'node:crypto'
import { view } from './bytes.js'
import { SignalError } from './errors.js'

const checkLength = (value: Uint8Array, length: number, label: string) => {
	if (!(value instanceof Uint8Array) || value.length !== length) {
		throw new SignalError('INVALID_KEY', `${label} must be ${length} bytes`)
	}
}

/** AES-256-CBC with PKCS#7 padding. */
export const aesCbcEncrypt = (key: Uint8Array, plaintext: Uint8Array, iv: Uint8Array): Uint8Array => {
	checkLength(key, 32, 'key')
	checkLength(iv, 16, 'iv')
	const cipher = createCipheriv('aes-256-cbc', key, iv)
	return view(Buffer.concat([cipher.update(plaintext), cipher.final()]))
}

/** AES-256-CBC with PKCS#7 padding. Throws `INVALID_MESSAGE` on bad padding. */
export const aesCbcDecrypt = (key: Uint8Array, ciphertext: Uint8Array, iv: Uint8Array): Uint8Array => {
	checkLength(key, 32, 'key')
	checkLength(iv, 16, 'iv')
	const decipher = createDecipheriv('aes-256-cbc', key, iv)
	try {
		return view(Buffer.concat([decipher.update(ciphertext), decipher.final()]))
	} catch (error) {
		throw new SignalError('INVALID_MESSAGE', 'AES-CBC decryption failed', { cause: error })
	}
}

export const hmacSha256 = (key: Uint8Array, data: Uint8Array): Uint8Array =>
	view(createHmac('sha256', key).update(data).digest())

/**
 * Compares `mac` against the HMAC-SHA256 of `data`, truncated to `mac.length`
 * bytes, in constant time.
 */
export const verifyMac = (key: Uint8Array, data: Uint8Array, mac: Uint8Array): boolean => {
	if (mac.length === 0 || mac.length > 32) return false
	return timingSafeEqual(hmacSha256(key, data).subarray(0, mac.length), mac)
}

export const sha512 = (data: Uint8Array): Uint8Array => view(createHash('sha512').update(data).digest())

/** HKDF-SHA256 (RFC 5869). */
export const hkdf = (input: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number): Uint8Array =>
	new Uint8Array(hkdfSync('sha256', input, salt, info, length))

/**
 * HKDF-SHA256 split into 32-byte chunks, the form Signal's root, chain and
 * message keys are derived in. `chunks` defaults to 3.
 */
export const deriveSecrets = (input: Uint8Array, salt: Uint8Array, info: Uint8Array, chunks = 3): Uint8Array[] => {
	if (!Number.isInteger(chunks) || chunks < 1 || chunks > 255) {
		throw new RangeError('chunks must be an integer between 1 and 255')
	}

	const okm = hkdf(input, salt, info, 32 * chunks)
	return Array.from({ length: chunks }, (_, i) => okm.subarray(i * 32, (i + 1) * 32))
}
