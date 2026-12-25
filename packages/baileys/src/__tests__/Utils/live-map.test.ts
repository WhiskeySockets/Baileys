import { describe, expect, it } from '@jest/globals'
import v8 from 'v8'
import vm from 'vm'
import { LiveMap } from '../../Utils/live-map'

describe('LiveMap', () => {
	it('acts like a Map', () => {
		const live = new LiveMap<string, number>()
		const map = new Map<string, number>()
		let seed = 7
		for (let i = 0; i < 5_000; i++) {
			seed = (seed * 48_271) % 2_147_483_647
			const key = `k${seed % 6}`
			if (seed % 3) {
				live.set(key, i)
				map.set(key, i)
			} else if (seed % 97 === 0) {
				live.clear()
				map.clear()
			} else {
				expect(live.delete(key)).toBe(map.delete(key))
			}

			expect(live.size).toBe(map.size)
			expect(live.get(key)).toBe(map.get(key))
			expect(live.has(key)).toBe(map.has(key))
			expect([...live]).toEqual([...map])
			expect([...live.keys()]).toEqual([...map.keys()])
			expect([...live.values()]).toEqual([...map.values()])
		}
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

		/** heap that is left after 40 MB went through the map and only minor collections ran */
		const leftBy = (map: { set(key: number, value: number[]): unknown; delete(key: number): unknown }) => {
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

		expect(leftBy(new Map())).toBeGreaterThan(10)
		expect(leftBy(new LiveMap())).toBeLessThan(5)
	})
})
