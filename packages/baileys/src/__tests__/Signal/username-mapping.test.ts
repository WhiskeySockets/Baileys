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

describe('username validation', () => {
	it('accepts valid usernames and rejects reserved or malformed ones', () => {
		expect(validateUsername('rexx').isValid).toBe(true)
		expect(validateUsername('@rexx').isValid).toBe(true)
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
})
