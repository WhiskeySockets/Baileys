import { setImmediate } from 'node:timers'

/** Goes on in the next pass of the event loop. The function of `node:timers` stays real when an app fakes its timers. */
export const nextPass = () => new Promise<void>(resolve => setImmediate(resolve))

const MOST_MS = 100

/** what `makeTurns` has started or lets wait, in the whole process */
let started = 0
let waiting = 0

/**
 * Lets the same kind of work of all sockets in the process take turns, so that what reaches many of them at the same
 * time doesn't block the event loop. In one pass of the event loop, work starts while less than `ms` have passed since
 * the first piece, and at least one piece starts. The rest waits for the next passes, in the order it came. The longer it
 * has waited, the more time it gets in a pass, up to `MOST_MS`, so other work in long passes can't crowd it out.
 */
export const makeTurns = (ms: number) => {
	const queue: { start: () => void; since: number }[] = []
	let endsAt: number | undefined
	const hasTime = () => endsAt === undefined || performance.now() < endsAt

	const begin = () => {
		started++
		if (endsAt !== undefined) return
		const now = performance.now()
		endsAt = now + Math.max(ms, Math.min((now - (queue[0]?.since ?? now)) / 2, MOST_MS))
		setImmediate(() => {
			endsAt = undefined
			startNext()
		})
	}

	const startNext = () => {
		if (!queue.length) return
		begin()
		waiting--
		queue.shift()!.start()
		// runs after everything that this piece does without waiting for I/O
		queueMicrotask(() =>
			process.nextTick(() => {
				if (hasTime()) startNext()
			})
		)
	}

	/** Returns `undefined` if the work may start now, otherwise a promise for when it may. */
	return (): Promise<void> | undefined => {
		if (queue.length || !hasTime()) {
			waiting++
			return new Promise(start => queue.push({ start, since: performance.now() }))
		}

		begin()
		return undefined
	}
}

const PATIENCE_MS = 50
let lastQuietTurn: Promise<void> = Promise.resolve()

/**
 * A turn for work that nobody waits for. Each gets its own pass of the event loop, in the order they asked: the first one
 * in which no work of `makeTurns` started or waits, or whichever comes after 50 ms, so that it always goes on.
 */
export const quietTurn = () =>
	(lastQuietTurn = lastQuietTurn.then(async () => {
		const latest = performance.now() + PATIENCE_MS
		let before
		do {
			before = started
			await nextPass()
		} while ((waiting || started !== before) && performance.now() < latest)
	}))
