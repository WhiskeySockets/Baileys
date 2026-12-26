import type { KeyPair, SignalDataSet, SignalKeyStore } from '../../Types'
import { makeCacheableSignalKeyStore } from '../../Utils/auth-utils'

const pair = (version: number): KeyPair => {
	const bytes = Buffer.alloc(32)
	bytes.writeUInt32BE(version)
	return { public: bytes, private: bytes }
}

const IDS = Array.from({ length: 70 }, (_, i) => String(i + 30))

describe('pre-key cache reads that overlap writes', () => {
	it('returns only values the store had while the read ran, whatever overlaps', async () => {
		let reads = 0
		let wrong = 0
		for (let seed0 = 1; seed0 <= 60; seed0++) {
			let seed = seed0
			const random = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31
			const wait = async () => {
				for (let i = Math.floor(random() * 6); i > 0; i--) {
					await (random() < 0.7 ? Promise.resolve() : new Promise<void>(resolve => setImmediate(resolve)))
				}
			}

			let clock = 0
			let version = 0
			/** per ID, the versions the store had and from when; 0 is none */
			const history = new Map<string, { from: number; version: number }[]>(
				IDS.map(id => [id, [{ from: 0, version: 0 }]])
			)
			const now = (id: string) => history.get(id)!.at(-1)!.version
			const store: SignalKeyStore = {
				get: (async (_type: string, ids: string[]) => {
					await wait()
					if (random() < 0.05) throw new Error('get failed')
					const result = Object.fromEntries(ids.flatMap(id => (now(id) ? [[id, pair(now(id))]] : [])))
					await wait()
					return result
				}) as unknown as SignalKeyStore['get'],
				set: async (data: SignalDataSet) => {
					await wait()
					if (random() < 0.1) throw new Error('not saved')
					clock++
					for (const [id, key] of Object.entries(data['pre-key'] ?? {})) {
						history.get(id)!.push({ from: clock, version: key ? Buffer.from(key.public).readUInt32BE() : 0 })
					}

					await wait()
					if (random() < 0.1) throw new Error('saved, but the connection was lost')
				}
			}
			const keys = makeCacheableSignalKeyStore(store)
			const some = () => {
				const start = Math.floor(random() * IDS.length)
				return IDS.slice(start, start + 1 + Math.floor(random() * 12))
			}

			await Promise.all(
				Array.from({ length: 12 }, async () => {
					for (let i = 0; i < 12; i++) {
						await wait()
						const ids = some()
						if (random() < 0.45) {
							const value = random() < 0.3 ? null : pair(++version)
							try {
								await keys.set({ 'pre-key': Object.fromEntries(ids.map(id => [id, value])) })
							} catch {
								// a failed save is one of the cases
							}

							continue
						}

						const start = clock
						let found: { [id: string]: KeyPair }
						try {
							found = await keys.get('pre-key', ids)
						} catch {
							continue
						}

						for (const id of ids) {
							reads++
							const got = found[id] ? Buffer.from(found[id].public).readUInt32BE() : 0
							const states = history.get(id)!
							const possible = states.filter(
								(state, n) => state.from <= clock && (states[n + 1]?.from ?? Infinity) > start
							)
							if (!possible.some(state => state.version === got)) wrong++
						}
					}
				})
			)
		}

		expect(reads).toBeGreaterThan(10_000)
		expect(wrong).toBe(0)
	}, 60_000)
})
