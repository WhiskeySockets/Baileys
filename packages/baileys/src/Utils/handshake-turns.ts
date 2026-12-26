import { setImmediate } from 'node:timers'
import { runOutsideContext } from './async-context'

// these two stay real when an app fakes its timers
const { nextTick } = process

/** After this much work, sockets and timers get their turn. A handshake that has begun is not interrupted. */
const PASS_MS = 8
/** In a busy process handshakes get as much time as everything else took since their last pass, but never more than this. */
const MAX_PASS_MS = 32
/** So many handshakes of one connection share a turn. What follows from them can then be done together, which costs less. */
const PER_TURN = 4
/** So many messages may wait for their turn with their records read, which is about 14 kB each. */
const MAX_OPEN = 64

/** what waits, by connection. The first connection is the next one to get a turn. */
const waiting = new Map<object, (() => void)[]>()
/** connections that are over. What they still have to do doesn't wait, so it is done before the next one begins. */
const ended = new WeakSet<object>()
/** when the first turn in this pass of the event loop started. Unset while there are none. */
let passStart: number | undefined
/** how long this pass may take */
let passMs = PASS_MS
/** when the last pass used up its time. Unset when nothing had to wait for the next one. */
let passEnd: number | undefined
/** whose turn is running */
let turnOf: object | undefined
/** handshakes of this turn that were let through before their records were read, and have not begun */
let given = 0
/** how many more this turn has room for */
let left = 0
/** messages in work that can start a session */
let open = 0
/** the same by connection, with those that wait for one of them to finish */
const rooms = new Map<object, { open: number; waiting: (() => void)[] }>()

const startPass = () => {
	passStart = performance.now()
	passMs = passEnd === undefined ? PASS_MS : Math.min(Math.max(passStart - passEnd, PASS_MS), MAX_PASS_MS)
	passEnd = undefined
	// or the transaction of the first handshake would stay in memory for as long as others keep coming
	runOutsideContext(() =>
		setImmediate(() => {
			passStart = undefined
			if (!waiting.size) {
				passEnd = undefined
				return
			}

			startPass()
			startNextTurn()
		})
	)
}

const hasTimeLeft = (now = performance.now()) => passStart !== undefined && now - passStart < passMs

/** The turn lasts until everything is done that needs no I/O, whether it works or fails. */
const startTurn = (connection: object, handshakes: number) => {
	turnOf = connection
	given = 0
	left = PER_TURN - handshakes
	void Promise.resolve().then(() =>
		nextTick(() => {
			turnOf = undefined
			if (!waiting.size) return
			const now = performance.now()
			if (hasTimeLeft(now)) startNextTurn()
			else passEnd = now
		})
	)
}

const startNextTurn = () => {
	for (const [connection, starts] of waiting) {
		waiting.delete(connection)
		const turn = starts.splice(0, PER_TURN)
		// to the end of the line, however much this connection still has
		if (starts.length) waiting.set(connection, starts)
		startTurn(connection, turn.length)
		for (const start of turn) start()
		return
	}
}

const takeTurn = async (connection: object) => {
	if (ended.has(connection)) return
	if (turnOf === connection && left) {
		left--
		return
	}

	if (passStart === undefined) startPass()
	if (!waiting.size && !turnOf && hasTimeLeft()) {
		startTurn(connection, 1)
		return
	}

	await new Promise<void>(start => {
		const starts = waiting.get(connection)
		if (starts) starts.push(start)
		else waiting.set(connection, [start])
	})
}

/**
 * Setting up a session, and decrypting the message that starts one, is long work without a pause, and many of them can
 * come at once. This gives them turns, for all connections in the process: one after the other, and only a few for one
 * connection, so a large group doesn't hold up the others. After {@link PASS_MS} the event loop goes on first.
 *
 * A turn is only the permission to start. Nothing has to give it back, so a failure or a slow store can't hold up the
 * others, and it is safe to wait here while holding locks.
 *
 * @param connection - the key store of the socket
 */
export const takeHandshakeTurn = async (connection: object) => {
	await takeTurn(connection)
	if (turnOf === connection) given++
}

/**
 * Called right before the calculation. A turn that was taken before the records were read is used for it, unless
 * reading them took I/O: by now others may be running, so it needs another one.
 */
export const beginHandshake = async (connection: object) => {
	if (turnOf === connection && given) given--
	else await takeTurn(connection)
}

/**
 * For a message that can start a session. Whether it does is only known once its records are read, so it waits for its
 * turn with them in memory. While {@link MAX_OPEN} are in work, a connection reads no more than what fits into one turn,
 * and takes the turn first. It only waits for messages of its own, so a store that hangs holds up no other connection.
 *
 * @param decrypt - looks up the address itself, because the LID of a phone number can become known while this waits
 */
export const withHandshakeRoom = async <T>(connection: object, decrypt: () => Promise<T>) => {
	const room = rooms.get(connection) ?? { open: 0, waiting: [] }
	if (!room.open) rooms.set(connection, room)
	// one that waits is counted by the one that lets it go on
	if (open < MAX_OPEN || room.open < PER_TURN || ended.has(connection)) room.open++
	else await new Promise<void>(start => room.waiting.push(start))
	if (open >= MAX_OPEN) await takeHandshakeTurn(connection)
	open++
	try {
		return await decrypt()
	} finally {
		open--
		const next = room.waiting.shift()
		if (next) next()
		else if (!--room.open) rooms.delete(connection)
	}
}

/** The connection is over: what it still has waiting starts now, and nothing of it waits until {@link resumeHandshakeTurns}. */
export const endHandshakeTurns = (connection: object) => {
	ended.add(connection)
	const starts = waiting.get(connection) ?? []
	waiting.delete(connection)
	const room = rooms.get(connection)
	if (room) {
		room.open += room.waiting.length
		starts.push(...room.waiting.splice(0))
	}

	for (const start of starts) start()
}

/** The socket has a connection again. */
export const resumeHandshakeTurns = (connection: object) => {
	ended.delete(connection)
}
