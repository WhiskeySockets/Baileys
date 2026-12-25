import { describe, expect, it } from '@jest/globals'
import { LiveList } from '../../Utils/live-list'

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
