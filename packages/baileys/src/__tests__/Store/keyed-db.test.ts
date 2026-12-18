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

	it('update restores a class instance when the callback throws', () => {
		class Ranked {
			meta = { rank: 1 }
			note?: string
			id: string
			rank: number

			constructor(id: string, rank: number) {
				this.id = id
				this.rank = rank
			}

			getId(): string {
				return this.id
			}
		}

		const db = new KeyedDB<Ranked>(
			{ key: item => String(item.rank).padStart(4, '0') + item.id, compare: (a, b) => a.localeCompare(b) },
			item => item.getId()
		)
		db.upsert(new Ranked('a', 1), new Ranked('b', 2))
		expect(() =>
			db.update('a', item => {
				item.id = 'z'
				item.rank = 99
				item.meta.rank = 99
				item.note = 'added'
				throw new Error('boom')
			})
		).toThrow('boom')
		const restored = db.get('a')!
		expect(restored).toBeInstanceOf(Ranked)
		expect(restored.getId()).toBe('a')
		expect(restored.rank).toBe(1)
		expect(restored.meta.rank).toBe(1)
		expect(restored.note).toBeUndefined()
		expect(db.all().map(item => item.id)).toEqual(['a', 'b'])
		expect(db.update('a', item => void (item.rank = 5))).toBe(2)
		expect(db.all().map(item => item.id)).toEqual(['b', 'a'])
	})

	it('update restores a shared nested object replaced via one reference and mutated via the other', () => {
		type Shared = { id: string; meta: { rank: number }; alias: { rank: number } }
		const db = new KeyedDB<Shared>(
			{ key: item => String(item.meta.rank).padStart(4, '0') + item.id, compare: (a, b) => a.localeCompare(b) },
			item => item.id
		)
		const shared = { rank: 1 }
		db.upsert({ id: 'a', meta: shared, alias: shared }, { id: 'b', meta: { rank: 2 }, alias: { rank: 2 } })
		expect(() =>
			db.update('a', item => {
				item.meta = { rank: 50 }
				item.alias.rank = 99
				throw new Error('boom')
			})
		).toThrow('boom')
		const restored = db.get('a')!
		expect(restored.meta).toBe(shared)
		expect(restored.alias).toBe(shared)
		expect(shared.rank).toBe(1)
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

	it('update restores a deleted non-writable configurable field from its descriptor', () => {
		const db = makeDb()
		const item: Item = { id: 'a', rank: 1 }
		Object.defineProperty(item, 'rank', { value: 1, writable: false, configurable: true, enumerable: true })
		db.upsert(item, { id: 'b', rank: 2 })
		expect(() =>
			db.update('a', current => {
				delete (current as Partial<Item>).rank
				throw new Error('boom')
			})
		).toThrow('boom')
		expect(db.get('a')!.rank).toBe(1)
		expect(Object.getOwnPropertyDescriptor(db.get('a')!, 'rank')).toMatchObject({
			value: 1,
			writable: false,
			configurable: true
		})
		expect(db.all().map(current => current.id)).toEqual(['a', 'b'])
	})

	it('update keeps the row indexed when compare rejects the new key', () => {
		const db = new KeyedDB<Item>(
			{
				key: item => String(item.rank).padStart(4, '0') + item.id,
				compare: (a, b) => {
					if (b.startsWith('0009')) throw new Error('bad key')
					return a.localeCompare(b)
				}
			},
			item => item.id
		)
		db.upsert({ id: 'a', rank: 1 }, { id: 'b', rank: 2 })
		expect(() => db.update('a', item => void (item.rank = 9))).toThrow('bad key')
		expect(db.get('a')).toEqual({ id: 'a', rank: 1 })
		expect(db.all().map(item => item.id)).toEqual(['a', 'b'])
	})

	it('upsert keeps the previous item when compare rejects the replacement key', () => {
		let armed = false
		const db = new KeyedDB<Item>(
			{
				key: item => String(item.rank).padStart(4, '0') + item.id,
				compare: (a, b) => {
					if (armed) throw new Error('bad key')
					return a.localeCompare(b)
				}
			},
			item => item.id
		)
		db.upsert({ id: 'a', rank: 1 }, { id: 'b', rank: 2 })
		armed = true
		expect(() => db.upsert({ id: 'a', rank: 9 })).toThrow('bad key')
		expect(db.get('a')).toEqual({ id: 'a', rank: 1 })
		expect(db.all().map(item => item.id)).toEqual(['a', 'b'])
		expect(db.size).toBe(2)
	})

	it('upsert replaces under the same sort key without consulting compare', () => {
		let armed = false
		const db = new KeyedDB<Item>(
			{
				key: item => String(item.rank).padStart(4, '0') + item.id,
				compare: (a, b) => {
					if (armed) throw new Error('bad key')
					return a.localeCompare(b)
				}
			},
			item => item.id
		)
		db.upsert({ id: 'a', rank: 1 }, { id: 'b', rank: 2 })
		const replacement = { id: 'a', rank: 1 }
		armed = true
		db.upsert(replacement)
		expect(db.get('a')).toBe(replacement)
		expect(db.all().map(item => item.id)).toEqual(['a', 'b'])
	})

	it('update rejects reentrant mutation from the callback and rolls back', () => {
		const db = makeDb()
		db.upsert({ id: 'a', rank: 1 }, { id: 'b', rank: 2 })
		expect(() =>
			db.update('a', item => {
				item.rank = 7
				db.deleteById('a')
			})
		).toThrow('reentrant mutation')
		expect(db.get('a')).toEqual({ id: 'a', rank: 1 })
		expect(db.all().map(item => item.id)).toEqual(['a', 'b'])
		expect(db.size).toBe(2)
	})

	it('update rejects reentrant mutation of other rows but proceeds when caught', () => {
		const db = makeDb()
		db.upsert({ id: 'a', rank: 1 }, { id: 'b', rank: 2 })
		const result = db.update('a', item => {
			expect(() => db.deleteById('b')).toThrow('reentrant mutation')
			expect(() => db.upsert({ id: 'c', rank: 3 })).toThrow('reentrant mutation')
			expect(() => db.update('b', other => void (other.rank = 9))).toThrow('reentrant mutation')
			expect(() => db.clear()).toThrow('reentrant mutation')
			item.rank = 7
		})
		expect(result).toBe(2)
		expect(db.all().map(item => item.id)).toEqual(['b', 'a'])
		expect(db.get('b')).toEqual({ id: 'b', rank: 2 })
	})

	it('update rejects reentrant mutation from compare and rolls back', () => {
		const holder: { db?: KeyedDB<Item> } = {}
		let armed = false
		const db = new KeyedDB<Item>(
			{
				key: item => String(item.rank).padStart(4, '0') + item.id,
				compare: (a, b) => {
					if (armed) holder.db!.deleteById('b')
					return a.localeCompare(b)
				}
			},
			item => item.id
		)
		holder.db = db
		db.upsert({ id: 'a', rank: 1 }, { id: 'b', rank: 2 })
		armed = true
		expect(() => db.update('a', item => void (item.rank = 9))).toThrow('reentrant mutation')
		expect(db.get('a')).toEqual({ id: 'a', rank: 1 })
		expect(db.all().map(item => item.id)).toEqual(['a', 'b'])
	})

	it('deleteById tolerates absence unless asserted', () => {
		const db = makeDb()
		db.upsert({ id: 'a', rank: 1 })
		expect(db.deleteById('missing')).toBe(false)
		expect(() => db.deleteById('missing', true)).toThrow('no item with id')
		expect(db.deleteById('a')).toBe(true)
		expect(db.size).toBe(0)
	})

	it('filter rejects running inside an update instead of indexing uncommitted values', () => {
		const db = makeDb()
		db.upsert({ id: 'a', rank: 1 }, { id: 'b', rank: 2 })
		const result = db.update('a', item => {
			item.rank = 7
			expect(() => db.filter(() => true)).toThrow('reentrant mutation')
		})
		expect(result).toBe(2)
		expect(db.all().map(item => item.id)).toEqual(['b', 'a'])
		// An uncaught filter aborts the update and rolls the row back.
		expect(() =>
			db.update('a', item => {
				item.rank = 0
				db.filter(() => true)
			})
		).toThrow('reentrant mutation')
		expect(db.get('a')).toEqual({ id: 'a', rank: 7 })
	})

	it('deleteById releases the sort key even when key derivation throws', () => {
		let armed = false
		const db = new KeyedDB<Item>(
			{
				key: item => {
					if (armed) throw new Error('bad key')
					return String(item.rank)
				},
				compare: (a, b) => a.localeCompare(b)
			},
			item => item.id
		)
		db.upsert({ id: 'a', rank: 1 })
		armed = true
		expect(db.deleteById('a')).toBe(true)
		armed = false
		// The key is free again, not reserved for the deleted id.
		db.upsert({ id: 'b', rank: 1 })
		expect(db.all().map(item => item.id)).toEqual(['b'])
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
