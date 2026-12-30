/**
 * Waits until timers, socket reads and other connections had their turn on the event loop. After a socket read, a
 * single `setImmediate` runs before any of them, so this waits for a second one
 */
export const nextTurn = () => new Promise<void>(resolve => setImmediate(() => setImmediate(resolve)))

/** Workers already started share a turn, so this bounds how far a slice can overrun */
const DEFAULT_CONCURRENCY = 25
const DEFAULT_SLICE_MS = 10

/**
 * Like `Promise.all(items.map(worker))`, for CPU-bound workers over long lists. At most `concurrency` workers run
 * at once, and after `sliceMs` of work the event loop gets a turn, so timers and socket reads are not held up
 * until the whole list is done. Short lists finish without yielding. Results keep the order of `items`.
 */
export const mapYielding = async <T, R>(
	items: readonly T[],
	worker: (item: T) => Promise<R>,
	{ concurrency = DEFAULT_CONCURRENCY, sliceMs = DEFAULT_SLICE_MS } = {}
): Promise<R[]> => {
	const results = new Array<R>(items.length)
	let next = 0
	let sliceStart = performance.now()
	let turn: Promise<void> | undefined

	const run = async () => {
		while (next < items.length) {
			if (!turn && performance.now() - sliceStart >= Math.max(1, sliceMs)) {
				turn = new Promise<void>(resolve => {
					setImmediate(() => {
						turn = undefined
						sliceStart = performance.now()
						resolve()
					})
				})
			}

			if (turn) {
				await turn
				continue
			}

			const index = next++
			results[index] = await worker(items[index]!)
		}
	}

	await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, run))
	return results
}
