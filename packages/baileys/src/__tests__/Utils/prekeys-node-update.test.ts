import { describe, expect, it, jest } from '@jest/globals'
import { INITIAL_PREKEY_COUNT } from '../../Defaults'
import type { SignalDataSet, SignalKeyStore } from '../../Types'
import { initAuthCreds } from '../../Utils/auth-utils'
import { getNextPreKeys, getNextPreKeysNode } from '../../Utils/signal'
import { getBinaryNodeChild, getBinaryNodeChildren } from '../../WABinary'

const memoryKeys = (): SignalKeyStore => {
	const data: Record<string, Record<string, unknown>> = {}
	return {
		get: async (type, ids) =>
			Object.fromEntries(ids.filter(id => data[type]?.[id]).map(id => [id, data[type]![id]])) as never,
		set: async (update: SignalDataSet) => {
			for (const [type, values] of Object.entries(update)) {
				data[type] = { ...data[type], ...values }
			}
		}
	}
}

describe('getNextPreKeysNode', () => {
	it('still returns the merged `update` that 7.0.x callers read, with a warning', async () => {
		const emit = jest.spyOn(process, 'emitWarning').mockImplementation(() => {})
		try {
			const creds = initAuthCreds()
			const result = await getNextPreKeysNode({ creds, keys: memoryKeys() }, 5)
			// Spreading the result must not touch the deprecated getter.
			expect(Object.keys({ ...result }).sort()).toEqual(['allocUpdate', 'commitUpdate', 'node'])
			expect(emit).not.toHaveBeenCalled()

			expect(result.update).toEqual({ ...result.allocUpdate, ...result.commitUpdate })
			expect(result.update.nextPreKeyId).toBe(creds.nextPreKeyId + 5)
			expect(result.update.firstUnuploadedPreKeyId).toBe(creds.firstUnuploadedPreKeyId + 5)
			expect(
				emit.mock.calls.filter(([, o]) => (o as { code?: string })?.code === 'BAILEYS_PREKEYS_NODE_UPDATE')
			).toHaveLength(1)
		} finally {
			emit.mockRestore()
		}
	})
})

describe('getNextPreKeys', () => {
	it('never replaces a key that another process saved in the same store', async () => {
		const keys = memoryKeys()
		// two processes that loaded the same credentials
		const creds = initAuthCreds()
		const first = await getNextPreKeys({ creds: { ...creds }, keys }, 5)
		await keys.set({ 'pre-key': { '2': null } }) // used up since
		const second = await getNextPreKeys({ creds: { ...creds }, keys }, 5)

		expect(Object.keys(first.preKeys)).toEqual(['1', '2', '3', '4', '5'])
		expect(Object.keys(second.preKeys)).toEqual(['6', '7', '8', '9', '10'])
		expect(second.update).toEqual({ nextPreKeyId: 11, firstUnuploadedPreKeyId: 11 })
		expect((await keys.get('pre-key', ['1']))['1']).toBe(first.preKeys['1'])
	})

	it('does not go back to the keys of the other process after a failed upload', async () => {
		const keys = memoryKeys()
		const creds = initAuthCreds()
		await getNextPreKeysNode({ creds: { ...creds }, keys }, 5)
		const own = { ...creds }
		const failed = await getNextPreKeysNode({ creds: own, keys }, 5)
		Object.assign(own, failed.allocUpdate)
		const { preKeys } = await getNextPreKeys({ creds: own, keys }, 5)

		expect(own).toMatchObject({ nextPreKeyId: 11, firstUnuploadedPreKeyId: 6 })
		expect(Object.keys(preKeys)).toEqual(['6', '7', '8', '9', '10'])
	})

	it.each([
		['none of them was saved', [1, 2, 3, 4, 5]],
		['one was sent and used', [2]]
	])('gives no missing ID a new key: %s', async (_, missing) => {
		const keys = memoryKeys()
		const creds = initAuthCreds()
		Object.assign(creds, (await getNextPreKeysNode({ creds, keys }, 5)).allocUpdate)
		await keys.set({ 'pre-key': Object.fromEntries(missing.map(id => [id, null])) })

		const { allocUpdate, commitUpdate, node } = await getNextPreKeysNode({ creds, keys }, 7)
		Object.assign(creds, allocUpdate)
		// the upload failed, so the next one sends the same keys again
		const again = await getNextPreKeysNode({ creds, keys }, 7)

		expect(allocUpdate).toEqual({ nextPreKeyId: 13, firstUnuploadedPreKeyId: 6 })
		expect(commitUpdate).toEqual({ firstUnuploadedPreKeyId: 13 })
		expect(getBinaryNodeChildren(getBinaryNodeChild(node, 'list'), 'key')).toHaveLength(7)
		expect(again.node).toEqual(node)
		const stored = await keys.get('pre-key', missing.map(String))
		expect(Object.keys(stored)).toEqual([])
	})

	it('continues after the keys of the store if some of the older ones are missing as well', async () => {
		const keys = memoryKeys()
		const creds = { ...initAuthCreds(), nextPreKeyId: 6, firstUnuploadedPreKeyId: 1 }
		// saved after these credentials
		const later = await getNextPreKeys({ creds: { ...creds, firstUnuploadedPreKeyId: 6 }, keys }, 5)

		const { update, preKeys } = await getNextPreKeys({ creds, keys }, 5)

		expect(Object.keys(later.preKeys)).toEqual(['6', '7', '8', '9', '10'])
		expect(Object.keys(preKeys)).toEqual(['11', '12', '13', '14', '15'])
		expect(update).toEqual({ nextPreKeyId: 16, firstUnuploadedPreKeyId: 16 })
	})

	it('reads the store once if no key is missing', async () => {
		const keys = memoryKeys()
		const creds = initAuthCreds()
		const get = jest.spyOn(keys, 'get')
		const { update } = await getNextPreKeys({ creds, keys }, 5)
		expect(get).toHaveBeenCalledTimes(1)

		await getNextPreKeys({ creds: { ...creds, nextPreKeyId: update.nextPreKeyId! }, keys }, 7)

		expect(get).toHaveBeenCalledTimes(2)
	})

	it.each([1, 3])('steps over %i saved batches with a few reads, and uses no number of them again', async batches => {
		const keys = memoryKeys()
		const creds = initAuthCreds()
		const last = batches * INITIAL_PREKEY_COUNT
		const saved = Object.fromEntries(Array.from({ length: last }, (_, i) => [i + 1, creds.noiseKey]))
		// used up since
		await keys.set({ 'pre-key': { ...saved, '2': null } })
		const get = jest.spyOn(keys, 'get')

		// such as for a retry request
		const { update, preKeys } = await getNextPreKeys({ creds, keys }, 1)

		expect(Object.keys(preKeys)).toEqual([`${last + 1}`])
		expect(update).toEqual({ nextPreKeyId: last + 2, firstUnuploadedPreKeyId: last + 2 })
		expect(get.mock.calls.length).toBeLessThan(10)
		// some stores can not read more at once
		expect(Math.max(...get.mock.calls.map(([, ids]) => ids.length))).toBeLessThanOrEqual(INITIAL_PREKEY_COUNT)
		const { 2: used, ...others } = await keys.get('pre-key', Object.keys(saved))
		expect(used).toBeUndefined()
		expect(Object.keys(others)).toHaveLength(last - 1)
		expect(Object.values(others).every(key => key === creds.noiseKey)).toBe(true)
	})

	it('takes a number as free if the store returns null for it', async () => {
		const { get, set } = memoryKeys()
		let reads = 0
		const keys: SignalKeyStore = {
			set,
			get: async (type, ids) => {
				if (++reads > 20) throw new Error('reads without end')
				return { ...Object.fromEntries(ids.map(id => [id, null])), ...(await get(type, ids)) } as never
			}
		}
		const creds = initAuthCreds()
		expect(Object.keys((await getNextPreKeys({ creds, keys }, 1)).preKeys)).toEqual(['1'])
		expect(Object.keys((await getNextPreKeys({ creds, keys }, 1)).preKeys)).toEqual(['2'])
	})

	it('returns the saved keys that were never confirmed again', async () => {
		const keys = memoryKeys()
		const creds = initAuthCreds()
		const { update, preKeys } = await getNextPreKeys({ creds, keys }, 5)
		const again = await getNextPreKeys({ creds: { ...creds, nextPreKeyId: update.nextPreKeyId! }, keys }, 7)

		expect(Object.keys(again.preKeys)).toHaveLength(7)
		expect(again.preKeys).toMatchObject(preKeys)
	})
})
