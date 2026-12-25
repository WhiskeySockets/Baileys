import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals'
import { makeTurns, nextPass, quietTurn } from '../../Utils/turns'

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

	const setup = (ms: number) => {
		const turns = makeTurns(ms)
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
		const { started, add } = setup(1_000)
		for (const name of ['a', 'b', 'c']) add(name)
		expect(started).toEqual(['a', 'b', 'c'])
	})

	it('starts slow work one per pass, in order, also if more comes in between', async () => {
		const { started, add } = setup(1)
		const slow = () => block(2)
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
		const { started, add } = setup(20)
		add('a', () => block(25))
		// each does its work after it was started, as a received frame does
		for (const name of ['b', 'c', 'd', 'e']) add(name, () => void Promise.resolve().then(() => block(12)))
		expect(started).toEqual(['a'])
		await nextPass()
		expect(started).toEqual(['a', 'b', 'c'])
		await nextPass()
		expect(started).toEqual(['a', 'b', 'c', 'd', 'e'])
	})

	it('gives work more time once it has waited long, up to 100 ms, so that other work can not crowd it out', async () => {
		const { started, add } = setup(20)
		add('a', () => block(20))
		for (let i = 0; i < 20; i++) add(`${i}`, () => void Promise.resolve().then(() => block(10)))
		// other work that takes most of each pass
		const perPass: number[] = []
		while (started.length < 21) {
			const before = started.length
			block(100)
			await nextPass()
			perPass.push(started.length - before)
		}

		expect(perPass).toEqual([5, 10, 5])
	})

	it('starts work at once again when nothing waits', async () => {
		const { started, add } = setup(1)
		add('a', () => block(2))
		add('b')
		await nextPass()
		await nextPass()
		add('c')
		expect(started).toEqual(['a', 'b', 'c'])
	})

	it('goes on while the timers are faked', async () => {
		jest.useFakeTimers()
		try {
			const { started, add } = setup(0)
			add('a')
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
	it('gives each its own pass, in the order they asked', async () => {
		const started: string[] = []
		for (const name of ['a', 'b', 'c']) void quietTurn().then(() => started.push(name))
		await nextPass()
		await nextPass()
		expect(started.length).toBeLessThanOrEqual(2)
		await quietTurn()
		expect(started).toEqual(['a', 'b', 'c'])
	})

	it('lets other work go first, but not for longer than 50 ms', async () => {
		await quietTurn()
		let now = 0
		jest.spyOn(performance, 'now').mockImplementation(() => now)
		const turns = makeTurns(1)
		let isDone = false
		let passes = 0
		void quietTurn().then(() => (isDone = true))
		// something arrives in every pass, and takes 5 ms
		while (!isDone && passes < 100) {
			void turns()
			now += 5
			passes++
			await nextPass()
		}

		jest.restoreAllMocks()
		expect(passes).toBeGreaterThanOrEqual(9)
		expect(passes).toBeLessThanOrEqual(12)

		isDone = false
		void quietTurn().then(() => (isDone = true))
		for (let i = 0; i < 3; i++) await nextPass()
		expect(isDone).toBe(true)
	})
})
