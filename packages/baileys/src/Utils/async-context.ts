import { AsyncLocalStorage } from 'async_hooks'

/**
 * Runs a function outside of any key store transaction. A timer started in one would keep everything the transaction
 * read and wrote in memory for as long as it runs.
 */
export const runOutsideContext = AsyncLocalStorage.snapshot()

/**
 * A single AsyncLocalStorage shared by all stores, holding each store's transaction
 * context keyed by store. On Node versions where AsyncLocalStorage is built on
 * async_hooks, an instance that has run once stays registered for the life of
 * the process, so creating one per socket made every later async operation
 * pay for every socket ever created.
 */
export const sharedTxStorage = new AsyncLocalStorage<Map<object, unknown> | undefined>()

/**
 * Runs a function outside of any key store transaction, but with everything else the caller has in its context. The
 * code of an app goes on after the transaction is over, and what it changed would be ignored then.
 */
export const outsideTransactions = <T>(work: () => T): T =>
	sharedTxStorage.getStore() ? sharedTxStorage.run(undefined, work) : work()
