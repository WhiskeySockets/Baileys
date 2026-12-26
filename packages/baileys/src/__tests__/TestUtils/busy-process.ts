import { nextPass } from '../../Utils/turns'

/**
 * Goes through passes of the event loop in which received data, or anything else, takes `busyMs`, until `isDone`.
 * `clock.now` is the time in ms, which `performance.now` has to return.
 */
export const keepBusyUntil = async (clock: { now: number }, busyMs: number, isDone: () => boolean) => {
	const startedAt = clock.now
	let longestPass = 0
	for (let passes = 0; !isDone() && passes < 10_000; passes++) {
		const before = clock.now
		clock.now += busyMs
		await nextPass()
		longestPass = Math.max(longestPass, clock.now - before)
	}

	return { tookMs: clock.now - startedAt, longestPass }
}
