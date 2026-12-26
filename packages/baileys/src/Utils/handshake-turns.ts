import { setImmediate } from 'node:timers'
import { runOutsideContext } from './async-context'

/** After this much time, sockets and timers get their turn. A handshake that has begun is not interrupted. */
const PASS_MS = 8
/** Together they take about 3 ms on a fast machine. Those that start together haven't used any time yet, so they are counted. */
const PER_PASS = 4

/** What waits for a later pass of the event loop, in the order it came */
const waiting: (() => void)[] = []
/** When the first handshake in this pass started. Unset while there is none. */
let passStart: number | undefined
let started = 0

const startPass = () => {
	passStart = performance.now()
	started = 0
	// or the key store transaction of the first one would stay in memory for as long as others follow
	runOutsideContext(() =>
		setImmediate(() => {
			passStart = undefined
			if (!waiting.length) return
			startPass()
			for (const start of waiting.splice(0, PER_PASS)) {
				started++
				start()
			}
		})
	)
}

/**
 * Wait for this before setting up a session. That is long calculation without a pause, and a message to a large group
 * needs hundreds of them. After a few, the event loop goes on first (WAWebManageE2ESessionsJob does so after each one).
 * All connections in the process share the turns, first come, first served.
 *
 * A turn is only the permission to start and nothing has to give it back, so a failure or a slow store doesn't hold up
 * the others.
 */
export const takeHandshakeTurn = async () => {
	if (passStart === undefined) startPass()
	if (!waiting.length && started < PER_PASS && performance.now() - passStart! < PASS_MS) {
		started++
		return
	}

	await new Promise<void>(start => waiting.push(start))
}

/**
 * Like {@link takeHandshakeTurn}, and takes the turns that are left in this pass as well when nobody waits for them.
 *
 * @param wanted - how many handshakes there are
 * @returns how many of them may start now, at least one
 */
export const takeHandshakeTurns = async (wanted: number) => {
	await takeHandshakeTurn()
	const more = waiting.length ? 0 : Math.max(0, Math.min(wanted - 1, PER_PASS - started))
	started += more
	return 1 + more
}
