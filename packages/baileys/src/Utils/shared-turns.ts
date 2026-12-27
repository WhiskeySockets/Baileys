/**
 * How long the accounts in front of the line may work in one turn of the event loop. The last one can overrun this.
 * With shorter turns, catching up with many accounts took longer, and the longest block of the event loop was the same
 */
const TURN_MS = 20

// Taken now: all connections depend on this, so an app that fakes its timers in between must not stop the line
const { setImmediate } = globalThis

const waiting: (() => void)[] = []
let isServing = false
let turnStartedAt: number | undefined

const serveOne = () => {
	turnStartedAt ??= performance.now()
	if (performance.now() - turnStartedAt < TURN_MS) waiting.shift()?.()
}

const serveTurn = () => {
	if (!waiting.length) {
		isServing = false
		return
	}

	turnStartedAt = undefined
	// a callback for each, as what an account does in promises is over before the next callback looks at the clock
	for (let i = waiting.length; i > 0; i--) setImmediate(serveOne)
	setImmediate(startServing)
}

/** After a socket read, a single `setImmediate` runs before timers and other sockets, so a turn begins after two */
const startServing = () => {
	isServing = true
	setImmediate(serveTurn)
}

/**
 * Waits for the next turn of an account. All connections of the process wait in one line, and those in front share a
 * few milliseconds before the event loop goes on. If each connection paused on its own, all of them would go on in the
 * same turn, and hundreds of short steps would hold up the process like one long step.
 */
export const sharedTurn = () =>
	new Promise<void>(resolve => {
		waiting.push(resolve)
		if (!isServing) startServing()
	})

/** For the start of such work: nothing to wait for if no other connection is at it, a place in the line otherwise */
export const firstSharedTurn = (): Promise<void> | undefined => {
	if (isServing) return sharedTurn()
	startServing()
	return undefined
}
