import type { SignalKeyStore } from '../Types'

/**
 * The key stores of `useSqliteAuthState` and `openSqliteAuthStore`, also behind our own cache or with transactions.
 * Their `set` saves everything it is given or nothing. A store that an app wraps isn't found here, as nobody knows what
 * it does.
 */
export const sqliteStores = new WeakSet<object>()

export const asSqliteStore = (store: SignalKeyStore): SignalKeyStore => {
	sqliteStores.add(store)
	return store
}
