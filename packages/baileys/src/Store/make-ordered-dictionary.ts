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
			// The candidate keeps the item's prototype so an idGetter that
			// calls a method on the item sees the merged fields, while the
			// occupied-id check still runs before anything is committed.
			const candidate =
				typeof item === 'object' || typeof item === 'function'
					? Object.assign(Object.create(Object.getPrototypeOf(item)) as object, item, update)
					: { ...(item as object), ...update }
			const newId = idGetter(candidate as T)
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
			array.splice(0, array.length, ...items)
			dict.clear()
			for (const item of array) {
				dict.set(idGetter(item), item)
			}
		}
	}
}
