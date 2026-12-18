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
	/** the full descriptor of every own key at snapshot time */
	descriptors: Map<PropertyKey, PropertyDescriptor>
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
			descriptors: new Map(),
			length: Array.isArray(value) ? value.length : undefined
		}
		snapshots.push(snapshot)
		for (const key of Reflect.ownKeys(value)) {
			const descriptor = Object.getOwnPropertyDescriptor(value, key)
			if (!descriptor) continue
			snapshot.descriptors.set(key, descriptor)
			if ('value' in descriptor) visit(descriptor.value)
		}
	}

	visit(root, true)
	return snapshots
}

/**
 * Write a snapshot back into the objects it came from, restoring each own
 * property from its original descriptor so a configurable but non-writable
 * field the callback deleted comes back exactly as it was. Restoration is
 * best effort where JavaScript forbids it: a property the callback made
 * non-configurable, or an object it froze or sealed, cannot always be put
 * back, and side effects outside own fields (a setter writing elsewhere, a
 * private field) are not rolled back at all.
 */
const restoreSnapshot = (snapshots: ObjectSnapshot[]): void => {
	for (const snapshot of snapshots) {
		for (const key of Reflect.ownKeys(snapshot.target)) {
			if (!snapshot.descriptors.has(key)) {
				try {
					delete snapshot.target[key]
				} catch {
					// a non-configurable addition cannot be removed again
				}
			}
		}

		for (const [key, descriptor] of snapshot.descriptors) {
			if (Array.isArray(snapshot.target) && key === 'length') continue
			try {
				Object.defineProperty(snapshot.target, key, descriptor)
			} catch {
				// the callback may have made this property non-configurable
			}
		}

		if (snapshot.length !== undefined) {
			try {
				;(snapshot.target as unknown as unknown[]).length = snapshot.length
			} catch {
				// a non-writable length cannot be restored
			}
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
	private operationInProgress = false

	constructor(spec: KeyedDBKeySpec<T>, idGetter?: (item: T) => string) {
		this.spec = spec
		this.idGetter = idGetter ?? spec.key
	}

	get size(): number {
		return this.items.length
	}

	clear(): void {
		this.enterOperation()
		try {
			this.items = []
			this.byId.clear()
			this.idByKey.clear()
		} finally {
			this.exitOperation()
		}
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

	/**
	 * A new collection with the same ordering, holding only matching items.
	 * It cannot run inside another operation: mid-update the items carry
	 * uncommitted field values, so the child would index them under keys
	 * a rollback of the parent then invalidates, with no way to repair
	 * the child's index from here.
	 */
	filter(predicate: (item: T) => boolean): KeyedDB<T> {
		this.enterOperation()
		try {
			const result = new KeyedDB<T>(this.spec, this.idGetter)
			for (const item of this.items) {
				if (predicate(item)) result.insert(item)
			}

			return result
		} finally {
			this.exitOperation()
		}
	}

	/**
	 * Insert items that are not present yet, by id or by sort key, and return
	 * the ones that were actually inserted. Existing items are left untouched.
	 */
	insertIfAbsent(...items: T[]): T[] {
		this.enterOperation()
		try {
			const inserted: T[] = []
			for (const item of items) {
				const id = this.idGetter(item)
				const key = this.spec.key(item)
				if (this.byId.has(id) || this.idByKey.has(key)) continue
				this.insert(item, id, key)
				inserted.push(item)
			}

			return inserted
		} finally {
			this.exitOperation()
		}
	}

	/** insert each item, replacing any previous item with the same id */
	upsert(...items: T[]): void {
		this.enterOperation()
		try {
			for (const item of items) {
				const id = this.idGetter(item)
				const key = this.spec.key(item)
				const keyOwner = this.idByKey.get(key)
				if (keyOwner !== undefined && keyOwner !== id) {
					throw new Error(`duplicate key "${key}" for ids "${keyOwner}" and "${id}"`)
				}

				const existing = this.byId.get(id)
				if (!existing) {
					this.insert(item, id, key)
					continue
				}

				const existingIndex = this.items.indexOf(existing)
				let indexedKey: string | undefined
				for (const [candidateKey, owner] of this.idByKey) {
					if (owner === id) {
						indexedKey = candidateKey
						break
					}
				}

				// Find the destination while the old row is still in place,
				// searching the other rows only: if compare rejects the new
				// key, the previous item must survive the failed replacement.
				// A replacement under the same indexed key needs no search.
				const destination =
					key === indexedKey && existingIndex >= 0 ? existingIndex : this.insertionIndex(key, existingIndex)
				if (existingIndex >= 0) this.items.splice(existingIndex, 1)
				this.items.splice(destination, 0, item)
				if (indexedKey !== undefined && indexedKey !== key) this.idByKey.delete(indexedKey)
				this.byId.set(id, item)
				this.idByKey.set(key, id)
			}
		} finally {
			this.exitOperation()
		}
	}

	/**
	 * Mutate the item with the given id in place and reposition it if its
	 * sort key changed. Returns 0 when no such item exists, 1 when the item
	 * kept its position and 2 when it moved. If the callback throws, or the
	 * mutation would change the id or collide with another item's key, the
	 * item is restored to its previous state and the error propagates.
	 * Rollback restores own property descriptors where JavaScript permits;
	 * it cannot undo a freeze or seal, a property made non-configurable, or
	 * side effects outside own fields such as private-field writes.
	 * Mutating this collection reentrantly from the callback, the key or id
	 * derivation, or compare is rejected, since the row being repositioned
	 * could otherwise be removed or moved underneath the update.
	 */
	update(id: string, callback: (item: T) => void): 0 | 1 | 2 {
		this.enterOperation()
		try {
			const item = this.byId.get(id)
			if (!item) return 0

			const oldKey = this.spec.key(item)
			const snapshot = snapshotValue(item)
			const restore = () => restoreSnapshot(snapshot)

			try {
				callback(item)
				if (this.byId.get(id) !== item) {
					throw new Error(`update of "${id}" must not remove or replace the item reentrantly`)
				}

				if (this.idGetter(item) !== id) {
					throw new Error(`update must not change the id of "${id}"`)
				}

				const newKey = this.spec.key(item)
				const keyOwner = this.idByKey.get(newKey)
				if (keyOwner !== undefined && keyOwner !== id) {
					throw new Error(`duplicate key "${newKey}" for ids "${keyOwner}" and "${id}"`)
				}

				if (newKey === oldKey) return 1
				// Find the destination while the old row is still indexed,
				// searching the other rows only: if compare rejects the new key,
				// nothing has been removed yet and restoring the fields leaves
				// the collection exactly as it was.
				const oldIndex = this.items.indexOf(item)
				if (oldIndex < 0) {
					throw new Error(`update of "${id}" must not remove or replace the item reentrantly`)
				}

				const destination = this.insertionIndex(newKey, oldIndex)
				this.items.splice(oldIndex, 1)
				this.items.splice(destination, 0, item)
				if (this.idByKey.get(oldKey) === id) this.idByKey.delete(oldKey)
				this.idByKey.set(newKey, id)
				return 2
			} catch (error) {
				restore()
				throw error
			}
		} finally {
			this.exitOperation()
		}
	}

	/** remove the item with the given id; returns whether one was present */
	deleteById(id: string, assertPresent = false): boolean {
		this.enterOperation()
		try {
			return this.deleteByIdInternal(id, assertPresent)
		} finally {
			this.exitOperation()
		}
	}

	/** remove the given item, matched by id */
	delete(item: T): boolean {
		this.enterOperation()
		try {
			return this.deleteByIdInternal(this.idGetter(item), false)
		} finally {
			this.exitOperation()
		}
	}

	private deleteByIdInternal(id: string, assertPresent: boolean): boolean {
		if (!this.byId.has(id)) {
			if (assertPresent) throw new Error(`no item with id "${id}"`)
			return false
		}

		this.removeById(id)
		return true
	}

	private enterOperation(): void {
		if (this.operationInProgress) {
			throw new Error('KeyedDB does not allow reentrant mutation during an operation')
		}

		this.operationInProgress = true
	}

	private exitOperation(): void {
		this.operationInProgress = false
	}

	/**
	 * The index `key` belongs at once the row at `excludeIndex` is removed,
	 * searching the other rows only so a throwing compare leaves every row
	 * where it was. Binary search for the first position whose key sorts
	 * after `key`.
	 */
	private insertionIndex(key: string, excludeIndex = -1): number {
		let low = 0
		let high = this.items.length - (excludeIndex >= 0 ? 1 : 0)
		while (low < high) {
			const mid = (low + high) >> 1
			const other = this.items[excludeIndex >= 0 && mid >= excludeIndex ? mid + 1 : mid]!
			if (this.spec.compare(this.spec.key(other), key) <= 0) {
				low = mid + 1
			} else {
				high = mid
			}
		}

		return low
	}

	private insert(item: T, id = this.idGetter(item), key = this.spec.key(item)): void {
		const index = this.insertionIndex(key)
		this.items.splice(index, 0, item)
		this.byId.set(id, item)
		this.idByKey.set(key, id)
	}

	private removeById(id: string): void {
		const item = this.byId.get(id)
		if (!item) return
		const index = this.items.indexOf(item)
		if (index >= 0) this.items.splice(index, 1)
		this.byId.delete(id)
		// Release the sort key by owner, never by re-deriving it from the
		// item: the item may already carry a newer key than the indexed
		// one, and derivation can throw, which after the row is gone would
		// leave the key reserved for an id that no longer exists.
		for (const [indexedKey, owner] of this.idByKey) {
			if (owner === id) this.idByKey.delete(indexedKey)
		}
	}
}
