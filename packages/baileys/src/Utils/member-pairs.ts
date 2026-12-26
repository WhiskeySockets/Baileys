import type { SignalKeyStore } from '../Types'

export type Member = { pnUser: string; lidUser: string }
// On success return the PNs that were already stored. An undefined result
// means nothing was written and the caller must use the normal store path.
type Insert = (members: readonly Member[]) => Promise<Set<string> | undefined>

// Keep the shortcut private. A wrapped or overridden store must see normal
// get/set calls, even when it copied all the properties of a built-in store.
const inserts = new WeakMap<
	SignalKeyStore,
	{ get: SignalKeyStore['get']; set: SignalKeyStore['set']; insert: Insert }
>()

export function withMemberInsert<T extends SignalKeyStore>(keys: T, insert: Insert): T {
	inserts.set(keys, { get: keys.get, set: keys.set, insert })
	return keys
}

export const memberInsert = (keys: SignalKeyStore) => {
	const saved = inserts.get(keys)
	if (saved?.get === keys.get && saved.set === keys.set) return saved.insert
}

/** Runs work, and gives the users whose sessions a transaction may have changed in the meantime. */
type SessionWatch = (work: () => Promise<void>) => Promise<Set<string>>

const sessionWatches = new WeakMap<SignalKeyStore, SessionWatch>()

export const withSessionWatch = (keys: SignalKeyStore, watch: SessionWatch) => void sessionWatches.set(keys, watch)

/** Only for a store that `addTransactionCapability` made. */
export const watchSessions = (keys: SignalKeyStore, work: () => Promise<void>) => sessionWatches.get(keys)!(work)

/** Gives the list of what runs at the end of the current outermost transaction, once it is saved or undone. */
export const afterTransaction = new WeakMap<SignalKeyStore, () => ((isCommitted: boolean) => void)[]>()
