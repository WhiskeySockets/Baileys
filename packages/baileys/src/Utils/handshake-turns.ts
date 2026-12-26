import { clearTimeout, setImmediate, setTimeout } from 'node:timers'
import { runOutsideContext } from './async-context'

// these stay real when an app fakes its timers
const { nextTick } = process

/** After this much work, sockets and timers get their turn. A handshake that has begun is not interrupted. */
const PASS_MS = 8
/** In a busy process handshakes get as much time as everything else took since their last pass, but never more than this. */
const MAX_PASS_MS = 32
/** So many handshakes of one connection share a turn. What follows from them can then be done together, which costs less. */
const PER_TURN = 4
/** While so many messages are in work, a connection has no more than one turn of them. The records of each take 14 kB. */
const MAX_OPEN = 64
/** After this long a message counts no longer: a store that hangs must not hold up other chats. */
const MAX_HOLD_MS = 3_000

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
type Room = { open: number; waiting: (() => void)[] }
/** messages in work that can start a session */
let open = 0
/** the same by connection, with those that wait */
const rooms = new Map<object, Room>()
/** the rooms somebody waits for. The first one is the next that lets one in. */
const full = new Set<Room>()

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

const enter = (room: Room) => {
	room.open++
	open++
}

const letOneIn = (room: Room) => {
	// to the end of the line, however many wait for this room
	full.delete(room)
	const start = room.waiting.shift()
	if (!start) return
	if (room.waiting.length) full.add(room)
	enter(room)
	start()
}

/** lets the next ones in after `open` went down */
const letOthersIn = () => {
	for (const room of full) {
		if (open >= MAX_OPEN) return
		letOneIn(room)
	}
}

/**
 * For a message that can start a session. Whether it does is only known once its records are read, so one whose session
 * is there already waits here like the others. It only doesn't wait for {@link beginHandshake} after that, which the
 * others do with their records in memory. While {@link MAX_OPEN} are in work, a connection has no more in work than what
 * fits into one turn, and each takes a turn before it reads its records.
 *
 * This keeps the memory low, but it is no strict limit: a message counts for {@link MAX_HOLD_MS} at most, so others go on
 * when a store hangs. The wait for its turn is part of that time.
 *
 * A lookup on the server belongs before this, as a message that waits for the network must not take a place.
 *
 * @param decrypt - looks up the address itself, because the LID of a phone number can become known while this waits
 */
export const withHandshakeRoom = async <T>(connection: object, decrypt: () => Promise<T>) => {
	if (ended.has(connection)) return decrypt()
	const room = rooms.get(connection) ?? { open: 0, waiting: [] }
	rooms.set(connection, room)
	if (open < MAX_OPEN || room.open < PER_TURN) enter(room)
	else {
		full.add(room)
		// the one that lets it in counts it
		await new Promise<void>(start => room.waiting.push(start))
	}

	let counts = true
	const leave = () => {
		clearTimeout(timer)
		// when the connection ended, all of its messages were taken off at once
		if (!counts || rooms.get(connection) !== room) return
		counts = false
		open--
		if (--room.open < PER_TURN) letOneIn(room)
		if (!room.open) rooms.delete(connection)
		letOthersIn()
	}

	const giveUp = () => {
		leave()
		// or they would wait for one another, MAX_OPEN at a time. In a busy process it is only their turn that is late
		if (!waiting.has(connection)) while (room.waiting.length) letOneIn(room)
	}

	const timer = runOutsideContext(() => setTimeout(giveUp, MAX_HOLD_MS))
	timer.unref?.()
	try {
		if (open > MAX_OPEN) await takeHandshakeTurn(connection)
		return await decrypt()
	} finally {
		leave()
	}
}

/** The connection is over: what it still has waiting starts now, and nothing of it waits until {@link resumeHandshakeTurns}. */
export const endHandshakeTurns = (connection: object) => {
	ended.add(connection)
	const starts = waiting.get(connection) ?? []
	waiting.delete(connection)
	const room = rooms.get(connection)
	if (room) {
		// what still hangs must not count for the next connection
		rooms.delete(connection)
		full.delete(room)
		open -= room.open
		// taken out, or a message that still hangs would count them again when its time is up
		starts.push(...room.waiting.splice(0))
	}

	for (const start of starts) start()
	letOthersIn()
}

/** The socket has a connection again. */
export const resumeHandshakeTurns = (connection: object) => {
	ended.delete(connection)
}
