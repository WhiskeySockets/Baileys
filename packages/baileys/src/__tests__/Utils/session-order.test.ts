import { jest } from '@jest/globals'
import { SessionOrder } from '../../Utils/session-order'

const deferred = () => {
	let resolve!: () => void
	let reject!: (error: Error) => void
	const promise = new Promise<void>((res, rej) => {
		resolve = res
		reject = rej
	})
	return { promise, resolve, reject }
}

describe('SessionOrder', () => {
	it('runs nothing before its caller asks for it or a later task needs it', async () => {
		const order = new SessionOrder()
		const ran: string[] = []
		const add = (keys: string[], name: string) => order.add(keys, async () => void ran.push(name)).run
		const first = add(['a'], 'first')
		const second = add(['a'], 'second')
		const third = add(['a'], 'third')
		const other = add(['b'], 'other')

		await other()
		expect(ran).toEqual(['other'])
		await second()
		expect(ran).toEqual(['other', 'first', 'second'])
		await first()
		await third()
		await third()
		expect(ran).toEqual(['other', 'first', 'second', 'third'])
		expect(order.size).toBe(0)
	})

	it('follows shared keys through tasks that connect them', async () => {
		const order = new SessionOrder()
		const ran: string[] = []
		const add = (keys: string[], name: string) => order.add(keys, async () => void ran.push(name)).run
		add(['pn'], 'phone number')
		add(['lid'], 'lid')
		add(['pn', 'lid'], 'both')
		add(['other'], 'other')
		await add(['lid'], 'last')()
		expect(ran).toEqual(['phone number', 'lid', 'both', 'last'])
		expect(order.size).toBe(1)
	})

	it('waits for an earlier task that is still running', async () => {
		const order = new SessionOrder()
		const gate = deferred()
		const ran: string[] = []
		const slow = order
			.add(['a'], async () => {
				await gate.promise
				ran.push('slow')
			})
			.run()
		const next = order.add(['a'], async () => void ran.push('next')).run()
		await order.add(['b'], async () => void ran.push('other')).run()
		expect(ran).toEqual(['other'])
		gate.resolve()
		await Promise.all([slow, next])
		expect(ran).toEqual(['other', 'slow', 'next'])
	})

	it('gives a failure to the caller of the failed task only', async () => {
		const order = new SessionOrder()
		const { run: failing } = order.add(['a'], async () => {
			throw new Error('store down')
		})
		await expect(order.add(['a'], async () => {}).run()).resolves.toBeUndefined()
		await new Promise(resolve => setImmediate(resolve))
		await expect(failing()).rejects.toThrow('store down')
		expect(order.size).toBe(0)
	})

	it('leaves no rejection unhandled when a task fails while an earlier one still runs', async () => {
		const unhandled = jest.fn()
		process.on('unhandledRejection', unhandled)
		try {
			const order = new SessionOrder()
			const gate = deferred()
			order.add(['a'], () => gate.promise)
			const { run: failing } = order.add(['b'], async () => {
				throw new Error('store down')
			})
			const both = order.add(['a', 'b'], async () => {}).run()
			await new Promise(resolve => setTimeout(resolve, 20))
			gate.resolve()
			await both
			await expect(failing()).rejects.toThrow('store down')
			expect(unhandled).not.toHaveBeenCalled()
		} finally {
			process.off('unhandledRejection', unhandled)
		}
	})

	it('copes with a very long queue', async () => {
		const order = new SessionOrder()
		const ran: number[] = []
		let last!: () => Promise<void>
		for (let i = 0; i < 50_000; i++) last = order.add(['a'], async () => void ran.push(i)).run
		await last()
		expect(ran).toHaveLength(50_000)
		expect(ran.every((value, index) => value === index)).toBe(true)
		expect(order.size).toBe(0)
	})
})
