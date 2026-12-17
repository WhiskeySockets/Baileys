import { LRUCache } from 'lru-cache'
import type { SignalKeyStore, UsernameMapping } from '../Types'
import type { ILogger } from '../Utils/logger'
import { makeMutex } from '../Utils/make-mutex'
import { stripUsernamePrefix, validateUsername } from '../Utils/username'
import { jidDecode } from '../WABinary'

const MAX_USERNAME_MAPPING_ENTRIES = 20000
const USERNAME_MAPPING_TTL = 3 * 24 * 60 * 60 * 1000

const normalizeUsername = (value: unknown): string | null => {
	if (typeof value !== 'string') {
		return null
	}

	const username = stripUsernamePrefix(value.trim())
	return username.length ? username : null
}

const lidUserFromJid = (jid: unknown): string | null => {
	if (typeof jid !== 'string') {
		return null
	}

	const decoded = jidDecode(jid)
	if (!decoded || (decoded.server !== 'lid' && decoded.server !== 'hosted.lid')) {
		return null
	}

	return decoded.user || null
}

export class UsernameMappingStore {
	private readonly mappingCache = new LRUCache<string, string>({
		max: MAX_USERNAME_MAPPING_ENTRIES,
		ttl: USERNAME_MAPPING_TTL,
		ttlAutopurge: true,
		updateAgeOnGet: true
	})
	private readonly mutationMutex = makeMutex()
	private cacheGeneration = 0

	constructor(
		private readonly keys: SignalKeyStore,
		private readonly logger: ILogger
	) {}

	private async readMappingValues(lookupKeys: string[]): Promise<Map<string, string>> {
		const values = new Map<string, string>()
		const cacheMisses: string[] = []
		for (const key of lookupKeys) {
			const cached = this.mappingCache.get(key)
			if (cached === undefined) {
				cacheMisses.push(key)
			} else {
				values.set(key, cached)
			}
		}

		if (cacheMisses.length > 0) {
			const stored = (await this.keys.get('username-mapping', cacheMisses)) ?? {}
			for (const key of cacheMisses) {
				const value = stored[key]
				if (typeof value === 'string') {
					values.set(key, value)
				}
			}
		}

		return values
	}

	private async applyMappingUpdates(updates: { [id: string]: string | null }): Promise<void> {
		this.cacheGeneration++
		try {
			await this.keys.set({ 'username-mapping': updates })
			for (const [key, value] of Object.entries(updates)) {
				if (value === null) {
					this.mappingCache.delete(key)
				} else {
					this.mappingCache.set(key, value)
				}
			}
		} finally {
			this.cacheGeneration++
		}
	}

	async storeUsernameMappings(pairs: UsernameMapping[]): Promise<void> {
		if (!Array.isArray(pairs) || pairs.length === 0) {
			return
		}

		const normalized = new Map<string, string>()
		for (const pair of pairs) {
			const lidUser = lidUserFromJid(pair?.lid)
			const username = normalizeUsername(pair?.username)
			if (!lidUser || !username) {
				continue
			}

			const validation = validateUsername(username)
			if (!validation.isValid) {
				this.logger.warn(
					{ lid: pair.lid, username, errorType: validation.errorType },
					'ignoring invalid username mapping'
				)
				continue
			}

			normalized.set(lidUser, username)
		}

		if (normalized.size === 0) {
			return
		}

		await this.mutationMutex.mutex(async () => {
			const lidKeys = [...normalized.keys()].map(lidUser => `lid:${lidUser}`)
			const usernameKeys = [...new Set([...normalized.values()].map(username => `username:${username.toLowerCase()}`))]
			const lookupKeys = [...new Set([...lidKeys, ...usernameKeys])]
			const existing = await this.readMappingValues(lookupKeys)

			const reverseKeys = new Set<string>()
			for (const [lidUser, username] of normalized) {
				const existingUsername = existing.get(`lid:${lidUser}`)
				if (typeof existingUsername === 'string' && existingUsername.toLowerCase() !== username.toLowerCase()) {
					reverseKeys.add(`username:${existingUsername.toLowerCase()}`)
				}

				const existingLidUser = existing.get(`username:${username.toLowerCase()}`)
				if (typeof existingLidUser === 'string' && existingLidUser !== lidUser) {
					reverseKeys.add(`lid:${existingLidUser}`)
				}
			}

			const extraKeys = [...reverseKeys].filter(key => !lookupKeys.includes(key))
			if (extraKeys.length > 0) {
				for (const [key, value] of await this.readMappingValues(extraKeys)) {
					existing.set(key, value)
				}
			}

			const updates: { [id: string]: string | null } = {}
			const getValue = (key: string): string | undefined =>
				Object.prototype.hasOwnProperty.call(updates, key) ? (updates[key] ?? undefined) : existing.get(key)
			for (const [lidUser, username] of normalized) {
				const lowerUsername = username.toLowerCase()
				const lidKey = `lid:${lidUser}`
				const usernameKey = `username:${lowerUsername}`
				const existingUsername = getValue(lidKey)
				const existingLidUser = getValue(usernameKey)

				if (typeof existingUsername === 'string' && existingUsername.toLowerCase() !== lowerUsername) {
					const reverseOwner = getValue(`username:${existingUsername.toLowerCase()}`)
					if (reverseOwner === undefined || reverseOwner === lidUser) {
						updates[`username:${existingUsername.toLowerCase()}`] = null
					}
				}

				if (typeof existingLidUser === 'string' && existingLidUser !== lidUser) {
					const ownerUsername = getValue(`lid:${existingLidUser}`)
					if (ownerUsername === undefined || ownerUsername.toLowerCase() === lowerUsername) {
						updates[`lid:${existingLidUser}`] = null
					}
				}

				if (existingUsername === username && existingLidUser === lidUser) {
					continue
				}

				updates[lidKey] = username
				updates[usernameKey] = lidUser
			}

			if (Object.keys(updates).length === 0) {
				return
			}

			await this.applyMappingUpdates(updates)
			this.logger.trace({ count: normalized.size }, 'stored username mappings')
		})
	}

	async getLIDsForUsernames(usernames: string[]): Promise<UsernameMapping[] | null> {
		if (!Array.isArray(usernames) || usernames.length === 0) {
			return null
		}

		const requested = new Map<string, string>()
		for (const value of usernames) {
			const username = normalizeUsername(value)
			if (!username) {
				continue
			}

			const lowerUsername = username.toLowerCase()
			if (!requested.has(lowerUsername)) {
				requested.set(lowerUsername, username)
			}
		}

		if (requested.size === 0) {
			return null
		}

		const generation = this.cacheGeneration
		const lookupKeys = [...requested.keys()].map(username => `username:${username}`)
		const values = await this.readMappingValues(lookupKeys)

		const results: UsernameMapping[] = []
		for (const [lowerUsername, username] of requested) {
			const key = `username:${lowerUsername}`
			const lidUser = values.get(key)
			if (typeof lidUser !== 'string') {
				continue
			}

			if (generation === this.cacheGeneration) {
				this.mappingCache.set(key, lidUser)
			}

			results.push({ lid: `${lidUser}@lid`, username })
		}

		return results.length > 0 ? results : null
	}

	async getLIDForUsername(username: string): Promise<string | null> {
		const results = await this.getLIDsForUsernames([username])
		return results?.[0]?.lid || null
	}

	async getUsernamesForLIDs(lids: string[]): Promise<UsernameMapping[] | null> {
		if (!Array.isArray(lids) || lids.length === 0) {
			return null
		}

		const requested = new Map<string, string>()
		for (const value of lids) {
			const lidUser = lidUserFromJid(value)
			if (lidUser && !requested.has(lidUser)) {
				requested.set(lidUser, value)
			}
		}

		if (requested.size === 0) {
			return null
		}

		const generation = this.cacheGeneration
		const lookupKeys = [...requested.keys()].map(lidUser => `lid:${lidUser}`)
		const values = await this.readMappingValues(lookupKeys)

		const results: UsernameMapping[] = []
		for (const lidUser of requested.keys()) {
			const key = `lid:${lidUser}`
			const username = values.get(key)
			if (typeof username !== 'string') {
				continue
			}

			if (generation === this.cacheGeneration) {
				this.mappingCache.set(key, username)
				this.mappingCache.set(`username:${username.toLowerCase()}`, lidUser)
			}

			results.push({ lid: `${lidUser}@lid`, username })
		}

		return results.length > 0 ? results : null
	}

	async getUsernameForLID(lid: string): Promise<string | null> {
		const results = await this.getUsernamesForLIDs([lid])
		return results?.[0]?.username || null
	}

	async removeUsernameMappings(lids: string[]): Promise<void> {
		if (!Array.isArray(lids) || lids.length === 0) {
			return
		}

		const lidUsers = [...new Set(lids.map(lidUserFromJid).filter((value): value is string => !!value))]
		if (lidUsers.length === 0) {
			return
		}

		await this.mutationMutex.mutex(async () => {
			const lookupKeys = lidUsers.map(lidUser => `lid:${lidUser}`)
			const existing = await this.readMappingValues(lookupKeys)
			const usernameKeys = [
				...new Set(
					lidUsers
						.map(lidUser => existing.get(`lid:${lidUser}`))
						.filter((username): username is string => typeof username === 'string')
						.map(username => `username:${username.toLowerCase()}`)
				)
			]
			if (usernameKeys.length > 0) {
				for (const [key, value] of await this.readMappingValues(usernameKeys)) {
					existing.set(key, value)
				}
			}

			const updates: { [id: string]: string | null } = {}
			for (const lidUser of lidUsers) {
				const key = `lid:${lidUser}`
				const username = existing.get(key)
				updates[key] = null
				if (typeof username === 'string') {
					const usernameKey = `username:${username.toLowerCase()}`
					const reverseOwner = existing.get(usernameKey)
					if (reverseOwner === undefined || reverseOwner === lidUser) {
						updates[usernameKey] = null
					}
				}
			}

			await this.applyMappingUpdates(updates)
		})
	}

	close(): void {
		this.cacheGeneration++
		this.mappingCache.clear()
	}
}
