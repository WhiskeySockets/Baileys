import { setImmediate } from 'node:timers'

/** Goes on in the next pass of the event loop. The function of `node:timers` stays real when an app fakes its timers. */
export const nextPass = () => new Promise<void>(resolve => setImmediate(resolve))

/**
 * Lets the same kind of work of all sockets in the process take turns, so that what reaches many of them at the same
 * time doesn't block the event loop. In one pass of the event loop, `count` pieces of work may start, and more while less
 * than `ms` have passed since the first. The rest waits and then gets a pass each, in the order it came.
 */
export const makeTurns = (count: number, ms = 0) => {
	const waiting: (() => void)[] = []
	let started = 0
	let startedAt = 0
	const endPass = () => {
		started = 0
		const start = waiting.shift()
		if (!start) return
		take()
		start()
	}

	const take = () => {
		if (started++) return
		startedAt = performance.now()
		setImmediate(endPass)
	}

	/** Returns `undefined` if the work may start now, otherwise a promise for when it may. */
	return (): Promise<void> | undefined => {
		if (waiting.length || (started >= count && performance.now() - startedAt >= ms)) {
			return new Promise(start => waiting.push(start))
		}

		take()
		return undefined
	}
}
