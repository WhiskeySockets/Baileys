import { jest } from '@jest/globals'
import P from 'pino'
import { LIDMappingStore, OpenMoveError } from '../../Signal/lid-mapping'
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

	describe('storeLIDPNMappings with a large history sync', () => {
		const makeStore = (seed: Record<string, string>, failOnWrite = Infinity) => {
			const rows = new Map(Object.entries(seed))
			let writes = 0
			const keys = {
				get: async (_type: string, ids: string[]) =>
					Object.fromEntries(ids.flatMap(id => (rows.has(id) ? [[id, rows.get(id)!]] : []))),
				set: async (data: { 'lid-mapping': Record<string, string | null> }) => {
					if (++writes >= failOnWrite) throw new Error('disk full')
					for (const [id, value] of Object.entries(data['lid-mapping'])) {
						if (value === null) rows.delete(id)
						else rows.set(id, value)
					}
				},
				transaction: async (work: () => Promise<unknown>) => work(),
				isInTransaction: () => false
			} as unknown as SignalKeyStoreWithTransaction
			return { rows, keys }
		}

		/** Every phone number and its LID point at each other, or neither is there. */
		const expectConsistent = (rows: Map<string, string>) => {
			for (const [key, value] of rows) {
				expect(rows.get(key.endsWith('_reverse') ? value : `${value}_reverse`)).toBe(key.replace('_reverse', ''))
			}
		}

		const COUNT = 1_200
		const known = Object.fromEntries(
			Array.from({ length: COUNT }, (_, i) => [
				[`1${i}`, `9${i}`],
				[`9${i}_reverse`, `1${i}`]
			]).flat()
		)
		/** everyone swaps LIDs with someone whose pair comes in another chunk, and some pairs contradict later ones */
		const swapped = Array.from({ length: COUNT }, (_, i) => ({
			pn: `1${i}@s.whatsapp.net`,
			lid: `9${(i * 7 + 601) % COUNT}@lid`
		}))
		const contradicting = swapped.map(({ pn }, i) => ({ pn, lid: `9${(i * 11 + 5) % COUNT}@lid` }))

		it('ends with the last pair of each, also when they swap LIDs between chunks', async () => {
			const { rows, keys } = makeStore(known)
			const moved = new Map<string, string>()
			const store = new LIDMappingStore(keys, logger, undefined, undefined, async (targets, savePairs) => {
				for (const { pnUser, lidUser } of targets) {
					// a pair that is saved first hides the sessions that are not moved yet
					expect(rows.get(pnUser)).not.toBe(lidUser)
					moved.set(pnUser, lidUser)
				}

				await savePairs(targets.map(({ pnUser }) => pnUser))
				return new Map()
			})
			await store.storeLIDPNMappings([...contradicting, ...swapped], { emit: false })
			expect(rows.size).toBe(COUNT * 2)
			expectConsistent(rows)
			for (const { pn, lid } of swapped) {
				const [pnUser, lidUser] = [pn.split('@')[0]!, lid.split('@')[0]!]
				expect(rows.get(pnUser)).toBe(lidUser)
				if (known[pnUser] !== lidUser) expect(moved.get(pnUser)).toBe(lidUser)
				expect(await store.getLIDForPN(pn)).toBe(lid)
			}
		})

		it.each([1, 3, 6])(
			'does not put an older pair over one that comes while it is saving (%i ticks in)',
			async ticks => {
				const { rows, keys } = makeStore({ '15000': '777', '777_reverse': '15000' })
				const store = new LIDMappingStore(keys, logger)
				// in the cache as well, so the call below finds nothing to save
				expect(await store.getLIDForPN('15000@s.whatsapp.net')).toBe('777@lid')
				const history = Array.from({ length: COUNT }, (_, i) => ({ pn: `1${i}@s.whatsapp.net`, lid: `9${i}@lid` }))
				const saving = store.storeLIDPNMappings([
					...history,
					{ pn: '15000@s.whatsapp.net', lid: '95000@lid' },
					{ pn: '15001@s.whatsapp.net', lid: '95001@lid' },
					{ pn: '15002@s.whatsapp.net', lid: '95002@lid' },
					{ pn: '15003@s.whatsapp.net', lid: '95003@lid' }
				])
				for (let i = 0; i < ticks; i++) await new Promise(resolve => setImmediate(resolve))
				await store.storeLIDPNMappings([
					{ pn: '15000@s.whatsapp.net', lid: '777@lid' },
					{ pn: '15001@s.whatsapp.net', lid: '778@lid' },
					// this LID belongs to another number now
					{ pn: '16000@s.whatsapp.net', lid: '95002@lid' }
				])
				await saving

				expect(rows.get('15000')).toBe('777')
				expect(rows.get('15001')).toBe('778')
				expect(rows.get('95002_reverse')).toBe('16000')
				expect(rows.has('15002')).toBe(false)
				expect(rows.get('15003')).toBe('95003')
				expect(await store.getLIDForPN('15000@s.whatsapp.net')).toBe('777@lid')
				expect(await store.getLIDForPN('15001@s.whatsapp.net')).toBe('778@lid')
				expectConsistent(rows)
			}
		)

		const newPairs = (count: number) =>
			Array.from({ length: count }, (_, i) => ({ pn: `1${i}@s.whatsapp.net`, lid: `9${i}@lid` }))

		it('does not put an older pair over one that comes while its sessions are moving', async () => {
			const { rows, keys } = makeStore({ '10': '800', '800_reverse': '10' })
			let moves = 0
			const store: LIDMappingStore = new LIDMappingStore(
				keys,
				logger,
				undefined,
				undefined,
				async (targets, savePairs) => {
					if (++moves === 1) await store.storeLIDPNMappings([{ pn: '10@s.whatsapp.net', lid: '777@lid' }])
					await savePairs(targets.map(({ pnUser }) => pnUser))
					return new Map()
				}
			)
			await store.storeLIDPNMappings(newPairs(251))
			expect(rows.get('10')).toBe('777')
			expect(rows.get('1250')).toBe('9250')
			expect(rows.has('90_reverse')).toBe(false)
			expect(await store.getLIDForPN('10@s.whatsapp.net')).toBe('777@lid')
			expectConsistent(rows)
		})

		it.each(['777', '800'])(
			'does not put an older pair over one that comes while it waits for its turn to save (LID %s)',
			async lidUser => {
				const { rows, keys } = makeStore({ '10': '800', '800_reverse': '10' })
				const emitted: LIDMapping[] = []
				const store = new LIDMappingStore(keys, logger, undefined, mapping => void emitted.push(mapping))
				const { transaction } = keys
				let waiting = true
				keys.transaction = async (work, key) => {
					if (waiting) {
						waiting = false
						await store.storeLIDPNMappings([{ pn: '10@s.whatsapp.net', lid: `${lidUser}@lid` }], { emit: false })
					}

					return transaction(work, key)
				}

				await store.storeLIDPNMappings(newPairs(251))
				expect(rows.get('10')).toBe(lidUser)
				expect(rows.get('1250')).toBe('9250')
				expect(emitted).toHaveLength(250)
				expect(await store.getLIDForPN('10@s.whatsapp.net')).toBe(`${lidUser}@lid`)
				expectConsistent(rows)
			}
		)

		it('does not delete what a newer pair saved while it waits for its turn to save', async () => {
			const { rows, keys } = makeStore({ '5111': '800', '800_reverse': '5111', '5222': '801', '801_reverse': '5222' })
			const store = new LIDMappingStore(keys, logger)
			const { transaction } = keys
			let waiting = true
			keys.transaction = async (work, key) => {
				if (waiting) {
					waiting = false
					await store.storeLIDPNMappings([{ pn: '5111@s.whatsapp.net', lid: '802@lid' }])
				}

				return transaction(work, key)
			}

			await store.storeLIDPNMappings([
				{ pn: '5111@s.whatsapp.net', lid: '801@lid' },
				{ pn: '5222@s.whatsapp.net', lid: '800@lid' },
				...newPairs(251)
			])
			expect(rows.get('5111')).toBe('802')
			expect(rows.get('5222')).toBe('800')
			expectConsistent(rows)
		})

		it('does not put the only new pair of a large batch over a newer one', async () => {
			const { rows, keys } = makeStore(known)
			const store = new LIDMappingStore(keys, logger)
			await store.storeLIDPNMappings(newPairs(COUNT))
			const saving = store.storeLIDPNMappings([...newPairs(COUNT), { pn: '15000@s.whatsapp.net', lid: '95000@lid' }])
			await store.storeLIDPNMappings([{ pn: '15000@s.whatsapp.net', lid: '777@lid' }])
			await saving
			expect(rows.get('15000')).toBe('777')
			expectConsistent(rows)
		})

		it.each([undefined, '778'])('saves the older pair when a newer one cannot be saved (before it: %s)', async lid => {
			const { rows, keys } = makeStore({})
			const { set } = keys
			keys.set = async data => {
				if (Object.values(data['lid-mapping'] ?? {}).includes('777')) throw new Error('disk full')
				await set(data)
			}

			const store = new LIDMappingStore(keys, logger)
			const pn = '1700@s.whatsapp.net'
			const saving = store.storeLIDPNMappings(newPairs(COUNT))
			if (lid) await store.storeLIDPNMappings([{ pn, lid: `${lid}@lid` }])
			await expect(store.storeLIDPNMappings([{ pn, lid: '777@lid' }])).rejects.toThrow('disk full')
			await saving
			expect(rows.get('1700')).toBe(lid ?? '9700')
			expectConsistent(rows)
		})

		it('saves an older pair that had given way before the newer one failed', async () => {
			const { rows, keys } = makeStore({})
			const { set } = keys
			let fail!: (error: Error) => void
			keys.set = async data => {
				if (Object.values(data['lid-mapping'] ?? {}).includes('777')) {
					await new Promise((_, reject) => (fail = reject))
				}

				// the last part, so the one with the older pair is over
				if ('11199' in (data['lid-mapping'] ?? {})) {
					fail(new Error('disk full'))
					await new Promise(resolve => setImmediate(resolve))
				}

				await set(data)
			}

			const store = new LIDMappingStore(keys, logger)
			const saving = store.storeLIDPNMappings(newPairs(COUNT))
			const newer = store.storeLIDPNMappings([{ pn: '1700@s.whatsapp.net', lid: '777@lid' }])
			await expect(newer).rejects.toThrow('disk full')
			await saving
			expect(rows.get('1700')).toBe('9700')
			expectConsistent(rows)
		})

		it('goes on when a part has only one contact left and that one fails', async () => {
			const { rows, keys } = makeStore({})
			const store = new LIDMappingStore(keys, logger, undefined, undefined, async (targets, savePairs) => {
				const users = targets.map(({ pnUser }) => pnUser)
				await savePairs(users.filter(user => user !== '1250'))
				return new Map(users.includes('1250') ? [['1250', new Error('cannot read')]] : [])
			})
			const saving = store.storeLIDPNMappings(newPairs(COUNT))
			// all others of the second part have newer pairs
			const newer = newPairs(500).slice(251)
			await store.storeLIDPNMappings(newer.map(({ pn }, i) => ({ pn, lid: `7${i}@lid` })))
			await expect(saving).rejects.toThrow('cannot read')
			expect(rows.has('1250')).toBe(false)
			expect(rows.get('1251')).toBe('70')
			expect(rows.get('11199')).toBe('91199')
			expectConsistent(rows)
		})

		it('goes on after many contacts that an open transaction of the app holds back', async () => {
			const { rows, keys } = makeStore({})
			const HELD = 500
			const store = new LIDMappingStore(keys, logger, undefined, undefined, async (targets, savePairs) => {
				const users = targets.map(({ pnUser }) => pnUser)
				const isHeld = (user: string) => Number(user.slice(1)) < HELD
				await savePairs(users.filter(user => !isHeld(user)))
				return new Map(users.filter(isHeld).map(user => [user, new OpenMoveError()]))
			})
			await expect(store.storeLIDPNMappings(newPairs(COUNT))).rejects.toThrow(OpenMoveError)
			expect(rows.size).toBe((COUNT - HELD) * 2)
			expectConsistent(rows)
		})

		it('keeps whole chunks when a save fails, tells the caller, and saves the rest the next time', async () => {
			const { rows, keys } = makeStore({}, 3)
			const store = new LIDMappingStore(keys, logger)
			await expect(store.storeLIDPNMappings(swapped)).rejects.toThrow('disk full')
			expect(rows.size).toBe(1_000)
			expectConsistent(rows)

			const retry = makeStore(Object.fromEntries(rows))
			await new LIDMappingStore(retry.keys, logger).storeLIDPNMappings(swapped)
			expect(retry.rows.size).toBe(COUNT * 2)
			expectConsistent(retry.rows)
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
			mockKeys.get.mockResolvedValue({ '111': '900' })

			await lidMappingStore.storeLIDPNMappings([{ lid: '900@lid', pn: '111@s.whatsapp.net' }])
			expect(mockKeys.set).not.toHaveBeenCalled()
		})

		it('writes only the new or changed pairs', async () => {
			// @ts-ignore
			mockKeys.get.mockResolvedValue({ '111': '900', '112': '800' })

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

		it('clears what another call saved after this one read the store', async () => {
			for (const last of ['PN', 'LID'] as const) {
				const { keys, data } = makeStatefulStore()
				const store = new LIDMappingStore(
					addTransactionCapability(keys as never, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 1 }),
					logger
				)
				// both read before either of them saves
				await Promise.all([
					store.storeLIDPNMappings([{ lid: '900@lid', pn: '111@s.whatsapp.net' }]),
					store.storeLIDPNMappings([
						last === 'PN' ? { lid: '901@lid', pn: '111@s.whatsapp.net' } : { lid: '900@lid', pn: '112@s.whatsapp.net' }
					])
				])
				expect(data).toEqual(
					last === 'PN' ? { '111': '901', '901_reverse': '111' } : { '112': '900', '900_reverse': '112' }
				)
				expect(await store.getPNForLID('900@lid')).toBe(last === 'PN' ? null : '112:0@s.whatsapp.net')
				expect(await store.getLIDForPN('111@s.whatsapp.net')).toBe(last === 'PN' ? '901@lid' : null)
			}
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
})
