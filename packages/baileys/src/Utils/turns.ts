import { setImmediate } from 'node:timers'

/** Goes on in the next pass of the event loop. The function of `node:timers` stays real when an app fakes its timers. */
export const nextPass = () => new Promise<void>(resolve => setImmediate(resolve))

type Waiting = { start: () => void; since: number }

/** No kind of work keeps starting pieces for longer than this in one pass. */
const MOST_MS = 100

/** what `makeTurns` has started or lets wait, in the whole process */
let started = 0
let waiting = 0

/** Starts the first in the queue, and the next ones while there is time. */
const startNext = (queue: Waiting[], hasTime: () => boolean, onEnd?: () => void) => {
	queue.shift()!.start()
	// runs after everything that this piece does without waiting for I/O
	queueMicrotask(() =>
		process.nextTick(() => {
			if (queue.length && hasTime()) startNext(queue, hasTime, onEnd)
			else onEnd?.()
		})
	)
}

/**
 * Lets the same kind of work of all sockets in the process take turns, so that what reaches many of them at the same
 * time doesn't block the event loop. In one pass of the event loop, work starts while less than `ms` have passed since
 * the first piece, and at least one piece starts. The rest waits for the next passes, in the order it came. The longer it
 * has waited, the more time it gets in a pass, up to `MOST_MS`, so other work in long passes can't crowd it out.
 */
export const makeTurns = (ms: number) => {
	const queue: Waiting[] = []
	let endsAt: number | undefined
	const hasTime = () => endsAt === undefined || performance.now() < endsAt

	const begin = (since?: number) => {
		started++
		if (endsAt !== undefined) return
		const now = performance.now()
		endsAt = now + Math.max(ms, Math.min((now - (since ?? now)) / 2, MOST_MS))
		setImmediate(() => {
			endsAt = undefined
			if (queue.length) startNext(queue, hasTime)
		})
	}

	/** Returns `undefined` if the work may start now, otherwise a promise for when it may. */
	return (): Promise<void> | undefined => {
		if (queue.length || !hasTime()) {
			waiting++
			const since = performance.now()
			return new Promise(resolve => {
				const start = () => {
					begin(since)
					waiting--
					resolve()
				}

				queue.push({ start, since })
			})
		}

		begin()
		return undefined
	}
}

/** Quiet work gets no pass of a busy process for less than this. */
const LEAST_MS = 5
const quiet: Waiting[] = []
let isWatching = false
let quietEndedAt = 0

/**
 * A turn for work that nobody waits for, which came at `since`. One starts in each pass of the event loop in which no work
 * of `makeTurns` started or waits. If there are too few such passes, quiet work gets a share of the time: at first a tenth
 * of what everything else has used, and more the longer the oldest has waited, up to as much as everything else.
 */
export const quietTurn = (since: number) =>
	new Promise<void>(start => {
		quiet.push({ start, since })
		watch()
	})

const watch = () => {
	if (isWatching || !quiet.length) return
	isWatching = true
	const before = started
	setImmediate(() => {
		const now = performance.now()
		const oldest = quiet.reduce((oldest, { since }) => Math.min(oldest, since), now)
		const share = Math.min(0.1 + (now - oldest) / 5_000, 1)
		const ms = Math.min((now - Math.max(oldest, quietEndedAt)) * share, MOST_MS)
		const end = () => {
			isWatching = false
			watch()
		}

		if (ms < LEAST_MS && (waiting || started !== before)) return end()
		startNext(
			quiet,
			() => performance.now() < now + ms,
			() => {
				quietEndedAt = performance.now()
				end()
			}
		)
	})
}
