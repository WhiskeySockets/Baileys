import { describe, expect, it, jest } from '@jest/globals'
import type { SignalDataSet, SignalKeyStore } from '../../Types'
import { initAuthCreds } from '../../Utils/auth-utils'
import { getNextPreKeys, getNextPreKeysNode } from '../../Utils/signal'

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

	it('returns the saved keys that were never confirmed again', async () => {
		const keys = memoryKeys()
		const creds = initAuthCreds()
		const { update, preKeys } = await getNextPreKeys({ creds, keys }, 5)
		const again = await getNextPreKeys({ creds: { ...creds, nextPreKeyId: update.nextPreKeyId! }, keys }, 7)

		expect(Object.keys(again.preKeys)).toHaveLength(7)
		expect(again.preKeys).toMatchObject(preKeys)
	})
})
