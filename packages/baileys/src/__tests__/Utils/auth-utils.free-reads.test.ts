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

describe('reading records that nobody has locked', () => {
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
