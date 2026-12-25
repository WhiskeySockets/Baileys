import { setImmediate } from 'node:timers'
import { type BinaryNode, isJidGroup } from '../WABinary'

/** From this many group members on, a stanza has to wait for a turn. */
const HEAVY_FROM = 16
/** One turn takes stanzas with up to this many members together, or a single larger one. */
const MEMBERS_PER_TURN = 256
/** A message needs several passes of the event loop, so not each of them may have a turn. Idle passes take no time. */
const PASSES_PER_TURN = 4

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

const countParticipants = (nodes: BinaryNode[]): number =>
	nodes.reduce((count, { tag, content }) => {
		if (tag === 'participant') return count + 1
		return Array.isArray(content) ? count + countParticipants(content) : count
	}, 0)

/** The number of members if this is a large member list of a group, else 0. */
const membersOf = ({ tag, attrs, content }: BinaryNode) => {
	const isGroupStanza = (tag === 'notification' && attrs.type === 'w:gp2') || (tag === 'iq' && isJidGroup(attrs.from))
	if (!isGroupStanza || !Array.isArray(content)) return 0
	const members = countParticipants(content)
	return members < HEAVY_FROM ? 0 : members
}

const endsConnection = ({ tag }: BinaryNode) => tag === 'stream:error' || tag === 'failure' || tag === 'xmlstreamend'

/**
 * Passes the stanzas of one connection on to `handle`, always in the order they arrived.
 *
 * When a group is created, every connected account in it gets the member list at the same moment. To handle all of them
 * at once would block the event loop for seconds. So a large list waits for its turn, and so does everything behind it
 * on the same connection. To the rest of the library this looks like a slower network.
 */
export const makeStanzaIntake = (handle: (stanza: BinaryNode) => void, turns = sharedTurns) => {
	let held: { stanza: BinaryNode; members: number }[] = []
	/** set while the first of them waits for its turn */
	let stopWaiting: (() => void) | undefined
	let hasTurn = false
	let isReleasing = false
	/** set while stanzas are handled later than they arrived */
	let isLate = false
	/** ends the pause between two stanzas */
	let goOn: (() => void) | undefined
	/** set when the connection ends, from then on nothing waits */
	let isEnding = false
	let hasDropped = false

	const pause = () =>
		new Promise<void>(resolve => {
			goOn = resolve
			try {
				setImmediate(resolve)
			} catch {
				resolve()
			}
		})

	const release = async () => {
		if (isReleasing || stopWaiting) return
		isReleasing = true
		while (held.length) {
			const { stanza, members } = held[0]!
			if (members && !hasTurn && !isEnding) {
				stopWaiting = turns(members, () => {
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

			hasTurn = false
			held.shift()
			handle(stanza)
			// Most stanzas arrive in packets of their own, so a list is saved before the message after it is handled.
			// Without that pass, the message would miss it. An ending connection has no time for this.
			await (isLate && !isEnding ? pause() : undefined)
		}

		isLate = false
		isReleasing = false
	}

	return {
		/** `handle` must not throw. */
		receive(stanza: BinaryNode) {
			// without the ones before it, it would be out of order
			if (hasDropped) return
			const members = membersOf(stanza)
			if (!members && !held.length && !isReleasing) return handle(stanza)

			held.push({ stanza, members })
			if (endsConnection(stanza)) {
				// this has the reason, so it must be handled before the connection closes
				isEnding = true
				goOn?.()
				stopWaiting?.()
				stopWaiting = undefined
			}

			void release()
		},
		/** Drops what is held, as if it had not arrived. None of it was acknowledged. */
		close() {
			// one that is decoded later must not wait for the next connection
			isEnding = true
			hasDropped ||= held.length > 0
			held = []
			hasTurn = false
			stopWaiting?.()
			stopWaiting = undefined
		},
		open() {
			hasDropped = false
			isEnding = false
		}
	}
}
