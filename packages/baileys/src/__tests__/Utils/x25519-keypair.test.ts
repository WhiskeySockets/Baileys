import { describe, expect, it } from '@jest/globals'
import {
	calculateAgreement,
	calculateSignature,
	generateKeyPair as coreGenerateKeyPair,
	verifySignature
} from 'baileys-core'
import * as crypto from 'crypto'
import { initAuthCreds } from '../../Utils/auth-utils'
import { Curve, generateSignalPubKey } from '../../Utils/crypto'
import { generateOrGetPreKeys } from '../../Utils/signal'
import { generateNativeX25519KeyPair } from '../../Utils/x25519-native'

const BASEPOINT = Buffer.alloc(32)
BASEPOINT[0] = 9

const SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex')
const PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex')
const generateDer = () =>
	crypto.generateKeyPairSync('x25519', {
		publicKeyEncoding: { type: 'spki', format: 'der' },
		privateKeyEncoding: { type: 'pkcs8', format: 'der' }
	})

const expectClamped = (priv: Uint8Array) => {
	expect(priv[0]! & 7).toBe(0)
	expect(priv[31]! & 128).toBe(0)
	expect(priv[31]! & 64).toBe(64)
}

const expectBuffer32 = (buf: Uint8Array) => {
	expect(Buffer.isBuffer(buf)).toBe(true)
	expect(buf.byteLength).toBe(32)
}

const expectOwnBuffer32 = (buf: Uint8Array) => {
	expectBuffer32(buf)
	expect(buf.byteOffset).toBe(0)
	expect(buf.buffer.byteLength).toBe(32)
}

const expectMatchesCore = (pair: { public: Uint8Array; private: Uint8Array }, requireOwnMemory = false) => {
	if (requireOwnMemory) {
		expectOwnBuffer32(pair.public)
		expectOwnBuffer32(pair.private)
	} else {
		expectBuffer32(pair.public)
		expectBuffer32(pair.private)
	}

	expectClamped(pair.private)

	// Public key derived from private key by the core must match.
	const derivedPub = Buffer.from(calculateAgreement(BASEPOINT, pair.private))
	expect(derivedPub).toEqual(pair.public)

	// Shared secret both ways against a core-generated key pair must match.
	const peer = coreGenerateKeyPair()
	const s1 = Buffer.from(calculateAgreement(peer.pubKey, pair.private))
	const s2 = Buffer.from(calculateAgreement(generateSignalPubKey(pair.public), peer.privKey))
	expect(s1).toEqual(s2)

	// XEdDSA signature with the key pair must verify in the core.
	const msg = Buffer.from('baileys-x25519-keypair-test')
	const sig = calculateSignature(pair.private, msg)
	expect(verifySignature(generateSignalPubKey(pair.public), msg, sig)).toBe(true)
}

describe('Curve.generateKeyPair and generateOrGetPreKeys', () => {
	it('produces core-compatible, clamped keys owning their own 32-byte buffers on Bun', () => {
		const requireOwn = Boolean(process.versions.bun)
		for (let i = 0; i < 32; i++) {
			expectMatchesCore(Curve.generateKeyPair(), requireOwn)
		}
	})

	it('generates 812 distinct one-time pre-keys with independent buffers on Bun', () => {
		const creds = initAuthCreds()
		const { newPreKeys, lastPreKeyId, preKeysRange } = generateOrGetPreKeys(creds, 812)
		expect(lastPreKeyId).toBe(812)
		expect(preKeysRange).toEqual([1, 812])

		const requireOwn = Boolean(process.versions.bun)
		const pubs = new Set<string>()
		const privs = new Set<string>()
		const arrayBuffers = new Set<ArrayBufferLike>()
		for (let id = 1; id <= 812; id++) {
			const pair = newPreKeys[id]
			expect(pair).toBeDefined()
			if (requireOwn) {
				expectOwnBuffer32(pair!.public)
				expectOwnBuffer32(pair!.private)
				arrayBuffers.add(pair!.public.buffer)
				arrayBuffers.add(pair!.private.buffer)
			} else {
				expectBuffer32(pair!.public)
				expectBuffer32(pair!.private)
			}

			expectClamped(pair!.private)
			pubs.add(Buffer.from(pair!.public).toString('hex'))
			privs.add(Buffer.from(pair!.private).toString('hex'))
		}

		expect(pubs.size).toBe(812)
		expect(privs.size).toBe(812)
		if (requireOwn) {
			expect(arrayBuffers.size).toBe(812 * 2)
		}

		expectMatchesCore(newPreKeys[1]!, requireOwn)
		expectMatchesCore(newPreKeys[812]!, requireOwn)
	})

	it('clamps unclamped DER private keys, owns 32-byte buffers, matches the core, and wipes the temporary DER buffer', () => {
		let capturedPrivDer: Buffer | undefined
		const pair = generateNativeX25519KeyPair(() => {
			const der = generateDer()
			// Force unclamped bits (BoringSSL behavior) to verify clamping preserves the public key.
			der.privateKey[16]! |= 7
			der.privateKey[47]! &= ~64
			der.privateKey[47]! |= 128
			capturedPrivDer = der.privateKey
			return der
		})

		expect(pair).toBeDefined()
		expectMatchesCore(pair!, true)
		expect(capturedPrivDer).toBeDefined()
		expect(capturedPrivDer!.every(b => b === 0)).toBe(true)
	})

	it('returns undefined and wipes private DER when crypto throws or returns unexpected shapes', () => {
		expect(
			generateNativeX25519KeyPair(() => {
				throw new Error('unsupported')
			})
		).toBeUndefined()

		// Wrong SPKI length
		const badPubLen = generateDer()
		expect(
			generateNativeX25519KeyPair(() => ({
				publicKey: badPubLen.publicKey.subarray(0, 43),
				privateKey: badPubLen.privateKey
			}))
		).toBeUndefined()
		expect(badPubLen.privateKey.every(b => b === 0)).toBe(true)

		// Wrong PKCS#8 length
		const badPrivLen = generateDer()
		const shortPriv = Buffer.from(badPrivLen.privateKey.subarray(0, 47))
		badPrivLen.privateKey.fill(0)
		expect(
			generateNativeX25519KeyPair(() => ({
				publicKey: badPrivLen.publicKey,
				privateKey: shortPriv
			}))
		).toBeUndefined()
		expect(shortPriv.every(b => b === 0)).toBe(true)

		// Wrong SPKI prefix
		const badPubPrefix = generateDer()
		badPubPrefix.publicKey[0]! ^= 0xff
		expect(generateNativeX25519KeyPair(() => badPubPrefix)).toBeUndefined()
		expect(badPubPrefix.privateKey.every(b => b === 0)).toBe(true)

		// Wrong PKCS#8 prefix
		const badPrivPrefix = generateDer()
		badPrivPrefix.privateKey[0]! ^= 0xff
		expect(generateNativeX25519KeyPair(() => badPrivPrefix)).toBeUndefined()
		expect(badPrivPrefix.privateKey.every(b => b === 0)).toBe(true)

		// Non-Buffer values
		expect(
			generateNativeX25519KeyPair(() => ({
				publicKey: Buffer.concat([SPKI_PREFIX, Buffer.alloc(32)]).toString('base64'),
				privateKey: Buffer.concat([PKCS8_PREFIX, Buffer.alloc(32)]).toString('base64')
			}))
		).toBeUndefined()
	})

	it('keeps Node on the core and uses native crypto only on Bun', () => {
		const native = generateNativeX25519KeyPair()
		if (process.versions.bun) {
			expect(native).toBeDefined()
			expectMatchesCore(native!, true)
		} else {
			expect(native).toBeUndefined()
			// Curve.generateKeyPair still produces valid keys via the core on Node.
			expectMatchesCore(Curve.generateKeyPair())
		}
	})
})
