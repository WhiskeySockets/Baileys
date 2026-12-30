import { describe, expect, it } from '@jest/globals'
import v8 from 'v8'
import vm from 'vm'
import { LiveMap } from '../../Utils/live-map'

describe('LiveMap', () => {
	it('acts like a Map', () => {
		const live = new LiveMap<string, number>()
		const map = new Map<string, number>()
		let seed = 7
		// each choice needs a draw of its own, or an action would only ever meet some of the keys
		const random = (below: number) => {
			seed = (seed * 48_271) % 2_147_483_647
			return seed % below
		}

		const done = { deleted: 0, missed: 0, emptied: 0, cleared: 0 }
		for (let i = 0; i < 5_000; i++) {
			const key = `k${random(6)}`
			const action = random(100)
			if (action < 45) {
				live.set(key, i)
				map.set(key, i)
			} else if (action < 47) {
				if (map.size) done.cleared++
				live.clear()
				map.clear()
			} else {
				const was = map.delete(key)
				if (live.delete(key) !== was) throw new Error(`step ${i}: wrong answer from delete`)
				done[was ? 'deleted' : 'missed']++
				if (was && !map.size) done.emptied++
			}

			const state = (m: typeof live | typeof map) =>
				JSON.stringify([m.size, m.get(key), m.has(key), [...m], [...m.keys()], [...m.values()]])
			if (state(live) !== state(map)) throw new Error(`step ${i}: ${state(live)} instead of ${state(map)}`)
		}

		for (const times of Object.values(done)) expect(times).toBeGreaterThan(50)
	})

	it('lets go of its table when the last entry leaves', () => {
		const live = new LiveMap<string, number>()
		live.set('a', 1)
		const table = live['map']
		live.set('b', 2)
		expect(live.delete('a')).toBe(true)
		expect(live['map']).toBe(table)
		expect(live.delete('missing')).toBe(false)
		expect(live.delete('b')).toBe(true)
		expect(live['map']).toBeUndefined()
	})

	it('keeps an entry that comes back in the moment the last one leaves', () => {
		const live = new LiveMap<string, number>()
		for (let i = 0; i < 1_000; i++) {
			live.set('a', i)
			expect(live.delete('a')).toBe(true)
			live.set('a', i + 1)
			live.set('b', i)
			expect([...live]).toEqual([
				['a', i + 1],
				['b', i]
			])
			live.delete('b')
			live.delete('a')
			expect(live.size).toBe(0)
			expect([...live]).toEqual([])
		}
	})

	// Bun has no minor collection to ask for
	const itOnNode = process.versions.bun ? it.skip : it
	itOnNode('does not hold on to what passed through until the next major collection', () => {
		v8.setFlagsFromString('--expose-gc')
		const gc = vm.runInNewContext('gc') as (options?: { type: 'minor' }) => void
		const MB = 1024 * 1024

		/** heap that is left after 40 MB went through the map, with only minor collections asked for */
		const leftBy = (map: LiveMap<number, number[]>) => {
			// the map and its table are old, as in a process that has run for a while
			map.set(-1, [])
			map.delete(-1)
			gc()
			gc()
			const before = process.memoryUsage().heapUsed
			for (let i = 0; i < 4_000; i += 8) {
				// several at once, then none, like locks
				for (let j = i; j < i + 8; j++) map.set(j, new Array<number>(1_250).fill(j + 0.5))
				for (let j = i; j < i + 8; j++) map.delete(j)
				if (i % 80 === 0) gc({ type: 'minor' })
			}

			gc({ type: 'minor' })
			gc({ type: 'minor' })
			return (process.memoryUsage().heapUsed - before) / MB
		}

		// A plain Map can keep more than half of it, but a major collection may come at any time and take that away, so
		// there is nothing to compare with here.
		expect(leftBy(new LiveMap())).toBeLessThan(5)
	})
})
