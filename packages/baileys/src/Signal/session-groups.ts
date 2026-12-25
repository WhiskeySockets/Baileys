import type { LIDMapping } from '../Types'
import type { SignalRepositoryWithLIDStore } from '../Types/Signal'

/** Moves the sessions of these contacts and saves their pairs. Returns the pairs that have to be handled one by one. */
export type SessionGroupMover = (pairs: LIDMapping[]) => Promise<LIDMapping[]>

/**
 * What moves many sessions at once, by the `migrateSession` it stands in for. A repository with its own
 * `migrateSession` isn't found here, so its function is still called for each contact.
 */
export const sessionGroupMovers = new WeakMap<
	SignalRepositoryWithLIDStore['migrateSession'],
	{ lidMapping: SignalRepositoryWithLIDStore['lidMapping']; move: SessionGroupMover }
>()
