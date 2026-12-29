import { setImmediate } from 'node:timers'
import { runOutsideContext } from './async-context'

/** After this much time, sockets and timers get their turn. A handshake that has begun is not interrupted. */
const PASS_MS = 8
/** Together they take about 3 ms on a fast machine. Those that start together haven't used any time yet, so they are counted. */
const PER_PASS = 4

type Waiting = { left: number; connection?: object; start: () => void }
/** What waits for a later pass of the event loop, in the order it came */
const waiting = new Set<Waiting>()
/** When the first handshake in this pass started. Unset while there is none. */
let passStart: number | undefined
let started = 0

const startNext = () => {
	let next: Waiting | undefined
	for (const one of waiting) {
		if (!next || one.left < next.left) next = one
	}

	if (!next) return
	waiting.delete(next)
	started++
	next.start()
}

const startPass = () => {
	passStart = performance.now()
	started = 0
	// or the key store transaction of the first one would stay in memory for as long as others follow
	runOutsideContext(() =>
		setImmediate(() => {
			passStart = undefined
			if (!waiting.size) return
			startPass()
			for (let i = 0; i < PER_PASS; i++) startNext()
		})
	)
}

/**
 * Wait for this before setting up a session. That is long calculation without a pause, and a message to a large group
 * needs hundreds of them. After a few, the event loop goes on first (WAWebManageE2ESessionsJob does so after each one).
 * All connections in the process share the turns.
 *
 * Whoever has the least left to do goes first, and of those the first that came. So a small group doesn't wait for big
 * ones. And when hundreds of connections write to a new group at once, messages that have their keys are finished one
 * after the other, as everything they have read and prepared stays in memory until they are out. How many wait for an
 * answer of the server isn't limited.
 *
 * A turn is only the permission to start and nothing has to give it back, so a failure, a slow store or a server that
 * doesn't answer doesn't hold up the others.
 *
 * @param left - how many handshakes there are, this one included
 * @param connection - whose handshake it is, for `endHandshakeTurns`
 */
export const takeHandshakeTurn = async (left = 1, connection?: object) => {
	if (passStart === undefined) startPass()
	if (!waiting.size && started < PER_PASS && performance.now() - passStart! < PASS_MS) {
		started++
		return
	}

	await new Promise<void>(start => waiting.add({ left, connection, start }))
}

/** Ends the waiting for everything of this connection. It must not set up sessions any more. */
export const endHandshakeTurns = (connection: object) => {
	for (const one of waiting) {
		if (one.connection !== connection) continue
		waiting.delete(one)
		one.start()
	}
}

/**
 * Like {@link takeHandshakeTurn}, and takes the turns that are left in this pass as well when nobody waits for them.
 *
 * @param wanted - how many handshakes there are
 * @param nextTurn - reserves the first turn and checks the connection before any more turns are taken
 * @returns how many of them may start now, at least one
 */
export const takeHandshakeTurns = async (
	wanted: number,
	nextTurn: (left: number) => Promise<void> = takeHandshakeTurn
) => {
	await nextTurn(wanted)
	const more = waiting.size ? 0 : Math.max(0, Math.min(wanted - 1, PER_PASS - started))
	started += more
	return 1 + more
}
