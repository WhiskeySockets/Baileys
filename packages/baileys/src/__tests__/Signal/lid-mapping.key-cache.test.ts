import { afterEach, describe, expect, it } from '@jest/globals'
import P from 'pino'
import { LIDMappingStore } from '../../Signal/lid-mapping'
import type { SignalDataSet, SignalKeyStore } from '../../Types'
import { addTransactionCapability, makeCacheableSignalKeyStore } from '../../Utils/auth-utils'
import { TtlCache } from '../../Utils/ttl-cache'

const logger = P({ level: 'silent' })

type Rows = Record<string, unknown>

/** A key store in memory that counts its reads and can be held up */
const makeStore = () => {
	const rows: Record<string, Rows> = {}
	const reads: string[][] = []
	const hold: { get?: Promise<unknown>; set?: Promise<unknown> } = {}
	const store = {
		get: async (type: string, ids: string[]) => {
			reads.push(ids)
			const found = Object.fromEntries(ids.filter(id => rows[type]?.[id]).map(id => [id, rows[type]![id]]))
			await hold.get
			return found
		},
		set: async (data: SignalDataSet) => {
			await hold.set
			for (const [type, records] of Object.entries(data)) {
				const saved = (rows[type] ??= {})
				for (const [id, value] of Object.entries(records as Rows)) {
					if (value === null) delete saved[id]
					else saved[id] = value
				}
			}
		}
	} as unknown as SignalKeyStore
	return { store, rows, reads, hold }
}

const gate = () => {
	let open: () => void = () => {}

	const promise = new Promise<void>(resolve => (open = resolve))
	return { promise, open }
}

const settle = async () => {
	for (let k = 0; k < 5; k++) await new Promise<void>(resolve => setImmediate(resolve))
}

describe('pairs of phone number and LID behind the built-in key cache', () => {
	const mappings: LIDMappingStore[] = []
	const makeMapping = (keys: SignalKeyStore) => {
		const mapping = new LIDMappingStore(
			addTransactionCapability(keys, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 1 }),
			logger
		)
		mappings.push(mapping)
		return mapping
	}

	afterEach(() => {
		for (const mapping of mappings.splice(0)) mapping.close()
	})

	const members = Array.from({ length: 256 }, (_, k) => ({ pn: `1555${k}@s.whatsapp.net`, lid: `9000${k}@lid` }))

	it('reads the store once for contacts it does not know, and never for the others', async () => {
		const { store, rows, reads } = makeStore()
		const mapping = makeMapping(makeCacheableSignalKeyStore(store))
		await mapping.storeLIDPNMappings(members)
		expect(Object.keys(rows['lid-mapping']!)).toHaveLength(512)
		expect(reads).toHaveLength(1)

		await mapping.storeLIDPNMappings(members)
		for (const { pn, lid } of members) {
			expect(await mapping.getLIDForPN(pn)).toBe(lid)
			expect(await mapping.getPNForLID(lid)).toBe(pn.replace('@', ':0@'))
		}

		expect(reads).toHaveLength(1)

		// a new connection of the same account
		const next = makeMapping(makeCacheableSignalKeyStore(store))
		const lookUpAll = async () => {
			await next.getLIDsForPNs(members.map(({ pn }) => pn))
			await next.getPNsForLIDs(members.map(({ lid }) => lid))
		}

		await lookUpAll()
		const readsOnce = reads.length
		expect(readsOnce).toBeGreaterThan(1)
		await lookUpAll()
		await lookUpAll()
		expect(reads).toHaveLength(readsOnce)
	})

	it('does not keep the pairs a second time', async () => {
		const { store, reads } = makeStore()
		const keys = makeCacheableSignalKeyStore(store)
		await keys.set({ 'lid-mapping': { '1': '10' }, 'identity-key': { a: new Uint8Array(33) } })
		for (let k = 0; k < 2; k++) {
			expect(await keys.get('lid-mapping', ['1'])).toEqual({ '1': '10' })
			expect(await keys.get('identity-key', ['a'])).toEqual({ a: new Uint8Array(33) })
		}

		expect(reads).toEqual([['1'], ['1']])
	})

	it('still keeps them in a cache of the app', async () => {
		const { store, reads } = makeStore()
		const cache = new TtlCache({ stdTTL: 300 })
		const keys = makeCacheableSignalKeyStore(store, undefined, cache)
		await keys.set({ 'lid-mapping': { '1': '10' } })
		expect(await keys.get('lid-mapping', ['1'])).toEqual({ '1': '10' })
		expect(reads).toEqual([])
		cache.close()
	})

	it('gives a read what was saved or deleted while it ran', async () => {
		const { store, hold } = makeStore()
		const keys = makeCacheableSignalKeyStore(store)
		await keys.set({ 'lid-mapping': { '1': 'old', '2': 'old', '3': 'old' } })
		const { promise, open } = gate()
		hold.get = promise
		const read = keys.get('lid-mapping', ['1', '2', '3'])
		await settle()
		await keys.set({ 'lid-mapping': { '1': 'new', '2': null } })
		open()
		expect(await read).toEqual({ '1': 'new', '3': 'old' })
	})

	it('waits for a save that is still running', async () => {
		const { store, hold } = makeStore()
		const keys = makeCacheableSignalKeyStore(store)
		await keys.set({ 'lid-mapping': { '1': 'old' } })
		const { promise, open } = gate()
		hold.set = promise
		const save = keys.set({ 'lid-mapping': { '1': 'new' } })
		const read = keys.get('lid-mapping', ['1'])
		await settle()
		open()
		await save
		expect(await read).toEqual({ '1': 'new' })
	})

	it('goes on after a read that failed', async () => {
		const { store, hold } = makeStore()
		const keys = makeCacheableSignalKeyStore(store)
		hold.get = Promise.reject(new Error('store is gone'))
		await expect(keys.get('lid-mapping', ['1'])).rejects.toThrow('store is gone')
		hold.get = undefined
		await keys.set({ 'lid-mapping': { '1': '10' } })
		expect(await keys.get('lid-mapping', ['1'])).toEqual({ '1': '10' })
	})

	it('leaves no old direction behind when a number gets two new LIDs at once', async () => {
		const { store, rows, hold } = makeStore()
		const mapping = makeMapping(makeCacheableSignalKeyStore(store))
		const pn = '1555@s.whatsapp.net'
		const { promise, open } = gate()
		hold.get = promise
		const first = mapping.storeLIDPNMappings([{ pn, lid: '1@lid' }])
		await settle()
		hold.get = undefined
		await mapping.storeLIDPNMappings([{ pn, lid: '2@lid' }])
		open()
		await first
		expect(rows['lid-mapping']).toEqual({ '1555': '1', '1_reverse': '1555' })
		expect(await mapping.getLIDForPN(pn)).toBe('1@lid')
		expect(await mapping.getPNForLID('2@lid')).toBeNull()
	})
})
