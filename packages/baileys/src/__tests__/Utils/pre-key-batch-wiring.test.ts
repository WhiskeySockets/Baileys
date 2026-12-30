import { describe, expect, it, jest } from '@jest/globals'
import * as core from 'baileys-core'

// Exercise the batch path with a deterministic spy wrapper around the core.
const batch = jest.fn((count: number, out?: Uint8Array) => {
	const bytes = out ?? new Uint8Array(count * 64)
	for (let i = 0; i < count; i++) {
		const pair = core.generateKeyPair()
		bytes.set(pair.privKey, i * 64)
		bytes.set(pair.pubKey.subarray(1), i * 64 + 32)
	}

	return bytes
})
jest.unstable_mockModule('baileys-core', () => ({ ...core, _generatePreKeyBatch: batch, __wasmSimdActive: true }))

const { initAuthCreds } = await import('../../Utils/auth-utils')
const { Curve, generateSignalPubKey } = await import('../../Utils/crypto')
const { generateOrGetPreKeys } = await import('../../Utils/signal')
const { hasNativeX25519KeyPair } = await import('../../Utils/x25519-native')

describe('Batched key generation', () => {
	it('copies four independent credential pairs and clears packed batch arrays', () => {
		const creds = initAuthCreds()
		if (hasNativeX25519KeyPair) {
			expect(batch).not.toHaveBeenCalled()
		} else {
			expect(batch).toHaveBeenCalledWith(4)
		}

		const pairs = [creds.signedIdentityKey, creds.noiseKey, creds.pairingEphemeralKeyPair, creds.signedPreKey.keyPair]
		const base = Buffer.alloc(32)
		base[0] = 9
		for (const pair of pairs) {
			expect(pair.private.buffer.byteLength).toBe(32)
			expect(pair.public.buffer.byteLength).toBe(32)
			expect(Curve.sharedKey(pair.private, base)).toEqual(pair.public)
		}

		expect(new Set(pairs.map(pair => Buffer.from(pair.public).toString('hex'))).size).toBe(4)
		expect(
			Curve.verify(
				creds.signedIdentityKey.public,
				generateSignalPubKey(creds.signedPreKey.keyPair.public),
				creds.signedPreKey.signature
			)
		).toBe(true)
		const { newPreKeys } = generateOrGetPreKeys(creds, 28)
		if (hasNativeX25519KeyPair) {
			expect(batch).not.toHaveBeenCalled()
			expect(newPreKeys[1]?.private.byteLength).toBe(32)
			expect(newPreKeys[28]?.public.byteLength).toBe(32)

			const { newPreKeys: secondBatch } = generateOrGetPreKeys(initAuthCreds(), 28)
			expect(batch).toHaveBeenLastCalledWith(28, expect.any(Uint8Array))
			expect(batch).toHaveBeenCalledTimes(1)
			expect(secondBatch[1]?.private.byteLength).toBe(32)
			expect(secondBatch[28]?.public.byteLength).toBe(32)
		} else {
			expect(batch).toHaveBeenLastCalledWith(28, expect.any(Uint8Array))
			expect(batch).toHaveBeenCalledTimes(2)
			expect(newPreKeys[1]?.private.byteLength).toBe(32)
			expect(newPreKeys[28]?.public.byteLength).toBe(32)
		}

		for (const result of batch.mock.results) {
			expect(result.type).toBe('return')
			if (result.type === 'return') expect(result.value.every(byte => byte === 0)).toBe(true)
		}
	})
})

it('gives every key half its own 32-byte backing buffer', () => {
	const { newPreKeys } = generateOrGetPreKeys(initAuthCreds(), 61)
	const pairs = Object.values(newPreKeys)
	const buffers = pairs.flatMap(pair => [pair.private.buffer, pair.public.buffer])
	expect(new Set(buffers).size).toBe(122)
	for (const pair of pairs) {
		expect(pair.private.buffer).not.toBe(pair.public.buffer)
		expect(pair.private.buffer.byteLength).toBe(32)
		expect(pair.public.buffer.byteLength).toBe(32)
	}
})

it('clears reusable scratch if the generator throws after writing to it', () => {
	const creds = initAuthCreds()
	let scratch: Uint8Array | undefined
	batch.mockImplementationOnce((_count, out) => {
		scratch = out
		out?.fill(42)
		throw new Error('batch interrupted')
	})
	expect(() => generateOrGetPreKeys(creds, 60)).toThrow('batch interrupted')
	expect(scratch?.every(byte => byte === 0)).toBe(true)
})
