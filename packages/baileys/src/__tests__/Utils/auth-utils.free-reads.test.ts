import { describe, expect, it, jest } from '@jest/globals'
import type { CacheStore, SignalDataSet, SignalKeyStore } from '../../Types'
import { makeCacheableSignalKeyStore } from '../../Utils/auth-utils'

type Sessions = Record<string, Uint8Array | null>

const makeRandom = (seed: number) => (max: number) => (seed = (seed * 48_271) % 2_147_483_647) % max

const asyncCache = (): CacheStore => {
	const values = new Map<string, unknown>()
	return {
		get: async <T>(key: string) => values.get(key) as T,
		set: async (key, value) => void values.set(key, value),
		del: async key => void values.delete(key),
		flushAll: async () => values.clear()
	}
}

const nextPass = () => new Promise<void>(resolve => setImmediate(resolve))

const clearableStore = () => {
	let saved: Sessions = {}
	/** runs after the records are in the store, before the save is done */
	const hooks: Record<'afterSave' | 'afterClear', () => Promise<unknown>> = {
		afterSave: nextPass,
		afterClear: async () => undefined
	}
	const store = {
		get: async (_type: string, ids: string[]) =>
			Object.fromEntries(ids.filter(id => saved[id]).map(id => [id, saved[id]])),
		set: async ({ session }: SignalDataSet) => {
			Object.assign(saved, session)
			await hooks.afterSave()
		},
		clear: async () => {
			saved = {}
			await hooks.afterClear()
		}
	} as unknown as SignalKeyStore
	return { store, hooks }
}

describe('clearing the keys during a save', () => {
	const session = { a: Uint8Array.of(1), b: Uint8Array.of(2) }
	const kept = async (keys: SignalKeyStore, store: SignalKeyStore) => {
		expect(await keys.get('session', ['a', 'b'])).toEqual(await store.get('session', ['a', 'b']))
	}

	it.each([
		['built-in', undefined],
		['asynchronous', asyncCache]
	])('never leaves a record in the cache that the store does not have (%s cache)', async (_, makeCache) => {
		// both at once
		let { store, hooks } = clearableStore()
		let keys = makeCacheableSignalKeyStore(store, undefined, makeCache?.())
		await Promise.all([keys.set({ session }), keys.clear!()])
		await kept(keys, store)

		// the whole clear during the save
		;({ store, hooks } = clearableStore())
		keys = makeCacheableSignalKeyStore(store, undefined, makeCache?.())
		hooks.afterSave = async () => keys.clear!()
		await keys.set({ session })
		await kept(keys, store)

		// the save starts during the clear and ends after it
		;({ store, hooks } = clearableStore())
		keys = makeCacheableSignalKeyStore(store, undefined, makeCache?.())
		let saving: Promise<void> | undefined
		hooks.afterClear = async () => {
			saving = Promise.resolve(keys.set({ session }))
		}

		await keys.clear!()
		await saving
		await kept(keys, store)
	})

	it('keeps what is saved while a clear fails before it deletes anything', async () => {
		const { store } = clearableStore()
		const refuse = async () => {
			throw new Error('cache')
		}

		const keys = makeCacheableSignalKeyStore(store, undefined, { ...asyncCache(), flushAll: refuse, del: refuse })
		await keys.set({ session: { a: Uint8Array.of(9) } })
		const saving = keys.set({ session })
		await expect(keys.clear!()).rejects.toThrow('cache')
		await saving
		await kept(keys, store)
	})

	it('drops what is saved while a slow cache is emptied', async () => {
		const { store } = clearableStore()
		const cache = asyncCache()
		let saving: Promise<void> | undefined
		const keys = makeCacheableSignalKeyStore(store, undefined, {
			...cache,
			flushAll: async () => {
				await cache.flushAll()
				// the whole save fits into the first call
				saving ??= Promise.resolve(keys.set({ session }))
				await saving
			}
		})
		await keys.clear!()
		await kept(keys, store)
	})

	it('drops what a slow cache still takes in when the clear starts', async () => {
		const { store } = clearableStore()
		const cache = asyncCache()
		const { set } = cache
		let clearing: Promise<void> | undefined
		const keys = makeCacheableSignalKeyStore(store, undefined, {
			...cache,
			set: async (key, value) => {
				clearing ??= Promise.resolve(keys.clear!())
				await clearing
				await set(key, value)
			}
		})
		await keys.set({ session })
		await kept(keys, store)
	})
})

describe('reading records that nobody has locked', () => {
	it.each([
		['built-in', undefined],
		['asynchronous', asyncCache]
	])('waits for both directions of a member mapping during a mixed write (%s cache)', async (_, makeCache) => {
		let finish!: () => void
		const pending = new Promise<void>(resolve => {
			finish = resolve
		})
		const store: SignalKeyStore = { get: async () => ({}), set: () => pending }
		const keys = makeCacheableSignalKeyStore(store, undefined, makeCache?.())
		const mappings = { '111': '222', '222_reverse': '111' }
		const save = keys.set({ 'lid-mapping': mappings, session: { '111.0': Buffer.of(1) } })
		let read = false
		const result = Promise.resolve(keys.get('lid-mapping', Object.keys(mappings))).then(rows => {
			read = true
			return rows
		})
		await nextPass()
		const readBeforeSave = read
		finish()
		await save
		expect(await result).toEqual(mappings)
		expect(readBeforeSave).toBe(false)
	})

	it('looks up other pairs at once while a slow store saves a list, and waits for those in the list', async () => {
		const saved: Record<string, string> = { '1': '10', '10_reverse': '1', '2': '20' }
		const finish: Array<() => void> = []
		const store = {
			get: async (_type: string, ids: string[]) =>
				Object.fromEntries(ids.filter(id => saved[id]).map(id => [id, saved[id]])),
			set: async (data: SignalDataSet) => {
				await new Promise<void>(resolve => finish.push(resolve))
				Object.assign(saved, data['lid-mapping'])
			}
		} as unknown as SignalKeyStore
		const keys = makeCacheableSignalKeyStore(store)
		const saving = [keys.set({ 'lid-mapping': { '2': '21' } }), keys.set({ 'lid-mapping': { '3': '30' } })]
		await nextPass()

		const answers: Record<string, unknown> = {}
		const look = async (id: string) => {
			answers[id] = (await keys.get('lid-mapping', [id]))[id]
		}

		const reading = ['1', '10_reverse', '2', '3', '4'].map(look)
		await nextPass()
		// 3 is saved by the second one, which waits for the first
		expect(answers).toEqual({ '1': '10', '10_reverse': '1', '4': undefined })

		finish[0]!()
		await nextPass()
		finish[1]!()
		await Promise.all([...saving, ...reading])
		expect(answers).toMatchObject({ '2': '21', '3': '30' })
	})

	// a value is known by its first byte
	const valueOf = (session: Uint8Array | null | undefined) => session?.[0]

	it.each([
		['built-in', undefined],
		['asynchronous', asyncCache]
	])('gives what the store had during the read, also when saves fail (%s cache)', async (_, makeCache) => {
		for (let round = 1; round <= 40; round++) {
			const random = makeRandom(round)
			const pause = async () => {
				if (!random(5)) return new Promise<void>(resolve => setImmediate(resolve))
				for (let i = random(10); i > 0; i--) await null
			}

			const ids = ['a', 'b', 'c', 'd']
			const some = () => {
				const picked = ids.filter(() => random(2))
				return picked.length ? picked : ['a']
			}

			let clock = 0
			let value = 0
			const now = new Map<string, Uint8Array>()
			const history = new Map(ids.map(id => [id, [{ value: undefined as number | undefined, since: 0 }]]))
			const store = {
				async get(_type: string, wanted: string[]) {
					const read = () => Object.fromEntries(wanted.filter(id => now.has(id)).map(id => [id, now.get(id)!]))
					const early = random(2) ? read() : undefined
					await pause()
					return early ?? read()
				},
				async set({ session }: SignalDataSet) {
					const outcome = random(8)
					await pause()
					if (outcome === 0) throw new Error('not saved')
					for (const [id, record] of Object.entries(session as Sessions)) {
						if (record) now.set(id, record)
						else now.delete(id)
						history.get(id)!.push({ value: valueOf(record), since: ++clock })
					}

					await pause()
					if (outcome === 1) throw new Error('saved, but the answer was lost')
				}
			} as unknown as SignalKeyStore
			const keys = makeCacheableSignalKeyStore(store, undefined, makeCache?.())

			const calls: Promise<unknown>[] = []
			for (let call = 0; call < 24; call++) {
				const wanted = some()
				if (random(2)) {
					const session: Sessions = Object.fromEntries(
						wanted.map(id => [id, random(5) ? Uint8Array.of(++value) : null])
					)
					calls.push(Promise.resolve(keys.set({ session })).catch(() => {}))
				} else {
					const from = ++clock
					calls.push(
						Promise.resolve(keys.get('session', wanted)).then(found => {
							const to = ++clock
							for (const id of wanted) {
								const values = history
									.get(id)!
									.filter(({ since }, i, all) => since <= to && (all[i + 1]?.since ?? Infinity) >= from)
								expect(values.map(({ value }) => value)).toContain(valueOf(found[id]))
							}
						})
					)
				}

				if (random(3)) await pause()
			}

			await Promise.all(calls)
			const found = await keys.get('session', ids)
			for (const id of ids) expect(valueOf(found[id])).toBe(valueOf(now.get(id)))
		}
	})

	it('waits for a save of the same record, and only for that', async () => {
		let finish!: () => void
		const store = {
			get: async (_type: string, ids: string[]) => Object.fromEntries(ids.map(id => [id, Uint8Array.of(1)])),
			set: jest.fn(() => new Promise<void>(resolve => (finish = resolve)))
		} as unknown as SignalKeyStore
		const keys = makeCacheableSignalKeyStore(store)
		await keys.get('session', ['a', 'b'])
		const saving = keys.set({ session: { a: Uint8Array.of(2) } })
		expect(valueOf((await keys.get('session', ['b'])).b)).toBe(1)

		let read: number | undefined
		const reading = Promise.resolve(keys.get('session', ['a'])).then(({ a }) => (read = valueOf(a)))
		await new Promise(resolve => setImmediate(resolve))
		expect(read).toBeUndefined()
		finish()
		await Promise.all([saving, reading])
		expect(read).toBe(2)
	})
})
