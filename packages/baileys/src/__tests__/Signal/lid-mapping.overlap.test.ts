import { AsyncLocalStorage } from 'async_hooks'
import P from 'pino'
import { LIDMappingStore } from '../../Signal/lid-mapping'
import type { SignalDataSet } from '../../Types'
import { addTransactionCapability } from '../../Utils/auth-utils'

const logger = P({ level: 'silent' })
const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
const outside = AsyncLocalStorage.snapshot()
const runOutside = <T>(work: () => T): T => outside(work) as T
const gate = () => {
	let open!: () => void
	const opened = new Promise<void>(r => (open = r))
	return { open, opened }
}

/** `rows`: only so many are saved, `hold`: wait for it before saving */
type Step = { hold?: Promise<void>; before?: number; after?: number; fail?: 'before' | 'after'; rows?: number }
const setup = () => {
	const rows = new Map<string, string>()
	const plan: Step[] = []
	const slowReads: number[] = []
	const control = { reads: 0 }
	const keys = addTransactionCapability(
		{
			get: async (_: string, ids: string[]) => {
				const found = ids.filter(id => rows.has(id)).map(id => [id, rows.get(id)])
				control.reads++
				const ms = slowReads.shift()
				if (ms) await pause(ms)
				return Object.fromEntries(found) as never
			},
			set: async (data: SignalDataSet) => {
				const step = plan.shift() ?? {}
				await step.hold
				if (step.before) await pause(step.before)
				if (step.fail === 'before') throw new Error('disk full')
				for (const [id, v] of Object.entries(data['lid-mapping'] ?? {}).slice(0, step.rows)) {
					if (v === null) rows.delete(id)
					else rows.set(id, v)
				}

				if (step.after) await pause(step.after)
				if (step.fail === 'after') throw new Error('disk full')
			}
		} as never,
		logger,
		{ maxCommitRetries: 1, delayBetweenTriesMs: 1 }
	)
	const events: string[] = []
	const lids = new LIDMappingStore(
		keys,
		logger,
		async () => [],
		({ pn, lid }) => events.push(`${pn.split('@')[0]}>${lid.split('@')[0]}`)
	)
	const save = (pn: number, lid: number, o?: object) =>
		lids.storeLIDPNMappings([{ pn: `${pn}@s.whatsapp.net`, lid: `${lid}@lid` }], o)
	const saveAll = (pairs: [pn: number, lid: number][]) =>
		lids.storeLIDPNMappings(pairs.map(([pn, lid]) => ({ pn: `${pn}@s.whatsapp.net`, lid: `${lid}@lid` })))
	const lid = async (pn: number) => (await lids.getLIDForPN(`${pn}@s.whatsapp.net`, { useUSync: false }))?.split('@')[0]
	const pn = async (l: number) => (await lids.getPNForLID(`${l}@lid`))?.split(':')[0]
	const tx = (id: string, work: () => Promise<unknown>) =>
		keys.transactWith({ records: [{ type: 'session', id }] }, work)
	/** cached directions without the other one */
	const halfPairs = () => {
		const { byPn, byLid } = (
			lids as unknown as {
				mappingCache: {
					byPn?: Map<string, { pn: string; lid: string; pnExp: number; lidExp: number }>
					byLid?: Map<string, { pn: string; lid: string; pnExp: number; lidExp: number }>
				}
			}
		).mappingCache
		const halves: string[] = []
		for (const [pnUser, node] of byPn ?? []) {
			if (!node.lidExp || byLid?.get(node.lid)?.pn !== pnUser) halves.push(`pn:${pnUser}=${node.lid}`)
		}

		for (const [lidUser, node] of byLid ?? []) {
			if (!node.pnExp || byPn?.get(node.pn)?.lid !== lidUser) halves.push(`lid:${lidUser}=${node.pn}`)
		}

		return halves
	}

	const clearCache = () => (lids as unknown as { mappingCache: { flushAll(): void } }).mappingCache.flushAll()

	return { rows, plan, slowReads, control, events, save, saveAll, lid, pn, tx, halfPairs, clearCache }
}

describe('saves of one contact that overlap', () => {
	it('reports the newer pair of two transactions', async () => {
		const k = setup()
		k.plan.push({ before: 5, after: 10 }, { before: 5, after: 10 })
		const a = k.tx('a', () => k.save(1, 11))
		await pause(3)
		const b = k.tx('b', () => k.save(1, 12))
		await Promise.all([a, b])
		expect(k.rows.get('1')).toBe('12')
		expect(await k.lid(1)).toBe('12')
		await pause(5)
		expect(k.events.at(-1)).toBe('1>12')
	})

	it('reports the number that took over a LID', async () => {
		const k = setup()
		k.plan.push({ before: 5, after: 10 }, { before: 5, after: 10 })
		const a = k.tx('a', () => k.save(1, 11))
		await pause(3)
		await Promise.all([a, k.tx('b', () => k.save(2, 11))])
		expect(k.rows.get('11_reverse')).toBe('2')
		await pause(5)
		expect(k.events.at(-1)).toBe('2>11')
	})

	it('reports a pair although a silent save of it answered first', async () => {
		const k = setup()
		k.plan.push({ before: 20 })
		const a = k.tx('a', () => k.save(1, 11))
		await pause(3)
		await k.save(1, 11, { emit: false })
		await a
		await pause(5)
		expect(k.events).toEqual(['1>11'])
	})

	it('does not cache an older pair whose save answered last', async () => {
		const k = setup()
		const staged = gate(),
			go = gate()
		const a = k.tx('a', async () => {
			await k.save(1, 11)
			staged.open()
			await go.opened
		})
		await staged.opened
		k.plan.push({ after: 25 }, {})
		const b = k.save(1, 12)
		await pause(5)
		go.open()
		await Promise.all([a, b])
		expect(k.rows.get('1')).toBe('11')
		expect(await k.lid(1)).toBe('11')
	})

	it('saves a pair again that somebody else saved during the transaction', async () => {
		const k = setup()
		await k.save(1, 10)
		await k.tx('a', async () => {
			await k.save(1, 12)
			await runOutside(() => k.save(1, 11))
			await k.save(1, 11)
			expect(await k.lid(1)).toBe('11')
		})
		expect(k.rows.get('1')).toBe('11')
	})

	it('does not cache a pair whose row the commit removed', async () => {
		const k = setup()
		await k.save(1, 12)
		await k.tx('a', async () => {
			await k.save(1, 11)
			await runOutside(() => k.save(2, 12))
		})
		expect(k.rows.get('2')).toBe('12')
		expect(await k.pn(12)).toBe(k.rows.get('12_reverse'))
	})

	it('repairs that pair with the next save', async () => {
		const k = setup()
		await k.save(1, 12)
		await k.tx('a', async () => {
			await k.save(1, 11)
			await runOutside(() => k.save(2, 12))
		})
		await k.save(2, 12)
		expect(k.rows.get('12_reverse')).toBe('2')
	})

	it('asks the store after a commit that failed but was saved', async () => {
		const k = setup()
		await k
			.tx('a', async () => {
				await k.save(1, 11)
				await runOutside(() => k.save(1, 12))
				k.plan.push({ fail: 'after' })
			})
			.catch(() => {})
		expect(k.rows.get('1')).toBe('11')
		expect(await k.lid(1)).toBe('11')
	})

	it('reports the newest pair last when a save ends while the store is asked', async () => {
		const k = setup()
		k.plan.push({ before: 10 }, {})
		const a = k.tx('a', () => k.save(1, 11))
		await pause(3)
		await k.save(1, 12)
		k.slowReads.push(20)
		await a
		await k.save(1, 13)
		await pause(40)
		expect(k.rows.get('1')).toBe('13')
		expect(k.events.at(-1)).toBe('1>13')
	})

	it('reports a pair at once when only a LID it no longer has was saved elsewhere', async () => {
		const k = setup()
		k.plan.push({ before: 15 }, {})
		const a = k.tx('a', async () => {
			await k.save(1, 11)
			await k.save(1, 12)
		})
		await pause(5)
		await k.save(2, 11)
		k.control.reads = 0
		await a
		expect(k.events).toEqual(['2>11', '1>12'])
		expect(k.control.reads).toBe(0)
	})
})

describe('half pairs in the cache', () => {
	it('leaves none when a contact moves away from a LID that another one takes', async () => {
		const k = setup()
		k.rows.set('2', '11').set('11_reverse', '2')
		// both have read before either one writes
		await Promise.all([k.save(1, 11), k.save(2, 13)])
		expect([...k.rows].sort()).toEqual([
			['1', '11'],
			['11_reverse', '1'],
			['13_reverse', '2'],
			['2', '13']
		])
		expect(k.halfPairs()).toEqual([])
	})

	it('leaves none when a lookup finds a row that the other direction contradicts', async () => {
		const k = setup()
		k.rows.set('1', '11').set('11_reverse', '1').set('2', '11')
		expect(await k.lid(1)).toBe('11')
		expect(await k.lid(2)).toBeUndefined()
		expect(await k.lid(1)).toBe('11')
		expect(k.halfPairs()).toEqual([])
	})

	it('leaves none when such a lookup ends while a save waits for the lock', async () => {
		const k = setup()
		k.rows.set('2', '11')
		const { open, opened } = gate()
		k.plan.push({ hold: opened })
		const first = k.save(5, 15)
		await pause(5)
		const second = k.save(1, 11)
		await pause(5)
		expect(await k.lid(2)).toBeUndefined()
		open()
		await Promise.all([first, second])
		expect(await k.pn(11)).toBe('1')
		expect(k.halfPairs()).toEqual([])
	})
})

describe('a save that fails after some of its rows were stored', () => {
	it.each([1, 2, 3])('is completed by the next save when %i rows were stored', async rows => {
		const k = setup()
		await k.save(1, 11)
		await k.save(2, 12)
		k.plan.push({ fail: 'after', rows })
		await expect(k.save(1, 12)).rejects.toThrow('disk full')
		await k.lid(1)
		await k.pn(12)
		await k.save(1, 12)
		expect([...k.rows].sort()).toEqual([
			['1', '12'],
			['12_reverse', '1']
		])
		expect(k.halfPairs()).toEqual([])
	})

	it.each<[string, (k: ReturnType<typeof setup>) => Promise<unknown> | undefined]>([
		['nothing', () => undefined],
		['a lookup of the other contact', k => k.lid(1)],
		['a successful repetition', k => k.save(1, 11)]
	])('lets a contact that lost its LID in it take another one after %s', async (what, between) => {
		const k = setup()
		await k.save(2, 11)
		k.plan.push({ fail: 'after', rows: 2 })
		await expect(k.save(1, 11)).rejects.toThrow('disk full')
		expect(k.rows.has('2')).toBe(false)
		expect(k.rows.get('11_reverse')).toBe('2')
		await between(k)
		await k.save(2, 12)
		expect([...k.rows].filter(([, user]) => user === '2')).toEqual([['12_reverse', '2']])
		expect(k.rows.get('1')).toBe('11')
		expect(k.rows.get('2')).toBe('12')
		k.clearCache()
		// without the repetition, only one row of this pair was saved
		const isComplete = k.rows.get('11_reverse') === '1'
		expect(isComplete).toBe(what === 'a successful repetition')
		expect(await k.lid(1)).toBe(isComplete ? '11' : undefined)
		expect(await k.pn(11)).toBe(isComplete ? '1' : undefined)
		expect(await k.lid(2)).toBe('12')
		expect(await k.pn(12)).toBe('2')
	})

	it.each([
		['the number', '1', '12'],
		['the LID', '12_reverse', '1']
	])('does not take the old pair for saved when %s was stored', async (_, id, value) => {
		const k = setup()
		await k.save(1, 11)
		k.plan.push({ fail: 'before' })
		await expect(k.save(1, 12)).rejects.toThrow('disk full')
		k.rows.set(id, value)
		await k.save(1, 11)
		expect([...k.rows].sort()).toEqual([
			['1', '11'],
			['11_reverse', '1']
		])
	})

	it('keeps the row of the contact that has the LID in the end', async () => {
		const k = setup()
		await k.save(2, 11)
		k.plan.push({ fail: 'after', rows: 2 })
		await expect(k.save(1, 11)).rejects.toThrow('disk full')
		await k.save(1, 11)
		await k.save(2, 12)
		expect(k.rows.get('11_reverse')).toBe('1')
		k.clearCache()
		await k.save(2, 11)
		expect([...k.rows].sort()).toEqual([
			['11_reverse', '2'],
			['2', '11']
		])
	})

	it('can be repeated when it was the commit of a transaction', async () => {
		const k = setup()
		await k.save(1, 11)
		await k.save(2, 12)
		k.plan.push({ fail: 'before' })
		await expect(k.tx('a', () => k.save(1, 12))).rejects.toThrow('disk full')
		k.rows.set('1', '12').set('12_reverse', '1')
		await k.save(1, 12)
		expect(k.rows.get('1')).toBe('12')
		expect(k.rows.get('12_reverse')).toBe('1')
		expect(await k.lid(1)).toBe('12')
		expect(await k.pn(12)).toBe('1')
	})

	it('can be repeated for many contacts at once', async () => {
		const k = setup()
		const users = Array.from({ length: 4000 }, (_, i) => 10_000 + i)
		await k.saveAll(users.map(user => [user, user + 10_000]))
		const moved = users.map((user): [number, number] => [user, user + 20_000])
		k.plan.push({ fail: 'after', rows: 5000 })
		await expect(k.saveAll(moved)).rejects.toThrow('disk full')
		await k.saveAll(moved)
		expect(k.rows.size).toBe(8000)
		for (const [pn, lid] of moved) {
			expect(k.rows.get(`${pn}`)).toBe(`${lid}`)
			expect(k.rows.get(`${lid}_reverse`)).toBe(`${pn}`)
		}
	})
})

describe('a read that began before a transaction which gives a contact two LIDs', () => {
	const change = (k: ReturnType<typeof setup>) =>
		k.tx('a', async () => {
			await k.save(1, 11)
			await k.save(1, 12)
		})

	it('does not cache the pair that the transaction removed', async () => {
		const k = setup()
		k.rows.set('2', '11').set('11_reverse', '2')
		k.slowReads.push(20, 0)
		const reads = [k.lid(2), k.pn(11)]
		await change(k)
		expect([...k.rows].sort()).toEqual([
			['1', '12'],
			['12_reverse', '1']
		])
		await Promise.all(reads)
		expect(await k.lid(2)).toBeUndefined()
		expect(await k.pn(11)).toBeUndefined()
	})

	it('does not take that pair for saved', async () => {
		const k = setup()
		k.rows.set('2', '11').set('11_reverse', '2')
		k.slowReads.push(20)
		const saving = k.save(2, 11)
		await change(k)
		await saving
		expect(k.rows.get('2')).toBe('11')
		expect(k.rows.get('11_reverse')).toBe('2')
	})

	it('does not cache the pair of a number that lost its row', async () => {
		const k = setup()
		k.rows.set('1', '10').set('10_reverse', '1')
		k.slowReads.push(20)
		const read = k.lid(1)
		await k.tx('a', async () => {
			await k.save(1, 11)
			await k.save(2, 11)
		})
		expect(k.rows.has('1')).toBe(false)
		await read
		expect(await k.lid(1)).toBeUndefined()
	})

	// the transaction removes the old row of its contact, which another contact has taken over by then
	type Numbers = [pn: number, lid: number]
	it.each<[string, Numbers, Numbers, Numbers]>([
		['LID', [1, 10], [1, 11], [2, 10]],
		['number', [2, 11], [1, 11], [2, 13]]
	])('does not cache a pair whose %s lost its row', async (_, stored, own, other) => {
		const k = setup()
		k.rows.set(`${stored[0]}`, `${stored[1]}`).set(`${stored[1]}_reverse`, `${stored[0]}`)
		let reads: Promise<unknown>[] = []
		await k.tx('a', async () => {
			await k.save(...own)
			await runOutside(() => k.save(...other))
			k.clearCache()
			k.slowReads.push(30, 30)
			reads = runOutside(() => [k.lid(other[0]), k.pn(other[1])])
		})
		await Promise.all(reads)
		await k.save(...other)
		expect(k.rows.get(`${other[0]}`)).toBe(`${other[1]}`)
		expect(k.rows.get(`${other[1]}_reverse`)).toBe(`${other[0]}`)
	})
})
