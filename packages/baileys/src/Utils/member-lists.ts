import { Boom } from '@hapi/boom'
import { DisconnectReason, type LIDMapping } from '../Types'
import { jidDecode } from '../WABinary'

/** taken when this loads, so timers an app fakes in its tests don't stop the queue */
const nextPass = setImmediate

/** Small groups are saved together up to this many members. A group is never split. */
const MEMBERS_AT_ONCE = 256

/** A message needs several passes, so not each of them may have a list. Without other work, passes take no time. */
const PASSES_PER_START = 4

/** Every so many urgent starts, the list that has waited longest is next, so short ones can't hold it up forever. */
const OLDEST_EVERY = 4

type Waiter = { members: number; start(): void }

/**
 * Lets one list start every few passes of the event loop. `setImmediate` in each socket isn't enough for that: the
 * callbacks of all sockets run in the same pass. With a local store, a list is also done in the pass it starts in.
 * With a remote one, others start while it waits, so a store that hangs holds up nobody else.
 */
export const makeStartQueue = () => {
	const urgent: Waiter[] = []
	const normal: Waiter[] = []
	/** also true while anybody waits */
	let started = false
	let lastWasUrgent = false
	let urgentStarts = 0

	const next = () => {
		lastWasUrgent = urgent.length > 0 && (!lastWasUrgent || !normal.length)
		if (!lastWasUrgent) return normal.shift()

		let first = 0
		if (++urgentStarts % OLDEST_EVERY) {
			for (let i = 1; i < urgent.length; i++) {
				if (urgent[i]!.members < urgent[first]!.members) first = i
			}
		}

		return urgent.splice(first, 1)[0]
	}

	const start = () => {
		started = true
		let passes = PASSES_PER_START
		const pass = () => {
			if (--passes) return void nextPass(pass)
			started = false
			const waiter = next()
			if (!waiter) return
			start()
			waiter.start()
		}

		nextPass(pass)
	}

	/**
	 * Resolves when a list may start. Urgent ones get at least every second start, the shortest first. Rejects as soon
	 * as `signal` is aborted.
	 */
	return async (members: number, isUrgent: boolean, signal: AbortSignal) => {
		signal.throwIfAborted()
		if (!started) return start()

		await new Promise<void>((resolve, reject) => {
			const queue = isUrgent ? urgent : normal
			const stop = () => {
				queue.splice(queue.indexOf(waiter), 1)
				reject(signal.reason as Error)
			}

			const waiter: Waiter = {
				members,
				start() {
					signal.removeEventListener('abort', stop)
					resolve()
				}
			}
			queue.push(waiter)
			signal.addEventListener('abort', stop, { once: true })
		})
	}
}

/** one for all sockets of the process */
const mayStart = makeStartQueue()

const usersOf = ({ pn, lid }: LIDMapping) => [jidDecode(pn)?.user ?? pn, jidDecode(lid)?.user ?? lid] as const

/**
 * The member lists of one socket. Each group is saved as a whole with `save`, when it is its turn.
 *
 * A pair that is learned while a list waits is newer than the list, so the list then leaves out its own.
 */
export const makeMemberLists = (save: (pairs: LIDMapping[]) => Promise<void>) => {
	let connection = new AbortController()
	/** What was learned since each list came, phone number to LID. Only for lists that still wait, in their order. */
	const waiting = new Set<Map<string, string>>()
	const running = new Set<Set<string>>()

	/** @param source - the list the pairs are from; the ones after it are newer */
	const learned = (pairs: LIDMapping[], source?: Map<string, string>) => {
		for (const newer of waiting) {
			if (newer === source) return
			for (const pair of pairs) {
				const [pn, lid] = usersOf(pair)
				newer.delete(pn)
				newer.set(pn, lid)
			}
		}
	}

	const withoutOutdated = (pairs: LIDMapping[], newer: Map<string, string>) => {
		if (!newer.size) return pairs
		const byLid = new Map([...newer].map(([pn, lid]) => [lid, pn]))
		return pairs.filter(pair => {
			const [pn, lid] = usersOf(pair)
			return (newer.get(pn) ?? lid) === lid && (byLid.get(lid) ?? pn) === pn
		})
	}

	return {
		/**
		 * Call this with pairs that something else than a list is about to save. Not with those of the history sync: the
		 * phone saved them some time ago, so a list from the server is newer.
		 */
		learned: (pairs: LIDMapping[]) => learned(pairs),
		/** Call this for every pair the store has saved. */
		saved(pair: LIDMapping) {
			if (!waiting.size) return
			const key = usersOf(pair).join()
			for (const keys of running) {
				if (keys.has(key)) return
			}

			learned([pair])
		},
		/** Drops the lists that wait, as the app may delete the keys now. */
		close() {
			waiting.clear()
			connection.abort(new Boom('Connection Closed', { statusCode: DisconnectReason.connectionClosed }))
		},
		open() {
			if (connection.signal.aborted) connection = new AbortController()
		},
		/**
		 * @param pairs - the pairs of all groups
		 * @param sizes - how many of them each group has
		 * @param urgent - if a send may wait for them
		 * @throws `Boom` 428 if the connection closed before all were saved, else the first error of the store. A group
		 * that fails doesn't stop the ones after it.
		 */
		async save(pairs: LIDMapping[], sizes: number[], urgent: boolean) {
			const { signal } = connection
			const newer = new Map<string, string>()
			const errors: unknown[] = []
			signal.throwIfAborted()
			waiting.add(newer)
			try {
				for (let from = 0, to = 0, i = 0; i < sizes.length; from = to) {
					do to += sizes[i++]!
					while (i < sizes.length && to - from + sizes[i]! <= MEMBERS_AT_ONCE)

					await mayStart(to - from, urgent, signal)
					const group = withoutOutdated(pairs.slice(from, to), newer)
					learned(group, newer)
					if (i === sizes.length) waiting.delete(newer)

					const keys = new Set(group.map(pair => usersOf(pair).join()))
					running.add(keys)
					await save(group)
						.catch(err => errors.push(err))
						.finally(() => running.delete(keys))
				}
			} finally {
				waiting.delete(newer)
			}

			if (errors.length) throw errors[0]
		}
	}
}

export const isConnectionClosedError = (err: unknown) =>
	err instanceof Boom && err.output.statusCode === DisconnectReason.connectionClosed
