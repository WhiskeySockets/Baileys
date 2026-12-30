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

	it('does not remember what a read brought from before a save that has left the cache since', async () => {
		let row = 'old'
		let finishRead!: () => void
		const slowRead = new Promise<void>(resolve => {
			finishRead = resolve
		})
		let slow = true
		const store = {
			get: async (_: string, ids: string[]) => {
				const value = row
				if (slow) await slowRead
				return Object.fromEntries(ids.map(id => [id, value]))
			},
			set: async (data: { session: { [id: string]: string } }) => {
				row = data.session.a!
			}
		} as unknown as SignalKeyStore
		const rows = new Map<string, unknown>()
		const cacheable = makeCacheableSignalKeyStore(store, silentLogger(), {
			get: <T>(key: string) => rows.get(key) as T | undefined,
			set: (key, value) => void rows.set(key, value),
			del: key => void rows.delete(key),
			flushAll: () => rows.clear()
		})
		const read = cacheable.get('session', ['a'])
		// until it has read the store
		await new Promise(resolve => setImmediate(resolve))
		slow = false
		await cacheable.set({ session: { a: 'new' as unknown as Uint8Array } })
		// a small cache makes room for other records
		rows.clear()
		finishRead()
		await read
		expect(await cacheable.get('session', ['a'])).toEqual({ a: 'new' })
	})

	/** A store with the record `a` and `b`, whose reads take their values at once and give them when told to */
	const makeHeldStore = (rows: Record<string, string | null>) => {
		const ends: (() => void)[] = []
		const held = { isHeld: true, ends, reads: 0 }
		const store = {
			get: async (_: string, ids: string[]) => {
				held.reads++
				const found = Object.fromEntries(ids.filter(id => rows[id]).map(id => [id, rows[id]]))
				if (held.isHeld) await new Promise<void>(resolve => ends.push(resolve))
				return found
			},
			set: async (data: { session: Record<string, string | null> }) => void Object.assign(rows, data.session),
			clear: async () => {
				for (const id in rows) delete rows[id]
			}
		} as unknown as SignalKeyStore
		return { store, held }
	}

	const settled = () => new Promise(resolve => setImmediate(resolve))
	const value = (text: string) => text as unknown as Uint8Array

	it('remembers the newest of two reads, also when the older one ends last', async () => {
		const rows: Record<string, string | null> = { a: 'old' }
		const { store, held } = makeHeldStore(rows)
		const values = new Map<string, unknown>()
		const cacheable = makeCacheableSignalKeyStore(store, silentLogger(), {
			get: <T>(key: string) => values.get(key) as T | undefined,
			set: (key, value) => void values.set(key, value),
			del: key => void values.delete(key),
			flushAll: () => values.clear()
		})
		const older = cacheable.get('session', ['a'])
		await settled()
		// by another process, so this cache isn't told
		rows.a = 'new'
		const newer = cacheable.get('session', ['a'])
		await settled()
		held.ends[1]!()
		expect(await newer).toEqual({ a: 'new' })
		// a small cache makes room for other records
		values.clear()
		held.ends[0]!()
		await older
		held.isHeld = false
		expect(await cacheable.get('session', ['a'])).toEqual({ a: 'new' })
		expect(await cacheable.get('session', ['a'])).toEqual({ a: 'new' })
		expect(held.reads).toBe(3)
	})

	it.each(['first', 'second'])('remembers what a read found when the %s of two fails', async which => {
		const { store, held } = makeHeldStore({ a: 'value' })
		const { get } = store
		let isFailing = which === 'first'
		store.get = async (type, ids) => {
			const fails = isFailing
			isFailing = !isFailing
			const found = await get(type, ids)
			if (fails) throw new Error('store is down')
			return found
		}

		const cacheable = makeCacheableSignalKeyStore(store, silentLogger())
		const reads = [cacheable.get('session', ['a']), cacheable.get('session', ['a'])]
		const [failing, good] = which === 'first' ? [0, 1] : [1, 0]
		await settled()
		held.ends[failing]!()
		await expect(reads[failing]).rejects.toThrow('store is down')
		held.ends[good]!()
		expect(await reads[good]).toEqual({ a: 'value' })
		expect(await cacheable.get('session', ['a'])).toEqual({ a: 'value' })
		expect(held.reads).toBe(2)
	})

	it('remembers a record that is always being read', async () => {
		const { store, held } = makeHeldStore({ a: 'value' })
		const cacheable = makeCacheableSignalKeyStore(store, silentLogger())
		const reads: unknown[] = []
		for (let i = 0; i < 10; i++) {
			reads.push(cacheable.get('session', ['a']))
			await settled()
			// each read ends after the next one has begun
			if (i > 0) held.ends[i - 1]?.()
			await settled()
		}

		held.ends.forEach(end => end())
		await Promise.all(reads)
		expect(held.reads).toBe(2)
	})

	it('does not remember an older value while a later read runs', async () => {
		const { store, held } = makeHeldStore({ a: 'old' })
		const cacheable = makeCacheableSignalKeyStore(store, silentLogger())
		const older = cacheable.get('session', ['a'])
		await settled()
		await cacheable.set({ session: { a: null } })
		const later = cacheable.get('session', ['a'])
		await settled()
		held.ends[0]!()
		await older
		held.isHeld = false
		expect(await cacheable.get('session', ['a'])).toEqual({})
		held.ends[1]!()
		await later
	})

	it('remembers only the records of a read that did not change meanwhile', async () => {
		const { store, held } = makeHeldStore({ a: 'old', b: 'old', c: 'old' })
		const cacheable = makeCacheableSignalKeyStore(store, silentLogger())
		const read = cacheable.get('session', ['a', 'b', 'c'])
		await settled()
		held.isHeld = false
		await cacheable.set({ session: { a: null } })
		held.ends[0]!()
		await read
		expect(await cacheable.get('session', ['b', 'c'])).toEqual({ b: 'old', c: 'old' })
		expect(held.reads).toBe(1)
		expect(await cacheable.get('session', ['a'])).toEqual({})
	})

	it('does not remember what a read brought from before a save that failed after saving', async () => {
		const { store, held } = makeHeldStore({ a: 'old' })
		const failing = {
			...store,
			set: async (data: Parameters<SignalKeyStore['set']>[0]) => {
				await store.set(data)
				throw new Error('connection lost')
			}
		}
		const cacheable = makeCacheableSignalKeyStore(failing, silentLogger())
		const read = cacheable.get('session', ['a'])
		await settled()
		held.isHeld = false
		await expect(cacheable.set({ session: { a: value('new') } })).rejects.toThrow('connection lost')
		held.ends[0]!()
		await read
		expect(await cacheable.get('session', ['a'])).toEqual({ a: 'new' })
	})

	it('does not remember what a read brought from before the store was cleared', async () => {
		const { store, held } = makeHeldStore({ a: 'old' })
		const cacheable = makeCacheableSignalKeyStore(store, silentLogger())
		const read = cacheable.get('session', ['a'])
		await settled()
		held.isHeld = false
		await cacheable.clear!()
		held.ends[0]!()
		await read
		expect(await cacheable.get('session', ['a'])).toEqual({})
	})

	it('does not remember what the key store of an earlier socket read before a save, if both have the same cache', async () => {
		const { store, held } = makeHeldStore({ a: 'old' })
		const rows = new Map<string, unknown>()
		const cache = {
			get: <T>(key: string) => rows.get(key) as T | undefined,
			set: (key: string, value: unknown) => void rows.set(key, value),
			del: (key: string) => void rows.delete(key),
			flushAll: () => rows.clear()
		}
		const read = makeCacheableSignalKeyStore(store, silentLogger(), cache).get('session', ['a'])
		await settled()
		held.isHeld = false
		const next = makeCacheableSignalKeyStore(store, silentLogger(), cache)
		await next.set({ session: { a: value('new') } })
		// it left the cache again
		rows.clear()
		held.ends[0]!()
		await read
		expect(await next.get('session', ['a'])).toEqual({ a: 'new' })
	})

	it('does not remember an older value after the cache of the app failed in the middle of a save', async () => {
		const { store, held } = makeHeldStore({ a: 'old', b: 'old' })
		const rows = new Map<string, unknown>()
		let fails = true
		const cacheable = makeCacheableSignalKeyStore(store, silentLogger(), {
			get: async <T>(key: string) => rows.get(key) as T,
			set: async (key, value) => {
				if (fails) throw new Error('cache is gone')
				rows.set(key, value)
			},
			del: async key => void rows.delete(key),
			flushAll: async () => rows.clear()
		})
		const read = cacheable.get('session', ['b'])
		await settled()
		held.isHeld = false
		await expect(cacheable.set({ session: { a: value('new'), b: value('new') } })).rejects.toThrow('cache is gone')
		fails = false
		held.ends[0]!()
		await read
		expect(await cacheable.get('session', ['b'])).toEqual({ b: 'new' })
	})

	it('reports the error of a cache of the app at once, also when that never answers to a removal', async () => {
		const stored = new Map<string, any>()
		const store: SignalKeyStore = {
			get: async (_type, ids) => Object.fromEntries(ids.filter(id => stored.has(id)).map(id => [id, stored.get(id)])),
			set: async ({ session = {} }) => Object.entries(session).forEach(([id, value]) => stored.set(id, value))
		}
		const keys = makeCacheableSignalKeyStore(store, silentLogger(), {
			get: async () => Buffer.from([1]) as any,
			set: async () => {
				throw new Error('cache unavailable')
			},
			del: () => new Promise<void>(() => {}),
			flushAll: async () => {}
		})
		for (const [value, result] of [
			[Buffer.from([2]), 'cache unavailable'],
			// the cache isn't used for it any more
			[Buffer.from([3]), 'saved']
		] as const) {
			const saved = Promise.resolve(keys.set({ session: { a: value } })).then(
				() => 'saved',
				(error: Error) => error.message
			)
			const blocked = new Promise(resolve => setTimeout(() => resolve('blocked'), 50))
			expect(await Promise.race([saved, blocked])).toBe(result)
			expect(await keys.get('session', ['a'])).toEqual({ a: value })
		}
	})

	describe('with the same cache behind the key stores of two sockets', () => {
		/** the first write that the cache gets waits until it is let in */
		const connectTwice = () => {
			const rows: Record<string, string | null> = { a: 'old' }
			const { store, held } = makeHeldStore(rows)
			held.isHeld = false
			const values = new Map<string, unknown>()
			const state = { isLate: true, canDelete: true, letIn: undefined as (() => void) | undefined }
			const cache = {
				get: async <T>(key: string) => values.get(key) as T,
				set: async (key: string, value: unknown) => {
					if (state.isLate) {
						state.isLate = false
						await new Promise<void>(resolve => (state.letIn = resolve))
					}

					values.set(key, value)
				},
				del: async (key: string) => {
					if (!state.canDelete) throw new Error('cache is gone')
					values.delete(key)
				},
				flushAll: async () => values.clear()
			}
			const connect = () => makeCacheableSignalKeyStore(store, silentLogger(), cache)
			return { old: connect(), next: connect(), connect, store, held, state, values }
		}

		it.each(['read', 'save'])(
			'uses the newer save when the cache gets the value of an older %s after it',
			async what => {
				const { old, next, held, state, values } = connectTwice()
				const older = what === 'read' ? old.get('session', ['a']) : old.set({ session: { a: value('older') } })
				await settled()
				expect(state.letIn).toBeDefined()
				// the cache may never answer, so this doesn't wait for it
				await next.set({ session: { a: value('new') } })
				expect(await next.get('session', ['a'])).toEqual({ a: 'new' })
				state.letIn!()
				for (let i = 0; i < 5; i++) {
					expect(await next.get('session', ['a'])).toEqual({ a: 'new' })
				}

				await older
				await settled()
				// from now on the cache is used again
				await next.get('session', ['a'])
				expect([...values.values()]).toEqual(['new'])
				const { reads } = held
				expect(await next.get('session', ['a'])).toEqual({ a: 'new' })
				expect(held.reads).toBe(reads)
			}
		)

		it('uses only the store until a value that can be old has left the cache', async () => {
			const { old, next, connect, store, state, values } = connectTwice()
			state.isLate = false
			await old.set({ session: { a: value('older') } })
			const { set } = store
			store.set = async data => {
				await set(data)
				throw new Error('connection lost')
			}

			state.canDelete = false
			await expect(old.set({ session: { a: value('new') } })).rejects.toThrow('connection lost')
			store.set = set
			for (const keys of [old, next, connect()]) expect(await keys.get('session', ['a'])).toEqual({ a: 'new' })
			expect([...values.values()]).toEqual(['older'])

			state.canDelete = true
			await next.get('session', ['a'])
			await settled()
			expect(await next.get('session', ['a'])).toEqual({ a: 'new' })
			expect([...values.values()]).toEqual(['new'])
		})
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
		const failingSet = cacheable.set({ 'pre-key': { [id]: v1 } })
		await delay(5) // let flakyStore.set begin its 15ms delay
		const interleavedGet = cacheable.get('pre-key', [id])

		await expect(failingSet).rejects.toThrow('first attempt failed')
		expect(await interleavedGet).toEqual({})

		// Now retry with v2. The store accepts on the second call (failNext
		// was already flipped). After it succeeds the cache must observe v2.
		await cacheable.set({ 'pre-key': { [id]: v2 } })
		const finalGet = await cacheable.get('pre-key', [id])
		expect(finalGet).toEqual({ [id]: v2 })
	})
})
