import { isAnyWaiting, makeTurns, nextPass } from '../../Utils/turns'

/**
 * Goes through passes of the event loop in which received frames always wait, 5 ms each, and something else takes `otherMs`,
 * until `isDone`. `clock.now` is the time in ms, which `performance.now` has to return.
 */
export const receiveUntil = async (clock: { now: number }, otherMs: number, isDone: () => boolean) => {
	const turns = makeTurns(isAnyWaiting)
	const startedAt = clock.now
	const used = { frames: 0, longestPass: 0 }
	const receive = async () => {
		while (!isDone()) {
			const turn = turns()
			if (turn) await turn
			clock.now += 5
			used.frames += 5
		}
	}

	const frames = Array.from({ length: 50 }, receive)
	for (let passes = 0; !isDone() && passes < 10_000; passes++) {
		const before = clock.now
		clock.now += otherMs
		await nextPass()
		used.longestPass = Math.max(used.longestPass, clock.now - before)
	}

	const tookMs = clock.now - startedAt
	await Promise.all(frames)
	return { ...used, tookMs }
}
