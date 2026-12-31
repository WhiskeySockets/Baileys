/** Pairs that are saved and looked up at the same time, on a store that answers late. */
import P from 'pino'
import { LIDMappingStore } from '../../Signal/lid-mapping'
import type { SignalDataSet, SignalKeyStore } from '../../Types'
import { addTransactionCapability } from '../../Utils/auth-utils'
import { type Member, withMemberInsert } from '../../Utils/member-pairs'

const logger = P({ level: 'silent' })
const pn = (user: number) => `${user}@s.whatsapp.net`
const lid = (user: number) => `${user}@lid`
const nextPass = () => new Promise<void>(resolve => setImmediate(resolve))

const setup = () => {
	const saved: Record<string, string> = {}
	const calls: string[] = []
	/** what each store call waits for: a read after it has read, a save before it saves */
	const wait: { get: () => Promise<unknown>; set: () => Promise<unknown> } = { get: nextPass, set: nextPass }
	const store = {
		get: async (_type: string, ids: string[]) => {
			calls.push(`get ${ids.join()}`)
			const found = Object.fromEntries(ids.filter(id => saved[id]).map(id => [id, saved[id]]))
			await wait.get()
			return found
		},
		set: async (data: SignalDataSet) => {
			calls.push('set')
			await wait.set()
			for (const [id, value] of Object.entries(data['lid-mapping']!)) {
				if (value === null) delete saved[id]
				else saved[id] = value
			}
		}
	} as unknown as SignalKeyStore
	withMemberInsert(store, async (members: readonly Member[]) => {
		calls.push('insert')
		await wait.set()
		if (members.some(({ pnUser, lidUser }) => saved[pnUser] || saved[`${lidUser}_reverse`])) return undefined
		for (const { pnUser, lidUser } of members)
			Object.assign(saved, { [pnUser]: lidUser, [`${lidUser}_reverse`]: pnUser })
		return new Set()
	})
	const keys = addTransactionCapability(store, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 1 })
	const updates: string[] = []
	const mapping = new LIDMappingStore(keys, logger, undefined, pair => updates.push(pair.lid))
	const save = (...pairs: [pn: number, lid: number][]) =>
		mapping.storeLIDPNMappings(pairs.map(([p, l]) => ({ pn: pn(p), lid: lid(l) })))
	const lidOf = async (user: number) => (await mapping.getLIDForPN(pn(user), { useUSync: false }))?.split('@')[0]
	const pnOf = async (user: number) => (await mapping.getPNForLID(lid(user)))?.split(':')[0]
	return { keys, saved, calls, wait, store, updates, mapping, save, lidOf, pnOf }
}

/** Holds the next call back until `open`. */
const holdNext = (wait: ReturnType<typeof setup>['wait'], call: 'get' | 'set') => {
	let open = () => {}

	const opened = new Promise<void>(resolve => (open = resolve))
	wait[call] = () => {
		wait[call] = nextPass
		return opened
	}

	return () => open()
}

describe('LIDMappingStore with several calls at once', () => {
	const stores: LIDMappingStore[] = []
	const make = () => {
		const made = setup()
		stores.push(made.mapping)
		return made
	}

	afterEach(() => {
		for (const store of stores.splice(0)) store.close()
	})

	it.each(['lookup', 'matching save'])('does not remember an app write after rollback (%s)', async action => {
		const { keys, saved, save, lidOf, pnOf } = make()
		Object.assign(saved, { '1': '11', '11_reverse': '1' })
		const work = async () => {
			const reading = action === 'lookup' && lidOf(1)
			await keys.set({ 'lid-mapping': { '1': '12', '12_reverse': '1', '11_reverse': null } })
			if (reading) expect(await reading).toBe('12')
			else await save([1, 12])
			throw new Error('stopped')
		}

		await expect(keys.transactWith({ records: [] }, work)).rejects.toThrow('stopped')
		expect(await lidOf(1)).toBe('11')
		expect(await pnOf(12)).toBeUndefined()
		await save([1, 12])
		expect(saved).toEqual({ '1': '12', '12_reverse': '1' })
	})

	it('does not restore an old reverse lookup from a transaction after a remap', async () => {
		const { keys, saved, save, lidOf, pnOf } = make()
		Object.assign(saved, { '1': '11', '11_reverse': '1' })
		let resume!: () => void
		const paused = new Promise<void>(resolve => (resume = resolve))
		const outer = keys.transaction(async () => {
			await keys.get('lid-mapping', ['11_reverse'])
			await paused
			await pnOf(11)
		}, 'app')

		await nextPass()
		await nextPass()
		await save([1, 12])
		resume()
		await outer
		expect(await lidOf(1)).toBe('12')
		expect(await pnOf(11)).toBeUndefined()
		expect(await pnOf(12)).toBe('1')
	})

	it('does not share a pending transaction lookup with another caller', async () => {
		const { keys, saved, lidOf, wait } = make()
		Object.assign(saved, { '1': '11', '11_reverse': '1' })
		const resume = holdNext(wait, 'get')
		const outer = keys.transaction(async () => {
			const reading = lidOf(1)
			await keys.set({ 'lid-mapping': { '1': '12', '12_reverse': '1', '11_reverse': null } })
			await reading
			throw new Error('stopped')
		}, 'app')

		await nextPass()
		const outside = lidOf(1)
		resume()
		await expect(outer).rejects.toThrow('stopped')
		expect(await outside).toBe('11')
	})

	it('hides a staged pair from outside lookups even when it rolls back', async () => {
		const { keys, save, lidOf, pnOf, mapping } = make()
		let start!: () => void
		const ready = new Promise<void>(resolve => (start = resolve))
		const outside = ready.then(() => Promise.all([lidOf(1), pnOf(11)]))
		await expect(
			keys.transaction(async () => {
				await save([1, 11])
				start()
				await outside
				throw new Error('stopped')
			}, 'app')
		).rejects.toThrow('stopped')
		expect(await outside).toEqual([undefined, undefined])
		expect(mapping['saving'].size).toBe(0)
	})

	it('sees its own remap of a cached number even after an outside lookup', async () => {
		const { keys, save, lidOf, pnOf, calls } = make()
		await save([1, 11])
		let start!: () => void
		const ready = new Promise<void>(resolve => (start = resolve))
		const outside = ready.then(() => Promise.all([lidOf(1), pnOf(11), pnOf(12)]))
		await keys.transactWith({ records: [] }, async () => {
			await save([1, 12])
			start()
			await outside
			expect(await Promise.all([lidOf(1), pnOf(11), pnOf(12)])).toEqual(['12', undefined, '1'])
		})
		expect(await outside).toEqual(['11', '1', undefined])
		calls.length = 0
		expect(await lidOf(1)).toBe('12')
		expect(await pnOf(12)).toBe('1')
		expect(calls).toEqual([])
	})

	it('does not publish an older pair when its store call returns after a later save', async () => {
		const { keys, store, saved, save, lidOf, pnOf, updates } = make()
		let written!: () => void
		let resume!: () => void
		const ready = new Promise<void>(resolve => (written = resolve))
		const held = new Promise<void>(resolve => (resume = resolve))
		const set = store.set.bind(store)
		store.set = async data => {
			await set(data)
			if (data['lid-mapping']?.['1'] === '11') {
				written()
				await held
			}
		}

		const older = keys.transaction(() => save([1, 11]), 'app')
		await ready
		await save([1, 12])
		resume()
		await older
		expect(saved).toEqual({ '1': '12', '12_reverse': '1' })
		expect(await lidOf(1)).toBe('12')
		expect(await pnOf(11)).toBeUndefined()
		expect(await pnOf(12)).toBe('1')
		expect(updates).toEqual([lid(12)])
	})

	it('publishes only the last pair in a transaction and only after commit', async () => {
		const { keys, updates, save, lidOf, pnOf } = make()
		await keys.transaction(async () => {
			await save([1, 11])
			await save([1, 12])
			expect(updates).toEqual([])
		}, 'app')
		expect(updates).toEqual([lid(12)])
		expect(await lidOf(1)).toBe('12')
		expect(await pnOf(11)).toBeUndefined()
	})

	it('reports a retry once if the outer commit wrote the pair and then failed', async () => {
		const { keys, store, updates, save, lidOf } = make()
		const set = store.set.bind(store)
		store.set = async data => {
			await set(data)
			throw new Error('disconnected')
		}

		await expect(keys.transaction(() => save([1, 11]), 'app')).rejects.toThrow('disconnected')
		expect(updates).toEqual([])
		store.set = set
		expect(await lidOf(1)).toBe('11')
		await save([1, 11])
		await save([1, 11])
		expect(updates).toEqual([lid(11)])
	})

	it.each(['work', 'commit', 'records'])(
		'forgets a replacement when the outer transaction fails during %s',
		async failure => {
			const { keys, save, saved, wait, lidOf, pnOf } = make()
			await save([1, 11])
			const work = async () => {
				await save([1, 12])
				expect(await lidOf(1)).toBe('12')
				if (failure !== 'commit') throw new Error('stopped')
			}

			if (failure === 'commit')
				wait.set = async () => {
					throw new Error('stopped')
				}

			await expect(
				failure === 'records' ? keys.transactWith({ records: [] }, work) : keys.transaction(work, 'app')
			).rejects.toThrow('stopped')
			expect(saved).toEqual({ '1': '11', '11_reverse': '1' })
			expect(await lidOf(1)).toBe('11')
			expect(await pnOf(12)).toBeUndefined()
			expect(await pnOf(11)).toBe('1')
		}
	)

	it('keeps a pair that another save committed before the outer transaction failed', async () => {
		const { keys, save, saved, calls, lidOf, pnOf } = make()
		await save([1, 11])

		let staged = () => {}

		let fail = () => {}

		const isStaged = new Promise<void>(resolve => (staged = resolve))
		const failed = new Promise<void>(resolve => (fail = resolve))
		const outer = keys.transaction(async () => {
			await save([1, 13])
			staged()
			await failed
			expect(await lidOf(1)).toBe('13')
			throw new Error('stopped')
		}, 'app')

		await isStaged
		await save([1, 12])
		fail()
		await expect(outer).rejects.toThrow('stopped')
		expect(saved).toEqual({ '1': '12', '12_reverse': '1' })
		calls.length = 0
		expect(await lidOf(1)).toBe('12')
		expect(await pnOf(12)).toBe('1')
		expect(calls).toEqual([])
		expect(await pnOf(13)).toBeUndefined()
	})

	it('keeps a committed pair cached when the surrounding transaction succeeds', async () => {
		const { keys, save, calls, lidOf, pnOf } = make()
		await keys.transaction(() => save([1, 11]), 'app')
		calls.length = 0
		expect(await lidOf(1)).toBe('11')
		expect(await pnOf(11)).toBe('1')
		expect(calls).toEqual([])
	})

	it.each([
		['number', [1, 11], [1, 12], { '1': '12', '12_reverse': '1' }],
		['LID', [1, 11], [2, 11], { '2': '11', '11_reverse': '2' }]
	] as const)('keeps both directions the same when one %s is saved twice', async (_, first, second, expected) => {
		const { save, saved, lidOf, pnOf } = make()
		await Promise.all([save([...first]), save([...second])])
		expect(saved).toEqual(expected)
		expect(await lidOf(second[0])).toBe(String(second[1]))
		expect(await pnOf(second[1])).toBe(String(second[0]))
		if (first[0] !== second[0]) expect(await lidOf(first[0])).toBeUndefined()
		if (first[1] !== second[1]) expect(await pnOf(first[1])).toBeUndefined()
	})

	it('sees a save that was already running when it read', async () => {
		const { save, saved, wait } = make()
		const finish = holdNext(wait, 'set')
		const first = save([1, 11])
		await nextPass()
		await nextPass()
		const second = save([1, 12])
		await nextPass()
		await nextPass()
		finish()
		await Promise.all([first, second])
		expect(saved).toEqual({ '1': '12', '12_reverse': '1' })
	})

	it('sees new members that are saved in one step', async () => {
		const { mapping, save, saved, wait } = make()
		const finish = holdNext(wait, 'get')
		const single = save([1, 11])
		const members = Array.from({ length: 16 }, (_, i) => ({ pn: pn(i + 1), lid: lid(i + 101) }))
		await mapping.storeLIDPNMappings(members, { fresh: true })
		finish()
		await single
		expect(saved['1']).toBe('11')
		expect(saved['11_reverse']).toBe('1')
		expect(saved['101_reverse']).toBeUndefined()
	})

	it('sees new members that were still being saved when it read', async () => {
		const { mapping, save, saved, wait } = make()
		const finish = holdNext(wait, 'set')
		const members = Array.from({ length: 16 }, (_, i) => ({ pn: pn(i + 1), lid: lid(i + 101) }))
		const list = mapping.storeLIDPNMappings(members, { fresh: true })
		await nextPass()
		const single = save([1, 11])
		await nextPass()
		await nextPass()
		finish()
		await Promise.all([list, single])
		expect(saved['1']).toBe('11')
		expect(saved['11_reverse']).toBe('1')
		expect(saved['101_reverse']).toBeUndefined()
	})

	it('reads and saves once for each new contact, however many there are at once', async () => {
		const { save, calls, lidOf, mapping } = make()
		const members = Array.from({ length: 16 }, (_, i) => ({ pn: pn(i + 501), lid: lid(i + 601) }))
		await Promise.all([
			mapping.storeLIDPNMappings(members, { fresh: true }),
			...Array.from({ length: 20 }, (_, i) => save([i + 1, i + 101]))
		])
		expect(calls.filter(call => call.startsWith('get'))).toHaveLength(20)
		expect(calls.filter(call => call === 'set')).toHaveLength(20)
		calls.length = 0
		expect(await lidOf(1)).toBe('101')
		expect(await lidOf(501)).toBe('601')
		expect(calls).toEqual([])
	})

	it('remembers a pair after it had to read it again', async () => {
		const { save, calls, lidOf } = make()
		await Promise.all([save([1, 11]), save([1, 12])])
		calls.length = 0
		expect(await lidOf(1)).toBe('12')
		expect(calls).toEqual([])
	})

	it('does not wait for other saves when the pair is saved already', async () => {
		const { save, saved, wait } = make()
		Object.assign(saved, { '1': '11', '11_reverse': '1' })
		const finish = holdNext(wait, 'set')
		const other = save([2, 12])
		await nextPass()
		await nextPass()
		await save([1, 11])
		expect(saved['2']).toBeUndefined()
		finish()
		await other
	})

	it('saves a pair once when it comes twice at the same time', async () => {
		const { save, saved, calls } = make()
		await Promise.all([save([1, 11]), save([1, 11])])
		expect(calls.filter(call => call === 'set')).toHaveLength(1)
		expect(saved).toEqual({ '1': '11', '11_reverse': '1' })
	})

	it('reads no more than needed once the other saves are done', async () => {
		const { save, calls } = make()
		await Promise.all([save([1, 11]), save([1, 12])])
		calls.length = 0
		await save([1, 13])
		expect(calls).toEqual(['get 1,13_reverse', 'get 12_reverse', 'set'])
	})

	it('reads a list once when it cannot be saved in one step', async () => {
		const { mapping, saved, calls } = make()
		Object.assign(saved, { '1': '200', '200_reverse': '1' })
		const members = Array.from({ length: 16 }, (_, i) => ({ pn: pn(i + 1), lid: lid(i + 101) }))
		await mapping.storeLIDPNMappings(members, { fresh: true })
		const list = `get ${members.map((_, i) => `${i + 1},${i + 101}_reverse`).join()}`
		expect(calls).toEqual(['insert', list, 'get 200_reverse', 'set'])
	})

	it('reads the pair of a moved session once', async () => {
		const { mapping, save, saved, calls } = make()
		Object.assign(saved, { '1': '200', '200_reverse': '1' })
		const members = Array.from({ length: 16 }, (_, i) => ({ pn: pn(i + 1), lid: lid(i + 101) }))
		const moveSessions = async () => {
			await save([2, 102])
			return true
		}

		await mapping.storeLIDPNMappings(members, { fresh: true, moveSessions })
		expect(calls.filter(call => call === 'get 2,102_reverse')).toHaveLength(1)
		expect(saved['1']).toBe('101')
		expect(saved['200_reverse']).toBeUndefined()
	})

	it.each([
		['LID', [2, 11], { lidOf1: undefined, pnOf11: '2' }],
		['number', [1, 12], { lidOf1: '12', pnOf11: undefined }]
	] as const)('does not remember what a lookup read before its %s got another pair', async (_, change, answers) => {
		const { save, saved, wait, lidOf, pnOf } = make()
		Object.assign(saved, { '1': '11', '11_reverse': '1' })
		const finish = holdNext(wait, 'get')
		const looking = lidOf(1)
		const finishOther = holdNext(wait, 'get')
		const lookingBack = pnOf(11)
		await nextPass()
		await save([...change])
		finish()
		finishOther()
		// the new pair if it answers the question. What they read is no pair any more
		expect({ lidOf1: await looking, pnOf11: await lookingBack }).toEqual(answers)
		expect(await lidOf(1)).toBe(saved['1'])
		expect(await pnOf(11)).toBe(saved['11_reverse'])
		expect(await lidOf(change[0])).toBe(String(change[1]))
	})

	it('answers a lookup during a save without asking twice, and remembers the other contacts', async () => {
		const { save, saved, wait, calls, lidOf } = make()
		Object.assign(saved, { '1': '11', '11_reverse': '1', '3': '13', '13_reverse': '3' })
		const finish = holdNext(wait, 'set')
		const saving = save([2, 12])
		await nextPass()
		await nextPass()
		calls.length = 0
		expect(await lidOf(3)).toBe('13')
		expect(await lidOf(3)).toBe('13')
		expect(calls).toEqual(['get 3', 'get 13_reverse'])
		finish()
		await saving
	})

	// a small generator, so a failure can be repeated from its seed
	const makeRandom = (seed: number) => (max: number) => (seed = (seed * 48_271) % 2_147_483_647) % max

	it('agrees with itself and with the store after any order of saves and lookups', async () => {
		for (let seed = 1; seed <= 40; seed++) {
			const random = makeRandom(seed * 7_919)
			const { mapping, save, saved, wait, lidOf, pnOf } = make()
			const pause = async () => {
				for (let i = random(4); i > 0; i--) await (random(2) ? nextPass() : undefined)
			}

			wait.get = pause
			wait.set = pause
			const user = () => 1 + random(8)
			await Promise.all(
				Array.from({ length: 24 }, async (_, i) => {
					await pause()
					if (i % 8 === 0) {
						const members = Array.from({ length: 24 }, () => ({ pn: pn(1 + random(30)), lid: lid(101 + random(30)) }))
						await mapping.storeLIDPNMappings(members, { fresh: true })
					} else if (i % 3 === 0) await lidOf(user())
					else if (i % 3 === 1) await pnOf(100 + user())
					else await save([user(), 100 + user()])
				})
			)

			const wrong: unknown[] = []
			for (let i = 1; i <= 30; i++) {
				const [savedLid, savedPn] = [saved[String(i)], saved[`${100 + i}_reverse`]]
				const agrees =
					(!savedLid || saved[`${savedLid}_reverse`] === String(i)) && (!savedPn || saved[savedPn] === String(100 + i))
				const [lidNow, pnNow] = [await lidOf(i), await pnOf(100 + i)]
				if (!agrees || lidNow !== savedLid || pnNow !== savedPn) wrong.push({ i, savedLid, savedPn, lidNow, pnNow })
			}

			// nothing stays behind that later saves would have to check
			expect({ seed, wrong, left: mapping['reads'].size + mapping['saving'].size }).toEqual({
				seed,
				wrong: [],
				left: 0
			})
		}
	})
})
