import { jest } from '@jest/globals'
import type { SignalDataSet, SignalKeyStore } from '../../Types'
import { addTransactionCapability } from '../../Utils/auth-utils'
import type { ILogger } from '../../Utils/logger'
import { PreKeyManager } from '../../Utils/pre-key-manager'

const silentLogger = (): ILogger =>
	({
		level: 'silent',
		child: () => silentLogger(),
		trace: () => {},
		debug: () => {},
		info: () => {},
		warn: () => {},
		error: () => {},
		fatal: () => {}
	}) as unknown as ILogger

const makeMemoryStore = () => {
	const data: Record<string, Record<string, unknown>> = {}
	const getCalls: Array<{ type: string; ids: string[] }> = []

	const store: SignalKeyStore = {
		async get(type, ids) {
			getCalls.push({ type, ids: [...ids] })
			const bucket = data[type] ?? {}
			const out: Record<string, any> = {}
			for (const id of ids) {
				if (id in bucket) out[id] = bucket[id]
			}

			return out
		},
		async set(d: SignalDataSet) {
			for (const type in d) {
				data[type] = data[type] ?? {}
				const bucket = data[type]
				const incoming = (d as any)[type] as Record<string, unknown>
				for (const id in incoming) {
					const v = incoming[id]
					if (v === null) delete bucket[id]
					else bucket[id] = v
				}
			}
		}
	}

	return { store, data, getCalls }
}

const dummyKeyPair = (seed: number) => ({
	public: Buffer.from([seed]),
	private: Buffer.from([seed + 1])
})

describe('PreKeyManager — in-transaction deletions', () => {
	it('deletes an uncached pre-key that exists in the store during a transaction', async () => {
		const { store, data, getCalls } = makeMemoryStore()
		await store.set({ 'pre-key': { '42': dummyKeyPair(1) } })
		getCalls.length = 0

		const keys = addTransactionCapability(store, silentLogger(), {
			maxCommitRetries: 1,
			delayBetweenTriesMs: 1
		})

		await keys.transaction(async () => {
			await keys.set({ 'pre-key': { '42': null } })
			const afterDelete = await keys.get('pre-key', ['42'])
			expect(afterDelete['42']).toBeUndefined()
		}, 'tx-delete-uncached')

		expect(data['pre-key']?.['42']).toBeUndefined()
		expect(getCalls).toEqual([{ type: 'pre-key', ids: ['42'] }])
	})

	it('skips deleting an uncached pre-key that does not exist in the store during a transaction', async () => {
		const { store, getCalls } = makeMemoryStore()
		const logger = silentLogger()
		const warnSpy = jest.spyOn(logger, 'warn')
		const manager = new PreKeyManager(store, logger)

		const cache: SignalDataSet = {}
		const mutations: SignalDataSet = {}
		await manager.processOperations({ 'pre-key': { '99': null } }, 'pre-key', cache, mutations, true)

		expect(cache['pre-key']).toEqual({})
		expect(mutations['pre-key']).toEqual({})
		expect(getCalls).toEqual([{ type: 'pre-key', ids: ['99'] }])
		expect(warnSpy).toHaveBeenCalledTimes(1)
	})

	it('uses the transaction cache without querying the store when the key is already cached or deleted', async () => {
		const { store, getCalls } = makeMemoryStore()
		const manager = new PreKeyManager(store, silentLogger())

		const cache: SignalDataSet = {
			'pre-key': {
				'10': dummyKeyPair(2),
				'11': null
			}
		}
		const mutations: SignalDataSet = {}

		await manager.processOperations({ 'pre-key': { '10': null, '11': null } }, 'pre-key', cache, mutations, true)

		expect(getCalls).toHaveLength(0)
		expect(cache['pre-key']?.['10']).toBeNull()
		expect(mutations['pre-key']).toEqual({ '10': null })
	})
})

describe('overlapping pre-key operations', () => {
	const setup = async () => {
		const { store, data, getCalls } = makeMemoryStore()
		await store.set({ 'pre-key': { '42': dummyKeyPair(1) } })
		let release!: () => void
		const held = new Promise<void>(resolve => (release = resolve))
		let started!: () => void
		const reading = new Promise<void>(resolve => (started = resolve))
		const get = store.get
		store.get = async (type, ids) => {
			const snapshot = await get(type, ids)
			if (getCalls.length === 1) {
				started()
				await held
			}

			return snapshot
		}

		const keys = addTransactionCapability(store, silentLogger(), { maxCommitRetries: 1, delayBetweenTriesMs: 1 })
		return { keys, data, reading, release }
	}

	it('keeps the replacement written while a delete was looking up the old key', async () => {
		const { keys, data, reading, release } = await setup()
		await keys.transaction(async () => {
			const deleting = keys.set({ 'pre-key': { '42': null } })
			await reading
			await keys.set({ 'pre-key': { '42': dummyKeyPair(5) } })
			release()
			await deleting
		}, 'replace')
		expect(data['pre-key']?.['42']).toEqual(dummyKeyPair(5))
	})

	it('keeps a deletion when a read of the old key finishes later', async () => {
		const { keys, reading, release } = await setup()
		await keys.transaction(async () => {
			const lookup = keys.get('pre-key', ['42'])
			await reading
			await keys.set({ 'pre-key': { '42': null } })
			release()
			await lookup
			expect(await keys.get('pre-key', ['42'])).toEqual({})
		}, 'delete')
	})
})
