import { describe, expect, it } from '@jest/globals'
import { calculateAgreement } from 'baileys-core'
import { Curve, generateSignalPubKey } from '../../Utils/crypto'
import { nativeX25519SharedKey, toX25519PrivateKey, toX25519PublicKey } from '../../Utils/x25519-native'

describe('Curve.sharedKey', () => {
	it('matches baileys-core calculateAgreement for 32-byte and 0x05-prefixed 33-byte public keys', () => {
		for (let i = 0; i < 16; i++) {
			const a = Curve.generateKeyPair()
			const b = Curve.generateKeyPair()
			const expected = Buffer.from(calculateAgreement(generateSignalPubKey(b.public), a.private))

			expect(Curve.sharedKey(a.private, b.public)).toEqual(expected)
			expect(Curve.sharedKey(a.private, generateSignalPubKey(b.public))).toEqual(expected)
			expect(Curve.sharedKey(b.private, a.public)).toEqual(expected)
		}
	})

	it('rejects all-zero low-order public keys and invalid key lengths', () => {
		const a = Curve.generateKeyPair()
		expect(() => Curve.sharedKey(a.private, Buffer.alloc(32))).toThrow()
		expect(() => Curve.sharedKey(a.private, Buffer.alloc(30))).toThrow()
		expect(() => Curve.sharedKey(Buffer.alloc(16), a.public)).toThrow()
		const badPrefix = Buffer.concat([Buffer.from([0x04]), a.public])
		expect(() => Curve.sharedKey(a.private, badPrefix)).toThrow()
	})
})

// only used on Bun
const describeOnBun = process.versions.bun ? describe : describe.skip

describeOnBun('nativeX25519SharedKey', () => {
	it('matches the core for 32-byte and 0x05-prefixed 33-byte public keys', () => {
		const a = Curve.generateKeyPair()
		const b = Curve.generateKeyPair()
		const signalKey = generateSignalPubKey(b.public)
		const expected = Buffer.from(calculateAgreement(signalKey, a.private))

		for (const publicKey of [b.public, signalKey]) {
			expect(nativeX25519SharedKey(toX25519PrivateKey(a.private), toX25519PublicKey(publicKey))).toEqual(expected)
		}
	})

	it('leaves other key lengths and prefixes to the core', () => {
		const { public: publicKey } = Curve.generateKeyPair()
		expect(toX25519PublicKey(Buffer.concat([Buffer.from([0x04]), publicKey]))).toBeUndefined()
		expect(toX25519PublicKey(Buffer.alloc(30))).toBeUndefined()
		expect(toX25519PrivateKey(Buffer.alloc(16))).toBeUndefined()
	})
})
