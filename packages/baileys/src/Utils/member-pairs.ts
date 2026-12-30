import type { SignalDataSet, SignalKeyStore } from '../Types'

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

/** The records of transactions that move sessions to a LID. A watch leaves them out, as nothing stays under the number. */
export const sessionMoves = new WeakSet<readonly object[]>()

const sessionWatches = new WeakMap<SignalKeyStore, SessionWatch>()

export const withSessionWatch = (keys: SignalKeyStore, watch: SessionWatch) => void sessionWatches.set(keys, watch)

/** Only for a store that `addTransactionCapability` made. */
export const watchSessions = (keys: SignalKeyStore, work: () => Promise<void>) => sessionWatches.get(keys)!(work)

/** Only the outermost transaction can publish a pair or confirm that a session moved. */
export type MappingTransaction = {
	sealed: boolean
	mutations: Pick<SignalDataSet, 'lid-mapping'>
	onEnd?: ((committed: boolean, saveFailed: boolean) => void)[]
}

export const mappingTransactions = new WeakMap<SignalKeyStore, () => MappingTransaction | undefined>()
export const onRollback = (keys: SignalKeyStore, undo: () => void) => {
	const tx = mappingTransactions.get(keys)?.()
	if (!tx) return
	if (tx.sealed) undo()
	else
		(tx.onEnd ??= []).push(committed => {
			if (!committed) undo()
		})
}
