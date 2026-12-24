/**
 * H0 — Nested transactions suppress recipient locks.
 *
 * `relayMessage` opens an outer transaction keyed by `meId`, then nested
 * per-recipient `encryptMessage` opens an inner transaction keyed by `jid`.
 * Today `auth-utils.ts:307` detects the existing context and reuses it WITHOUT
 * acquiring the inner key's mutex — so the carefully constructed per-JID Signal
 * serialization is bypassed.
 *
 * Desired behavior: the inner `jid`-keyed body must serialize against any other
 * `jid`-keyed body, regardless of whether it is invoked inside an outer
 * transaction keyed by a different record.
 *
 * Failing while H0 is unresolved. Flipped to `it(...)` in Stage 2.
 */
import { AsyncLocalStorage } from 'async_hooks'
import type { SignalDataSet, SignalKeyStore, SignalKeyStoreWithTransaction } from '../../Types'
import { addTransactionCapability } from '../../Utils/auth-utils'
import type { ILogger } from '../../Utils/logger'

const silentLogger = (): ILogger =>
	({
		level: 'silent',
		child: () => silentLogger(),
		trace: () => {},
		debug: () => {},
		info: () => {},
		warn: () => {},
		error: () => {},
		fatal: () => {}
	}) as unknown as ILogger

const makeInMemoryStore = (): SignalKeyStore => {
	const data: Record<string, Record<string, unknown>> = {}
	return {
		async get(type, ids) {
			const bucket = data[type] ?? {}
			const out: Record<string, any> = {}
			for (const id of ids) {
				if (id in bucket) out[id] = bucket[id]
			}

			return out
		},
		async set(d: SignalDataSet) {
			for (const type in d) {
				data[type] = data[type] ?? {}
				const bucket = data[type]
				const incoming = (d as any)[type] as Record<string, unknown>
				for (const id in incoming) {
					const v = incoming[id]
					if (v === null) delete bucket[id]
					else bucket[id] = v
				}
			}
		}
	}
}

const delay = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

const outsideOf = AsyncLocalStorage.snapshot()

describe('addTransactionCapability — nested-transaction lock suppression (H0)', () => {
	it('serializes inner jid-keyed work against parallel jid-keyed work, even inside an outer meId tx', async () => {
		const keys = addTransactionCapability(makeInMemoryStore(), silentLogger(), {
			maxCommitRetries: 1,
			delayBetweenTriesMs: 1
		})

		const meId = 'me@s.whatsapp.net'
		const jid = 'peer@s.whatsapp.net'

		let activeJidWorkers = 0
		const observedOverlap: number[] = []

		const jidWork = async (label: string) => {
			activeJidWorkers++
			if (activeJidWorkers > 1) observedOverlap.push(activeJidWorkers)
			await delay(25)
			activeJidWorkers--
			void label
		}

		// Path A: outer meId tx wraps an inner jid tx (mirrors relayMessage → encryptMessage).
		const a = keys.transaction(async () => {
			await keys.transaction(async () => {
				await jidWork('A-inner-jid')
			}, jid)
		}, meId)

		// Path B: plain jid tx (mirrors decryptMessage running in parallel).
		const b = keys.transaction(async () => {
			await jidWork('B-jid')
		}, jid)

		await Promise.all([a, b])

		// They share `jid` — they MUST serialize. Today they don't (H0).
		expect(observedOverlap).toEqual([])
	})

	it('serializes nested encrypt-style writes within an outer meId tx against external jid txs', async () => {
		const keys = addTransactionCapability(makeInMemoryStore(), silentLogger(), {
			maxCommitRetries: 1,
			delayBetweenTriesMs: 1
		})

		const meId = 'me@s.whatsapp.net'
		const jid = 'peer@s.whatsapp.net'

		const sessionWrites: Array<{ at: number; from: 'A' | 'B' }> = []
		const t0 = Date.now()

		// Simulates relayMessage's outer meId tx + per-recipient encrypt's inner jid tx
		// performing a session write. If the inner jid lock were actually acquired,
		// this write would serialize against any other jid-keyed write.
		const a = keys.transaction(async () => {
			await keys.transaction(async () => {
				await delay(10)
				await keys.set({ session: { [jid]: Buffer.from([0x01]) } })
				sessionWrites.push({ at: Date.now() - t0, from: 'A' })
			}, jid)
		}, meId)

		// External jid tx writing the same session.
		const b = keys.transaction(async () => {
			await delay(10)
			await keys.set({ session: { [jid]: Buffer.from([0x02]) } })
			sessionWrites.push({ at: Date.now() - t0, from: 'B' })
		}, jid)

		await Promise.all([a, b])

		// Both writes happened; serialization guarantee means the recorded order is
		// stable and one fully completes before the other starts. The audit's H0
		// failure mode is that the writes happen concurrently and the second one
		// silently clobbers the first under last-commit-wins.
		expect(sessionWrites).toHaveLength(2)
		// Stronger property: writes must be more than ~5ms apart (the delay inside
		// the critical section). If they overlap they'd land within 1-2ms of each
		// other.
		const [first, second] = sessionWrites.sort((x, y) => x.at - y.at)
		expect(second!.at - first!.at).toBeGreaterThanOrEqual(8)
	})

	const setup = (saveDelay = 0) => {
		const store = makeInMemoryStore()
		const slowStore: SignalKeyStore = {
			get: store.get,
			set: async data => {
				await delay(saveDelay)
				await store.set(data)
			}
		}
		const keys = addTransactionCapability(slowStore, silentLogger(), { maxCommitRetries: 1, delayBetweenTriesMs: 1 })
		const scope = { records: [{ type: 'session' as const, id: 'peer' }] }
		/** uses the session's next counter, like an encrypt */
		const next = async () => {
			const { peer } = await keys.get('session', ['peer'])
			const used = peer ? peer[0]! : 0
			await delay(1)
			await keys.set({ session: { peer: Buffer.from([used + 1]) } })
			return used
		}

		return { keys, next, inRecords: () => keys.transactWith(scope, next), inKey: () => keys.transaction(next, 'peer') }
	}

	it.each(['inRecords', 'inKey'] as const)('gives calls side by side in one transaction their turn (%s)', async how => {
		const t = setup()
		const used = await t.keys.transaction(() => Promise.all([t[how](), t[how](), t[how]()]), 'me')
		expect(used).toEqual([0, 1, 2])

		// also when the second call comes while the first is running
		const later = await t.keys.transaction(
			() => Promise.all([t[how](), new Promise(resolve => setImmediate(resolve)).then(() => t[how]())]),
			'me'
		)
		expect(later).toEqual([3, 4])
	})

	it('keeps the lock of an inner transaction until the outer one has saved', async () => {
		const t = setup(20)
		const inner = t.keys.transaction(() => t.inRecords(), 'me')
		const outside = t.inRecords()
		expect(await Promise.all([inner, outside])).toEqual([0, 1])
	})

	it('does not hold that lock while the outer transaction waits for the other caller', async () => {
		const t = setup()
		await t.keys.transaction(async () => {
			await t.inRecords()
			await new Promise<void>((resolve, reject) => {
				// not part of this transaction, like the receive path
				outsideOf(() => void t.inRecords().then(() => resolve(), reject))
			})
		}, 'me')
	})

	it('takes the same lock again inside the work that holds it', async () => {
		const t = setup()
		const scope = { records: [{ type: 'session' as const, id: 'peer' }] }
		const used = await t.keys.transaction(() => t.keys.transactWith(scope, () => t.inRecords()), 'me')
		expect(used).toBe(0)
	})

	it('takes a lock again that an inner transaction gave up, for code it left running', async () => {
		const t = setup()
		const scope = { records: [{ type: 'session' as const, id: 'peer' }] }
		await t.keys.transaction(async () => {
			let left!: Promise<number>
			await t.keys.transactWith(scope, async () => {
				left = delay(10).then(() => t.inRecords())
			})
			await delay(5)
			let done = false
			const outside = outsideOf(() =>
				t.keys.transactWith(scope, async () => {
					await delay(20)
					const used = await t.next()
					done = true
					return used
				})
			)
			expect(await left).toBe(1)
			expect(done).toBe(true)
			expect(await outside).toBe(0)
		}, 'me')
	})

	it('reads a record again after locking it when its ID contains a NUL', async () => {
		const { keys } = setup()
		const id = 'a\0b'
		const locked = <T>(work: () => Promise<T>) => keys.transactWith({ records: [{ type: 'session', id }] }, work)
		const write = (value: number) => locked(async () => keys.set({ session: { [id]: Buffer.from([value]) } }))
		await write(1)
		await keys.transaction(async () => {
			await keys.get('session', [id])
			await outsideOf(() => write(2))
			const { [id]: row } = await locked(async () => keys.get('session', [id]))
			expect(row![0]).toBe(2)
		}, 'me')
	})

	const crossed = (keys: ReturnType<typeof setup>['keys']) => {
		const save = (first: string, second: string) => () =>
			keys.transaction(async () => {
				await keys.set({ session: { [first]: Buffer.from([1]) } })
				await delay(1)
				await keys.transaction(async () => keys.set({ session: { [second]: Buffer.from([2]) } }), second)
			}, first)
		return [save('a', 'b'), save('b', 'a')] as const
	}

	it('rejects one of two calls side by side that take their locks in opposite order, and saves nothing', async () => {
		const { keys } = setup()
		const [ab, ba] = crossed(keys)
		await expect(keys.transaction(() => Promise.all([ab(), ba()]), 'me')).rejects.toMatchObject({
			output: { statusCode: 409 }
		})
		await delay(5)
		expect(await keys.get('session', ['a', 'b'])).toEqual({})
		// and the locks are free again
		await ab()
		await ba()
		expect(Object.keys(await keys.get('session', ['a', 'b']))).toEqual(['a', 'b'])
	})

	it('rejects only the later of two separate transactions that take their locks in opposite order', async () => {
		const { keys } = setup()
		const [ab, ba] = crossed(keys)
		const results = await Promise.allSettled([ab(), ba()])
		expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected'])
	})

	it('reads a record again whose lock it gave up, but keeps its own changes', async () => {
		const { keys } = setup()
		const row = (value: number) => ({ session: { peer: Buffer.from([value]) } })
		const locked = <T>(work: () => Promise<T>) =>
			keys.transactWith({ records: [{ type: 'session', id: 'peer' }] }, work)
		const read = async () => (await keys.get('session', ['peer']))['peer']![0]

		await keys.set(row(1))
		await keys.transaction(async () => {
			expect(await locked(read)).toBe(1)
			await delay(5)
			await outsideOf(() => locked(async () => keys.set(row(2))))
			expect(await locked(read)).toBe(2)

			await locked(async () => keys.set(row(3)))
			expect(await locked(read)).toBe(3)
		}, 'me')
		expect(await read()).toBe(3)
	})

	it('gives work that nobody waited for a transaction of its own once the outer one has ended', async () => {
		const t = setup()
		let late!: Promise<number>
		let release!: () => void
		const blocker = t.keys.transactWith({ records: [{ type: 'session', id: 'peer' }] }, async () => {
			await new Promise<void>(resolve => (release = resolve))
		})
		await t.keys.transaction(async () => {
			// waits for the blocker
			late = t.inRecords()
		}, 'me')
		release()
		await blocker
		expect(await late).toBe(0)
		// saved, so its counter is not used again
		expect(await t.inRecords()).toBe(1)
	})

	it.each([true, false])(
		'gives work that starts later its own transaction, or a 409 (outer saved: %s)',
		async saved => {
			const t = setup()
			const late: Promise<number>[] = []
			let started!: () => void
			const allStarted = new Promise<void>(resolve => (started = resolve))
			const outer = t.keys.transaction(async () => {
				setTimeout(() => {
					for (let i = 0; i < 3; i++) late.push(t.inRecords().catch(error => error.output.statusCode))
					started()
				}, 20)
				if (!saved) throw new Error('the outer one failed')
			}, 'me')
			await outer.catch(() => {})
			await allStarted
			// started outside of it, so it is not affected
			late.push(t.inRecords())
			expect(await Promise.all(late)).toEqual(saved ? [0, 1, 2, 3] : [409, 409, 409, 0])
		}
	)

	it('does not keep what a read brought from before the record was locked again', async () => {
		const store = makeInMemoryStore()
		let release: (() => void) | undefined
		let hold = false
		const keys = addTransactionCapability(
			{
				get: async (type, ids) => {
					const rows = await store.get(type, ids)
					if (hold) {
						hold = false
						await new Promise<void>(resolve => (release = resolve))
					}

					return rows
				},
				set: store.set
			},
			silentLogger(),
			{ maxCommitRetries: 1, delayBetweenTriesMs: 1 }
		)
		const row = (value: number) => ({ session: { peer: Buffer.from([value]) } })
		const locked = <T>(work: () => Promise<T>) =>
			keys.transactWith({ records: [{ type: 'session', id: 'peer' }] }, work)
		const read = async () => (await keys.get('session', ['peer']))['peer']![0]

		await keys.set(row(1))
		await keys.transaction(async () => {
			let slow!: Promise<number | undefined>
			hold = true
			await locked(async () => {
				slow = read()
			})
			await delay(5)
			await outsideOf(() => locked(async () => keys.set(row(2))))
			await locked(async () => {
				expect(await read()).toBe(2)
				release!()
				expect(await slow).toBe(2)
				expect(await read()).toBe(2)
			})
		}, 'me')
	})

	it.each(['started during the save', 'waiting since before it'])(
		'gives work that nobody waited for a 409 when the save of the outer transaction fails (%s)',
		async when => {
			const store = makeInMemoryStore()
			let failNext = false
			const keys = addTransactionCapability(
				{
					get: store.get,
					set: async data => {
						if (!failNext) return store.set(data)
						failNext = false
						await delay(30)
						throw new Error('store is down')
					}
				},
				silentLogger(),
				{ maxCommitRetries: 1, delayBetweenTriesMs: 1 }
			)
			const save = () =>
				keys.transactWith({ records: [{ type: 'session', id: 'peer' }] }, async () =>
					keys.set({ session: { peer: Buffer.from([1]) } })
				)
			const blocker = keys.transactWith({ records: [{ type: 'session', id: 'peer' }] }, () => delay(10))
			failNext = true
			let late!: Promise<unknown>
			const outer = keys.transaction(async () => {
				const start = () => {
					late = save().catch(error => error.output?.statusCode)
				}

				if (when === 'started during the save') setTimeout(start, 5)
				else start()
				await keys.set({ session: { other: Buffer.from([1]) } })
			}, 'me')

			await expect(outer).rejects.toThrow('store is down')
			await blocker
			expect(await late).toBe(409)
			expect(await keys.get('session', ['peer', 'other'])).toEqual({})
		}
	)

	it.each(['a transaction', 'the lock already'])(
		'fails work with %s that writes after the outer transaction has ended',
		async how => {
			const t = setup()
			let late!: Promise<number>
			const outer = () => {
				const slow = async () => {
					await delay(10)
					return t.next()
				}

				late = t.keys.transactWith({ records: [{ type: 'session', id: 'peer' }] }, slow)
				late.catch(() => {})
			}

			if (how === 'a transaction') await t.keys.transaction(async () => outer(), 'me')
			else await t.keys.transactWith({ records: [{ type: 'session', id: 'peer' }] }, async () => outer())
			await expect(late).rejects.toMatchObject({ output: { statusCode: 409 } })
			expect(await t.inRecords()).toBe(0)
		}
	)

	it.each(['a transaction', 'transactWith'] as const)('is over for code that outlives %s', async how => {
		const run = (keys: SignalKeyStoreWithTransaction, work: () => Promise<void>) =>
			how === 'a transaction'
				? keys.transaction(work, 'peer')
				: keys.transactWith!({ records: [{ type: 'session', id: 'peer' }] }, work)

		for (const fails of [false, true]) {
			const store = makeInMemoryStore()
			const keys = addTransactionCapability(store, silentLogger(), { maxCommitRetries: 1, delayBetweenTriesMs: 1 })
			const set = store.set.bind(store)
			let duringSave: boolean | undefined
			let continueSave!: () => void
			const saving = new Promise<void>(resolve => (continueSave = resolve))
			store.set = async data => {
				await saving
				if (fails) throw new Error('store is down')
				await set(data)
			}

			const told: string[] = []
			const during: boolean[] = []
			let late!: Promise<void>
			const transaction = run(keys, async () => {
				during.push(keys.isInTransaction())
				await keys.set({ session: { peer: Buffer.from([1]) } })
				late = (async () => {
					await delay(5)
					duringSave = keys.isInTransaction()
					keys.onTransactionEnd!(saved => void told.push(`during the save: ${saved}`))
					continueSave()
					await delay(5)
					during.push(keys.isInTransaction())
					keys.onTransactionEnd!(() => {
						throw new Error('listener failed')
					})
					keys.onTransactionEnd!(saved => void told.push(`after the save: ${saved}`))
				})()
			})
			await (fails ? expect(transaction).rejects.toThrow('store is down') : transaction)
			await late
			await delay(5)
			expect(during).toEqual([true, false])
			expect(duringSave).toBe(false)
			expect(told).toEqual([`during the save: ${!fails}`, `after the save: ${!fails}`])
		}
	})

	it('is not failed by a listener that throws after the save, and tells the others', async () => {
		const store = makeInMemoryStore()
		const keys = addTransactionCapability(store, silentLogger(), { maxCommitRetries: 1, delayBetweenTriesMs: 1 })
		const told: boolean[] = []
		const work = async () => {
			await keys.set({ session: { peer: Buffer.from([1]) } })
			keys.onTransactionEnd!(() => {
				throw new Error('listener failed')
			})
			keys.onTransactionEnd!(saved => void told.push(saved))
		}

		await keys.transaction(work, 'peer')
		await keys.transactWith({ records: [{ type: 'session', id: 'peer' }] }, work)
		expect(told).toEqual([true, true])
	})
})
