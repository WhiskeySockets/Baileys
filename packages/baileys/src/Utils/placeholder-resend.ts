import { LRUCache } from 'lru-cache'
import type { CacheStore, WAMessage, WAMessageKey } from '../Types'
import { jidNormalizedUser } from '../WABinary'
import { makeLockManager } from './lock-manager'

export type PlaceholderRequest = { requestId?: string; key: WAMessageKey }

// Sockets can share a caller-supplied cache. The lock and request ownership
// must follow that cache across reconnects.
const createState = () => ({
	locks: makeLockManager(),
	requests: new Map<string, PlaceholderRequest>(),
	// A reply may arrive after the stub expires. Keep only the requested identity.
	late: new LRUCache<string, PlaceholderRequest>({ max: 512, ttl: 10 * 60_000 })
})
const states = new WeakMap<CacheStore, ReturnType<typeof createState>>()
export function placeholderState(cache: CacheStore | undefined) {
	if (!cache) return createState()
	let state = states.get(cache)
	if (!state) {
		state = createState()
		states.set(cache, state)
	}

	return state
}

function matchesSubject(original: WAMessageKey, recovered: WAMessageKey) {
	if (
		!original.remoteJid ||
		original.remoteJid !== recovered.remoteJid ||
		original.id !== recovered.id ||
		!!original.fromMe !== !!recovered.fromMe
	)
		return false
	const participant = jidNormalizedUser(recovered.participant ?? undefined)
	return (
		!!participant &&
		[original.participant, original.participantAlt].some(
			address => address && jidNormalizedUser(address) === participant
		)
	)
}

// A delayed phone reply must not take a newer request's metadata. An
// unmatched reply still gets its ordinary upsert, but cannot publish a tag.
export async function takeTagPlaceholder(cache: CacheStore, requestId: string | undefined | null, key: WAMessageKey) {
	const id = key.id
	if (!id || !requestId) return false
	const { locks, requests, late } = placeholderState(cache)
	return locks.withLock({ namespace: 'placeholder-resend', id }, async () => {
		const request = requests.get(id) ?? late.peek(id)
		if (!request) return false
		if (request.requestId !== requestId || !matchesSubject(request.key, key)) return false
		const cached = await cache.get<Partial<WAMessage> | true>(id)
		if (!cached) return { key: { ...request.key } }
		if (cached !== true && (!cached.key || !matchesSubject(cached.key, key))) return false
		await cache.del(id)
		requests.delete(id)
		return cached === true ? { key: { ...request.key } } : cached
	})
}
