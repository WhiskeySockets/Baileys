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
			mockKeys.get.mockResolvedValue({ [`12345_reverse`]: pnUser } as SignalDataTypeMap['lid-mapping'])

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

	describe('startPNLookup', () => {
		const pair = { lid: '900@lid', pn: '111@s.whatsapp.net' }
		const found = '111:0@s.whatsapp.net'

		const setup = () => {
			const rows: Record<string, string> = {}
			const hooks: { afterSet?: () => Promise<void> } = {}
			const get = jest.fn(async (_type: string, ids: string[]) =>
				Object.fromEntries(ids.filter(id => rows[id]).map(id => [id, rows[id]]))
			)
			const set = async (data: { 'lid-mapping'?: Record<string, string> }) => {
				Object.assign(rows, data['lid-mapping'])
				await hooks.afterSet?.()
			}

			const keys = { get, set, transaction: (work: () => Promise<unknown>) => work() }
			return { rows, hooks, get, store: makeStore(keys as unknown as SignalKeyStoreWithTransaction, logger) }
		}

		it('asks the store at once, and only once for each lookup', async () => {
			const { store, get } = setup()
			const lookup = store.startPNLookup!(pair.lid)
			expect(get).toHaveBeenCalledTimes(1)
			expect(await lookup()).toBeNull()
			expect(get).toHaveBeenCalledTimes(1)

			expect(await store.startPNLookup!(pair.lid)()).toBeNull()
			expect(get).toHaveBeenCalledTimes(2)
		})

		it('reads again when it joined a lookup that asked before the last save', async () => {
			const { store, rows, hooks, get } = setup()
			let answer!: () => void
			get.mockImplementationOnce(() => new Promise(resolve => (answer = () => resolve({}))))
			const older = store.getPNForLID(pair.lid)
			hooks.afterSet = () => Promise.reject(new Error('connection lost'))
			await expect(store.storeLIDPNMappings([pair])).rejects.toThrow('connection lost')
			expect(rows['900_reverse']).toBe('111')

			const lookup = store.startPNLookup!(pair.lid)
			answer()
			expect(await older).toBeNull()
			expect(await lookup()).toBe(found)
		})

		it('does not ask for a number that is cached', async () => {
			const { store, get } = setup()
			await store.storeLIDPNMappings([pair])
			get.mockClear()
			expect(await store.startPNLookup!(pair.lid)()).toBe(found)
			expect(get).not.toHaveBeenCalled()
		})

		it('finds a number that another lookup read in the meantime', async () => {
			const { store, rows } = setup()
			const lookup = store.startPNLookup!(pair.lid)
			await new Promise(resolve => setImmediate(resolve))
			Object.assign(rows, { '111': '900', '900_reverse': '111' })
			await store.getLIDForPN(pair.pn, { useUSync: false })
			expect(await lookup()).toBe(found)
		})

		it.each(['before', 'after'])('reads again when a save that began %s it wrote its rows but failed', async order => {
			const { store, rows, hooks } = setup()
			let fail!: (err: Error) => void
			const written = new Promise<void>(resolve => {
				hooks.afterSet = () => {
					// the row can be read only once the lookup has asked
					if (order === 'before') for (const id in rows) delete rows[id]
					resolve()
					return new Promise((_, reject) => (fail = reject))
				}
			})

			let lookup = order === 'after' ? store.startPNLookup!(pair.lid) : undefined
			await new Promise(resolve => setImmediate(resolve))
			const save = store.storeLIDPNMappings([pair])
			await written
			lookup ??= store.startPNLookup!(pair.lid)
			await new Promise(resolve => setImmediate(resolve))
			Object.assign(rows, { '111': '900', '900_reverse': '111' })
			fail(new Error('connection lost'))
			await expect(save).rejects.toThrow('connection lost')
			expect(await lookup()).toBe(found)
		})
	})

	describe('getLIDsForPNs without USync', () => {
		// getUSyncDevices relies on this to tell new mappings from known ones before storing
		it('returns only locally stored mappings and never calls USync', async () => {
			const trace = jest.spyOn(logger, 'trace')
			// @ts-ignore
			mockKeys.get.mockResolvedValue({ '111': '900' })

			const result = await lidMappingStore.getLIDsForPNs(['111@s.whatsapp.net', '112@s.whatsapp.net'], {
				useUSync: false
			})
			expect(result).toEqual([{ pn: '111@s.whatsapp.net', lid: '900@lid' }])
			expect(mockPnToLIDFunc).not.toHaveBeenCalled()
			expect(trace).not.toHaveBeenCalledWith(expect.stringContaining('batch getting from USync'))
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
			mockKeys.get.mockResolvedValue({ '900_reverse': '111' })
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
			expect(await store.getLIDForPN(pair.pn, { useUSync: false })).toBe('900@lid')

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
	})
})
