/** Stores that several sockets can open, behind the wrappers a socket puts around them. */
import { Boom } from '@hapi/boom'
import { describe, expect, it, jest } from '@jest/globals'
import { DEFAULT_CONNECTION_CONFIG } from '../../Defaults'
import makeWASocket from '../../Socket'
import { type CacheStore, DisconnectReason, type SignalKeyStore } from '../../Types'
import { addTransactionCapability, initAuthCreds, makeCacheableSignalKeyStore } from '../../Utils/auth-utils'
import { silent } from '../TestUtils/auth-database'
import { mockWebSocket } from '../TestUtils/session'

mockWebSocket()

const replaced = () => new Boom('replaced', { statusCode: DisconnectReason.connectionReplaced })

const makeStore = () => {
	const records = new Map<string, unknown>()
	const set = jest.fn(async (data: Parameters<SignalKeyStore['set']>[0]) => {
		for (const [type, changes] of Object.entries(data)) {
			for (const [id, value] of Object.entries(changes)) records.set(`${type} ${id}`, value)
		}
	})
	const store: SignalKeyStore = {
		get: async (type, ids) => Object.fromEntries(ids.map(id => [id, records.get(`${type} ${id}`)])) as never,
		set
	}
	return { store, records, set }
}

const openTransactions = (store: SignalKeyStore) =>
	addTransactionCapability(store, silent, { maxCommitRetries: 3, delayBetweenTriesMs: 1 })

describe('a store with claim()', () => {
	it('gets it through the cache, which starts empty for the new socket', async () => {
		const { store, records } = makeStore()
		const claimed = makeStore()
		const claim = jest.fn<NonNullable<SignalKeyStore['claim']>>(() => claimed.store)
		const cached = makeCacheableSignalKeyStore({ ...store, claim }, silent)
		records.set('lid-mapping 1', 'before')
		expect(await cached.get('lid-mapping', ['1'])).toEqual({ '1': 'before' })
		claimed.records.set('lid-mapping 1', 'after')
		const onReplaced = jest.fn()
		const own = cached.claim!(onReplaced)
		expect(claim).toHaveBeenCalledWith(onReplaced)
		expect(await own.get('lid-mapping', ['1'])).toEqual({ '1': 'after' })
	})

	it.each(['get', 'set'] as const)('ignores what a cache of the app has at the first %s, but keeps it', async first => {
		const { store, records } = makeStore()
		const entries = new Map<string, unknown>()
		const cache: CacheStore = {
			get: <T>(key: string) => entries.get(key) as T,
			set: (key, value) => void entries.set(key, value),
			del: key => void entries.delete(key),
			flushAll: () => entries.clear()
		}
		const cached = makeCacheableSignalKeyStore({ ...store, claim: () => store }, silent, cache)
		await cached.set({ 'lid-mapping': { '1': 'before' } })
		// another process
		records.set('lid-mapping 1', 'after')
		const own = cached.claim!(() => {})
		if (first === 'set') await own.set({ 'lid-mapping': { '2': 'other' } })
		expect(await own.get('lid-mapping', ['1', '2'])).toEqual({
			'1': 'after',
			'2': first === 'set' ? 'other' : undefined
		})
		// another account can use the same cache
		expect([...entries.values()]).toContain('before')
	})

	it('does not see what the socket before it still writes to a cache of the app', async () => {
		const { store, records } = makeStore()
		const entries = new Map<string, unknown>()
		let write = () => {}

		const cache: CacheStore = {
			get: <T>(key: string) => entries.get(key) as T,
			set: async (key, value) => {
				await new Promise<void>(resolve => (write = resolve))
				entries.set(key, value)
			},
			del: key => void entries.delete(key),
			flushAll: () => entries.clear()
		}
		const cached = makeCacheableSignalKeyStore({ ...store, claim: () => store }, silent, cache)
		const saving = cached.claim!(() => {}).set({ 'sender-key-memory': { group: { member: true } } })
		await new Promise(resolve => setTimeout(resolve, 5))
		const next = cached.claim!(() => {})
		records.clear()
		write()
		await saving
		expect(await next.get('sender-key-memory', ['group'])).toEqual({})
	})

	it('can say while the socket is made that it was replaced, and the socket closes', async () => {
		const { store } = makeStore()
		const claim: SignalKeyStore['claim'] = onReplaced => {
			onReplaced(replaced())
			return store
		}

		const sock = makeWASocket({
			...DEFAULT_CONNECTION_CONFIG,
			logger: silent,
			auth: { creds: initAuthCreds(), keys: { ...store, claim } }
		})
		const error = await new Promise(resolve =>
			sock.ev.on('connection.update', ({ connection, lastDisconnect }) => {
				if (connection === 'close') resolve(lastDisconnect?.error)
			})
		)
		expect(error).toMatchObject({ output: { statusCode: DisconnectReason.connectionReplaced } })
	})

	it('that was replaced is not asked again, but others are', async () => {
		const { store, set } = makeStore()
		const keys = openTransactions({ ...store, claim: () => store })
		set.mockRejectedValue(replaced())
		await expect(keys.transaction(async () => keys.set({ 'lid-mapping': { '1': '2' } }), 'test')).rejects.toThrow(
			'replaced'
		)
		expect(set).toHaveBeenCalledTimes(1)
		set.mockReset()
		set.mockRejectedValueOnce(new Error('busy')).mockResolvedValue(undefined)
		await keys.transaction(async () => keys.set({ 'lid-mapping': { '1': '2' } }), 'test')
		expect(set).toHaveBeenCalledTimes(2)
		// a store without claim() can mean anything by this status
		set.mockReset()
		set.mockRejectedValueOnce(replaced()).mockResolvedValue(undefined)
		const others = openTransactions(store)
		await others.transaction(async () => others.set({ 'lid-mapping': { '1': '2' } }), 'test')
		expect(set).toHaveBeenCalledTimes(2)
	})
})

it('stores without claim() and with other layouts stay as they are', () => {
	const { store } = makeStore()
	for (const wrapped of [makeCacheableSignalKeyStore(store, silent), openTransactions(store)]) {
		expect(wrapped).not.toHaveProperty('claim')
		expect(wrapped).not.toHaveProperty('lidLayout')
	}

	const lidLayout = { sessions: new Map(), senderKeys: new Set<string>() }
	for (const wrap of [(store: SignalKeyStore) => makeCacheableSignalKeyStore(store, silent), openTransactions]) {
		expect(wrap({ ...store, lidLayout }).lidLayout).toBe(lidLayout)
	}
})
