import { setImmediate } from 'node:timers'

/** Goes on in the next pass of the event loop. The function of `node:timers` stays real when an app fakes its timers. */
export const nextPass = () => new Promise<void>(resolve => setImmediate(resolve))

/** Such a pass of the event loop had next to nothing to do. */
const IDLE_MS = 1
/** In a busy process, a turn starts once the share of the time has added up to this. */
const LEAST_MS = 5
/** Turns only take longer than this in one pass if everything else takes even longer. */
const MOST_MS = 50

const waiting: { start: () => void; since: number }[] = []
let isWatching = false
let endedAt = 0

/**
 * Lets work that can wait take turns, for all sockets in the process, so that what reaches many of them at the same time
 * doesn't block the event loop. As long as the process has nothing else to do, one piece starts in each pass of the event
 * loop. Otherwise this work gets a share of the time: at first a tenth of what everything else has used, and more the
 * longer the oldest has waited, up to as much as everything else.
 *
 * @param since - when the work came. Without it, somebody waits for the work, so it goes first and gets the full share.
 */
export const takeTurn = (since = -Infinity) =>
	new Promise<void>(start => {
		const first = since === -Infinity ? waiting.findIndex(other => other.since > since) : -1
		waiting.splice(first < 0 ? waiting.length : first, 0, { start, since })
		watch()
	})

const watch = () => {
	if (isWatching || !waiting.length) return
	isWatching = true
	const before = performance.now()
	setImmediate(() => {
		const now = performance.now()
		const oldest = waiting.reduce((oldest, { since }) => Math.min(oldest, since), now)
		const share = Math.min(0.1 + (now - oldest) / 5_000, 1)
		const others = now - Math.max(oldest, endedAt)
		const ms = Math.min(others * share, Math.max(MOST_MS, others / 4))
		if (ms >= LEAST_MS || now - before < IDLE_MS) startNext(now + ms)
		else end()
	})
}

const startNext = (until: number) => {
	waiting.shift()!.start()
	// runs after everything that this piece does without waiting for I/O
	queueMicrotask(() =>
		process.nextTick(() => {
			endedAt = performance.now()
			if (waiting.length && endedAt < until) startNext(until)
			else end()
		})
	)
}

const end = () => {
	isWatching = false
	watch()
}
