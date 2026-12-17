import P from 'pino'
import { UsernameMappingStore } from '../../Signal/username-mapping'
import type { SignalDataSet, SignalDataType, SignalDataTypeMap, SignalKeyStore } from '../../Types'
import { isUsernamePin, validateUsername } from '../../Utils/username'

const logger = P({ level: 'silent' })

const makeKeyStore = (): SignalKeyStore => {
	const data = new Map<string, string>()
	return {
		async get<T extends SignalDataType>(type: T, ids: string[]) {
			const result: { [id: string]: SignalDataTypeMap[T] } = {}
			for (const id of ids) {
				const value = data.get(`${type}:${id}`)
				if (value !== undefined) {
					result[id] = value as SignalDataTypeMap[T]
				}
			}

			return result
		},
		async set(updates: SignalDataSet) {
			for (const [type, entries] of Object.entries(updates)) {
				for (const [id, value] of Object.entries(entries ?? {})) {
					const key = `${type}:${id}`
					if (value === null) {
						data.delete(key)
					} else {
						data.set(key, value as string)
					}
				}
			}
		}
	}
}

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

const makeDelayedKeyStore = (ms: number): SignalKeyStore => {
	const base = makeKeyStore()
	return {
		async get(type, ids) {
			await delay(ms)
			return base.get(type, ids)
		},
		async set(updates) {
			await delay(ms)
			return base.set(updates)
		}
	}
}

const makeEvictingKeyStore = () => {
	const base = makeKeyStore()
	let evict: (() => void) | undefined
	const keys = {
		async get(type: SignalDataType, ids: string[]) {
			const result = await base.get(type, ids)
			evict?.()
			return result
		},
		set: (updates: SignalDataSet) => base.set(updates)
	} as SignalKeyStore
	return {
		keys,
		armEviction: (store: UsernameMappingStore) => {
			evict = () => {
				evict = undefined
				;(store as unknown as { mappingCache: { clear: () => void } }).mappingCache.clear()
			}
		}
	}
}

const makeGatedKeyStore = () => {
	const base = makeKeyStore()
	let releaseGate: (() => void) | undefined
	let gateArmed = false
	const keys = {
		async get(type: SignalDataType, ids: string[]) {
			const result = await base.get(type, ids)
			if (gateArmed) {
				gateArmed = false
				await new Promise<void>(resolve => {
					releaseGate = resolve
				})
			}

			return result
		},
		set: (updates: SignalDataSet) => base.set(updates)
	} as SignalKeyStore
	return {
		keys,
		armGate: () => {
			gateArmed = true
		},
		release: () => releaseGate?.()
	}
}

describe('username validation', () => {
	it('accepts valid usernames and rejects reserved or malformed ones', () => {
		expect(validateUsername('rexx').isValid).toBe(true)
		expect(validateUsername('@rexx').isValid).toBe(false)
		expect(validateUsername('@@rexx').isValid).toBe(false)
		expect(validateUsername(' rexx').isValid).toBe(false)
		expect(validateUsername('ab').isValid).toBe(false)
		expect(validateUsername('1234').isValid).toBe(false)
		expect(validateUsername('.rexx').isValid).toBe(false)
		expect(validateUsername('www.rexx').isValid).toBe(false)
		expect(validateUsername('rexx.com').isValid).toBe(false)
		expect(validateUsername('whatsapp1').isValid).toBe(false)
		expect(isUsernamePin('1234')).toBe(true)
		expect(isUsernamePin('12')).toBe(false)
	})
})

describe('UsernameMappingStore', () => {
	it('stores and resolves mappings in both directions, case-insensitively', async () => {
		const store = new UsernameMappingStore(makeKeyStore(), logger)
		await store.storeUsernameMappings([{ lid: '123:4@lid', username: '@Alice' }])
		expect(await store.getLIDForUsername('alice')).toBe('123@lid')
		expect(await store.getLIDForUsername('ALICE')).toBe('123@lid')
		expect(await store.getUsernameForLID('123:4@lid')).toBe('Alice')
		expect(await store.getUsernameForLID('999@lid')).toBeNull()
	})

	it('persists across store instances through the key store', async () => {
		const keys = makeKeyStore()
		await new UsernameMappingStore(keys, logger).storeUsernameMappings([{ lid: '123@lid', username: 'Alice' }])
		const second = new UsernameMappingStore(keys, logger)
		expect(await second.getLIDForUsername('alice')).toBe('123@lid')
		expect(await second.getUsernamesForLIDs(['123@lid'])).toEqual([{ lid: '123@lid', username: 'Alice' }])
	})

	it('replaces the old username and cleans the reverse entry', async () => {
		const store = new UsernameMappingStore(makeKeyStore(), logger)
		await store.storeUsernameMappings([{ lid: '123@lid', username: 'alice' }])
		await store.storeUsernameMappings([{ lid: '123@lid', username: 'alice_new' }])
		expect(await store.getLIDForUsername('alice')).toBeNull()
		expect(await store.getLIDForUsername('alice_new')).toBe('123@lid')
	})

	it('moves a username to a new LID and cleans the old entry', async () => {
		const store = new UsernameMappingStore(makeKeyStore(), logger)
		await store.storeUsernameMappings([{ lid: '123@lid', username: 'alice' }])
		await store.storeUsernameMappings([{ lid: '456@lid', username: 'alice' }])
		expect(await store.getLIDForUsername('alice')).toBe('456@lid')
		expect(await store.getUsernameForLID('123@lid')).toBeNull()
	})

	it('removes mappings and rejects non-LID or invalid usernames', async () => {
		const store = new UsernameMappingStore(makeKeyStore(), logger)
		await store.storeUsernameMappings([
			{ lid: '628123@s.whatsapp.net', username: 'alice' },
			{ lid: '789@lid', username: 'ab' },
			{ lid: '456@lid', username: 'alice' }
		])
		expect(await store.getUsernameForLID('789@lid')).toBeNull()
		await store.removeUsernameMappings(['456:2@lid'])
		expect(await store.getLIDForUsername('alice')).toBeNull()
	})
	it('swaps two usernames within a single batch consistently in both directions', async () => {
		const store = new UsernameMappingStore(makeKeyStore(), logger)
		await store.storeUsernameMappings([
			{ lid: '123@lid', username: 'alice' },
			{ lid: '456@lid', username: 'bob' }
		])
		await store.storeUsernameMappings([
			{ lid: '123@lid', username: 'bob' },
			{ lid: '456@lid', username: 'alice' }
		])
		expect(await store.getUsernameForLID('123@lid')).toBe('bob')
		expect(await store.getUsernameForLID('456@lid')).toBe('alice')
		expect(await store.getLIDForUsername('alice')).toBe('456@lid')
		expect(await store.getLIDForUsername('bob')).toBe('123@lid')
	})

	it('keeps only the last owner when one username maps to two LIDs in a batch', async () => {
		const store = new UsernameMappingStore(makeKeyStore(), logger)
		await store.storeUsernameMappings([
			{ lid: '123@lid', username: 'alice' },
			{ lid: '456@lid', username: 'Alice' }
		])
		expect(await store.getLIDForUsername('alice')).toBe('456@lid')
		expect(await store.getUsernameForLID('123@lid')).toBeNull()
		expect(await store.getUsernameForLID('456@lid')).toBe('Alice')
	})

	it('serializes concurrent reassignment so only the latest LID owns the username', async () => {
		const store = new UsernameMappingStore(makeDelayedKeyStore(5), logger)
		await Promise.all([
			store.storeUsernameMappings([{ lid: '123@lid', username: 'alice' }]),
			store.storeUsernameMappings([{ lid: '456@lid', username: 'alice' }])
		])
		expect(await store.getLIDForUsername('alice')).toBe('456@lid')
		expect(await store.getUsernameForLID('123@lid')).toBeNull()
		expect(await store.getUsernameForLID('456@lid')).toBe('alice')
	})

	it('does not let removing the old LID delete the new owner reverse record', async () => {
		const store = new UsernameMappingStore(makeDelayedKeyStore(5), logger)
		await store.storeUsernameMappings([{ lid: '123@lid', username: 'alice' }])
		await Promise.all([
			store.storeUsernameMappings([{ lid: '456@lid', username: 'alice' }]),
			store.removeUsernameMappings(['123@lid'])
		])
		expect(await store.getLIDForUsername('alice')).toBe('456@lid')
		expect(await store.getUsernameForLID('456@lid')).toBe('alice')
	})

	it('preserves the reverse record when stored state already points at a new owner', async () => {
		const keys = makeKeyStore()
		await keys.set({
			'username-mapping': { 'lid:123': 'alice', 'lid:456': 'alice', 'username:alice': '456' }
		})
		const store = new UsernameMappingStore(keys, logger)
		await store.removeUsernameMappings(['123@lid'])
		expect(await store.getLIDForUsername('alice')).toBe('456@lid')
		expect(await store.getUsernameForLID('123@lid')).toBeNull()
	})

	it('rejects double-prefixed usernames instead of storing a different value than validated', async () => {
		const store = new UsernameMappingStore(makeKeyStore(), logger)
		await store.storeUsernameMappings([
			{ lid: '123@lid', username: '@@alice' },
			{ lid: '456@lid', username: '@ alice' },
			{ lid: '789@lid', username: ' @carol ' }
		])
		expect(await store.getUsernameForLID('123@lid')).toBeNull()
		expect(await store.getUsernameForLID('456@lid')).toBeNull()
		expect(await store.getLIDForUsername('alice')).toBeNull()
		expect(await store.getUsernameForLID('789@lid')).toBe('carol')
		expect(await store.getLIDForUsername('@carol')).toBe('789@lid')
	})

	it('keeps cache-hit results when the cache is evicted during a storage read', async () => {
		const { keys, armEviction } = makeEvictingKeyStore()
		const store = new UsernameMappingStore(keys, logger)
		await store.storeUsernameMappings([{ lid: '123@lid', username: 'alice' }])
		armEviction(store)
		expect(await store.getUsernamesForLIDs(['123@lid', '999@lid'])).toEqual([{ lid: '123@lid', username: 'alice' }])
		armEviction(store)
		expect(await store.getLIDsForUsernames(['alice', 'bob'])).toEqual([{ lid: '123@lid', username: 'alice' }])
	})

	it('cleans up the old reverse entry even when the cache is evicted during store', async () => {
		const { keys, armEviction } = makeEvictingKeyStore()
		const store = new UsernameMappingStore(keys, logger)
		await store.storeUsernameMappings([{ lid: '123@lid', username: 'alice' }])
		armEviction(store)
		await store.storeUsernameMappings([{ lid: '123@lid', username: 'bob' }])
		expect(await store.getLIDForUsername('alice')).toBeNull()
		expect(await store.getLIDForUsername('bob')).toBe('123@lid')
	})

	it('removes the reverse entry even when the cache is evicted during remove', async () => {
		const { keys, armEviction } = makeEvictingKeyStore()
		const store = new UsernameMappingStore(keys, logger)
		await store.storeUsernameMappings([{ lid: '123@lid', username: 'alice' }])
		armEviction(store)
		await store.removeUsernameMappings(['123@lid', '999@lid'])
		expect(await store.getLIDForUsername('alice')).toBeNull()
		expect(await store.getUsernameForLID('123@lid')).toBeNull()
	})

	it('does not refill the cache from an in-flight username lookup after remove', async () => {
		const { keys, armGate, release } = makeGatedKeyStore()
		await keys.set({ 'username-mapping': { 'lid:123': 'alice', 'username:alice': '123' } })
		const store = new UsernameMappingStore(keys, logger)
		armGate()
		const lookup = store.getLIDForUsername('alice')
		await delay(10)
		await store.removeUsernameMappings(['123@lid'])
		release()
		await lookup
		expect(await store.getLIDForUsername('alice')).toBeNull()
	})

	it('does not refill the cache from an in-flight LID lookup after remove', async () => {
		const { keys, armGate, release } = makeGatedKeyStore()
		await keys.set({ 'username-mapping': { 'lid:123': 'alice', 'username:alice': '123' } })
		const store = new UsernameMappingStore(keys, logger)
		armGate()
		const lookup = store.getUsernameForLID('123@lid')
		await delay(10)
		await store.removeUsernameMappings(['123@lid'])
		release()
		await lookup
		expect(await store.getUsernameForLID('123@lid')).toBeNull()
		expect(await store.getLIDForUsername('alice')).toBeNull()
	})
})
