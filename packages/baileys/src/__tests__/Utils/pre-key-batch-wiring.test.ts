import { beforeEach, describe, expect, it, jest } from '@jest/globals'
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

const mockCore = () => {
	jest.unstable_mockModule('baileys-core', () => ({ ...core, _generatePreKeyBatch: batch, __wasmSimdActive: true }))
}

mockCore()

const { initAuthCreds } = await import('../../Utils/auth-utils')
const { Curve, generateSignalPubKey } = await import('../../Utils/crypto')
const { hasNativeX25519KeyPair } = await import('../../Utils/x25519-native')

// Load signal.ts fresh per test so module-level batch counters and scratch state never leak across tests.
const loadSignalFresh = async (tag: string): Promise<typeof import('../../Utils/signal')> => {
	if (process.versions.bun) {
		const url = new URL('../../Utils/signal.ts', import.meta.url)
		url.searchParams.set('case', tag)
		return import(url.href) as Promise<typeof import('../../Utils/signal')>
	}

	jest.resetModules()
	mockCore()
	return import('../../Utils/signal')
}

const reachBatchPath = (generateOrGetPreKeys: typeof import('../../Utils/signal').generateOrGetPreKeys) => {
	if (!hasNativeX25519KeyPair) return
	for (let i = 0; i < 8; i++) {
		generateOrGetPreKeys(initAuthCreds(), 28)
	}
}

beforeEach(() => {
	batch.mockClear()
})

describe('Batched key generation', () => {
	it('copies four independent credential pairs and clears packed batch arrays', async () => {
		const { generateOrGetPreKeys } = await loadSignalFresh('warmup')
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

			for (let i = 1; i < 8; i++) {
				const { newPreKeys: nativeBatch } = generateOrGetPreKeys(initAuthCreds(), 28)
				expect(batch).not.toHaveBeenCalled()
				expect(nativeBatch[1]?.private.byteLength).toBe(32)
				expect(nativeBatch[28]?.public.byteLength).toBe(32)
			}

			const { newPreKeys: ninthBatch } = generateOrGetPreKeys(initAuthCreds(), 28)
			expect(batch).toHaveBeenLastCalledWith(28, expect.any(Uint8Array))
			expect(batch).toHaveBeenCalledTimes(1)
			expect(ninthBatch[1]?.private.byteLength).toBe(32)
			expect(ninthBatch[28]?.public.byteLength).toBe(32)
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

it('keeps private and public halves in separate blocks', async () => {
	const { generateOrGetPreKeys } = await loadSignalFresh('buffers')
	reachBatchPath(generateOrGetPreKeys)
	batch.mockClear()

	const { newPreKeys } = generateOrGetPreKeys(initAuthCreds(), 300)
	expect(batch).toHaveBeenLastCalledWith(300, expect.any(Uint8Array))
	const pairs = Object.values(newPreKeys)
	const privates = new Set(pairs.map(pair => pair.private.buffer))
	const publics = new Set(pairs.map(pair => pair.public.buffer))
	// Node shares small blocks, Bun gives each half its own
	const blocks = process.versions.bun ? 300 : 3
	expect([privates.size, publics.size]).toEqual([blocks, blocks])
	expect(new Set([...privates, ...publics]).size).toBe(2 * blocks)
	for (const block of [...privates, ...publics]) expect(block.byteLength).toBeLessThanOrEqual(4096)
	const base = Buffer.alloc(32)
	base[0] = 9
	for (const pair of pairs) expect(Curve.sharedKey(pair.private, base)).toEqual(pair.public)

	// clearing one key leaves its neighbours alone
	const next = Buffer.from(newPreKeys[2]!.private)
	newPreKeys[1]!.private.fill(0)
	expect(newPreKeys[2]!.private).toEqual(next)
})

it('clears reusable scratch if the generator throws after writing to it', async () => {
	const { generateOrGetPreKeys } = await loadSignalFresh('cleanup')
	reachBatchPath(generateOrGetPreKeys)
	batch.mockClear()

	const creds = initAuthCreds()
	let scratch: Uint8Array | undefined
	batch.mockImplementationOnce((_count, out) => {
		scratch = out
		out?.fill(42)
		throw new Error('batch interrupted')
	})
	expect(() => generateOrGetPreKeys(creds, 60)).toThrow('batch interrupted')
	expect(scratch).toBeDefined()
	expect(scratch?.every(byte => byte === 0)).toBe(true)
})
