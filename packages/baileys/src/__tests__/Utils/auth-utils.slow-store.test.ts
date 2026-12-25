import { jest } from '@jest/globals'
import { AsyncLocalStorage } from 'async_hooks'
import type { SignalKeyStore } from '../../Types'
import { addTransactionCapability } from '../../Utils/auth-utils'
import type { ILogger } from '../../Utils/logger'

const makeLogger = () => {
	const warn = jest.fn()
	const nothing = () => {}

	const logger: ILogger = {
		level: 'warn',
		child: () => logger,
		trace: nothing,
		debug: nothing,
		info: nothing,
		warn,
		error: nothing
	}
	return { logger, warn }
}

const options = { maxCommitRetries: 1, delayBetweenTriesMs: 1 }
const never = new Promise<never>(() => {})
const session = Buffer.from([1])

describe('addTransactionCapability: key store calls that do not finish', () => {
	beforeEach(() => {
		jest.useFakeTimers()
	})

	afterEach(() => {
		jest.useRealTimers()
	})

	it.each([
		['outside a transaction', (keys: ReturnType<typeof addTransactionCapability>) => keys.get('session', ['a'])],
		[
			'in a transaction',
			(keys: ReturnType<typeof addTransactionCapability>) =>
				keys.transactWith({ records: [{ type: 'session', id: 'a' }] }, async () => keys.get('session', ['a']))
		]
	])('warns once about a read %s', async (_, read) => {
		const { logger, warn } = makeLogger()
		const keys = addTransactionCapability({ get: () => never, set: async () => {} }, logger, options)
		void read(keys)

		await jest.advanceTimersByTimeAsync(24_000)
		expect(warn).not.toHaveBeenCalled()

		await jest.advanceTimersByTimeAsync(10_000)
		expect(warn).toHaveBeenCalledTimes(1)
		expect(warn).toHaveBeenCalledWith(
			{ op: 'get', types: ['session'], elapsedMs: 30_000 },
			'key store call has not finished'
		)

		await jest.advanceTimersByTimeAsync(5 * 60_000)
		expect(warn).toHaveBeenCalledTimes(1)
		expect(jest.getTimerCount()).toBe(0)
	})

	it.each([
		[
			'outside a transaction',
			(keys: ReturnType<typeof addTransactionCapability>) => keys.set({ session: { a: session } })
		],
		[
			'at the end of a transaction',
			(keys: ReturnType<typeof addTransactionCapability>) =>
				keys.transactWith({ records: [{ type: 'session', id: 'a' }] }, async () =>
					keys.set({ session: { a: session } })
				)
		]
	])('warns once about a save %s, without the keys', async (_, save) => {
		const { logger, warn } = makeLogger()
		const keys = addTransactionCapability({ get: async () => ({}), set: () => never }, logger, options)
		void save(keys)

		await jest.advanceTimersByTimeAsync(5 * 60_000)
		expect(warn.mock.calls).toEqual([
			[{ op: 'set', types: ['session'], elapsedMs: 30_000 }, 'key store call has not finished']
		])
	})

	it('counts from the start of each call, not from the start of the timer', async () => {
		const { logger, warn } = makeLogger()
		const store: SignalKeyStore = {
			get: (_, [id]) => (id === 'b' ? new Promise(resolve => setTimeout(() => resolve({}), 29_000)) : never),
			set: async () => {}
		}
		const keys = addTransactionCapability(store, logger, options)
		void keys.get('session', ['a'])
		await jest.advanceTimersByTimeAsync(4_000)
		void keys.get('identity-key', ['b'])

		await jest.advanceTimersByTimeAsync(5 * 60_000)
		expect(warn).toHaveBeenCalledTimes(1)
		expect(warn).toHaveBeenCalledWith(expect.objectContaining({ types: ['session'] }), expect.anything())
	})

	it('warns about the read that comes before a pre-key is deleted', async () => {
		const { logger, warn } = makeLogger()
		const keys = addTransactionCapability({ get: () => never, set: async () => {} }, logger, options)
		void keys.set({ 'pre-key': { 5: null } })

		await jest.advanceTimersByTimeAsync(5 * 60_000)
		expect(warn).toHaveBeenCalledTimes(1)
		expect(warn).toHaveBeenCalledWith(
			expect.objectContaining({ op: 'get', types: ['pre-key'] }),
			'key store call has not finished'
		)
	})

	it('says nothing about calls that finish or fail, and stops its timer', async () => {
		const { logger, warn } = makeLogger()
		const store: SignalKeyStore = {
			get: async () => ({}),
			set: async () => {
				throw new Error('disk full')
			}
		}
		const keys = addTransactionCapability(store, logger, options)
		expect(await keys.get('session', ['a'])).toEqual({})
		await expect(keys.set({ session: { a: session } })).rejects.toThrow('disk full')

		await jest.advanceTimersByTimeAsync(5 * 60_000)
		expect(warn).not.toHaveBeenCalled()
		expect(jest.getTimerCount()).toBe(0)
	})

	it('does not keep the transaction in memory in which its timer was started', async () => {
		const context = new AsyncLocalStorage<object>()
		let kept: object | undefined
		const { setInterval } = globalThis
		const spy = jest.spyOn(globalThis, 'setInterval').mockImplementation(((...args: Parameters<typeof setInterval>) => {
			kept = context.getStore()
			return setInterval(...args)
		}) as typeof setInterval)
		try {
			const keys = addTransactionCapability({ get: () => never, set: async () => {} }, makeLogger().logger, options)
			void context.run({}, () => keys.get('session', ['a']))
			expect(spy).toHaveBeenCalledTimes(1)
			expect(kept).toBeUndefined()
		} finally {
			spy.mockRestore()
		}
	})

	it('still gives the answer of a slow store', async () => {
		const { logger } = makeLogger()
		const slow: SignalKeyStore = {
			get: () => new Promise(resolve => setTimeout(() => resolve({ a: session } as never), 60_000)),
			set: async () => {}
		}
		const answer = addTransactionCapability(slow, logger, options).get('session', ['a'])
		await jest.advanceTimersByTimeAsync(60_000)
		expect(await answer).toEqual({ a: session })
	})
})
