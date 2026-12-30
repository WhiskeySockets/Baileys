import { describe, expect, it } from '@jest/globals'
import { randomBytes } from 'node:crypto'
import {
	aesCbcDecrypt,
	aesCbcEncrypt,
	deriveSecrets,
	hkdf,
	hmacSha256,
	sha512,
	verifyMac
} from '../src/crypto.js'
import { calculateAgreement, calculateSignature, generateKeyPair, getPublicKey, verifySignature } from '../src/curve.js'
import { isSignalError } from '../src/errors.js'
import { v6Crypto, v6Curve } from './helpers.js'

const hex = (value: string) => new Uint8Array(Buffer.from(value, 'hex'))
const toHex = (value: Uint8Array) => Buffer.from(value).toString('hex')

describe('crypto', () => {
	it('matches 6.0.1 for AES-256-CBC, HMAC-SHA256 and SHA-512', () => {
		const key = randomBytes(32)
		const iv = randomBytes(16)
		const data = randomBytes(77)

		const ours = aesCbcEncrypt(key, data, iv)
		expect(toHex(ours)).toBe(v6Crypto.encrypt(key, data, iv).toString('hex'))
		expect(toHex(aesCbcDecrypt(key, ours, iv))).toBe(data.toString('hex'))
		expect(toHex(hmacSha256(key, data))).toBe(v6Crypto.calculateMAC(key, data).toString('hex'))
		expect(toHex(sha512(data))).toBe(v6Crypto.hash(data).toString('hex'))
	})

	it('returns plain Uint8Arrays, not Buffers', () => {
		const out = hmacSha256(new Uint8Array(32), new Uint8Array(1))
		expect(out.constructor).toBe(Uint8Array)
	})

	it('derives the same secrets as 6.0.1', () => {
		const input = randomBytes(32)
		const salt = randomBytes(32)
		const info = Buffer.from('WhisperRatchet')
		for (const chunks of [1, 2, 3]) {
			const ours = deriveSecrets(input, salt, info, chunks).map(toHex)
			const theirs = v6Crypto.deriveSecrets(input, salt, info, chunks).map((b: Buffer) => b.toString('hex'))
			expect(ours).toEqual(theirs)
		}
	})

	it('implements HKDF-SHA256 per RFC 5869 test case 1', () => {
		const okm = hkdf(hex('0b'.repeat(22)), hex('000102030405060708090a0b0c'), hex('f0f1f2f3f4f5f6f7f8f9'), 42)
		expect(toHex(okm)).toBe(
			'3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865'
		)
	})

	it('verifies truncated MACs', () => {
		const key = randomBytes(32)
		const data = randomBytes(10)
		const mac = hmacSha256(key, data).subarray(0, 8)
		expect(verifyMac(key, data, mac)).toBe(true)
		expect(verifyMac(key, data, new Uint8Array(8))).toBe(false)
		expect(verifyMac(key, data, new Uint8Array(0))).toBe(false)
	})

	it('reports bad padding as INVALID_MESSAGE and bad keys as INVALID_KEY', () => {
		const key = randomBytes(32)
		const iv = randomBytes(16)
		expect.assertions(2)
		// 5 bytes get 11 bytes of padding that say 11, this turns the last one into 0, which is never valid
		const ciphertext = aesCbcEncrypt(key, randomBytes(5), iv)
		const wrongIv = Uint8Array.from(iv)
		wrongIv[15]! ^= 11
		try {
			aesCbcDecrypt(key, ciphertext, wrongIv)
		} catch (error) {
			expect(isSignalError(error, 'INVALID_MESSAGE')).toBe(true)
		}

		try {
			aesCbcEncrypt(randomBytes(16), randomBytes(16), iv)
		} catch (error) {
			expect(isSignalError(error, 'INVALID_KEY')).toBe(true)
		}
	})
})

describe('curve', () => {
	it('computes the RFC 7748 X25519 test vector', () => {
		const scalar = hex('a546e36bf0527c9d3b16154b82465edd62144c0ac1fc5a18506a2244ba449ac4')
		const point = hex('e6db6867583030db3594c1a424b15f7c726624ec26b3353b10a903a6d0ab1c4c')
		expect(toHex(calculateAgreement(point, scalar))).toBe(
			'c3da55379de9c6908e94ea4df28d084f32eccf03491c71f754b4075577a28552'
		)
	})

	it('emits 0x05-prefixed public keys that 6.0.1 agrees with', () => {
		const ours = generateKeyPair()
		const theirs = v6Curve.generateKeyPair()
		expect(ours.public).toHaveLength(33)
		expect(ours.public[0]).toBe(5)

		const ourSecret = calculateAgreement(theirs.pubKey, ours.private)
		const theirSecret = v6Curve.calculateAgreement(Buffer.from(ours.public), theirs.privKey)
		expect(toHex(ourSecret)).toBe(theirSecret.toString('hex'))
	})

	it('derives the public key 6.0.1 generated for a private key', () => {
		const theirs = v6Curve.generateKeyPair()
		expect(toHex(getPublicKey(theirs.privKey))).toBe(theirs.pubKey.toString('hex'))
	})

	it('signs and verifies interchangeably with 6.0.1', () => {
		const message = randomBytes(40)
		const ours = generateKeyPair()
		const theirs = v6Curve.generateKeyPair()

		const ourSignature = calculateSignature(ours.private, message)
		expect(v6Curve.verifySignature(Buffer.from(ours.public), message, Buffer.from(ourSignature))).toBe(true)

		const theirSignature = v6Curve.calculateSignature(theirs.privKey, message)
		expect(verifySignature(theirs.pubKey, message, theirSignature)).toBe(true)
		expect(verifySignature(theirs.pubKey, randomBytes(40), theirSignature)).toBe(false)
		expect(verifySignature(theirs.pubKey, message, theirSignature.subarray(1))).toBe(false)
	})

	it('accepts raw 32-byte public keys', () => {
		const a = generateKeyPair()
		const b = generateKeyPair()
		expect(calculateAgreement(a.public.subarray(1), b.private)).toEqual(calculateAgreement(a.public, b.private))
	})

	it('rejects a malformed key with INVALID_KEY', () => {
		expect(() => calculateAgreement(new Uint8Array(10), generateKeyPair().private)).toThrow(
			expect.objectContaining({ code: 'INVALID_KEY' })
		)
	})
})
