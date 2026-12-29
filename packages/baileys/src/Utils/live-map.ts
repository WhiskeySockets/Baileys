/**
 * A map of what is going on right now, such as locks and requests that wait for an answer. Things come and go all the time,
 * and it is often empty; then it lets go of its `Map`.
 *
 * One `Map` for all of them would make a new table every few changes, and in V8 the old table points to the new one. Once
 * a table is in the old generation, all later ones, and the keys and values that were in them, outlive every minor
 * collection. They only go with the next major one, which can be a long time and a lot of memory later.
 *
 * Unlike with a `Map`, copy the entries before going through them if any can be added or taken out meanwhile: an iterator
 * stays with the table it began with, so it can still give an entry that has left and miss one that came later.
 */
export class LiveMap<K, V> {
	private map: Map<K, V> | undefined

	get size() {
		return this.map?.size ?? 0
	}

	get(key: K) {
		return this.map?.get(key)
	}

	has(key: K) {
		return !!this.map?.has(key)
	}

	set(key: K, value: V) {
		;(this.map ??= new Map()).set(key, value)
	}

	delete(key: K) {
		const { map } = this
		if (!map?.has(key)) return false
		if (map.size === 1) this.map = undefined
		else map.delete(key)
		return true
	}

	clear() {
		this.map = undefined
	}

	keys(): Iterable<K> {
		return this.map?.keys() ?? []
	}

	values(): Iterable<V> {
		return this.map?.values() ?? []
	}

	[Symbol.iterator](): Iterator<[K, V]> {
		return (this.map ?? [])[Symbol.iterator]()
	}
}
