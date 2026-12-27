import { jest } from '@jest/globals'
import { AsyncLocalStorage } from 'async_hooks'
import { takeSessionReadTurn } from '../../Utils/session-read-turns'

const pass = async (turns: number) => {
	for (let i = 0; i < turns; i++) await new Promise(resolve => setImmediate(resolve))
}

describe('turns to read sessions', () => {
	afterEach(() => pass(3))

	it('lets those that wait start in the order they came', async () => {
		const order: number[] = []
		const take = async (index: number) => {
			const { done } = await takeSessionReadTurn(250)
			order.push(index)
			await pass(1)
			done()
		}

		await Promise.all([0, 1, 2, 3, 4, 5].map(take))
		expect(order).toEqual([0, 1, 2, 3, 4, 5])
	})

	it('sets its timers outside the context of the connection that waits or finishes', async () => {
		const context = new AsyncLocalStorage<string>()
		const seen: (string | undefined)[] = []
		const realSetTimeout = globalThis.setTimeout
		const spy = jest.spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms: number) => {
			seen.push(context.getStore())
			return realSetTimeout(run, ms)
		}) as typeof setTimeout)
		try {
			await context.run('a transaction', async () => {
				const small = await takeSessionReadTurn(1)
				const large = await takeSessionReadTurn(249)
				const others = [1, 2, 3].map(() => takeSessionReadTurn(250))
				// done at once, unlike the large ones, so it looks at those that wait from here
				small.done()
				large.done()
				for (const other of others) (await other).done()
			})
			expect(seen.length).toBeGreaterThan(1)
			expect(seen.filter(store => store !== undefined)).toEqual([])
		} finally {
			spy.mockRestore()
		}
	})
})
