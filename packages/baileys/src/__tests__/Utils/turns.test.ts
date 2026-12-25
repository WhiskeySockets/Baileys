import { describe, expect, it, jest } from '@jest/globals'
import { makeTurns, nextPass } from '../../Utils/turns'

const block = (ms: number) => {
	for (const end = performance.now() + ms; performance.now() < end; );
}

describe('makeTurns', () => {
	const setup = (count: number, ms?: number) => {
		const turns = makeTurns(count, ms)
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
		const { started, add } = setup(1, 1_000)
		for (const name of ['a', 'b', 'c']) add(name)
		expect(started).toEqual(['a', 'b', 'c'])
	})

	it('starts what comes after slow work one per pass, in order, also if more comes in between', async () => {
		const { started, add } = setup(2, 1)
		const slow = () => block(2)
		for (const name of ['a', 'b', 'c', 'd']) add(name, slow)
		expect(started).toEqual(['a', 'b'])
		await nextPass()
		expect(started).toEqual(['a', 'b', 'c'])
		add('e', slow)
		await nextPass()
		expect(started).toEqual(['a', 'b', 'c', 'd'])
		await nextPass()
		expect(started).toEqual(['a', 'b', 'c', 'd', 'e'])
	})

	it('counts what has started but not done anything yet', async () => {
		const { started, add } = setup(2)
		for (const name of ['a', 'b', 'c']) add(name)
		expect(started).toEqual(['a', 'b'])
		await nextPass()
		expect(started).toEqual(['a', 'b', 'c'])
	})

	it('starts work at once again when nothing waits', async () => {
		const { started, add } = setup(1, 1)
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
			const { started, add } = setup(1)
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
