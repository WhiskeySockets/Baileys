import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals'
import { isAnyWaiting, makeTurns, nextPass, quietTurn } from '../../Utils/turns'
import { receiveUntil } from '../TestUtils/busy-process'

describe('makeTurns', () => {
	let now: number
	/** work that takes this long */
	const block = (ms: number) => void (now += ms)

	beforeEach(() => {
		now = 0
		jest.spyOn(performance, 'now').mockImplementation(() => now)
	})

	afterEach(() => {
		jest.restoreAllMocks()
	})

	const setup = (turns = makeTurns()) => {
		const started: string[] = []
		return {
			started,
			add: (name: string, work = () => {}) => {
				const start = () => {
					started.push(name)
					work()
				}

				const turn = turns()
				if (turn) void turn.then(start)
				else start()
			}
		}
	}

	it('starts everything at once while it is quick', async () => {
		const { started, add } = setup()
		for (const name of ['a', 'b', 'c']) add(name)
		expect(started).toEqual(['a', 'b', 'c'])
	})

	it('starts slow work one per pass, in order, also if more comes in between', async () => {
		const { started, add } = setup()
		const slow = () => block(60)
		for (const name of ['a', 'b', 'c']) add(name, slow)
		expect(started).toEqual(['a'])
		await nextPass()
		expect(started).toEqual(['a', 'b'])
		add('d', slow)
		await nextPass()
		expect(started).toEqual(['a', 'b', 'c'])
		await nextPass()
		expect(started).toEqual(['a', 'b', 'c', 'd'])
	})

	it('starts as much of the waiting work in a pass as there is time for', async () => {
		const { started, add } = setup()
		add('a', () => block(60))
		// each does its work after it was started, as a received frame does
		for (const name of ['b', 'c', 'd', 'e']) add(name, () => void Promise.resolve().then(() => block(30)))
		expect(started).toEqual(['a'])
		await nextPass()
		expect(started).toEqual(['a', 'b', 'c'])
		await nextPass()
		expect(started).toEqual(['a', 'b', 'c', 'd', 'e'])
	})

	it('starts everything at once if turns are not needed, however long it takes', async () => {
		let isNeeded = false
		const { started, add } = setup(makeTurns(() => isNeeded))
		const slow = () => block(60)
		for (const name of ['a', 'b', 'c']) add(name, slow)
		expect(started).toEqual(['a', 'b', 'c'])
		isNeeded = true
		for (const name of ['d', 'e', 'f']) add(name, slow)
		expect(started).toEqual(['a', 'b', 'c'])
		await nextPass()
		expect(started).toEqual(['a', 'b', 'c', 'd'])
		// the rest doesn't wait any longer
		isNeeded = false
		await nextPass()
		expect(started).toEqual(['a', 'b', 'c', 'd', 'e', 'f'])
	})

	it('starts work at once again when nothing waits', async () => {
		const { started, add } = setup()
		add('a', () => block(60))
		add('b')
		await nextPass()
		await nextPass()
		add('c')
		expect(started).toEqual(['a', 'b', 'c'])
	})

	it('goes on while the timers are faked', async () => {
		jest.useFakeTimers({ doNotFake: ['performance'] })
		try {
			const { started, add } = setup()
			add('a', () => block(60))
			add('b')
			expect(started).toEqual(['a'])
			await nextPass()
			expect(started).toEqual(['a', 'b'])
		} finally {
			jest.useRealTimers()
		}
	})
})

describe('quietTurn', () => {
	// goes on from test to test, as a real clock does
	const clock = { now: performance.now() }

	beforeEach(() => {
		clock.now += 10_000
		jest.spyOn(performance, 'now').mockImplementation(() => clock.now)
	})

	afterEach(() => {
		jest.restoreAllMocks()
	})

	it('gives each its own pass in a quiet process, in the order they asked', async () => {
		const started: string[] = []
		for (const name of ['a', 'b', 'c']) void quietTurn(clock.now).then(() => started.push(name))
		await nextPass()
		expect(started).toEqual(['a'])
		await nextPass()
		expect(started).toEqual(['a', 'b'])
		await nextPass()
		expect(started).toEqual(['a', 'b', 'c'])
	})

	it('makes received data take turns only as long as it waits', async () => {
		const turns = makeTurns(isAnyWaiting)
		let frames = 0
		const receive = (count: number) => {
			for (let i = 0; i < count; i++) {
				const start = () => {
					clock.now += 1
					frames++
				}

				const turn = turns()
				if (turn) void turn.then(start)
				else start()
			}
		}

		// a message to a large group reaches all its members in the process without a pause
		receive(255)
		expect(frames).toBe(255)
		await nextPass()

		void quietTurn(clock.now)
		receive(255)
		expect(frames).toBe(255 + 50)
		await nextPass()
		await nextPass()
		await nextPass()
		await nextPass()
		await nextPass()
		await nextPass()
		expect(frames).toBe(2 * 255)
	})

	it('lets received data go first, but not for longer than about 50 ms', async () => {
		let isDone = false
		void quietTurn(clock.now).then(() => (isDone = true))
		const { tookMs } = await receiveUntil(clock, 0, () => isDone)
		expect(tookMs).toBeGreaterThanOrEqual(45)
		expect(tookMs).toBeLessThanOrEqual(100)
	})

	it.each([
		[0, 12_000],
		[50, 15_000],
		[100, 20_000]
	])(
		'finishes 4.5 s of work while data never stops coming in and something else takes %i ms of each pass, within %i ms',
		async (otherMs, mostMs) => {
			let left = 1_500
			for (let i = left; i > 0; i--) {
				void quietTurn(clock.now).then(() => {
					clock.now += 3
					left--
				})
			}

			const { tookMs, frames, longestPass } = await receiveUntil(clock, otherMs, () => !left)
			expect(tookMs).toBeLessThan(mostMs)
			// received data still gets more time, and no pass gets longer than 50 ms for each of the two
			expect(frames).toBeGreaterThan(4_500)
			expect(longestPass).toBeLessThan(otherMs + 110)
		}
	)
})
