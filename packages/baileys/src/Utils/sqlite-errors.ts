import { delay } from './generics'

/**
 * Whether SQLite gave one of these primary result codes, also as one of their extended codes such as
 * `SQLITE_BUSY_SNAPSHOT`. Only `node:sqlite` has the number, in `errcode`. The other drivers have the name in `code`.
 */
export const hasSqliteCode = (error: unknown, codes: Record<string, number>): boolean => {
	const { errcode, code } = (error ?? {}) as { errcode?: unknown; code?: unknown }
	return Object.entries(codes).some(([name, number]) =>
		typeof errcode === 'number' ? (errcode & 0xff) === number : String(code).startsWith(name)
	)
}

/** Primary code for another connection holding a lock. `SQLITE_LOCKED` (6) is our own connection and must fail at once. */
const SQLITE_BUSY = { SQLITE_BUSY: 5 }

/** How long SQLite stores wait asynchronously without blocking the event loop when another process holds a lock. */
export const SQLITE_BUSY_WAIT_MS = 5_000

/** Initial delay between non-blocking `SQLITE_BUSY` retries. */
export const SQLITE_BUSY_INITIAL_DELAY_MS = 2

/** Maximum delay between non-blocking `SQLITE_BUSY` retries when backing off. */
export const SQLITE_BUSY_MAX_DELAY_MS = 50

/** Whether SQLite returned `SQLITE_BUSY` (primary code 5, including extended codes), excluding `SQLITE_LOCKED`. */
export const isSqliteBusy = (error: unknown): boolean => hasSqliteCode(error, SQLITE_BUSY)

/** Whether SQLite returned `SQLITE_BUSY_SNAPSHOT` (517), which requires rolling back and restarting the transaction. */
export const isSqliteBusySnapshot = (error: unknown): boolean => {
	const { errcode, errno, code } = (error ?? {}) as { errcode?: unknown; errno?: unknown; code?: unknown }
	return errcode === 517 || errno === 517 || code === 'SQLITE_BUSY_SNAPSHOT'
}

/** Options for {@link retrySqliteBusyAsync} and {@link runWithSqliteBusyRetry}. */
export interface SqliteBusyRetryOptions {
	/** Total time budget for retries in milliseconds. Defaults to {@link SQLITE_BUSY_WAIT_MS}. */
	maxWaitMs?: number
	/** First wait before retrying in milliseconds. Defaults to {@link SQLITE_BUSY_INITIAL_DELAY_MS}. */
	initialDelayMs?: number
	/** Upper bound on wait growth in milliseconds. Defaults to {@link SQLITE_BUSY_MAX_DELAY_MS}. */
	maxDelayMs?: number
	/** Predicate for retryable errors. Defaults to {@link isSqliteBusy}. */
	isRetryable?: (error: unknown) => boolean
	/** Hook run before each retry (for example to fail fast if the handle closed). */
	beforeRetry?: () => void
}

/** Continues retrying `work` asynchronously after its first retryable `SQLITE_BUSY` failure. */
export const retrySqliteBusyAsync = async <T>(
	work: () => T,
	firstError: unknown,
	opts?: SqliteBusyRetryOptions
): Promise<T> => {
	const maxWaitMs = opts?.maxWaitMs ?? SQLITE_BUSY_WAIT_MS
	const maxDelayMs = opts?.maxDelayMs ?? SQLITE_BUSY_MAX_DELAY_MS
	const isRetryable = opts?.isRetryable ?? isSqliteBusy
	const beforeRetry = opts?.beforeRetry
	const deadline = performance.now() + maxWaitMs
	let pause = opts?.initialDelayMs ?? SQLITE_BUSY_INITIAL_DELAY_MS
	let lastError = firstError
	while (true) {
		const remaining = deadline - performance.now()
		if (remaining <= 0) throw lastError
		await delay(Math.ceil(Math.min(pause, remaining)))
		pause = Math.min(maxDelayMs, pause * 2)
		beforeRetry?.()
		try {
			return work()
		} catch (error) {
			if (!isRetryable(error)) throw error
			lastError = error
		}
	}
}

/** Runs `work` synchronously on the uncontended path; retries asynchronously on `SQLITE_BUSY` when `maxWaitMs > 0`. */
export const runWithSqliteBusyRetry = <T>(work: () => T, opts?: SqliteBusyRetryOptions): T | Promise<T> => {
	try {
		return work()
	} catch (error) {
		const maxWaitMs = opts?.maxWaitMs ?? SQLITE_BUSY_WAIT_MS
		const isRetryable = opts?.isRetryable ?? isSqliteBusy
		if (maxWaitMs <= 0 || !isRetryable(error)) throw error
		return retrySqliteBusyAsync(work, error, opts)
	}
}
