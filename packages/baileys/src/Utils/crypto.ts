import {
	calculateAgreement,
	calculateSignature,
	generateKeyPair,
	hkdf as coreHkdf,
	verifySignature
} from 'baileys-core'
import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes } from 'crypto'
import { KEY_BUNDLE_TYPE } from '../Defaults'
import type { KeyPair } from '../Types'
import { generateNativeX25519KeyPair, sharedX25519Key } from './x25519-native'
export { md5 } from 'baileys-core'

// On Bun, `hkdfSync` is much faster than the core. The core still handles everything unusual,
// also empty arrays: a detached one looks the same, and has to be refused.
const bunHkdf: typeof coreHkdf = (buffer, length, options) => {
	const salt = options?.salt
	const info = options?.info ?? ''
	if (
		options &&
		typeof options === 'object' &&
		buffer instanceof Uint8Array &&
		buffer.length > 0 &&
		(salt instanceof Uint8Array ? salt.length > 0 : salt === undefined || salt === null) &&
		typeof info === 'string' &&
		Number.isInteger(length) &&
		length > 0 &&
		length <= 255 * 32
	) {
		try {
			return new Uint8Array(hkdfSync('sha256', buffer, salt ?? '', info, length))
		} catch {
			// `hkdfSync` has limits that the core doesn't have, such as 1024 bytes of info.
		}
	}

	return coreHkdf(buffer, length, options)
}

/**
 * Derives a key with HKDF-SHA256.
 *
 * @param buffer - the key to start from
 * @param expanded_length - how many bytes to derive, up to 8160
 * @param info - the salt and the context text, both optional
 * @returns the derived bytes
 */
export const hkdf: typeof coreHkdf = process.versions.bun ? bunHkdf : coreHkdf

// insure browser & node compatibility
const { subtle } = globalThis.crypto

/**
 * Puts the version byte in front of a public key, which Signal needs.
 *
 * @param pubKey - the key, with or without it
 * @returns the key with the version byte
 */
export const generateSignalPubKey = (pubKey: Uint8Array | Buffer) =>
	pubKey.length === 33 ? pubKey : Buffer.concat([KEY_BUNDLE_TYPE, pubKey])

const coreGenerateKeyPair = (): KeyPair => {
	const { pubKey, privKey } = generateKeyPair()
	return {
		private: Buffer.from(privKey),
		// remove version byte
		public: Buffer.from(pubKey.slice(1))
	}
}

const bunGenerateKeyPair = (): KeyPair => generateNativeX25519KeyPair() ?? coreGenerateKeyPair()

const coreSharedKey = (privateKey: Uint8Array, publicKey: Uint8Array) =>
	Buffer.from(calculateAgreement(generateSignalPubKey(publicKey), privateKey))

const bunSharedKey = (privateKey: Uint8Array, publicKey: Uint8Array) =>
	sharedX25519Key(privateKey, publicKey) ?? coreSharedKey(privateKey, publicKey)

/** Curve25519: makes key pairs and shared keys, and signs and checks data. */
export const Curve = {
	generateKeyPair: process.versions.bun ? bunGenerateKeyPair : coreGenerateKeyPair,
	sharedKey: process.versions.bun ? bunSharedKey : coreSharedKey,
	sign: (privateKey: Uint8Array, buf: Uint8Array) => Buffer.from(calculateSignature(privateKey, buf)),
	verify: (pubKey: Uint8Array, message: Uint8Array, signature: Uint8Array) => {
		try {
			// verifySignature returns false for a well-formed but wrong signature
			// and only throws on malformed input, so the result has to be returned.
			return verifySignature(generateSignalPubKey(pubKey), message, signature)
		} catch (error) {
			return false
		}
	}
}

/**
 * Makes a key pair and signs its public key.
 *
 * @param identityKeyPair - the key that signs
 * @param keyId - the ID of the new key
 * @returns the signed key pair
 */
export const signedKeyPair = (identityKeyPair: KeyPair, keyId: number) => {
	const preKey = Curve.generateKeyPair()
	const pubKey = generateSignalPubKey(preKey.public)

	const signature = Curve.sign(identityKeyPair.private, pubKey)

	return { keyPair: preKey, signature, keyId }
}

const GCM_TAG_LENGTH = 128 >> 3

/**
 * Encrypts with AES-256-GCM.
 *
 * @param plaintext - the data
 * @param key - the 32-byte key
 * @param iv - the initialization vector
 * @param additionalData - data that is checked but not encrypted
 * @returns the encrypted data, followed by the authentication tag
 */
export function aesEncryptGCM(plaintext: Uint8Array, key: Uint8Array, iv: Uint8Array, additionalData: Uint8Array) {
	const cipher = createCipheriv('aes-256-gcm', key, iv)
	cipher.setAAD(additionalData)
	return Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()])
}

/**
 * Decrypts AES-256-GCM.
 *
 * @param ciphertext - the encrypted data, followed by the authentication tag
 * @param key - the 32-byte key
 * @param iv - the initialization vector
 * @param additionalData - the data that was checked but not encrypted
 * @returns the data
 * @throws `Error` if the data was changed or the key is wrong
 */
export function aesDecryptGCM(ciphertext: Uint8Array, key: Uint8Array, iv: Uint8Array, additionalData: Uint8Array) {
	if (ciphertext.length < GCM_TAG_LENGTH) {
		throw new Error(`Invalid AES-GCM ciphertext: expected at least ${GCM_TAG_LENGTH} bytes, got ${ciphertext.length}`)
	}

	const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: GCM_TAG_LENGTH })
	// decrypt additional adata
	const enc = ciphertext.subarray(0, ciphertext.length - GCM_TAG_LENGTH)
	const tag = ciphertext.subarray(ciphertext.length - GCM_TAG_LENGTH)
	// set additional data
	decipher.setAAD(additionalData)
	decipher.setAuthTag(tag)

	return Buffer.concat([decipher.update(enc), decipher.final()])
}

/**
 * Encrypts with AES-256-CTR.
 *
 * @param plaintext - the data
 * @param key - the 32-byte key
 * @param iv - the initialization vector
 * @returns the encrypted data
 */
export function aesEncryptCTR(plaintext: Uint8Array, key: Uint8Array, iv: Uint8Array) {
	const cipher = createCipheriv('aes-256-ctr', key, iv)
	return Buffer.concat([cipher.update(plaintext), cipher.final()])
}

/**
 * Decrypts AES-256-CTR.
 *
 * @param ciphertext - the encrypted data
 * @param key - the 32-byte key
 * @param iv - the initialization vector
 * @returns the data
 */
export function aesDecryptCTR(ciphertext: Uint8Array, key: Uint8Array, iv: Uint8Array) {
	const decipher = createDecipheriv('aes-256-ctr', key, iv)
	return Buffer.concat([decipher.update(ciphertext), decipher.final()])
}

/**
 * Decrypts AES-256-CBC with the initialization vector in front of the data.
 *
 * @param buffer - the initialization vector and the encrypted data
 * @param key - the 32-byte key
 * @returns the data
 */
export function aesDecrypt(buffer: Uint8Array, key: Uint8Array) {
	return aesDecryptWithIV(buffer.subarray(16), key, buffer.subarray(0, 16))
}

/**
 * Decrypts AES-256-CBC.
 *
 * @param buffer - the encrypted data
 * @param key - the 32-byte key
 * @param IV - the initialization vector
 * @returns the data
 */
export function aesDecryptWithIV(buffer: Uint8Array, key: Uint8Array, IV: Uint8Array) {
	const aes = createDecipheriv('aes-256-cbc', key, IV)
	return Buffer.concat([aes.update(buffer), aes.final()])
}

// encrypt AES 256 CBC; where a random IV is prefixed to the buffer
/**
 * Encrypts with AES-256-CBC and a random initialization vector.
 *
 * @param buffer - the data
 * @param key - the 32-byte key
 * @returns the initialization vector and the encrypted data
 */
export function aesEncrypt(buffer: Uint8Array, key: Uint8Array) {
	const IV = randomBytes(16)
	const aes = createCipheriv('aes-256-cbc', key, IV)
	return Buffer.concat([IV, aes.update(buffer), aes.final()]) // prefix IV to the buffer
}

// encrypt AES 256 CBC with a given IV
/**
 * Encrypts with AES-256-CBC.
 *
 * @param buffer - the data
 * @param key - the 32-byte key
 * @param IV - the initialization vector
 * @returns the encrypted data, without the initialization vector
 */
export function aesEncrypWithIV(buffer: Buffer, key: Buffer, IV: Buffer) {
	const aes = createCipheriv('aes-256-cbc', key, IV)
	return Buffer.concat([aes.update(buffer), aes.final()]) // prefix IV to the buffer
}

// sign HMAC using SHA 256
/**
 * Signs data with HMAC.
 *
 * @param buffer - the data
 * @param key - the key
 * @param variant - the hash to use
 * @returns the signature
 */
export function hmacSign(
	buffer: Buffer | Uint8Array,
	key: Buffer | Uint8Array,
	variant: 'sha256' | 'sha512' = 'sha256'
) {
	return createHmac(variant, key).update(buffer).digest()
}

/**
 * Hashes data with SHA-256.
 *
 * @param buffer - the data
 * @returns the hash
 */
export function sha256(buffer: Buffer) {
	return createHash('sha256').update(buffer).digest()
}

/**
 * Turns a pairing code into an encryption key.
 *
 * @param pairingCode - the code
 * @param salt - the salt sent with it
 * @returns the 32-byte key
 */
export async function derivePairingCodeKey(pairingCode: string, salt: Buffer): Promise<Buffer> {
	// Convert inputs to formats Web Crypto API can work with
	const encoder = new TextEncoder()
	const pairingCodeBuffer = encoder.encode(pairingCode)
	const saltBuffer = new Uint8Array(salt instanceof Uint8Array ? salt : new Uint8Array(salt))

	// Import the pairing code as key material
	const keyMaterial = await subtle.importKey('raw', pairingCodeBuffer as BufferSource, { name: 'PBKDF2' }, false, [
		'deriveBits'
	])

	// Derive bits using PBKDF2 with the same parameters
	// 2 << 16 = 131,072 iterations
	const derivedBits = await subtle.deriveBits(
		{
			name: 'PBKDF2',
			salt: saltBuffer as BufferSource,
			iterations: 2 << 16,
			hash: 'SHA-256'
		},
		keyMaterial,
		32 * 8 // 32 bytes * 8 = 256 bits
	)

	return Buffer.from(derivedBits)
}
