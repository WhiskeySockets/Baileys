import { proto } from 'protococktail'
import type { SignalDataSet, SignalKeyStore } from '../../Types'
import { applyAppStatePage, storeAppStateSyncKey } from '../../Utils/app-state'
import { encodeSyncdPatch, newLTHashState } from '../../Utils/chat-utils'

const name = 'regular'
const keyId = Buffer.from('reused-key').toString('base64')
const older = { keyData: Buffer.alloc(32, 1), timestamp: 1 }
const newer = { keyData: Buffer.alloc(32, 2), timestamp: 2 }
const authentication = { snapshot: true, patch: true }

const memoryStore = () => {
	const data: Record<string, proto.Message.IAppStateSyncKeyData> = {}
	const store = {
		get: async (_type: string, ids: string[]) =>
			Object.fromEntries(ids.flatMap(id => (data[id] ? [[id, data[id]]] : []))),
		set: async (update: SignalDataSet) => {
			for (const [id, value] of Object.entries(update['app-state-sync-key'] ?? {})) {
				if (value) data[id] = value
				else delete data[id]
			}
		}
	} as unknown as SignalKeyStore
	return { data, store }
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
})
