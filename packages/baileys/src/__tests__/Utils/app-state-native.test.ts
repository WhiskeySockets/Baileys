import { describe, expect, it, jest } from '@jest/globals'
import { expandAppStateKeys as coreExpandAppStateKeys, LTHashAntiTampering } from 'baileys-core'
import { randomBytes } from 'crypto'
import {
	expandAppStateKeysWithHkdf,
	expandAppStateMutationKeys,
	expandAppStateValueMacKey,
	ltHashSubtractThenAdd
} from '../../Utils/app-state-native'
import { LT_HASH_ANTI_TAMPERING } from '../../Utils/lt-hash'

const coreLt = new LTHashAntiTampering()

const coreKeys = (keydata: Uint8Array) => {
	const keys = coreExpandAppStateKeys(keydata)
	try {
		return {
			indexKey: Buffer.from(keys.indexKey),
			valueEncryptionKey: Buffer.from(keys.valueEncryptionKey),
			valueMacKey: Buffer.from(keys.valueMacKey),
			snapshotMacKey: Buffer.from(keys.snapshotMacKey),
			patchMacKey: Buffer.from(keys.patchMacKey)
		}
	} finally {
		keys.free()
	}
}

const expectPlainKeys32 = (keys: ReturnType<typeof expandAppStateMutationKeys>) => {
	const buffers = new Set<ArrayBufferLike>()
	for (const part of [
		keys.indexKey,
		keys.valueEncryptionKey,
		keys.valueMacKey,
		keys.snapshotMacKey,
		keys.patchMacKey
	]) {
		expect(part.constructor).toBe(Uint8Array)
		expect(Buffer.isBuffer(part)).toBe(false)
		expect(part.byteLength).toBe(32)
		expect(part.byteOffset).toBe(0)
		expect(part.buffer.byteLength).toBe(32)
		buffers.add(part.buffer)
	}

	expect(buffers.size).toBe(5)
}

const asBuffers = (keys: ReturnType<typeof expandAppStateMutationKeys>) => ({
	indexKey: Buffer.from(keys.indexKey),
	valueEncryptionKey: Buffer.from(keys.valueEncryptionKey),
	valueMacKey: Buffer.from(keys.valueMacKey),
	snapshotMacKey: Buffer.from(keys.snapshotMacKey),
	patchMacKey: Buffer.from(keys.patchMacKey)
})

const outcome = (fn: () => Uint8Array) => {
	try {
		return `ok:${Buffer.from(fn()).toString('hex')}`
	} catch (error) {
		return `err:${String(error)}`
	}
}

describe('expandAppStateMutationKeys and expandAppStateValueMacKey', () => {
	it('matches baileys-core byte-for-byte with plain 32-byte Uint8Arrays across random, short, long, empty, and offset keys', () => {
		const pool = randomBytes(128)
		const cases: Uint8Array[] = [
			new Uint8Array(0),
			randomBytes(16),
			randomBytes(32),
			randomBytes(64),
			pool.subarray(17, 49),
			...Array.from({ length: 64 }, () => randomBytes(32))
		]

		for (const key of cases) {
			const expected = coreKeys(key)
			const viaHkdf = expandAppStateKeysWithHkdf(key)
			const viaActive = expandAppStateMutationKeys(key)
			expectPlainKeys32(viaHkdf)
			expectPlainKeys32(viaActive)
			expect(asBuffers(viaHkdf)).toEqual(expected)
			expect(asBuffers(viaActive)).toEqual(expected)
			expect(expandAppStateValueMacKey(key)).toEqual(expected.valueMacKey)
		}
	})

	it('matches baileys-core TypeError on a detached buffer', () => {
		const detached = new Uint8Array(32)
		structuredClone(detached.buffer, { transfer: [detached.buffer] })

		const errName = (fn: () => unknown) => {
			try {
				fn()
				return 'ok'
			} catch (error) {
				return (error as { name?: string })?.name ?? String(error)
			}
		}

		expect(errName(() => expandAppStateMutationKeys(detached))).toBe('TypeError')
		expect(errName(() => expandAppStateValueMacKey(detached))).toBe('TypeError')
		expect(errName(() => coreKeys(detached))).toBe('TypeError')
	})
})

describe('ltHashSubtractThenAdd and LT_HASH_ANTI_TAMPERING', () => {
	it('matches baileys-core byte-for-byte across random batches, wrap-around, order, and offsets', () => {
		const pool = randomBytes(400)
		const items = [randomBytes(32), randomBytes(32), randomBytes(16), randomBytes(64), pool.subarray(19, 51)]

		const fixedCases: [Uint8Array, Uint8Array[], Uint8Array[]][] = [
			[new Uint8Array(128), [], []],
			[new Uint8Array(128), items, []],
			[new Uint8Array(128).fill(0xff), [], items],
			[new Uint8Array(128).fill(0xff), items.slice(0, 2), items.slice(2)],
			[new Uint8Array(128).fill(0x80), items, items.slice().reverse()],
			[pool.subarray(13, 141), [items[0]!], [items[1]!]]
		]

		for (const [base, sub, add] of fixedCases) {
			const before = Buffer.from(base)
			const actual = ltHashSubtractThenAdd(base, sub, add)
			const expected = coreLt.subtractThenAdd(base, sub, add)
			expect(actual.constructor).toBe(Uint8Array)
			expect(Buffer.isBuffer(actual)).toBe(false)
			expect(actual.byteLength).toBe(128)
			expect(actual.byteOffset).toBe(0)
			expect(actual.buffer.byteLength).toBe(128)
			expect(Buffer.from(actual)).toEqual(Buffer.from(expected))
			expect(Buffer.from(base)).toEqual(before)
		}

		const start = randomBytes(128)
		const [a, b, c, d] = Array.from({ length: 4 }, () => randomBytes(32)) as [Buffer, Buffer, Buffer, Buffer]
		const combined = ltHashSubtractThenAdd(start, [a, b], [c, d])
		const reordered = ltHashSubtractThenAdd(start, [b, a], [d, c])
		const sequential = ltHashSubtractThenAdd(ltHashSubtractThenAdd(start, [a], [c]), [b], [d])
		expect(Buffer.from(combined)).toEqual(Buffer.from(reordered))
		expect(Buffer.from(combined)).toEqual(Buffer.from(sequential))
		expect(Buffer.from(ltHashSubtractThenAdd(start, [a, b], [b, a]))).toEqual(Buffer.from(start))
		expect(Buffer.from(combined)).toEqual(Buffer.from(coreLt.subtractThenAdd(start, [a, b], [c, d])))

		for (let i = 0; i < 100; i++) {
			const base = randomBytes(128)
			const sub = Array.from({ length: i % 5 }, () => randomBytes(32))
			const add = Array.from({ length: (i + 2) % 5 }, () => randomBytes(32))
			expect(Buffer.from(ltHashSubtractThenAdd(base, sub, add))).toEqual(
				Buffer.from(coreLt.subtractThenAdd(base, sub, add))
			)
		}
	})

	it('matches baileys-core results and errors on empty items, wrong lengths, and detached inputs', () => {
		const validBase = randomBytes(128)
		const item = randomBytes(32)
		const detachedBase = new Uint8Array(128)
		structuredClone(detachedBase.buffer, { transfer: [detachedBase.buffer] })
		const detachedItem = new Uint8Array(32)
		structuredClone(detachedItem.buffer, { transfer: [detachedItem.buffer] })

		const cases: [Uint8Array, Uint8Array[], Uint8Array[]][] = [
			[validBase, [], [new Uint8Array(0)]],
			[validBase, [new Uint8Array(0)], [item]],
			[new Uint8Array(0), [], []],
			[new Uint8Array(127), [item], []],
			[new Uint8Array(129), [], [item]],
			[detachedBase, [], []],
			[validBase, [detachedItem], []],
			[validBase, [], [detachedItem]]
		]

		for (const [base, sub, add] of cases) {
			expect(outcome(() => ltHashSubtractThenAdd(base, sub, add))).toBe(
				outcome(() => coreLt.subtractThenAdd(base, sub, add))
			)
		}
	})

	it('keeps exported LT_HASH_ANTI_TAMPERING untouched for structuredClone and prototype spies', () => {
		expect(LT_HASH_ANTI_TAMPERING).toBeInstanceOf(LTHashAntiTampering)
		expect(Object.prototype.hasOwnProperty.call(LT_HASH_ANTI_TAMPERING, 'subtractThenAdd')).toBe(false)
		expect(() => structuredClone(LT_HASH_ANTI_TAMPERING)).not.toThrow()

		const spy = jest.spyOn(LTHashAntiTampering.prototype, 'subtractThenAdd')
		try {
			LT_HASH_ANTI_TAMPERING.subtractThenAdd(new Uint8Array(128), [], [randomBytes(32)])
			expect(spy).toHaveBeenCalledTimes(1)
		} finally {
			spy.mockRestore()
		}
	})
})
