import { describe, expect, it, jest } from '@jest/globals'
import * as core from 'baileys-core'

// Exercise the batch path even with the published core installed.
const batch = jest.fn((count: number) => {
	const bytes = new Uint8Array(count * 64)
	for (let i = 0; i < count; i++) {
		const pair = core.generateKeyPair()
		bytes.set(pair.privKey, i * 64)
		bytes.set(pair.pubKey.subarray(1), i * 64 + 32)
	}

	return bytes
})
jest.unstable_mockModule('baileys-core', () => ({ ...core, _generatePreKeyBatch: batch }))

const { initAuthCreds } = await import('../../Utils/auth-utils')
const { Curve, generateSignalPubKey } = await import('../../Utils/crypto')
const { generateOrGetPreKeys } = await import('../../Utils/signal')

describe('Batched key generation', () => {
	it('copies four independent credential pairs and clears both packed arrays', () => {
		const creds = initAuthCreds()
		expect(batch).toHaveBeenCalledWith(4)
		const pairs = [creds.signedIdentityKey, creds.noiseKey, creds.pairingEphemeralKeyPair, creds.signedPreKey.keyPair]
		const base = Buffer.alloc(32)
		base[0] = 9
		for (const pair of pairs) {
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
		generateOrGetPreKeys(creds, 28)
		expect(batch).toHaveBeenLastCalledWith(28)
		expect(batch).toHaveBeenCalledTimes(2)
		for (const result of batch.mock.results) {
			expect(result.type).toBe('return')
			if (result.type === 'return') expect(result.value.every(byte => byte === 0)).toBe(true)
		}
	})
})
