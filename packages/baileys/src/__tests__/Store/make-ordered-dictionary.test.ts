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

	it('updateAssign rejects a write-only setter merge while a collision is possible', () => {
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
		// Even a free destination is rejected whole while 'b' exists: the
		// write-only setter's previous state cannot be read back, so the
		// destination cannot be checked without mutating private state.
		expect(dict.updateAssign('a', { id: 'z' })).toBe(false)
		expect(dict.get('z')).toBeUndefined()
		expect(dict.get('a')!.getId()).toBe('a')
		expect(dict.get('a')!.value).toBe(5)
		// With no other item to collide with, the merge applies once.
		expect(dict.remove(new PrivateItem('b', 2))).toBe(true)
		expect(dict.updateAssign('a', { id: 'z' })).toBe(true)
		expect(dict.get('z')!.getId()).toBe('z')
	})

	it('updateAssign leaves a prefixed private id untouched on a rejected rename', () => {
		class PrefixedItem {
			#raw: string
			value: number

			constructor(raw: string, value: number) {
				this.#raw = raw
				this.value = value
			}

			getId(): string {
				return 'p:' + this.#raw
			}

			set id(next: string) {
				this.#raw = next
			}
		}

		const dict = makeOrderedDictionary<PrefixedItem>(item => item.getId())
		dict.upsert(new PrefixedItem('a', 1), 'append')
		dict.upsert(new PrefixedItem('b', 2), 'append')
		expect(dict.updateAssign('p:a', { id: 'b', value: 99 })).toBe(false)
		expect(dict.get('p:a')!.getId()).toBe('p:a')
		expect(dict.get('p:a')!.value).toBe(1)
		expect(dict.get('p:b')!.value).toBe(2)
		expect(dict.array.map(item => item.getId())).toEqual(['p:a', 'p:b'])
	})

	it('updateAssign leaves a differently named write-only setter untouched on a rejected rename', () => {
		class KeyItem {
			#id: string
			value: number

			constructor(id: string, value: number) {
				this.#id = id
				this.value = value
			}

			getId(): string {
				return this.#id
			}

			set key(next: string) {
				this.#id = next
			}
		}

		const dict = makeOrderedDictionary<KeyItem>(item => item.getId())
		dict.upsert(new KeyItem('a', 1), 'append')
		dict.upsert(new KeyItem('b', 2), 'append')
		expect(dict.updateAssign('a', { key: 'b', value: 99 })).toBe(false)
		expect(dict.get('a')!.getId()).toBe('a')
		expect(dict.get('a')!.value).toBe(1)
		expect(dict.get('b')!.value).toBe(2)
	})

	it('updateAssign applies a private increment setter exactly once', () => {
		class CounterItem {
			#count = 0
			id: string
			value: number

			constructor(id: string, value: number) {
				this.id = id
				this.value = value
			}

			get count(): number {
				return this.#count
			}

			set increment(by: number) {
				this.#count += by
			}
		}

		const dict = makeOrderedDictionary<CounterItem>(item => item.id)
		dict.upsert(new CounterItem('a', 1), 'append')
		expect(dict.updateAssign('a', { increment: 1 })).toBe(true)
		expect(dict.get('a')!.count).toBe(1)
		// While another item exists the setter merge is rejected whole,
		// so the counter and the plain fields both stay put.
		dict.upsert(new CounterItem('b', 2), 'append')
		expect(dict.updateAssign('a', { increment: 1, value: 99 })).toBe(false)
		expect(dict.get('a')!.count).toBe(1)
		expect(dict.get('a')!.value).toBe(1)
	})

	it('updateAssign rolls back a data merge that renames a private-field item onto an occupied id', () => {
		class VersionedItem {
			#raw: string
			value: number

			constructor(raw: string, value: number) {
				this.#raw = raw
				this.value = value
			}

			getId(): string {
				return this.#raw + this.value
			}
		}

		const dict = makeOrderedDictionary<VersionedItem>(item => item.getId())
		dict.upsert(new VersionedItem('a', 1), 'append')
		dict.upsert(new VersionedItem('a', 2), 'append')
		expect(dict.updateAssign('a1', { value: 2 })).toBe(false)
		expect(dict.get('a1')!.value).toBe(1)
		expect(dict.get('a2')!.value).toBe(2)
		expect(dict.updateAssign('a1', { value: 3 })).toBe(true)
		expect(dict.get('a1')).toBeUndefined()
		expect(dict.get('a3')!.value).toBe(3)
	})

	it('updateAssign throws on a getter-only field without mutating the item', () => {
		const dict = makeDict()
		const item = { value: 1 } as Item
		Object.defineProperty(item, 'id', { get: () => 'a', enumerable: true })
		dict.upsert(item, 'append')
		expect(() => dict.updateAssign('a', { value: 99, id: 'z' })).toThrow('only a getter')
		expect(dict.get('a')!.value).toBe(1)
		expect(dict.get('a')!.id).toBe('a')
	})

	it('updateAssign reads a patch getter once and accepts a rename to the same id', () => {
		const dict = makeDict()
		dict.upsert({ id: 'a', value: 1 }, 'append')
		dict.upsert({ id: 'b', value: 2 }, 'append')
		let reads = 0
		const patch: Partial<Item> = { id: 'a' }
		Object.defineProperty(patch, 'value', {
			enumerable: true,
			get: () => {
				reads++
				return 5
			}
		})
		expect(dict.updateAssign('a', patch)).toBe(true)
		expect(reads).toBe(1)
		expect(dict.get('a')!.value).toBe(5)
	})

	it('updateAssign rollback removes an added field named like an inherited property', () => {
		class VersionedItem {
			#raw: string
			value: number

			constructor(raw: string, value: number) {
				this.#raw = raw
				this.value = value
			}

			getId(): string {
				return this.#raw + this.value
			}
		}

		const dict = makeOrderedDictionary<VersionedItem>(item => item.getId())
		dict.upsert(new VersionedItem('a', 1), 'append')
		dict.upsert(new VersionedItem('a', 2), 'append')
		const patch = { value: 2, toString: () => 'patched' } as Partial<VersionedItem>
		expect(dict.updateAssign('a1', patch)).toBe(false)
		const item = dict.get('a1')!
		expect(item.value).toBe(1)
		expect(Object.prototype.hasOwnProperty.call(item, 'toString')).toBe(false)
	})

	it('updateAssign materializes the patch before the sole-item check', () => {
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
		const patch: Partial<PrivateItem> = {}
		Object.defineProperty(patch, 'id', {
			enumerable: true,
			get: () => {
				// The getter inserts the very id the merge renames onto.
				dict.upsert(new PrivateItem('b', 2), 'append')
				return 'b'
			}
		})
		expect(dict.updateAssign('a', patch)).toBe(false)
		expect(dict.get('a')!.getId()).toBe('a')
		expect(dict.get('a')!.value).toBe(1)
		expect(dict.get('b')!.value).toBe(2)
		expect(dict.array.map(item => item.getId())).toEqual(['a', 'b'])
	})

	it('updateAssign rejects a readable setter merge while a collision is possible', () => {
		class MetaItem {
			meta: { id: string }
			value: number

			constructor(id: string, value: number) {
				this.meta = { id }
				this.value = value
			}

			get id(): string {
				return this.meta.id
			}

			set id(next: string) {
				this.meta.id = next
			}
		}

		const dict = makeOrderedDictionary<MetaItem>(item => item.id)
		dict.upsert(new MetaItem('a', 1), 'append')
		dict.upsert(new MetaItem('b', 2), 'append')
		expect(dict.updateAssign('a', { id: 'b', value: 99 })).toBe(false)
		expect(dict.get('a')!.meta.id).toBe('a')
		expect(dict.get('a')!.value).toBe(1)
		expect(dict.get('b')!.value).toBe(2)
		// Even a free destination is rejected whole while 'b' exists: a
		// setter backed by cloneable nested state cannot be told apart
		// from one closing over shared state, so no setter merge can be
		// validated without running live code.
		expect(dict.updateAssign('a', { id: 'z' })).toBe(false)
		expect(dict.get('z')).toBeUndefined()
		expect(dict.get('a')!.meta.id).toBe('a')
		// With no other item to collide with, the merge applies once.
		expect(dict.remove(new MetaItem('b', 2))).toBe(true)
		expect(dict.updateAssign('a', { id: 'z' })).toBe(true)
		expect(dict.get('z')!.meta.id).toBe('z')
		expect(dict.get('a')).toBeUndefined()
	})

	it('updateAssign never runs a closure-backed setter during validation', () => {
		let setterRuns = 0
		const row = (initialId: string, value: number) => {
			let currentId = initialId
			return {
				value,
				get id(): string {
					return currentId
				},
				set id(next: string) {
					setterRuns++
					currentId = next
				}
			}
		}

		const dict = makeOrderedDictionary<ReturnType<typeof row>>(item => item.id)
		dict.upsert(row('a', 1), 'append')
		dict.upsert(row('b', 2), 'append')
		// The accessor functions close over currentId, so running the
		// setter on any clone would move the stored row itself. The
		// merge is rejected whole instead, setter untouched.
		expect(dict.updateAssign('a', { id: 'b', value: 99 })).toBe(false)
		expect(dict.get('a')!.id).toBe('a')
		expect(dict.get('a')!.value).toBe(1)
		expect(dict.get('b')!.value).toBe(2)
		expect(dict.updateAssign('a', { id: 'z' })).toBe(false)
		expect(dict.get('a')!.id).toBe('a')
		expect(setterRuns).toBe(0)
		// Data-field merges on the same rows still apply.
		expect(dict.updateAssign('a', { value: 5 })).toBe(true)
		expect(dict.get('a')!.value).toBe(5)
		// With no other item to collide with, the setter runs once.
		expect(dict.remove(row('b', 2))).toBe(true)
		expect(dict.updateAssign('a', { id: 'z' })).toBe(true)
		expect(setterRuns).toBe(1)
		expect(dict.get('z')!.id).toBe('z')
		expect(dict.get('a')).toBeUndefined()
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
	it('fromJSON collapses duplicate ids like upsert', () => {
		const dict = makeDict()
		dict.fromJSON([
			{ id: 'a', value: 1 },
			{ id: 'b', value: 2 },
			{ id: 'a', value: 10 }
		])
		expect(dict.array).toEqual([
			{ id: 'a', value: 10 },
			{ id: 'b', value: 2 }
		])
		expect(dict.get('a')!.value).toBe(10)
	})

	it('fromJSON from its own array keeps every item', () => {
		const dict = makeDict()
		dict.upsert({ id: 'a', value: 1 }, 'append')
		dict.upsert({ id: 'b', value: 2 }, 'append')
		const array = dict.array
		dict.fromJSON(dict.array)
		expect(dict.array).toBe(array)
		expect(dict.array).toEqual([
			{ id: 'a', value: 1 },
			{ id: 'b', value: 2 }
		])
		expect(dict.get('a')!.value).toBe(1)
		expect(dict.get('b')!.value).toBe(2)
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
