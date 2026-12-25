import { jest } from '@jest/globals'
import { randomBytes } from 'crypto'
import P from 'pino'
import type { CacheStore, SignalDataSet, SignalDataTypeMap, SignalKeyStore } from '../../Types'
import { makeCacheableSignalKeyStore } from '../../Utils/auth-utils'
import { readableSessions, SignalKeyCache } from '../../Utils/signal-key-cache'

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

const SWEEP_MS = 30_000
/** Long enough that the timer found a session unused for a whole round */
const waitUntilIdle = () => jest.advanceTimersByTime(2 * SWEEP_MS)

beforeEach(() => void jest.useFakeTimers())
afterEach(() => void jest.useRealTimers())

describe('sessions in the key cache', () => {
	let cache: SignalKeyCache
	beforeEach(() => {
		cache = new SignalKeyCache(300)
	})
	afterEach(() => {
		cache.flushAll()
		// lets a sweep that is between two steps finish, as all caches share it
		jest.advanceTimersByTime(1_000)
		expect(jest.getTimerCount()).toBe(0)
	})

	it('keeps the ones in use as the same object, however many there are', () => {
		const rows = Array.from({ length: 500 }, () => makeRow())
		rows.forEach((row, i) => cache.set(`session.${i}`, row))
		for (let round = 0; round < 8; round++) {
			jest.advanceTimersByTime(SWEEP_MS)
			expect(rows.every((row, i) => cache.get(`session.${i}`) === row)).toBe(true)
		}
	})

	it('gives back the ones not used for a while with the same content, in the same order', () => {
		const row = makeRow()
		cache.set('session.a', row)
		waitUntilIdle()

		const read = cache.get('session.a')
		expect(read).not.toBe(row)
		expect(read).toStrictEqual(row)
		expect(JSON.stringify(read)).toBe(JSON.stringify(row))
		// from here on it is in use again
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
		const row = make()
		cache.set('session.a', row)
		waitUntilIdle()

		expect(cache.get('session.a')).toBe(row)
	})

	it('keeps a change someone made to a row in use', () => {
		cache.set('session.a', makeRow())
		cache.get<Record<string, unknown>>('session.a')!.skippedMessageKeyLimit = 5
		waitUntilIdle()

		expect(cache.get('session.a')).toMatchObject({ skippedMessageKeyLimit: 5 })
	})

	it('gives an overlapping read the same row, and a later one its own', () => {
		cache.set('session.a', makeRow())
		waitUntilIdle()

		const first = cache.get<Record<string, unknown>>('session.a')!
		expect(cache.get('session.a')).toBe(first)
		waitUntilIdle()
		first.version = 'changed after it was no longer in use'
		expect(cache.get('session.a')).toMatchObject({ version: 'v1' })
	})

	it('remembers which rows the core can read, so it does not import them again', () => {
		const checked = makeRow()
		readableSessions.add(checked)
		cache.set('session.checked', checked)
		cache.set('session.unchecked', makeRow())
		waitUntilIdle()

		expect(readableSessions.has(cache.get('session.checked')!)).toBe(true)
		expect(readableSessions.has(cache.get('session.unchecked')!)).toBe(false)
	})

	it('forgets a row that was deleted, replaced or flushed', () => {
		const replacement = makeRow()
		for (const key of ['session.a', 'session.b', 'session.c']) cache.set(key, makeRow())
		waitUntilIdle()
		cache.del('session.a')
		cache.set('session.b', replacement)
		expect(cache.get('session.a')).toBeUndefined()
		expect(cache.get('session.b')).toBe(replacement)

		cache.flushAll()
		expect(cache.get('session.b')).toBeUndefined()
		expect(cache.get('session.c')).toBeUndefined()
	})

	it('lets a row expire at the same time as before', () => {
		cache.set('session.a', makeRow())
		waitUntilIdle()
		expect(cache.get('session.a')).toBeDefined()
		waitUntilIdle()
		jest.advanceTimersByTime(300_000 - 4 * SWEEP_MS - 1)
		expect(cache.get('session.a')).toBeDefined()
		jest.advanceTimersByTime(1)
		expect(cache.get('session.a')).toBeUndefined()
	})

	it('converts many in steps, and leaves out what is used or replaced in the meantime', () => {
		const count = 1_000
		const last = count - 1
		const rows = Array.from({ length: count }, () => makeRow())
		rows.forEach((row, i) => cache.set(`session.${i}`, row))
		const stringify = jest.spyOn(JSON, 'stringify')
		try {
			// the timer starts its second round and converts the first few
			jest.advanceTimersByTime(2 * SWEEP_MS)
			expect(stringify.mock.calls.length).toBeGreaterThan(0)
			expect(stringify.mock.calls.length).toBeLessThan(count / 4)

			const replacement = makeRow()
			expect(cache.get(`session.${last}`)).toBe(rows[last])
			cache.set(`session.${last - 1}`, replacement)
			cache.del(`session.${last - 2}`)
			jest.advanceTimersByTime(1_000)

			expect(stringify).toHaveBeenCalledTimes(count - 3)
			expect(cache.get(`session.${last}`)).toBe(rows[last])
			expect(cache.get(`session.${last - 1}`)).toBe(replacement)
			expect(cache.get(`session.${last - 2}`)).toBeUndefined()
		} finally {
			stringify.mockRestore()
		}

		expect(cache.get('session.0')).not.toBe(rows[0])
		expect(cache.get('session.0')).toStrictEqual(rows[0])
	})
})

describe('sessions in a cacheable key store', () => {
	afterEach(() => void jest.advanceTimersByTime(1_000))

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
		Array.from({ length: 50 }, (_, i) => [`user${i}.0`, makeRow(i) as unknown as Session])
	)

	it('reads none of them from the store again, and saves the objects it was given', async () => {
		const { store, calls } = makeStore()
		const keys = makeCacheableSignalKeyStore(store, logger)
		await keys.set({ session: rows })
		waitUntilIdle()
		for (const id in rows) expect((await keys.get('session', [id]))[id]).toStrictEqual(rows[id])
		waitUntilIdle()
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
		waitUntilIdle()
		for (const id in rows) expect(entries.get(`session.${id}`)).toBe(rows[id])
	})
})
