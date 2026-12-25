import { randomBytes } from 'crypto'
import P from 'pino'
import type { CacheStore, KeyPair, SignalDataSet, SignalDataTypeMap, SignalKeyStore } from '../../Types'
import { addTransactionCapability, makeCacheableSignalKeyStore } from '../../Utils/auth-utils'
import { releaseCachedKeys } from '../../Utils/signal-key-cache'

const logger = P({ level: 'silent' })
const makePair = (): KeyPair => ({ public: randomBytes(32), private: randomBytes(32) })

/** Keeps records in memory and notes every read */
const makeStore = () => {
	const records: { [type: string]: { [id: string]: unknown } } = {}
	const reads: { type: string; ids: string[] }[] = []
	const store: SignalKeyStore = {
		get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
			reads.push({ type, ids: [...ids] })
			const found: { [id: string]: SignalDataTypeMap[T] } = {}
			for (const id of ids) {
				const value = records[type]?.[id]
				if (value) found[id] = value as SignalDataTypeMap[T]
			}

			return found
		},
		set: async (data: SignalDataSet) => {
			for (const [type, values] of Object.entries(data)) Object.assign((records[type] ??= {}), values)
		}
	}
	return { store, reads }
}

const wrap = (store: SignalKeyStore) =>
	addTransactionCapability(store, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 1 })

describe('releaseCachedKeys', () => {
	it('drops the records of one type through the transaction layer, and no others', async () => {
		const { store, reads } = makeStore()
		const keys = wrap(makeCacheableSignalKeyStore(store, logger))
		const pairs = Object.fromEntries(Array.from({ length: 200 }, (_, id) => [id, makePair()]))
		const syncKey = { keyData: randomBytes(32) }
		const session = randomBytes(8)
		await keys.set({ 'pre-key': pairs, 'app-state-sync-key': { abc: syncKey }, session: { 'someone.0': session } })

		releaseCachedKeys(keys, 'pre-key')
		await keys.get('app-state-sync-key', ['abc'])
		await keys.get('session', ['someone.0'])
		expect(reads).toEqual([])

		// one read for the one that is used, none for asking again
		expect((await keys.get('pre-key', ['130']))['130']).toEqual(pairs[130])
		await keys.get('pre-key', ['130'])
		expect(reads).toEqual([{ type: 'pre-key', ids: ['130'] }])

		releaseCachedKeys(keys, 'app-state-sync-key')
		expect((await keys.get('app-state-sync-key', ['abc'])).abc).toEqual(syncKey)
		await keys.get('session', ['someone.0'])
		expect(reads.slice(1)).toEqual([{ type: 'app-state-sync-key', ids: ['abc'] }])
	})

	it('leaves the cache of an app alone', async () => {
		const { store, reads } = makeStore()
		const entries = new Map<string, unknown>()
		const calls: string[] = []
		const cache: CacheStore = {
			get: <T>(key: string) => entries.get(key) as T | undefined,
			set: (key, value) => {
				calls.push(`set ${key}`)
				entries.set(key, value)
			},
			del: key => {
				calls.push(`del ${key}`)
				entries.delete(key)
			},
			flushAll: () => entries.clear()
		}
		const keys = wrap(makeCacheableSignalKeyStore(store, logger, cache))
		await keys.set({ 'pre-key': { 1: makePair() } })
		releaseCachedKeys(keys, 'pre-key')
		await keys.get('pre-key', ['1'])
		expect(calls).toEqual(['set pre-key.1'])
		expect(reads).toEqual([])
	})

	it('does nothing for a store without this cache', async () => {
		const { store } = makeStore()
		const keys = wrap(store)
		await keys.set({ 'pre-key': { 1: makePair() } })
		expect(() => releaseCachedKeys(keys, 'pre-key')).not.toThrow()
		expect((await keys.get('pre-key', ['1']))['1']).toBeDefined()
	})

	it('does not let a read that began before put an older value back', async () => {
		const { store } = makeStore()
		const older = { keyData: Buffer.alloc(32, 1) }
		const newer = { keyData: Buffer.alloc(32, 2) }
		await store.set({ 'app-state-sync-key': { abc: older } })
		let answer = () => {}

		const held = new Promise<void>(resolve => (answer = resolve))
		let hold = true
		const keys = wrap(
			makeCacheableSignalKeyStore(
				{
					...store,
					get: async (type, ids) => {
						const found = await store.get(type, ids)
						if (hold) await held
						return found
					}
				},
				logger
			)
		)
		const early = keys.get('app-state-sync-key', ['abc'])
		await new Promise(resolve => setImmediate(resolve))
		hold = false
		await keys.set({ 'app-state-sync-key': { abc: newer } })
		releaseCachedKeys(keys, 'app-state-sync-key')
		answer()
		await early
		expect((await keys.get('app-state-sync-key', ['abc'])).abc).toEqual(newer)
	})
})
