import { makeLibSignalRepository } from '../../Signal/libsignal'
import type { LIDMapping, SignalAuthState, SignalRepositoryWithLIDStore } from '../../Types'
import type { ILogger } from '../../Utils/logger'

/** Same shape as `SocketConfig['makeSignalRepository']`. */
export type SignalRepositoryFactory = (
	auth: SignalAuthState,
	logger: ILogger,
	pnToLIDFunc?: (jids: string[]) => Promise<LIDMapping[] | undefined>
) => SignalRepositoryWithLIDStore

export type SignalRepositoryImplementation = {
	name: string
	make: SignalRepositoryFactory
}

/**
 * Every Signal repository implementation the migration matrix runs against.
 * A new engine (the WASM repository from #2067, for example) is added here
 * and then gets the whole matrix for free.
 */
export const SIGNAL_REPOSITORIES: SignalRepositoryImplementation[] = [
	{ name: 'libsignal-js', make: makeLibSignalRepository }
]

/**
 * `MIGRATION_SIGNAL_REPOSITORY=name[,name]` limits the run to some
 * implementations; unset runs all of them.
 */
export const selectedSignalRepositories = (): SignalRepositoryImplementation[] => {
	const wanted = process.env.MIGRATION_SIGNAL_REPOSITORY?.split(',')
		.map(s => s.trim())
		.filter(Boolean)
	if (!wanted?.length) return SIGNAL_REPOSITORIES
	const unknown = wanted.filter(name => !SIGNAL_REPOSITORIES.some(impl => impl.name === name))
	if (unknown.length) {
		throw new Error(`unknown MIGRATION_SIGNAL_REPOSITORY: ${unknown.join(', ')}`)
	}

	return SIGNAL_REPOSITORIES.filter(impl => wanted.includes(impl.name))
}
