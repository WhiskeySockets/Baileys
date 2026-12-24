/**
 * What is going on right now, such as the calls that wait for an answer. Things come and go all the time, but few are in it
 * at once.
 *
 * Unlike a `Set`, it makes nothing new when they do. `LiveMap` says why that matters.
 *
 * The order isn't kept.
 */
export class LiveList<T extends { at?: number }> {
	private readonly items: T[] = []

	get size() {
		return this.items.length
	}

	add(item: T) {
		item.at = this.items.length
		this.items.push(item)
	}

	/** Does nothing if `item` isn't in it. */
	delete(item: T) {
		const { at } = item
		if (at === undefined || this.items[at] !== item) return
		const last = this.items.pop()!
		if (last !== item) {
			this.items[at] = last
			last.at = at
		}

		item.at = undefined
	}

	/** Calls `visit` with each one, which may take that one out. */
	forEach(visit: (item: T) => void) {
		for (let i = this.items.length - 1; i >= 0; i--) visit(this.items[i]!)
	}
}
