/**
 * How a {@link KeyedDB} orders its items: `key` derives the sort key of an
 * item and `compare` orders two keys, negative when the first sorts earlier.
 */
export type KeyedDBKeySpec<T> = {
	key: (item: T) => string
	compare: (key1: string, key2: string) => number
}

/**
 * A collection kept sorted by a derived key, addressable by id.
 *
 * Ids and sort keys are both unique: inserting an item whose id replaces the
 * previous item with that id, while an item whose sort key collides with a
 * different id is rejected, since two items cannot occupy one position.
 * Lookups and ordered iteration are the point of the type; mutation goes
 * through `upsert`, `update` and the delete methods so the ordering and the
 * id index never drift apart.
 */
export class KeyedDB<T extends object> {
	private readonly spec: KeyedDBKeySpec<T>
	private readonly idGetter: (item: T) => string
	private items: T[] = []
	private readonly byId = new Map<string, T>()
	private readonly idByKey = new Map<string, string>()

	constructor(spec: KeyedDBKeySpec<T>, idGetter?: (item: T) => string) {
		this.spec = spec
		this.idGetter = idGetter ?? spec.key
	}

	get size(): number {
		return this.items.length
	}

	clear(): void {
		this.items = []
		this.byId.clear()
		this.idByKey.clear()
	}

	get(id: string): T | undefined {
		return this.byId.get(id)
	}

	/** every item, in key order */
	all(): T[] {
		return [...this.items]
	}

	toJSON(): T[] {
		return this.all()
	}

	/** a new collection with the same ordering, holding only matching items */
	filter(predicate: (item: T) => boolean): KeyedDB<T> {
		const result = new KeyedDB<T>(this.spec, this.idGetter)
		for (const item of this.items) {
			if (predicate(item)) result.insert(item)
		}

		return result
	}

	/**
	 * Insert items that are not present yet, by id or by sort key, and return
	 * the ones that were actually inserted. Existing items are left untouched.
	 */
	insertIfAbsent(...items: T[]): T[] {
		const inserted: T[] = []
		for (const item of items) {
			if (this.byId.has(this.idGetter(item)) || this.idByKey.has(this.spec.key(item))) continue
			this.insert(item)
			inserted.push(item)
		}

		return inserted
	}

	/** insert each item, replacing any previous item with the same id */
	upsert(...items: T[]): void {
		for (const item of items) {
			const id = this.idGetter(item)
			const keyOwner = this.idByKey.get(this.spec.key(item))
			if (keyOwner !== undefined && keyOwner !== id) {
				throw new Error(`duplicate key "${this.spec.key(item)}" for ids "${keyOwner}" and "${id}"`)
			}

			if (this.byId.has(id)) this.removeById(id)
			this.insert(item)
		}
	}

	/**
	 * Mutate the item with the given id in place and reposition it if its
	 * sort key changed. Returns 0 when no such item exists, 1 when the item
	 * kept its position and 2 when it moved. If the callback throws, or the
	 * mutation would change the id or collide with another item's key, the
	 * item is restored to its previous state and the error propagates.
	 */
	update(id: string, callback: (item: T) => void): 0 | 1 | 2 {
		const item = this.byId.get(id)
		if (!item) return 0

		const oldKey = this.spec.key(item)
		const snapshot: Record<string, unknown> = { ...(item as Record<string, unknown>) }
		const restore = () => {
			const record = item as Record<string, unknown>
			for (const key of Object.keys(record)) {
				if (!(key in snapshot)) delete record[key]
			}

			Object.assign(record, snapshot)
		}

		try {
			callback(item)
			if (this.idGetter(item) !== id) {
				throw new Error(`update must not change the id of "${id}"`)
			}

			const newKey = this.spec.key(item)
			const keyOwner = this.idByKey.get(newKey)
			if (keyOwner !== undefined && keyOwner !== id) {
				throw new Error(`duplicate key "${newKey}" for ids "${keyOwner}" and "${id}"`)
			}

			if (newKey === oldKey) return 1
			this.removeById(id)
			this.insert(item)
			return 2
		} catch (error) {
			// The item may already have been repositioned only on the success
			// path above, so restoring its fields is enough here.
			if (this.byId.get(id) === item) restore()
			throw error
		}
	}

	/** remove the item with the given id; returns whether one was present */
	deleteById(id: string, assertPresent = false): boolean {
		if (!this.byId.has(id)) {
			if (assertPresent) throw new Error(`no item with id "${id}"`)
			return false
		}

		this.removeById(id)
		return true
	}

	/** remove the given item, matched by id */
	delete(item: T): boolean {
		return this.deleteById(this.idGetter(item))
	}

	private insert(item: T): void {
		const key = this.spec.key(item)
		// Binary search for the first position whose key sorts after `key`.
		let low = 0
		let high = this.items.length
		while (low < high) {
			const mid = (low + high) >> 1
			if (this.spec.compare(this.spec.key(this.items[mid]!), key) <= 0) {
				low = mid + 1
			} else {
				high = mid
			}
		}

		this.items.splice(low, 0, item)
		this.byId.set(this.idGetter(item), item)
		this.idByKey.set(key, this.idGetter(item))
	}

	private removeById(id: string): void {
		const item = this.byId.get(id)
		if (!item) return
		const index = this.items.indexOf(item)
		if (index >= 0) this.items.splice(index, 1)
		this.byId.delete(id)
		this.idByKey.delete(this.spec.key(item))
	}
}
