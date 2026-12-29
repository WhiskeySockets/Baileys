/**
 * H6 — Cache writes precede store writes.
 *
 * `makeCacheableSignalKeyStore.set()` writes to the in-memory cache (line 93)
 * BEFORE delegating to `store.set` (line 99). If the durable write throws, the
 * cache holds an uncommitted value, and subsequent `get` calls short-circuit
 * the store read and serve the dirty cache value (line 65). Divergence
 * persists until cache TTL expiry (5 min).
 *
 * Desired behavior: a failed `store.set` must NOT leave the cache observing a
 * value that was never durably persisted.
 *
 * Failing while H6 is unresolved. Flipped to `it(...)` in Stage 4.
 */
import type { SignalDataSet, SignalKeyStore } from '../../Types'
import { makeCacheableSignalKeyStore } from '../../Utils/auth-utils'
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

describe('makeCacheableSignalKeyStore — cache divergence on store failure (H6)', () => {
	it('does not return uncommitted cache value after store.set throws', async () => {
		const persisted: Record<string, Record<string, unknown>> = {}
		let shouldThrow = true

		const flakyStore: SignalKeyStore = {
			async get(type, ids) {
				const bucket = persisted[type] ?? {}
				const out: Record<string, any> = {}
				for (const id of ids) {
					if (id in bucket) out[id] = bucket[id]
				}

				return out
			},
			async set(data: SignalDataSet) {
				if (shouldThrow) {
					shouldThrow = false
					throw new Error('simulated transient durable-store failure')
				}

				for (const type in data) {
					persisted[type] = persisted[type] ?? {}
					const incoming = (data as any)[type] as Record<string, unknown>
					for (const id in incoming) {
						persisted[type][id] = incoming[id]
					}
				}
			}
		}

		const cacheable = makeCacheableSignalKeyStore(flakyStore, silentLogger())

		const id = '1'
		const uncommittedValue = { public: Buffer.from([0xaa]), private: Buffer.from([0xbb]) }

		await expect(cacheable.set({ 'pre-key': { [id]: uncommittedValue as any } })).rejects.toThrow(
			'simulated transient durable-store failure'
		)

		// A reader must NOT observe a value that was never durably persisted.
		const observed = await cacheable.get('pre-key', [id])
		expect(observed).toEqual({})
	})

	it('asks the store again after a save that failed, as it may have been saved', async () => {
		let saved = 'old'
		let failNext = false
		const store: SignalKeyStore = {
			get: async () => ({ peer: saved }) as any,
			set: async (data: SignalDataSet) => {
				saved = data.session!.peer as any
				if (failNext) throw new Error('connection lost before the answer')
			}
		}
		const cacheable = makeCacheableSignalKeyStore(store, silentLogger())
		await cacheable.set({ session: { peer: 'old' as any } })
		failNext = true

		await expect(cacheable.set({ session: { peer: 'new' as any } })).rejects.toThrow('connection lost')
		expect(await cacheable.get('session', ['peer'])).toEqual({ peer: 'new' })
	})

	it('does not remember what a read brought from before a save that failed', async () => {
		let saved = 'old'
		let release!: () => void
		const released = new Promise<void>(resolve => (release = resolve))
		let holdRead = true
		let failNext = false
		const store: SignalKeyStore = {
			get: async () => {
				const value = saved
				if (holdRead) {
					holdRead = false
					await released
				}

				return { peer: value } as any
			},
			set: async (data: SignalDataSet) => {
				if (failNext) throw new Error('store is down')
				saved = data.session!.peer as any
			}
		}
		const cacheable = makeCacheableSignalKeyStore(store, silentLogger())
		const slowRead = cacheable.get('session', ['peer'])
		// until it has read the store
		await new Promise(resolve => setImmediate(resolve))
		await cacheable.set({ session: { peer: 'new' as any } })
		failNext = true
		await expect(cacheable.set({ session: { peer: 'newer' as any } })).rejects.toThrow('store is down')
		release()
		await slowRead

		expect(await cacheable.get('session', ['peer'])).toEqual({ peer: 'new' })
	})

	it('does not remember what a read brought from before the record was deleted', async () => {
		let saved: string | null = 'old'
		let release!: () => void
		const released = new Promise<void>(resolve => (release = resolve))
		const store: SignalKeyStore = {
			get: async () => {
				const value = saved
				if (value) await released
				return (value ? { peer: value } : {}) as any
			},
			set: async (data: SignalDataSet) => {
				saved = data.session!.peer as any
			}
		}
		const cacheable = makeCacheableSignalKeyStore(store, silentLogger())
		const slowRead = cacheable.get('session', ['peer'])
		// until it has read the store
		await new Promise(resolve => setImmediate(resolve))
		await cacheable.set({ session: { peer: null } })
		release()
		await slowRead

		expect(await cacheable.get('session', ['peer'])).toEqual({})
	})

	it('does not remember what was read while the store was being cleared', async () => {
		let saved: string | undefined = 'old'
		const cacheable = makeCacheableSignalKeyStore(
			{
				get: async () => (saved ? { peer: saved } : {}) as any,
				set: async () => {},
				clear: async () => {
					await new Promise(resolve => setTimeout(resolve, 10))
					saved = undefined
				}
			},
			silentLogger()
		)
		const clearing = cacheable.clear!()
		await cacheable.get('session', ['peer'])
		await clearing
		expect(await cacheable.get('session', ['peer'])).toEqual({})
	})

	it('does not answer from the cache while the store is being cleared', async () => {
		let saved: string | undefined = 'old'
		let release!: () => void
		const released = new Promise<void>(resolve => (release = resolve))
		const cacheable = makeCacheableSignalKeyStore(
			{
				get: async () => (saved ? { peer: saved } : {}) as any,
				set: async () => {},
				clear: async () => {
					saved = undefined
					await released
				}
			},
			silentLogger()
		)
		expect(await cacheable.get('session', ['peer'])).toEqual({ peer: 'old' })
		const clearing = cacheable.clear!()
		await new Promise(resolve => setImmediate(resolve))
		// deleted, although the call has not ended
		expect(await cacheable.get('session', ['peer'])).toEqual({})
		release()
		await clearing
	})

	it('deletes nothing when the cache of the app cannot be emptied', async () => {
		let cleared = false
		const cacheable = makeCacheableSignalKeyStore(
			{
				get: async () => ({}),
				set: async () => {},
				clear: async () => {
					cleared = true
				}
			},
			silentLogger(),
			{
				get: () => undefined,
				set: () => {},
				del: () => {},
				flushAll: async () => {
					throw new Error('cache is down')
				}
			}
		)
		await expect(cacheable.clear!()).rejects.toThrow('cache is down')
		expect(cleared).toBe(false)
	})

	it('a get() interleaved between a failed set() and a successful retry does not return the failed value', async () => {
		const delay = (ms: number) => new Promise<void>(r => setTimeout(r, ms))
		const persisted: Record<string, Record<string, unknown>> = {}
		let failNext = true

		const flakyStore: SignalKeyStore = {
			async get(type, ids) {
				const bucket = persisted[type] ?? {}
				const out: Record<string, any> = {}
				for (const id of ids) {
					if (id in bucket) out[id] = bucket[id]
				}

				return out
			},
			async set(data: SignalDataSet) {
				await delay(15)
				if (failNext) {
					failNext = false
					throw new Error('first attempt failed')
				}

				for (const type in data) {
					persisted[type] = persisted[type] ?? {}
					const incoming = (data as any)[type] as Record<string, unknown>
					for (const id in incoming) {
						persisted[type][id] = incoming[id]
					}
				}
			}
		}

		const cacheable = makeCacheableSignalKeyStore(flakyStore, silentLogger())

		const id = '1'
		const v1 = { public: Buffer.from([0x01]), private: Buffer.from([0x02]) }
		const v2 = { public: Buffer.from([0x03]), private: Buffer.from([0x04]) }

		// Kick off the failing set without awaiting, then immediately fire a
		// get against the same record while the in-flight set is still
		// inside `flakyStore.set`'s 15ms delay. Per-record locking serializes
		// the get behind the set — by the time the get acquires the lock the
		// set has already rejected and the cache must NOT hold v1.
		const failingSet = cacheable.set({ 'pre-key': { [id]: v1 as any } })
		await delay(5) // let flakyStore.set begin its 15ms delay
		const interleavedGet = cacheable.get('pre-key', [id])

		await expect(failingSet).rejects.toThrow('first attempt failed')
		expect(await interleavedGet).toEqual({})

		// Now retry with v2. The store accepts on the second call (failNext
		// was already flipped). After it succeeds the cache must observe v2.
		await cacheable.set({ 'pre-key': { [id]: v2 as any } })
		const finalGet = await cacheable.get('pre-key', [id])
		expect(finalGet).toEqual({ [id]: v2 })
	})
})
