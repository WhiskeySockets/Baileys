import P from 'pino'
import { LIDMappingStore } from '../../Signal/lid-mapping'
import type { CacheStore, SignalDataSet, SignalKeyStore } from '../../Types'
import { addTransactionCapability, makeCacheableSignalKeyStore } from '../../Utils/auth-utils'

const logger = P({ level: 'silent' })

/** A store that counts its reads and can be told to wait or to fail */
const makeStore = () => {
	const saved: Record<string, Record<string, unknown>> = {}
	const control = {
		reads: 0,
		beforeRead: async () => {},
		beforeSave: async () => {},
		saved
	}
	const store: SignalKeyStore = {
		async get(type, ids) {
			control.reads++
			const found = Object.fromEntries(ids.map(id => [id, saved[type]?.[id]]))
			await control.beforeRead()
			return found as never
		},
		async set(data: SignalDataSet) {
			await control.beforeSave()
			for (const [type, records] of Object.entries(data)) {
				Object.assign((saved[type] ??= {}), records)
			}
		},
		async clear() {
			for (const type in saved) delete saved[type]
		}
	}
	return { store, control }
}

const pairs = (value: Record<string, string | null>) => ({ 'lid-mapping': value }) as SignalDataSet

const gate = () => {
	let open!: () => void
	const opened = new Promise<void>(resolve => (open = resolve))
	return { open, opened }
}

describe('LID pairs in makeCacheableSignalKeyStore', () => {
	it('does not keep them, as the LID mapping has its own cache, but keeps other records', async () => {
		const { store, control } = makeStore()
		const keys = makeCacheableSignalKeyStore(store, logger)
		await keys.set({ ...pairs({ '1': '2', '2_reverse': '1' }), session: { a: new Uint8Array([1]) } })

		expect(await keys.get('session', ['a'])).toEqual({ a: new Uint8Array([1]) })
		expect(control.reads).toBe(0)
		expect(await keys.get('lid-mapping', ['1', '2_reverse', 'unknown'])).toEqual({ '1': '2', '2_reverse': '1' })
		expect(await keys.get('lid-mapping', ['1'])).toEqual({ '1': '2' })
		expect(control.reads).toBe(2)
	})

	it('leaves out deleted pairs and asks for nothing without IDs', async () => {
		const { store, control } = makeStore()
		const keys = makeCacheableSignalKeyStore(store, logger)
		await keys.set(pairs({ '1': '2' }))
		await keys.set(pairs({ '1': null }))
		expect(control.saved['lid-mapping']).toEqual({ '1': null })
		expect(await keys.get('lid-mapping', ['1'])).toEqual({})
		expect(await keys.get('lid-mapping', [])).toEqual({})
		expect(control.reads).toBe(1)
	})

	it('still keeps them in a cache that was passed in', async () => {
		const { store, control } = makeStore()
		const entries = new Map<string, unknown>()
		const cache: CacheStore = {
			get: <T>(key: string) => entries.get(key) as T | undefined,
			set: (key, value) => void entries.set(key, value),
			del: key => void entries.delete(key),
			flushAll: () => entries.clear()
		}
		const keys = makeCacheableSignalKeyStore(store, logger, cache)
		await keys.set(pairs({ '1': '2' }))
		expect(await keys.get('lid-mapping', ['1'])).toEqual({ '1': '2' })
		expect(entries.get('lid-mapping.1')).toBe('2')
		expect(control.reads).toBe(0)
	})

	it('waits for a save of the same pair that has begun', async () => {
		const { store, control } = makeStore()
		const keys = makeCacheableSignalKeyStore(store, logger)
		await keys.set(pairs({ '1': 'old', '3': '4' }))
		const { open, opened } = gate()
		control.beforeSave = () => opened
		const save = keys.set(pairs({ '1': 'new' }))
		const read = keys.get('lid-mapping', ['1'])
		// another pair doesn't have to wait
		expect(await keys.get('lid-mapping', ['3'])).toEqual({ '3': '4' })
		open()
		expect(await read).toEqual({ '1': 'new' })
		await save
	})

	it('gives no old pair after a newer one was saved, also when the read began before', async () => {
		const { store, control } = makeStore()
		const keys = makeCacheableSignalKeyStore(store, logger)
		await keys.set(pairs({ '1': 'old', '2': 'old', '3': 'old' }))
		const { open, opened } = gate()
		control.beforeRead = () => opened
		const read = keys.get('lid-mapping', ['1', '2', '3'])
		await new Promise(resolve => setTimeout(resolve, 5))
		await keys.set(pairs({ '1': 'new', '2': null, '9': 'other' }))
		open()
		expect(await read).toEqual({ '1': 'new', '3': 'old' })
	})

	it('saves pairs while the store does not answer a read of them', async () => {
		const { store, control } = makeStore()
		const keys = makeCacheableSignalKeyStore(store, logger)
		control.beforeRead = () => new Promise(() => {})
		void keys.get('lid-mapping', ['1'])
		await new Promise(resolve => setTimeout(resolve, 5))
		await keys.set(pairs({ '1': '2' }))
		control.beforeRead = async () => {}
		expect(await keys.get('lid-mapping', ['1'])).toEqual({ '1': '2' })
	})

	it('passes on a read that failed and does not tell a running read about a save that failed', async () => {
		const { store, control } = makeStore()
		const keys = makeCacheableSignalKeyStore(store, logger)
		await keys.set(pairs({ '1': 'old' }))
		control.beforeRead = async () => {
			throw new Error('no connection')
		}

		await expect(keys.get('lid-mapping', ['1'])).rejects.toThrow('no connection')
		const { open, opened } = gate()
		control.beforeRead = () => opened
		control.beforeSave = async () => {
			throw new Error('disk full')
		}

		const read = keys.get('lid-mapping', ['1'])
		await new Promise(resolve => setTimeout(resolve, 5))
		await expect(keys.set(pairs({ '1': 'new' }))).rejects.toThrow('disk full')
		open()
		expect(await read).toEqual({ '1': 'old' })
	})

	it('gives what the store has after a save that failed, and nothing after clear()', async () => {
		const { store, control } = makeStore()
		const keys = makeCacheableSignalKeyStore(store, logger)
		await keys.set(pairs({ '1': 'old' }))
		control.beforeSave = async () => {
			throw new Error('disk full')
		}

		await expect(keys.set(pairs({ '1': 'new' }))).rejects.toThrow('disk full')
		expect(await keys.get('lid-mapping', ['1'])).toEqual({ '1': 'old' })
		await keys.clear!()
		expect(await keys.get('lid-mapping', ['1'])).toEqual({})
	})

	it('costs the LID mapping no reads for pairs it has saved or looked up', async () => {
		const { store, control } = makeStore()
		const keys = addTransactionCapability(makeCacheableSignalKeyStore(store, logger), logger, {
			maxCommitRetries: 1,
			delayBetweenTriesMs: 1
		})
		const open = () => new LIDMappingStore(keys, logger)
		const group = Array.from({ length: 256 }, (_, i) => ({ pn: `${1000 + i}@s.whatsapp.net`, lid: `${9000 + i}@lid` }))
		const mapping = open()
		await mapping.storeLIDPNMappings(group)
		control.reads = 0
		await mapping.storeLIDPNMappings(group)
		for (const { pn, lid } of group) {
			expect(await mapping.getLIDForPN(pn)).toBe(lid)
			expect(await mapping.getPNForLID(lid)).toBe(pn)
		}

		expect(control.reads).toBe(0)
	})
})
