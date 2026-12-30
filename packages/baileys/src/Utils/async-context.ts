import { AsyncLocalStorage } from 'async_hooks'

/**
 * Runs a function outside of any key store transaction. A timer started in one would keep everything the transaction
 * read and wrote in memory for as long as it runs.
 */
export const runOutsideContext = AsyncLocalStorage.snapshot()

/** Each store can leave its own finished transaction without disturbing the app's other async contexts. */
export const transactionContexts = new WeakMap<
	object,
	() => { saving?: Promise<void>; outside: <T>(work: () => T) => T } | undefined
>()

export const sealedTransaction = (keys: object) => transactionContexts.get(keys)?.()

export const runAfterTransaction = <R>(keys: object, work: () => Promise<R>): Promise<R> => {
	const previous = sealedTransaction(keys)
	if (!previous) return work()
	const run = () => previous.outside(work)
	return previous.saving ? previous.saving.then(run, run) : run()
}

/**
 * A new job must leave the old transaction before its first read. Otherwise its own
 * transactions commit while its direct writes are discarded with the old work.
 */
export const afterTransaction =
	<A extends unknown[], R>(keys: object, work: (...args: A) => Promise<R>) =>
	(...args: A): Promise<R> => {
		const previous = sealedTransaction(keys)
		if (!previous) return work(...args)
		const run = () => previous.outside(() => work(...args))
		return previous.saving ? previous.saving.then(run, run) : run()
	}

/**
 * Returns a function that runs others in the context of this moment. Baileys takes one before a transaction and sends
 * the events of the transaction with it. What a listener starts, such as a queue, can go on for longer than the
 * transaction. As a part of it, its later changes to the keys would be dropped.
 */
export const captureContext = () => AsyncLocalStorage.snapshot()

/**
 * A single AsyncLocalStorage shared by all stores, holding each store's transaction
 * context keyed by store. On Node versions where AsyncLocalStorage is built on
 * async_hooks, an instance that has run once stays registered for the life of
 * the process, so creating one per socket made every later async operation
 * pay for every socket ever created.
 */
export const sharedTxStorage = new AsyncLocalStorage<Map<object, unknown>>()

/** What the transactions of a key store are under in the shared storage. */
export const transactionOwners = new WeakMap<object, object>()

/**
 * Runs a function outside of the transactions of one key store, but with everything else the caller has in its context.
 *
 * @param keys - what `addTransactionCapability()` returned
 */
export const outsideTransactions = <T>(keys: object, work: () => T): T => {
	const owner = transactionOwners.get(keys)
	const contexts = sharedTxStorage.getStore()
	if (!owner || !contexts?.has(owner)) return work()
	const others = new Map(contexts)
	others.delete(owner)
	return sharedTxStorage.run(others, work)
}
