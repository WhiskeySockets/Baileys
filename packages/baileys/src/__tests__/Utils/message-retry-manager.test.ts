/**
 * Stage 6 — MessageRetryManager unit tests.
 *
 * Covers the M12 changes:
 *   - `tryIncrement` is an atomic check-and-increment (single sync block);
 *   - returns `proceed: false` at the cap;
 *   - LRU caches are bounded (`max: 10_000`) so a stream of unique ids does
 *     not grow them indefinitely.
 */
import type { LRUCache } from 'lru-cache'
import P from 'pino'
import { DEFAULT_RECENT_MESSAGE_CACHE_SIZE, MessageRetryManager } from '../../Utils/message-retry-manager'

const silent = P({ level: 'silent' })

it('restores only group payloads and metadata for the same linked account', () => {
	const options = { groupReconnectScope: {}, maxMessages: 2 }
	const a = new MessageRetryManager(silent, 5, options)
	a.addRecentMessage('1@g.us', 'id', { conversation: 'group' }, { groupStatus: true })
	a.addRecentMessage('2@s.whatsapp.net', 'dm', { conversation: 'dm' })
	a.incrementRetryCount('id')
	a.clear()
	const b = new MessageRetryManager(silent, 5, options)
	expect(b.getRecentMessage('1@g.us', 'id')?.message.conversation).toBe('group')
	expect(b.getRecentMessage('2@s.whatsapp.net', 'dm')).toBeUndefined()
	expect(b.isGroupStatusMessage('1@g.us', 'id')).toBe(true)
	expect(b.getRetryCount('id')).toBe(0)
	expect(
		new MessageRetryManager(silent, 5, { groupReconnectScope: {} }).getRecentMessage('1@g.us', 'id')
	).toBeUndefined()
	a.deleteRecentMessage('1@g.us', 'id')
	expect(b.getRecentMessage('1@g.us', 'id')).toBeUndefined()
})

it.each(['before', 'after'])('forwards group sends completed %s the replacement starts', timing => {
	const options = { groupReconnectScope: {}, maxMessages: 2 }
	const first = new MessageRetryManager(silent, 5, options)
	first.clear()
	const replacement = timing === 'after' ? new MessageRetryManager(silent, 5, options) : undefined
	first.addRecentMessage('1@g.us', 'late', { conversation: 'group' }, { groupStatus: true })
	first.addRecentMessage('2@s.whatsapp.net', 'dm', { conversation: 'private' })
	const current = replacement ?? new MessageRetryManager(silent, 5, options)
	expect(current.getRecentMessage('1@g.us', 'late')?.message.conversation).toBe('group')
	expect(current.isGroupStatusMessage('1@g.us', 'late')).toBe(true)
	expect(current.getRecentMessage('2@s.whatsapp.net', 'dm')).toBeUndefined()
	first.deleteRecentMessage('1@g.us', 'late')
	expect(current.getRecentMessage('1@g.us', 'late')).toBeUndefined()
})

it('bounds late sends and honors revocation while disconnected', () => {
	const options = { groupReconnectScope: {}, maxMessages: 2 }
	const first = new MessageRetryManager(silent, 5, options)
	first.addRecentMessage('1@g.us', 'old', {})
	first.clear()
	first.addRecentMessage('1@g.us', 'late', {})
	first.addRecentMessage('1@g.us', 'revoked', {})
	first.deleteRecentMessage('1@g.us', 'revoked')
	const current = new MessageRetryManager(silent, 5, options)
	expect(current.getRecentMessage('1@g.us', 'old')).toBeUndefined()
	expect(current.getRecentMessage('1@g.us', 'late')).toBeDefined()
	expect(current.getRecentMessage('1@g.us', 'revoked')).toBeUndefined()
})

it('expires group sends completed while disconnected', async () => {
	const options = { groupReconnectScope: {}, ttlMs: 10 }
	const first = new MessageRetryManager(silent, 5, options)
	first.clear()
	first.addRecentMessage('1@g.us', 'late', {})
	await new Promise(resolve => setTimeout(resolve, 30))
	const current = new MessageRetryManager(silent, 5, options)
	expect(current.getRecentMessage('1@g.us', 'late')).toBeUndefined()
})

describe('MessageRetryManager.tryIncrement (M12)', () => {
	it('increments below the cap and returns proceed: true', () => {
		const m = new MessageRetryManager(silent, 5)
		const a = m.tryIncrement('msg-1')
		const b = m.tryIncrement('msg-1')
		expect(a).toEqual({ proceed: true, count: 1 })
		expect(b).toEqual({ proceed: true, count: 2 })
	})

	it('refuses to increment at or above the cap', () => {
		const m = new MessageRetryManager(silent, 3)
		expect(m.tryIncrement('msg-1').count).toBe(1)
		expect(m.tryIncrement('msg-1').count).toBe(2)
		expect(m.tryIncrement('msg-1').count).toBe(3)
		const blocked = m.tryIncrement('msg-1')
		expect(blocked.proceed).toBe(false)
		expect(blocked.count).toBe(3)
	})

	it('different message ids increment independently', () => {
		const m = new MessageRetryManager(silent, 5)
		expect(m.tryIncrement('a').count).toBe(1)
		expect(m.tryIncrement('b').count).toBe(1)
		expect(m.tryIncrement('a').count).toBe(2)
		expect(m.tryIncrement('b').count).toBe(2)
	})

	it('bounds the retryCounters cache (M12) — exceeding `max` evicts oldest entries', () => {
		const m = new MessageRetryManager(silent, 5)
		// Drive the LRU well past `max: 10_000` so eviction kicks in.
		for (let i = 0; i < 11_000; i++) m.tryIncrement(`msg-${i}`)

		// At least the very first should have been evicted (LRU). Sample-check.
		expect(m.getRetryCount('msg-0')).toBe(0)
		// Recent entries still present.
		expect(m.getRetryCount('msg-10999')).toBe(1)
	})
})

describe('MessageRetryManager recent message cache sizing', () => {
	const msg = (text: string) => ({ conversation: text })

	it('keeps 256 messages by default and evicts the oldest after that', () => {
		const m = new MessageRetryManager(silent, 5)
		for (let i = 0; i <= DEFAULT_RECENT_MESSAGE_CACHE_SIZE; i++) {
			m.addRecentMessage('a@s.whatsapp.net', `id-${i}`, msg(`${i}`))
		}

		expect(DEFAULT_RECENT_MESSAGE_CACHE_SIZE).toBe(256)
		expect(m.getRecentMessage('a@s.whatsapp.net', 'id-0')).toBeUndefined()
		expect(m.getRecentMessage('a@s.whatsapp.net', 'id-1')?.message).toEqual(msg('1'))
		expect(m.getRecentMessage('a@s.whatsapp.net', 'id-256')?.message).toEqual(msg('256'))
	})

	it('honours maxMessages', () => {
		const m = new MessageRetryManager(silent, 5, { maxMessages: 2 })
		m.addRecentMessage('a@s.whatsapp.net', 'id-1', msg('1'))
		m.addRecentMessage('a@s.whatsapp.net', 'id-2', msg('2'))
		m.addRecentMessage('a@s.whatsapp.net', 'id-3', msg('3'))

		expect(m.getRecentMessage('a@s.whatsapp.net', 'id-1')).toBeUndefined()
		expect(m.getRecentMessage('a@s.whatsapp.net', 'id-2')).toBeDefined()
		expect(m.getRecentMessage('a@s.whatsapp.net', 'id-3')).toBeDefined()
	})

	it('has no time limit by default', async () => {
		const m = new MessageRetryManager(silent, 5)
		m.addRecentMessage('a@s.whatsapp.net', 'id-1', msg('1'))
		await new Promise(resolve => setTimeout(resolve, 30))
		expect(m.getRecentMessage('a@s.whatsapp.net', 'id-1')).toBeDefined()
		// the previous default was a five minute TTL; waiting that out is not practical here
		const cache = (m as unknown as { recentMessagesMap: LRUCache<string, object> }).recentMessagesMap
		expect(cache.ttl).toBe(0)
	})

	it('expires messages after ttlMs', async () => {
		const m = new MessageRetryManager(silent, 5, { ttlMs: 10 })
		m.addRecentMessage('a@s.whatsapp.net', 'id-1', msg('1'))
		expect(m.getRecentMessage('a@s.whatsapp.net', 'id-1')).toBeDefined()
		await new Promise(resolve => setTimeout(resolve, 40))
		expect(m.getRecentMessage('a@s.whatsapp.net', 'id-1')).toBeUndefined()
	})

	it.each([0, Infinity])('treats ttlMs %p as no time limit', async ttlMs => {
		const m = new MessageRetryManager(silent, 5, { ttlMs })
		m.addRecentMessage('a@s.whatsapp.net', 'id-1', msg('1'))
		await new Promise(resolve => setTimeout(resolve, 20))
		expect(m.getRecentMessage('a@s.whatsapp.net', 'id-1')).toBeDefined()
	})

	it('falls back to the default size for an invalid maxMessages', () => {
		const m = new MessageRetryManager(silent, 5, { maxMessages: 0 })
		for (let i = 0; i < DEFAULT_RECENT_MESSAGE_CACHE_SIZE; i++) {
			m.addRecentMessage('a@s.whatsapp.net', `id-${i}`, msg(`${i}`))
		}

		expect(m.getRecentMessage('a@s.whatsapp.net', 'id-0')).toBeDefined()
		m.addRecentMessage('a@s.whatsapp.net', 'id-overflow', msg('overflow'))
		// id-0 was just read, so the least recently used entry is now id-1
		expect(m.getRecentMessage('a@s.whatsapp.net', 'id-1')).toBeUndefined()
		expect(m.getRecentMessage('a@s.whatsapp.net', 'id-0')).toBeDefined()
	})
})

describe('MessageRetryManager group status flag', () => {
	it('remembers a group status send after the cached message is removed', () => {
		const m = new MessageRetryManager(silent, 5)
		m.addRecentMessage('1@g.us', 'GS_1', { conversation: 'x' }, { groupStatus: true })
		m.addRecentMessage('1@g.us', 'PLAIN_1', { conversation: 'y' })

		m.markRetrySuccess('GS_1')
		expect(m.getRecentMessage('1@g.us', 'GS_1')).toBeUndefined()
		expect(m.isGroupStatusMessage('1@g.us', 'GS_1')).toBe(true)
		expect(m.isGroupStatusMessage('1@g.us', 'PLAIN_1')).toBe(false)
		// the same custom ID in another chat is not a group status
		m.addRecentMessage('2@g.us', 'GS_1', { conversation: 'z' })
		expect(m.isGroupStatusMessage('2@g.us', 'GS_1')).toBe(false)
	})
})

describe('MessageRetryManager.deleteRecentMessage', () => {
	it('drops only that message from the cache', () => {
		const m = new MessageRetryManager(silent, 5)
		m.addRecentMessage('a@s.whatsapp.net', 'A', { conversation: 'a' })
		m.addRecentMessage('a@s.whatsapp.net', 'B', { conversation: 'b' })
		m.deleteRecentMessage('a@s.whatsapp.net', 'A')
		expect(m.getRecentMessage('a@s.whatsapp.net', 'A')).toBeUndefined()
		expect(m.getRecentMessage('a@s.whatsapp.net', 'B')).toBeDefined()
	})
})

it('keeps a group payload available to subsequent recipients while enforcing revocation and eviction', () => {
	const m = new MessageRetryManager(silent, 5, { maxMessages: 2 })
	const group = '1@g.us'
	m.addRecentMessage(group, 'shared', { conversation: 'group' })
	m.addRecentMessage('2@s.whatsapp.net', 'shared', { conversation: 'direct' })
	m.markRetrySuccess('shared', '2@s.whatsapp.net')
	expect(m.getRecentMessage('2@s.whatsapp.net', 'shared')).toBeUndefined()
	for (let n = 0; n < 2; n++) {
		expect(m.getRecentMessage(group, 'shared')?.message.conversation).toBe('group')
		m.markRetrySuccess('shared', group)
	}

	m.addRecentMessage(group, 'two', {})
	m.addRecentMessage(group, 'three', {})
	expect(m.getRecentMessage(group, 'shared')).toBeUndefined()
	m.markRetrySuccess('two', group)
	m.deleteRecentMessage(group, 'two')
	expect(m.getRecentMessage(group, 'two')).toBeUndefined()
})
