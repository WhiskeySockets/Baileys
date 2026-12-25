import { AsyncResource } from 'node:async_hooks'
import { clearTimeout, setImmediate, setTimeout } from 'node:timers'
import { type BinaryNode, isJidGroup } from '../WABinary'

/** From this many group members on, a stanza has to wait for a turn. */
const HEAVY_FROM = 16
/** One turn takes stanzas with up to this many members together, or a single larger one. */
const MEMBERS_PER_TURN = 256
/** A message needs several passes of the event loop, so not each of them may have a turn. Idle passes take no time. */
const PASSES_PER_TURN = 4

/**
 * What arrived after a list is handled at least as long after it, up to this. A remote store needs that time to save the
 * pairs of the list, and a message may need them.
 */
const LONGEST_GAP_MS = 50
/**
 * Of the other stanzas, one pass of the event loop takes this many, or half of those that wait if that is more. With a
 * fixed number, a socket would fall further and further behind when more than that arrive in each pass of a busy process.
 */
const STANZAS_PER_PASS = 16
/** With more stanzas than this, a socket stops waiting for turns, so that they can't pile up. */
const MOST_HELD = 1_000

type Waiter = { members: number; start(): void }

/**
 * Spreads work of many sockets over the event loop, first come, first served. A turn ends after a few passes and never
 * waits for the work to complete, so no socket can hold up the others.
 *
 * @param nextPass - `setImmediate` of `node:timers`, which stays real when an app fakes its timers in tests
 */
export const makeTurns = (nextPass: (run: () => void) => unknown = setImmediate) => {
	const waiting = new Set<Waiter>()
	let left = MEMBERS_PER_TURN
	let running = false

	const fits = (members: number) => left === MEMBERS_PER_TURN || members <= left

	const startWaiting = (all = false) => {
		for (const waiter of waiting) {
			if (!all && !fits(waiter.members)) return
			waiting.delete(waiter)
			if (!all) take(waiter.members)
			waiter.start()
		}
	}

	const take = (members: number) => {
		left -= members
		if (running) return
		running = true
		let passes = PASSES_PER_TURN
		const pass = () => {
			if (--passes) return schedule(pass)
			running = false
			left = MEMBERS_PER_TURN
			startWaiting()
		}

		schedule(pass)
	}

	const schedule = (run: () => void) => {
		try {
			nextPass(run)
		} catch {
			// rather all at once than never
			running = false
			left = MEMBERS_PER_TURN
			startWaiting(true)
		}
	}

	/**
	 * Returns `undefined` if the work may start now. Otherwise `start` is called when it may, unless the returned
	 * function is called before.
	 */
	return (members: number, start: () => void) => {
		if (!waiting.size && fits(members)) {
			take(members)
			return
		}

		const waiter = { members, start }
		waiting.add(waiter)
		return () => void waiting.delete(waiter)
	}
}

/** shared by all sockets that use this copy of the library */
const sharedTurns = makeTurns()

const countMembers = (nodes: BinaryNode[]): number =>
	nodes.reduce((count, { tag, content }) => {
		if (tag === 'participant' || tag === 'requested_user') return count + 1
		return Array.isArray(content) ? count + countMembers(content) : count
	}, 0)

/** The number of members in a group notification or a reply with groups, 0 for everything else. */
const membersOf = ({ tag, attrs, content }: BinaryNode) => {
	const isGroupStanza = (tag === 'notification' && attrs.type === 'w:gp2') || (tag === 'iq' && isJidGroup(attrs.from))
	return isGroupStanza && Array.isArray(content) ? countMembers(content) : 0
}

const endsConnection = ({ tag }: BinaryNode) => tag === 'stream:error' || tag === 'failure' || tag === 'xmlstreamend'

type Held = { members: number; arrivedAt: number; run(): void }

/**
 * Passes the stanzas of one connection on to `handle`, always in the order they arrived.
 *
 * When a group is created, every connected account in it gets the member list at the same moment. To handle all of them
 * at once would block the event loop for seconds. So a large list waits for its turn, and so does everything behind it
 * on the same connection. To the rest of the library this looks like a slower network.
 */
export const makeStanzaIntake = (handle: (stanza: BinaryNode) => void, turns = sharedTurns) => {
	const held = new Set<Held>()
	/** the last list that was handled later than it arrived */
	let lateList: { arrivedAt: number; handledAt: number } | undefined
	/** set while the first stanza waits for its turn */
	let stopWaiting: (() => void) | undefined
	/** ends the pause before the next stanza */
	let goOn: (() => void) | undefined
	let hasTurn = false
	let isReleasing = false
	/** set while stanzas are handled later than they arrived */
	let isLate = false
	let hasTooMany = false
	let isClosed = false

	const pause = (ms = 0) =>
		new Promise<void>(resolve => {
			const timer = ms >= 1 ? setTimeout(resolve, ms).unref() : undefined
			goOn = () => {
				clearTimeout(timer)
				resolve()
			}

			if (timer) return
			try {
				setImmediate(resolve)
			} catch {
				resolve()
			}
		})

	/** how long a stanza still has to wait to keep its distance to the list before it */
	const missingGap = ({ arrivedAt }: Held) => {
		if (!lateList || hasTooMany) return 0
		const gap = Math.min(arrivedAt - lateList.arrivedAt, LONGEST_GAP_MS)
		return lateList.handledAt + gap - performance.now()
	}

	const release = async () => {
		if (isReleasing || stopWaiting) return
		isReleasing = true
		let leftInPass = 0
		for (const next of held) {
			for (let ms = missingGap(next); ms > 0; ms = missingGap(next)) await pause(ms)

			if (next.members >= HEAVY_FROM && !hasTurn && !hasTooMany && held.has(next)) {
				stopWaiting = turns(next.members, () => {
					stopWaiting = undefined
					hasTurn = true
					void release()
				})
				if (stopWaiting) {
					isLate = true
					isReleasing = false
					return
				}
			}

			// the connection can close during the pause
			if (!held.delete(next)) continue
			hasTurn = false
			leftInPass ||= Math.max(STANZAS_PER_PASS, Math.ceil((held.size + 1) / 2))
			next.run()
			if (isLate && next.members) lateList = { arrivedAt: next.arrivedAt, handledAt: performance.now() }
			// a list needs at least one pass to be saved with a local store
			leftInPass = next.members ? 0 : leftInPass - 1
			await (isLate && !leftInPass && (!hasTooMany || next.members) ? pause() : undefined)
		}

		isLate = false
		hasTooMany = false
		isReleasing = false
	}

	/** Drops what is held, as if it had not arrived. None of it was acknowledged, so the server can send it again. */
	const close = () => {
		isClosed = true
		held.clear()
		hasTurn = false
		isLate = false
		hasTooMany = false
		lateList = undefined
		stopWaiting?.()
		stopWaiting = undefined
		goOn?.()
	}

	return {
		/** `handle` must not throw. */
		receive(stanza: BinaryNode) {
			if (isClosed) return
			if (endsConnection(stanza)) {
				// It has the reason, so it can't wait. The ones before it could not be finished before the connection closes.
				close()
				return handle(stanza)
			}

			const members = membersOf(stanza)
			if (lateList && performance.now() - lateList.handledAt >= LONGEST_GAP_MS) lateList = undefined
			if (members < HEAVY_FROM && !held.size && !isReleasing && !lateList) return handle(stanza)

			// a turn can start in the async context of another account
			held.add({ members, arrivedAt: performance.now(), run: AsyncResource.bind(() => handle(stanza)) })
			if (held.size > MOST_HELD) {
				hasTooMany = true
				stopWaiting?.()
				stopWaiting = undefined
				goOn?.()
			}

			void release()
		},
		close,
		open() {
			isClosed = false
		}
	}
}
