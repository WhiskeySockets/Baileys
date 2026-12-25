import { AsyncLocalStorage } from 'async_hooks'

/**
 * Runs a function outside of any key store transaction. A timer started in one would keep everything the transaction
 * read and wrote in memory for as long as it runs.
 */
export const runOutsideContext = AsyncLocalStorage.snapshot()
