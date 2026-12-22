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

function createDeferred<T = void>() {
	let resolve!: (value: T | PromiseLike<T>) => void
	let reject!: (reason?: unknown) => void
	const promise = new Promise<T>((res, rej) => {
		resolve = res
		reject = rej
	})
	return { promise, resolve, reject }
}

describe('makeCacheableSignalKeyStore — concurrent delete/clear invalidation', () => {
	it('does not resurrect a deleted key when set(null) commits while get() is awaiting store.get()', async () => {
		const v1 = { public: Buffer.from([0x01]), private: Buffer.from([0x02]) }
		const persisted: Record<string, Record<string, unknown>> = {
			'pre-key': { '1': v1 }
		}

		const storeGetEntered = createDeferred()
		const releaseStoreGet = createDeferred()
		let storeGetCalls = 0

		const store: SignalKeyStore = {
			async get(type, ids) {
				storeGetCalls += 1
				const bucket = persisted[type] ?? {}
				const snapshot: Record<string, any> = {}
				for (const id of ids) {
					if (id in bucket) snapshot[id] = bucket[id]
				}

				if (storeGetCalls === 1) {
					storeGetEntered.resolve()
					await releaseStoreGet.promise
				}

				return snapshot
			},
			async set(data: SignalDataSet) {
				for (const type in data) {
					persisted[type] = persisted[type] ?? {}
					const incoming = (data as any)[type] as Record<string, unknown>
					for (const id in incoming) {
						if (incoming[id] === null || incoming[id] === undefined) {
							delete persisted[type][id]
						} else {
							persisted[type][id] = incoming[id]
						}
					}
				}
			}
		}

		const cacheable = makeCacheableSignalKeyStore(store, silentLogger())

		// Start a cold read that reads v1 from the store, then pauses before returning.
		const pendingGet = cacheable.get('pre-key', ['1'])
		await storeGetEntered.promise

		// Delete the key while the read is in flight.
		await cacheable.set({ 'pre-key': { '1': null } })

		// Let the stale store.get() resolve.
		releaseStoreGet.resolve()

		expect(await pendingGet).toEqual({})

		// Subsequent reads must observe the deletion, not a resurrected cached value.
		expect(await cacheable.get('pre-key', ['1'])).toEqual({})
	})

	it('does not resurrect keys when clear() runs while get() is awaiting store.get()', async () => {
		const v1 = { public: Buffer.from([0x01]), private: Buffer.from([0x02]) }
		const persisted: Record<string, Record<string, unknown>> = {
			'pre-key': { '1': v1 }
		}

		const storeGetEntered = createDeferred()
		const releaseStoreGet = createDeferred()
		let storeGetCalls = 0

		const store: SignalKeyStore = {
			async get(type, ids) {
				storeGetCalls += 1
				const bucket = persisted[type] ?? {}
				const snapshot: Record<string, any> = {}
				for (const id of ids) {
					if (id in bucket) snapshot[id] = bucket[id]
				}

				if (storeGetCalls === 1) {
					storeGetEntered.resolve()
					await releaseStoreGet.promise
				}

				return snapshot
			},
			async set() {},
			async clear() {
				for (const key of Object.keys(persisted)) {
					delete persisted[key]
				}
			}
		}

		const cacheable = makeCacheableSignalKeyStore(store, silentLogger())

		const pendingGet = cacheable.get('pre-key', ['1'])
		await storeGetEntered.promise

		await cacheable.clear!()

		releaseStoreGet.resolve()

		expect(await pendingGet).toEqual({})
		expect(await cacheable.get('pre-key', ['1'])).toEqual({})
	})

	it('returns the newer value when delete is followed by a re-write during an in-flight get()', async () => {
		const v1 = { public: Buffer.from([0x01]), private: Buffer.from([0x02]) }
		const v2 = { public: Buffer.from([0x03]), private: Buffer.from([0x04]) }
		const persisted: Record<string, Record<string, unknown>> = {
			'pre-key': { '1': v1 }
		}

		const storeGetEntered = createDeferred()
		const releaseStoreGet = createDeferred()
		let storeGetCalls = 0

		const store: SignalKeyStore = {
			async get(type, ids) {
				storeGetCalls += 1
				const bucket = persisted[type] ?? {}
				const snapshot: Record<string, any> = {}
				for (const id of ids) {
					if (id in bucket) snapshot[id] = bucket[id]
				}

				if (storeGetCalls === 1) {
					storeGetEntered.resolve()
					await releaseStoreGet.promise
				}

				return snapshot
			},
			async set(data: SignalDataSet) {
				for (const type in data) {
					persisted[type] = persisted[type] ?? {}
					const incoming = (data as any)[type] as Record<string, unknown>
					for (const id in incoming) {
						if (incoming[id] === null || incoming[id] === undefined) {
							delete persisted[type][id]
						} else {
							persisted[type][id] = incoming[id]
						}
					}
				}
			}
		}

		const cacheable = makeCacheableSignalKeyStore(store, silentLogger())

		const pendingGet = cacheable.get('pre-key', ['1'])
		await storeGetEntered.promise

		await cacheable.set({ 'pre-key': { '1': null } })
		await cacheable.set({ 'pre-key': { '1': v2 as any } })

		releaseStoreGet.resolve()

		expect(await pendingGet).toEqual({ '1': v2 })
		expect(await cacheable.get('pre-key', ['1'])).toEqual({ '1': v2 })
	})

	it('cleans up in-flight tracking and caches normally after a failed store.get()', async () => {
		const v1 = { public: Buffer.from([0x01]), private: Buffer.from([0x02]) }
		let storeGetCalls = 0

		const store: SignalKeyStore = {
			async get(_type, ids) {
				storeGetCalls += 1
				if (storeGetCalls === 1) {
					throw new Error('transient store read failure')
				}

				const out: Record<string, any> = {}
				for (const id of ids) {
					if (id === '1') out[id] = v1
				}

				return out
			},
			async set() {}
		}

		const cacheable = makeCacheableSignalKeyStore(store, silentLogger())

		await expect(cacheable.get('pre-key', ['1'])).rejects.toThrow('transient store read failure')

		expect(await cacheable.get('pre-key', ['1'])).toEqual({ '1': v1 })
		expect(await cacheable.get('pre-key', ['1'])).toEqual({ '1': v1 })
		expect(storeGetCalls).toBe(2)
	})
})
