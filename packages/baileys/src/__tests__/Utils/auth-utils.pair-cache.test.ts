import P from 'pino'
import { LIDMappingStore } from '../../Signal/lid-mapping'
import type { CacheStore, SignalDataSet, SignalKeyStore } from '../../Types'
import { addTransactionCapability, makeCacheableSignalKeyStore } from '../../Utils/auth-utils'

const logger = P({ level: 'silent' })

/** Something to wait for: `reached` when it began, and it ends with `open()` */
const makeGate = () => {
	let open!: () => void
	let reach!: () => void
	const opened = new Promise<void>(resolve => (open = resolve))
	const reached = new Promise<void>(resolve => (reach = resolve))
	return {
		open,
		reached,
		wait: () => {
			reach()
			return opened
		}
	}
}

/** A store that counts its reads, and whose next calls can be told to wait or to fail */
const makeStore = () => {
	const saved: Record<string, Record<string, unknown>> = {}
	const control = {
		reads: 0,
		saved,
		/** each one is for a single call, before the store does something */
		reading: [] as (() => Promise<void>)[],
		saving: [] as (() => Promise<void>)[],
		/** after the store has looked up the values, or has deleted everything */
		answering: [] as (() => Promise<void>)[],
		cleared: [] as (() => Promise<void>)[]
	}
	const store: SignalKeyStore = {
		async get(type, ids) {
			control.reads++
			await control.reading.shift()?.()
			const found = Object.fromEntries(ids.map(id => [id, saved[type]?.[id]]))
			await control.answering.shift()?.()
			return found as never
		},
		async set(data: SignalDataSet) {
			await control.saving.shift()?.()
			for (const [type, records] of Object.entries(data)) {
				Object.assign((saved[type] ??= {}), records)
			}
		},
		async clear() {
			for (const type in saved) delete saved[type]
			await control.cleared.shift()?.()
		}
	}
	return { store, control }
}

const pairs = (value: Record<string, string | null>) => ({ 'lid-mapping': value }) as SignalDataSet
const withTransactions = (keys: SignalKeyStore) =>
	addTransactionCapability(keys, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 1 })
const people = (count: number) =>
	Array.from({ length: count }, (_, i) => ({ pn: `${1000 + i}@s.whatsapp.net`, lid: `${9000 + i}@lid` }))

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
		expect(control.reads).toBe(0)

		control.saved['lid-mapping']!['3'] = '4'
		await keys.get('lid-mapping', ['3'])
		await keys.get('lid-mapping', ['3'])
		expect(control.reads).toBe(1)
		expect([...entries.keys()].sort()).toEqual(['lid-mapping.1', 'lid-mapping.3'])
	})

	it('gives a running read the value that was saved in the meantime, until all reads have ended', async () => {
		const { store, control } = makeStore()
		const keys = makeCacheableSignalKeyStore(store, logger)
		await keys.set(pairs({ '1': 'old', '2': 'old' }))
		const [first, second] = [makeGate(), makeGate()]
		control.answering.push(first.wait, second.wait)

		const firstRead = keys.get('lid-mapping', ['1', '2'])
		await first.reached
		const secondRead = keys.get('lid-mapping', ['1'])
		await second.reached
		await keys.set(pairs({ '1': 'new' }))

		first.open()
		expect(await firstRead).toEqual({ '1': 'new', '2': 'old' })
		second.open()
		expect(await secondRead).toEqual({ '1': 'new' })

		// nothing is left: a change behind our back is seen
		control.saved['lid-mapping'] = { '1': 'other', '2': 'other' }
		expect(await keys.get('lid-mapping', ['1', '2'])).toEqual({ '1': 'other', '2': 'other' })
	})

	it('keeps nothing after a read that failed', async () => {
		const { store, control } = makeStore()
		const keys = makeCacheableSignalKeyStore(store, logger)
		const gate = makeGate()
		control.answering.push(async () => {
			await gate.wait()
			throw new Error('connection lost')
		})

		const read = keys.get('lid-mapping', ['1'])
		await gate.reached
		await keys.set(pairs({ '1': 'new' }))
		gate.open()
		await expect(read).rejects.toThrow('connection lost')

		control.saved['lid-mapping'] = { '1': 'other' }
		expect(await keys.get('lid-mapping', ['1'])).toEqual({ '1': 'other' })
	})

	it('waits for a save that is running, and gives the old value when it fails', async () => {
		const { store, control } = makeStore()
		const keys = makeCacheableSignalKeyStore(store, logger)
		await keys.set(pairs({ '1': 'old' }))
		const gate = makeGate()
		control.saving.push(async () => {
			await gate.wait()
			throw new Error('disk full')
		})

		const save = keys.set(pairs({ '1': 'new' }))
		await gate.reached
		const read = keys.get('lid-mapping', ['1'])
		gate.open()
		await expect(save).rejects.toThrow('disk full')
		expect(await read).toEqual({ '1': 'old' })
	})

	it('lets a pair be read and saved while a list read waits for the save of another one', async () => {
		const { store, control } = makeStore()
		const keys = makeCacheableSignalKeyStore(store, logger)
		await keys.set(pairs({ '1': 'old', '2': 'old' }))
		const gate = makeGate()
		control.saving.push(gate.wait)

		const save = keys.set(pairs({ '2': 'new' }))
		await gate.reached
		const list = keys.get('lid-mapping', ['1', '2'])
		await keys.set(pairs({ '1': 'new' }))
		expect(await keys.get('lid-mapping', ['1'])).toEqual({ '1': 'new' })
		gate.open()
		await save
		expect(await list).toEqual({ '1': 'new', '2': 'new' })
	}, 2000)

	it('leaves no old reverse pair when clear() is confirmed late', async () => {
		const { store, control } = makeStore()
		const keys = makeCacheableSignalKeyStore(store, logger)
		const [clearing, reading] = [makeGate(), makeGate()]
		control.cleared.push(clearing.wait)
		const clear = keys.clear!()
		await clearing.reached
		await keys.set(pairs({ '1': '2', '2_reverse': '1' }))

		control.reading.push(reading.wait)
		const mapping = new LIDMappingStore(withTransactions(keys), logger)
		const move = mapping.storeLIDPNMappings([{ pn: '1@s.whatsapp.net', lid: '3@lid' }])
		await reading.reached
		clearing.open()
		await clear
		reading.open()
		await move

		expect(await keys.get('lid-mapping', ['1', '2_reverse', '3_reverse'])).toEqual({ '1': '3', '3_reverse': '1' })
		mapping.close()
	})

	it.each([
		['LID', (pn: number, lid: number) => ({ pn: `${pn}@s.whatsapp.net`, lid: `${lid}@lid` }), '10_reverse'],
		['phone number', (lid: number, pn: number) => ({ pn: `${pn}@s.whatsapp.net`, lid: `${lid}@lid` }), '10']
	])('keeps a pair that another socket saves for a former %s while a save waits', async (_, pair, key) => {
		const { store, control } = makeStore()
		const keys = makeCacheableSignalKeyStore(store, logger)
		const [first, second] = [0, 1].map(() => new LIDMappingStore(withTransactions(keys), logger)) as [
			LIDMappingStore,
			LIDMappingStore
		]
		await first.storeLIDPNMappings([pair(1, 10)])
		await second.storeLIDPNMappings([pair(1, 11)])

		// the first socket still remembers 10, and its next save waits for this one
		const gate = makeGate()
		control.saving.push(gate.wait)
		const slow = first.storeLIDPNMappings([pair(99, 100)])
		await gate.reached
		const move = first.storeLIDPNMappings([pair(1, 12)])
		await new Promise(resolve => setImmediate(resolve))
		await second.storeLIDPNMappings([pair(2, 10)])
		expect(control.saved['lid-mapping']![key]).toBe('2')
		gate.open()
		await Promise.all([slow, move])

		expect(control.saved['lid-mapping']![key]).toBe('2')
		first.close()
		second.close()
	})

	it('costs the LID mapping no reads for pairs it has saved', async () => {
		const { store, control } = makeStore()
		const mapping = new LIDMappingStore(withTransactions(makeCacheableSignalKeyStore(store, logger)), logger)
		const group = people(256)
		await mapping.storeLIDPNMappings(group)
		control.reads = 0
		await mapping.storeLIDPNMappings(group)
		for (const { pn, lid } of group) {
			expect(await mapping.getLIDForPN(pn)).toBe(lid)
			expect(await mapping.getPNForLID(lid)).toBe(pn.replace('@', ':0@'))
		}

		expect(control.reads).toBe(0)
		mapping.close()
	})

	it.each(['getLIDForPN', 'getPNForLID'] as const)('costs the LID mapping one read per pair for %s', async lookUp => {
		const { store, control } = makeStore()
		const keys = withTransactions(makeCacheableSignalKeyStore(store, logger))
		const group = people(20)
		const before = new LIDMappingStore(keys, logger)
		await before.storeLIDPNMappings(group)
		before.close()

		const mapping = new LIDMappingStore(keys, logger)
		const lookUpAll = async () => {
			const found: (string | null)[] = []
			for (const { pn, lid } of group) found.push(await mapping[lookUp](lookUp === 'getLIDForPN' ? pn : lid))
			return found
		}

		control.reads = 0
		const first = await lookUpAll()
		expect(first).not.toContain(null)
		expect(control.reads).toBe(group.length)
		expect(await lookUpAll()).toEqual(first)
		expect(control.reads).toBe(group.length)
		mapping.close()
	})
})
