import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals'
import P from 'pino'
import { LIDMappingStore } from '../../Signal/lid-mapping'
import type { LIDMapping, SignalDataSet, SignalKeyStore } from '../../Types'
import { runOutsideContext } from '../../Utils/async-context'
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
	let isDown = false

	const save = async (some: LIDMapping[]) => {
		await beforeSave?.()
		// like the socket does, before it moves the sessions
		await store.getLIDsForPNs([some[0]!.pn], { useUSync: false })
		await store.storeLIDPNMappings(some)
		saves.push(some)
	}

	const add = (some: LIDMapping[]) => store.savePairs!(some, save, true)
	const saveNow = (some: LIDMapping[]) => store.savePairs!(some, save, false)
	/** keeps the process busy, like a slow disk does */
	const block = async (ms: number) => {
		for (const end = performance.now() + ms; performance.now() < end; );
	}

	/** takes the turn of this pass */
	const keepBusy = () => void new LIDMappingStore(keys(), logger).savePairs!([pair(1, 2)], () => block(5), true)

	const keys = (data: Record<string, string> = {}) =>
		addTransactionCapability(
			{
				get: async (_type, ids) => Object.fromEntries(ids.filter(id => id in data).map(id => [id, data[id]])),
				set: async (update: SignalDataSet) => {
					if (isDown) throw new Error('store is down')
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
		isDown = false
		storeKeys = keys(rows)
		store = new LIDMappingStore(storeKeys, logger)
	})

	afterEach(() => store.close())

	it('are saved at once if no other account has had a turn in this pass', async () => {
		const added = add(pairs(1_000, 300))
		await Promise.resolve()
		keepBusy()
		await added
		expect(saves).toEqual([pairs(1_000, 300)])
	})

	it('are found by whoever asks before their turn, and saved then ahead of the others', async () => {
		keepBusy()
		let isAdded = false
		const list = pairs(1_000, 300)
		const added = add(list).then(() => (isAdded = true))
		expect(rows).toEqual({})
		expect(await store.getPNForLID('901250:7@lid')).toBe('1250:7@s.whatsapp.net')
		expect(await store.getLIDForPN('1299@s.whatsapp.net', { useUSync: false })).toBe('901299@lid')
		expect(saves).toEqual([[list[250]], [list[299]]])
		expect(isAdded).toBe(false)
		// their turn saves the rest
		await added
		expect(saves.slice(2)).toEqual([[...list.slice(0, 250), ...list.slice(251, 299)]])
	})

	it('of small lists are saved together, and each list is told', async () => {
		keepBusy()
		const lists = [pairs(1_000, 500), pairs(2_000, 500), pairs(3_000, 60)]
		await Promise.all(lists.map(add))
		expect(saves).toEqual([[...lists[0]!, ...lists[1]!], lists[2]])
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

	it('are not all gone through again for each lookup', async () => {
		keepBusy()
		let reads = 0
		const list = pairs(1_000, 5_000).map(({ pn, lid }) => ({
			get pn() {
				reads++
				return pn
			},
			get lid() {
				reads++
				return lid
			}
		}))
		const added = add(list)
		await store.getPNForLID('1@lid')
		reads = 0
		for (let i = 2; i < 100; i++) expect(await store.getPNForLID(`${i}@lid`)).toBeNull()
		expect(reads).toBe(0)
		// the rest is not touched for one that waits
		expect(await store.getPNForLID('901250@lid')).toBe('1250:0@s.whatsapp.net')
		expect(reads).toBeLessThan(2 * list.length)
		// it is gone from its list, so that is gone through once more at most
		reads = 0
		await store.getPNForLID('901250@lid')
		expect(reads).toBeLessThan(2 * 1_024)
		await added
	})

	it.each([true, false])('do not hold up who asks for one that was saved before, in turn: %s', async inTurn => {
		await store.storeLIDPNMappings([pair(100, 900)])
		let end!: () => void
		beforeSave = () => new Promise(resolve => (end = resolve))
		const learn = inTurn ? add : saveNow
		const first = learn([pair(100, 900), pair(101, 901)])
		for (let i = 0; i < 5; i++) await nextPass()
		const second = learn([pair(100, 900), pair(102, 902)])
		expect(await store.getPNForLID('900@lid')).toBe('100:0@s.whatsapp.net')
		// nothing is left to save here
		await learn([pair(100, 900)])
		end()
		await first
		for (let i = 0; i < 5; i++) await nextPass()
		end()
		await second
		expect(saves).toEqual([[pair(101, 901)], [pair(102, 902)]])
	})

	it('are all passed on if an app has replaced how they are saved, also those that were saved before', async () => {
		const seen: LIDMapping[][] = []
		const original = store.storeLIDPNMappings.bind(store)
		store.storeLIDPNMappings = async (some, options) => {
			seen.push(some)
			return original(some, options)
		}

		await saveNow([pair(100, 900)])
		await add([pair(100, 900), pair(101, 901)])
		await saveNow([pair(100, 900)])
		expect(seen).toEqual([[pair(100, 900)], [pair(100, 900), pair(101, 901)], [pair(100, 900)]])
	})

	it('that were saved before still replace a pair that waits or comes before them in the list', async () => {
		await store.storeLIDPNMappings([pair(100, 900), pair(200, 800)])
		keepBusy()
		const older = add([pair(100, 901)])
		const newer = add([pair(100, 900), pair('200:3', 801), pair(200, 800)])
		expect(await store.getLIDForPN('100@s.whatsapp.net', { useUSync: false })).toBe('900@lid')
		await Promise.all([older, newer])
		expect(rows).toMatchObject({ 100: '900', '900_reverse': '100', 200: '800', '800_reverse': '200' })
	})

	it('are saved again if the LID belongs to another number the other way round', async () => {
		Object.assign(rows, { 100: '900', 200: '900', '900_reverse': '200' })
		for (const pn of [100, 200]) {
			expect(await store.getLIDForPN(`${pn}@s.whatsapp.net`, { useUSync: false })).toBe('900@lid')
		}

		await saveNow([pair(100, 900)])
		expect(rows).toEqual({ 100: '900', '900_reverse': '100' })
	})

	it('that were saved before still replace a pair that is being saved', async () => {
		await store.storeLIDPNMappings([pair(100, 900)])
		let end!: () => void
		beforeSave = () => new Promise(resolve => (end = resolve))
		const older = saveNow([pair(100, 901)])
		for (let i = 0; i < 5; i++) await nextPass()
		beforeSave = undefined
		const newer = saveNow([pair(100, 900)])
		end()
		await Promise.all([older, newer])
		expect(rows).toEqual({ 100: '900', '900_reverse': '100' })
	})

	it('are saved again after a save that may have gone through only in part', async () => {
		await store.storeLIDPNMappings([pair(100, 900)])
		jest.spyOn(storeKeys, 'transaction').mockRejectedValueOnce(new Error('connection lost'))
		await expect(saveNow([pair(100, 901)])).rejects.toThrow('connection lost')
		rows['901_reverse'] = '100'
		expect(await store.getPNForLID('901@lid')).toBe('100:0@s.whatsapp.net')
		await saveNow([pair(100, 901)])
		expect(rows[100]).toBe('901')
	})

	it('are waited for by who asks for them, but not the saves after that', async () => {
		const ends: (() => void)[] = []
		beforeSave = () => new Promise(resolve => ends.push(resolve))
		const first = saveNow([pair(101, 901)])
		const second = saveNow([pair(102, 902)])
		const found = store.getPNForLID('901@lid')
		for (let i = 0; i < 5; i++) await nextPass()
		ends[0]!()
		expect(await found).toBe('101:0@s.whatsapp.net')
		expect(rows).not.toHaveProperty('102')
		for (let i = 0; i < 5; i++) await nextPass()
		ends[1]!()
		await Promise.all([first, second])
	})

	it('are saved in parts, with a pass of the event loop between them, also for who asks for all of them', async () => {
		keepBusy()
		beforeSave = () => block(51)
		const added = add(pairs(10_000, 3_000))
		let passes = 0
		let isDone = false
		const count = async () => {
			while (!isDone) {
				await nextPass()
				passes++
			}
		}

		void count()
		const found = await store.getPNsForLIDs(pairs(10_000, 3_000).map(({ lid }) => lid))
		isDone = true
		expect(found).toHaveLength(3_000)
		expect(saves.map(({ length }) => length)).toEqual([1_024, 1_024, 952])
		expect(saves.flat()).toEqual(pairs(10_000, 3_000))
		expect(passes).toBeGreaterThanOrEqual(2)
		// nothing is left that could wait for a turn
		store.close()
		await added
	})

	it('are saved in all parts if one of them fails, and whoever added them hears of the first error', async () => {
		const list = pairs(10_000, 3_000)
		const saved = store.savePairs!(
			list,
			async some => {
				await save(some)
				// like a session that can't be moved
				if (some[0] !== list[2_048]) throw new Error(`cannot move ${some[0]!.pn}`)
			},
			false
		)
		await expect(saved).rejects.toThrow('cannot move 10000@s.whatsapp.net')
		expect(saves.flat()).toEqual(list)
		expect(await store.getLIDForPN('12999@s.whatsapp.net', { useUSync: false })).toBe('912999@lid')
	})

	it('wait behind the ones that somebody needs now', async () => {
		keepBusy()
		const inTurn = add(pairs(1_000, 10))
		const now = saveNow(pairs(2_000, 300))
		// found from the start
		expect(await store.getPNForLID('902299@lid')).toBe('2299:0@s.whatsapp.net')
		await now
		expect(saves).toEqual([pairs(2_000, 300)])
		await inTurn
		expect(saves).toHaveLength(2)
	})

	it('get more time the longer their list has waited, so a list is done in seconds while data never stops coming in', async () => {
		const clock = { now: performance.now() }
		const spy = jest.spyOn(performance, 'now').mockImplementation(() => clock.now)
		try {
			// 500 parts of 3 ms
			let isSaved = false
			const list = store.savePairs!(pairs(100, 500 * 1_024), async () => void (clock.now += 3), true)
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
		const inTurn = Promise.all([[pair(100, 901), pair(101, 902)], [pair(100, 903)]].map(add))
		await store.storeLIDPNMappings([pair(102, 902)])
		expect(await store.getLIDForPN('100@s.whatsapp.net', { useUSync: false })).toBe('903@lid')
		await inTurn
		expect(rows).toEqual({ 100: '903', '903_reverse': '100', 102: '902', '902_reverse': '102' })
	})

	it('never replace a newer pair, also if only that one was asked for', async () => {
		keepBusy()
		const older = add([pair(100, 901), pair(101, 902)])
		const newer = add([pair(100, 903)])
		// nothing in the older list has this LID, but its phone number is there
		expect(await store.getPNForLID('903@lid')).toBe('100:0@s.whatsapp.net')
		expect(rows).not.toHaveProperty('101')
		await Promise.all([older, newer])
		expect(rows).toEqual({ 100: '903', '903_reverse': '100', 101: '902', '902_reverse': '101' })
	})

	it.each(['wait for their turn', 'wait for another save', 'are being saved'])(
		'never replace newer pairs that a transaction saves while they %s',
		async state => {
			let goOn = () => {}

			const waits = new Promise<void>(resolve => (goOn = resolve))
			beforeSave = () => waits
			if (state === 'wait for their turn') keepBusy()
			if (state === 'wait for another save') void saveNow([pair(5, 6)])
			const older = [pair(100, 901), pair(101, 902), pair(102, 903)]
			const saved = state === 'wait for their turn' ? add(older) : saveNow(older)
			if (state === 'are being saved') await nextPass()
			// two numbers swap their LIDs
			const newer = [pair('100:3', 902), pair(101, 901)]
			await storeKeys.transaction(() => store.storeLIDPNMappings(newer), 'lid-mapping')
			goOn()
			await saved
			await store.settle!(['100@s.whatsapp.net', '101@s.whatsapp.net'])
			expect(rows).toMatchObject({ 100: '902', '902_reverse': '100', 101: '901', '901_reverse': '101', 102: '903' })
		}
	)

	it('are found with the newer pair of a transaction by whoever asks before their turn', async () => {
		keepBusy()
		const added = add([pair(100, 901), pair(101, 902)])
		await storeKeys.transactWith({ records: [] }, () => store.storeLIDPNMappings([pair('100:3', 903)]))
		expect(await store.getLIDForPN('100@s.whatsapp.net', { useUSync: false })).toBe('903@lid')
		expect(rows).not.toHaveProperty('101')
		await added
	})

	it('are waited for by whoever asks for the newer pair of a transaction before it is saved again', async () => {
		const goOn: (() => void)[] = []
		beforeSave = () => new Promise(resolve => goOn.push(resolve))
		const saved = saveNow([pair(100, 901)])
		await nextPass()
		await storeKeys.transaction(() => store.storeLIDPNMappings([pair(100, 902)]), 'app')
		goOn[0]!()
		while (goOn.length < 2) await nextPass()
		const found = store.getPNForLID('902@lid')
		for (let i = 0; i < 3; i++) await nextPass()
		goOn[1]!()
		expect(await found).toBe('100:0@s.whatsapp.net')
		await saved
	})

	it('do not hold up who asks for others that the same transaction saves', async () => {
		let goOn = () => {}

		beforeSave = () => new Promise<void>(resolve => (goOn = resolve))
		const saved = saveNow([pair(100, 901), pair(101, 902)])
		await nextPass()
		beforeSave = undefined
		await storeKeys.transaction(() => store.storeLIDPNMappings([pair(100, 903), pair(5, 6)]), 'app')
		expect(await store.getLIDForPN('5@s.whatsapp.net', { useUSync: false })).toBe('6@lid')
		expect(saves).toEqual([])
		goOn()
		await saved
		expect(await store.getLIDForPN('100@s.whatsapp.net', { useUSync: false })).toBe('903@lid')
		expect(saves).toEqual([[pair(100, 901), pair(101, 902)], [pair(100, 903)]])
	})

	it.each(['undone', 'store is down'])('are not replaced by a transaction that fails, %s', async error => {
		let goOn!: () => void
		beforeSave = () => new Promise<void>(resolve => (goOn = resolve))
		const saved = saveNow([pair(100, 901)])
		await nextPass()
		beforeSave = undefined
		const failed = storeKeys.transaction(async () => {
			await storeKeys.transactWith({ records: [] }, () => store.storeLIDPNMappings([pair(100, 902)]))
			if (error === 'undone') throw new Error(error)
			isDown = true
		}, 'app')
		await expect(failed).rejects.toThrow(error)
		isDown = false
		goOn()
		await saved
		expect(await store.getLIDForPN('100@s.whatsapp.net', { useUSync: false })).toBe('901@lid')
		expect(await store.getPNForLID('902@lid')).toBeNull()
		expect(rows).toEqual({ 100: '901', '901_reverse': '100' })
		// nothing about them is left to save
		await saveNow([pair(100, 901)])
		expect(saves).toEqual([[pair(100, 901)]])
	})

	describe('and are replaced by a transaction', () => {
		let goOn!: () => void
		let saved: Promise<void>
		beforeEach(async () => {
			beforeSave = () => new Promise<void>(resolve => (goOn = resolve))
			saved = saveNow([pair(100, 901)])
			await nextPass()
			beforeSave = undefined
		})

		const isLast = async (lid: string) => {
			await saved
			await store.settle!(['100@s.whatsapp.net'])
			expect(rows).toEqual({ 100: lid, [`${lid}_reverse`]: '100' })
			// also after a restart
			for (const some of [store, new LIDMappingStore(storeKeys, logger)]) {
				expect(await some.getLIDForPN('100@s.whatsapp.net', { useUSync: false })).toBe(`${lid}@lid`)
				for (const other of ['901', '902', '903']) {
					expect(await some.getPNForLID(`${other}@lid`)).toBe(other === lid ? '100:0@s.whatsapp.net' : null)
				}
			}
		}

		const newer: [string, () => Promise<void>][] = [
			['a list in turn', () => add([pair(100, 903)])],
			['a list', () => saveNow([pair(100, 903)])],
			['a pair', () => store.storeLIDPNMappings([pair(100, 903)])]
		]
		it.each(
			newer.flatMap(([what, addNewer]) =>
				['app', 'lid-mapping'].flatMap(lock =>
					[true, false].map(isCommitted => ({ what, addNewer, lock, isCommitted }))
				)
			)
		)('$what that comes meanwhile is still the newest, lock $lock, saved: $isCommitted', async test => {
			let added!: Promise<void>
			const transaction = storeKeys.transaction(async () => {
				await store.storeLIDPNMappings([pair(100, 902)])
				added = runOutsideContext(test.addNewer)
				goOn()
				// saving waits for this transaction if it has the lock of the pairs
				if (test.lock === 'app') await Promise.all([saved, added])
				else for (let i = 0; i < 5; i++) await nextPass()
				if (!test.isCommitted) throw new Error('undone')
			}, test.lock)
			await (test.isCommitted ? transaction : expect(transaction).rejects.toThrow('undone'))
			await added
			await isLast('903')
		})

		it('nothing is remembered of one that is undone after the older pair is saved', async () => {
			const transaction = storeKeys.transaction(async () => {
				goOn()
				await saved
				await store.storeLIDPNMappings([pair(100, 902)])
				throw new Error('undone')
			}, 'app')
			await expect(transaction).rejects.toThrow('undone')
			await isLast('901')
		})

		it('a pair that comes in often meanwhile is saved again only once', async () => {
			await storeKeys.transaction(async () => {
				await store.storeLIDPNMappings([pair(100, 902)])
				goOn()
				await saved
				for (let i = 0; i < 20; i++) await runOutsideContext(() => saveNow([pair(100, i % 2 ? 902 : 903)]))
				saves.length = 0
			}, 'app')
			await isLast('902')
			expect(saves).toEqual([[pair(100, 903)], [pair(100, 902)]])
		})

		it('a list that names somebody twice meanwhile counts as a whole', async () => {
			await storeKeys.transaction(async () => {
				await store.storeLIDPNMappings([pair(100, 902)])
				goOn()
				await runOutsideContext(() => saveNow([pair(101, 902), pair(101, 904)]))
			}, 'app')
			await saved
			await store.settle!(['100@s.whatsapp.net', '101@s.whatsapp.net'])
			expect(rows).toEqual({ 100: '902', '902_reverse': '100', 101: '904', '904_reverse': '101' })
		})

		it('what goes on after the end of a transaction leaves nothing to save', async () => {
			let end!: () => void
			let late!: Promise<void>
			await storeKeys.transaction(async () => {
				late = new Promise<void>(resolve => (end = resolve)).then(() => store.storeLIDPNMappings([pair(100, 902)]))
			}, 'app')
			end()
			await late
			goOn()
			await isLast('901')
			saves.length = 0
			await saveNow([pair(100, 901)])
			expect(saves).toEqual([])
		})

		it.each([
			['number', pair(100, 903), { 100: '903', '903_reverse': '100' }],
			['LID', pair(200, 902), { 200: '902', '902_reverse': '200' }]
		])(
			'a list with the same %s that comes while a transaction prepares its own is the newest',
			async (_, last, left) => {
				let prepared!: () => void
				await storeKeys.transaction(async () => {
					beforeSave = () => new Promise<void>(resolve => (prepared = resolve))
					const own = saveNow([pair(100, 902)])
					beforeSave = undefined
					const newest = runOutsideContext(() => saveNow([last]))
					prepared()
					await own
					goOn()
					await newest
				}, 'app')
				await store.settle!(['100@s.whatsapp.net', '200@s.whatsapp.net'])
				expect(rows).toEqual(left)
			}
		)

		it('the pair that another transaction stores later is the newest, also if that one ends first', async () => {
			await storeKeys.transaction(async () => {
				await store.storeLIDPNMappings([pair(100, 902)])
				await runOutsideContext(() => storeKeys.transaction(() => store.storeLIDPNMappings([pair(200, 902)]), 'other'))
				goOn()
				await saved
			}, 'app')
			await store.settle!(['100@s.whatsapp.net', '200@s.whatsapp.net'])
			expect(rows).toEqual({ 200: '902', '902_reverse': '200' })
		})

		it('a pair that has waited for the older one does not replace that of a later transaction', async () => {
			// it takes long to move the sessions
			const moveSessions = async () => {
				for (let i = 0; i < 10; i++) await nextPass()
				return true
			}

			const waited = store.storeLIDPNMappings([pair(100, 903)], { moveSessions })
			await storeKeys.transaction(() => store.storeLIDPNMappings([pair(100, 902)]), 'app')
			goOn()
			await waited
			await isLast('902')
		})

		it('the last pair of the same transaction is the newest', async () => {
			await storeKeys.transaction(async () => {
				await store.storeLIDPNMappings([pair(100, 902)])
				goOn()
				await saved
				await store.storeLIDPNMappings([pair(100, 903)])
			}, 'app')
			await isLast('903')
		})

		it('the pair of a later transaction is the newest', async () => {
			let endLater!: () => void
			let later!: Promise<void>
			await storeKeys.transaction(async () => {
				await store.storeLIDPNMappings([pair(100, 902)])
				goOn()
				await saved
				later = runOutsideContext(() =>
					storeKeys.transaction(async () => {
						await store.storeLIDPNMappings([pair(100, 903)])
						await new Promise<void>(resolve => (endLater = resolve))
					}, 'other')
				)
				await nextPass()
				beforeSave = () => new Promise<void>(resolve => (goOn = resolve))
			}, 'app')
			endLater()
			await later
			await nextPass()
			beforeSave = undefined
			goOn()
			await isLast('903')
		})
	})

	it('are also replaced by a transaction if an app has wrapped the key store', async () => {
		store = new LIDMappingStore({ ...storeKeys }, logger)
		let goOn!: () => void
		beforeSave = () => new Promise<void>(resolve => (goOn = resolve))
		const saved = saveNow([pair(100, 901)])
		await nextPass()
		beforeSave = undefined
		await storeKeys.transaction(() => store.storeLIDPNMappings([pair(100, 902)]), 'app')
		goOn()
		await saved
		expect(await store.getLIDForPN('100@s.whatsapp.net', { useUSync: false })).toBe('902@lid')
		expect(rows).toEqual({ 100: '902', '902_reverse': '100' })
	})

	it('are saved once if the app does it in a transaction', async () => {
		const inTransaction = jest.fn((some: LIDMapping[]) =>
			storeKeys.transaction(() => store.storeLIDPNMappings(some), 'app')
		)
		await store.savePairs!(pairs(100, 3), inTransaction, true)
		expect(inTransaction).toHaveBeenCalledTimes(1)
	})

	it('are also waited for by what an earlier save has started and left running', async () => {
		let ask!: () => void
		let isSaved!: () => void
		const asked = new Promise<void>(resolve => (ask = resolve))
		let found: Promise<string | null> | undefined
		beforeSave = async () => void (found = asked.then(() => store.getPNForLID('901100@lid')))
		await saveNow([pair(5, 6)])

		beforeSave = () => new Promise(resolve => (isSaved = resolve))
		const added = add(pairs(1_000, 200))
		ask()
		for (let i = 0; i < 5; i++) await nextPass()
		isSaved()
		expect(await found).toBe('1100:0@s.whatsapp.net')
		await added
	})

	it('are also waited for by what runs while another account saves its own', async () => {
		keepBusy()
		const other = new LIDMappingStore(keys(), logger)
		const added = other.savePairs!(pairs(100, 3), some => other.storeLIDPNMappings(some), true)
		let found: string | null | undefined
		beforeSave = async () => void (found = await other.getPNForLID('900101@lid'))
		await saveNow([pair(5, 6)])
		expect(found).toBe('101:0@s.whatsapp.net')
		await added
		other.close()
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
		['a hosted number', { pn: '100@hosted', lid: '900@lid' }]
	])('do not wait if one has %s, which nobody would find', async (_name, special) => {
		keepBusy()
		const older = add([pair(5, 7)])
		await add([pair(5, 6), special])
		expect(saves).toEqual([[pair(5, 7)], [pair(5, 6), special]])
		await older
	})

	it.each([
		['a list', pairs(1_000, 300)],
		['a list with a device', [pair('100:3', 900), pair(101, 901)]]
	])('are neither saved nor waited for if they come after the store has closed: %s', async (_name, some) => {
		store.close()
		await expect(add(some)).rejects.toThrow('Socket ended before the pairs were saved')
		for (let i = 0; i < 5; i++) await nextPass()
		expect(saves).toEqual([])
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
