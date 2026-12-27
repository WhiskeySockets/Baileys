// not the global one, which an app's tests may replace with one that never runs
import { setImmediate } from 'node:timers'
import { runOutsideContext } from './async-context'

/** In one read, and in all reads that run at the same time. Checking them takes about 6 ms on a fast machine. */
const MAX_AT_ONCE = 250
/** The devices of a normal chat. Checking them takes too little time to need a pause. */
const FEW = 16
/** A read that takes longer than this doesn't hold up others any more */
const SLOW_READ_MS = 100

type Read = { sessions: number; startedAt: number }

const running = new Set<Read>()
/** In the order they came */
const waiting: { sessions: number; start: () => void }[] = []
let slowReadTimer: ReturnType<typeof setTimeout> | undefined

const hasRoom = (sessions: number) => {
	let total = sessions
	for (const read of running) {
		if (performance.now() - read.startedAt < SLOW_READ_MS) total += read.sessions
	}

	return total <= MAX_AT_ONCE
}

// outside the context of whoever happens to be waiting
const setSlowReadTimer = () => {
	slowReadTimer = runOutsideContext(() => setTimeout(startWaiting, SLOW_READ_MS))
}

const startWaiting = () => {
	while (waiting.length && hasRoom(waiting[0]!.sessions)) waiting.shift()!.start()

	clearTimeout(slowReadTimer)
	slowReadTimer = undefined
	if (waiting.length) setSlowReadTimer()
}

/** A longer list is read in parts, so that it is never in memory as a whole. */
export const partsToRead = <T>(items: T[]) =>
	Array.from({ length: Math.ceil(items.length / MAX_AT_ONCE) }, (_, i) =>
		items.slice(i * MAX_AT_ONCE, (i + 1) * MAX_AT_ONCE)
	)

/**
 * Wait for this before reading several sessions at once. If many connections send to large groups at the same moment,
 * their sessions would otherwise all be in memory together, and checking them would hold up everything else.
 *
 * @returns whether it had to wait, and what to call when the sessions are read and checked
 */
export const takeSessionReadTurn = async (sessions: number) => {
	const read: Read = { sessions, startedAt: performance.now() }
	const waited = waiting.length > 0 || !hasRoom(sessions)
	if (waited) {
		await new Promise<void>(resolve => {
			// counted here and not after the `await`, so that the next one that waits sees it
			const start = () => {
				read.startedAt = performance.now()
				running.add(read)
				resolve()
			}

			waiting.push({ sessions, start })
			if (!slowReadTimer) setSlowReadTimer()
		})
	} else {
		running.add(read)
	}

	const release = () => {
		running.delete(read)
		if (waiting.length) startWaiting()
	}

	const done = () => {
		if (sessions <= FEW) return release()
		// Other work goes first. Twice, because after a socket read a single `setImmediate` runs before timers and other
		// sockets. Outside the context, or a key store transaction could stay in memory for as long as others follow.
		runOutsideContext(() => setImmediate(() => setImmediate(release)))
	}

	return { waited, done }
}
