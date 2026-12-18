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
	 * rejected whole and returns false. A merge touching a write-only
	 * setter, or a setter that cannot run on a validation candidate
	 * because it needs the item's private state, is likewise rejected
	 * whole while another item's id could collide: the destination
	 * cannot be checked without running the setter on the live item,
	 * and a write-only setter's previous state cannot be read back to
	 * restore it if the destination turns out to be occupied.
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
			if (!(key in descriptors)) delete (item as Record<PropertyKey, unknown>)[key]
		}

		Object.defineProperties(item as object, descriptors)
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
			const keys = Reflect.ownKeys(update).filter(key => Object.getOwnPropertyDescriptor(update, key)?.enumerable)
			const descriptors = keys.map(key => findDescriptor(item, key))
			const hasWriteOnlySetter = descriptors.some(
				descriptor => descriptor && 'set' in descriptor && descriptor.set && !descriptor.get
			)
			// A write-only setter cannot be read back, so validating a merge
			// that touches one either runs the setter twice (candidate, then
			// live) or risks private state that cannot be restored when the
			// destination id is occupied. With no other item there is no
			// destination to collide with, so the merge applies once; while
			// a collision is possible it is rejected whole, unmutated.
			if (hasWriteOnlySetter) {
				if (dict.size > 1) return false
				return applyOnce(id, item, { ...update })
			}

			// Read the patch once, so a getter on it cannot hand the
			// validation candidate and the live item different values.
			const patch = { ...update }
			let newId: string
			try {
				// The candidate keeps the item's prototype and every own
				// descriptor, enumerable or not, so an idGetter that reads a
				// hidden field or calls a method sees the merged item, while
				// the occupied-id check still runs before anything commits.
				const candidate =
					typeof item === 'object' || typeof item === 'function'
						? Object.assign(
								Object.defineProperties(
									Object.create(Object.getPrototypeOf(item)) as object,
									Object.getOwnPropertyDescriptors(item)
								),
								patch
							)
						: { ...(item as object), ...patch }
				newId = idGetter(candidate as T)
			} catch {
				const getterOnlyIndex = descriptors.findIndex(
					descriptor => descriptor && 'set' in descriptor && !descriptor.set
				)
				if (getterOnlyIndex >= 0) {
					throw new TypeError(`Cannot set property ${String(keys[getterOnlyIndex])} of item which has only a getter`)
				}

				// The candidate could not be validated: a getter or setter
				// backed by a private field cannot run on it, since it has
				// the class methods but not the private state. A merge
				// through a setter gets the write-only treatment above for
				// the same reason; a data-only merge can apply once to the
				// live item and roll back from its descriptors if the new
				// id is occupied.
				const hasSetter = descriptors.some(descriptor => descriptor && 'set' in descriptor && descriptor.set)
				if (hasSetter && dict.size > 1) return false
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
			array.length = 0
			for (const item of staged) array.push(item)
			dict.clear()
			staged.forEach((item, index) => dict.set(ids[index]!, item))
		}
	}
}
