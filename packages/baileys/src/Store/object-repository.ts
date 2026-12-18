/**
 * A small id-keyed repository for entities that arrive and change by id,
 * such as labels. Entities are copied on the way in so later mutation of the
 * caller's object does not rewrite what is stored.
 */
export class ObjectRepository<T extends object> {
	private readonly entityMap: Map<string, T>

	constructor(entities: Record<string, T> = {}) {
		this.entityMap = new Map()
		for (const [id, entity] of Object.entries(entities)) {
			this.upsertById(id, entity)
		}
	}

	findById(id: string): T | undefined {
		return this.entityMap.get(id)
	}

	findAll(): T[] {
		return [...this.entityMap.values()]
	}

	upsertById(id: string, entity: T): void {
		this.entityMap.set(id, { ...entity })
	}

	/** remove the entity with the given id; returns whether one was present */
	deleteById(id: string): boolean {
		return this.entityMap.delete(id)
	}

	count(): number {
		return this.entityMap.size
	}

	clear(): void {
		this.entityMap.clear()
	}

	toJSON(): T[] {
		return this.findAll()
	}
}
