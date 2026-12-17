import { LRUCache } from 'lru-cache'
import type { SignalKeyStore, UsernameMapping } from '../Types'
import type { ILogger } from '../Utils/logger'
import { stripUsernamePrefix, validateUsername } from '../Utils/username'
import { jidDecode } from '../WABinary'

const MAX_USERNAME_MAPPING_ENTRIES = 20000
const USERNAME_MAPPING_TTL = 3 * 24 * 60 * 60 * 1000

const normalizeUsername = (value: unknown): string | null => {
	if (typeof value !== 'string') {
		return null
	}

	const username = stripUsernamePrefix(value).trim()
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

	constructor(
		private readonly keys: SignalKeyStore,
		private readonly logger: ILogger
	) {}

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

		const lidKeys = [...normalized.keys()].map(lidUser => `lid:${lidUser}`)
		const usernameKeys = [...new Set([...normalized.values()].map(username => `username:${username.toLowerCase()}`))]
		const lookupKeys = [...new Set([...lidKeys, ...usernameKeys])]
		const cacheMisses = lookupKeys.filter(key => this.mappingCache.get(key) === undefined)
		const stored = cacheMisses.length > 0 ? ((await this.keys.get('username-mapping', cacheMisses)) ?? {}) : {}
		const getValue = (key: string) => this.mappingCache.get(key) ?? stored[key]

		const updates: { [id: string]: string | null } = {}
		for (const [lidUser, username] of normalized) {
			const lowerUsername = username.toLowerCase()
			const lidKey = `lid:${lidUser}`
			const usernameKey = `username:${lowerUsername}`
			const existingUsername = getValue(lidKey)
			const existingLidUser = getValue(usernameKey)

			if (typeof existingUsername === 'string' && existingUsername.toLowerCase() !== lowerUsername) {
				updates[`username:${existingUsername.toLowerCase()}`] = null
			}

			if (typeof existingLidUser === 'string' && existingLidUser !== lidUser) {
				updates[`lid:${existingLidUser}`] = null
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

		await this.keys.set({ 'username-mapping': updates })
		for (const [key, value] of Object.entries(updates)) {
			if (value === null) {
				this.mappingCache.delete(key)
			} else {
				this.mappingCache.set(key, value)
			}
		}

		this.logger.trace({ count: normalized.size }, 'stored username mappings')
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

		const lookupKeys = [...requested.keys()].map(username => `username:${username}`)
		const cacheMisses = lookupKeys.filter(key => this.mappingCache.get(key) === undefined)
		const stored = cacheMisses.length > 0 ? ((await this.keys.get('username-mapping', cacheMisses)) ?? {}) : {}

		const results: UsernameMapping[] = []
		for (const [lowerUsername, username] of requested) {
			const key = `username:${lowerUsername}`
			const lidUser = this.mappingCache.get(key) ?? stored[key]
			if (typeof lidUser !== 'string') {
				continue
			}

			this.mappingCache.set(key, lidUser)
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

		const lookupKeys = [...requested.keys()].map(lidUser => `lid:${lidUser}`)
		const cacheMisses = lookupKeys.filter(key => this.mappingCache.get(key) === undefined)
		const stored = cacheMisses.length > 0 ? ((await this.keys.get('username-mapping', cacheMisses)) ?? {}) : {}

		const results: UsernameMapping[] = []
		for (const lidUser of requested.keys()) {
			const key = `lid:${lidUser}`
			const username = this.mappingCache.get(key) ?? stored[key]
			if (typeof username !== 'string') {
				continue
			}

			this.mappingCache.set(key, username)
			this.mappingCache.set(`username:${username.toLowerCase()}`, lidUser)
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

		const lookupKeys = lidUsers.map(lidUser => `lid:${lidUser}`)
		const cacheMisses = lookupKeys.filter(key => this.mappingCache.get(key) === undefined)
		const stored = cacheMisses.length > 0 ? ((await this.keys.get('username-mapping', cacheMisses)) ?? {}) : {}

		const updates: { [id: string]: string | null } = {}
		for (const lidUser of lidUsers) {
			const key = `lid:${lidUser}`
			const username = this.mappingCache.get(key) ?? stored[key]
			updates[key] = null
			if (typeof username === 'string') {
				updates[`username:${username.toLowerCase()}`] = null
			}
		}

		await this.keys.set({ 'username-mapping': updates })
		for (const key of Object.keys(updates)) {
			this.mappingCache.delete(key)
		}
	}

	close(): void {
		this.mappingCache.clear()
	}
}
