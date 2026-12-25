import { jest } from '@jest/globals'
import { randomBytes } from 'crypto'
import P from 'pino'
import type { CacheStore, SignalDataSet, SignalDataTypeMap, SignalKeyStore } from '../../Types'
import { makeCacheableSignalKeyStore } from '../../Utils/auth-utils'
import { readableSessions, RECENT_SESSIONS, SignalKeyCache } from '../../Utils/signal-key-cache'

const logger = P({ level: 'silent' })
type Session = SignalDataTypeMap['session']

const base64 = (bytes: number) => randomBytes(bytes).toString('base64')

/** A session row as 6.x and 7.x save it */
const makeRow = (counter = 0) => {
	const baseKey = base64(33)
	const pubKey = base64(33)
	return {
		_sessions: {
			[baseKey]: {
				registrationId: 1234,
				currentRatchet: {
					ephemeralKeyPair: { pubKey, privKey: base64(32) },
					lastRemoteEphemeralKey: base64(33),
					previousCounter: 0,
					rootKey: base64(32)
				},
				indexInfo: { baseKey, baseKeyType: 1, closed: -1, used: 1, created: 1, remoteIdentityKey: base64(33) },
				_chains: { [pubKey]: { chainKey: { counter, key: base64(32) }, chainType: 1, messageKeys: { 7: base64(32) } } }
			}
		},
		version: 'v1'
	}
}

const others = Array.from({ length: RECENT_SESSIONS }, (_, i) => `session.other${i}`)
/** Uses so many other sessions that the ones before aren't recent any more */
const useOthers = (cache: SignalKeyCache) => others.forEach(key => cache.set(key, makeRow()))

describe('sessions in the key cache', () => {
	it('keeps the recently used ones as the same object', () => {
		const cache = new SignalKeyCache(300)
		const row = makeRow()
		cache.set('session.a', row)
		others.slice(1).forEach(key => cache.set(key, makeRow()))

		expect(cache.get('session.a')).toBe(row)
		// reading it made it recent again
		cache.set(others[0]!, makeRow())
		expect(cache.get('session.a')).toBe(row)
	})

	it('gives back the others with the same content, in the same order', () => {
		const cache = new SignalKeyCache(300)
		const row = makeRow()
		cache.set('session.a', row)
		useOthers(cache)

		const read = cache.get('session.a')
		expect(read).not.toBe(row)
		expect(read).toStrictEqual(row)
		expect(JSON.stringify(read)).toBe(JSON.stringify(row))
		// from here on it is a recent one
		expect(cache.get('session.a')).toBe(read)
	})

	it.each<[string, () => unknown]>([
		['a native session', () => new Uint8Array(randomBytes(300))],
		['a property that is undefined', () => ({ ...makeRow(), pendingPreKey: { preKeyId: undefined, signedKeyId: 1 } })],
		['bytes', () => ({ ...makeRow(), extra: Buffer.from([1, 2, 3]) })],
		['a number JSON has no text for', () => ({ ...makeRow(), extra: -0 })],
		['an array with a hole', () => ({ ...makeRow(), extra: new Array(2) })],
		['a date', () => ({ ...makeRow(), extra: new Date() })],
		[
			'a reference to itself',
			() => {
				const row: Record<string, unknown> = makeRow()
				row.self = row
				return row
			}
		]
	])('never converts a row with %s', (_, make) => {
		const cache = new SignalKeyCache(300)
		const row = make()
		cache.set('session.a', row)
		useOthers(cache)

		expect(cache.get('session.a')).toBe(row)
	})

	it('keeps a change someone made to a recent row', () => {
		const cache = new SignalKeyCache(300)
		cache.set('session.a', makeRow())
		cache.get<Record<string, unknown>>('session.a')!.skippedMessageKeyLimit = 5
		useOthers(cache)

		expect(cache.get('session.a')).toMatchObject({ skippedMessageKeyLimit: 5 })
	})

	it('gives an overlapping read the same row, and a later one its own', () => {
		const cache = new SignalKeyCache(300)
		cache.set('session.a', makeRow())
		useOthers(cache)

		const first = cache.get<Record<string, unknown>>('session.a')!
		expect(cache.get('session.a')).toBe(first)
		useOthers(cache)
		first.version = 'changed after it left the recent ones'
		expect(cache.get('session.a')).toMatchObject({ version: 'v1' })
	})

	it('remembers which rows the core can read, so it does not import them again', () => {
		const cache = new SignalKeyCache(300)
		const checked = makeRow()
		readableSessions.add(checked)
		cache.set('session.checked', checked)
		cache.set('session.unchecked', makeRow())
		useOthers(cache)

		expect(readableSessions.has(cache.get('session.checked')!)).toBe(true)
		expect(readableSessions.has(cache.get('session.unchecked')!)).toBe(false)
	})

	it('forgets a row that was deleted, replaced or flushed', () => {
		const cache = new SignalKeyCache(300)
		const replacement = makeRow()
		for (const key of ['session.a', 'session.b', 'session.c']) cache.set(key, makeRow())
		useOthers(cache)
		cache.del('session.a')
		cache.set('session.b', replacement)
		expect(cache.get('session.a')).toBeUndefined()
		expect(cache.get('session.b')).toBe(replacement)

		cache.flushAll()
		expect(cache.get('session.b')).toBeUndefined()
		expect(cache.get('session.c')).toBeUndefined()
	})

	it('lets a row expire at the same time as before', () => {
		const now = jest.spyOn(performance, 'now').mockReturnValue(1_000)
		try {
			const cache = new SignalKeyCache(300)
			cache.set('session.a', makeRow())
			now.mockReturnValue(200_000)
			useOthers(cache)
			expect(cache.get('session.a')).toBeDefined()
			useOthers(cache)
			now.mockReturnValue(300_999)
			expect(cache.get('session.a')).toBeDefined()
			now.mockReturnValue(301_000)
			expect(cache.get('session.a')).toBeUndefined()
		} finally {
			now.mockRestore()
		}
	})
})

describe('sessions in a cacheable key store', () => {
	const makeStore = () => {
		const calls = { get: 0, saved: [] as SignalDataSet[] }
		const store: SignalKeyStore = {
			get: async () => {
				calls.get++
				return {}
			},
			set: async data => {
				calls.saved.push(data)
			}
		}
		return { store, calls }
	}

	const rows = Object.fromEntries(
		Array.from({ length: RECENT_SESSIONS * 3 }, (_, i) => [`user${i}.0`, makeRow(i) as unknown as Session])
	)

	it('reads none of them from the store again, and saves the objects it was given', async () => {
		const { store, calls } = makeStore()
		const keys = makeCacheableSignalKeyStore(store, logger)
		await keys.set({ session: rows })
		for (const id in rows) expect((await keys.get('session', [id]))[id]).toStrictEqual(rows[id])
		expect(await keys.get('session', Object.keys(rows))).toStrictEqual(rows)

		expect(calls.get).toBe(0)
		expect(calls.saved).toHaveLength(1)
		for (const id in rows) expect(calls.saved[0]!.session![id]).toBe(rows[id])
	})

	it("hands the app's own cache the rows themselves", async () => {
		const entries = new Map<string, unknown>()
		const cache = {
			get: (key: string) => entries.get(key),
			set: (key: string, value: unknown) => void entries.set(key, value),
			del: (key: string) => void entries.delete(key),
			flushAll: () => entries.clear()
		} as CacheStore
		const keys = makeCacheableSignalKeyStore(makeStore().store, logger, cache)
		await keys.set({ session: rows })
		for (const id in rows) expect(entries.get(`session.${id}`)).toBe(rows[id])
	})
})
