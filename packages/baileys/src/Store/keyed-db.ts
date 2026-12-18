/**
 * How a {@link KeyedDB} orders its items: `key` derives the sort key of an
 * item and `compare` orders two keys, negative when the first sorts earlier.
 */
export type KeyedDBKeySpec<T> = {
	key: (item: T) => string
	compare: (key1: string, key2: string) => number
}

/**
 * Whether rollback can snapshot an object's own fields. Plain objects,
 * arrays and class instances qualify, so a class item's fields roll back
 * like a plain item's; built-ins whose state lives outside own fields
 * (dates, maps, typed arrays, ...) are left by reference.
 */
const isSnapshotable = (value: unknown): value is Record<PropertyKey, unknown> => {
	if (typeof value !== 'object' || value === null) return false
	if (Array.isArray(value)) return true
	return !(
		ArrayBuffer.isView(value) ||
		value instanceof ArrayBuffer ||
		value instanceof Date ||
		value instanceof RegExp ||
		value instanceof Map ||
		value instanceof Set ||
		value instanceof WeakMap ||
		value instanceof WeakSet ||
		value instanceof Promise
	)
}

type ObjectSnapshot = {
	target: Record<PropertyKey, unknown>
	/** every own key present at snapshot time, writable or not */
	present: Set<PropertyKey>
	/** writable own data fields and the values they held */
	values: Map<PropertyKey, unknown>
	length?: number
}

/**
 * Snapshot every object reachable from the item, one record per object.
 * Recording per object rather than per path is what makes rollback exact
 * for shared references: an object reachable as both `meta` and `alias`
 * is restored once, in place, even when the callback replaced one of the
 * references and mutated the object through the other. Nested identities
 * and prototypes are never cloned, only field values are remembered.
 */
const snapshotValue = (root: object): ObjectSnapshot[] => {
	const snapshots: ObjectSnapshot[] = []
	const seen = new Set<object>()
	const visit = (value: unknown, isRoot = false): void => {
		if ((!isRoot && !isSnapshotable(value)) || typeof value !== 'object' || value === null || seen.has(value)) return
		seen.add(value)
		const snapshot: ObjectSnapshot = {
			target: value as Record<PropertyKey, unknown>,
			present: new Set(),
			values: new Map(),
			length: Array.isArray(value) ? value.length : undefined
		}
		snapshots.push(snapshot)
		for (const key of Reflect.ownKeys(value)) {
			snapshot.present.add(key)
			const descriptor = Object.getOwnPropertyDescriptor(value, key)
			if (!descriptor || !('value' in descriptor)) continue
			if (descriptor.writable && !(Array.isArray(value) && key === 'length')) {
				snapshot.values.set(key, descriptor.value)
			}

			visit(descriptor.value)
		}
	}

	visit(root, true)
	return snapshots
}

/** write a snapshot back into the objects it came from */
const restoreSnapshot = (snapshots: ObjectSnapshot[]): void => {
	for (const snapshot of snapshots) {
		for (const key of Reflect.ownKeys(snapshot.target)) {
			if (!snapshot.present.has(key)) delete snapshot.target[key]
		}

		for (const [key, value] of snapshot.values) {
			snapshot.target[key] = value
		}

		if (snapshot.length !== undefined) {
			;(snapshot.target as unknown as unknown[]).length = snapshot.length
		}
	}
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
		const snapshot = snapshotValue(item)
		const restore = () => restoreSnapshot(snapshot)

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
			this.removeById(id, oldKey)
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

	private removeById(id: string, knownKey?: string): void {
		const item = this.byId.get(id)
		if (!item) return
		const index = this.items.indexOf(item)
		if (index >= 0) this.items.splice(index, 1)
		this.byId.delete(id)
		// The item may already carry its new key, so the key it was indexed
		// under is not always derivable from it; release every entry it owns.
		const key = knownKey ?? this.spec.key(item)
		if (this.idByKey.get(key) === id) {
			this.idByKey.delete(key)
		} else {
			for (const [indexedKey, owner] of this.idByKey) {
				if (owner === id) this.idByKey.delete(indexedKey)
			}
		}
	}
}
