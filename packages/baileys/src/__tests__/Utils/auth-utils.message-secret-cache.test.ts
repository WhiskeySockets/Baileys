import { describe, expect, it } from '@jest/globals'
import type {
	CacheStore,
	MessageSecretRecord,
	SignalDataSet,
	SignalDataTypeMap,
	SignalKeyStore,
	WAMessage
} from '../../Types'
import { addTransactionCapability, makeCacheableSignalKeyStore } from '../../Utils/auth-utils'
import type { ILogger } from '../../Utils/logger'
import { getMessageSecretKeyId, MessageSecretStore } from '../../Utils/message-secret-store'

const noop = () => {}

const logger: ILogger = {
	level: 'silent',
	trace: noop,
	debug: noop,
	info: noop,
	warn: noop,
	error: noop,
	child: () => logger
}

const makeSecret = (byte: number): MessageSecretRecord => ({
	secret: Buffer.alloc(32, byte),
	timestampS: 1_700_000_000
})

const makeBackingStore = () => {
	const db = new Map<string, unknown>()
	let getCount = 0
	let secretGetCount = 0
	const store: SignalKeyStore = {
		get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
			getCount++
			if (type === 'message-secret') secretGetCount++
			const out: { [id: string]: SignalDataTypeMap[T] } = {}
			for (const id of ids) {
				const value = db.get(`${type}:${id}`)
				if (value !== undefined) out[id] = value as SignalDataTypeMap[T]
			}

			return out
		},
		set: async (data: SignalDataSet) => {
			for (const [type, bucket] of Object.entries(data)) {
				if (!bucket) continue
				for (const [id, value] of Object.entries(bucket)) {
					if (value === null || value === undefined) db.delete(`${type}:${id}`)
					else db.set(`${type}:${id}`, value)
				}
			}
		}
	}

	return {
		db,
		store,
		getCounts: () => ({ getCount, secretGetCount }),
		resetCounts: () => {
			getCount = 0
			secretGetCount = 0
		}
	}
}

const makeCustomCache = (): CacheStore => {
	const map = new Map<string, unknown>()
	return {
		get: async <T>(key: string) => map.get(key) as T,
		set: async (key, value) => {
			map.set(key, value)
		},
		del: async key => {
			map.delete(key)
		},
		flushAll: async () => {
			map.clear()
		}
	}
}

describe('makeCacheableSignalKeyStore message-secret bypass', () => {
	it('skips the built-in TTL cache for message-secret while preserving direct get() semantics', async () => {
		const { store, getCounts } = makeBackingStore()
		const keys = makeCacheableSignalKeyStore(store, logger)
		const rec = makeSecret(0x11)

		await keys.set({ 'message-secret': { k1: rec } })
		expect(await keys.get('message-secret', ['k1', 'missing'])).toEqual({ k1: rec })
		expect(await keys.get('message-secret', ['k1'])).toEqual({ k1: rec })
		// Built-in cache does not keep message-secret, so both direct reads hit the backing store
		expect(getCounts().secretGetCount).toBe(2)

		// Tombstone / deletion is omitted on direct get()
		await keys.set({ 'message-secret': { k1: null } })
		expect(await keys.get('message-secret', ['k1'])).toEqual({})
	})

	it('keeps caching message-secret when the app passes a custom cache', async () => {
		const { store, getCounts } = makeBackingStore()
		const keys = makeCacheableSignalKeyStore(store, logger, makeCustomCache())
		const rec = makeSecret(0x22)

		await keys.set({ 'message-secret': { k1: rec } })
		expect(await keys.get('message-secret', ['k1'])).toEqual({ k1: rec })
		expect(getCounts().secretGetCount).toBe(0)
	})

	it('waits for an in-flight set() so a concurrent get() sees the new value', async () => {
		const { db, store } = makeBackingStore()
		let releaseSave!: () => void
		let saveStarted!: () => void
		const saveEntered = new Promise<void>(resolve => {
			saveStarted = resolve
		})
		const slowStore: SignalKeyStore = {
			get: store.get,
			set: async data => {
				saveStarted()
				await new Promise<void>(resolve => {
					releaseSave = resolve
				})
				await store.set(data)
			}
		}

		const keys = makeCacheableSignalKeyStore(slowStore, logger)
		const oldRec = makeSecret(0x01)
		const newRec = makeSecret(0x02)
		db.set('message-secret:k1', oldRec)

		const saving = keys.set({ 'message-secret': { k1: newRec } })
		await saveEntered
		const reading = keys.get('message-secret', ['k1'])
		releaseSave()

		await saving
		expect(await reading).toEqual({ k1: newRec })
	})

	const meId = '15550000001@s.whatsapp.net'
	const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
	const secretKey = (n: number) => ({
		remoteJid: '120363000000000001@g.us',
		participant: `${200000000000000 + n}@lid`,
		id: `M${n}`
	})
	const secretMessages = (from: number, count: number): WAMessage[] =>
		Array.from({ length: count }, (_, i) => ({
			key: secretKey(from + i),
			message: { messageContextInfo: { messageSecret: makeSecret(0x41).secret } }
		}))

	/** a secret store whose key store takes its time */
	const makeSlowSecrets = (readMs: number, saveMs: number) => {
		const { db, store } = makeBackingStore()
		const slowStore: SignalKeyStore = {
			get: async (type, ids) => {
				const found = await store.get(type, ids)
				await wait(readMs)
				return found
			},
			set: async data => {
				await wait(saveMs)
				await store.set(data)
			}
		}
		const secrets = new MessageSecretStore(makeCacheableSignalKeyStore(slowStore, logger), () => meId, logger)
		return { db, secrets }
	}

	it('answers a lookup while the secrets of other messages keep being saved', async () => {
		const { db, secrets } = makeSlowSecrets(20, 5)
		db.set(`message-secret:${getMessageSecretKeyId(secretKey(0), meId)}`, makeSecret(0x51))
		let next = 1
		const traffic = setInterval(() => secrets.rememberMessages(secretMessages(next++, 1)), 1)
		try {
			await wait(20)
			expect(await Promise.race([secrets.get(secretKey(0)), wait(1_000)])).toBeDefined()
		} finally {
			clearInterval(traffic)
			await secrets.flush()
			secrets.close()
		}
	})

	it('finds a secret that is being saved when its lookup ends', async () => {
		const { secrets } = makeSlowSecrets(20, 60)
		const lookup = secrets.get(secretKey(1))
		// so many that the first one is no longer among the recent ones
		secrets.rememberMessages(secretMessages(1, 1_100))
		expect((await lookup)?.messageSecret).toEqual(makeSecret(0x41).secret)
		await secrets.flush()
		secrets.close()
	})

	it('finds a secret although another one is deleted during the lookup, but not one that is deleted itself', async () => {
		const { db, secrets } = makeSlowSecrets(20, 0)
		for (const n of [1, 2, 3]) db.set(`message-secret:${getMessageSecretKeyId(secretKey(n), meId)}`, makeSecret(0x51))
		const kept = secrets.get(secretKey(1))
		const deleted = secrets.get(secretKey(2))
		await secrets.forget([secretKey(2), secretKey(3)])
		expect(await kept).toBeDefined()
		expect(await deleted).toBeUndefined()
		secrets.close()
	})

	it('preserves a secret saved, evicted, and flushed during a slow lookup (absent and older stored)', async () => {
		for (const hadOlder of [false, true]) {
			const { db, store } = makeBackingStore()
			const target = secretKey(1)
			const targetId = getMessageSecretKeyId(target, meId)!
			const olderSecret = makeSecret(0x11)
			const newerSecret = makeSecret(0x77)
			if (hadOlder) db.set(`message-secret:${targetId}`, olderSecret)

			let releaseRead!: () => void
			let readEntered!: () => void
			const entered = new Promise<void>(resolve => {
				readEntered = resolve
			})
			let holdNextGet = true
			const gatedStore: SignalKeyStore = {
				get: async (type, ids) => {
					const snap = await store.get(type, ids)
					if (type === 'message-secret' && holdNextGet) {
						holdNextGet = false
						readEntered()
						await new Promise<void>(resolve => {
							releaseRead = resolve
						})
					}

					return snap
				},
				set: store.set
			}

			const keys = addTransactionCapability(makeCacheableSignalKeyStore(gatedStore, logger), logger, {
				maxCommitRetries: 2,
				delayBetweenTriesMs: 0
			})
			const secrets = new MessageSecretStore(keys, () => meId, logger)

			const lookup = secrets.get(target)
			await entered

			// Save newer secret, evict it from recent with 1,024 other records, and flush to the store
			secrets.remember(target, { messageContextInfo: { messageSecret: newerSecret.secret } }, 1_700_000_000)
			secrets.rememberMessages(secretMessages(2, 1_024))
			await secrets.flush()

			releaseRead()
			expect((await lookup)?.messageSecret).toEqual(newerSecret.secret)
			// Confirm the stale older snapshot was not cached into recent
			expect((await secrets.get(target))?.messageSecret).toEqual(newerSecret.secret)
			await secrets.close()
		}
	})

	it('handles save-then-delete and delete-then-save during one slow lookup', async () => {
		for (const order of ['save-then-delete', 'delete-then-save'] as const) {
			const { db, store } = makeBackingStore()
			const target = secretKey(1)
			const targetId = getMessageSecretKeyId(target, meId)!
			const olderSecret = makeSecret(0x12)
			const newerSecret = makeSecret(0x88)
			db.set(`message-secret:${targetId}`, olderSecret)

			let releaseRead!: () => void
			let readEntered!: () => void
			const entered = new Promise<void>(resolve => {
				readEntered = resolve
			})
			let holdNextGet = true
			const gatedStore: SignalKeyStore = {
				get: async (type, ids) => {
					const snap = await store.get(type, ids)
					if (type === 'message-secret' && holdNextGet) {
						holdNextGet = false
						readEntered()
						await new Promise<void>(resolve => {
							releaseRead = resolve
						})
					}

					return snap
				},
				set: store.set
			}

			const keys = addTransactionCapability(makeCacheableSignalKeyStore(gatedStore, logger), logger, {
				maxCommitRetries: 2,
				delayBetweenTriesMs: 0
			})
			const secrets = new MessageSecretStore(keys, () => meId, logger)

			const lookup = secrets.get(target)
			await entered

			if (order === 'save-then-delete') {
				secrets.remember(target, { messageContextInfo: { messageSecret: newerSecret.secret } }, 1_700_000_000)
				await secrets.forget([target])
				releaseRead()
				expect(await lookup).toBeUndefined()
			} else {
				await secrets.forget([target])
				secrets.remember(target, { messageContextInfo: { messageSecret: newerSecret.secret } }, 1_700_000_000)
				await secrets.flush()
				releaseRead()
				expect((await lookup)?.messageSecret).toEqual(newerSecret.secret)
			}

			await secrets.close()
		}
	})

	it('keeps a record cached by an overlapping lookup when an older read finishes later', async () => {
		const meId = '15550000001@s.whatsapp.net'
		const target = { remoteJid: '200000000000001@lid', id: 'OVERLAP_1', fromMe: false }
		const targetId = getMessageSecretKeyId(target, meId)!
		const olderSecret = makeSecret(0x41)
		const newerSecret = makeSecret(0x42)

		let releaseFirst!: () => void
		let calls = 0
		const backing: SignalKeyStore = {
			async get(type, ids) {
				if (type === 'message-secret' && ids.includes(targetId)) {
					calls++
					if (calls === 1) {
						await new Promise<void>(resolve => {
							releaseFirst = resolve
						})
						return { [targetId]: olderSecret } as never
					}

					return { [targetId]: newerSecret } as never
				}

				return {} as never
			},
			async set() {}
		}

		const secrets = new MessageSecretStore(backing, () => meId, logger)
		const firstLookup = secrets.get(target)
		const secondLookup = secrets.get(target)

		expect((await secondLookup)?.messageSecret).toEqual(newerSecret.secret)
		releaseFirst()
		expect((await firstLookup)?.messageSecret).toEqual(newerSecret.secret)
		expect((await secrets.get(target))?.messageSecret).toEqual(newerSecret.secret)

		await secrets.close()
	})

	it('uses a secret saved during a lookup even if the store read rejects', async () => {
		const meId = '15550000001@s.whatsapp.net'
		const target = { remoteJid: '200000000000001@lid', id: 'REJECT_1', fromMe: false }
		const targetId = getMessageSecretKeyId(target, meId)!
		const newerSecret = makeSecret(0x43)

		let failRead!: (err: Error) => void
		const backing: SignalKeyStore = {
			async get(type, ids) {
				if (type === 'message-secret' && ids.includes(targetId)) {
					await new Promise<void>((_, reject) => {
						failRead = reject
					})
				}

				return {} as never
			},
			async set() {}
		}

		const secrets = new MessageSecretStore(backing, () => meId, logger)
		const lookup = secrets.get(target)
		secrets.remember(target, { messageContextInfo: { messageSecret: newerSecret.secret } }, 1_700_000_000)
		failRead(new Error('store read failed'))

		expect((await lookup)?.messageSecret).toEqual(newerSecret.secret)
		await secrets.close()
	})

	it.each(['finds a secret', 'finds nothing', 'fails'])(
		'forgets about a lookup that %s once it is over',
		async outcome => {
			const { db, store } = makeBackingStore()
			if (outcome === 'finds a secret') {
				db.set(`message-secret:${getMessageSecretKeyId(secretKey(1), meId)}`, makeSecret(0x51))
			}

			const backing: SignalKeyStore = {
				get: async (type, ids) => {
					if (outcome === 'fails') throw new Error('store read failed')
					return store.get(type, ids)
				},
				set: store.set
			}
			const secrets = new MessageSecretStore(backing, () => meId, logger)
			// one that stays has no effect on later lookups, it only takes memory, so this looks at the set itself
			const { reads } = secrets as unknown as { reads: Set<unknown> }

			const lookup = secrets.get(secretKey(1))
			expect(reads.size).toBe(1)
			expect(!!(await lookup)).toBe(outcome === 'finds a secret')
			expect(reads.size).toBe(0)
			secrets.close()
		}
	)

	it('sees pending writes inside a transaction, on reconnect, and across two sockets on one store', async () => {
		const { store } = makeBackingStore()
		const cachedKeys = makeCacheableSignalKeyStore(store, logger)
		const txKeys = addTransactionCapability(cachedKeys, logger, { maxCommitRetries: 2, delayBetweenTriesMs: 0 })
		const rec1 = makeSecret(0x10)
		const rec2 = makeSecret(0x20)

		// Inside a transaction
		await txKeys.transactWith({ records: [{ type: 'message-secret', id: 'tx1' }] }, async () => {
			await txKeys.set({ 'message-secret': { tx1: rec1 } })
			expect(await txKeys.get('message-secret', ['tx1'])).toEqual({ tx1: rec1 })
		})

		// Reconnect with the same authState (new MessageSecretStore on same keys)
		const meId = '15550000001@s.whatsapp.net'
		const key = { remoteJid: '200000000000001@lid', id: 'RECONN_1', fromMe: false }
		const storeA = new MessageSecretStore(txKeys, () => meId, logger)
		storeA.remember(key, { messageContextInfo: { messageSecret: rec2.secret } }, 1_700_000_000)
		await storeA.flush()
		await storeA.close()

		const storeReconnected = new MessageSecretStore(txKeys, () => meId, logger)
		const loaded = await storeReconnected.get(key)
		expect(loaded?.messageSecret).toEqual(rec2.secret)
		await storeReconnected.close()

		// Two sockets on one backing store
		const keysB = addTransactionCapability(makeCacheableSignalKeyStore(store, logger), logger, {
			maxCommitRetries: 2,
			delayBetweenTriesMs: 0
		})
		const storeB = new MessageSecretStore(keysB, () => meId, logger)
		const loadedB = await storeB.get(key)
		expect(loadedB?.messageSecret).toEqual(rec2.secret)
		await storeB.close()
	})

	it('adds zero extra store reads in normal traffic (poll votes, edit, old reaction)', async () => {
		const { store, getCounts, resetCounts } = makeBackingStore()
		const keys = addTransactionCapability(makeCacheableSignalKeyStore(store, logger), logger, {
			maxCommitRetries: 2,
			delayBetweenTriesMs: 0
		})
		const meId = '15550000001@s.whatsapp.net'
		const secretStore = new MessageSecretStore(keys, () => meId, logger)

		// 1. Poll with 5 votes -> 0 store reads (all hit recent LRU)
		const pollKey = { remoteJid: '120363000000000001@g.us', id: 'POLL_1', fromMe: false }
		secretStore.remember(pollKey, { messageContextInfo: { messageSecret: makeSecret(0x31).secret } }, 1_700_000_000)
		await secretStore.flush()
		resetCounts()
		for (let i = 0; i < 5; i++) {
			expect(await secretStore.get(pollKey)).toBeDefined()
		}

		expect(getCounts().secretGetCount).toBe(0)

		// 2. Edit of a recent message -> 0 store reads
		const editKey = { remoteJid: '200000000000001@lid', id: 'EDIT_1', fromMe: true }
		secretStore.remember(editKey, { messageContextInfo: { messageSecret: makeSecret(0x32).secret } }, 1_700_000_001)
		await secretStore.flush()
		resetCounts()
		expect(await secretStore.get(editKey)).toBeDefined()
		expect(getCounts().secretGetCount).toBe(0)

		// 3. Reaction to an old message (persisted in store, not in recent LRU) -> 1 store read, 0 on repeat
		const oldKey = { remoteJid: '200000000000001@lid', id: 'OLD_1', fromMe: false }
		const oldId = getMessageSecretKeyId(oldKey, meId)!
		await store.set({ 'message-secret': { [oldId]: makeSecret(0x33) } })
		resetCounts()
		expect(await secretStore.get(oldKey)).toBeDefined()
		expect(await secretStore.get(oldKey)).toBeDefined()
		expect(getCounts().secretGetCount).toBe(1)

		await secretStore.close()
	})
})
