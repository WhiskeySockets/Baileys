/**
 * An insertion-ordered list of items that is also addressable by id, the
 * shape a per-chat message list needs: chronological iteration for display,
 * direct lookup for updates, receipts and reactions.
 */
export type OrderedDictionary<T> = {
	/** the items in order; treat as read-only, mutate through the methods */
	readonly array: T[]
	get: (id: string) => T | undefined
	/**
	 * Insert an item at the end (`append`) or the start (`prepend`), or
	 * replace the existing item with the same id in place.
	 */
	upsert: (item: T, mode: 'append' | 'prepend') => void
	/** replace the item with the same id; returns whether one was present */
	update: (item: T) => boolean
	/**
	 * Merge fields into the item with the given id; returns whether it
	 * exists. A merge that would rename it onto another item's id is
	 * rejected whole and returns false. A merge touching any setter is
	 * likewise rejected whole while another item's id could collide,
	 * even when the destination would have been free. That rejection is
	 * deliberate: there is no generic safe alternative. Validating on a
	 * clone cannot work, because the clone shares the setter function
	 * itself: a setter closing over a local variable, or writing to
	 * shared external state, moves the live item's state when it runs
	 * on the clone, and JavaScript offers no way to clone a closure
	 * environment or to prove a setter only touches cloneable fields.
	 * Private fields fail the other way, branded to the live instance
	 * a clone does not carry. Running the setter on the live item
	 * reveals the destination only after that state has moved, and
	 * restoring it is not generic either: a write-only setter cannot
	 * be read back, and a transforming or non-invertible setter does
	 * not undo by writing the old value. Not running it leaves the
	 * destination unknown, because the setter may transform the value
	 * arbitrarily before it becomes the id. Rejecting whole is the
	 * only behaviour that never corrupts the index; with no other item
	 * present there is nothing to collide with, so the merge applies
	 * exactly once. Merges touching data fields only validate on a
	 * cloned candidate and rename freely, occupied ids aside.
	 */
	updateAssign: (id: string, update: Partial<T>) => boolean
	/** remove the given item, matched by id; returns whether it was present */
	remove: (item: T) => boolean
	clear: () => void
	/** drop every item the predicate rejects, keeping the order of the rest */
	filter: (contain: (item: T) => boolean) => void
	toJSON: () => T[]
	fromJSON: (items: readonly T[]) => void
}

export const makeOrderedDictionary = <T>(idGetter: (item: T) => string): OrderedDictionary<T> => {
	const array: T[] = []
	const dict = new Map<string, T>()

	const get = (id: string) => dict.get(id)

	const findDescriptor = (item: T, key: PropertyKey): PropertyDescriptor | undefined => {
		if ((typeof item !== 'object' && typeof item !== 'function') || item === null) return undefined
		let current: object | null = item as object
		while (current) {
			const descriptor = Object.getOwnPropertyDescriptor(current, key)
			if (descriptor) return descriptor
			current = Object.getPrototypeOf(current) as object | null
		}

		return undefined
	}

	const restoreDescriptors = (item: T, descriptors: ReturnType<typeof Object.getOwnPropertyDescriptors>): void => {
		for (const key of Reflect.ownKeys(item as object)) {
			// Own-property membership only: `key in descriptors` also matches
			// inherited names, so a field the merge added under a name like
			// `toString` would survive the rollback.
			if (!Object.prototype.hasOwnProperty.call(descriptors, key)) {
				delete (item as Record<PropertyKey, unknown>)[key]
			}
		}

		Object.defineProperties(item as object, descriptors)
	}

	/**
	 * A validation candidate for data-field merges that shares no
	 * mutable data state with the live item: own data values are cloned
	 * deeply (cycles included), so deriving the destination id from a
	 * nested object such as `this.meta.id` reads the clone, not the
	 * stored row, while the destination is being checked. Accessors and
	 * the prototype are kept, so the id derivation sees the same shape.
	 * Accessor functions themselves are shared, closure state included,
	 * which is why merges touching a setter never validate here; see
	 * the updateAssign documentation. Functions and values with no
	 * cloneable own state are shared by reference.
	 */
	const cloneForCandidate = (value: unknown, seen = new Map<object, unknown>()): unknown => {
		if (typeof value !== 'object' || value === null) return value
		if (seen.has(value)) return seen.get(value)
		if (value instanceof Date) return new Date(value.getTime())
		if (value instanceof RegExp) return new RegExp(value.source, value.flags)
		if (ArrayBuffer.isView(value)) {
			if (value instanceof DataView) {
				return new DataView(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength))
			}

			const sliced = (value as Uint8Array).slice()
			// Buffer slices share the underlying memory; copy those bytes
			// so a candidate write cannot reach the stored row.
			return sliced.buffer === value.buffer ? new Uint8Array(sliced) : sliced
		}

		if (value instanceof ArrayBuffer) return value.slice(0)
		if (value instanceof Map) {
			const copy = new Map<unknown, unknown>()
			seen.set(value, copy)
			for (const [entryKey, entryValue] of value) {
				copy.set(cloneForCandidate(entryKey, seen), cloneForCandidate(entryValue, seen))
			}

			return copy
		}

		if (value instanceof Set) {
			const copy = new Set<unknown>()
			seen.set(value, copy)
			for (const entry of value) copy.add(cloneForCandidate(entry, seen))
			return copy
		}

		if (value instanceof WeakMap || value instanceof WeakSet || value instanceof Promise) return value
		const copy: object = Array.isArray(value) ? [] : Object.create(Object.getPrototypeOf(value))
		seen.set(value, copy)
		for (const key of Reflect.ownKeys(value)) {
			const descriptor = Object.getOwnPropertyDescriptor(value, key)
			if (!descriptor) continue
			if ('value' in descriptor) descriptor.value = cloneForCandidate(descriptor.value, seen)
			try {
				Object.defineProperty(copy, key, descriptor)
			} catch {
				// a non-configurable array length and the like keep the
				// clone's own; the id derivation does not depend on them
			}
		}

		return copy
	}

	/**
	 * Apply a merge to the live item exactly once and keep it, re-keying
	 * the index. Callers only use this where keeping it is safe: either
	 * no other item exists for the new id to collide with, or the merge
	 * touches data fields only, so restoring the descriptors undoes it
	 * whole if the new id is occupied.
	 */
	const applyOnce = (id: string, item: T, patch: Partial<T>): boolean => {
		const descriptors = Object.getOwnPropertyDescriptors(item as object)
		let newId: string
		try {
			Object.assign(item as object, patch)
			newId = idGetter(item)
		} catch (error) {
			restoreDescriptors(item, descriptors)
			// A setter may have moved private state the descriptors do not
			// cover; keep the index pointing at the item under the id it now
			// reports, provided that id is free.
			try {
				const currentId = idGetter(item)
				if (currentId !== id && !dict.has(currentId)) {
					dict.delete(id)
					dict.set(currentId, item)
				}
			} catch {
				// the id cannot be read back; nothing more can be restored
			}

			throw error
		}

		if (newId !== id && dict.has(newId)) {
			restoreDescriptors(item, descriptors)
			return false
		}

		dict.delete(id)
		dict.set(newId, item)
		return true
	}

	const update = (item: T): boolean => {
		const id = idGetter(item)
		const index = array.findIndex(existing => idGetter(existing) === id)
		if (index < 0) return false
		array[index] = item
		dict.set(id, item)
		return true
	}

	return {
		array,
		get,
		update,
		upsert: (item, mode) => {
			if (update(item)) return
			if (mode === 'append') {
				array.push(item)
			} else {
				array.unshift(item)
			}

			dict.set(idGetter(item), item)
		},
		updateAssign: (id, update) => {
			const item = get(id)
			if (!item) return false
			// Materialize the patch before any decision that depends on the
			// dictionary's contents. Reading a patch getter is user code: it
			// can insert another item, which would invalidate a sole-item
			// check made before the read and let a setter rename onto
			// that new item with no way to roll its state back.
			// Reading once also keeps the candidate and the live item from
			// receiving different values from the same getter.
			const patch = { ...update }
			if (get(id) !== item) return false
			const keys = Reflect.ownKeys(patch)
			const descriptors = keys.map(key => findDescriptor(item, key))
			const hasSetter = descriptors.some(descriptor => descriptor && 'set' in descriptor && descriptor.set)
			// A setter cannot be validated without running it, and running
			// it on a candidate still runs the live setter function: one
			// closing over a local variable moves the stored row before
			// the destination check can reject the merge, exactly like a
			// write-only or private-field setter whose state cannot be
			// read back or restored. With no other item there is no
			// destination to collide with, so the merge applies once;
			// while a collision is possible it is rejected whole,
			// unmutated. See the type documentation for why no generic
			// validation exists.
			if (hasSetter) {
				if (dict.size > 1) return false
				return applyOnce(id, item, patch)
			}

			let newId: string
			try {
				// The candidate keeps the item's prototype and every own
				// descriptor, enumerable or not, so an idGetter that reads a
				// hidden field or calls a method sees the merged item, while
				// the occupied-id check still runs before anything commits.
				// Its mutable values are clones, so deriving the destination
				// from nested state cannot move the stored row.
				const candidate =
					typeof item === 'object' || typeof item === 'function'
						? Object.assign(cloneForCandidate(item) as object, patch)
						: { ...(item as object), ...patch }
				newId = idGetter(candidate as T)
			} catch {
				const getterOnlyIndex = descriptors.findIndex(
					descriptor => descriptor && 'set' in descriptor && !descriptor.set
				)
				if (getterOnlyIndex >= 0) {
					throw new TypeError(`Cannot set property ${String(keys[getterOnlyIndex])} of item which has only a getter`)
				}

				// The candidate could not be validated: a getter backed by
				// a private field cannot run on it, since it has the class
				// methods but not the private state. Setter merges never
				// reach here, so this is a data-only merge: apply it once
				// to the live item and roll back from its descriptors if
				// the new id is occupied.
				return applyOnce(id, item, patch)
			}

			if (newId !== id && dict.has(newId)) return false
			Object.assign(item as object, patch)
			// The merge may have changed the id itself; re-key either way.
			dict.delete(id)
			dict.set(idGetter(item), item)
			return true
		},
		remove: item => {
			const id = idGetter(item)
			const index = array.findIndex(existing => idGetter(existing) === id)
			if (index < 0) return false
			array.splice(index, 1)
			dict.delete(id)
			return true
		},
		clear: () => {
			array.splice(0, array.length)
			dict.clear()
		},
		filter: contain => {
			for (let i = array.length - 1; i >= 0; i--) {
				const item = array[i]!
				if (!contain(item)) {
					dict.delete(idGetter(item))
					array.splice(i, 1)
				}
			}
		},
		toJSON: () => [...array],
		fromJSON: items => {
			// Stage a copy first: `items` may be this dictionary's own
			// array, which clearing in place would empty before it is read.
			// Rebuild in place without spreading the list into a call, which
			// throws once a retained conversation grows past the argument
			// limit; ids are derived before clearing so a throwing idGetter
			// leaves the current contents untouched.
			const staged = items.slice()
			const ids = staged.map(item => idGetter(item))
			// Collapse duplicate ids the way upsert does, the later item
			// replacing the earlier in place, so the array and the index
			// can never disagree about how many rows an id has.
			const deduped: T[] = []
			const dedupedIds: string[] = []
			const indexById = new Map<string, number>()
			staged.forEach((item, index) => {
				const itemId = ids[index]!
				const existingIndex = indexById.get(itemId)
				if (existingIndex === undefined) {
					indexById.set(itemId, deduped.length)
					deduped.push(item)
					dedupedIds.push(itemId)
				} else {
					deduped[existingIndex] = item
				}
			})

			array.length = 0
			for (const item of deduped) array.push(item)
			dict.clear()
			deduped.forEach((item, index) => dict.set(dedupedIds[index]!, item))
		}
	}
}
