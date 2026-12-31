import { proto } from 'protococktail'
import type { SignalDataSet, SignalKeyStore } from '../../Types'
import { applyAppStatePage, storeAppStateSyncKey, storeAppStateSyncKeys } from '../../Utils/app-state'
import { encodeSyncdPatch, newLTHashState } from '../../Utils/chat-utils'

const name = 'regular'
const keyId = Buffer.from('reused-key').toString('base64')
const older = { keyData: Buffer.alloc(32, 1), timestamp: 1 }
const newer = { keyData: Buffer.alloc(32, 2), timestamp: 2 }
const authentication = { snapshot: true, patch: true }

const memoryStore = (initial: Record<string, proto.Message.IAppStateSyncKeyData> = {}) => {
	const data: Record<string, proto.Message.IAppStateSyncKeyData> = { ...initial }
	const gets: string[][] = []
	const sets: Record<string, proto.Message.IAppStateSyncKeyData | null | undefined>[] = []
	const store = {
		get: async (_type: string, ids: string[]) => {
			gets.push([...ids])
			return Object.fromEntries(ids.flatMap(id => (data[id] ? [[id, data[id]]] : [])))
		},
		set: async (update: SignalDataSet) => {
			sets.push({ ...(update['app-state-sync-key'] ?? {}) })
			for (const [id, value] of Object.entries(update['app-state-sync-key'] ?? {})) {
				if (value) data[id] = value
				else delete data[id]
			}
		}
	} as unknown as SignalKeyStore
	return { data, gets, sets, store }
}

const snapshotWith = async (key: typeof older) => {
	const { patch, state } = await encodeSyncdPatch(
		{
			type: name,
			index: ['label_edit', '1'],
			syncAction: { labelEditAction: { name: 'Label', color: 1 } },
			apiVersion: 3,
			operation: proto.SyncdMutation.SyncdOperation.SET
		},
		keyId,
		newLTHashState(),
		async () => key
	)
	return {
		version: { version: state.version },
		keyId: patch.keyId,
		mac: patch.snapshotMac,
		records: patch.mutations?.flatMap(mutation => (mutation.record ? [mutation.record] : []))
	}
}

describe('app-state sync key id reuse', () => {
	it('keeps the earlier key when a key id is shared again with different key data', async () => {
		const { data, store } = memoryStore()
		expect(await storeAppStateSyncKey(store, keyId, older)).toBe(false)
		expect(await storeAppStateSyncKey(store, keyId, older)).toBe(false)
		expect(await storeAppStateSyncKey(store, keyId, newer)).toBe(true)
		expect(data[keyId]).toBe(newer)
		expect(data[`${keyId}.1`]).toBe(older)
	})

	it('keeps the most recently replaced keys and drops the oldest', async () => {
		const { data, store } = memoryStore()
		const keys = [1, 2, 3, 4, 5, 6].map(n => ({ keyData: Buffer.alloc(32, n), timestamp: n }))
		for (const key of keys) await storeAppStateSyncKey(store, keyId, key)
		expect(data[keyId]).toBe(keys[5])
		expect(data[`${keyId}.1`]).toBe(keys[4])
		expect(data[`${keyId}.2`]).toBe(keys[3])
		expect(data[`${keyId}.3`]).toBe(keys[2])

		// a key shared again moves back to the plain id without a duplicate slot
		expect(await storeAppStateSyncKey(store, keyId, keys[3]!)).toBe(true)
		expect(data[keyId]).toBe(keys[3])
		expect(data[`${keyId}.1`]).toBe(keys[5])
		expect(data[`${keyId}.2`]).toBe(keys[4])
		expect(data[`${keyId}.3`]).toBe(keys[2])
	})

	it('decodes records encrypted with the earlier key of a reused key id', async () => {
		const snapshot = await snapshotWith(older)
		const onlyNewer = async () => ({ [keyId]: newer })
		await expect(
			applyAppStatePage(name, { snapshot, patches: [] }, newLTHashState(), onlyNewer, {}, undefined, authentication)
		).rejects.toThrow()

		const both = async () => ({ [keyId]: newer, [`${keyId}.1`]: older })
		const restored = await applyAppStatePage(
			name,
			{ snapshot, patches: [] },
			newLTHashState(),
			both,
			{},
			undefined,
			authentication
		)
		expect(Object.values(restored.mutations)[0]?.syncAction.value?.labelEditAction?.name).toBe('Label')
	})

	describe('batched storeAppStateSyncKeys', () => {
		const makeKey = (n: number): proto.Message.IAppStateSyncKeyData => ({
			keyData: Buffer.alloc(32, n),
			timestamp: n
		})

		it('saves 70 fresh keys with one get (plain ids only) and one set', async () => {
			const { data, gets, sets, store } = memoryStore()
			const entries = Array.from({ length: 70 }, (_, i) => {
				const buf = Buffer.alloc(6)
				buf.writeUInt32BE(i + 1, 2)
				return { keyId: buf.toString('base64'), keyData: makeKey((i % 250) + 1) }
			})

			const replaced = await storeAppStateSyncKeys(store, entries)
			expect(replaced).toEqual([])
			expect(gets).toHaveLength(1)
			expect(gets[0]).toHaveLength(70)
			expect(sets).toHaveLength(1)
			expect(Object.keys(data)).toHaveLength(70)
		})

		it('matches sequential storage for pre-existing .1..3 versions, damaged rows, and duplicates in one share', async () => {
			const k1 = Buffer.from('key-01').toString('base64')
			const k2 = Buffer.from('key-02').toString('base64')
			const k3 = Buffer.from('key-03').toString('base64')
			const k4 = Buffer.from('key-04').toString('base64')
			const damaged = { keyData: Buffer.alloc(0), timestamp: 0 }

			const initial: Record<string, proto.Message.IAppStateSyncKeyData> = {
				// Pre-existing full .1..3 history
				[k1]: makeKey(10),
				[`${k1}.1`]: makeKey(11),
				[`${k1}.2`]: makeKey(12),
				[`${k1}.3`]: makeKey(13),
				// Damaged current row + valid .1 + damaged .2
				[k2]: damaged,
				[`${k2}.1`]: makeKey(21),
				[`${k2}.2`]: damaged,
				// Valid current row + damaged .1 and .2 slots
				[k3]: makeKey(30),
				[`${k3}.1`]: damaged,
				[`${k3}.2`]: {}
			}

			const entries = [
				// Re-share existing .2 key on k1 -> moves back to plain id without duplicate slot
				{ keyId: k1, keyData: makeKey(12) },
				// Damaged current row on k2 overwritten, then replaced again in the same share -> shifts & keeps .1
				{ keyId: k2, keyData: makeKey(22) },
				{ keyId: k2, keyData: makeKey(23) },
				// Duplicate identical bytes on k2 -> no extra shift
				{ keyId: k2, keyData: makeKey(23) },
				// Valid k3 replaced -> damaged .1/.2 cleared
				{ keyId: k3, keyData: makeKey(31) },
				// Brand-new k4 repeated 5 times with distinct keys in one share -> keeps newest 4
				{ keyId: k4, keyData: makeKey(41) },
				{ keyId: k4, keyData: makeKey(42) },
				{ keyId: k4, keyData: makeKey(43) },
				{ keyId: k4, keyData: makeKey(44) },
				{ keyId: k4, keyData: makeKey(45) }
			]

			const seq = memoryStore(initial)
			const seqReplaced: string[] = []
			for (const entry of entries) {
				if (await storeAppStateSyncKey(seq.store, entry.keyId, entry.keyData)) {
					seqReplaced.push(entry.keyId)
				}
			}

			const batched = memoryStore(initial)
			const batchedReplaced = await storeAppStateSyncKeys(batched.store, entries)

			expect(batchedReplaced).toEqual(seqReplaced)
			expect(batchedReplaced).toEqual([k1, k2, k3, k4, k4, k4, k4])
			expect(batched.data).toEqual(seq.data)
			expect(batched.data[k1]).toEqual(makeKey(12))
			expect(batched.data[`${k1}.1`]).toEqual(makeKey(10))
			expect(batched.data[`${k1}.2`]).toEqual(makeKey(11))
			expect(batched.data[`${k1}.3`]).toEqual(makeKey(13))
			expect(batched.data[k2]).toEqual(makeKey(23))
			expect(batched.data[`${k2}.1`]).toEqual(makeKey(22))
			expect(batched.data[`${k2}.2`]).toEqual(makeKey(21))
			expect(batched.data[`${k2}.3`]).toBeUndefined()
			expect(batched.data[k3]).toEqual(makeKey(31))
			expect(batched.data[`${k3}.1`]).toEqual(makeKey(30))
			expect(batched.data[`${k3}.2`]).toBeUndefined()
			expect(batched.data[k4]).toEqual(makeKey(45))
			expect(batched.data[`${k4}.1`]).toEqual(makeKey(44))
			expect(batched.data[`${k4}.2`]).toEqual(makeKey(43))
			expect(batched.data[`${k4}.3`]).toEqual(makeKey(42))
			expect(batched.sets).toHaveLength(1)
		})
	})
})
