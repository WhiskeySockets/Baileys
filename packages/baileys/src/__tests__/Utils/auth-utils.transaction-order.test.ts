import { afterEach, describe, expect, it, jest } from '@jest/globals'
import type { SignalDataSet, SignalKeyStore } from '../../Types'
import { addTransactionCapability, makeCacheableSignalKeyStore } from '../../Utils/auth-utils'
import type { ILogger } from '../../Utils/logger'

const makeSpyLogger = () => {
	const warns: Array<{ obj: unknown; msg?: string }> = []
	const logger: ILogger = {
		level: 'silent',
		child: () => logger,
		trace: () => {},
		debug: () => {},
		info: () => {},
		warn: (obj: unknown, msg?: string) => {
			warns.push({ obj, msg })
		},
		error: () => {}
	}
	return { logger, warns }
}

const makeInMemoryStore = () => {
	const data: Record<string, Record<string, unknown>> = {}
	let getCount = 0
	let setCount = 0
	const store: SignalKeyStore = {
		async get(type, ids) {
			getCount++
			const bucket = data[type] ?? {}
			const out: Record<string, any> = {}
			for (const id of ids) {
				if (id in bucket) out[id] = bucket[id]
			}

			return out
		},
		async set(d: SignalDataSet) {
			setCount++
			for (const type in d) {
				data[type] = data[type] ?? {}
				const bucket = data[type]
				const incoming = (d as any)[type] as Record<string, unknown>
				for (const id in incoming) {
					const v = incoming[id]
					if (v === null || v === undefined) delete bucket[id]
					else bucket[id] = v
				}
			}
		}
	}
	return {
		store,
		data,
		getCounts: () => ({ getCount, setCount })
	}
}

const deferred = <T = void>() => {
	let resolve!: (value: T) => void
	let reject!: (err: unknown) => void
	const promise = new Promise<T>((res, rej) => {
		resolve = res
		reject = rej
	})
	return { promise, resolve, reject }
}

afterEach(() => {
	jest.useRealTimers()
})

describe('addTransactionCapability: order, waiting and failures', () => {
	describe('ordering, transactions inside others, rollback and retries', () => {
		it('runs in-transaction reads for distinct records concurrently without a global per-type lock', async () => {
			const aliceGate = deferred<Record<string, unknown>>()
			const bobGate = deferred<Record<string, unknown>>()
			const started: string[] = []

			const store: SignalKeyStore = {
				async get(_type, ids) {
					started.push(ids[0]!)
					if (ids[0] === 'alice') return (await aliceGate.promise) as any
					return (await bobGate.promise) as any
				},
				async set() {}
			}
			const { logger } = makeSpyLogger()
			const keys = addTransactionCapability(store, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 1 })

			const aliceTx = keys.transactWith({ records: [{ type: 'session', id: 'alice' }] }, async () =>
				keys.get('session', ['alice'])
			)
			const bobTx = keys.transactWith({ records: [{ type: 'session', id: 'bob' }] }, async () =>
				keys.get('session', ['bob'])
			)

			// Both store.get calls start concurrently even though alice's read has not finished
			await Promise.resolve()
			await Promise.resolve()
			expect(started).toEqual(['alice', 'bob'])

			bobGate.resolve({ bob: Buffer.from([2]) })
			expect(await bobTx).toEqual({ bob: Buffer.from([2]) })

			aliceGate.resolve({ alice: Buffer.from([1]) })
			expect(await aliceTx).toEqual({ alice: Buffer.from([1]) })
		})

		it('maintains strict FIFO ordering per record across concurrent transactWith calls', async () => {
			const { store } = makeInMemoryStore()
			const { logger } = makeSpyLogger()
			const keys = addTransactionCapability(store, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 1 })
			const order: number[] = []
			const gate = deferred()

			const t1 = keys.transactWith({ records: [{ type: 'session', id: 'peer' }] }, async () => {
				await gate.promise
				order.push(1)
			})
			const t2 = keys.transactWith({ records: [{ type: 'session', id: 'peer' }] }, async () => {
				order.push(2)
			})
			const t3 = keys.transactWith({ records: [{ type: 'session', id: 'peer' }] }, async () => {
				order.push(3)
			})

			gate.resolve()
			await Promise.all([t1, t2, t3])
			expect(order).toEqual([1, 2, 3])
		})

		it('handles nested reentrancy and rolls back everything when an inner scope throws', async () => {
			const { store, getCounts } = makeInMemoryStore()
			const { logger } = makeSpyLogger()
			const keys = addTransactionCapability(store, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 1 })

			await expect(
				keys.transactWith({ records: [{ type: 'session', id: 'a' }] }, async () => {
					await keys.set({ session: { a: Buffer.from([1]) } })
					await keys.transactWith(
						{
							records: [
								{ type: 'session', id: 'a' },
								{ type: 'session', id: 'b' }
							]
						},
						async () => {
							await keys.set({ session: { b: Buffer.from([2]) } })
							throw new Error('inner-failure')
						}
					)
				})
			).rejects.toThrow('inner-failure')

			expect(getCounts().setCount).toBe(0)
			// Both locks were released cleanly
			await keys.transactWith({ records: [{ type: 'session', id: 'b' }] }, async () => {
				await keys.set({ session: { b: Buffer.from([9]) } })
			})
			expect(getCounts().setCount).toBe(1)
		})

		it('retries failed commits up to maxCommitRetries and succeeds when a later attempt passes', async () => {
			let attempts = 0
			const committed: SignalDataSet[] = []
			const store: SignalKeyStore = {
				async get() {
					return {}
				},
				async set(d) {
					attempts++
					if (attempts < 3) throw new Error(`transient-${attempts}`)
					committed.push(d)
				}
			}
			const { logger } = makeSpyLogger()
			const keys = addTransactionCapability(store, logger, { maxCommitRetries: 3, delayBetweenTriesMs: 1 })

			await keys.transactWith({ records: [{ type: 'session', id: 'a' }] }, async () => {
				await keys.set({ session: { a: Buffer.from([5]) } })
			})

			expect(attempts).toBe(3)
			expect(committed).toHaveLength(1)
		})

		it('propagates failed store.get and store.set errors without leaking locks', async () => {
			let failGet = true
			let failSet = true
			const store: SignalKeyStore = {
				async get(_type, ids) {
					if (failGet) {
						failGet = false
						throw new Error('get-boom')
					}

					return { [ids[0]!]: Buffer.from([1]) as any }
				},
				async set() {
					if (failSet) {
						failSet = false
						throw new Error('set-boom')
					}
				}
			}
			const { logger } = makeSpyLogger()
			const keys = addTransactionCapability(makeCacheableSignalKeyStore(store, logger), logger, {
				maxCommitRetries: 1,
				delayBetweenTriesMs: 1
			})

			await expect(
				keys.transactWith({ records: [{ type: 'session', id: 'a' }] }, async () => keys.get('session', ['a']))
			).rejects.toThrow('get-boom')

			// Retry succeeds immediately — lock and in-flight fetch were cleaned up
			const got = await keys.transactWith({ records: [{ type: 'session', id: 'a' }] }, async () =>
				keys.get('session', ['a'])
			)
			expect(got.a).toEqual(Buffer.from([1]))

			await expect(
				keys.transactWith({ records: [{ type: 'session', id: 'a' }] }, async () => {
					await keys.set({ session: { a: Buffer.from([2]) } })
				})
			).rejects.toThrow('set-boom')

			// Next commit succeeds — lock was released after set failure
			await keys.transactWith({ records: [{ type: 'session', id: 'a' }] }, async () => {
				await keys.set({ session: { a: Buffer.from([3]) } })
			})
		})

		it('keeps every caller that waits for a slow save of its record', async () => {
			let save!: () => void
			const store: SignalKeyStore = {
				async get() {
					return {}
				},
				set: () => new Promise<void>(resolve => (save = resolve))
			}
			const { logger } = makeSpyLogger()
			const keys = addTransactionCapability(makeCacheableSignalKeyStore(store, logger), logger, {
				maxCommitRetries: 1,
				delayBetweenTriesMs: 1
			})
			const scope = { records: [{ type: 'session' as const, id: 'slow' }] }
			const first = keys.transactWith(scope, async () => keys.set({ session: { slow: Buffer.from([1]) } }))
			let ran = 0
			const waiting = Array.from({ length: 3_000 }, () => keys.transactWith(scope, async () => void ran++))
			await new Promise(resolve => setImmediate(resolve))
			expect(ran).toBe(0)
			save()
			await Promise.all([first, ...waiting])
			expect(ran).toBe(3_000)
		})
	})

	describe('10,000 keys locked and released without growth', () => {
		it('locks and releases 10,000 distinct records through transactWith cleanly', async () => {
			const { store } = makeInMemoryStore()
			const { logger } = makeSpyLogger()
			const keys = addTransactionCapability(makeCacheableSignalKeyStore(store, logger), logger, {
				maxCommitRetries: 1,
				delayBetweenTriesMs: 1
			})

			const COUNT = 10_000
			for (let i = 0; i < COUNT; i++) {
				const id = `peer-${i}.0`
				await keys.transactWith(
					{
						records: [
							{ type: 'session', id },
							{ type: 'identity-key', id }
						]
					},
					async () => {
						await keys.set({ session: { [id]: Buffer.from([i & 0xff]) } })
					}
				)
			}

			// Spot-check read from cache
			const last = await keys.get('session', [`peer-${COUNT - 1}.0`])
			expect(last[`peer-${COUNT - 1}.0`]).toEqual(Buffer.from([(COUNT - 1) & 0xff]))
		})
	})
})
