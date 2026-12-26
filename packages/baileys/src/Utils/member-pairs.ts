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
