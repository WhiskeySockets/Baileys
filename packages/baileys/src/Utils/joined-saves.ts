import { AsyncLocalStorage } from 'async_hooks'
import type { SignalDataSet, SignalKeyStore } from '../Types'

type Waiting = { change: SignalDataSet; resolve: () => void; reject: (error: unknown) => void }

const joinable = new WeakSet<SignalKeyStore>()

/** The changes that wait to be saved, by key store. One for all sockets, as each instance can slow down every promise. */
const current = new AsyncLocalStorage<Map<SignalKeyStore, Waiting[]>>()

/**
 * Marks a key store that saves everything one `set()` gets or nothing, and takes less time for one `set()` with several
 * records than for several with one. Other stores may save one record after another, so joining would slow them down.
 *
 * @param store - the key store
 * @param inner - the key store that `store` passes its changes on to, if any. Then this one decides
 * @returns `store` itself. A copy of it, or a wrapper around it, isn't marked
 */
export const canJoinSaves = <T extends SignalKeyStore>(store: T, inner?: SignalKeyStore): T => {
	if (!inner || joinable.has(inner)) joinable.add(store)
	return store
}

/**
 * Runs `work`, and saves the changes that its transactions make at the same moment together, such as the sessions of
 * all devices a message is encrypted for. See {@link save}.
 */
export const joinSaves = <T>(work: () => Promise<T>): Promise<T> => current.run(new Map(), work)

const saveTogether = async (store: SignalKeyStore, group: Waiting[]) => {
	if (group.length > 1) {
		const joined: Record<string, object> = {}
		for (const { change } of group) {
			for (const [type, records] of Object.entries(change)) joined[type] = Object.assign(joined[type] ?? {}, records)
		}

		try {
			await store.set(joined)
			for (const { resolve } of group) resolve()
			return
		} catch {
			// saved one by one below, so that an error only reaches the change it belongs to
		}
	}

	for (const { change, resolve, reject } of group) (async () => store.set(change))().then(resolve, reject)
}

/**
 * Saves the changes of a transaction, inside {@link joinSaves} together with others of the same moment if the key store
 * is marked. The moment ends when no promise is left that can go on at once, so nothing waits for a timer or the network.
 *
 * @returns a promise that ends once this change is saved, or can't be
 */
export const save = (store: SignalKeyStore, change: SignalDataSet): ReturnType<SignalKeyStore['set']> => {
	const groups = joinable.has(store) ? current.getStore() : undefined
	if (!groups) return store.set(change)

	return new Promise<void>((resolve, reject) => {
		const group = groups.get(store)
		if (group) {
			group.push({ change, resolve, reject })
			return
		}

		const started: Waiting[] = [{ change, resolve, reject }]
		groups.set(store, started)
		process.nextTick(() => {
			groups.delete(store)
			void saveTogether(store, started)
		})
	})
}
