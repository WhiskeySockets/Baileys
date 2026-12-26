import { setImmediate } from 'node:timers'
import { runOutsideContext } from './async-context'

// these two stay real when an app fakes its timers
const { nextTick } = process

/** After this much work, sockets and timers get their turn. A handshake that has begun is not interrupted. */
const PASS_MS = 8

/** what waits, by connection. The first connection is the next one to get a turn. */
const waiting = new Map<object, (() => void)[]>()
/** connections that are over. What they still have to do doesn't wait, so it is done before the next one begins. */
const ended = new WeakSet<object>()
/** when the first turn in this pass of the event loop started. Unset while there are none. */
let passStart: number | undefined
let isTurnRunning = false
/** whose turn is running, until its handshake begins */
let turnOf: object | undefined

const startPass = () => {
	passStart = performance.now()
	// or the transaction of the first handshake would stay in memory for as long as others keep coming
	runOutsideContext(() =>
		setImmediate(() => {
			passStart = undefined
			if (!waiting.size) return
			startPass()
			startNextTurn()
		})
	)
}

const hasTimeLeft = () => passStart !== undefined && performance.now() - passStart < PASS_MS

/** The turn lasts until everything is done that needs no I/O, whether it works or fails. */
const startTurn = (connection: object) => {
	isTurnRunning = true
	turnOf = connection
	void Promise.resolve().then(() =>
		nextTick(() => {
			isTurnRunning = false
			turnOf = undefined
			if (waiting.size && hasTimeLeft()) startNextTurn()
		})
	)
}

const startNextTurn = () => {
	for (const [connection, starts] of waiting) {
		waiting.delete(connection)
		const start = starts.shift()!
		// to the end of the line, however much this connection still has
		if (starts.length) waiting.set(connection, starts)
		startTurn(connection)
		start()
		return
	}
}

/**
 * Setting up a session, and decrypting the message that starts one, is long work without a pause, and many of them can
 * come at once. This gives them turns, for all connections in the process: one at a time, and connection by connection,
 * so a large group in one doesn't hold up the others. After {@link PASS_MS} the event loop goes on first.
 *
 * A turn is only the permission to start. Nothing has to give it back, so a failure or a slow store can't hold up the
 * others, and it is safe to wait here while holding locks.
 *
 * @param connection - the key store of the socket
 */
export const takeHandshakeTurn = async (connection: object) => {
	if (ended.has(connection)) return
	if (passStart === undefined) startPass()
	if (!waiting.size && !isTurnRunning && hasTimeLeft()) {
		startTurn(connection)
		return
	}

	await new Promise<void>(start => {
		const starts = waiting.get(connection)
		if (starts) starts.push(start)
		else waiting.set(connection, [start])
	})
}

/**
 * Called right before the calculation. A turn that was taken before the records were read is used for it, unless
 * reading them took I/O: by now others may be running, so it needs another one.
 */
export const beginHandshake = async (connection: object) => {
	if (turnOf !== connection) await takeHandshakeTurn(connection)
	// a turn is good for one handshake
	turnOf = undefined
}

/** The connection is over: what it still has waiting starts now, and nothing of it waits until {@link resumeHandshakeTurns}. */
export const endHandshakeTurns = (connection: object) => {
	ended.add(connection)
	const starts = waiting.get(connection)
	waiting.delete(connection)
	for (const start of starts ?? []) start()
}

/** The socket has a connection again. */
export const resumeHandshakeTurns = (connection: object) => {
	ended.delete(connection)
}
