import NodeCache from '@cacheable/node-cache'
import { describe, expect, it, jest } from '@jest/globals'
import { deviceCacheKey, matchesDeviceRoster, resolveCachedDevices } from '../../Socket/device-cache'
import type { PossiblyExtendedCacheStore } from '../../Types'
import type { ILogger } from '../../Utils/logger'
import { type FullJid, META_AI_BOT_JID } from '../../WABinary'

const noop = () => {}

const silentLogger: ILogger = {
	level: 'silent',
	trace: noop,
	debug: noop,
	info: noop,
	warn: noop,
	error: noop,
	child: () => silentLogger
}

describe('matchesDeviceRoster', () => {
	it('matches plain, hosted, and c.us rosters', () => {
		expect(
			matchesDeviceRoster('15550000001@s.whatsapp.net', [
				{ user: '15550000001', server: 's.whatsapp.net', device: 0 },
				{ user: '15550000001', server: 'hosted', device: 99 },
				{ user: '15550000001', server: 'c.us', device: 2 }
			])
		).toBe(true)

		expect(
			matchesDeviceRoster('200000000000001@lid', [
				{ user: '200000000000001', server: 'lid', device: 0 },
				{ user: '200000000000001', server: 'hosted.lid', device: 99 }
			])
		).toBe(true)
	})

	it('rejects keys that lack an @ separator at the user boundary', () => {
		expect(matchesDeviceRoster('12345xlid', [{ user: '12345', server: 'lid', device: 0 }])).toBe(false)
		expect(matchesDeviceRoster('12345@lid', [{ user: '12345', server: 's.whatsapp.net', device: 0 }])).toBe(false)
		expect(matchesDeviceRoster('12345@lid', [{ user: '1234', server: 'lid', device: 0 }])).toBe(false)
	})

	it('rejects non-arrays and nullish entries', () => {
		expect(matchesDeviceRoster('12345@lid', null as unknown as FullJid[])).toBe(false)
		expect(matchesDeviceRoster('12345@lid', [null as unknown as FullJid])).toBe(false)
		expect(
			matchesDeviceRoster('12345@lid', [
				{ user: '12345', server: 'lid', device: 0 },
				{ user: '99999', server: 'lid', device: 0 }
			])
		).toBe(false)
	})

	it('agrees with deviceCacheKey across empty and edge-case fields', () => {
		const cases: [string, FullJid][] = [
			['@lid', { user: '', server: 'lid', device: 0 }],
			['12345@undefined', { user: '12345', server: undefined as unknown as FullJid['server'], device: 0 }],
			['12345@lid', { user: '12345', server: 'lid', device: 0 }]
		]
		for (const [key, device] of cases) {
			expect(matchesDeviceRoster(key, [device])).toBe(deviceCacheKey(device) === key)
		}
	})
})

describe('resolveCachedDevices', () => {
	it('skips entries that are no JID', async () => {
		const jids = [undefined, null, '12345@lid'] as unknown as string[]
		expect(await resolveCachedDevices(jids, true, new NodeCache<FullJid[]>(), silentLogger)).toEqual({
			deviceResults: [],
			toFetch: ['12345@lid']
		})
	})

	const pn = '5511999999999@s.whatsapp.net'
	const lid = '200000000000001@lid'
	const explicit = '200000000000001:2@lid'
	const lidRoster: FullJid[] = [
		{ user: '200000000000001', server: 'lid', device: 0 },
		{ user: '200000000000001', server: 'lid', device: 4 }
	]

	it('preserves [explicit & bots, cached] order and misses on plain NodeCache', async () => {
		const cache = new NodeCache<FullJid[]>({ stdTTL: 60, useClones: false })
		cache.set(lid, lidRoster)

		const { deviceResults, toFetch } = await resolveCachedDevices(
			[pn, lid, explicit, 'invalid', META_AI_BOT_JID, lid],
			true,
			cache,
			silentLogger
		)

		expect(deviceResults.map(d => d.jid)).toEqual([
			explicit,
			META_AI_BOT_JID,
			lid,
			'200000000000001:4@lid',
			lid,
			'200000000000001:4@lid'
		])
		expect(toFetch).toEqual([pn])
	})

	it('reads one roster for the hosted and the plain address of a user', async () => {
		const cache = new NodeCache<FullJid[]>({ stdTTL: 60, useClones: false })
		cache.set(lid, [
			...lidRoster,
			{ user: '200000000000001', server: 'hosted.lid', device: 99 },
			{ user: '200000000000001', server: 'hosted.lid', device: 0 }
		])
		const devices = [lid, '200000000000001:4@lid', '200000000000001:99@hosted.lid', '200000000000001@hosted.lid']

		const { deviceResults, toFetch } = await resolveCachedDevices(
			['200000000000001@hosted.lid', '5511999999999@hosted'],
			true,
			cache,
			silentLogger
		)
		expect(deviceResults.map(d => d.jid)).toEqual(devices)
		expect(toFetch).toEqual(['5511999999999@hosted'])
	})

	it('gives the caller its own objects', async () => {
		const cache = new NodeCache<FullJid[]>({ stdTTL: 60, useClones: false })
		cache.set(lid, lidRoster)
		const { deviceResults } = await resolveCachedDevices([lid], true, cache, silentLogger)
		for (const device of deviceResults) device.device = 7
		expect(cache.get(lid)).toEqual([
			{ user: '200000000000001', server: 'lid', device: 0 },
			{ user: '200000000000001', server: 'lid', device: 4 }
		])
	})

	it('does not read the cache when it is not wanted or not needed', async () => {
		const cache = new NodeCache<FullJid[]>({ stdTTL: 60, useClones: false })
		cache.set(lid, lidRoster)
		const get = jest.spyOn(cache, 'get')
		const mget = jest.spyOn(cache, 'mget')
		const c = '5511999999999@c.us'
		expect(await resolveCachedDevices([lid, explicit, c], false, cache, silentLogger)).toEqual({
			deviceResults: [{ user: '200000000000001', device: 2, jid: explicit }],
			toFetch: [lid, pn]
		})
		expect((await resolveCachedDevices([explicit], true, cache, silentLogger)).toFetch).toEqual([])
		expect(get).not.toHaveBeenCalled()
		expect(mget).not.toHaveBeenCalled()
	})

	it('works with a custom async get/set cache (no mget) and propagates get errors', async () => {
		const map = new Map<string, FullJid[]>([[lid, lidRoster]])
		const asyncCache: PossiblyExtendedCacheStore = {
			get: async <T>(key: string) => map.get(key) as T,
			set: async <T>(key: string, value: T) => {
				map.set(key, value as unknown as FullJid[])
			},
			del: async key => {
				map.delete(key)
			},
			flushAll: async () => {
				map.clear()
			}
		}

		const { deviceResults, toFetch } = await resolveCachedDevices(
			[pn, lid, explicit, META_AI_BOT_JID],
			true,
			asyncCache,
			silentLogger
		)
		expect(deviceResults.map(d => d.jid)).toEqual([explicit, META_AI_BOT_JID, lid, '200000000000001:4@lid'])
		expect(toFetch).toEqual([pn])

		const failingCache: PossiblyExtendedCacheStore = {
			...asyncCache,
			get: async () => {
				throw new Error('redis down')
			}
		}
		await expect(resolveCachedDevices([lid], true, failingCache, silentLogger)).rejects.toThrow('redis down')
	})

	it('works with a custom mget cache and preserves order', async () => {
		const mget = jest.fn(async (keys: string[]) => {
			const res: Record<string, FullJid[] | undefined> = {}
			for (const k of keys) {
				if (k === lid) res[k] = lidRoster
			}

			return res
		})
		const get = jest.fn(async () => undefined)
		const mgetCache: PossiblyExtendedCacheStore = {
			get: get as PossiblyExtendedCacheStore['get'],
			mget: mget as PossiblyExtendedCacheStore['mget'],
			set: async () => {},
			del: async () => {},
			flushAll: async () => {}
		}

		const { deviceResults, toFetch } = await resolveCachedDevices(
			[pn, lid, explicit, META_AI_BOT_JID],
			true,
			mgetCache,
			silentLogger
		)
		expect(mget).toHaveBeenCalledWith([pn, lid])
		expect(deviceResults.map(d => d.jid)).toEqual([explicit, META_AI_BOT_JID, lid, '200000000000001:4@lid'])
		expect(toFetch).toEqual([pn])

		mget.mockResolvedValueOnce(undefined as never)
		expect((await resolveCachedDevices([pn, lid], true, mgetCache, silentLogger)).toFetch).toEqual([pn, lid])
		expect(get).not.toHaveBeenCalled()
	})

	it('honors a NodeCache subclass overriding get (including throws)', async () => {
		const calls: string[] = []
		class SubGetCache extends NodeCache<FullJid[]> {
			override get(key: string | number) {
				calls.push(String(key))
				return super.get(key)
			}
		}

		const cache = new SubGetCache({ stdTTL: 60, useClones: false })
		cache.set(lid, lidRoster)
		const { deviceResults, toFetch } = await resolveCachedDevices([pn, lid, explicit], true, cache, silentLogger)
		expect(calls).toEqual([pn, lid])
		expect(deviceResults.map(d => d.jid)).toEqual([explicit, lid, '200000000000001:4@lid'])
		expect(toFetch).toEqual([pn])

		class ThrowingGetCache extends NodeCache<FullJid[]> {
			override get(): never {
				throw new Error('subclass get boom')
			}
		}

		const throwing = new ThrowingGetCache({ stdTTL: 60, useClones: false })
		await expect(resolveCachedDevices([lid], true, throwing, silentLogger)).rejects.toThrow('subclass get boom')
	})

	it('honors a NodeCache subclass overriding mget (including throws)', async () => {
		const mgetCalls: string[][] = []
		class SubMgetCache extends NodeCache<FullJid[]> {
			override mget<T = FullJid[]>(keys: (string | number)[]) {
				mgetCalls.push(keys.map(String))
				return super.mget<T>(keys)
			}
		}

		const cache = new SubMgetCache({ stdTTL: 60, useClones: false })
		cache.set(lid, lidRoster)
		const { deviceResults, toFetch } = await resolveCachedDevices([pn, lid, explicit], true, cache, silentLogger)
		expect(mgetCalls).toEqual([[pn, lid]])
		expect(deviceResults.map(d => d.jid)).toEqual([explicit, lid, '200000000000001:4@lid'])
		expect(toFetch).toEqual([pn])

		class ThrowingMgetCache extends NodeCache<FullJid[]> {
			override mget(): never {
				throw new Error('subclass mget boom')
			}
		}

		const throwing = new ThrowingMgetCache({ stdTTL: 60, useClones: false })
		await expect(resolveCachedDevices([lid], true, throwing, silentLogger)).rejects.toThrow('subclass mget boom')
	})
})
