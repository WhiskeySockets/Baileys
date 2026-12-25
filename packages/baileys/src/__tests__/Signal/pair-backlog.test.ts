import { afterEach, beforeEach, describe, expect, it } from '@jest/globals'
import P from 'pino'
import { LIDMappingStore } from '../../Signal/lid-mapping'
import type { LIDMapping, SignalDataSet, SignalKeyStore } from '../../Types'
import { addTransactionCapability } from '../../Utils/auth-utils'
import { nextPass } from '../../Utils/turns'

const logger = P({ level: 'silent' })
const pair = (pn: number | string, lid: number | string): LIDMapping => ({
	pn: `${pn}@s.whatsapp.net`,
	lid: `${lid}@lid`
})
const pairs = (from: number, count: number) =>
	Array.from({ length: count }, (_, i) => pair(from + i, 900_000 + from + i))

describe('pairs that are saved in turn', () => {
	let rows: Record<string, string>
	let store: LIDMappingStore
	/** the pairs of each save, in order */
	let saves: LIDMapping[][]
	let beforeSave: (() => Promise<void>) | undefined

	const save = async (some: LIDMapping[]) => {
		await beforeSave?.()
		// like the socket does, before it moves the sessions
		await store.getLIDsForPNs([some[0]!.pn], { useUSync: false, settle: false })
		await store.storeLIDPNMappings(some, { settle: false })
		saves.push(some)
	}

	const add = (some: LIDMapping[]) => store.saveInTurn(some, save)
	/** takes the turn of this pass */
	const keepBusy = () => {
		const other = new LIDMappingStore(keys(), logger)
		void other.saveInTurn([pair(1, 2)], async () => {
			for (const end = performance.now() + 5; performance.now() < end; );
		})
	}

	const keys = (data: Record<string, string> = {}) =>
		addTransactionCapability(
			{
				get: async (_type, ids) => Object.fromEntries(ids.filter(id => id in data).map(id => [id, data[id]])),
				set: async (update: SignalDataSet) => {
					for (const [id, value] of Object.entries(update['lid-mapping'] ?? {})) {
						if (value === null) delete data[id]
						else data[id] = value
					}
				}
			} as SignalKeyStore,
			logger,
			{ maxCommitRetries: 1, delayBetweenTriesMs: 1 }
		)

	let storeKeys: ReturnType<typeof keys>
	beforeEach(async () => {
		// no turn of an earlier test is left
		for (let i = 0; i < 5; i++) await nextPass()
		rows = {}
		saves = []
		beforeSave = undefined
		storeKeys = keys(rows)
		store = new LIDMappingStore(storeKeys, logger)
	})

	afterEach(() => store.close())

	it('are found by whoever asks before their turn, and are saved then', async () => {
		keepBusy()
		void add(pairs(100, 3)).catch(() => {})
		expect(rows).toEqual({})
		expect(await store.getPNForLID('900101:7@lid')).toBe('101:7@s.whatsapp.net')
		expect(rows).toMatchObject({ 101: '900101', '900101_reverse': '101' })
		expect(saves).toHaveLength(1)

		keepBusy()
		void add(pairs(200, 3))
		expect(await store.getLIDForPN('202@s.whatsapp.net', { useUSync: false })).toBe('900202@lid')
		// their own turns have nothing left to save
		for (let i = 0; i < 5; i++) await nextPass()
		expect(saves).toHaveLength(2)
	})

	it('do not hold up who asks for someone else', async () => {
		beforeSave = () => new Promise(() => {})
		void add(pairs(100, 3)).catch(() => {})
		expect(await store.getLIDForPN('5@s.whatsapp.net', { useUSync: false })).toBeNull()
		expect(await store.getPNForLID('5@lid')).toBeNull()
		await store.storeLIDPNMappings([pair(5, 6)])
		expect(rows).toEqual({ 5: '6', '6_reverse': '5' })
	})

	it('are saved in parts, with a pass of the event loop between them, also for who asks for the last one', async () => {
		keepBusy()
		void add(pairs(1_000, 600))
		let passes = 0
		let isDone = false
		const count = async () => {
			while (!isDone) {
				await nextPass()
				passes++
			}
		}

		void count()
		const found = await store.getPNForLID('901599@lid')
		isDone = true
		expect(found).toBe('1599:0@s.whatsapp.net')
		expect(saves.map(({ length }) => length)).toEqual([256, 256, 88])
		expect(saves.flat()).toEqual(pairs(1_000, 600))
		expect(passes).toBeGreaterThanOrEqual(2)
	})

	it('never replace a newer pair of the same phone number or LID', async () => {
		keepBusy()
		void add([pair(100, 901), pair(101, 902)])
		void add([pair(100, 903)])
		await store.storeLIDPNMappings([pair(102, 902)])
		expect(await store.getLIDForPN('100@s.whatsapp.net', { useUSync: false })).toBe('903@lid')
		expect(rows).toEqual({ 100: '903', '903_reverse': '100', 102: '902', '902_reverse': '102' })
	})

	it('wait for nobody in a transaction, which can hold a lock that saving needs', async () => {
		keepBusy()
		void add(pairs(100, 3)).catch(() => {})
		const found = await storeKeys.transaction(() => store.getPNForLID('900101@lid'), 'lid-mapping')
		expect(found).toBeNull()
		expect(await store.getPNForLID('900101@lid')).toBe('101:0@s.whatsapp.net')
	})

	it('tell who added them if they could not be saved, but not who asks', async () => {
		beforeSave = async () => {
			throw new Error('store is down')
		}

		const added = add(pairs(100, 3))
		const failed = expect(added).rejects.toThrow('store is down')
		expect(await store.getPNForLID('900101@lid')).toBeNull()
		await failed
	})

	it.each([
		['a device', pair('100:3', 900)],
		['a hosted number', { pn: '100@hosted', lid: '900@lid' }],
		['digits that a number loses', pair('0100', '12345678901234567890')]
	])('keep an address with %s as it is', async (_name, special) => {
		await add([pair(5, 6), special])
		expect(saves).toEqual([[pair(5, 6), special]])
	})

	it('are forgotten when the store closes, and whoever added them hears of it', async () => {
		keepBusy()
		const added = add(pairs(100, 3))
		store.close()
		await expect(added).rejects.toThrow('Socket ended before the pairs were saved')
		for (let i = 0; i < 5; i++) await nextPass()
		expect(rows).toEqual({})
	})
})
