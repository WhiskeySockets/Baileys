import { describe, expect, it } from '@jest/globals'
import { calculateAgreement } from 'baileys-core'
import { randomBytes } from 'crypto'
import { Curve, generateSignalPubKey } from '../../Utils/crypto'
import {
	nativeX25519SharedKey,
	sharedX25519Key,
	toX25519PrivateKey,
	toX25519PublicKey
} from '../../Utils/x25519-native'

const hex = (s: string) => Buffer.from(s, 'hex')

const coreSharedKey = (privateKey: Uint8Array, publicKey: Uint8Array) =>
	Buffer.from(calculateAgreement(generateSignalPubKey(publicKey), privateKey))

const outcome = (fn: (priv: Uint8Array, pub: Uint8Array) => Buffer, priv: Uint8Array, pub: Uint8Array) => {
	try {
		const out = fn(priv, pub)
		return `ok:${Buffer.isBuffer(out)}:${out.toString('hex')}`
	} catch (error) {
		return `err:${String(error)}`
	}
}

// RFC 7748 / Wycheproof Curve25519 small-order and non-canonical points.
const SPECIAL_POINTS: [string, Buffer][] = [
	['0', Buffer.alloc(32, 0)],
	['1', hex('01' + '00'.repeat(31))],
	['order8_a', hex('e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800')],
	['order8_b', hex('5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157')],
	['p-1', hex('ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f')],
	['p', hex('edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f')],
	['p+1', hex('eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f')],
	['p+3 (non-canonical)', hex('f0ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f')],
	['2^255-1 (non-canonical)', hex('ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f')],
	['0 + 2^255', hex('00'.repeat(31) + '80')],
	['1 + 2^255', hex('01' + '00'.repeat(30) + '80')],
	['order8_a + 2^255', hex('e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b880')],
	['order8_b + 2^255', hex('5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f11d7')],
	['p-1 + 2^255', hex('ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff')],
	['p + 2^255', hex('edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff')],
	['p+1 + 2^255', hex('eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff')],
	['2^256-1 (non-canonical)', Buffer.alloc(32, 0xff)]
]

describe('Curve.sharedKey', () => {
	it('matches baileys-core across 20,000 random unclamped keys, top-bit public keys, and 32/33-byte forms', () => {
		const count = 20_000
		const privPool = randomBytes(count * 32)
		const pubPool = randomBytes(count * 32)
		const prefixed = Buffer.allocUnsafe(33)
		prefixed[0] = 0x05

		for (let i = 0; i < count; i++) {
			const priv = privPool.subarray(i * 32, (i + 1) * 32)
			const pub = pubPool.subarray(i * 32, (i + 1) * 32)
			// Half with top bit forced on, half raw random; half 33-byte 0x05-prefixed, half 32-byte.
			if ((i & 1) === 0) pub[31]! |= 0x80
			let pubArg: Uint8Array = pub
			if ((i & 2) === 0) {
				prefixed.set(pub, 1)
				pubArg = prefixed
			}

			const actual = Curve.sharedKey(priv, pubArg)
			const expected = coreSharedKey(priv, pubArg)
			if (!actual.equals(expected)) {
				throw new Error(`mismatch at iteration ${i}: ${actual.toString('hex')} !== ${expected.toString('hex')}`)
			}
		}
	}, 30_000)

	it('matches baileys-core results and errors on all edge cases', () => {
		const priv = randomBytes(32)
		const validPub = Curve.generateKeyPair().public
		const detached = new Uint8Array(32)
		structuredClone(detached.buffer, { transfer: [detached.buffer] })

		const cases: [string, Uint8Array, Uint8Array][] = [
			['unclamped priv all-zero', Buffer.alloc(32, 0), validPub],
			['unclamped priv all-0xff', Buffer.alloc(32, 0xff), validPub],
			['wrong version byte 0x00', priv, Buffer.concat([Buffer.from([0x00]), validPub])],
			['wrong version byte 0x04', priv, Buffer.concat([Buffer.from([0x04]), validPub])],
			['wrong version byte 0x06', priv, Buffer.concat([Buffer.from([0x06]), validPub])],
			['wrong version byte 0xff', priv, Buffer.concat([Buffer.from([0xff]), validPub])],
			['pub length 0', priv, Buffer.alloc(0)],
			['pub length 16', priv, Buffer.alloc(16, 1)],
			['pub length 30', priv, Buffer.alloc(30, 1)],
			['pub length 31', priv, Buffer.alloc(31, 1)],
			['pub length 34', priv, Buffer.alloc(34, 1)],
			['priv length 0', Buffer.alloc(0), validPub],
			['priv length 16', Buffer.alloc(16, 1), validPub],
			['priv length 31', Buffer.alloc(31, 1), validPub],
			['priv length 33', Buffer.alloc(33, 1), validPub],
			['detached priv', detached, validPub],
			['detached pub', priv, detached]
		]

		for (const [name, point] of SPECIAL_POINTS) {
			cases.push([`point ${name} (32B)`, priv, point])
			cases.push([`point ${name} (33B 0x05)`, priv, Buffer.concat([Buffer.from([0x05]), point])])
		}

		for (const [, sk, pk] of cases) {
			expect(outcome(Curve.sharedKey, sk, pk)).toBe(outcome(coreSharedKey, sk, pk))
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
			expect(sharedX25519Key(a.private, publicKey)).toEqual(expected)
		}
	})

	it('leaves other key lengths, prefixes, and small-order points to the core', () => {
		const { private: privateKey, public: publicKey } = Curve.generateKeyPair()
		expect(toX25519PublicKey(Buffer.concat([Buffer.from([0x04]), publicKey]))).toBeUndefined()
		expect(toX25519PublicKey(Buffer.alloc(30))).toBeUndefined()
		expect(toX25519PrivateKey(Buffer.alloc(16))).toBeUndefined()
		expect(sharedX25519Key(privateKey, Buffer.alloc(32))).toBeUndefined()
	})
})
