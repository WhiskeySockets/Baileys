import { performance } from 'node:perf_hooks'
import { setImmediate, setTimeout } from 'node:timers'
import { runOutsideContext } from './async-context'

/** After this much time, sockets and timers get their turn. A handshake that has begun is not interrupted. */
const PASS_MS = 2
/** So many messages may start together when nothing waits. None of them has used any time yet, so they are counted. */
const PER_PASS = 4
/** With this many handshakes ahead of it, a message doesn't ask for its keys yet. They take a fast machine 0.3 seconds. */
const MAX_AHEAD = 1000
/** A message that waits for the server or the key store for longer than this doesn't hold up others. */
const MAX_WAIT_MS = 100
/** At the latest, every so many turns one goes to the message that came first */
const OLDEST_EVERY = 4

/** The handshakes of one message, which take their turns one after the other */
export type Handshakes = {
	/** whose they are, for `endHandshakeTurns` */
	connection?: object
	/** how many there are after the last turn */
	left?: number
	/** when the last turn was. Unset while they wait for the next one. */
	lastTurn?: number
	/** the place of the message in the order they came */
	place?: number
}

type Waiting = { left: number; asks: boolean; handshakes: Handshakes; start: () => void }
/** What waits for a later pass of the event loop, in the order it came */
const waiting = new Set<Waiting>()
/** Those that have asked for their keys and aren't done */
const begun = new Set<Handshakes>()
/** When the first handshake in this pass started. Unset while there is none. */
let passStart: number | undefined
let started = 0
let places = 0
/** How many turns in a row went to others while the message that came first waited */
let passedOver = 0
let retry: ReturnType<typeof setTimeout> | undefined

/**
 * Is there enough to do until this message's turn comes? Those with fewer handshakes left go first. For its share of
 * the turns only those that came before it count, as there can always be new ones.
 */
const isTooEarly = ({ left, handshakes }: Pick<Waiting, 'left' | 'handshakes'>, isShare = false) => {
	const now = performance.now()
	let ahead = 0
	for (const one of begun) {
		if (one.lastTurn !== undefined && now - one.lastTurn >= MAX_WAIT_MS) begun.delete(one)
		else if (one !== handshakes && (isShare ? one.place! < handshakes.place! : one.left! <= left)) ahead += one.left!
	}

	return ahead >= MAX_AHEAD
}

const begin = (left: number, handshakes: Handshakes) => {
	started++
	handshakes.left = left - 1
	handshakes.lastTurn = performance.now()
	if (handshakes.left) begun.add(handshakes)
	else begun.delete(handshakes)
}

const startNext = () => {
	let next: Waiting | undefined
	let ask: Waiting | undefined
	let oldest: Waiting | undefined
	for (const one of waiting) {
		if (!oldest || one.handshakes.place! < oldest.handshakes.place!) oldest = one
		if (one.asks) {
			if (!ask || one.left < ask.left) ask = one
		} else if (!next || one.left < next.left) next = one
	}

	// when it is too early for the smallest one, it is for the others too
	if (ask && (!next || ask.left < next.left) && !isTooEarly(ask)) next = ask
	if (!next) return false
	if (next !== oldest && ++passedOver >= OLDEST_EVERY && !(oldest!.asks && isTooEarly(oldest!, true))) next = oldest!
	if (next === oldest) passedOver = 0
	waiting.delete(next)
	begin(next.left, next.handshakes)
	next.start()
	return true
}

const startPass = () => {
	passStart = performance.now()
	started = 0
	// or the key store transaction of the first one would stay in memory for as long as others follow
	runOutsideContext(() => setImmediate(runPass))
}

const runPass = () => {
	passStart = undefined
	if (!waiting.size || !startNext()) return waitForAnswers()
	startPass()
}

/** All that wait would ask too early. Without an answer, the next one asks when the others have waited for long enough. */
const waitForAnswers = () => {
	if (!waiting.size || retry) return
	retry = runOutsideContext(() =>
		setTimeout(() => {
			retry = undefined
			if (passStart === undefined) startPass()
		}, MAX_WAIT_MS / 4)
	)
}

const takeTurn = async (left: number, handshakes: Handshakes, asks: boolean) => {
	handshakes.place ??= places++
	if (passStart === undefined) startPass()
	const hasTime = performance.now() - passStart! < PASS_MS
	if (!waiting.size && started < PER_PASS && hasTime && !(asks && isTooEarly({ left, handshakes }))) {
		begin(left, handshakes)
		return
	}

	// It has just done a handshake, so another one can follow in this pass. As it has the least left, that is its own
	// next one, unless something smaller came in the meantime.
	const goesOn = hasTime && handshakes.lastTurn !== undefined && !asks
	if (!asks) {
		handshakes.left = left
		handshakes.lastTurn = undefined
		begun.add(handshakes)
	}

	await new Promise<void>(start => {
		waiting.add({ left, asks, handshakes, start })
		if (goesOn) startNext()
	})
}

/**
 * Wait for this before setting up a session. That is long calculation without a pause, and a message to a large group
 * needs hundreds of them. After a few, the event loop goes on first (WAWebManageE2ESessionsJob does so after each one).
 * All connections in the process share the turns.
 *
 * Whoever has the least left to do goes first, and of those the first that came. So a small group doesn't wait for big
 * ones. And when hundreds of connections write to a new group at once, messages that have their keys are finished one
 * after the other, as everything they have read and prepared stays in memory until they are out.
 * Every fourth turn at the latest goes to the message that came first, so a big group moves on while small ones follow.
 *
 * A turn is only the permission to start and nothing has to give it back, so a failure, a slow store or a server that
 * doesn't answer doesn't hold up the others.
 *
 * @param left - how many handshakes there are, this one included
 * @param handshakes - the same object for each handshake of a message
 */
export const takeHandshakeTurn = (left = 1, handshakes: Handshakes = {}) => takeTurn(left, handshakes, false)

/**
 * Wait for this before asking the server for the keys. Reading the answer is work too, and the keys stay in memory
 * until they are used. So when hundreds of messages come at once, each one asks shortly before its turn, and not all
 * of them before the first one is out.
 *
 * @param count - how many handshakes there will be
 */
export const takeKeysTurn = (count: number, handshakes: Handshakes) => takeTurn(count + 1, handshakes, true)

/** Ends the waiting for everything of this connection. It must not set up sessions any more. */
export const endHandshakeTurns = (connection: object) => {
	for (const one of begun) if (one.connection === connection) begun.delete(one)
	for (const one of waiting) {
		if (one.handshakes.connection !== connection) continue
		waiting.delete(one)
		one.start()
	}
}
