import { jest } from '@jest/globals'
import P from 'pino'
import { LIDMappingStore } from '../../Signal/lid-mapping'
import type {
	LIDMapping,
	SignalDataTypeMap,
	SignalKeyStoreWithRecordTransaction,
	SignalKeyStoreWithTransaction
} from '../../Types'
import { addTransactionCapability } from '../../Utils/auth-utils'

const HOSTED_DEVICE_ID = 99

const mockKeys: jest.Mocked<SignalKeyStoreWithRecordTransaction> = {
	get: jest.fn<SignalKeyStoreWithTransaction['get']>() as any,
	set: jest.fn<SignalKeyStoreWithTransaction['set']>(),
	transaction: jest.fn<SignalKeyStoreWithTransaction['transaction']>(async (work: () => any) => await work()) as any,
	transactWith: jest.fn<SignalKeyStoreWithRecordTransaction['transactWith']>(
		async (_scope, work) => await work()
	) as any,
	isInTransaction: jest.fn<SignalKeyStoreWithTransaction['isInTransaction']>()
}
const logger = P({ level: 'silent' })

describe('LIDMappingStore', () => {
	const mockPnToLIDFunc = jest.fn<(jids: string[]) => Promise<LIDMapping[] | undefined>>()
	let lidMappingStore: LIDMappingStore

	/** all stores share one timer, so each test closes its own */
	const stores: LIDMappingStore[] = []
	const makeStore = (...args: ConstructorParameters<typeof LIDMappingStore>) => {
		const store = new LIDMappingStore(...args)
		stores.push(store)
		return store
	}

	beforeEach(() => {
		jest.clearAllMocks()
		lidMappingStore = makeStore(mockKeys, logger, mockPnToLIDFunc)
	})

	afterEach(() => {
		for (const store of stores.splice(0)) store.close()
		jest.useRealTimers()
	})

	it('uses one timer, however many contacts it remembers and how often they are read', async () => {
		// saving many pairs may give the event loop a turn in between
		jest.useFakeTimers({ doNotFake: ['setImmediate'] })
		// @ts-ignore
		mockKeys.get.mockResolvedValue({})
		const pairs = Array.from({ length: 256 }, (_, i) => ({ lid: `9${i}@lid`, pn: `1${i}@s.whatsapp.net` }))
		await lidMappingStore.storeLIDPNMappings(pairs)
		await lidMappingStore.storeLIDPNMappings(pairs)
		expect(jest.getTimerCount()).toBe(1)

		lidMappingStore.close()
		expect(jest.getTimerCount()).toBe(0)
	})

	it.each([
		['number', { '1111': '2222' }],
		['LID', { '2222_reverse': '1111' }]
	])('completes a pair of which only the %s was saved', async (_, stored) => {
		// @ts-ignore
		mockKeys.get.mockResolvedValue(stored)
		await lidMappingStore.storeLIDPNMappings([{ lid: '2222@lid', pn: '1111@s.whatsapp.net' }])
		expect(mockKeys.set.mock.calls).toEqual([[{ 'lid-mapping': { '1111': '2222', '2222_reverse': '1111' } }]])
	})

	describe('getPNForLID', () => {
		it('should correctly map a standard LID with a hosted device ID back to a standard PN with a hosted device', async () => {
			const lidWithHostedDevice = `12345:${HOSTED_DEVICE_ID}@lid`
			const pnUser = '54321'

			// @ts-ignore
			mockKeys.get.mockResolvedValue({
				[`12345_reverse`]: pnUser,
				[pnUser]: '12345'
			} as SignalDataTypeMap['lid-mapping'])

			const result = await lidMappingStore.getPNForLID(lidWithHostedDevice)
			expect(result).toBe(`${pnUser}:${HOSTED_DEVICE_ID}@s.whatsapp.net`)
		})

		it('should return null if no reverse mapping is found', async () => {
			const lid = 'nonexistent@lid'

			// @ts-ignore
			mockKeys.get.mockResolvedValue({} as SignalDataTypeMap['lid-mapping']) // Simulate not found in DB

			const result = await lidMappingStore.getPNForLID(lid)
			expect(result).toBeNull()
		})
	})

	it('keeps a USync answer in a job started by a finished transaction', async () => {
		const keys = addTransactionCapability(mockKeys, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 1 })
		const pn = '111@s.whatsapp.net'
		const lid = '900@lid'
		const mapping = makeStore(keys, logger, mockPnToLIDFunc)
		mockKeys.get.mockResolvedValue({})
		mockPnToLIDFunc.mockResolvedValue([{ pn, lid }])
		let start!: () => void
		const ready = new Promise<void>(resolve => (start = resolve))
		let job: Promise<void> | undefined
		await keys.transaction(async () => {
			job = ready.then(async () => {
				expect(await mapping.getLIDForPN(pn)).toBe(lid)
				expect(await mapping.getLIDForPN(pn)).toBe(lid)
			})
		}, 'app')
		start()
		await job
		expect(mockPnToLIDFunc).toHaveBeenCalledTimes(1)
		expect(mockKeys.set).toHaveBeenCalledWith({ 'lid-mapping': { '111': '900', '900_reverse': '111' } })
	})

	describe('getLIDsForPNs without USync', () => {
		// getUSyncDevices relies on this to tell new mappings from known ones before storing
		it('returns only locally stored mappings and never calls USync', async () => {
			const trace = jest.spyOn(logger, 'trace')
			// @ts-ignore
			mockKeys.get.mockResolvedValue({ '111': '900', '900_reverse': '111' })

			const result = await lidMappingStore.getLIDsForPNs(['111@s.whatsapp.net', '112@s.whatsapp.net'], {
				useUSync: false
			})
			expect(result).toEqual([{ pn: '111@s.whatsapp.net', lid: '900@lid' }])
			expect(mockPnToLIDFunc).not.toHaveBeenCalled()
			expect(trace).not.toHaveBeenCalledWith(expect.anything(), expect.stringContaining('fetching via USync'))
			trace.mockRestore()
		})
	})

	describe('storeLIDPNMappings', () => {
		it.each([
			['900:99@hosted.lid', '111@s.whatsapp.net'],
			['111@s.whatsapp.net', '900:99@hosted.lid'],
			['111@s.whatsapp.net', '900@lid'],
			['900@hosted.lid', '111@hosted']
		])('stores %s and %s by user in the correct direction', async (lid, pn) => {
			mockKeys.get.mockResolvedValue({})
			await lidMappingStore.storeLIDPNMappings([{ lid, pn }])

			expect(mockKeys.set).toHaveBeenCalledWith({ 'lid-mapping': { '111': '900', '900_reverse': '111' } })
			expect(await lidMappingStore.getLIDForPN('111@s.whatsapp.net')).toBe('900@lid')
			expect(await lidMappingStore.getLIDForPN('111:99@hosted')).toBe('900:99@hosted.lid')
			expect(await lidMappingStore.getPNForLID('900:99@hosted.lid')).toBe('111:99@hosted')
			expect(await lidMappingStore.getPNForLID('900@lid')).toBe('111:0@s.whatsapp.net')
		})

		it('resolves a hosted LID from a stored reverse mapping with an empty cache', async () => {
			mockKeys.get.mockResolvedValue({ '900_reverse': '111', '111': '900' })
			expect(await lidMappingStore.getPNForLID('900:99@hosted.lid')).toBe('111:99@hosted')
		})

		it('rejects pairs without exactly one LID and one phone number', async () => {
			await lidMappingStore.storeLIDPNMappings([
				{ lid: '900@lid', pn: '901@hosted.lid' },
				{ lid: '111@hosted', pn: '112@s.whatsapp.net' },
				{ lid: '900@hosted.lid', pn: '123@g.us' }
			])
			expect(mockKeys.set).not.toHaveBeenCalled()
		})

		it('skips the write when every pair is already stored', async () => {
			// @ts-ignore
			mockKeys.get.mockResolvedValue({ '111': '900', '900_reverse': '111' })

			await lidMappingStore.storeLIDPNMappings([{ lid: '900@lid', pn: '111@s.whatsapp.net' }])
			expect(mockKeys.set).not.toHaveBeenCalled()
		})

		it('writes only the new or changed pairs', async () => {
			// @ts-ignore
			mockKeys.get.mockResolvedValue({ '111': '900', '900_reverse': '111', '112': '800' })

			await lidMappingStore.storeLIDPNMappings([
				{ lid: '900@lid', pn: '111@s.whatsapp.net' },
				{ lid: '901@lid', pn: '112@s.whatsapp.net' },
				{ lid: '999@lid', pn: '113@s.whatsapp.net' }
			])
			expect(mockKeys.set).toHaveBeenCalledWith({
				'lid-mapping': { '112': '901', '901_reverse': '112', '113': '999', '999_reverse': '113' }
			})
		})

		// Stateful in-memory store: the shared mock above cannot show a
		// stale entry surviving a remap, which is the bug under test.
		const makeStatefulStore = () => {
			const data: Record<string, string> = {}
			const keys = {
				get: async (_type: string, ids: string[]) => {
					const out: Record<string, string> = {}
					for (const id of ids) {
						if (data[id] !== undefined) out[id] = data[id]!
					}

					return out
				},
				set: async (set: { 'lid-mapping'?: Record<string, string | null> }) => {
					for (const [id, value] of Object.entries(set['lid-mapping'] || {})) {
						if (value === null) {
							delete data[id]
						} else {
							data[id] = value
						}
					}
				},
				transaction: async (work: () => Promise<void>) => {
					await work()
				}
			}
			return {
				store: makeStore(keys as unknown as SignalKeyStoreWithTransaction, logger),
				keys,
				data
			}
		}

		it('clears the old reverse entry when a PN is remapped to a new LID', async () => {
			const { store, data } = makeStatefulStore()
			await store.storeLIDPNMappings([{ lid: '900@lid', pn: '111@s.whatsapp.net' }])
			// Populate the cache for the old reverse direction.
			expect(await store.getPNForLID('900@lid')).toBe('111:0@s.whatsapp.net')

			await store.storeLIDPNMappings([{ lid: '901@lid', pn: '111@s.whatsapp.net' }])
			expect(await store.getLIDForPN('111@s.whatsapp.net')).toBe('901@lid')
			expect(await store.getPNForLID('900@lid')).toBeNull()
			expect(data['900_reverse']).toBeUndefined()
		})

		it('clears the old forward entry when a LID is reassigned to a new PN', async () => {
			const { store, data } = makeStatefulStore()
			await store.storeLIDPNMappings([{ lid: '900@lid', pn: '111@s.whatsapp.net' }])
			expect(await store.getLIDForPN('111@s.whatsapp.net')).toBe('900@lid')

			await store.storeLIDPNMappings([{ lid: '900@lid', pn: '112@s.whatsapp.net' }])
			expect(await store.getPNForLID('900@lid')).toBe('112:0@s.whatsapp.net')
			expect(await store.getLIDForPN('111@s.whatsapp.net')).toBeNull()
			expect(data['111']).toBeUndefined()
		})

		it('keeps a stale entry that was already reassigned to someone else', async () => {
			const { store, data } = makeStatefulStore()
			await store.storeLIDPNMappings([{ lid: '900@lid', pn: '111@s.whatsapp.net' }])
			// The old LID now belongs to another PN; only the forward entry
			// for 111 is stale.
			data['900_reverse'] = '112'
			data['112'] = '900'

			await store.storeLIDPNMappings([{ lid: '901@lid', pn: '111@s.whatsapp.net' }])
			expect(await store.getPNForLID('900@lid')).toBe('112:0@s.whatsapp.net')
			expect(data['900_reverse']).toBe('112')
		})

		it('does not read the key store again for a pair the cache already holds', async () => {
			const { store, keys } = makeStatefulStore()
			await store.storeLIDPNMappings([{ lid: '900@lid', pn: '111@s.whatsapp.net' }])

			const get = jest.spyOn(keys, 'get')
			await store.storeLIDPNMappings([{ lid: '900@lid', pn: '111@s.whatsapp.net' }])
			expect(get).not.toHaveBeenCalled()
		})

		it('writes both directions again after a write that saved only one', async () => {
			const { store, keys, data } = makeStatefulStore()
			jest.spyOn(keys, 'set').mockImplementationOnce(async () => {
				data['111'] = '900'
				throw new Error('disk full')
			})
			const pair = { lid: '900@lid', pn: '111@s.whatsapp.net' }
			await expect(store.storeLIDPNMappings([pair])).rejects.toThrow('disk full')
			// reads the saved half, as the caller does before it tries again
			expect(await store.getLIDForPN(pair.pn, { useUSync: false })).toBeNull()

			await store.storeLIDPNMappings([pair])
			expect(data).toEqual({ '111': '900', '900_reverse': '111' })

			const get = jest.spyOn(keys, 'get')
			await store.storeLIDPNMappings([pair])
			expect(get).not.toHaveBeenCalled()
		})

		it('resolves conflicting pairs in one batch with the last pair winning', async () => {
			const { store, data } = makeStatefulStore()
			await store.storeLIDPNMappings([
				{ lid: '900@lid', pn: '111@s.whatsapp.net' },
				{ lid: '901@lid', pn: '111@s.whatsapp.net' },
				{ lid: '901@lid', pn: '112@s.whatsapp.net' }
			])
			expect(data).toEqual({ '112': '901', '901_reverse': '112' })
			expect(await store.getLIDForPN('111@s.whatsapp.net')).toBeNull()
			expect(await store.getPNForLID('900@lid')).toBeNull()
		})

		it('keeps the new LID of a number when its old one goes to somebody else in the same batch', async () => {
			const { store, data } = makeStatefulStore()
			await store.storeLIDPNMappings([
				{ lid: '900@lid', pn: '111@s.whatsapp.net' },
				{ lid: '901@lid', pn: '111@s.whatsapp.net' },
				{ lid: '900@lid', pn: '112@s.whatsapp.net' }
			])
			expect(data).toEqual({ '111': '901', '901_reverse': '111', '112': '900', '900_reverse': '112' })
		})

		it('reports a pair whose save failed after it was stored, once', async () => {
			const { keys, data } = makeStatefulStore()
			const updates = jest.fn()
			const store = makeStore(keys as unknown as SignalKeyStoreWithTransaction, logger, undefined, updates)
			jest.spyOn(keys, 'set').mockImplementationOnce(async () => {
				Object.assign(data, { '111': '900', '900_reverse': '111' })
				throw new Error('connection lost')
			})
			const pair = { lid: '900@lid', pn: '111@s.whatsapp.net' }
			await expect(store.storeLIDPNMappings([pair])).rejects.toThrow('connection lost')
			expect(updates).not.toHaveBeenCalled()
			await store.storeLIDPNMappings([pair])
			await store.storeLIDPNMappings([pair])
			expect(updates.mock.calls).toEqual([[pair]])
		})

		it('asks the key store again when the cache only has one direction left', async () => {
			jest.useFakeTimers({ doNotFake: ['setImmediate'] })
			const { store, data } = makeStatefulStore()
			const pair = { lid: '900@lid', pn: '111@s.whatsapp.net' }
			await store.storeLIDPNMappings([pair])
			const twoDays = 2 * 24 * 60 * 60 * 1000
			jest.advanceTimersByTime(twoDays)
			// a direction that is used stays longer
			expect(await store.getLIDForPN(pair.pn)).toBe(pair.lid)
			jest.advanceTimersByTime(twoDays)
			delete data['900_reverse']
			await store.storeLIDPNMappings([pair])
			expect(data['900_reverse']).toBe('111')
		})

		it('invokes onMappingUpdate only for new or changed pairs and preserves hosted domains', async () => {
			const received: LIDMapping[] = []
			const data: Record<string, string> = {}
			const keys = {
				get: async (_type: string, ids: string[]) => {
					const out: Record<string, string> = {}
					for (const id of ids) {
						if (data[id] !== undefined) out[id] = data[id]!
					}

					return out
				},
				set: async (set: { 'lid-mapping'?: Record<string, string | null> }) => {
					for (const [id, value] of Object.entries(set['lid-mapping'] || {})) {
						if (value === null) delete data[id]
						else data[id] = value
					}
				},
				transaction: async (work: () => Promise<void>) => {
					await work()
				}
			}
			const store = makeStore(keys as unknown as SignalKeyStoreWithTransaction, logger, undefined, mapping =>
				received.push(mapping)
			)

			// Reversed hosted pair normalized with hosted domains
			await store.storeLIDPNMappings([{ lid: '111:99@hosted', pn: '900:99@hosted.lid' }])
			// Duplicate (cache hit)
			await store.storeLIDPNMappings([{ lid: '900@hosted.lid', pn: '111@hosted' }])
			// Suppressed emit
			await store.storeLIDPNMappings([{ lid: '902@lid', pn: '112@s.whatsapp.net' }], { emit: false })

			expect(received).toEqual([{ lid: '900@hosted.lid', pn: '111@hosted' }])
		})

		it('counts LID-only lookups as use, evicts both directions together, and expires failed-save markers after 3 days', async () => {
			jest.useFakeTimers({ doNotFake: ['setImmediate'] })
			let storeReads = 0
			let failNextWrite = false
			const data: Record<string, string> = {}
			const keys = {
				get: async (_type: string, ids: string[]) => {
					storeReads++
					const out: Record<string, string> = {}
					for (const id of ids) {
						if (data[id] !== undefined) out[id] = data[id]!
					}

					return out
				},
				set: async (set: { 'lid-mapping'?: Record<string, string | null> }) => {
					if (failNextWrite) {
						failNextWrite = false
						for (const [id, value] of Object.entries(set['lid-mapping'] || {})) {
							if (id.endsWith('_reverse') && value !== null) data[id] = value
						}

						throw new Error('simulated write failure')
					}

					for (const [id, value] of Object.entries(set['lid-mapping'] || {})) {
						if (value === null) delete data[id]
						else data[id] = value
					}
				},
				transaction: async (work: () => Promise<void>) => {
					await work()
				}
			}
			const store = makeStore(keys as unknown as SignalKeyStoreWithTransaction, logger)
			const internal = store as unknown as {
				mappingCache: {
					max: number
					size: number
					byPn?: Map<string, unknown>
					byLid?: Map<string, unknown>
				}
				failedSaves?: { size: number }
			}
			// Use a small cap to test LRU behavior deterministically
			internal.mappingCache.max = 3

			// 1. Trigger a failed save for PN 999 -> LID 88888888
			failNextWrite = true
			await expect(store.storeLIDPNMappings([{ pn: '999@s.whatsapp.net', lid: '88888888@lid' }])).rejects.toThrow(
				'simulated write failure'
			)
			expect(internal.failedSaves?.size).toBe(1)

			// 2. Store 3 pairs; look up pair 0 ONLY by LID so it becomes MRU
			await store.storeLIDPNMappings([
				{ pn: '100@s.whatsapp.net', lid: '200@lid' },
				{ pn: '101@s.whatsapp.net', lid: '201@lid' },
				{ pn: '102@s.whatsapp.net', lid: '202@lid' }
			])
			const readsBeforeLidHit = storeReads
			expect(await store.getPNForLID('200@lid')).toBe('100:0@s.whatsapp.net')
			expect(storeReads).toBe(readsBeforeLidHit)

			// 3. Insert pair 3: pair 1 (not pair 0!) must be evicted, in BOTH directions
			await store.storeLIDPNMappings([{ pn: '103@s.whatsapp.net', lid: '203@lid' }])
			expect(internal.mappingCache.size).toBe(3)
			expect(internal.mappingCache.byPn?.has('100')).toBe(true)
			expect(internal.mappingCache.byLid?.has('200')).toBe(true)
			expect(internal.mappingCache.byPn?.has('101')).toBe(false)
			expect(internal.mappingCache.byLid?.has('201')).toBe(false)

			// 4. Failed-save marker was NOT evicted by LRU inserts, so retry cleans up stale reverse row
			expect(internal.failedSaves?.size).toBe(1)
			await store.storeLIDPNMappings([{ pn: '999@s.whatsapp.net', lid: '77777777@lid' }])
			expect(data['88888888_reverse']).toBeUndefined()
			expect(data['77777777_reverse']).toBe('999')

			// 5. Failed-save markers expire after 3 days just like master
			failNextWrite = true
			await expect(store.storeLIDPNMappings([{ pn: '555@s.whatsapp.net', lid: '66666666@lid' }])).rejects.toThrow(
				'simulated write failure'
			)
			expect(internal.failedSaves?.size).toBe(1)
			jest.advanceTimersByTime(3 * 24 * 60 * 60 * 1000 + 60_000)
			expect(internal.failedSaves?.size).toBe(0)

			store.close()
			expect(internal.mappingCache.size).toBe(0)
		})

		it('finishes a chunked expiry sweep of cached pairs even under heavy concurrent reads', async () => {
			const data: Record<string, string> = {}
			const keys = {
				get: async () => ({}),
				set: async (set: { 'lid-mapping'?: Record<string, string | null> }) => {
					for (const [id, value] of Object.entries(set['lid-mapping'] || {})) {
						if (value === null) delete data[id]
						else data[id] = value
					}
				},
				transaction: async (work: () => Promise<void>) => {
					await work()
				}
			}
			const store = makeStore(keys as unknown as SignalKeyStoreWithTransaction, logger)
			const batch: LIDMapping[] = []
			for (let i = 0; i < 3_000; i++) {
				batch.push({ pn: `${10000000000 + i}@s.whatsapp.net`, lid: `${20000000000000 + i}@lid` })
			}

			await store.storeLIDPNMappings(batch)

			const cache = (
				store as unknown as {
					mappingCache: {
						expire(now: number, budget: { remaining: number }): Generator<void> | void
						getLid(pn: string): string | undefined
						getPn(lid: string): string | undefined
						size: number
					}
				}
			).mappingCache
			const budget = { remaining: 500 }
			const sweep = cache.expire(performance.now(), budget)
			expect(sweep).toBeDefined()
			let steps = 0
			while (steps < 100 && !sweep!.next().done) {
				steps++
				budget.remaining = 500
				for (let i = 0; i < 3_000; i += 7) {
					cache.getLid(`${10000000000 + i}`)
					cache.getPn(`${20000000000000 + i}`)
				}
			}

			expect(steps).toBeLessThan(20)
			expect(cache.size).toBe(3_000)
			store.close()
		})

		it('keeps the LRU cap intact when pairs have an empty user portion', async () => {
			const { store } = makeStatefulStore()
			const internal = store as unknown as {
				mappingCache: {
					max: number
					size: number
					byPn?: Map<string, unknown>
					byLid?: Map<string, unknown>
				}
			}
			internal.mappingCache.max = 50

			for (let i = 0; i < 500; i++) {
				await store.storeLIDPNMappings([
					{ pn: `${i}@s.whatsapp.net`, lid: `${i}@lid` },
					{ pn: '@s.whatsapp.net', lid: `e${i}@lid` }
				])
			}

			expect(internal.mappingCache.size).toBeLessThanOrEqual(50)
			expect(internal.mappingCache.byPn?.size ?? 0).toBeLessThanOrEqual(50)
			expect(internal.mappingCache.byLid?.size ?? 0).toBeLessThanOrEqual(50)
			store.close()
		})

		it('removes displaced LID reverse rows on retry after a failed remap and cache eviction', async () => {
			const { keys, data, store } = makeStatefulStore()
			const internal = store as unknown as { mappingCache: { max: number } }
			internal.mappingCache.max = 20

			await store.storeLIDPNMappings([{ pn: '100@s.whatsapp.net', lid: '201@lid' }])

			// Partial failure: forward row '100' is updated to '202', but '201_reverse' stays in the store
			const origSet = keys.set.bind(keys)
			jest.spyOn(keys, 'set').mockImplementationOnce(async set => {
				const lidMap = set['lid-mapping']
				if (lidMap && '100' in lidMap) {
					data['100'] = lidMap['100']!
				}

				throw new Error('disk full')
			})
			await expect(store.storeLIDPNMappings([{ pn: '100@s.whatsapp.net', lid: '202@lid' }])).rejects.toThrow(
				'disk full'
			)

			// Evict 100 from the LRU cache before retrying
			for (let i = 0; i < 40; i++) {
				await store.storeLIDPNMappings([{ pn: `${1000 + i}@s.whatsapp.net`, lid: `${2000 + i}@lid` }])
			}

			jest.spyOn(keys, 'set').mockImplementation(origSet)
			await store.storeLIDPNMappings([{ pn: '100@s.whatsapp.net', lid: '202@lid' }])
			expect(data['201_reverse']).toBeUndefined()
			expect(await store.getPNForLID('201@lid')).toBeNull()
			expect(await store.getPNForLID('202@lid')).toBe('100:0@s.whatsapp.net')

			// Failed transaction path: displaced reverse row must also be cleaned after eviction + retry
			await store.storeLIDPNMappings([{ pn: '300@s.whatsapp.net', lid: '401@lid' }])
			jest.spyOn(keys, 'transaction').mockImplementationOnce(async () => {
				data['300'] = '402'
				throw new Error('tx failed')
			})
			await expect(store.storeLIDPNMappings([{ pn: '300@s.whatsapp.net', lid: '402@lid' }])).rejects.toThrow(
				'tx failed'
			)
			for (let i = 0; i < 40; i++) {
				await store.storeLIDPNMappings([{ pn: `${3000 + i}@s.whatsapp.net`, lid: `${4000 + i}@lid` }])
			}

			await store.storeLIDPNMappings([{ pn: '300@s.whatsapp.net', lid: '402@lid' }])
			expect(data['401_reverse']).toBeUndefined()
			expect(await store.getPNForLID('401@lid')).toBeNull()
			expect(await store.getPNForLID('402@lid')).toBe('300:0@s.whatsapp.net')
			store.close()
		})

		it('does not return a stale mapping from an in-flight lookup after a save and cache eviction', async () => {
			const data: Record<string, string> = {}
			let gate: (() => void) | undefined
			let pauseOnce = false
			const keys = {
				get: async (_type: string, ids: string[]) => {
					const out: Record<string, string> = {}
					for (const id of ids) {
						if (data[id] !== undefined) out[id] = data[id]!
					}

					if (pauseOnce && ids.includes('100')) {
						pauseOnce = false
						await new Promise<void>(resolve => {
							gate = resolve
						})
					}

					return out
				},
				set: async (set: { 'lid-mapping'?: Record<string, string | null> }) => {
					for (const [id, value] of Object.entries(set['lid-mapping'] || {})) {
						if (value === null) delete data[id]
						else data[id] = value
					}
				},
				transaction: async (work: () => Promise<void>) => {
					await work()
				},
				isInTransaction: () => false
			}
			const store = makeStore(keys as unknown as SignalKeyStoreWithTransaction, logger)
			const internal = store as unknown as { mappingCache: { max: number; flushAll(): void } }
			internal.mappingCache.max = 20

			await store.storeLIDPNMappings([{ pn: '100@s.whatsapp.net', lid: '201@lid' }])
			internal.mappingCache.flushAll()

			pauseOnce = true
			const inflight = store.getLIDForPN('100@s.whatsapp.net', { useUSync: false })
			// Save a newer mapping and evict it from cache while the lookup is still waiting on keys.get
			await store.storeLIDPNMappings([{ pn: '100@s.whatsapp.net', lid: '202@lid' }])
			for (let i = 0; i < 40; i++) {
				await store.storeLIDPNMappings([{ pn: `${5000 + i}@s.whatsapp.net`, lid: `${6000 + i}@lid` }])
			}

			gate!()
			expect(await inflight).toBe('202@lid')
			store.close()
		})

		it('serves LID-only lookups for 7 days without extra store reads', async () => {
			let now = 1_000
			jest.spyOn(performance, 'now').mockImplementation(() => now)
			const data: Record<string, string> = {}
			let reads = 0
			const keys = {
				get: async (_type: string, ids: string[]) => {
					reads++
					const out: Record<string, string> = {}
					for (const id of ids) {
						if (data[id] !== undefined) out[id] = data[id]!
					}

					return out
				},
				set: async (set: { 'lid-mapping'?: Record<string, string | null> }) => {
					for (const [id, value] of Object.entries(set['lid-mapping'] || {})) {
						if (value === null) delete data[id]
						else data[id] = value
					}
				},
				transaction: async (work: () => Promise<void>) => {
					await work()
				},
				isInTransaction: () => false
			}
			const store = makeStore(keys as unknown as SignalKeyStoreWithTransaction, logger)
			const internal = store as unknown as { mappingCache: { expire(t: number): void } }

			await store.storeLIDPNMappings([{ pn: '100@s.whatsapp.net', lid: '200@lid' }])
			const readsAfterSave = reads
			for (let i = 0; i < 28; i++) {
				now += 6 * 3600 * 1000
				internal.mappingCache.expire(now)
				expect(await store.getPNForLID('200@lid')).toBe('100:0@s.whatsapp.net')
			}

			expect(reads - readsAfterSave).toBe(0)
			store.close()
		})

		it('records failed-transaction markers per contact instead of O(N^2)', async () => {
			const data: Record<string, string> = {}
			let fail = false
			const keys = addTransactionCapability(
				{
					get: async (_type: string, ids: string[]) => {
						const out: Record<string, string> = {}
						for (const id of ids) {
							if (data[id] !== undefined) out[id] = data[id]!
						}

						return out
					},
					set: async (set: { 'lid-mapping'?: Record<string, string | null> }) => {
						if (fail) throw new Error('disk full')
						for (const [id, value] of Object.entries(set['lid-mapping'] || {})) {
							if (value === null) delete data[id]
							else data[id] = value
						}
					}
				} as unknown as SignalKeyStoreWithTransaction,
				logger,
				{ maxCommitRetries: 1, delayBetweenTriesMs: 1 }
			)
			const store = makeStore(keys, logger)
			const n = 200
			const makePairs = (prefix: string) =>
				Array.from({ length: n }, (_, i) => ({ pn: `5${i}@s.whatsapp.net`, lid: `${prefix}${i}@lid` }))
			await store.storeLIDPNMappings(makePairs('6'))
			fail = true
			await expect(keys.transaction(() => store.storeLIDPNMappings(makePairs('7')), 'tx')).rejects.toThrow('disk full')

			const failedSaves = (
				store as unknown as {
					failedSaves?: { keys(): string[]; get(k: string): Set<string> | undefined }
				}
			).failedSaves
			let totalLids = 0
			for (const pn of failedSaves?.keys() ?? []) totalLids += failedSaves?.get(pn)?.size ?? 0
			expect(totalLids).toBe(2 * n)
			store.close()
		})

		it('does not mutate a frozen object returned by keys.get during an overlapping save', async () => {
			const data: Record<string, string> = {}
			let gate: (() => void) | undefined
			let pauseOnce = false
			const keys = {
				get: async (_type: string, ids: string[]) => {
					const out: Record<string, string> = {}
					for (const id of ids) {
						if (data[id] !== undefined) out[id] = data[id]!
					}

					const frozen = Object.freeze(out)
					if (pauseOnce && ids.includes('100')) {
						pauseOnce = false
						await new Promise<void>(resolve => {
							gate = resolve
						})
					}

					return frozen
				},
				set: async (set: { 'lid-mapping'?: Record<string, string | null> }) => {
					for (const [id, value] of Object.entries(set['lid-mapping'] || {})) {
						if (value === null) delete data[id]
						else data[id] = value
					}
				},
				transaction: async (work: () => Promise<void>) => {
					await work()
				},
				isInTransaction: () => false
			}
			const store = makeStore(keys as unknown as SignalKeyStoreWithTransaction, logger)
			const internal = store as unknown as { mappingCache: { flushAll(): void } }
			await store.storeLIDPNMappings([{ pn: '100@s.whatsapp.net', lid: '201@lid' }])
			internal.mappingCache.flushAll()

			pauseOnce = true
			const inflight = store.getLIDForPN('100@s.whatsapp.net', { useUSync: false })
			await store.storeLIDPNMappings([{ pn: '100@s.whatsapp.net', lid: '202@lid' }])
			gate!()
			expect(await inflight).toBe('202@lid')
			store.close()
		})

		it('finds every contact in a batch lookup above the cache cap with a change in flight', async () => {
			const data: Record<string, string> = {}
			let gate: (() => void) | undefined
			let pauseOnce = false
			const keys = {
				get: async (_type: string, ids: string[]) => {
					const out: Record<string, string> = {}
					for (const id of ids) {
						if (data[id] !== undefined) out[id] = data[id]!
					}

					if (pauseOnce) {
						pauseOnce = false
						await new Promise<void>(resolve => {
							gate = resolve
						})
					}

					return out
				},
				set: async (set: { 'lid-mapping'?: Record<string, string | null> }) => {
					for (const [id, value] of Object.entries(set['lid-mapping'] || {})) {
						if (value === null) delete data[id]
						else data[id] = value
					}
				},
				transaction: async (work: () => Promise<void>) => {
					await work()
				},
				isInTransaction: () => false
			}
			const store = makeStore(keys as unknown as SignalKeyStoreWithTransaction, logger)
			const internal = store as unknown as { mappingCache: { max: number; flushAll(): void } }
			internal.mappingCache.max = 50
			const n = 60
			const pairs = Array.from({ length: n }, (_, i) => ({ pn: `5${i}@s.whatsapp.net`, lid: `6${i}@lid` }))
			await store.storeLIDPNMappings(pairs)
			internal.mappingCache.flushAll()

			pauseOnce = true
			const all = store.getLIDsForPNs(
				pairs.map(p => p.pn),
				{ useUSync: false }
			)
			await store.storeLIDPNMappings([{ pn: '50@s.whatsapp.net', lid: '999999@lid' }])
			gate!()
			const got = await all
			expect(got).toHaveLength(n)
			expect(got?.find(p => p.pn === '50@s.whatsapp.net')?.lid).toBe('999999@lid')
			store.close()
		})
	})
})
