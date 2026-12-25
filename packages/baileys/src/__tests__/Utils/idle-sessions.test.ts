import { jest } from '@jest/globals'
import { createHash, webcrypto } from 'crypto'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import P from 'pino'
import { makeLibSignalRepository } from '../../Signal/libsignal'
import type { SignalDataSet, SignalKeyStore } from '../../Types'
import { addTransactionCapability, initAuthCreds, makeCacheableSignalKeyStore } from '../../Utils/auth-utils'
import { Curve } from '../../Utils/crypto'
import { useSqliteAuthState } from '../../Utils/use-sqlite-auth-state'

const logger = P({ level: 'silent' })
const MINUTE = 60_000
/** what is unused when this begins has left at the end */
const IDLE = MINUTE + 1

const paths: string[] = []
const open: { close(): void }[] = []
const openStore = async (dbPath = join(tmpdir(), `baileys-idle-${process.pid}-${paths.length}-${Date.now()}.db`)) => {
	paths.push(dbPath)
	const { state, close } = await useSqliteAuthState({ dbPath })
	const store = { keys: state.keys, dbPath, close: () => close() }
	open.push(store)
	return store
}

/** Counts reads of the store without wrapping it, as a store in another object isn't known as ours. */
const countReads = (keys: SignalKeyStore) => {
	const { get } = keys
	const reads: string[] = []
	keys.get = (type, ids) => {
		for (const id of ids) reads.push(`${type}.${id}`)
		return get(type, ids)
	}

	return reads
}

/** Moves the clock on, with the sweeps on the way. */
const wait = (ms: number) => jest.advanceTimersByTimeAsync(ms)

const row = (value: string) => ({ version: 'v1', _sessions: { value } }) as never
const session = async (keys: SignalKeyStore, id: string) =>
	(await keys.get('session', [id]))[id] as unknown as { _sessions: { value: string } } | undefined
const valueOf = async (keys: SignalKeyStore, id: string) => (await session(keys, id))?._sessions.value

beforeEach(() => {
	jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask'] })
})

afterEach(async () => {
	for (const store of open.splice(0)) store.close()
	jest.useRealTimers()
	for (const path of paths.splice(0)) {
		for (const suffix of ['', '-wal', '-shm']) await fs.rm(path + suffix, { force: true })
	}
})

describe('sessions nobody uses, with the SQLite store', () => {
	it('leave the cache and are read again at the next use', async () => {
		const store = await openStore()
		const reads = countReads(store.keys)
		const cache = makeCacheableSignalKeyStore(store.keys)
		await cache.set({ session: { idle: row('1'), used: row('2') }, 'sender-key': { group: Buffer.from('key') } })

		for (let i = 0; i < 9; i++) {
			await wait(20_000)
			expect(await valueOf(cache, 'used')).toBe('2')
		}

		expect(reads).toEqual([])
		expect(await valueOf(cache, 'idle')).toBe('1')
		expect(reads).toEqual(['session.idle'])
		await cache.get('sender-key', ['group'])
		expect(await valueOf(cache, 'idle')).toBe('1')
		expect(reads).toEqual(['session.idle'])
	})

	it('stay for less than half a minute without use', async () => {
		const store = await openStore()
		const reads = countReads(store.keys)
		const cache = makeCacheableSignalKeyStore(store.keys)
		await cache.set({ 'sender-key': { group: Buffer.from('key') } })
		for (let i = 0; i < 40; i++) {
			await cache.set({ session: { [i]: row('1') } })
			await wait(1_500)
			const recent = Math.max(0, i - 18)
			expect(await valueOf(cache, String(recent))).toBe('1')
		}

		expect(reads).toEqual([])
	})

	it('are read again after five minutes even when they are in constant use', async () => {
		const store = await openStore()
		const other = await openStore(store.dbPath)
		const cache = makeCacheableSignalKeyStore(store.keys)
		await cache.set({ session: { a: row('old') } })
		await other.keys.set({ session: { a: row('new') } })

		const seen = new Set<string | undefined>()
		for (let i = 0; i < 29; i++) {
			await wait(10_000)
			seen.add(await valueOf(cache, 'a'))
		}

		expect([...seen]).toEqual(['old'])
		await wait(10_001)
		expect(await valueOf(cache, 'a')).toBe('new')
	})

	it('show what a second process or socket saved, once they have left', async () => {
		const store = await openStore()
		const other = await openStore(store.dbPath)
		const [first, second] = [store.keys, store.keys].map(keys => makeCacheableSignalKeyStore(keys))
		const process2 = makeCacheableSignalKeyStore(other.keys)
		await first!.set({ session: { a: row('1'), b: row('1') } })
		await second!.get('session', ['a', 'b'])

		await second!.set({ session: { a: row('2') } })
		await process2.set({ session: { b: row('3') } })
		await wait(IDLE)
		for (const cache of [first!, second!, process2]) {
			expect(await valueOf(cache, 'a')).toBe('2')
			expect(await valueOf(cache, 'b')).toBe('3')
		}
	})

	it('stay deleted', async () => {
		const store = await openStore()
		const cache = makeCacheableSignalKeyStore(store.keys)
		await cache.set({ session: { a: row('1'), b: row('1') } })
		await cache.set({ session: { a: null } })
		await wait(IDLE)
		expect(await valueOf(cache, 'a')).toBeUndefined()
		await cache.clear!()
		expect(await valueOf(cache, 'b')).toBeUndefined()
	})

	it('are the same after closing and opening the file again', async () => {
		const store = await openStore()
		const cache = makeCacheableSignalKeyStore(store.keys)
		await cache.set({ session: { a: row('1') } })
		await wait(IDLE)
		const before = await session(cache, 'a')
		store.close()
		open.splice(0)
		const again = makeCacheableSignalKeyStore((await openStore(store.dbPath)).keys)
		expect(JSON.stringify(await session(again, 'a'))).toBe(JSON.stringify(before))
	})

	it('keep the last saved row when a later save fails', async () => {
		const store = await openStore()
		const cache = makeCacheableSignalKeyStore(store.keys)
		await cache.set({ session: { a: row('saved') } })
		const { set } = store.keys
		store.keys.set = async () => {
			throw new Error('disk full')
		}

		await expect(cache.set({ session: { a: row('lost') } })).rejects.toThrow('disk full')
		await wait(IDLE)
		expect(await valueOf(cache, 'a')).toBe('saved')
		store.keys.set = set
		await cache.set({ session: { a: row('again') } })
		await wait(IDLE)
		expect(await valueOf(cache, 'a')).toBe('again')
	})

	it('stay while a save of them runs', async () => {
		const store = await openStore()
		const reads = countReads(store.keys)
		const cache = makeCacheableSignalKeyStore(store.keys)
		await cache.set({ session: { a: row('1'), b: row('1') } })
		const { set } = store.keys
		let finish = () => {}

		store.keys.set = async data => {
			await new Promise<void>(resolve => (finish = resolve))
			await set(data)
		}

		const saving = cache.set({ session: { a: row('2') } })
		await wait(3 * MINUTE)
		// b has left, but nobody could read a in between
		expect(await valueOf(cache, 'b')).toBe('1')
		expect(reads).toEqual(['session.b'])
		const reading = valueOf(cache, 'a')
		finish()
		await saving
		expect(await reading).toBe('2')
		expect(reads).toEqual(['session.b'])
	})

	it('are not put back by a read that began before a newer save', async () => {
		const store = await openStore()
		const cache = makeCacheableSignalKeyStore(store.keys)
		await store.keys.set({ session: { a: row('old') } })
		const { get } = store.keys
		let finish = () => {}

		store.keys.get = async (type, ids) => {
			const found = await get(type, ids)
			await new Promise<void>(resolve => (finish = resolve))
			return found
		}

		const reading = valueOf(cache, 'a')
		await wait(1)
		store.keys.get = get
		await cache.set({ session: { a: row('new') } })
		await wait(IDLE)
		finish()
		await reading
		expect(await valueOf(cache, 'a')).toBe('new')
	})

	it('leave in steps when there are many', async () => {
		const stores = await Promise.all(Array.from({ length: 4 }, () => openStore()))
		const all = stores.map(({ keys }) => ({ reads: countReads(keys), cache: makeCacheableSignalKeyStore(keys) }))
		const ids = Array.from({ length: 2_500 }, (_, i) => String(i))
		for (const { cache } of all) await cache.set({ session: Object.fromEntries(ids.map(id => [id, row(id)])) })
		await wait(IDLE)
		for (const { cache, reads } of all) {
			expect(Object.keys(await cache.get('session', ids))).toHaveLength(ids.length)
			expect(reads).toHaveLength(ids.length)
		}

		// only the one timer that all caches share
		expect(jest.getTimerCount()).toBe(1)
	})
})

describe('sessions nobody uses, with any other store', () => {
	it.each([
		['an app wrapped ours', (keys: SignalKeyStore): SignalKeyStore => ({ ...keys }), undefined],
		['an app passes its own cache', (keys: SignalKeyStore) => keys, new Map<string, unknown>()]
	])('stay when %s', async (_, wrap, map) => {
		const store = await openStore()
		const reads = countReads(store.keys)
		const own = map && {
			get: <T>(key: string) => map.get(key) as T | undefined,
			set: (key: string, value: unknown) => void map.set(key, value),
			del: (key: string) => void map.delete(key),
			flushAll: () => map.clear()
		}
		const cache = makeCacheableSignalKeyStore(wrap(store.keys), undefined, own)
		await cache.set({ session: { a: row('1') } })
		await wait(4 * MINUTE)
		expect(await valueOf(cache, 'a')).toBe('1')
		expect(reads).toEqual([])
	})
})

describe('conversations', () => {
	const pn = (i: number) => `49151000000${10 + i}@s.whatsapp.net`
	const lid = (i: number) => `1000000000${10 + i}@lid`
	const pub33 = (key: Uint8Array) => Buffer.concat([Buffer.from([5]), key])
	const PEERS = 5

	/** Random bytes that are the same in every run with this seed, also inside the WebAssembly core. */
	const seedRandomBytes = (seed: number) => {
		let calls = 0
		return jest.spyOn(webcrypto, 'getRandomValues').mockImplementation((array: any) => {
			const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength)
			for (let i = 0; i < bytes.length; i += 32) {
				bytes.set(
					createHash('sha256')
						.update(`${seed}:${calls++}`)
						.digest()
						.subarray(0, bytes.length - i),
					i
				)
			}

			return array
		})
	}

	const account = async (store: SignalKeyStore) => {
		// the ID comes from another source of random bytes
		const creds = { ...initAuthCreds(), registrationId: 7 }
		const keys = addTransactionCapability(makeCacheableSignalKeyStore(store), logger, {
			maxCommitRetries: 1,
			delayBetweenTriesMs: 1
		})
		const preKey = Curve.generateKeyPair()
		await keys.set({ 'pre-key': { 1: preKey } })
		return { creds, preKey, repository: makeLibSignalRepository({ creds, keys }, logger) }
	}

	const memoryStore = (): SignalKeyStore => {
		const records = new Map<string, unknown>()
		return {
			get: async (type, ids) =>
				Object.fromEntries(ids.filter(id => records.has(type + id)).map(id => [id, records.get(type + id)])) as never,
			set: async (data: SignalDataSet) => {
				for (const [type, byId] of Object.entries(data)) {
					for (const [id, value] of Object.entries(byId)) {
						if (value === null) records.delete(type + id)
						else records.set(type + id, value)
					}
				}
			}
		}
	}

	/** Talks to a few people at random, with long breaks, also in the middle of a message. Gives all that was saved. */
	const talk = async (seed: number, leaves: boolean) => {
		jest.setSystemTime(1_800_000_000_000)
		const random = seedRandomBytes(seed)
		let state = seed
		const pick = (n: number) => {
			state = (state * 1664525 + 1013904223) >>> 0
			return Math.floor((state / 2 ** 32) * n)
		}

		const store = await openStore()
		const reads = countReads(store.keys)
		const me = await account(leaves ? store.keys : { ...store.keys })
		const peers = [] as Awaited<ReturnType<typeof account>>[]
		for (let i = 0; i < PEERS; i++) {
			const peer = await account(memoryStore())
			const { signedPreKey, registrationId, signedIdentityKey } = peer.creds
			await me.repository.injectE2ESession({
				jid: pn(i),
				session: {
					registrationId,
					identityKey: pub33(signedIdentityKey.public),
					signedPreKey: {
						keyId: signedPreKey.keyId,
						publicKey: pub33(signedPreKey.keyPair.public),
						signature: signedPreKey.signature
					},
					preKey: { keyId: 1, publicKey: pub33(peer.preKey.public) }
				}
			})
			peers.push(peer)
		}

		/** Lets time pass while the work has only begun, so that sessions leave in the middle of it. */
		const during = async <T>(work: Promise<T>) => {
			for (let i = pick(12); i > 0; i--) await Promise.resolve()
			jest.advanceTimersByTime(pick(2) ? IDLE : 1_000)
			return work
		}

		const mine = pn(99)
		const moved = new Set<number>()
		const texts: string[] = []
		/** messages of a peer that arrive later, in another order */
		const late: { i: number; text: string; type: 'pkmsg' | 'msg'; ciphertext: Uint8Array }[] = []
		const jidOf = (i: number) => (moved.has(i) ? lid(i) : pn(i))
		for (let step = 0; step < 120; step++) {
			const i = pick(PEERS)
			const data = Buffer.from(`${seed} ${step}`)
			const action = pick(20)
			if (action < 9) {
				const message = await during(me.repository.encryptMessage({ jid: jidOf(i), data }))
				texts.push(String(await peers[i]!.repository.decryptMessage({ jid: mine, ...message })))
				expect(texts.at(-1)).toBe(String(data))
			} else if (action < 16) {
				// a peer can only answer once it got something
				if (!texts.some(text => text.startsWith(`from me to ${i}`))) {
					const first = await me.repository.encryptMessage({ jid: jidOf(i), data })
					await peers[i]!.repository.decryptMessage({ jid: mine, ...first })
					texts.push(`from me to ${i}`)
				}

				late.push({ i, text: String(data), ...(await peers[i]!.repository.encryptMessage({ jid: mine, data })) })
				if (pick(3)) {
					const [message] = late.splice(pick(late.length), 1)
					const { i: from, text, type, ciphertext } = message!
					const got = await during(me.repository.decryptMessage({ jid: jidOf(from), type, ciphertext }))
					expect(String(got)).toBe(text)
				}
			} else if (action === 16 && !moved.has(i)) {
				await me.repository.lidMapping.storeLIDPNMappings([{ lid: lid(i), pn: pn(i) }])
				await during(me.repository.migrateSession(pn(i), lid(i)))
				moved.add(i)
			} else {
				await wait(pick(2) ? IDLE : 5 * MINUTE + 1)
			}
		}

		random.mockRestore()
		const saved: string[] = []
		for (const type of ['session', 'identity-key', 'pre-key', 'sender-key'] as const) {
			for await (const [id, value] of store.keys.list!(type)) saved.push(`${type}.${id} ${JSON.stringify(value)}`)
		}

		await me.repository.close?.()
		for (const peer of peers) await peer.repository.close?.()
		return { saved: saved.sort(), moved: moved.size, reads: reads.filter(key => key.startsWith('session.')).length }
	}

	it.each([1, 2, 3, 4, 5, 6])('save the same bytes whether sessions leave or not (%i)', async seed => {
		const stayed = await talk(seed, false)
		const left = await talk(seed, true)
		expect(left.saved).toEqual(stayed.saved)
		expect(left.saved.length).toBeGreaterThan(PEERS)
		// otherwise this has shown nothing
		expect(left.reads).toBeGreaterThan(stayed.reads)
	})
})
