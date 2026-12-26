import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals'
import P from 'pino'
import { LIDMappingStore } from '../../Signal/lid-mapping'
import type { LIDMapping, SignalDataSet, SignalKeyStore } from '../../Types'
import { addTransactionCapability } from '../../Utils/auth-utils'
import { nextPass } from '../../Utils/turns'
import { keepBusyUntil } from '../TestUtils/busy-process'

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

	const add = (some: LIDMapping[]) => store.savePairs(some, save, true)
	const saveNow = (some: LIDMapping[]) => store.savePairs(some, save, false)
	/** keeps the process busy, like a slow disk does */
	const block = async (ms: number) => {
		for (const end = performance.now() + ms; performance.now() < end; );
	}

	/** takes the turn of this pass */
	const keepBusy = () => void new LIDMappingStore(keys(), logger).savePairs([pair(1, 2)], () => block(5), true)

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

	it('are found by whoever asks before their turn, and saved then together with the oldest ones', async () => {
		keepBusy()
		let isAdded = false
		const list = pairs(1_000, 300)
		const added = add(list).then(() => (isAdded = true))
		expect(rows).toEqual({})
		expect(await store.getPNForLID('901250:7@lid')).toBe('1250:7@s.whatsapp.net')
		expect(await store.getLIDForPN('1299@s.whatsapp.net', { useUSync: false })).toBe('901299@lid')
		expect(saves).toEqual([
			[...list.slice(0, 127), list[250]],
			[...list.slice(127, 250), ...list.slice(251, 255), list[299]]
		])
		expect(isAdded).toBe(false)
		// their turn saves the rest
		await added
		expect(saves.slice(2)).toEqual([list.slice(255, 299)])
	})

	it('do not cost a save for each one who asks', async () => {
		keepBusy()
		const list = pairs(1_000, 256)
		void add(list)
		const found = await Promise.all(list.map(({ pn }) => store.getLIDForPN(pn, { useUSync: false })))
		expect(found).toEqual(list.map(({ lid }) => lid))
		expect(saves).toHaveLength(2)
	})

	it('of small lists are saved together, and each list is told', async () => {
		keepBusy()
		const lists = [pairs(100, 60), pairs(200, 60), pairs(300, 60)]
		await Promise.all(lists.map(add))
		expect(saves).toEqual([[...lists[0]!, ...lists[1]!, ...lists[2]!.slice(0, 8)], lists[2]!.slice(8)])
	})

	it('are not told as saved while one that was asked for is still being saved, or could not be', async () => {
		keepBusy()
		beforeSave = async () => {
			beforeSave = undefined
			for (let i = 0; i < 5; i++) await nextPass()
			throw new Error('store is down')
		}

		const added = add(pairs(1_000, 200)).catch((err: Error) => err.message)
		expect(await store.getPNForLID('901150@lid')).toBeNull()
		expect(await added).toBe('store is down')
		// the others still get their turn
		for (let i = 0; i < 5_000 && !rows[1199]; i++) await nextPass()
		expect(rows).toMatchObject({ 1149: '901149', 1151: '901151' })
		expect(rows).not.toHaveProperty('1150')
	})

	it('do not hold up who asks for someone else', async () => {
		beforeSave = () => new Promise(() => {})
		void add(pairs(100, 3)).catch(() => {})
		expect(await store.getLIDForPN('5@s.whatsapp.net', { useUSync: false })).toBeNull()
		expect(await store.getPNForLID('5@lid')).toBeNull()
		await store.storeLIDPNMappings([pair(5, 6)])
		expect(rows).toEqual({ 5: '6', '6_reverse': '5' })
	})

	it('are saved in parts, with a pass of the event loop between them, also for who asks for all of them', async () => {
		keepBusy()
		beforeSave = () => block(51)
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
		const found = await store.getPNsForLIDs(pairs(1_000, 600).map(({ lid }) => lid))
		isDone = true
		expect(found).toHaveLength(600)
		expect(saves.map(({ length }) => length)).toEqual([128, 128, 128, 128, 88])
		expect(saves.flat()).toEqual(pairs(1_000, 600))
		expect(passes).toBeGreaterThanOrEqual(4)
	})

	it('are saved in parts at once for who waits for a long list, before the ones in turn', async () => {
		keepBusy()
		const inTurn = add(pairs(1_000, 10))
		const now = saveNow(pairs(2_000, 300))
		// all of them are found from the start
		expect(await store.getPNForLID('902299@lid')).toBe('2299:0@s.whatsapp.net')
		await now
		expect(saves.map(({ length }) => length)).toEqual([128, 128, 44])
		await inTurn
		expect(saves).toHaveLength(4)
	})

	it('get more time the longer their list has waited, so a list is done in seconds while data never stops coming in', async () => {
		const clock = { now: performance.now() }
		const spy = jest.spyOn(performance, 'now').mockImplementation(() => clock.now)
		try {
			// 500 parts of 3 ms
			let isSaved = false
			const list = store.savePairs(pairs(100, 64_000), async () => void (clock.now += 3), true)
			const saved = list.then(() => (isSaved = true))
			const { tookMs } = await keepBusyUntil(clock, 20, () => isSaved)
			await saved
			expect(tookMs).toBeLessThan(6_000)
		} finally {
			spy.mockRestore()
		}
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
