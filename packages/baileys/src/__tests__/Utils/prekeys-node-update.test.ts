import { describe, expect, it, jest } from '@jest/globals'
import type { SignalDataSet, SignalKeyStore } from '../../Types'
import { initAuthCreds } from '../../Utils/auth-utils'
import { getNextPreKeysNode } from '../../Utils/signal'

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
