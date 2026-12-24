import { describe, expect, it } from '@jest/globals'
import { LiveList } from '../../Utils/live-list'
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
})

describe('LiveList', () => {
	it('keeps exactly what was added and not taken out', () => {
		const list = new LiveList<{ at?: number; id: number }>()
		const items = Array.from({ length: 5 }, (_, id) => ({ id }))
		for (const item of items) list.add(item)
		list.delete(items[1]!)
		list.delete(items[1]!)
		list.delete(items[4]!)
		list.delete({ id: 9 })
		const seen: number[] = []
		list.forEach(({ id }) => seen.push(id))
		expect(seen.sort()).toEqual([0, 2, 3])
		expect(list.size).toBe(3)

		list.add(items[1]!)
		expect(list.size).toBe(4)
	})

	it('visits everything once while the visited ones are taken out', () => {
		const list = new LiveList<{ at?: number; id: number }>()
		for (let id = 0; id < 20; id++) list.add({ id })
		const seen: number[] = []
		list.forEach(item => {
			seen.push(item.id)
			if (item.id % 3) list.delete(item)
		})
		expect(seen.sort((a, b) => a - b)).toEqual(Array.from({ length: 20 }, (_, id) => id))
		const left: number[] = []
		list.forEach(({ id }) => left.push(id))
		expect(left.sort((a, b) => a - b)).toEqual([0, 3, 6, 9, 12, 15, 18])
	})
})
