import { describe, expect, it, jest } from '@jest/globals'
import P from 'pino'
import type { SignalKeyStore } from '../../Types'
import { addTransactionCapability } from '../../Utils/auth-utils'

const logger = P({ level: 'silent' })
const options = { maxCommitRetries: 1, delayBetweenTriesMs: 1 }

/** A store that a database could be behind, or a simple one. */
const setup = (isDatabase: boolean) => {
	let running = 0
	let most = 0
	const get = jest.fn(async () => {
		most = Math.max(most, ++running)
		await new Promise(resolve => setImmediate(resolve))
		running--
		return {}
	})
	const store = {
		get,
		set: async () => {},
		...(isDatabase ? { lidLayout: { sessions: new Map(), senderKeys: new Set() } } : {})
	} as unknown as SignalKeyStore
	return { keys: addTransactionCapability(store, logger, options), get, most: () => most }
}

const session = (id: string) => ({ records: [{ type: 'session' as const, id }] })

describe('reads in transactions', () => {
	it('of several records run at the same time only for a database', async () => {
		for (const [isDatabase, expected] of [
			[true, 3],
			[false, 1]
		] as const) {
			const { keys, most } = setup(isDatabase)
			await Promise.all(
				['1.0', '2.0', '3.0'].map(id => keys.transactWith(session(id), async () => keys.get('session', [id])))
			)
			expect(most()).toBe(expected)
		}
	})

	it('ask a database once for a missing record, but only while nobody else can add it', async () => {
		const { keys, get } = setup(true)
		await keys.transactWith(session('1.0'), async () => {
			expect(await keys.get('session', ['1.0'])).toEqual({})
			expect(await keys.get('session', ['1.0'])).toEqual({})
			expect(get).toHaveBeenCalledTimes(1)
			// any message can bring a LID
			await keys.get('lid-mapping', ['1'])
			await keys.get('lid-mapping', ['1'])
			expect(get).toHaveBeenCalledTimes(3)
			await keys.set({ session: { '1.0': new Uint8Array(1) } })
			expect(await keys.get('session', ['1.0'])).toEqual({ '1.0': new Uint8Array(1) })
		})
	})
})
