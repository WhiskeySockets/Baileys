import { describe, expect, it } from '@jest/globals'
import { makeOrderedDictionary } from '../../Store/make-ordered-dictionary'

type Item = { id: string; value: number }

const makeDict = () => makeOrderedDictionary<Item>(item => item.id)

describe('makeOrderedDictionary', () => {
	it('appends, prepends and looks up by id', () => {
		const dict = makeDict()
		dict.upsert({ id: 'b', value: 2 }, 'append')
		dict.upsert({ id: 'a', value: 1 }, 'prepend')
		dict.upsert({ id: 'c', value: 3 }, 'append')
		expect(dict.array.map(item => item.id)).toEqual(['a', 'b', 'c'])
		expect(dict.get('b')).toEqual({ id: 'b', value: 2 })
	})

	it('upsert replaces an existing id in place', () => {
		const dict = makeDict()
		dict.upsert({ id: 'a', value: 1 }, 'append')
		dict.upsert({ id: 'b', value: 2 }, 'append')
		dict.upsert({ id: 'a', value: 10 }, 'append')
		expect(dict.array).toEqual([
			{ id: 'a', value: 10 },
			{ id: 'b', value: 2 }
		])
	})

	it('update reports whether the item was present', () => {
		const dict = makeDict()
		expect(dict.update({ id: 'a', value: 1 })).toBe(false)
		dict.upsert({ id: 'a', value: 1 }, 'append')
		expect(dict.update({ id: 'a', value: 2 })).toBe(true)
		expect(dict.get('a')!.value).toBe(2)
	})

	it('updateAssign merges fields and re-keys when the id changes', () => {
		const dict = makeDict()
		dict.upsert({ id: 'a', value: 1 }, 'append')
		expect(dict.updateAssign('missing', { value: 9 })).toBe(false)
		expect(dict.updateAssign('a', { value: 5 })).toBe(true)
		expect(dict.get('a')!.value).toBe(5)
		expect(dict.updateAssign('a', { id: 'z' })).toBe(true)
		expect(dict.get('a')).toBeUndefined()
		expect(dict.get('z')!.value).toBe(5)
	})

	it('updateAssign rejects a rename onto an occupied id', () => {
		const dict = makeDict()
		dict.upsert({ id: 'a', value: 1 }, 'append')
		dict.upsert({ id: 'b', value: 2 }, 'append')
		expect(dict.updateAssign('a', { id: 'b', value: 99 })).toBe(false)
		expect(dict.array).toEqual([
			{ id: 'a', value: 1 },
			{ id: 'b', value: 2 }
		])
		expect(dict.get('a')!.value).toBe(1)
		expect(dict.get('b')!.value).toBe(2)
	})

	it('updateAssign keeps the prototype for a class idGetter and still rejects occupied ids', () => {
		class ClassItem {
			id: string
			value: number

			constructor(id: string, value: number) {
				this.id = id
				this.value = value
			}

			getId(): string {
				return this.id
			}
		}

		const dict = makeOrderedDictionary<ClassItem>(item => item.getId())
		dict.upsert(new ClassItem('a', 1), 'append')
		dict.upsert(new ClassItem('b', 2), 'append')
		expect(dict.updateAssign('a', { value: 5 })).toBe(true)
		expect(dict.get('a')).toBeInstanceOf(ClassItem)
		expect(dict.get('a')!.value).toBe(5)
		expect(dict.updateAssign('a', { id: 'b', value: 99 })).toBe(false)
		expect(dict.get('a')!.value).toBe(5)
		expect(dict.get('b')!.value).toBe(2)
		expect(dict.updateAssign('a', { id: 'z' })).toBe(true)
		expect(dict.get('z')!.getId()).toBe('z')
	})

	it('updateAssign checks the destination with non-enumerable id fields', () => {
		type Prefixed = { id: string; value: number; prefix: string }
		const dict = makeOrderedDictionary<Prefixed>(item => item.prefix + item.id)
		const make = (id: string, value: number): Prefixed => {
			const item = { id, value } as Prefixed
			Object.defineProperty(item, 'prefix', { value: 'p:', enumerable: false })
			return item
		}

		dict.upsert(make('a', 1), 'append')
		dict.upsert(make('b', 2), 'append')
		expect(dict.updateAssign('p:a', { id: 'b', value: 99 })).toBe(false)
		expect(dict.get('p:a')!.value).toBe(1)
		expect(dict.get('p:b')!.value).toBe(2)
		expect(dict.updateAssign('p:a', { id: 'z' })).toBe(true)
		expect(dict.get('p:z')!.value).toBe(1)
	})

	it('updateAssign validates a private-field idGetter on the real instance', () => {
		class PrivateItem {
			#id: string
			value: number

			constructor(id: string, value: number) {
				this.#id = id
				this.value = value
			}

			getId(): string {
				return this.#id
			}

			set id(next: string) {
				this.#id = next
			}
		}

		const dict = makeOrderedDictionary<PrivateItem>(item => item.getId())
		dict.upsert(new PrivateItem('a', 1), 'append')
		dict.upsert(new PrivateItem('b', 2), 'append')
		expect(dict.updateAssign('a', { value: 5 })).toBe(true)
		expect(dict.get('a')!.value).toBe(5)
		expect(dict.updateAssign('a', { id: 'b', value: 99 })).toBe(false)
		expect(dict.get('a')!.getId()).toBe('a')
		expect(dict.get('a')!.value).toBe(5)
		expect(dict.get('b')!.value).toBe(2)
		expect(dict.updateAssign('a', { id: 'z' })).toBe(true)
		expect(dict.get('z')!.getId()).toBe('z')
	})

	it('remove, filter and clear keep the index in step', () => {
		const dict = makeDict()
		dict.upsert({ id: 'a', value: 1 }, 'append')
		dict.upsert({ id: 'b', value: 2 }, 'append')
		dict.upsert({ id: 'c', value: 3 }, 'append')
		expect(dict.remove({ id: 'b', value: 0 })).toBe(true)
		expect(dict.remove({ id: 'b', value: 0 })).toBe(false)
		dict.filter(item => item.value > 1)
		expect(dict.array.map(item => item.id)).toEqual(['c'])
		expect(dict.get('a')).toBeUndefined()
		dict.clear()
		expect(dict.array).toEqual([])
		expect(dict.get('c')).toBeUndefined()
	})

	it('fromJSON replaces the contents and rebuilds the index', () => {
		const dict = makeDict()
		dict.upsert({ id: 'old', value: 0 }, 'append')
		dict.fromJSON([
			{ id: 'a', value: 1 },
			{ id: 'b', value: 2 }
		])
		expect(dict.get('old')).toBeUndefined()
		expect(dict.get('b')).toEqual({ id: 'b', value: 2 })
		expect(dict.toJSON().map(item => item.id)).toEqual(['a', 'b'])
	})
	it('fromJSON rebuilds a large list without spreading it into a call', () => {
		const dict = makeDict()
		const array = dict.array
		const items = Array.from({ length: 150_000 }, (_, index) => ({ id: `m${index}`, value: index }))
		dict.fromJSON(items)
		expect(dict.array).toBe(array)
		expect(dict.array).toHaveLength(150_000)
		expect(dict.get('m149999')!.value).toBe(149_999)
	})
})
