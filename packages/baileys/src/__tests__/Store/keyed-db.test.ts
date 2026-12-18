import { describe, expect, it } from '@jest/globals'
import { KeyedDB } from '../../Store/keyed-db'

type Item = { id: string; rank: number }

const makeDb = () =>
	new KeyedDB<Item>(
		{ key: item => String(item.rank).padStart(4, '0') + item.id, compare: (a, b) => a.localeCompare(b) },
		item => item.id
	)

describe('KeyedDB', () => {
	it('keeps items sorted by key and addressable by id', () => {
		const db = makeDb()
		db.upsert({ id: 'c', rank: 3 }, { id: 'a', rank: 1 }, { id: 'b', rank: 2 })
		expect(db.all().map(item => item.id)).toEqual(['a', 'b', 'c'])
		expect(db.get('b')).toEqual({ id: 'b', rank: 2 })
		expect(db.size).toBe(3)
	})

	it('insertIfAbsent skips existing ids and keys, returning what was inserted', () => {
		const db = makeDb()
		db.upsert({ id: 'a', rank: 1 })
		const inserted = db.insertIfAbsent({ id: 'a', rank: 9 }, { id: 'b', rank: 2 })
		expect(inserted.map(item => item.id)).toEqual(['b'])
		expect(db.get('a')!.rank).toBe(1)
	})

	it('upsert replaces by id and moves the item to its new position', () => {
		const db = makeDb()
		db.upsert({ id: 'a', rank: 1 }, { id: 'b', rank: 2 })
		db.upsert({ id: 'a', rank: 5 })
		expect(db.all().map(item => item.id)).toEqual(['b', 'a'])
		expect(db.size).toBe(2)
	})

	it('rejects a sort key that belongs to a different id', () => {
		const db = new KeyedDB<Item>(
			{ key: item => String(item.rank), compare: (a, b) => a.localeCompare(b) },
			item => item.id
		)
		db.upsert({ id: 'a', rank: 1 })
		expect(() => db.upsert({ id: 'b', rank: 1 })).toThrow('duplicate key')
		expect(db.all().map(item => item.id)).toEqual(['a'])
	})

	it('update reports absent, unmoved and moved', () => {
		const db = makeDb()
		db.upsert({ id: 'a', rank: 1 }, { id: 'b', rank: 2 })
		expect(db.update('missing', () => {})).toBe(0)
		expect(db.update('a', item => void (item.rank = 1))).toBe(1)
		expect(db.update('a', item => void (item.rank = 7))).toBe(2)
		expect(db.all().map(item => item.id)).toEqual(['b', 'a'])
	})

	it('update restores the item when the callback throws', () => {
		const db = makeDb()
		db.upsert({ id: 'a', rank: 1 }, { id: 'b', rank: 2 })
		expect(() =>
			db.update('a', item => {
				item.rank = 99
				throw new Error('boom')
			})
		).toThrow('boom')
		expect(db.get('a')).toEqual({ id: 'a', rank: 1 })
		expect(db.all().map(item => item.id)).toEqual(['a', 'b'])
	})

	it('update restores nested mutations when the callback throws', () => {
		type Nested = { id: string; meta: { rank: number; tags: string[] } }
		const db = new KeyedDB<Nested>(
			{ key: item => String(item.meta.rank).padStart(4, '0') + item.id, compare: (a, b) => a.localeCompare(b) },
			item => item.id
		)
		db.upsert({ id: 'a', meta: { rank: 1, tags: ['x'] } }, { id: 'b', meta: { rank: 2, tags: [] } })
		expect(() =>
			db.update('a', item => {
				item.meta.rank = 99
				item.meta.tags.push('y')
				throw new Error('boom')
			})
		).toThrow('boom')
		expect(db.get('a')).toEqual({ id: 'a', meta: { rank: 1, tags: ['x'] } })
		expect(db.all().map(item => item.id)).toEqual(['a', 'b'])
	})

	it('update releases the previous sort key for a later insert', () => {
		const db = new KeyedDB<Item>(
			{ key: item => String(item.rank), compare: (a, b) => a.localeCompare(b) },
			item => item.id
		)
		db.upsert({ id: 'a', rank: 1 })
		expect(db.update('a', item => void (item.rank = 2))).toBe(2)
		db.upsert({ id: 'b', rank: 1 })
		expect(db.insertIfAbsent({ id: 'c', rank: 3 }).map(item => item.id)).toEqual(['c'])
		expect(db.all().map(item => item.id)).toEqual(['b', 'a', 'c'])
	})

	it('update refuses to change the id and restores the item', () => {
		const db = makeDb()
		db.upsert({ id: 'a', rank: 1 })
		expect(() => db.update('a', item => void (item.id = 'z'))).toThrow('must not change the id')
		expect(db.get('a')).toEqual({ id: 'a', rank: 1 })
	})

	it('deleteById tolerates absence unless asserted', () => {
		const db = makeDb()
		db.upsert({ id: 'a', rank: 1 })
		expect(db.deleteById('missing')).toBe(false)
		expect(() => db.deleteById('missing', true)).toThrow('no item with id')
		expect(db.deleteById('a')).toBe(true)
		expect(db.size).toBe(0)
	})

	it('filter returns an ordered subset and clear empties the collection', () => {
		const db = makeDb()
		db.upsert({ id: 'a', rank: 1 }, { id: 'b', rank: 2 }, { id: 'c', rank: 3 })
		expect(
			db
				.filter(item => item.rank % 2 === 1)
				.all()
				.map(item => item.id)
		).toEqual(['a', 'c'])
		expect(db.toJSON().map(item => item.id)).toEqual(['a', 'b', 'c'])
		db.clear()
		expect(db.all()).toEqual([])
	})
})
