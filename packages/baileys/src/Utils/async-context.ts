import { AsyncLocalStorage } from 'async_hooks'

/**
 * Runs a function outside of any key store transaction. A timer started in one would keep everything the transaction
 * read and wrote in memory for as long as it runs.
 */
export const runOutsideContext = AsyncLocalStorage.snapshot()

/**
 * Returns a function that runs others in the context of this moment. Baileys takes one before a transaction and sends
 * the events of the transaction with it. What a listener starts, such as a queue, can go on for longer than the
 * transaction. As a part of it, its later changes to the keys would be dropped.
 */
export const captureContext = () => AsyncLocalStorage.snapshot()
