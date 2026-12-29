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
