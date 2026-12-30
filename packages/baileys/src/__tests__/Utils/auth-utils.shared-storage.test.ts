/**
 * addTransactionCapability used to create an AsyncLocalStorage per call, so one
 * per socket. On Node versions where AsyncLocalStorage is built on async_hooks
 * (Node 20 and 22), every instance that has run once stays registered for the
 * life of the process and is copied onto every new async resource, so the cost
 * grew with every socket ever created (#2806).
 */
import { jest } from '@jest/globals'
import type { SignalDataSet, SignalKeyStore } from '../../Types'
import type { ILogger } from '../../Utils/logger'

const actual = await import('async_hooks')
let constructed = 0
class CountingAsyncLocalStorage<T> extends actual.AsyncLocalStorage<T> {
	constructor() {
		super()
		constructed += 1
	}
}

jest.unstable_mockModule('async_hooks', () => ({ ...actual, AsyncLocalStorage: CountingAsyncLocalStorage }))

const { addTransactionCapability } = await import('../../Utils/auth-utils')

const logger = {
	level: 'silent',
	child: () => logger,
	trace: () => {},
	debug: () => {},
	info: () => {},
	warn: () => {},
	error: () => {},
	fatal: () => {}
} as unknown as ILogger

const makeStore = () => {
	const data: Record<string, Record<string, unknown>> = {}
	const store: SignalKeyStore = {
		async get(type, ids) {
			const out: Record<string, any> = {}
			for (const id of ids) {
				if (data[type] && id in data[type]) out[id] = data[type][id]
			}

			return out
		},
		async set(set: SignalDataSet) {
			for (const type in set) {
				data[type] = { ...data[type], ...(set as any)[type] }
			}
		}
	}
	return { store, data }
}

const opts = { maxCommitRetries: 1, delayBetweenTriesMs: 1 }

describe('addTransactionCapability: transaction storage', () => {
	it('does not create an AsyncLocalStorage per store', async () => {
		const before = constructed
		for (let i = 0; i < 5; i++) {
			const keys = addTransactionCapability(makeStore().store, logger, opts)
			await keys.transaction(async () => {
				await keys.set({ session: { a: new Uint8Array([i]) } })
			}, 'k')
		}

		expect(constructed - before).toBe(0)
	})

	it('keeps transactions of different stores apart', async () => {
		const a = makeStore()
		const b = makeStore()
		const keysA = addTransactionCapability(a.store, logger, opts)
		const keysB = addTransactionCapability(b.store, logger, opts)

		await keysA.transaction(async () => {
			expect(keysA.isInTransaction()).toBe(true)
			expect(keysB.isInTransaction()).toBe(false)
			await keysA.set({ session: { a: new Uint8Array([1]) } })

			await keysB.transaction(async () => {
				expect(keysB.isInTransaction()).toBe(true)
				await keysB.set({ session: { b: new Uint8Array([2]) } })
			}, 'k')

			// B committed on its own when its transaction ended; A has not committed yet
			expect(b.data.session?.b).toEqual(new Uint8Array([2]))
			expect(a.data.session?.a).toBeUndefined()
			expect(keysA.isInTransaction()).toBe(true)
		}, 'k')

		expect(a.data.session?.a).toEqual(new Uint8Array([1]))
		expect(b.data.session?.a).toBeUndefined()
		expect(a.data.session?.b).toBeUndefined()
	})
})
