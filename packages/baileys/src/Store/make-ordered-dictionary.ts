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
	 * rejected whole and returns false.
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
			// The candidate keeps the item's prototype and every own
			// descriptor, enumerable or not, so an idGetter that reads a
			// hidden field or calls a method sees the merged item, while the
			// occupied-id check still runs before anything is committed.
			let newId: string
			try {
				const candidate =
					typeof item === 'object' || typeof item === 'function'
						? Object.assign(
								Object.defineProperties(
									Object.create(Object.getPrototypeOf(item)) as object,
									Object.getOwnPropertyDescriptors(item)
								),
								update
							)
						: { ...(item as object), ...update }
				newId = idGetter(candidate as T)
			} catch {
				// A getter backed by a private field cannot run on the
				// candidate, which has the class methods but not its private
				// state. Derive the proposed id on the real instance instead,
				// restoring its descriptors afterwards; the occupied-id check
				// still runs before the merge below commits anything.
				const descriptors = Object.getOwnPropertyDescriptors(item)
				const previous = Object.fromEntries(
					Reflect.ownKeys(update).map(key => {
						const value = (item as Record<PropertyKey, unknown>)[key]
						// A write-only id setter reads back as undefined; the
						// id it held is the one this update was addressed by.
						return [key, value === undefined && key === 'id' ? id : value]
					})
				)
				try {
					Object.assign(item, update)
					newId = idGetter(item)
				} finally {
					for (const key of Reflect.ownKeys(item)) {
						if (!(key in descriptors)) delete (item as Record<PropertyKey, unknown>)[key]
					}

					Object.defineProperties(item, descriptors)
					// A setter may have moved private state the descriptors do
					// not cover; put the updated fields back through it so a
					// rejected rename leaves the item under its old id.
					try {
						if (idGetter(item) !== id) Object.assign(item, previous)
					} catch {
						// the id cannot be read back; nothing more can be restored
					}
				}
			}

			if (newId !== id && dict.has(newId)) return false
			Object.assign(item as object, update)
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
			// Rebuild in place without spreading the list into a call, which
			// throws once a retained conversation grows past the argument
			// limit; ids are derived first so a throwing idGetter leaves the
			// current contents untouched.
			const ids = items.map(item => idGetter(item))
			array.length = 0
			for (const item of items) array.push(item)
			dict.clear()
			items.forEach((item, index) => dict.set(ids[index]!, item))
		}
	}
}
