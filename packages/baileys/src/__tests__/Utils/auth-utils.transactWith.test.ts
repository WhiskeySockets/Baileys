/**
 * Stage 2 — `transactWith` API contract.
 *
 * Pins the record-scoped transaction surface that replaces the deprecated
 * `transaction(work, key: string)` API. Captures:
 *   - explicit `records` list drives lock acquisition;
 *   - inner-scope records already held by an outer scope are NOT re-acquired
 *     (re-entry safety);
 *   - records NOT held by the outer ARE acquired (H0 closure);
 *   - mutations from nested calls share the outer's accumulator;
 *   - throws roll back the entire outer transaction (no commit);
 *   - sealed contexts reject detached-async writes (M5 hardening).
 */
import { jest } from '@jest/globals'
import type { SignalDataSet, SignalKeyStore } from '../../Types'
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

const delay = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

const makeStore = () => {
	const data: Record<string, Record<string, unknown>> = {}
	const setCalls: SignalDataSet[] = []
	const store: SignalKeyStore = {
		async get(type, ids) {
			const bucket = data[type] ?? {}
			const out: Record<string, any> = {}
			for (const id of ids) {
				if (id in bucket) out[id] = bucket[id]
			}

			return out
		},
		async set(d: SignalDataSet) {
			// Shallow snapshot so later mutations to the live object don't bleed in.
			const snapshot: SignalDataSet = {}
			for (const type in d) {
				const incoming = (d as any)[type] as Record<string, unknown>
				const bucket: Record<string, unknown> = {}
				for (const id in incoming) bucket[id] = incoming[id]
				;(snapshot as any)[type] = bucket
			}

			setCalls.push(snapshot)
			for (const type in d) {
				data[type] = data[type] ?? {}
				const incoming = (d as any)[type] as Record<string, unknown>
				for (const id in incoming) {
					const v = incoming[id]
					if (v === null) delete data[type][id]
					else data[type][id] = v
				}
			}
		}
	}
	return { store, data, setCalls }
}

describe('addTransactionCapability — transactWith', () => {
	it('keeps changes and deletions made while a store read is in flight', async () => {
		const { store, setCalls } = makeStore()
		const ids = ['a.0', 'b.0', 'c.0']
		await store.set({
			session: { 'a.0': Buffer.from('old'), 'b.0': Buffer.from('deleted'), 'c.0': Buffer.from('kept') }
		})
		let started!: () => void
		let finish!: () => void
		const pending = new Promise<void>(resolve => (started = resolve))
		const gate = new Promise<void>(resolve => (finish = resolve))
		let reads = 0
		const slow: SignalKeyStore = {
			...store,
			async get(type, requested) {
				reads++
				const result = await store.get(type, requested)
				started()
				await gate
				return result
			}
		}
		const keys = addTransactionCapability(slow, silentLogger(), { maxCommitRetries: 1, delayBetweenTriesMs: 1 })
		const changes = { session: { 'a.0': Buffer.from('new'), 'b.0': null } }
		const expected = { 'a.0': Buffer.from('new'), 'c.0': Buffer.from('kept') }
		await keys.transactWith({ records: ids.map(id => ({ type: 'session', id })) }, async () => {
			const read = keys.get('session', ids)
			await pending
			await keys.set(changes)
			finish()
			expect(await read).toEqual(expected)
			expect(await keys.get('session', ids)).toEqual(expected)
		})
		expect(reads).toBe(1)
		expect(setCalls).toEqual([expect.anything(), changes])
	})

	it('keeps the result of a locked read queued behind an older read', async () => {
		const { store } = makeStore()
		const ids = ['changed', 'added', 'removed']
		await store.set({ session: { changed: Buffer.from('old'), removed: Buffer.from('old') } })
		let started!: () => void
		let finish!: () => void
		const pending = new Promise<void>(resolve => (started = resolve))
		const gate = new Promise<void>(resolve => (finish = resolve))
		let reads = 0
		const keys = addTransactionCapability(
			{
				...store,
				async get(type, requested) {
					reads++
					const found = await store.get(type, requested)
					started()
					await gate
					return found
				}
			},
			silentLogger(),
			{ maxCommitRetries: 1, delayBetweenTriesMs: 1 }
		)
		const expected = { changed: Buffer.from('new'), added: Buffer.from('new') }
		await keys.transaction(async () => {
			const early = keys.get('session', ids)
			await pending
			await store.set({ session: { ...expected, removed: null } })
			const nested = keys.transactWith({ records: ids.map(id => ({ type: 'session', id })) }, async () => {
				const read = keys.get('session', ids)
				finish()
				return read
			})
			await early
			expect(await nested).toEqual(expected)
			expect(await keys.get('session', ids)).toEqual(expected)
			expect(reads).toBe(2)
		}, 'outer')
	})

	it('reuses extra records returned by the store in the same transaction', async () => {
		const { store } = makeStore()
		const x = Buffer.from('first')
		const y = Buffer.from('second')
		const get = jest.spyOn(store, 'get').mockResolvedValue({ x, y })
		const keys = addTransactionCapability(store, silentLogger(), { maxCommitRetries: 1, delayBetweenTriesMs: 1 })
		await keys.transaction(async () => {
			expect(await keys.get('session', ['x'])).toEqual({ x })
			expect(await keys.get('session', ['y'])).toEqual({ y })
			expect(get).toHaveBeenCalledTimes(1)
		}, 'app')
	})

	it('reads a missing key once when the store explicitly returns undefined for it', async () => {
		const { store, data } = makeStore()
		data.session = { missing: undefined }
		const get = jest.spyOn(store, 'get')
		const keys = addTransactionCapability(store, silentLogger(), { maxCommitRetries: 1, delayBetweenTriesMs: 1 })
		await keys.transactWith({ records: [{ type: 'session', id: 'missing' }] }, async () => {
			expect(await keys.get('session', ['missing'])).toEqual({})
			expect(await keys.get('session', ['missing'])).toEqual({})
			expect(get).toHaveBeenCalledTimes(1)
		})
	})

	it('accepts a custom store returning undefined for a miss', async () => {
		const { store } = makeStore()
		store.get = async () => undefined as never
		const keys = addTransactionCapability(store, silentLogger(), { maxCommitRetries: 1, delayBetweenTriesMs: 1 })
		expect(await keys.transaction(async () => keys.get('session', ['missing']), 'app')).toEqual({})
	})

	it('acquires record locks before invoking work', async () => {
		const { store } = makeStore()
		const keys = addTransactionCapability(store, silentLogger(), {
			maxCommitRetries: 1,
			delayBetweenTriesMs: 1
		})

		let active = 0
		let overlap = false
		const work = async () => {
			active++
			if (active > 1) overlap = true
			await delay(15)
			active--
		}

		await Promise.all([
			keys.transactWith({ records: [{ type: 'session', id: 'peer' }] }, work),
			keys.transactWith({ records: [{ type: 'session', id: 'peer' }] }, work),
			keys.transactWith({ records: [{ type: 'session', id: 'peer' }] }, work)
		])

		expect(overlap).toBe(false)
	})

	it('different records proceed in parallel', async () => {
		const { store } = makeStore()
		const keys = addTransactionCapability(store, silentLogger(), {
			maxCommitRetries: 1,
			delayBetweenTriesMs: 1
		})

		let maxConcurrency = 0
		let active = 0
		const work = async () => {
			active++
			if (active > maxConcurrency) maxConcurrency = active
			await delay(15)
			active--
		}

		await Promise.all([
			keys.transactWith({ records: [{ type: 'session', id: 'a' }] }, work),
			keys.transactWith({ records: [{ type: 'session', id: 'b' }] }, work),
			keys.transactWith({ records: [{ type: 'session', id: 'c' }] }, work)
		])

		// Three records, three independent locks, 15ms work each — under
		// correct per-record locking all three are in-flight simultaneously.
		// `>= 2` would pass even if one of the records erroneously serialized
		// against another.
		expect(maxConcurrency).toBe(3)
	})

	it('commits mutations to the underlying store in a single state.set call on success', async () => {
		const { store, setCalls } = makeStore()
		const keys = addTransactionCapability(store, silentLogger(), {
			maxCommitRetries: 1,
			delayBetweenTriesMs: 1
		})

		await keys.transactWith({ records: [{ type: 'session', id: 'a' }] }, async () => {
			await keys.set({ session: { a: Buffer.from([1]) as any } })
			await keys.set({ session: { a: Buffer.from([2]) as any } })
		})

		expect(setCalls).toHaveLength(1)
		expect(Buffer.from((setCalls[0] as any).session.a)).toEqual(Buffer.from([2]))
	})

	it('keeps transactions apart that start next to each other in the same outer one', async () => {
		const { store, data } = makeStore()
		data.session = { a: Uint8Array.of(0) }
		const keys = addTransactionCapability(store, silentLogger(), { maxCommitRetries: 1, delayBetweenTriesMs: 1 })
		let active = 0
		let most = 0
		const increment = () =>
			keys.transactWith(
				{
					records: [
						{ type: 'session', id: 'a' },
						{ type: 'session', id: 'b' }
					]
				},
				async () => {
					most = Math.max(most, ++active)
					const { a } = await keys.get('session', ['a'])
					await delay(1)
					await keys.set({ session: { a: Uint8Array.of(a![0]! + 1) } })
					active--
				}
			)

		await keys.transaction(() => Promise.all([increment(), increment()]), 'outer')
		expect(most).toBe(1)
		expect(data.session.a).toEqual(Uint8Array.of(2))
	})

	it('does not commit on throw — mutations are rolled back', async () => {
		const { store, setCalls } = makeStore()
		const keys = addTransactionCapability(store, silentLogger(), {
			maxCommitRetries: 1,
			delayBetweenTriesMs: 1
		})

		await expect(
			keys.transactWith({ records: [{ type: 'session', id: 'a' }] }, async () => {
				await keys.set({ session: { a: Buffer.from([1]) as any } })
				throw new Error('boom')
			})
		).rejects.toThrow('boom')

		expect(setCalls).toHaveLength(0)
	})

	describe('nested scope', () => {
		it('bypasses lock re-acquisition when the inner record is already held by the outer scope', async () => {
			const { store } = makeStore()
			const keys = addTransactionCapability(store, silentLogger(), {
				maxCommitRetries: 1,
				delayBetweenTriesMs: 1
			})

			let nestedRan = false
			await keys.transactWith({ records: [{ type: 'session', id: 'a' }] }, async () => {
				// If transactWith tried to re-acquire `session:a`, this would deadlock.
				await keys.transactWith({ records: [{ type: 'session', id: 'a' }] }, async () => {
					nestedRan = true
				})
			})

			expect(nestedRan).toBe(true)
		})

		it('acquires inner records that are NOT held by the outer scope (H0 closure)', async () => {
			const { store } = makeStore()
			const keys = addTransactionCapability(store, silentLogger(), {
				maxCommitRetries: 1,
				delayBetweenTriesMs: 1
			})

			let activeOnB = 0
			let overlap = false

			const path1 = keys.transactWith({ records: [{ type: 'session', id: 'a' }] }, async () => {
				await keys.transactWith({ records: [{ type: 'session', id: 'b' }] }, async () => {
					activeOnB++
					if (activeOnB > 1) overlap = true
					await delay(15)
					activeOnB--
				})
			})

			const path2 = keys.transactWith({ records: [{ type: 'session', id: 'b' }] }, async () => {
				activeOnB++
				if (activeOnB > 1) overlap = true
				await delay(15)
				activeOnB--
			})

			await Promise.all([path1, path2])

			expect(overlap).toBe(false)
		})

		it('mutations from nested writes commit in the outermost transaction', async () => {
			const { store, setCalls } = makeStore()
			const keys = addTransactionCapability(store, silentLogger(), {
				maxCommitRetries: 1,
				delayBetweenTriesMs: 1
			})

			await keys.transactWith(
				{
					records: [
						{ type: 'session', id: 'a' },
						{ type: 'session', id: 'b' }
					]
				},
				async () => {
					await keys.transactWith({ records: [{ type: 'session', id: 'a' }] }, async () => {
						await keys.set({ session: { a: Buffer.from([1]) as any } })
					})
					await keys.transactWith({ records: [{ type: 'session', id: 'b' }] }, async () => {
						await keys.set({ session: { b: Buffer.from([2]) as any } })
					})
				}
			)

			// One commit, covering both nested writes.
			expect(setCalls).toHaveLength(1)
			expect(Buffer.from((setCalls[0] as any).session.a)).toEqual(Buffer.from([1]))
			expect(Buffer.from((setCalls[0] as any).session.b)).toEqual(Buffer.from([2]))
		})
	})

	describe('M5 detached-async hardening', () => {
		it('drops writes from detached async after the transaction has sealed', async () => {
			const { store, setCalls } = makeStore()
			const keys = addTransactionCapability(store, silentLogger(), {
				maxCommitRetries: 1,
				delayBetweenTriesMs: 1
			})

			let detachedCompleted: ((v: void) => void) | null = null
			let detachedErr: unknown
			const detached = new Promise<void>(resolve => {
				detachedCompleted = resolve
			})

			await keys.transactWith({ records: [{ type: 'session', id: 'a' }] }, async () => {
				// Intentional anti-pattern: schedule async work without awaiting it.
				// After the outer work() resolves, the ALS context is sealed; this
				// detached write must NOT mutate already-committed state.
				void (async () => {
					try {
						await delay(20)
						await keys.set({ session: { a: Buffer.from([0xff]) as any } })
					} catch (err) {
						detachedErr = err
					} finally {
						// Always signal completion so the test doesn't hang on
						// an unhandled rejection from the detached write.
						detachedCompleted?.()
					}
				})()

				await keys.set({ session: { a: Buffer.from([0x01]) as any } })
			})

			await detached
			expect(detachedErr).toBeUndefined()

			expect(setCalls).toHaveLength(1)
			expect(Buffer.from((setCalls[0] as any).session.a)).toEqual(Buffer.from([0x01]))
		})
	})

	describe('number of tries', () => {
		const setUp = (maxCommitRetries: number) => {
			const made = makeStore()
			const keys = addTransactionCapability(made.store, silentLogger(), { maxCommitRetries, delayBetweenTriesMs: 1 })
			const save = () =>
				keys.transactWith({ records: [{ type: 'session', id: 'a' }] }, async () => {
					await keys.set({ session: { a: Buffer.from([1]) } })
				})
			return { ...made, save }
		}

		const failingSetUp = (maxCommitRetries: number) => {
			const { store, save } = setUp(maxCommitRetries)
			const made = { tries: 0, save }
			store.set = async () => {
				made.tries++
				throw new Error('disk full')
			}

			return made
		}

		// apps in plain JavaScript can leave the option out
		const withoutRetry = [0, -1, -Infinity, NaN, undefined as unknown as number]

		it.each(withoutRetry)('saves with one try for %p', async maxCommitRetries => {
			const { setCalls, save } = setUp(maxCommitRetries)
			await save()
			expect(setCalls).toHaveLength(1)
		})

		it.each(withoutRetry)('gives the error of that try for %p', async maxCommitRetries => {
			const failing = failingSetUp(maxCommitRetries)
			await expect(failing.save()).rejects.toThrow('disk full')
			expect(failing.tries).toBe(1)
		})

		it('gives the error of the last try for a number that is not whole', async () => {
			const failing = failingSetUp(1.5)
			await expect(failing.save()).rejects.toThrow('disk full')
			expect(failing.tries).toBe(2)
		})
	})

	describe('interop with deprecated `transaction(work, key)` API', () => {
		it('a legacy outer transaction does not bypass the inner transactWith record lock', async () => {
			const { store } = makeStore()
			const keys = addTransactionCapability(store, silentLogger(), {
				maxCommitRetries: 1,
				delayBetweenTriesMs: 1
			})

			let active = 0
			let overlap = false

			const path1 = keys.transaction(async () => {
				await keys.transactWith({ records: [{ type: 'session', id: 'shared' }] }, async () => {
					active++
					if (active > 1) overlap = true
					await delay(15)
					active--
				})
			}, 'legacy-outer')

			const path2 = keys.transactWith({ records: [{ type: 'session', id: 'shared' }] }, async () => {
				active++
				if (active > 1) overlap = true
				await delay(15)
				active--
			})

			await Promise.all([path1, path2])

			expect(overlap).toBe(false)
		})
	})
})
