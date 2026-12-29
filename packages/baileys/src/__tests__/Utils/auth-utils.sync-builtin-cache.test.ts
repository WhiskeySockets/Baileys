import type { CacheStore, KeyPair, SignalDataSet, SignalKeyStore } from '../../Types'
import { makeCacheableSignalKeyStore } from '../../Utils/auth-utils'

const makeMemoryStore = (): SignalKeyStore => {
	const data: SignalDataSet = {}
	return {
		async get(type, ids) {
			const result: Record<string, unknown> = {}
			const bucket = data[type] as Record<string, unknown> | undefined
			if (bucket) {
				for (const id of ids) {
					if (bucket[id] !== undefined) result[id] = bucket[id]
				}
			}

			return result as never
		},
		async set(update) {
			for (const type in update) {
				const k = type as keyof SignalDataSet
				const bucket = (data[k] ??= {} as never) as Record<string, unknown>
				for (const id in update[k]) {
					const val = (update[k] as Record<string, unknown>)[id]
					if (val === null || val === undefined) delete bucket[id]
					else bucket[id] = val
				}
			}
		}
	}
}

describe('makeCacheableSignalKeyStore synchronous built-in set', () => {
	it('populates and evicts built-in cache for pre-keys without per-key microtask yields', async () => {
		const backing = makeMemoryStore()
		const cached = makeCacheableSignalKeyStore(backing)

		const preKeys: Record<string, KeyPair> = {}
		for (let i = 1; i <= 200; i++) {
			preKeys[String(i)] = { public: Buffer.alloc(32, i), private: Buffer.alloc(32, i + 1) }
		}

		// Count microtasks elapsed between store.set resolving and cached.set resolving
		let microtasksAfterStore = 0
		let counting = false
		const pump = () => {
			if (!counting || microtasksAfterStore >= 500) return
			microtasksAfterStore++
			queueMicrotask(pump)
		}

		const origSet = backing.set
		backing.set = async data => {
			await origSet(data)
			counting = true
			queueMicrotask(pump)
		}

		try {
			await cached.set({ 'pre-key': preKeys })
		} finally {
			counting = false
		}

		// a pause per key would take at least 200
		expect(microtasksAfterStore).toBeLessThan(10)

		const readBack = await cached.get('pre-key', ['1', '100', '200'])
		expect(readBack['1']?.public[0]).toBe(1)
		expect(readBack['200']?.public[0]).toBe(200)

		await cached.set({ 'pre-key': { '100': null } })
		const afterDelete = await cached.get('pre-key', ['100', '200'])
		expect(afterDelete['100']).toBeUndefined()
		expect(afterDelete['200']?.public[0]).toBe(200)
	})

	it('still awaits custom async cache set and del', async () => {
		const backing = makeMemoryStore()
		const map = new Map<string, unknown>()
		const waiting: (() => void)[] = []
		const untilReleased = () => new Promise<void>(resolve => waiting.push(resolve))
		const asyncCache: CacheStore = {
			get: async <T>(key: string) => map.get(key) as T,
			set: async (key: string, value: unknown) => {
				await untilReleased()
				map.set(key, value)
			},
			del: async (key: string) => {
				await untilReleased()
				map.delete(key)
			},
			flushAll: async () => {
				map.clear()
			}
		}

		const cached = makeCacheableSignalKeyStore(backing, undefined, asyncCache)
		const kp: KeyPair = { public: Buffer.alloc(32, 7), private: Buffer.alloc(32, 8) }
		/** Lets the cache answer `calls` times, one by one, and checks that the save waits for each answer */
		const expectSaveToWait = async (save: void | Promise<void>, calls: number) => {
			let saved = false
			const done = Promise.resolve(save).then(() => {
				saved = true
			})
			for (let i = 0; i < calls; i++) {
				await new Promise(resolve => setImmediate(resolve))
				expect(waiting).toHaveLength(1)
				expect(saved).toBe(false)
				waiting.shift()!()
			}

			await done
			expect(waiting).toHaveLength(0)
		}

		await expectSaveToWait(cached.set({ 'pre-key': { '1': kp, '2': kp } }), 2)
		expect(map.size).toBe(2)

		await expectSaveToWait(cached.set({ 'pre-key': { '1': null } }), 1)
		expect(map.has('pre-key.1')).toBe(false)
		expect(map.has('pre-key.2')).toBe(true)
	})
})
