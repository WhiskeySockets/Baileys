import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals'
import { nextPass, takeTurn } from '../../Utils/turns'
import { keepBusyUntil } from '../TestUtils/busy-process'

describe('takeTurn', () => {
	// goes on from test to test, as a real clock does
	const clock = { now: performance.now() }

	beforeEach(() => {
		clock.now += 10_000
		jest.spyOn(performance, 'now').mockImplementation(() => clock.now)
	})

	afterEach(() => {
		jest.restoreAllMocks()
	})

	it('starts one piece per pass in an idle process, in the order they came', async () => {
		const started: string[] = []
		for (const name of ['a', 'b', 'c']) void takeTurn(clock.now).then(() => started.push(name))
		await nextPass()
		expect(started).toEqual(['a'])
		await nextPass()
		expect(started).toEqual(['a', 'b'])
		await nextPass()
		expect(started).toEqual(['a', 'b', 'c'])
	})

	it('starts what somebody waits for before the rest', async () => {
		const started: string[] = []
		void takeTurn(clock.now).then(() => started.push('a'))
		void takeTurn(clock.now).then(() => started.push('b'))
		void takeTurn().then(() => started.push('asked for first'))
		void takeTurn().then(() => started.push('asked for second'))
		for (let i = 0; i < 4; i++) await nextPass()
		expect(started).toEqual(['asked for first', 'asked for second', 'a', 'b'])
	})

	it('lets other work go first, but not for longer than about 50 ms', async () => {
		let isDone = false
		void takeTurn(clock.now).then(() => (isDone = true))
		const { tookMs } = await keepBusyUntil(clock, 5, () => isDone)
		expect(tookMs).toBeGreaterThanOrEqual(45)
		expect(tookMs).toBeLessThanOrEqual(60)
	})

	it.each([
		[5, 12_000],
		[50, 12_000],
		[100, 17_000],
		// an app that blocks for a second again and again
		[1_000, 30_000]
	])(
		'finishes 4.5 s of work in a process that is busy for %i ms in every pass, within %i ms',
		async (busyMs, mostMs) => {
			let left = 1_500
			for (let i = left; i > 0; i--) {
				void takeTurn(clock.now).then(() => {
					clock.now += 3
					left--
				})
			}

			const { tookMs, longestPass } = await keepBusyUntil(clock, busyMs, () => !left)
			console.log(busyMs, tookMs, longestPass)
			expect(tookMs).toBeLessThan(mostMs)
			// the other work still gets at least half of the time
			expect(tookMs).toBeGreaterThan(9_000)
			expect(longestPass).toBeLessThanOrEqual(busyMs + Math.max(50, busyMs / 4) + 3)
		}
	)

	it('goes on while the timers are faked', async () => {
		jest.useFakeTimers({ doNotFake: ['performance'] })
		try {
			let isDone = false
			void takeTurn(clock.now).then(() => (isDone = true))
			await nextPass()
			expect(isDone).toBe(true)
		} finally {
			jest.useRealTimers()
		}
	})
})
