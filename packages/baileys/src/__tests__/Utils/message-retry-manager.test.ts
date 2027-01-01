/**
 * Stage 6 — MessageRetryManager unit tests.
 *
 * Covers the M12 changes:
 *   - `tryIncrement` is an atomic check-and-increment (single sync block);
 *   - returns `proceed: false` at the cap;
 *   - LRU caches are bounded (`max: 10_000`) so a stream of unique ids does
 *     not grow them indefinitely.
 */
import { jest } from '@jest/globals'
import type { LRUCache } from 'lru-cache'
import P from 'pino'
import { DEFAULT_RECENT_MESSAGE_CACHE_SIZE, MessageRetryManager } from '../../Utils/message-retry-manager'

const silent = P({ level: 'silent' })

// the lifetimes are a few milliseconds, which a slow machine can use up between two lines,
// so these tests move the clock by hand (Bun has no advanceTimersByTimeAsync)
let now = 0
const advance = async (ms: number) => {
	now += ms
	// lru-cache reuses the time it read until its own 1 ms timer fires
	await new Promise(resolve => setTimeout(resolve, 5))
}

/** Holds all new timers until the returned function moves the clock past their time */
const holdTimers = () => {
	const timers = new Map<object, { at: number; run: () => void }>()
	jest.spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms = 0) => {
		const timer = { unref: () => timer }
		timers.set(timer, { at: now + ms, run })
		return timer
	}) as never)
	jest.spyOn(globalThis, 'clearTimeout').mockImplementation(timer => void timers.delete(timer as object))

	return (ms: number) => {
		const end = now + ms
		for (;;) {
			const next = [...timers].filter(([, { at }]) => at <= end).sort(([, a], [, b]) => a.at - b.at)[0]
			if (!next) break
			const [timer, { at, run }] = next
			timers.delete(timer)
			now = Math.max(now, at)
			run()
		}

		now = end
	}
}

beforeEach(() => {
	now = Date.now()
	jest.spyOn(performance, 'now').mockImplementation(() => now)
	jest.spyOn(Date, 'now').mockImplementation(() => now)
})

afterEach(() => {
	jest.restoreAllMocks()
})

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
	await advance(30)
	const current = new MessageRetryManager(silent, 5, options)
	expect(current.getRecentMessage('1@g.us', 'late')).toBeUndefined()
})

describe('MessageRetryManager groupReconnectScope edge cases', () => {
	it('does not retain group messages across reconnects by default', () => {
		const first = new MessageRetryManager(silent, 5)
		first.addRecentMessage('1@g.us', 'msg-1', { conversation: 'hello' }, { groupStatus: true })
		first.clear()
		const replacement = new MessageRetryManager(silent, 5)
		expect(replacement.getRecentMessage('1@g.us', 'msg-1')).toBeUndefined()
		expect(replacement.isGroupStatusMessage('1@g.us', 'msg-1')).toBe(false)
	})

	it.each(['after', 'before'])(
		'prevents a delayed pre-revocation group add from restoring a revoked payload (%s replacement starts)',
		timing => {
			const options = { groupReconnectScope: {}, maxMessages: 4 }
			const first = new MessageRetryManager(silent, 5, options)
			first.clear()

			let current: MessageRetryManager
			if (timing === 'after') {
				current = new MessageRetryManager(silent, 5, options)
				current.deleteRecentMessage('1@g.us', 'revoked-id')
			} else {
				first.deleteRecentMessage('1@g.us', 'revoked-id')
				current = new MessageRetryManager(silent, 5, options)
			}

			// Delayed send from the previous socket finishes after the revoke.
			first.addRecentMessage('1@g.us', 'revoked-id', { conversation: 'secret' }, { groupStatus: true })
			first.addRecentMessage('1@g.us', 'kept-id', { conversation: 'visible' })
			// Same ID in a different group is unaffected.
			first.addRecentMessage('2@g.us', 'revoked-id', { conversation: 'other group' })

			expect(current.getRecentMessage('1@g.us', 'revoked-id')).toBeUndefined()
			expect(current.isGroupStatusMessage('1@g.us', 'revoked-id')).toBe(false)
			expect(current.getRecentMessage('1@g.us', 'kept-id')?.message.conversation).toBe('visible')
			expect(current.getRecentMessage('2@g.us', 'revoked-id')?.message.conversation).toBe('other group')
		}
	)

	it('isolates messages and revocations between distinct account scopes in the same group', () => {
		const scopeA = {}
		const scopeB = {}
		const a1 = new MessageRetryManager(silent, 5, { groupReconnectScope: scopeA })
		const b1 = new MessageRetryManager(silent, 5, { groupReconnectScope: scopeB })
		const unscoped = new MessageRetryManager(silent, 5)

		a1.addRecentMessage('1@g.us', 'shared-id', { conversation: 'from-A' }, { groupStatus: true })
		b1.addRecentMessage('1@g.us', 'shared-id', { conversation: 'from-B' })
		a1.deleteRecentMessage('1@g.us', 'shared-id')

		a1.clear()
		b1.clear()

		const a2 = new MessageRetryManager(silent, 5, { groupReconnectScope: scopeA })
		const b2 = new MessageRetryManager(silent, 5, { groupReconnectScope: scopeB })

		expect(a2.getRecentMessage('1@g.us', 'shared-id')).toBeUndefined()
		expect(a2.isGroupStatusMessage('1@g.us', 'shared-id')).toBe(false)
		expect(b2.getRecentMessage('1@g.us', 'shared-id')?.message.conversation).toBe('from-B')
		expect(unscoped.getRecentMessage('1@g.us', 'shared-id')).toBeUndefined()
	})

	it('clears reads on the ended manager while keeping carried-over messages for its replacement', () => {
		const scope = {}
		const first = new MessageRetryManager(silent, 5, { groupReconnectScope: scope })
		first.addRecentMessage('1@g.us', 'id-1', { conversation: 'group' }, { groupStatus: true })
		first.clear()

		expect(first.getRecentMessage('1@g.us', 'id-1')).toBeUndefined()
		expect(first.isGroupStatusMessage('1@g.us', 'id-1')).toBe(false)

		const second = new MessageRetryManager(silent, 5, { groupReconnectScope: scope })
		expect(second.getRecentMessage('1@g.us', 'id-1')?.message.conversation).toBe('group')
		expect(second.isGroupStatusMessage('1@g.us', 'id-1')).toBe(true)
	})

	it('enforces ttlMs expiry across reconnects for messages sent before disconnect', async () => {
		const scope = {}
		const first = new MessageRetryManager(silent, 5, { groupReconnectScope: scope, ttlMs: 25 })
		first.addRecentMessage('1@g.us', 'expiring', { conversation: 'soon gone' })
		first.clear()

		const second = new MessageRetryManager(silent, 5, { groupReconnectScope: scope, ttlMs: 25 })
		expect(second.getRecentMessage('1@g.us', 'expiring')?.message.conversation).toBe('soon gone')

		await advance(45)
		expect(second.getRecentMessage('1@g.us', 'expiring')).toBeUndefined()
	})

	it('keeps using the same cache for a scope while its limits stay the same', () => {
		const scope = {}
		const groupMessages = (maxMessages: number) =>
			(
				new MessageRetryManager(silent, 5, { groupReconnectScope: scope, maxMessages }) as unknown as {
					groupCache: { messages: object }
				}
			).groupCache.messages

		const messages = groupMessages(4)
		expect(groupMessages(4)).toBe(messages)
		expect(groupMessages(2)).not.toBe(messages)
	})

	it('applies updated maxMessages and ttlMs when reconnecting on the same scope', async () => {
		const scope = {}
		const first = new MessageRetryManager(silent, 5, { groupReconnectScope: scope, maxMessages: 4 })
		first.addRecentMessage('1@g.us', 'm1', { conversation: '1' })
		first.addRecentMessage('1@g.us', 'm2', { conversation: '2' })
		first.addRecentMessage('1@g.us', 'm3', { conversation: '3' })
		first.clear()

		const second = new MessageRetryManager(silent, 5, { groupReconnectScope: scope, maxMessages: 2, ttlMs: 20 })
		expect(second.getRecentMessage('1@g.us', 'm1')).toBeUndefined()
		expect(second.getRecentMessage('1@g.us', 'm2')?.message.conversation).toBe('2')
		expect(second.getRecentMessage('1@g.us', 'm3')?.message.conversation).toBe('3')

		await advance(40)
		expect(second.getRecentMessage('1@g.us', 'm2')).toBeUndefined()
		expect(second.getRecentMessage('1@g.us', 'm3')).toBeUndefined()
	})

	it('applies a changed ttlMs to carried entries by their age', async () => {
		const scope = {}
		new MessageRetryManager(silent, 5, { groupReconnectScope: scope, ttlMs: 60_000 }).addRecentMessage(
			'1@g.us',
			'A',
			{}
		)
		const shorter = new MessageRetryManager(silent, 5, { groupReconnectScope: scope, ttlMs: 20 })
		expect(shorter.getRecentMessage('1@g.us', 'A')).toBeDefined()
		await advance(40)
		expect(shorter.getRecentMessage('1@g.us', 'A')).toBeUndefined()

		shorter.addRecentMessage('1@g.us', 'B', {})
		const unlimited = new MessageRetryManager(silent, 5, { groupReconnectScope: scope })
		await advance(40)
		expect(unlimited.getRecentMessage('1@g.us', 'B')).toBeDefined()
	})

	it('frees the place of a carried entry once its remaining time is over', () => {
		// the place is freed by a timer in lru-cache, so the timers move with the clock here
		const pass = holdTimers()
		const scope = {}
		const first = new MessageRetryManager(silent, 5, { groupReconnectScope: scope, ttlMs: 1500 })
		first.addRecentMessage('1@g.us', 'A', {})
		pass(1000)
		first.addRecentMessage('1@g.us', 'B', {})

		const second = new MessageRetryManager(silent, 5, { groupReconnectScope: scope, ttlMs: 1510, maxMessages: 2 })
		// using A makes B the oldest entry, so B would go first if A still held a place after it expired
		second.getRecentMessage('1@g.us', 'A')
		pass(550)
		second.addRecentMessage('1@g.us', 'C', {})

		expect(second.getRecentMessage('1@g.us', 'A')).toBeUndefined()
		expect(second.getRecentMessage('1@g.us', 'B')).toBeDefined()
		expect(second.getRecentMessage('1@g.us', 'C')).toBeDefined()
	})

	it('keeps a shared group message when a retry with the same ID fails', () => {
		const m = new MessageRetryManager(silent, 5, { groupReconnectScope: {} })
		m.addRecentMessage('1@g.us', 'same-id', { conversation: 'sent' })
		m.markRetryFailed('same-id')
		expect(m.getRecentMessage('1@g.us', 'same-id')?.message.conversation).toBe('sent')
	})

	it('ignores a non-object groupReconnectScope at runtime without throwing', () => {
		const badScope = 'not-an-object' as unknown as object
		const first = new MessageRetryManager(silent, 5, { groupReconnectScope: badScope })
		first.addRecentMessage('1@g.us', 'm1', { conversation: '1' })
		first.clear()
		const second = new MessageRetryManager(silent, 5, { groupReconnectScope: badScope })
		expect(second.getRecentMessage('1@g.us', 'm1')).toBeUndefined()
	})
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
		await advance(30)
		expect(m.getRecentMessage('a@s.whatsapp.net', 'id-1')).toBeDefined()
		// the previous default was a five minute TTL; waiting that out is not practical here
		const cache = (m as unknown as { recentMessagesMap: LRUCache<string, object> }).recentMessagesMap
		expect(cache.ttl).toBe(0)
	})

	it('expires messages after ttlMs', async () => {
		const m = new MessageRetryManager(silent, 5, { ttlMs: 10 })
		m.addRecentMessage('a@s.whatsapp.net', 'id-1', msg('1'))
		expect(m.getRecentMessage('a@s.whatsapp.net', 'id-1')).toBeDefined()
		await advance(40)
		expect(m.getRecentMessage('a@s.whatsapp.net', 'id-1')).toBeUndefined()
	})

	it.each([0, Infinity])('treats ttlMs %p as no time limit', async ttlMs => {
		const m = new MessageRetryManager(silent, 5, { ttlMs })
		m.addRecentMessage('a@s.whatsapp.net', 'id-1', msg('1'))
		await advance(20)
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

it('forgets a direct message after one lookup, unless it is kept for other devices', () => {
	const m = new MessageRetryManager(silent, 5)
	const jid = '2@s.whatsapp.net'
	const cache = m['recentMessagesMap']
	const lookups = [jest.spyOn(cache, 'get'), jest.spyOn(cache, 'peek')]
	m.addRecentMessage(jid, 'plain', { conversation: 'a' })
	m.addRecentMessage(jid, 'kept', { conversation: 'b' }, { sendOverrides: {} })
	m.getRecentMessage(jid, 'plain')
	m.markRetrySuccess('plain', jid)
	expect(lookups.flatMap(lookup => lookup.mock.calls)).toHaveLength(1)
	m.markRetrySuccess('kept', jid, true)
	expect(m.getRecentMessage(jid, 'plain')).toBeUndefined()
	expect(m.getRecentMessage(jid, 'kept')).toBeDefined()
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

describe('MessageRetryManager composite message identity', () => {
	const group = '120363000000001@g.us'
	const alice = { remoteJid: group, id: 'SAME-ID', fromMe: false, participant: '111@s.whatsapp.net' }
	const bob = { remoteJid: group, id: 'SAME-ID', fromMe: false, participant: '222@s.whatsapp.net' }
	const dm = { remoteJid: '333@s.whatsapp.net', id: 'SAME-ID', fromMe: false }

	it('keeps retry counters apart for the same ID from different authors and chats', () => {
		const m = new MessageRetryManager(silent, 2)
		expect(m.tryIncrement(alice)).toEqual({ proceed: true, count: 1 })
		expect(m.tryIncrement(alice)).toEqual({ proceed: true, count: 2 })
		expect(m.tryIncrement(alice).proceed).toBe(false)
		// bob and the direct chat have their own limits
		expect(m.tryIncrement(bob)).toEqual({ proceed: true, count: 1 })
		expect(m.tryIncrement(dm)).toEqual({ proceed: true, count: 1 })
		expect(m.getRetryCount(alice)).toBe(2)
		expect(m.getRetryCount(bob)).toBe(1)
		m.restoreRetryCount(bob, 5)
		expect(m.getRetryCount(bob)).toBe(5)
		expect(m.getRetryCount(dm)).toBe(1)
		expect(m.hasExceededMaxRetries(bob)).toBe(true)
		expect(m.hasExceededMaxRetries(dm)).toBe(false)
	})

	it('cancels only the phone request of the same identity', () => {
		jest.useFakeTimers()
		try {
			const m = new MessageRetryManager(silent, 5)
			const calls: string[] = []
			m.schedulePhoneRequest(alice, () => calls.push('alice'), 1000)
			m.schedulePhoneRequest(bob, () => calls.push('bob'), 1000)
			m.cancelPendingPhoneRequest(alice)
			jest.advanceTimersByTime(1000)
			expect(calls).toEqual(['bob'])
		} finally {
			jest.useRealTimers()
		}
	})

	it('does not remove a sent message when an incoming message with the same ID fails', () => {
		const m = new MessageRetryManager(silent, 5)
		m.addRecentMessage('333@s.whatsapp.net', 'SAME-ID', { conversation: 'sent' })
		m.addRecentMessage('444@s.whatsapp.net', 'SAME-ID', { conversation: 'sent elsewhere' })
		m.markRetryFailed(dm)
		expect(m.getRecentMessage('333@s.whatsapp.net', 'SAME-ID')?.message.conversation).toBe('sent')
		expect(m.getRecentMessage('444@s.whatsapp.net', 'SAME-ID')?.message.conversation).toBe('sent elsewhere')
	})

	it('removes only the sent message of the chat that succeeded', () => {
		const m = new MessageRetryManager(silent, 5)
		m.addRecentMessage('333@s.whatsapp.net', 'SAME-ID', { conversation: 'one' })
		m.addRecentMessage('444@s.whatsapp.net', 'SAME-ID', { conversation: 'two' })
		m.incrementRetryCount({ remoteJid: '333@s.whatsapp.net', id: 'SAME-ID', fromMe: true })
		m.markRetrySuccess({ remoteJid: '333@s.whatsapp.net', id: 'SAME-ID', fromMe: true }, '333@s.whatsapp.net')
		expect(m.getRecentMessage('333@s.whatsapp.net', 'SAME-ID')).toBeUndefined()
		expect(m.getRecentMessage('444@s.whatsapp.net', 'SAME-ID')?.message.conversation).toBe('two')
		expect(m.getRetryCount({ remoteJid: '333@s.whatsapp.net', id: 'SAME-ID', fromMe: true })).toBe(0)
	})
})
