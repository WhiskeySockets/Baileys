import { jest } from '@jest/globals'
import P from 'pino'
import { LIDMappingStore, withMappingRows } from '../../Signal/lid-mapping'
import type {
	LIDMapping,
	SignalDataTypeMap,
	SignalKeyStoreWithRecordTransaction,
	SignalKeyStoreWithTransaction
} from '../../Types'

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

	describe('getLIDsForPNs without USync', () => {
		// getUSyncDevices relies on this to tell new mappings from known ones before storing
		it('returns only locally stored mappings and never calls USync', async () => {
			// @ts-ignore
			mockKeys.get.mockResolvedValue({ '111': '900' })

			const result = await lidMappingStore.getLIDsForPNs(['111@s.whatsapp.net', '112@s.whatsapp.net'], {
				useUSync: false
			})
			expect(result).toEqual([{ pn: '111@s.whatsapp.net', lid: '900@lid' }])
			expect(mockPnToLIDFunc).not.toHaveBeenCalled()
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

	it('adds the row by LID when a failed write left only the one by number', async () => {
		const data: Record<string, string> = { '111': '900' }
		// @ts-ignore
		mockKeys.get.mockImplementation(async (_type, ids: string[]) =>
			Object.fromEntries(ids.filter(id => data[id]).map(id => [id, data[id]]))
		)
		mockKeys.set.mockImplementation(async set => void Object.assign(data, set['lid-mapping']))

		await lidMappingStore.storeLIDPNMappings([{ lid: '900@lid', pn: '111@s.whatsapp.net' }])
		expect(data).toEqual({ '111': '900', '900_reverse': '111' })

		await makeStore(mockKeys, logger).storeLIDPNMappings([{ lid: '900@lid', pn: '111@s.whatsapp.net' }])
		expect(mockKeys.set).toHaveBeenCalledTimes(1)
	})

	describe('rows of one list', () => {
		const makeKeys = (data: Record<string, string>) => {
			const reads: string[][] = []
			/** what a read waits for after it has looked at the data */
			const gate: { wait?: Promise<void> } = {}
			const keys = {
				get: async (_type: string, ids: string[]) => {
					reads.push(ids)
					const out = Object.fromEntries(ids.filter(id => data[id] !== undefined).map(id => [id, data[id]!]))
					await gate.wait
					return out
				},
				set: async (set: { 'lid-mapping'?: Record<string, string | null> }) => {
					for (const [id, value] of Object.entries(set['lid-mapping'] || {})) {
						if (value === null) delete data[id]
						else data[id] = value
					}
				},
				transaction: async (work: () => Promise<void>) => work()
			}
			return { keys: keys as unknown as SignalKeyStoreWithTransaction, reads, gate }
		}

		it('reads a row once, whether it is there or not', async () => {
			const { keys, reads } = makeKeys({ '111': '900' })
			await withMappingRows(makeStore(keys, logger), async rows => {
				await expect(rows!.get(['111', '112'])).resolves.toEqual({ '111': '900' })
				await expect(rows!.get(['112', '111', '113'])).resolves.toEqual({ '111': '900' })
			})
			expect(reads).toEqual([['111', '112'], ['113']])
		})

		it('reads a row again after somebody else saved it', async () => {
			const { keys } = makeKeys({ '111': '900' })
			const store = makeStore(keys, logger)
			await withMappingRows(store, async rows => {
				await rows!.get(['111', '901_reverse'])
				await store.storeLIDPNMappings([{ lid: '901@lid', pn: '111@s.whatsapp.net' }])
				await expect(rows!.get(['111', '901_reverse'])).resolves.toEqual({ '111': '901', '901_reverse': '111' })
			})
		})

		it('does not keep a row that was read while it was saved', async () => {
			const { keys, gate } = makeKeys({ '111': '900', '900_reverse': '111' })
			const store = makeStore(keys, logger)
			await withMappingRows(store, async rows => {
				let open!: () => void
				gate.wait = new Promise<void>(resolve => (open = resolve))
				const reading = rows!.get(['111'])
				gate.wait = undefined
				await store.storeLIDPNMappings([{ lid: '901@lid', pn: '111@s.whatsapp.net' }])
				open()
				await expect(reading).resolves.toEqual({ '111': '900' })
				await expect(rows!.get(['111'])).resolves.toEqual({ '111': '901' })
			})
		})
	})
})
